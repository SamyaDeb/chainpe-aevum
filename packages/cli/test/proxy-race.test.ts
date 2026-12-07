/**
 * A1 (M4): the served-once race. N requests sent at the same time with the same requestId reach the backend exactly once.
 * Unit test with a stub SDK (no chain): each SDK call awaits a timer, so the requests interleave at every await, as they did
 * with the real API.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ChainPe } from '@chainpe-aevum/sdk';
import type { Hex32 } from '@chainpe-aevum/shared';
import type { Context } from '../src/context.ts';
import { startProxy } from '../src/proxy.ts';

const SERVICE = `0x${'11'.repeat(32)}` as Hex32;
const RID = `0x${'22'.repeat(32)}`;
const PID = `0x${'33'.repeat(32)}`;
const tick = () => new Promise((r) => setTimeout(r, 5));

let hits = 0;
let backendStatus = 200;
let backend: Server;
let dir: string;
let proxy: Awaited<ReturnType<typeof startProxy>>;

function stubSdk(): ChainPe {
  const price = 50_000n;
  return {
    api: { baseUrl: 'http://127.0.0.1:1/v1' },
    cfg: { caip2: 'eip155:31337', paymentTokens: [{ address: `0x${'44'.repeat(20)}` }] },
    services: { getOnChain: async () => ({ active: true, name: 'svc', modes: 1, agentId: 7n, price }) },
    payments: {
      get: async () => (
        await tick(),
        { finality: 'confirmed', amountAtomic: price, mode: 'direct', receiptStatus: 'settled' }
      ),
      verify: async () => (await tick(), { match: true }),
    },
    requests: {
      status: async () => (
        await tick(),
        { paymentId: PID, serviceId: SERVICE, status: 'paid', amountAtomic: '50000', deadlines: { completion: null } }
      ),
    },
  } as unknown as ChainPe;
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'chainpe-race-'));
  backend = createServer((_req, res) => {
    hits++;
    setTimeout(() => res.writeHead(backendStatus, { 'content-type': 'application/json' }).end('{"ok":true}'), 50);
  });
  await new Promise<void>((r) => backend.listen(0, '127.0.0.1', r));
  const port = (backend.address() as { port: number }).port;
  proxy = await startProxy({
    ctx: { home: dir } as Context,
    cp: stubSdk(),
    target: `http://127.0.0.1:${port}`,
    serviceId: SERVICE,
    port: 0,
  });
});

afterAll(async () => {
  await proxy?.close();
  await new Promise((r) => backend?.close(r));
  rmSync(dir, { recursive: true, force: true });
});

const send = (rid = RID) =>
  fetch(`http://127.0.0.1:${(proxy.server.address() as { port: number }).port}/x`, {
    method: 'POST',
    headers: { 'x-chainpe-request-id': rid, 'x-chainpe-payment-id': PID },
    body: '{}',
  }).then(async (r) => ({ status: r.status, body: (await r.json()) as { error?: { code: string } } }));

describe('A1 served-once race', () => {
  it('backend 5xx releases the reservation: a retry is forwarded', async () => {
    backendStatus = 500;
    const rid = `0x${'55'.repeat(32)}`;
    expect((await send(rid)).status).toBe(500);
    backendStatus = 200;
    expect((await send(rid)).status).toBe(200);
    expect(hits).toBe(2);
    hits = 0;
  });

  it('N = 5 parallel requests with the same headers → backend hit once, one 2xx, four 409 REQUEST_IN_PROGRESS', async () => {
    const results = await Promise.all([send(), send(), send(), send(), send()]);
    expect(hits).toBe(1);
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    const refused = results.filter((r) => r.status === 409);
    expect(refused).toHaveLength(4);
    for (const r of refused) expect(r.body.error?.code).toBe('REQUEST_IN_PROGRESS');
    // persisted after the 2xx: a later request is ALREADY_SERVED
    const later = await send();
    expect(later.status).toBe(409);
    expect(later.body.error?.code).toBe('ALREADY_SERVED');
    expect(proxy.store.has(RID)).toBe(true);
  });
});
