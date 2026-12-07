/**
 * SDK-01 (direct + escrow, no policy): dev chain + API + indexer + relayer. A tiny provider server (built with the provider side of the
 * SDK) checks the payment through the API, answers, and for escrow builds evidence and submits completion. The consumer uses
 * `cp.request()`; self-submit is covered too.
 */
import { createServer, type Server } from 'node:http';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freePort, fundAccount } from '@chainpe-aevum/devkit';
import { ChainPeError, identityRegistryAbi, requireContract, toAtomic } from '@chainpe-aevum/shared';
import { ChainPe } from '../src/index.ts';
import { startStack, type Stack } from './stack.ts';

let s: Stack;
let provider: ChainPe, consumer: ChainPe, selfConsumer: ChainPe;
let server: Server;
let endpoint: string;
let direct: `0x${string}`, escrow: `0x${string}`;
const served = new Set<string>();

beforeAll(async () => {
  s = await startStack();
  const pAcct = privateKeyToAccount(generatePrivateKey());
  const cAcct = privateKeyToAccount(generatePrivateKey());
  const sAcct = privateKeyToAccount(generatePrivateKey());
  await fundAccount(s.dc, pAcct.address, {});
  await fundAccount(s.dc, cAcct.address, { tusd8: 5_000_000n, native: 0n }); // gasless consumer: no native at all
  await fundAccount(s.dc, sAcct.address, { tusd8: 5_000_000n });
  const opts = { network: s.dc.cfg, rpcUrl: s.dc.rpcUrl };
  provider = await new ChainPe({ ...opts, account: pAcct, apiUrl: s.apiUrl, apiKey: await s.apiKeyFor(pAcct) }).init();
  consumer = await new ChainPe({ ...opts, account: cAcct, apiUrl: s.apiUrl, apiKey: await s.apiKeyFor(cAcct) }).init();
  selfConsumer = new ChainPe({ ...opts, account: sAcct, submit: 'self' });

  const port = await freePort();
  endpoint = `http://127.0.0.1:${port}/research`;
  server = createServer(async (req, res) => {
    const rid = req.headers['x-chainpe-request-id'] as `0x${string}`;
    const pid = req.headers['x-chainpe-payment-id'] as `0x${string}`;
    try {
      const p = await provider.payments.get(pid);
      const ok =
        p.finality !== 'included' &&
        (p.mode === 'direct' ? p.receiptStatus === 'settled' : p.escrowStatus === 'funded');
      if (!ok || served.has(rid)) {
        res.writeHead(402).end(JSON.stringify({ error: 'payment required' }));
        return;
      }
      served.add(rid);
      const out = JSON.stringify({ answer: 'ERC-8004 adoption is growing', sources: 4 });
      if (p.mode === 'escrow') {
        const ev = provider.requests.buildEvidence({
          requestId: rid,
          paymentId: pid,
          serviceId: escrow,
          providerAgentId: provider.agentId!,
          output: out,
          startedAt: new Date(),
          finishedAt: new Date(),
        });
        await provider.requests.submitCompletion(pid, ev);
        res.setHeader('x-chainpe-evidence-hash', ev.hash);
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(out);
    } catch (e) {
      res.writeHead(500).end(String(e));
    }
  });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));

  const reg = await provider.agents.register({
    name: 'Atlas',
    description: 'research',
    capabilities: ['research.summarize'],
    endpoint,
  });
  expect(reg.agentId).toBeGreaterThan(0n);
  // register() without a uri finishes the card: the registered URI is the final file that names this agent
  expect(reg.uriTxHash).toMatch(/^0x[0-9a-f]{64}$/);
  const tokenUri = await provider.publicClient.readContract({
    address: requireContract(provider.cfg, 'identityRegistry'),
    abi: identityRegistryAbi,
    functionName: 'tokenURI',
    args: [reg.agentId],
  });
  expect(tokenUri).toBe(reg.uri);
  const meta = (title: string, modes: Array<'direct' | 'escrow'>) => ({
    schema: 'chainpe.service.v1',
    name: title,
    category: 'research',
    title,
    description: 'cited research brief',
    pricing: { token: 'tUSD8', amountAtomic: '500000' },
    paymentModes: modes,
  });
  direct = (
    await provider.services.publish({
      name: 'research-direct',
      price: toAtomic('0.5'),
      category: 'research',
      modes: ['direct'],
      endpoint,
      metadata: meta('research-direct', ['direct']),
    })
  ).serviceId;
  escrow = (
    await provider.services.publish({
      name: 'research-escrow',
      price: toAtomic('0.5'),
      category: 'research',
      modes: ['escrow'],
      endpoint,
      completionWindowS: 60,
      reviewWindowS: 60,
      metadata: meta('research-escrow', ['escrow']),
    })
  ).serviceId;
  // wait until the indexer has the services (the API quotes from the index)
  for (let i = 0; i < 40; i++) {
    try {
      await consumer.services.get(escrow);
      await consumer.services.get(direct);
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 250));
    }
  }
}, 600_000);

