/**
 * build the tool context from the environment: network + API URL + ONE session key from the encrypted CLI keystore.
 * There is deliberately no way to load an owner key here.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { privateKeyToAccount } from 'viem/accounts';
import type { LocalAccount } from 'viem';
import { decryptKey, KeyStore } from '@chainpe-aevum/cli/keystore';
import { ChainPe } from '@chainpe-aevum/sdk';
import { ChainPeError, getNetwork, paymentToken } from '@chainpe-aevum/shared';
import type { ToolContext } from './tools.ts';

export interface McpEnv {
  CHAINPE_NETWORK?: string;
  CHAINPE_API_URL?: string;
  CHAINPE_HOME?: string;
  /** key name in $CHAINPE_HOME/keys (the CLI stores session keys as `session-<8 hex>`) */
  CHAINPE_SESSION_KEY?: string;
  CHAINPE_KEY_PASSPHRASE?: string;
  CHAINPE_API_KEY?: string;
  /** local tests only: skip the allowlist requirement */
  CHAINPE_MCP_ALLOW_OPEN_SESSION?: string;
}

export function loadSessionKey(env: McpEnv): LocalAccount {
  const name = env.CHAINPE_SESSION_KEY;
  if (!name)
    throw new ChainPeError('CONFIG', 'set CHAINPE_SESSION_KEY to the name of a session key in the ChainPe keystore');
  const pass = env.CHAINPE_KEY_PASSPHRASE;
  if (!pass) throw new ChainPeError('CONFIG', 'set CHAINPE_KEY_PASSPHRASE (the keystore passphrase)');
  const home = env.CHAINPE_HOME ?? join(homedir(), '.chainpe-aevum');
  return privateKeyToAccount(decryptKey(new KeyStore(join(home, 'keys')).load(name), pass));
}

/**
 * Startup guard: refuse a session the contract would not bound tightly enough.
 *  - the session exists, is active and not expired;
 *  - it has a recipient or category allowlist (unless explicitly allowed for local tests);
 *  - the session key itself holds no tUSD8 (a funded key could pay outside the vault).
 */
export async function guardSession(cp: ChainPe, sessionKey: LocalAccount, o: { allowOpen?: boolean } = {}) {
  const s = await cp.policy.getSession(sessionKey.address);
  if (!s) throw new ChainPeError('SessionNotFound', `no PaymentPolicy session for ${sessionKey.address}`);
  if (!s.active) throw new ChainPeError('SessionInactive', 'this session was revoked; create a new one');
  if (s.config.expiry <= BigInt(Math.floor(Date.now() / 1000)))
    throw new ChainPeError('SessionExpired', 'this session has expired; create a new one');
  if (!o.allowOpen && !s.config.recipientAllowlistOnly && !s.config.categoryAllowlistOnly)
    throw new ChainPeError(
      'WEAK_SESSION',
      'refusing to run: the session has no recipient or category allowlist. Create it with --recipients or --categories.',
    );
  const token = paymentToken(cp.cfg).address;
  const bal = (await cp.publicClient.readContract({
    address: token,
    abi: [
      {
        type: 'function',
        name: 'balanceOf',
        stateMutability: 'view',
        inputs: [{ name: 'a', type: 'address' }],
        outputs: [{ name: '', type: 'uint256' }],
      },
    ],
    functionName: 'balanceOf',
    args: [sessionKey.address],
  })) as bigint;
  if (bal > 0n)
    throw new ChainPeError(
      'FUNDED_SESSION_KEY',
      'refusing to run: the session key holds tUSD8. It must hold none (payments go through the PaymentPolicy vault only).',
    );
  return s;
}

/**
 * Sign in to the API with the SESSION key (SIWE) and mint a scoped API key, kept in memory only: the user configures no API key, and
 * the owner key is never involved. The message comes from the API, so it is checked to be a sign-in for this address before signing
 * (EIP-191 personal_sign: it can never be a payment or Spend signature, which are EIP-712).
 */
export async function sessionApiKey(apiUrl: string, sessionKey: LocalAccount): Promise<string> {
  const base = apiUrl.replace(/\/$/, '');
  const post = async (path: string, body: unknown, cookie?: string) => {
    const r = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    if (!r.ok)
      throw new ChainPeError('API_SIGN_IN', `could not sign in to the ChainPe API (${path}: HTTP ${r.status})`);
    return { json: (await r.json()) as Record<string, string>, cookie: r.headers.get('set-cookie')?.split(';')[0] };
  };
  const n = await post('/auth/nonce', { address: sessionKey.address });
  const message = n.json.message ?? '';
  if (!message.includes('wants you to sign in with your Ethereum account') || !message.includes(sessionKey.address))
    throw new ChainPeError('API_SIGN_IN', 'the ChainPe API returned an unexpected sign-in message; nothing was signed');
  const v = await post('/auth/verify', { message, signature: await sessionKey.signMessage({ message }) });
  const k = await post('/keys', { name: 'chainpe-mcp', scopes: ['read', 'intents:write'] }, v.cookie);
  return k.json.key!;
}

export async function createContext(env: McpEnv): Promise<ToolContext> {
  const network = getNetwork(env.CHAINPE_NETWORK || 'aevum-testnet', { env: { ...process.env, ...env } });
  const apiUrl = network.apiUrl; // CHAINPE_API_URL, else the network's hosted API
  if (!apiUrl) throw new ChainPeError('CONFIG', 'set CHAINPE_API_URL (e.g. https://<host>/v1)');
  const sessionKey = loadSessionKey(env);
  const apiKey = env.CHAINPE_API_KEY ?? (await sessionApiKey(apiUrl, sessionKey));
  const cp = await new ChainPe({ network, apiUrl, apiKey, submit: 'relayer' }).init();
  await guardSession(cp, sessionKey, { allowOpen: env.CHAINPE_MCP_ALLOW_OPEN_SESSION === '1' });
  return { cp, sessionKey, discovered: new Map() };
}
