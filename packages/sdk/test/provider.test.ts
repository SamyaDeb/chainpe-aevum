/**
 * `requirePayment` and `withEvidence` in a real Express app, on the local stack with 3 confirmations: 402 with both offers,
 * x402 payments served once and only after the confirmations, retry after a failure, price changes, a lying facilitator, escrow evidence.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type Express } from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  freePort,
  mine,
  newActor,
  publishService,
  registerAgent,
  send,
  serviceInput,
  x402Payment,
  type Actor,
} from '@chainpe-aevum/devkit';
import {
  requireContract,
  serviceRegistryAbi,
  x402Decode,
  x402Encode,
  X402_LOOKBACK_BLOCKS,
  type Hex32,
  type X402PaymentRequired,
  type X402SettleResponse,
} from '@chainpe-aevum/shared';
import { ChainPe } from '../src/index.ts';
import { paymentOf, requirePayment, withEvidence } from '../src/provider.ts';
import { startStack, type Stack } from './stack.ts';

const PRICE = 50_000n;
let s: Stack;
let seller: Actor, payer: Actor;
let cp: ChainPe;
let agentId: bigint;
let direct: Hex32, escrow: Hex32;
let app: Express, server: Server, base: string, dir: string;
const hits = { n: 0, status: 200, delayMs: 0 };

const header = async (o: Partial<Parameters<typeof x402Payment>[2]> = {}) =>
  x402Encode((await x402Payment(s.dc, payer, { serviceId: direct, ...o })).body.paymentPayload);
const ask = (sig?: string, path = '/direct', init: RequestInit = {}) =>
  fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(sig ? { 'PAYMENT-SIGNATURE': sig } : {}) },
    body: '{"q":1}',
    ...init,
  });
const code = async (r: Response) => ((await r.json()) as { error?: { code: string } }).error?.code;
const required = (r: Response) => x402Decode(r.headers.get('PAYMENT-REQUIRED')!) as X402PaymentRequired;
const response = (r: Response) => x402Decode(r.headers.get('PAYMENT-RESPONSE')!) as X402SettleResponse;
const relayed = () => s.dc.publicClient.getTransactionCount({ address: s.relayer.account.address });
const until = async (f: () => Promise<boolean> | boolean) => {
  for (let i = 0; i < 400 && !(await f()); i++) await new Promise((r) => setTimeout(r, 50));
  expect(await f()).toBe(true);
};
const registry = (fn: string, args: unknown[]) =>
  send(s.dc, seller, requireContract(s.dc.cfg, 'serviceRegistry'), serviceRegistryAbi, fn, args);

beforeAll(async () => {
  s = await startStack({ confirmations: 3 });
  dir = mkdtempSync(join(tmpdir(), 'chainpe-provider-'));
  seller = await newActor(s.dc);
  agentId = await registerAgent(s.dc, seller);
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  direct = await publishService(s.dc, seller, agentId, {
    name: 'answers',
    price: PRICE,
    modes: 1,
    endpoint: `${base}/direct`,
  });
  escrow = await publishService(s.dc, seller, agentId, {
    name: 'reports',
    price: PRICE,
    modes: 2,
    endpoint: `${base}/escrow`,
  });
  cp = await new ChainPe({
    network: s.dc.cfg,
    rpcUrl: s.dc.rpcUrl,
    account: seller.account,
    agentId,
    apiUrl: s.apiUrl,
    apiKey: await s.apiKeyFor(seller.account),
  }).init();
  app = express();
  app.post('/direct', requirePayment({ cp, serviceName: 'answers', storeDir: dir }), async (req, res) => {
    hits.n++;
    const { status } = hits;
    if (hits.delayMs) await new Promise((r) => setTimeout(r, hits.delayMs));
    res.status(status).json({ answer: 42, via: paymentOf(req)?.via });
  });
  app.post(
    '/escrow',
    requirePayment({ cp, serviceId: escrow, storeDir: dir }),
    express.json(),
    withEvidence(cp, async (req: express.Request, res: express.Response) => {
      hits.n++;
      res.status(hits.status).json({ echo: req.body });
    }),
  );
  // a second route for the same service: its own middleware, the same store folder
  app.post('/twin', requirePayment({ cp, serviceId: direct, storeDir: dir }), (_req, res) => {
    hits.n++;
    res.json({ twin: true });
  });
  app.post(
    '/unpaid',
    withEvidence(cp, (_req, res: express.Response) => res.json({})),
  );
  server = await new Promise<Server>((r) => {
    const x = app.listen(port, '127.0.0.1', () => r(x));
  });
});
afterAll(async () => {
  await new Promise((r) => server?.close(r));
  await s?.stop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});
beforeEach(async () => {
  payer = await newActor(s.dc, 10_000_000n);
  Object.assign(hits, { n: 0, status: 200, delayMs: 0 });
});

describe('requirePayment', () => {
  it('402 carries the ChainPe quote as before and the standard x402 v2 offer', async () => {
    const r = await ask();
    expect(r.status).toBe(402);
    const body = (await r.json()) as { chainpe: Record<string, unknown> };
    expect(body.chainpe).toMatchObject({ version: 1, serviceId: direct, amountAtomic: '50000', modes: ['direct'] });
    expect(JSON.parse(Buffer.from(r.headers.get('X-ChainPe-Quote')!, 'base64').toString())).toEqual(body);
    expect(required(r)).toMatchObject({
      x402Version: 2,
      resource: { url: `${base}/direct`, serviceName: 'answers' },
      accepts: [
        {
          scheme: 'exact',
          network: 'eip155:31337',
          amount: '50000',
          asset: s.dc.cfg.paymentTokens[0]!.address,
          payTo: seller.address,
          extra: { name: 'tUSD8', version: '2', paymentFlow: 'upfront', serviceId: direct },
        },
      ],
      extensions: { chainpe: { info: body.chainpe } },
    });
    // an escrow-only service has no x402 offer
    expect((await ask(undefined, '/escrow')).headers.get('PAYMENT-REQUIRED')).toBeNull();
    expect(hits.n).toBe(0);
  });

  it('serves an x402 payment only after the confirmations, once', async () => {
    const sig = await header();
    const before = await relayed();
    s.mining.pause();
    const first = ask(sig);
    await until(async () => (await relayed()) === before + 1);
    await new Promise((r) => setTimeout(r, 1500)); // mined, 1 confirmation
    expect(hits.n).toBe(0);
    expect(await code(await ask(sig))).toBe('REQUEST_IN_PROGRESS');
    s.mining.resume();
    const r = await first;
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ answer: 42, via: 'x402' });
    expect(response(r)).toMatchObject({ success: true, payer: payer.address, amount: '50000' });
    expect(r.headers.get('PAYMENT-RESPONSE')).toBeTruthy();
    const again = await ask(sig);
    expect([again.status, await code(again)]).toEqual([409, 'ALREADY_SERVED']);
    expect(hits.n).toBe(1);
    expect(await relayed()).toBe(before + 1);
  });

  it('parallel requests with one payment reach the handler once', async () => {
    hits.delayMs = 300;
    const sig = await header();
    const rs = await Promise.all([ask(sig), ask(sig), ask(sig), ask(sig)]);
    expect(rs.map((r) => r.status).sort()).toEqual([200, 409, 409, 409]);
    expect(hits.n).toBe(1);
  });

  it('a failing handler leaves the payment usable: the retry is served without a second transfer', async () => {
    hits.status = 500;
    const sig = await header();
    const before = await relayed();
    const failed = await ask(sig);
    expect(failed.status).toBe(500);
    expect(response(failed).success).toBe(true); // paid: the payer learns the transaction
    hits.status = 200;
    expect((await ask(sig)).status).toBe(200);
    expect(await relayed()).toBe(before + 1);
    expect((await ask(sig)).status).toBe(409);
  });

  it('a paid retry long after the transfer (its log is out of the search range) is still served, without a second transfer', async () => {
    hits.status = 500;
    const sig = await header();
    const before = await relayed();
    expect((await ask(sig)).status).toBe(500);
    await mine(s.dc.rpcUrl, parseInt(X402_LOOKBACK_BLOCKS.toString(), 10) + 20);
    hits.status = 200;
    expect((await ask(sig)).status).toBe(200);
    expect(await relayed()).toBe(before + 1);
    expect((await ask(sig)).status).toBe(409);
  });

  it('a payer who disconnects does not get the work done twice', async () => {
    const sig = await header();
    hits.delayMs = 1000;
    const c = new AbortController();
    const gone = ask(sig, '/direct', { signal: c.signal }).catch(() => 'aborted');
    await until(() => hits.n === 1);
    c.abort();
    expect(await gone).toBe('aborted');
    expect([409]).toContain((await ask(sig)).status); // still running
    await new Promise((r) => setTimeout(r, 1300));
    expect(await code(await ask(sig))).toBe('ALREADY_SERVED');
    expect(hits.n).toBe(1);
  });

  it('a payer who hangs up while the payment settles: the handler never runs, and the retry is served with the same payment', async () => {
    const sig = await header();
    const before = await relayed();
    s.mining.pause();
    const c = new AbortController();
    const gone = ask(sig, '/direct', { signal: c.signal }).catch(() => 'aborted');
    await until(async () => (await relayed()) === before + 1);
    c.abort();
    expect(await gone).toBe('aborted');
    s.mining.resume();
    let r = await ask(sig);
    for (let i = 0; i < 60 && r.status === 409; i++) {
      expect(await code(r)).toBe('REQUEST_IN_PROGRESS');
      await new Promise((x) => setTimeout(x, 200));
      r = await ask(sig);
    }
    expect(r.status).toBe(200);
    expect(hits.n).toBe(1);
    expect(await relayed()).toBe(before + 1);
  });

  it('two middleware instances for one service serve one payment once, one after the other and in parallel', async () => {
    const sig = await header();
    expect((await ask(sig, '/direct')).status).toBe(200);
    expect(await code(await ask(sig, '/twin'))).toBe('ALREADY_SERVED');
    const both = await header();
    const rs = await Promise.all([ask(both, '/direct'), ask(both, '/twin')]);
    expect(rs.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(hits.n).toBe(2);
  });

  /** an app whose ChainPe API is replaced */
  const withApi = async (api: Record<string, unknown>, f: (url: string) => Promise<void>) => {
    const other = Object.create(cp, { api: { value: { baseUrl: s.apiUrl, ...api } } }) as ChainPe;
    const mw = requirePayment({ cp: other, serviceId: direct, storeDir: join(dir, `api-${Date.now()}`) });
    const a2 = express().post('/', mw, (_q, r) => void r.json({ goods: hits.n++ }));
    const srv = await new Promise<Server>((r) => {
      const x = a2.listen(0, '127.0.0.1', () => r(x));
    });
    await f(`http://127.0.0.1:${(srv.address() as { port: number }).port}/`);
    await new Promise((x) => srv.close(x));
  };
  const supported = async () => ({ kinds: [{ x402Version: 2, scheme: 'exact', network: 'eip155:31337' }] });

  it.each(['settlement_pending', 'unexpected_settle_error'])(
    '%s is 503 "send the same payment again", never a new offer',
    async (errorReason) => {
      const post = async () => ({ success: false, errorReason, transaction: '0xabc', network: 'eip155:31337' });
      await withApi({ get: supported, post }, async (url) => {
        const r = await fetch(url, { method: 'POST', headers: { 'PAYMENT-SIGNATURE': await header() } });
        expect([r.status, r.headers.get('Retry-After'), r.headers.get('PAYMENT-REQUIRED')]).toEqual([503, '5', null]);
        expect(response(r)).toMatchObject({ success: false, errorReason, transaction: '0xabc' });
        expect(((await r.json()) as { error: { message: string } }).error.message).toContain(
          'do not sign a new payment',
        );
      });
    },
  );

  it('an API without x402 (or switched off): the plain ChainPe quote, no x402 offer', async () => {
    for (const get of [
      async () => Promise.reject(new Error('404')),
      async () => ({ kinds: [{ scheme: 'exact', network: 'eip155:1' }] }),
    ])
      await withApi({ get }, async (url) => {
        const r = await fetch(url, { method: 'POST' });
        expect([r.status, r.headers.get('PAYMENT-REQUIRED')]).toEqual([402, null]);
        expect(r.headers.get('X-ChainPe-Quote')).toBeTruthy();
      });
  });

  it('a payment that cannot work does not reach the facilitator', async () => {
    let calls = 0;
    const post = async () => (calls++, { success: false });
    const now = (await s.dc.publicClient.getBlock()).timestamp;
    const poor = await newActor(s.dc, PRICE - 1n);
    const poorHeader = x402Encode((await x402Payment(s.dc, poor, { serviceId: direct })).body.paymentPayload);
    await withApi({ get: supported, post }, async (url) => {
      for (const [sig, why] of [
        [poorHeader, 'insufficient_funds'],
        [await header({ validBefore: now + 10n }), 'invalid_exact_evm_payload_authorization_valid_before'],
      ] as const) {
        const r = await fetch(url, { method: 'POST', headers: { 'PAYMENT-SIGNATURE': sig } });
        expect([r.status, response(r).errorReason]).toEqual([402, why]);
        expect(r.headers.get('PAYMENT-REQUIRED')).toBeTruthy();
      }
    });
    expect(calls).toBe(0);
  });

  it('price, payTo and active are re-read per request: a stale offer is refused with the new price and nothing is sent', async () => {
    const before = await relayed();
    const stale = await header();
    const input = { name: 'answers', modes: 1 as const, endpoint: `${base}/direct` };
    await registry('updateService', [direct, serviceInput({ ...input, price: PRICE * 2n })]);
    const r = await ask(stale);
    expect(r.status).toBe(402);
    expect(response(r)).toMatchObject({
      success: false,
      errorReason: 'invalid_exact_evm_payload_authorization_value_mismatch',
    });
    expect(required(r).accepts[0]!.amount).toBe('100000');
    expect(((await r.json()) as { chainpe: { amountAtomic: string } }).chainpe.amountAtomic).toBe('100000');
    await registry('updateService', [direct, serviceInput({ ...input, price: PRICE })]);
    await registry('setServiceActive', [direct, false]);
    const paused = await ask(stale);
    expect(paused.status).toBe(402);
    expect(paused.headers.get('PAYMENT-REQUIRED')).toBeNull();
    await registry('setServiceActive', [direct, true]);
    expect((await ask(await header({ to: payer.address }))).status).toBe(402); // pays the payer itself
    expect((await ask('not base64 json')).status).toBe(400);
    const forged = x402Decode(stale) as { payload: { authorization: { nonce: string } } };
    forged.payload.authorization.nonce = `0x${'05'.repeat(32)}`;
    expect(response(await ask(x402Encode(forged))).errorReason).toBe('invalid_exact_evm_payload_signature');
    expect(hits.n).toBe(0);
    expect(await relayed()).toBe(before);
  });

  it('the facilitator’s word is not enough: without the transfer on chain nothing is served', async () => {
    const other = await s.dc.publicClient.getBlock({ blockNumber: 5n, includeTransactions: true });
    const tx = other.transactions[0]!.hash; // a real, confirmed, unrelated transaction
    const lying = Object.create(cp, {
      api: {
        value: { baseUrl: s.apiUrl, post: async () => ({ success: true, transaction: tx, network: 'eip155:31337' }) },
      },
    }) as ChainPe;
    const mw = requirePayment({ cp: lying, serviceId: direct, storeDir: join(dir, 'lying') });
    const a2 = express().post('/', mw, (_q, r) => void r.json({ goods: hits.n++ }));
    const srv = await new Promise<Server>((r) => {
      const x = a2.listen(0, '127.0.0.1', () => r(x));
    });
    const r = await fetch(`http://127.0.0.1:${(srv.address() as { port: number }).port}/`, {
      method: 'POST',
      headers: { 'PAYMENT-SIGNATURE': await header() },
    });
    expect([r.status, await code(r)]).toEqual([502, 'PAYMENT_UNVERIFIED']);
    expect(hits.n).toBe(0);
    await new Promise((x) => srv.close(x));
  });
});

