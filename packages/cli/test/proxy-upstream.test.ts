/**
 * a paying client chooses neither the upstream host nor a path outside `--target`.
 * Stub SDK (no chain), two real HTTP servers: the provider's backend and a "victim" on another origin that must never be hit.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, request, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ChainPe } from '@chainpe-aevum/sdk';
import type { Hex32 } from '@chainpe-aevum/shared';
import type { Context } from '../src/context.ts';
import { startProxy, upstreamUrl } from '../src/proxy.ts';

const SERVICE = `0x${'11'.repeat(32)}` as Hex32;
const PID = `0x${'33'.repeat(32)}`;

let hits: string[] = [];
let victimHits: string[] = [];
let sdkCalls = 0;
let redirectTo: string | undefined;
let backend: Server;
let victim: Server;
let dir: string;
type Proxy = Awaited<ReturnType<typeof startProxy>>;
let plain: Proxy; // --target http://host
let pinned: Proxy; // --target http://host/price-feed
let n = 0;

const portOf = (s: Server) => (s.address() as { port: number }).port;

function stubSdk(): ChainPe {
  const price = 5_000n;
  return {
    api: { baseUrl: 'http://127.0.0.1:1/v1' },
    cfg: { caip2: 'eip155:31337', paymentTokens: [{ address: `0x${'44'.repeat(20)}` }] },
    services: { getOnChain: async () => ({ active: true, name: 'svc', modes: 1, agentId: 7n, price }) },
    payments: {
      get: async () => (
        sdkCalls++,
        { finality: 'confirmed', amountAtomic: price, mode: 'direct', receiptStatus: 'settled' }
      ),
      verify: async () => ({ match: true }),
    },
    requests: { status: async () => ({ paymentId: PID, serviceId: SERVICE }) },
  } as unknown as ChainPe;
}

/** A raw request: `path` goes on the request line exactly as given (fetch would normalise it). */
function send(proxy: Proxy, path: string, method = 'POST', paid = true): Promise<{ status: number; body: string }> {
  const rid = `0x${(++n).toString(16).padStart(64, '0')}`;
  return new Promise((res, rej) => {
    const r = request(
      {
        host: '127.0.0.1',
        port: portOf(proxy.server),
        path,
        method,
        headers: paid ? { 'x-chainpe-request-id': rid, 'x-chainpe-payment-id': PID } : {},
      },
      (m) => {
        let body = '';
        m.on('data', (d: Buffer) => (body += d.toString()));
        m.on('end', () => res({ status: m.statusCode!, body }));
      },
    );
    r.on('error', rej);
    r.end(method === 'GET' ? undefined : '{}');
  });
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'chainpe-upstream-'));
  backend = createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    if (redirectTo && !req.url!.includes('moved')) {
      res.writeHead(307, { location: redirectTo }).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
  });
  victim = createServer((req, res) => {
    victimHits.push(req.url!);
    res.writeHead(200).end('secret');
  });
  await new Promise<void>((r) => backend.listen(0, '127.0.0.1', r));
  await new Promise<void>((r) => victim.listen(0, '127.0.0.1', r));
  const base = { ctx: { home: dir } as Context, serviceId: SERVICE, port: 0 };
  plain = await startProxy({ ...base, cp: stubSdk(), target: `http://127.0.0.1:${portOf(backend)}` });
  pinned = await startProxy({ ...base, cp: stubSdk(), target: `http://127.0.0.1:${portOf(backend)}/price-feed` });
});

beforeEach(() => {
  hits = [];
  victimHits = [];
  sdkCalls = 0;
  redirectTo = undefined;
});

afterAll(async () => {
  await plain?.close();
  await pinned?.close();
  await new Promise((r) => backend?.close(r));
  await new Promise((r) => victim?.close(r));
  rmSync(dir, { recursive: true, force: true });
});

describe('the upstream origin is pinned to --target', () => {
  it.each([
    ['protocol-relative', (v: string) => `//${v}/x`],
    ['backslash', (v: string) => `/\\${v}/x`],
    ['absolute form', (v: string) => `http://${v}/x`],
  ])('%s request target → 400, no fetch, payment not looked at', async (_n, mk) => {
    for (const p of [plain, pinned]) {
      const r = await send(p, mk(`127.0.0.1:${portOf(victim)}`));
      expect(r.status).toBe(400);
      expect(JSON.parse(r.body).error.code).toBe('INVALID_PATH');
    }
    expect(victimHits).toEqual([]);
    expect(hits).toEqual([]);
    expect(sdkCalls).toBe(0);
  });

  it('a redirect to another origin is not followed and the request is not marked as served', async () => {
    redirectTo = `http://127.0.0.1:${portOf(victim)}/steal`;
    const before = plain.store.size;
    const r = await send(plain, '/x');
    expect(r.status).toBe(502);
    expect(r.body).not.toContain('secret');
    expect(victimHits).toEqual([]);
    expect(plain.store.size).toBe(before);
  });

  it('a redirect on the same origin still works (method kept on 307)', async () => {
    redirectTo = '/moved?q=1';
    const r = await send(plain, '/x');
    expect(r.status).toBe(200);
    expect(hits).toEqual(['POST /x', 'POST /moved?q=1']);
  });
});

describe('a --target with a path serves only that path', () => {
  it('the target path maps once (not /price-feed/price-feed); sub-paths and queries pass', async () => {
    for (const p of ['/price-feed', '/price-feed/', '/price-feed/btc?x=1', '/price-feed?y=2'])
      expect((await send(pinned, p)).status).toBe(200);
    expect(hits).toEqual(['POST /price-feed', 'POST /price-feed/', 'POST /price-feed/btc?x=1', 'POST /price-feed?y=2']);
  });

  it.each([
    '/research',
    '/',
    '/price-feedx',
    '/price-feed/../research',
    '/price-feed/%2e%2e/research',
    '/price-feed\\..\\research',
    '/price-feed/..%2fresearch',
    '/price-feed/..;/research',
    '/price-feed/%252e%252e/research',
    '/price-feed/..%252fresearch',
  ])('%s → refused before the payment is checked', async (p) => {
    const r = await send(pinned, p);
    expect(r.status).toBe(404);
    expect(hits).toEqual([]);
    expect(sdkCalls).toBe(0);
    expect((await send(pinned, p, 'GET', false)).status).toBe(404); // no quote for a path this service does not sell
  });

  it('a same-origin redirect out of the path is not followed', async () => {
    redirectTo = '/research-moved';
    expect((await send(pinned, '/price-feed')).status).toBe(502);
    expect(hits).toEqual(['POST /price-feed']);
  });

  it('a target without a path keeps every path', async () => {
    expect((await send(plain, '/research?a=b')).status).toBe(200);
    expect(hits).toEqual(['POST /research?a=b']);
  });

  it('upstreamUrl: trailing slash on the target path, non-path request targets', () => {
    const t = new URL('http://h:1/api/');
    expect(upstreamUrl('/api', t)).toMatchObject({ pathname: '/api' });
    expect(upstreamUrl('/api/x', t)).toMatchObject({ pathname: '/api/x' });
    expect(upstreamUrl('/apix', t)).toBe('not_found');
    expect(upstreamUrl('*', t)).toBe('invalid');
  });
});
