/**
 * Full local stack for SDK / CLI / proxy integration tests: dev chain (anvil shanghai + contracts) + Postgres + indexer loop + API
 * (HTTP on an ephemeral port) + relayer loop. Test-only; every key is generated at runtime and kept in memory.
 */
import type { Server } from 'node:http';
import pino from 'pino';
import { Writable } from 'node:stream';
import type { LocalAccount } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { attachWebSocket, createApp, type Ctx } from '@chainpe-aevum/api';
import { createTestDb, freePort, fundAccount, startDevChain, type DevChain, type TestDb } from '@chainpe-aevum/devkit';
import { Indexer } from '@chainpe-aevum/indexer';
import { Relayer, runKeeper } from '@chainpe-aevum/relayer';

export interface Stack {
  dc: DevChain;
  t: TestDb;
  apiUrl: string;
  /** ws://…/v1/ws (the API's WebSocket hub) */
  wsUrl: string;
  indexer: Indexer;
  relayer: Relayer;
  /** a SIWE session + an API key with all scopes for `account` */
  apiKeyFor(account: LocalAccount): Promise<string>;
  /** a SIWE session cookie for `account` (dashboard-only routes, the WS approvals topic) */
  sessionCookie(account: LocalAccount): Promise<string>;
  /** the empty-block miner (every 500 ms): pause it to hold a payment at `included`, resume to let it confirm */
  mining: { pause(): void; resume(): void };
  stop(): Promise<void>;
}

export async function startStack(o: { keeper?: boolean; confirmations?: number } = {}): Promise<Stack> {
  const [dc, t] = await Promise.all([startDevChain(), createTestDb()]);
  // the dashboard's live test wants Aevum-like finality (3 blocks) on the dev chain, which defaults to 1
  if (o.confirmations !== undefined) dc.cfg = { ...dc.cfg, confirmations: o.confirmations };
  const quiet = { info() {}, warn() {}, error() {} };
  const indexer = new Indexer({ db: t.db, client: dc.publicClient, cfg: dc.cfg, logger: quiet });
  await indexer.tick();
  const relayerAccount = privateKeyToAccount(generatePrivateKey());
  await fundAccount(dc, relayerAccount.address, { native: 10n ** 19n });
  const relayer = new Relayer({
    db: t.db,
    cfg: dc.cfg,
    client: dc.publicClient,
    account: relayerAccount,
    x402: true,
    logger: quiet,
  });
  await relayer.heartbeat();
  const port = await freePort();
  const app = createApp({
    db: t.db,
    cfg: dc.cfg,
    client: dc.publicClient,
    env: {
      // ServiceRegistry accepts only https:// or ipfs:// metadataURIs, also on chain 31337 (open question for the owner): the stored
      // document URLs are https-shaped; tests read documents through the API path, not through these URLs
      PUBLIC_BASE_URL: `https://127.0.0.1:${port}`,
      SIWE_DOMAIN: 'localhost',
      CORS_ORIGINS: '',
      SESSION_SECRET: 'stack-session-secret-at-least-32-bytes!!',
      RATE_LIMIT_PUBLIC_PER_MIN: '100000',
      PAYMENTS_DISABLED: '0',
      INDEXER_MAX_LAG_BLOCKS: '3',
      X402_ENABLED: '1',
    },
    logger: pino({ level: 'silent' }, new Writable({ write: (_c, _e, cb) => cb() })),
  });
  const server = await new Promise<Server>((r) => {
    const s = app.listen(port, '127.0.0.1', () => r(s));
  });
  const apiUrl = `http://127.0.0.1:${port}/v1`;
  const ws = await attachWebSocket(server, app.locals.ctx as Ctx);
  let stopped = false;
  const loop = async (fn: () => Promise<unknown>, ms: number) => {
    while (!stopped) {
      try {
        await fn();
      } catch {
        // transient in tests (e.g. a block mined mid-pass): next pass
      }
      await new Promise((r) => setTimeout(r, ms));
    }
  };
  const loops = [
    loop(() => indexer.tick(), 250),
    loop(() => relayer.processOnce(), 250),
    ...(o.keeper ? [loop(() => runKeeper(relayer), 1000)] : []),
  ];
  // anvil automines per tx; mine an empty block every 500 ms so confirmations advance like a real chain
  let mining = true;
  const miner = setInterval(() => {
    if (!mining) return;
    void fetch(dc.rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'evm_mine', params: [] }),
    }).catch(() => {});
  }, 500);
  return {
    dc,
    t,
    apiUrl,
    wsUrl: `ws://127.0.0.1:${port}/v1/ws`,
    indexer,
    relayer,
    async sessionCookie(account) {
      const post = async (path: string, body: unknown) => {
        const r = await fetch(`${apiUrl}${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        return { json: (await r.json()) as Record<string, string>, cookie: r.headers.get('set-cookie')?.split(';')[0] };
      };
      const n = await post('/auth/nonce', { address: account.address });
      const v = await post('/auth/verify', {
        message: n.json.message,
        signature: await account.signMessage({ message: n.json.message! }),
      });
      return v.cookie!;
    },
    async apiKeyFor(account) {
      const post = async (path: string, body: unknown, cookie?: string) => {
        const r = await fetch(`${apiUrl}${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
          body: JSON.stringify(body),
        });
        return { json: (await r.json()) as Record<string, string>, cookie: r.headers.get('set-cookie')?.split(';')[0] };
      };
      const n = await post('/auth/nonce', { address: account.address });
      const v = await post('/auth/verify', {
        message: n.json.message,
        signature: await account.signMessage({ message: n.json.message! }),
      });
      const k = await post(
        '/keys',
        { name: 'test', scopes: ['read', 'intents:write', 'evidence:write', 'services:write'] },
        v.cookie,
      );
      return k.json.key!;
    },
    mining: {
      pause: () => void (mining = false),
      resume: () => void (mining = true),
    },
    async stop() {
      stopped = true;
      clearInterval(miner);
      await Promise.all(loops);
      await ws.close();
      await new Promise((r) => server.close(r));
      await t.drop();
      await dc.stop();
    },
  };
}