it('the README example runs: 402, then paid with x402', async () => {
  const md = readFileSync(fileURLToPath(new URL('../README.md', import.meta.url)), 'utf8');
  const port = await freePort();
  // the only changes: the local chain instead of Aevum, a free port, the test's store folder
  const src = /```ts\n([\s\S]*?)```/
    .exec(md)![1]!
    .replace("network: 'aevum-testnet'", 'network: globalThis.__cfg, rpcUrl: globalThis.__cfg.rpcUrl')
    .replace(
      'requirePayment({ cp, serviceId })',
      `requirePayment({ cp, serviceId, storeDir: ${JSON.stringify(join(dir, 'readme'))} })`,
    )
    .replace('listen(3000)', `listen(${port})`);
  const file = fileURLToPath(new URL(`./.readme-${process.pid}.ts`, import.meta.url));
  writeFileSync(file, src);
  Object.assign(globalThis, { __cfg: s.dc.cfg });
  Object.assign(process.env, { CHAINPE_API_URL: s.apiUrl, SERVICE_ID: direct });
  try {
    const { server: example } = (await import(/* @vite-ignore */ file)) as { server: Server };
    const url = `http://127.0.0.1:${port}/price`;
    expect((await fetch(url, { method: 'POST' })).status).toBe(402);
    const paid = await fetch(url, { method: 'POST', headers: { 'PAYMENT-SIGNATURE': await header() } });
    expect([paid.status, await paid.json()]).toEqual([200, { btc: '97000' }]);
    await new Promise((r) => example.close(r));
  } finally {
    rmSync(file, { force: true });
  }
});

