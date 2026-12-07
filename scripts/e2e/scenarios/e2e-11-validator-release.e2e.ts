/**
 * E2E-11 Validator-gated release: B's `research` requires the ChainPe validator (min 90, review window 1 h → 10-min validation grace).
 * A pays and stays silent (autoConfirm 'never'); the proxy submits completion + the validation request; the validator answers ≥ 90;
 * before the grace nothing happens; after it the keeper calls `releaseWithValidation` → EscrowReleased(3), FeedbackEligible(3);
 * B's validation component V rises.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { agentPaymentEscrowAbi, requireContract, type Hex32 } from '@chainpe-aevum/shared';
import { PRICE, waitFor } from '../lib/fixtures.ts';
import { events, read, tusd8 } from '../lib/io.ts';
import { checkInvariants, setup, type Scenario } from '../lib/scenario.ts';
import { sql } from '../lib/stack.ts';

let c: Scenario;
let paymentId: Hex32, requestId: Hex32;
let v0: string;
let b0: bigint;

const vComponent = async () =>
  (
    await c.s.q<{ components: Record<string, string> }>(
      sql`SELECT components FROM trust_scores WHERE agent_id = ${c.agentB.toString()}`,
    )
  )[0]?.components.V ?? '';

beforeAll(async () => {
  c = await setup({ session: false, reviewWindowS: 3600, minValidationScore: 90 });
  v0 = await vComponent();
}, 300_000);

afterAll(async () => c?.stop());

describe('E2E-11 validator-gated release', () => {
  it('A pays and stays silent; completion + validation request; the validator answers ≥ 90', async () => {
    b0 = await tusd8(c.s, c.f.walletB.address);
    const r = await c.consumerA.request(c.research, {
      body: { question: 'validated brief' },
      maxAmount: PRICE,
      autoConfirm: 'never',
      timeoutMs: 60_000,
    });
    paymentId = r.paymentId;
    requestId = r.requestId;
    expect(r.evidence).toMatchObject({ matched: true });
    expect(r.confirmed).toBeUndefined();
    const esc = requireContract(c.s.dc.cfg, 'agentPaymentEscrow');
    const [sub] = await events<{ validationRequestHash: Hex32 }>(
      c.s,
      esc,
      agentPaymentEscrowAbi,
      'CompletionSubmitted',
      { paymentId },
    );
    const vrh = sub!.args.validationRequestHash;
    await waitFor(
      async () =>
        ((
          await c.s.q<{ response: number | null }>(
            sql`SELECT response FROM validation_records WHERE request_hash = ${vrh}`,
          )
        )[0]?.response ?? -1) >= 90,
      60_000,
      'validator response ≥ 90',
    );
    // within the grace: still submitted, nothing released
    expect((await read<{ status: number }>(c.s, esc, agentPaymentEscrowAbi, 'getEscrow', [paymentId])).status).toBe(2);
    expect((await c.consumerA.requests.status(requestId)).status).toBe('submitted');
  });

  it('after the 10-min grace the keeper releases with validation: EscrowReleased(3), FeedbackEligible(3)', async () => {
    const esc = requireContract(c.s.dc.cfg, 'agentPaymentEscrow');
    // releasable at submittedAt + min(reviewWindow, VALIDATION_GRACE 600 s), read from the escrow itself
    const e = await read<{ reviewDeadline: bigint; reviewWindow: number }>(
      c.s,
      esc,
      agentPaymentEscrowAbi,
      'getEscrow',
      [paymentId],
    );
    const grace = Math.min(e.reviewWindow, 600);
    await c.s.clock.setTime(parseInt(e.reviewDeadline.toString(), 10) - e.reviewWindow + grace + 1);
    await waitFor(
      async () => (await events(c.s, esc, agentPaymentEscrowAbi, 'EscrowReleased', { paymentId })).length === 1,
      60_000,
      'release',
    );
    const [rel] = await events<{ reason: number; amount: bigint }>(c.s, esc, agentPaymentEscrowAbi, 'EscrowReleased', {
      paymentId,
    });
    expect(rel!.args).toMatchObject({ reason: 3, amount: PRICE });
    expect((await c.s.dc.publicClient.getTransaction({ hash: rel!.transactionHash })).from.toLowerCase()).toBe(
      c.s.relayerAddress.toLowerCase(),
    );
    const [fe] = await events<{ evidenceLevel: number }>(c.s, esc, agentPaymentEscrowAbi, 'FeedbackEligible', {
      requestId,
    });
    expect(fe!.args.evidenceLevel).toBe(3);
    expect(await tusd8(c.s, c.f.walletB.address)).toBe(b0 + PRICE);
    await waitFor(async () => (await c.consumerA.requests.status(requestId)).status === 'released');
    expect(await c.consumerA.requests.status(requestId)).toMatchObject({ outcome: 'validated' });
    const [req] = await c.s.q<{ evidence_level: number }>(
      sql`SELECT evidence_level FROM service_requests WHERE request_id = ${requestId}`,
    );
    expect(req!.evidence_level).toBe(3);
    await checkInvariants(c.s, [c.f.ownerA.address]);
  });

  it("level-3 evidence lifts B's validation component V", async () => {
    await waitFor(async () => (await vComponent()) > v0, 60_000, 'V recomputed');
  });
});
