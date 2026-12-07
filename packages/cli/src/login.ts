/**
 * `chainpe login` / `logout`: sign in to the ChainPe API with the selected key (SIWE, EIP-4361) and
 * keep a scoped API key in $CHAINPE_HOME/credentials.json (mode 0600), stored per API URL and address: a key is only ever sent to the
 * API that issued it. The key is never printed. CHAINPE_API_KEY, when set, wins over the stored one.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { LocalAccount } from 'viem';
import { parseSiweMessage } from 'viem/siwe';
import { isLoopbackUrl } from '@chainpe-aevum/shared';
import { CliError } from './output.ts';

/** What the CLI needs: reads, quotes and payments, evidence (proxy), registration files and service metadata. */
export const CLI_SCOPES = ['read', 'intents:write', 'evidence:write', 'services:write'] as const;

type Store = Record<string, Record<string, { apiKey: string; createdAt: string }>>;

const apiId = (url: string) => url.replace(/\/+$/, '');

export class Credentials {
  constructor(readonly file: string) {}

  private read(): Store {
    if (!existsSync(this.file)) return {};
    try {
      return JSON.parse(readFileSync(this.file, 'utf8')) as Store;
    } catch {
      throw new CliError('CREDENTIALS_INVALID', `${this.file} is damaged: delete it and run 'chainpe login' again`);
    }
  }

  private write(s: Store) {
    if (Object.keys(s).length === 0) return rmSync(this.file, { force: true });
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.tmp`;
    rmSync(tmp, { force: true });
    writeFileSync(tmp, JSON.stringify(s, null, 2) + '\n', { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.file);
  }

  get(apiUrl: string, address: string): string | undefined {
    return this.read()[apiId(apiUrl)]?.[address.toLowerCase()]?.apiKey;
  }

  set(apiUrl: string, address: string, apiKey: string) {
    const s = this.read();
    (s[apiId(apiUrl)] ??= {})[address.toLowerCase()] = { apiKey, createdAt: new Date().toISOString() };
    this.write(s);
  }

  /** Returns whether there was one. */
  remove(apiUrl: string, address: string): boolean {
    const s = this.read();
    const forApi = s[apiId(apiUrl)];
    if (!forApi?.[address.toLowerCase()]) return false;
    delete forApi[address.toLowerCase()];
    if (Object.keys(forApi).length === 0) delete s[apiId(apiUrl)];
    this.write(s);
    return true;
  }
}

/**
 * The sign-in message comes from the API, so it is checked before signing: an EIP-4361 sign-in for this address, this chain and this
 * API's own host. A message for another site (an API relaying someone else's sign-in) is refused.
 */
export function checkSignInMessage(message: string, o: { apiUrl: string; address: string; chainId: number }): void {
  const m = parseSiweMessage(message);
  const host = new URL(o.apiUrl).hostname;
  const domain = (m.domain ?? '').replace(/:\d+$/, '').toLowerCase();
  const ok =
    m.address?.toLowerCase() === o.address.toLowerCase() &&
    m.chainId === o.chainId &&
    !!m.nonce &&
    (host === domain || (isLoopbackUrl(o.apiUrl) && isLoopbackUrl(`http://${domain}`)));
  if (!ok)
    throw new CliError(
      'API_SIGN_IN',
      `the API at ${o.apiUrl} sent an unexpected sign-in message (not a sign-in to ${host} for ${o.address} on chain ${o.chainId}); nothing was signed`,
    );
}

/** nonce → personal_sign → session cookie → POST /keys. Returns the API key (keep it secret). */
export async function mintApiKey(o: { apiUrl: string; account: LocalAccount; chainId: number }): Promise<string> {
  const base = apiId(o.apiUrl);
  if (!/^https:\/\//i.test(base) && !isLoopbackUrl(base))
    throw new CliError('API_SIGN_IN', `refusing to sign in over an unencrypted connection: ${base} must be https://`);
  const post = async (path: string, body: unknown, cookie?: string) => {
    const r = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    }).catch(() => {
      throw new CliError('API_UNREACHABLE', `cannot reach the ChainPe API at ${base}`, 2);
    });
    const json = (await r.json().catch(() => ({}))) as Record<string, unknown>;
    if (!r.ok) throw new CliError('API_SIGN_IN', `the ChainPe API refused the sign-in (${path}: HTTP ${r.status})`);
    return { json, cookie: r.headers.get('set-cookie')?.split(';')[0] };
  };
  const { address } = o.account;
  const message = String((await post('/auth/nonce', { address })).json.message ?? '');
  checkSignInMessage(message, { apiUrl: base, address, chainId: o.chainId });
  const session = await post('/auth/verify', { message, signature: await o.account.signMessage({ message }) });
  const key = (await post('/keys', { name: 'chainpe-cli', scopes: CLI_SCOPES }, session.cookie)).json.key;
  if (typeof key !== 'string' || !key) throw new CliError('API_SIGN_IN', 'the ChainPe API returned no API key');
  return key;
}
