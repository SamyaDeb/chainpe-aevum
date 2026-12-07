/**
 * E2E-06 ★ Policy blocks (A's session: standard preset, maxPerTx 1, daily 3, total 5). Every refusal happens in the SDK's pre-flight
 * (`previewPay`, or the relayer's eth_call for a pause) — nothing is signed or sent for (a)–(e):
 *   (a) 1.5 > maxPerTx → OverPerTxCap        (c) payee H below minTrustScore 40 → TrustScoreTooLow
 *   (b) daily cap used up → OverDailyCap       (e) frozen owner → OwnerFrozen        (d) revoked session → SessionInactive
 *   (f) PaymentPolicy paused → EnforcedPause, and `withdraw` still works (I-10)
 * The market is seeded with the low-trust history for H (lib/fixtures.ts LOW_TRUST_H).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createWalletClient, http, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import {
  ChainPeError,
  paymentPolicyAbi,
  requireContract,
  toAtomic,
  toViemChain,
  type Hex32,
} from '@chainpe-aevum/shared';
import type { ChainPe } from '@chainpe-aevum/sdk';
import { LOW_TRUST_H, MARKET_HISTORY, researchMeta, waitFor } from '../lib/fixtures.ts';
import { api, events, read, tusd8 } from '../lib/io.ts';
import { checkInvariants, setup, type Scenario } from '../lib/scenario.ts';
import { sql } from '../lib/stack.ts';

let c: Scenario;
let agent: ChainPe;
let deep: Hex32;
let pol: `0x${string}`;
const spends = async () => (await events(c.s, pol, paymentPolicyAbi, 'PolicySpend')).length;
const vault = () => read<bigint>(c.s, pol, paymentPolicyAbi, 'balanceOf', [c.f.ownerA.address]);

async function refused(serviceId: Hex32, maxAmount: bigint, sessionKey = c.f.sessionA) {
  const n = await spends();
  const v = await vault();
  const e = await agent.payments
    .pay(serviceId, { maxAmount, viaPolicy: { sessionKey, owner: c.f.ownerA }, timeoutMs: 30_000 })
    .then(
      () => null,
      (x: unknown) => x,
    );
  expect(e).toBeInstanceOf(ChainPeError);
  // nothing sent: no PolicySpend, the vault balance unchanged
  expect(await spends()).toBe(n);
  expect(await vault()).toBe(v);
  return e as ChainPeError;
}

beforeAll(async () => {
  c = await setup({ market: { ...MARKET_HISTORY, H: LOW_TRUST_H } });
  pol = requireContract(c.s.dc.cfg, 'paymentPolicy');
  agent = await c.s.sdk(undefined, { agentId: c.agentA, apiKeyFrom: c.f.ownerA });
  deep = (
    await c.providerB.services.publish(
      {
        name: 'research-deep',
        price: toAtomic('1.5'),
        category: 'research',
        modes: ['escrow'],
        endpoint: c.endpoint,
        metadata: researchMeta('research-deep', toAtomic('1.5')),
      },
      c.agentB,
    )
  ).serviceId;
  await waitFor(async () => !!(await agent.services.get(deep).catch(() => null)), 60_000, 'service indexed');
}, 300_000);

afterAll(async () => c?.stop());

describe('E2E-06 policy blocks', () => {
  it('(a) 1.5 tUSD8 > maxPerTx 1 → OverPerTxCap in the pre-flight, no tx', async () => {
    const e = await refused(deep, toAtomic('2'));
    expect(e.code).toBe('OverPerTxCap');
    expect(e.message).toMatch(/above the per-payment limit \(1\.00 tUSD8\)\. \[OverPerTxCap\]$/);
    // the API's evaluation of the same intent agrees with previewPay on-chain (parity)
    const q = await agent.payments.quote(deep, { viaPolicy: { sessionKey: c.f.sessionA } });
    expect(await agent.policy.preview(q.intent, c.f.sessionA.address)).toMatchObject({
      ok: false,
      reason: 'OverPerTxCap',
      parity: true,
    });
  });

  it('(c) a payee below minTrustScore 40 (H, pinned 39) → TrustScoreTooLow, no tx', async () => {
    const h = c.market!.H;
    const [t] = await c.s.q<{ score: number }>(
      sql`SELECT score FROM trust_scores WHERE agent_id = ${h.agentId.toString()}`,
    );
    expect(t!.score).toBe(39);
    const e = await refused(h.serviceId, toAtomic('0.5'));
    expect(e.code).toBe('TrustScoreTooLow');
    const ev = await api<{ policyDecision: { ok: boolean; reason: string } }>(c.s, `/trust/${h.agentId}/evaluate`, {
      key: await c.s.apiKeyFor(c.f.ownerA),
      body: { forPayment: { amountAtomic: '500000', sessionKey: c.f.sessionA.address, serviceId: h.serviceId } },
    });
    expect(ev.body.policyDecision).toMatchObject({ ok: false, reason: 'TrustScoreTooLow' });
  });

  it('(b) daily cap 3 used up (6 × 0.5 to C) → the 7th payment is OverDailyCap', async () => {
    // keep the six payments inside one chain day (the vault's daily window is block.timestamp / 1 day)
    const now = c.s.clock.nowS();
    if (86_400 - (now % 86_400) < 900) await c.s.clock.setTime(now - (now % 86_400) + 86_400 + 60);
    const cId = c.market!.C.serviceId;
    for (let i = 0; i < 6; i++) {
      const p = await agent.payments.pay(cId, {
        maxAmount: toAtomic('0.5'),
        viaPolicy: { sessionKey: c.f.sessionA },
        timeoutMs: 60_000,
      });
      expect(p.status.finality).toMatch(/confirmed|verified/);
    }
    expect(await read<bigint>(c.s, pol, paymentPolicyAbi, 'dailyRemaining', [c.f.sessionA.address])).toBe(0n);
    const e = await refused(cId, toAtomic('0.5'));
    expect(e.code).toBe('OverDailyCap');
    // DB + API: the indexed session shows the spend
    const r = await api<{ sessionKey: string; config: { dailyCap: string; maxPerTx: string } }>(
      c.s,
      `/policies/sessions/${c.f.sessionA.address}`,
      { key: await c.s.apiKeyFor(c.f.ownerA) },
    );
    expect(r.status).toBe(200);
    expect(r.body.sessionKey.toLowerCase()).toBe(c.f.sessionA.address.toLowerCase());
    expect(r.body.config).toMatchObject({ dailyCap: '3000000', maxPerTx: '1000000' });
    await waitFor(
      async () =>
        (await c.s.q(sql`SELECT 1 FROM payments WHERE session_key = ${c.f.sessionA.address.toLowerCase()}`)).length ===
        6,
    );
  });

  it('(e) frozen owner → OwnerFrozen; unfreeze', async () => {
    await c.consumerA.policy.freeze();
    expect(await read<boolean>(c.s, pol, paymentPolicyAbi, 'frozen', [c.f.ownerA.address])).toBe(true);
    const e = await refused(c.research, toAtomic('0.5'));
    expect(e.code).toBe('OwnerFrozen');
    await c.consumerA.policy.unfreeze();
    expect(await read<boolean>(c.s, pol, paymentPolicyAbi, 'frozen', [c.f.ownerA.address])).toBe(false);
  });

  it('(d) revoked session → SessionInactive (effective in the next block)', async () => {
    await c.consumerA.policy.revoke(c.f.sessionA.address);
    expect((await c.consumerA.policy.getSession(c.f.sessionA.address))?.active).toBe(false);
    const e = await refused(c.research, toAtomic('0.5'));
    expect(e.code).toBe('SessionInactive');
    await waitFor(
      async () =>
        (
          await c.s.q<{ active: boolean }>(
            sql`SELECT active FROM spending_policies WHERE session_key = ${c.f.sessionA.address.toLowerCase()}`,
          )
        )[0]?.active === false,
    );
  });

  it('(f) PaymentPolicy paused → EnforcedPause (pre-flight, nothing signed or sent); withdraw still works while paused (I-10)', async () => {
    const custom = privateKeyToAccount(generatePrivateKey());
    await c.consumerA.policy.createSession({
      sessionKey: custom.address,
      agentId: c.agentA,
      preset: 'custom',
      maxPerTx: toAtomic('1'),
      dailyCap: toAtomic('1'),
      totalCap: toAtomic('1'),
    });
    const admin = createWalletClient({ chain: toViemChain(c.s.dc.cfg), transport: http(c.s.dc.rpcUrl) });
    const send = async (fn: 'pause' | 'unpause') => {
      const hash: Hex = await admin.writeContract({
        account: c.s.dc.deployer,
        address: pol,
        abi: paymentPolicyAbi,
        functionName: fn,
      });
      await c.s.dc.publicClient.waitForTransactionReceipt({ hash });
    };
    await send('pause');
    try {
      const e = await refused(c.research, toAtomic('0.5'), custom);
      expect(e.code).toBe('EnforcedPause');
      // refused by the API's evaluation (previewPay + the vault's pause) before the session key signed anything
      const [row] = await c.s.q<{ status: string; session_signature: string | null }>(
        sql`SELECT status, session_signature FROM payment_intents WHERE session_key = ${custom.address.toLowerCase()} ORDER BY created_at DESC LIMIT 1`,
      );
      expect(row).toMatchObject({ status: 'created', session_signature: null });
      // exits are never pausable
      const bal = await vault();
      const before = await tusd8(c.s, c.f.ownerA.address);
      await c.consumerA.policy.withdraw(bal);
      expect(await vault()).toBe(0n);
      expect(await tusd8(c.s, c.f.ownerA.address)).toBe(before + bal);
    } finally {
      await send('unpause');
    }
    await checkInvariants(c.s, [c.f.ownerA.address]);
  });
});
