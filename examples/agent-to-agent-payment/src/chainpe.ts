/**
 * The few things every ChainPe example needs, using only the packages' public entry points:
 *   - the network by name (`CHAINPE_NETWORK` = local | aevum-testnet) through `getNetwork` (local also reads CHAINPE_DEPLOYMENT_FILE,
 *     LOCAL_RPC_URL, CHAINPE_CONFIRMATIONS); no chain id, RPC or address is written here;
 *   - keys from the CLI's encrypted keystore ($CHAINPE_HOME/keys, `chainpe keys new <name>`, passphrase in CHAINPE_KEY_PASSPHRASE), or
 *     a raw key from an env var (CI only); a key is decrypted in memory and never printed;
 *   - an API key for the ChainPe API (SIWE sign-in → POST /keys), minted per run;
 *   - a small state file in $CHAINPE_HOME/examples/ (agent and service ids: public values, never keys).
 * This file is identical in both examples so each one can be copied on its own.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import { decryptKey, KeyStore } from '@chainpe-aevum/cli';
import type { ChainPe } from '@chainpe-aevum/sdk';
import { getNetwork, identityRegistryAbi, requireContract, type NetworkConfig } from '@chainpe-aevum/shared';

export const log = (line: string) => process.stdout.write(`${line}\n`);

export function requireEnv(name: string, hint: string): string {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`${name} is not set: ${hint}`);
  return v;
}

/** `CHAINPE_NETWORK` must be named explicitly, so an example never spends testnet funds by default. */
export function network(): NetworkConfig {
  const id = requireEnv(
    'CHAINPE_NETWORK',
    'local (after `npm run stack:local`, load .chainpe-local.env) or aevum-testnet',
  );
  if (id !== 'local' && id !== 'aevum-testnet')
    throw new Error(`CHAINPE_NETWORK must be local or aevum-testnet, not "${id}"`);
  return getNetwork(id);
}

export function apiUrl(): string {
  return requireEnv(
    'CHAINPE_API_URL',
    'the ChainPe API base URL (…/v1); the local stack writes it to .chainpe-local.env',
  );
}

export const chainpeHome = () => process.env.CHAINPE_HOME ?? join(homedir(), '.chainpe-aevum');

/**
 * A signing key: the raw key in `envVar` when set (CI only: a warning is printed, the key never is), else the keystore entry `name`
 * decrypted with CHAINPE_KEY_PASSPHRASE.
 */
export function loadKey(name: string, envVar: string): PrivateKeyAccount {
  const raw = process.env[envVar]?.trim();
  if (raw) {
    if (!/^0x[0-9a-fA-F]{64}$/.test(raw)) throw new Error(`${envVar} must be 0x + 64 hex`);
    process.stderr.write(`Warning: using ${envVar} from the environment (CI only). Prefer the encrypted keystore.\n`);
    return privateKeyToAccount(raw as `0x${string}`);
  }
  const pass = requireEnv(
    'CHAINPE_KEY_PASSPHRASE',
    `the passphrase of the keystore key "${name}" (or set ${envVar} in CI)`,
  );
  const ks = new KeyStore(join(chainpeHome(), 'keys'));
  return privateKeyToAccount(decryptKey(ks.load(name), pass));
}

/** Sign in with Ethereum (POST /auth/nonce → sign → POST /auth/verify) and create a scoped API key for `account`. */
export async function mintApiKey(base: string, account: PrivateKeyAccount, name: string): Promise<string> {
  const post = async (path: string, body: unknown, cookie?: string) => {
    const r = await fetch(`${base.replace(/\/$/, '')}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
      body: JSON.stringify(body),
    });
    const json = (await r.json().catch(() => ({}))) as Record<string, unknown>;
    if (!r.ok) throw new Error(`POST ${path} → ${r.status}: ${JSON.stringify(json)}`);
    return { json, cookie: r.headers.get('set-cookie')?.split(';')[0] };
  };
  const nonce = await post('/auth/nonce', { address: account.address });
  const message = String(nonce.json.message ?? '');
  const verified = await post('/auth/verify', { message, signature: await account.signMessage({ message }) });
  if (!verified.cookie) throw new Error('SIWE sign-in returned no session cookie');
  const key = await post(
    '/keys',
    { name, scopes: ['read', 'intents:write', 'evidence:write', 'services:write'] },
    verified.cookie,
  );
  if (typeof key.json.key !== 'string') throw new Error('POST /keys returned no key');
  return key.json.key;
}

/** State is per deployment (chain id + IdentityRegistry), so a fresh local stack never reuses ids from an old one. */
export function stateFile(example: string): {
  read(cfg: NetworkConfig): Record<string, string>;
  write(cfg: NetworkConfig, v: Record<string, string>): string;
} {
  const file = join(chainpeHome(), 'examples', `${example}.json`);
  const slot = (cfg: NetworkConfig) => `${cfg.chainId}:${requireContract(cfg, 'identityRegistry').toLowerCase()}`;
  const all = (): Record<string, Record<string, string>> =>
    existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Record<string, Record<string, string>>) : {};
  return {
    read: (cfg) => all()[slot(cfg)] ?? {},
    write(cfg, v) {
      mkdirSync(join(chainpeHome(), 'examples'), { recursive: true, mode: 0o700 });
      writeFileSync(file, JSON.stringify({ ...all(), [slot(cfg)]: v }, null, 2) + '\n', { mode: 0o600 });
      return file;
    },
  };
}

export async function waitFor<T>(what: string, f: () => Promise<T | undefined>, ms: number, everyMs = 500): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f().catch(() => undefined);
    if (v !== undefined) return v;
    if (Date.now() > end) throw new Error(`timed out after ${ms / 1000} s waiting for ${what}`);
    await new Promise((r) => setTimeout(r, everyMs));
  }
}

/** Registers the agent; `cp.agents.register` also sets the final registration file that names the new agentId. */
export async function registerAgent(
  cp: ChainPe,
  input: { name: string; description: string; endpoint: string; capabilities?: string[] },
): Promise<bigint> {
  return (await cp.agents.register(input)).agentId;
}

/** True when `agentId` exists on this deployment and `owner` owns it. */
export async function ownsAgent(cp: ChainPe, agentId: bigint, owner: string): Promise<boolean> {
  try {
    const o = (await cp.publicClient.readContract({
      address: requireContract(cp.cfg, 'identityRegistry'),
      abi: identityRegistryAbi,
      functionName: 'ownerOf',
      args: [agentId],
    })) as string;
    return o.toLowerCase() === owner.toLowerCase();
  } catch {
    return false;
  }
}