describe('withEvidence', () => {
  it('escrow: the output is buffered, evidence submitted, then the answer leaves with its hash; a failing handler submits nothing', async () => {
    const consumer = await new ChainPe({
      network: s.dc.cfg,
      rpcUrl: s.dc.rpcUrl,
      account: payer.account,
      apiUrl: s.apiUrl,
      apiKey: await s.apiKeyFor(payer.account),
    }).init();
    await until(async () => !!(await consumer.services.get(escrow).catch(() => null)));
    hits.status = 503;
    const r = await consumer.request(escrow, { body: { q: 'x' }, maxAmount: PRICE, timeoutMs: 60_000 });
    expect(r.response.status).toBe(503);
    expect((await consumer.payments.get(r.paymentId)).escrowStatus).toBe('funded');
    hits.status = 200;
    const ok = await fetch(`${base}/escrow`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-chainpe-request-id': r.requestId,
        'x-chainpe-payment-id': r.paymentId,
      },
      body: '{"q":"x"}',
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ echo: { q: 'x' } });
    const hash = ok.headers.get('X-ChainPe-Evidence-Hash');
    await until(async () => (await consumer.payments.get(r.paymentId)).escrowStatus === 'submitted');
    const status = (await consumer.requests.status(r.requestId)) as unknown as { evidence?: { hash?: string } };
    expect(JSON.stringify(status)).toContain(hash!);
  });

  it('refuses to run without requirePayment', async () => {
    expect((await ask(undefined, '/unpaid')).status).toBe(500);
  });
});
