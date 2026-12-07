/**
 * E2E-13 Request griefing, full stack: A quotes a direct payment through the API; before A pays, an attacker copies A's
 * requestId and settles a 1-unit payment on a service of its own. A's payment still goes through the API + relayer (the contracts key
 * uniqueness by payer + payer agent + requestId), the API resolves the bare requestId to A's quoted request, and money invariants hold.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freePort, newActor, payDirect, publishService, registerAgent } from '@chainpe-aevum/devkit';
import { chainPePaymentAbi, requireContract, toAtomic, type Hex32 } from '@chainpe-aevum/shared';
import { researchMeta, waitFor } from '../lib/fixtures.ts';
import { api, events } from '../lib/io.ts';
import { checkInvariants, setup, type Scenario } from '../lib/scenario.ts';
import { sql } from '../lib/stack.ts';

const PRICE = toAtomic('0.05');
let c: Scenario;
let direct: Hex32;
let key: string;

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
  key = await c.s.apiKeyFor(c.f.ownerA);
}, 300_000);

afterAll(async () => c?.stop());

describe('E2E-13 request griefing', () => {
  it("an attacker pre-paying A's requestId does not block A, and the API still answers for A's request", async () => {
    const quote = await c.consumerA.payments.quote(direct, { mode: 'direct' });
    await c.consumerA.payments.checkQuote(quote, PRICE);

    // the attacker burns the leaked requestId with 1 unit on its own service (it would have been RequestAlreadyPaid for A before)
    const attacker = await newActor(c.s.dc, 1_000n);
    const attackerAgent = await registerAgent(c.s.dc, attacker);
    const cheap = await publishService(c.s.dc, attacker, attackerAgent, { name: 'cheap', price: 1n, modes: 1 });
    const relayer = await newActor(c.s.dc);
    const grief = await payDirect(c.s.dc, relayer, attacker, {
      serviceId: cheap,
      payeeAgentId: attackerAgent,
      payerAgentId: attackerAgent,
      payTo: attacker.address,
      amount: 1n,
      requestId: quote.requestId as Hex32,
    });
    expect(grief.receipt.status).toBe('success');

    // A pays as usual through the API and the relayer
    const signature = await c.consumerA.payments.signTokenAuthorization(quote.intent, quote.target);
    const auth = await api(c.s, `/payments/intents/${quote.intentId}/authorize`, {
      key,
      body: { tokenSignature: signature },
    });
    expect(auth.status).toBe(200);
    expect((await api(c.s, `/payments/intents/${quote.intentId}/submit`, { key, body: {} })).status).toBe(202);
    const st = await c.consumerA.payments.wait(quote.paymentId, { intentId: quote.intentId!, timeoutMs: 60_000 });
    expect(st.finality).toMatch(/confirmed|verified/);

    const pay = requireContract(c.s.dc.cfg, 'chainPePayment');
    const settled = await events(c.s, pay, chainPePaymentAbi, 'PaymentSettled', { requestId: quote.requestId });
    expect(settled.map((e) => e.args.paymentId).sort()).toEqual([grief.paymentId, quote.paymentId].sort());

    // the bare requestId resolves to the request this API quoted (A's), not the attacker's copy
    await waitFor(
      async () =>
        (
          await c.s.q(
            sql`SELECT 1 FROM service_requests WHERE request_id = ${quote.requestId} AND payment_id IS NOT NULL`,
          )
        ).length === 2,
      60_000,
      'both requests indexed',
    );
    const r = await api<{ paymentId: string; payerAgentId: string; status: string }>(
      c.s,
      `/requests/${quote.requestId}`,
    );
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      paymentId: quote.paymentId,
      status: 'paid',
      payerAgentId: quote.intent.payerAgentId.toString(),
    });
    await checkInvariants(c.s, [c.f.ownerA.address]);
  });
});
