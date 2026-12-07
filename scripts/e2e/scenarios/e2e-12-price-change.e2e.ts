/**
 * E2E-12 Service price change mid-flow: A's quote is signed and submitted at 0.5, but the relayer is held; B raises the price
 * (`updateService`) before the relayer sends it. The relayer's pre-flight fails with `PriceMismatch` (nothing sent), the SDK
 * re-quotes at the new price and signs again: paid at 0.6 when maxAmount allows it; refused with MAX_AMOUNT_EXCEEDED (nothing
 * signed, nothing paid) when maxAmount is below the new price.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { agentPaymentEscrowAbi, ChainPeError, requireContract, toAtomic } from '@chainpe-aevum/shared';
import { researchMeta, waitFor } from '../lib/fixtures.ts';
import { events, tusd8 } from '../lib/io.ts';
import { checkInvariants, setup, type Scenario } from '../lib/scenario.ts';
import { sql } from '../lib/stack.ts';

let c: Scenario;

const servicePrice = async () =>
  (
    await c.s.q<{ p: string }>(sql`SELECT price_atomic::text AS p FROM agent_services WHERE service_id = ${c.research}`)
  )[0]?.p;

async function raisePriceWhileHeld(to: bigint, run: () => Promise<unknown>) {
  c.s.pause('relayer');
  const started = run().then(
    (v) => ({ ok: true as const, v }),
    (e: unknown) => ({ ok: false as const, e }),
  );
  // the intent is signed and queued (status signed) but not sent
  await waitFor(
    async () =>
      (
        await c.s.q(
          sql`SELECT 1 FROM payment_intents WHERE status = 'signed' AND request_id IN (SELECT request_id FROM service_requests WHERE service_id = ${c.research})`,
        )
      ).length > 0,
    30_000,
    'intent queued',
  );
  await c.providerB.services.update(c.research, {
    name: 'research',
    price: to,
    category: 'research',
    modes: ['escrow'],
    endpoint: c.endpoint,
    completionWindowS: 600,
    reviewWindowS: 120,
    validator: c.s.validatorAccount.address,
    minValidationScore: 90,
    metadata: researchMeta('research', to),
  });
  await waitFor(async () => (await servicePrice()) === to.toString(), 30_000, 'new price indexed');
  c.s.resume('relayer');
  return started;
}

beforeAll(async () => {
  c = await setup({ session: false, proxy: false });
}, 300_000);

afterAll(async () => c?.stop());

describe('E2E-12 service price change mid-flow', () => {
  it('PriceMismatch in the pre-flight → the SDK re-quotes at 0.6 and pays (maxAmount 0.7 respected)', async () => {
    const requotes: Array<{ code: string; previousAmount: bigint | null }> = [];
    const a0 = await tusd8(c.s, c.f.ownerA.address);
    const r = await raisePriceWhileHeld(toAtomic('0.6'), () =>
      c.consumerA.payments.pay(c.research, {
        maxAmount: toAtomic('0.7'),
        mode: 'escrow',
        timeoutMs: 60_000,
        onRequote: (x) => void requotes.push(x),
      }),
    );
    expect(r.ok, r.ok ? '' : String((r as { e: unknown }).e)).toBe(true);
    expect(requotes).toEqual([{ attempt: 1, code: 'PriceMismatch', previousAmount: toAtomic('0.5') }]);
    // the first intent failed in pre-flight with the contract's error name and was never sent
    const failed = await c.s.q<{ last_error_code: string; tx_hash: string | null; amount_atomic: string }>(
      sql`SELECT last_error_code, tx_hash, amount_atomic::text FROM payment_intents WHERE status = 'failed'`,
    );
    expect(failed).toEqual([{ last_error_code: 'PriceMismatch', tx_hash: null, amount_atomic: '500000' }]);
    // the second one paid the new price
    const paid = (r as { v: Awaited<ReturnType<Scenario['consumerA']['payments']['pay']>> }).v;
    expect(paid.intent.amount).toBe(toAtomic('0.6'));
    const esc = requireContract(c.s.dc.cfg, 'agentPaymentEscrow');
    const funded = await events<{ amount: bigint }>(c.s, esc, agentPaymentEscrowAbi, 'EscrowFunded');
    expect(funded.map((e) => e.args.amount)).toEqual([toAtomic('0.6')]);
    expect(await tusd8(c.s, c.f.ownerA.address)).toBe(a0 - toAtomic('0.6'));
  });

  it('a new price above maxAmount → MAX_AMOUNT_EXCEEDED after the re-quote; nothing signed or paid', async () => {
    const a0 = await tusd8(c.s, c.f.ownerA.address);
    const r = await raisePriceWhileHeld(toAtomic('0.8'), () =>
      c.consumerA.payments.pay(c.research, { maxAmount: toAtomic('0.7'), mode: 'escrow', timeoutMs: 60_000 }),
    );
    expect(r.ok).toBe(false);
    expect((r as { e: unknown }).e).toBeInstanceOf(ChainPeError);
    expect((r as { e: ChainPeError }).e.code).toBe('MAX_AMOUNT_EXCEEDED');
    const esc = requireContract(c.s.dc.cfg, 'agentPaymentEscrow');
    expect(await events(c.s, esc, agentPaymentEscrowAbi, 'EscrowFunded')).toHaveLength(1);
    expect(await tusd8(c.s, c.f.ownerA.address)).toBe(a0);
    await checkInvariants(c.s, [c.f.ownerA.address]);
  });
});