afterAll(async () => {
  await new Promise((r) => server?.close(r));
  await s?.stop();
});

describe('SDK-01 (no policy)', () => {
  it('direct via the relayer: gasless consumer, confirmed payment, endpoint served, verify matches', async () => {
    const r = await consumer.request<{ answer: string }>(direct, {
      body: { question: 'ERC-8004?' },
      maxAmount: toAtomic('0.5'),
    });
    expect(r.response.status).toBe(200);
    expect(r.body.answer).toContain('ERC-8004');
    expect(r.mode).toBe('direct');
    const st = await consumer.payments.wait(r.paymentId, { finality: 'confirmed' });
    expect(st).toMatchObject({ mode: 'direct', receiptStatus: 'settled', amountAtomic: 500_000n });
    expect((await consumer.payments.verify(r.paymentId)).match).toBe(true);
    expect(await s.dc.publicClient.getBalance({ address: consumer.account!.address })).toBe(0n); // never paid gas
  });

  it('escrow via the relayer: evidence hash verified, auto-confirm releases the escrow', async () => {
    const r = await consumer.request(escrow, {
      body: { question: 'ERC-8004?' },
      maxAmount: toAtomic('0.5'),
      autoConfirm: 'never',
    });
    expect(r.evidence).toMatchObject({ matched: true });
    // the gasless consumer cannot send confirmCompletion itself (a vault session does it gaslessly: test/policy.test.ts): a funded EOA confirms here
    await fundAccount(s.dc, consumer.account!.address, { native: 10n ** 17n });
    for (let i = 0; i < 40 && (await consumer.requests.status(r.requestId)).status !== 'submitted'; i++)
      await new Promise((x) => setTimeout(x, 250));
    await consumer.requests.confirm(r.paymentId, 'escrow');
    for (let i = 0; i < 40 && (await consumer.requests.status(r.requestId)).status !== 'released'; i++)
      await new Promise((x) => setTimeout(x, 250));
    expect((await consumer.requests.status(r.requestId)).status).toBe('released');
    expect((await consumer.payments.verify(r.paymentId)).match).toBe(true);
  });

  it('self-submit without the API (payer pays gas), chain-only wait', async () => {
    const r = await selfConsumer.payments.pay(direct, { maxAmount: toAtomic('0.5') });
    expect(r.status).toMatchObject({ mode: 'direct', finality: 'confirmed', amountAtomic: 500_000n });
  });

  it('guards: maxAmount below the price refuses to sign', async () => {
    await expect(consumer.payments.pay(direct, { maxAmount: toAtomic('0.4') })).rejects.toMatchObject({
      code: 'MAX_AMOUNT_EXCEEDED',
    });
    await expect(consumer.payments.pay(direct, {} as never)).rejects.toBeInstanceOf(ChainPeError);
  });
});
