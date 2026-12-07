/**
 * E2E-02 ★ Direct EIP-3009 payment (the fallback demo): A's EOA pays 0.05 direct through the relayer (gasless), B's proxy serves
 * after `confirmed`, A confirms the service (SATISFIED → FeedbackEligible level 1) and rates it; the feedback is counted.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freePort } from '@chainpe-aevum/devkit';
import { chainPePaymentAbi, requireContract, toAtomic, type Hex32 } from '@chainpe-aevum/shared';
import { researchMeta, waitFor } from '../lib/fixtures.ts';
import { api, events, startProviderProxy, tusd8, type ProviderProxy } from '../lib/io.ts';
import { checkInvariants, setup, type Scenario } from '../lib/scenario.ts';
import { sql } from '../lib/stack.ts';

const PRICE = toAtomic('0.05');
let c: Scenario;
let direct: Hex32;
let proxy: ProviderProxy;
let requestId: Hex32, paymentId: Hex32;

beforeAll(async () => {
  c = await setup({ proxy: false, session: false });
  const port = await freePort();
  direct = (
    await c.providerB.services.publish(
      {
        name: 'research-direct',
        price: PRICE,
        category: 'research',
        modes: ['direct'],
        endpoint: `http://127.0.0.1:${port}/research`,
        metadata: researchMeta('research-direct', PRICE, ['direct']),
      },
      c.agentB,
    )
  ).serviceId;
  await waitFor(async () => !!(await c.consumerA.services.get(direct).catch(() => null)), 60_000, 'service indexed');
  proxy = await startProviderProxy(c.s, {
    key: c.f.ownerBKey,
    apiKey: await c.s.apiKeyFor(c.f.ownerB),
    serviceId: direct,
    target: c.backend.url,
    port,
  });
}, 300_000);

afterAll(async () => {
  await proxy?.close();
  await c?.stop();
});

describe('E2E-02 direct payment', () => {
  it('A pays 0.05 direct via the relayer (gasless): PaymentSettled, confirmed, served once by the proxy', async () => {
    const gas0 = await c.s.dc.publicClient.getBalance({ address: c.f.ownerA.address });
    const b0 = await tusd8(c.s, c.f.walletB.address);
    const a0 = await tusd8(c.s, c.f.ownerA.address);
    const r = await c.consumerA.request<{ answer: string }>(direct, {
      body: { question: 'fallback demo' },
      mode: 'direct',
      maxAmount: PRICE,
      timeoutMs: 60_000,
    });
    requestId = r.requestId;
    paymentId = r.paymentId;
    expect(r.response.status).toBe(200);
    expect(r.body.answer).toContain('ERC-8004');
    // chain
    const pay = requireContract(c.s.dc.cfg, 'chainPePayment');
    const [settled] = await events<{ amount: bigint; payTo: string; relayer: string; payer: string }>(
      c.s,
      pay,
      chainPePaymentAbi,
      'PaymentSettled',
      { paymentId },
    );
    expect(settled!.args).toMatchObject({ amount: PRICE, payTo: c.f.walletB.address, payer: c.f.ownerA.address });
    expect(settled!.args.relayer.toLowerCase()).toBe(c.s.relayerAddress.toLowerCase());
    expect(await tusd8(c.s, c.f.walletB.address)).toBe(b0 + PRICE);
    expect(await tusd8(c.s, c.f.ownerA.address)).toBe(a0 - PRICE);
    expect(await c.s.dc.publicClient.getBalance({ address: c.f.ownerA.address })).toBe(gas0); // gasless
    // DB + API
    const [p] = await c.s.q<{ mode: string; receipt_status: string; amount_atomic: string }>(
      sql`SELECT mode, receipt_status, amount_atomic::text FROM payments WHERE payment_id = ${paymentId}`,
    );
    expect(p).toMatchObject({ mode: 'direct', receipt_status: 'settled', amount_atomic: '50000' });
    const a = await api<{ finality: string; confirmations: number; receiptStatus: string }>(
      c.s,
      `/payments/${paymentId}`,
    );
    expect(a.body).toMatchObject({ receiptStatus: 'settled' });
    expect(a.body.confirmations).toBeGreaterThanOrEqual(3);
    expect((await c.consumerA.payments.verify(paymentId)).match).toBe(true);
    // the proxy forwarded exactly once (direct: no completion evidence)
    expect(c.backend.hits).toBe(1);
    expect(proxy.stats).toMatchObject({ served: 1, completions: 0 });
    const again = await fetch(`${proxy.url}/research`, {
      method: 'POST',
      headers: { 'x-chainpe-request-id': requestId, 'x-chainpe-payment-id': paymentId },
      body: '{}',
    });
    expect(again.status).toBe(409);
    expect(c.backend.hits).toBe(1);
  });

  it('confirmService(SATISFIED) → FeedbackEligible(level 1); feedback 90 counted at level 1', async () => {
    const tx = await c.consumerA.requests.confirm(paymentId, 'direct', { requestId });
    expect(tx).toMatch(/^0x[0-9a-f]{64}$/);
    const pay = requireContract(c.s.dc.cfg, 'chainPePayment');
    const [conf] = await events<{ outcome: number }>(c.s, pay, chainPePaymentAbi, 'ServiceConfirmed', { paymentId });
    expect(conf!.args.outcome).toBe(1); // SATISFIED
    const [fe] = await events<{ evidenceLevel: number; client: string }>(
      c.s,
      pay,
      chainPePaymentAbi,
      'FeedbackEligible',
      { requestId },
    );
    expect(fe!.args).toMatchObject({ evidenceLevel: 1, client: c.f.ownerA.address });
    await waitFor(async () => (await c.consumerA.requests.status(requestId)).status === 'confirmed');
    expect(await c.consumerA.requests.status(requestId)).toMatchObject({
      outcome: 'satisfied',
      feedbackEligible: true,
    });
    await c.consumerA.reputation.give(requestId, 90, 'fast and cited');
    await waitFor(
      async () =>
        (await c.s.q(sql`SELECT 1 FROM reputation_feedback WHERE request_id = ${requestId} AND counted`)).length === 1,
      60_000,
      'feedback counted',
    );
    const [req] = await c.s.q<{ evidence_level: number; outcome: string }>(
      sql`SELECT evidence_level, outcome FROM service_requests WHERE request_id = ${requestId}`,
    );
    expect(req).toMatchObject({ evidence_level: 1, outcome: 'satisfied' });
    const rep = await api<{ counted: number }>(c.s, `/agents/${c.agentB}/reputation`);
    expect(rep.body.counted).toBe(1);
    await checkInvariants(c.s, [c.f.ownerA.address]);
  });
});
