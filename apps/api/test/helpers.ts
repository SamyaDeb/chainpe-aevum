/** Test harness: dev chain + migrated DB + indexer + the API on an ephemeral port. */
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { Writable } from 'node:stream';
import pino from 'pino';
import type { LocalAccount } from 'viem';
import { createSiweMessage } from 'viem/siwe';
import { createTestDb, mine, startDevChain, type DevChain, type TestDb } from '@chainpe-aevum/devkit';
import { Indexer } from '@chainpe-aevum/indexer';
import { createApp, type AppDeps, type Ctx } from '../src/app.ts';
import { attachWebSocket, type WsHandle } from '../src/ws/hub.ts';

export interface Harness {
  dc: DevChain;
  t: TestDb;
  idx: Indexer;
  base: string;
  logs: string[];
  now: { offsetMs: number };
  server: Server;
  /** the WebSocket hub on /v1/ws (attached by every harness) */
  ws: WsHandle;
  wsUrl: string;
  index(): Promise<void>;
  stop(): Promise<void>;
}

export const SESSION_SECRET = 'test-session-secret-that-is-long-enough-32b';

/** `on`: a second API with other settings on the chain and database of an existing harness. */
export async function startHarness(
  env: Partial<AppDeps['env']> = {},
  on?: Pick<Harness, 'dc' | 't'>,
): Promise<Harness> {
  const [dc, t] = on ? [on.dc, on.t] : await Promise.all([startDevChain(), createTestDb()]);
  const idx = new Indexer({
    db: t.db,
    client: dc.publicClient,
    cfg: dc.cfg,
    confirmations: 1,
    logger: { info() {}, warn() {}, error() {} },
  });
  await idx.tick();
  const logs: string[] = [];
  const sink = new Writable({
    write(chunk, _enc, cb) {
      logs.push(chunk.toString());
      cb();
    },
  });
  const now = { offsetMs: 0 };
  const app = createApp({
    db: t.db,
    cfg: dc.cfg,
    client: dc.publicClient,
    env: {
      PUBLIC_BASE_URL: 'http://127.0.0.1:0',
      SIWE_DOMAIN: 'dashboard.test',
      CORS_ORIGINS: 'http://dashboard.test',
      SESSION_SECRET,
      RATE_LIMIT_PUBLIC_PER_MIN: '1000',
      PAYMENTS_DISABLED: '0',
      INDEXER_MAX_LAG_BLOCKS: '3',
      ...env,
    },
    logger: pino({ level: 'info' }, sink),
    now: () => new Date(Date.now() + now.offsetMs),
  });
  const server = await new Promise<Server>((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}/v1`;
  const ws = await attachWebSocket(server, app.locals.ctx as Ctx);
  return {
    ws,
    wsUrl: `ws://127.0.0.1:${port}/v1/ws`,
    dc,
    t,
    idx,
    base,
    logs,
    now,
    server,
    async index() {
      await mine(dc.rpcUrl, 1);
      await idx.tick();
    },
    async stop() {
      await ws.close();
      await new Promise((r) => server.close(r));
      if (on) return;
      await t.drop();
      await dc.stop();
    },
  };
}

export async function call(
  h: Harness,
  method: string,
  path: string,
  o: { body?: unknown; cookie?: string; key?: string; headers?: Record<string, string> } = {},
) {
  const res = await fetch(`${h.base}${path}`, {
    method,
    headers: {
      ...(o.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(o.cookie ? { cookie: o.cookie } : {}),
      ...(o.key ? { authorization: `Bearer ${o.key}` } : {}),
      ...o.headers,
    },
    body: o.body === undefined ? undefined : JSON.stringify(o.body),
  });
  const text = await res.text();
  let json: unknown;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test convenience: response bodies are asserted field by field
  return { status: res.status, json: json as Record<string, any>, headers: res.headers };
}

/** SIWE sign-in through the API; returns the session cookie. */
export async function signIn(h: Harness, account: LocalAccount): Promise<string> {
  const n = await call(h, 'POST', '/auth/nonce', { body: { address: account.address } });
  const signature = await account.signMessage({ message: n.json.message });
  const v = await call(h, 'POST', '/auth/verify', { body: { message: n.json.message, signature } });
  if (v.status !== 200) throw new Error(`sign-in failed: ${JSON.stringify(v.json)}`);
  return v.headers.get('set-cookie')!.split(';')[0]!;
}

export { createSiweMessage };
