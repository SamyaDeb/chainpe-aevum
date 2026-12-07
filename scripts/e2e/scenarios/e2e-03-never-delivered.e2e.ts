/**
 * E2E-03 Provider never delivers: A funds an escrow through its session (owner-approved), B never calls back; past the completion
 * deadline the keeper calls `refundExpired` (the refund lands in PaymentPolicy, the escrow's payer), then `claimRefund` credits
 * ownerA (`RefundCredited`, I-3); `FeedbackEligible(4)`; B's service-success component S falls.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { agentPaymentEscrowAbi, paymentPolicyAbi, requireContract, toAtomic, type Hex32 } from '@chainpe-aevum/shared';
import { PRICE, waitFor } from '../lib/fixtures.ts';
import { api, events, read } from '../lib/io.ts';
import { checkInvariants, setup, type Scenario } from '../lib/scenario.ts';
import { sql } from '../lib/stack.ts';

let c: Scenario;
let paymentId: Hex32, requestId: Hex32;
let s0: number;

const component = async (agentId: bigint, k: string) => {
  const [r] = await c.s.q<{ components: Record<string, string> }>(
    sql`SELECT components FROM trust_scores WHERE agent_id = ${agentId.toString()}`,
  );
  return parseFloat(r?.components[k] ?? 'NaN'); // eslint-disable-line no-restricted-globals -- a 0..1 score component, not money
};

beforeAll(async () => {
  c = await setup({});
  await waitFor(async () => !Number.isNaN(await component(c.agentB, 'S')), 60_000, 'B scored');
  s0 = await component(c.agentB, 'S');
}, 300_000);

afterAll(async () => c?.stop());

describe('E2E-03 provider never delivers', () => {
  it('A funds the escrow via its session (owner approves); nothing is delivered', async () => {
    const agent = await c.s.sdk(undefined, { agentId: c.agentA, apiKeyFrom: c.f.ownerA });
    const paid = await agent.payments.pay(c.research, {
      maxAmount: PRICE,
      viaPolicy: { sessionKey: c.f.sessionA, owner: c.f.ownerA },
      timeoutMs: 60_000,
    });
    paymentId = paid.paymentId;
    requestId = paid.requestId;
    expect(paid.status).toMatchObject({ mode: 'escrow', finality: 'confirmed', escrowStatus: 'funded' });
    expect(c.backend.hits).toBe(0);
    const pol = requireContract(c.s.dc.cfg, 'paymentPolicy');
    expect(await read<bigint>(c.s, pol, paymentPolicyAbi, 'balanceOf', [c.f.ownerA.address])).toBe(toAtomic('4.5'));
  });

  it('past completionDeadline the keeper refunds (EscrowRefunded → PaymentPolicy) and claims it for ownerA (RefundCredited)', async () => {
    const esc = requireContract(c.s.dc.cfg, 'agentPaymentEscrow');
    const pol = requireContract(c.s.dc.cfg, 'paymentPolicy');
    const e = await read<{ completionDeadline: bigint }>(c.s, esc, agentPaymentEscrowAbi, 'getEscrow', [paymentId]);
    await c.s.clock.setTime(parseInt(e.completionDeadline.toString(), 10) + 1);
    await waitFor(
      async () => (await events(c.s, pol, paymentPolicyAbi, 'RefundCredited', { paymentId })).length === 1,
      60_000,
      'RefundCredited',
    );
    const [ref] = await events<{ payer: string; amount: bigint; reason: number }>(
      c.s,
      esc,
      agentPaymentEscrowAbi,
      'EscrowRefunded',
      { paymentId },
    );
    expect(ref!.args).toMatchObject({ payer: pol, amount: PRICE });
    const [cred] = await events<{ owner: string; amount: bigint }>(c.s, pol, paymentPolicyAbi, 'RefundCredited', {
      paymentId,
    });
    expect(cred!.args).toMatchObject({ owner: c.f.ownerA.address, amount: PRICE });
    // both sent by the keeper (the relayer key), not by A or B
    for (const tx of [ref!.transactionHash, cred!.transactionHash])
      expect((await c.s.dc.publicClient.getTransaction({ hash: tx })).from.toLowerCase()).toBe(
        c.s.relayerAddress.toLowerCase(),
      );
    expect(await read<bigint>(c.s, pol, paymentPolicyAbi, 'balanceOf', [c.f.ownerA.address])).toBe(toAtomic('5'));
    const [fe] = await events<{ evidenceLevel: number }>(c.s, esc, agentPaymentEscrowAbi, 'FeedbackEligible', {
      requestId,
    });
    expect(fe!.args.evidenceLevel).toBe(4);
    // DB + API
    await waitFor(async () => (await c.consumerA.requests.status(requestId)).status === 'refunded');
    await waitFor(
      async () =>
        (
          await c.s.q<{ n: string }>(
            sql`SELECT refund_credited_atomic::text AS n FROM payments WHERE payment_id = ${paymentId}`,
          )
        )[0]?.n === '500000',
      30_000,
      'RefundCredited indexed',
    );
    const [p] = await c.s.q<{ escrow_status: string; refund_credited_atomic: string }>(
      sql`SELECT escrow_status, refund_credited_atomic::text FROM payments WHERE payment_id = ${paymentId}`,
    );
    expect(p).toMatchObject({ escrow_status: 'refunded', refund_credited_atomic: '500000' });
    expect((await api<{ escrowStatus: string }>(c.s, `/payments/${paymentId}`)).body.escrowStatus).toBe('refunded');
    await checkInvariants(c.s, [c.f.ownerA.address]);
  });

  it("B's service-success component S falls; its score stays below the new-agent prior", async () => {
    await waitFor(async () => (await component(c.agentB, 'S')) < s0, 60_000, 'S recomputed');
    const t = await api<{ score: number }>(c.s, `/trust/${c.agentB}`);
    expect(t.body.score).toBeLessThan(43);
  });
});
