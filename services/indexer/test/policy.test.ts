/**
 * M5 (indexer part): PaymentPolicy stream on the dev chain. One projection test per event (Deposited, Withdrawn, SessionCreated,
 * SessionUpdated, SessionRevoked, RecipientsSet, CategoriesSet, Frozen, PolicySpend, RefundCredited, ConsumerActionRelayed), the
 * feedback client rule for the paying session key, I-3 (Σ policy_balances = vault balance), replay idempotency, a fresh index, and a
 * reorg that removes vault events.
 */
import { sql } from 'drizzle-orm';
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createSession,
  createTestDb,
  depositToPolicy,
  escrowCall,
  fundAccount,
  giveFeedback,
  mine,
  newActor,
  payViaPolicy,
  policyAddress,
  policyCall,
  publishService,
  registerAgent,
  revert,
  sessionConfig,
  signConsumerAction,
  snapshot,
  startDevChain,
  submitCompletion,
  type Actor,
  type DevChain,
  type TestDb,
} from '@chainpe-aevum/devkit';
import {
  CONFIRM_ESCROW_DATA_HASH,
  ConsumerActionKind,
  categoryHash,
  fiatTokenAbi,
  paymentPolicyAbi,
  toViemChain,
  type Hex32,
} from '@chainpe-aevum/shared';
import { createWalletClient, http } from 'viem';
import { Indexer } from '../src/indexer.ts';
import { dumpProjections, one } from './util.ts';

const silent = { info: () => {}, warn: () => {}, error: () => {} };
let dc: DevChain;
let t: TestDb;
let idx: Indexer;
let provider: Actor, owner: Actor, relayer: Actor;
let session: PrivateKeyAccount, session2: PrivateKeyAccount;
let providerAgent: bigint, ownerAgent: bigint, serviceId: Hex32;
const ids: Record<string, Hex32> = {};

const indexAll = async () => {
  await mine(dc.rpcUrl, 3);
  await idx.tick();
};
const base = () => ({
  serviceId,
  payeeAgentId: providerAgent,
  payerAgentId: ownerAgent,
  payTo: provider.address,
  amount: 500_000n,
});

beforeAll(async () => {
  [dc, t] = await Promise.all([startDevChain(), createTestDb()]);
  idx = new Indexer({ db: t.db, client: dc.publicClient, cfg: dc.cfg, confirmations: 3, logger: silent });
  provider = await newActor(dc);
  owner = await newActor(dc, 5_000_000n);
  relayer = await newActor(dc);
  session = privateKeyToAccount(generatePrivateKey());
  session2 = privateKeyToAccount(generatePrivateKey());
  providerAgent = await registerAgent(dc, provider);
  ownerAgent = await registerAgent(dc, owner);
  serviceId = await publishService(dc, provider, providerAgent, {
    price: 500_000n,
    completionWindow: 60,
    reviewWindow: 60,
  });

  await depositToPolicy(dc, owner, 3_000_000n); // Deposited
  await createSession(dc, owner, session.address, await sessionConfig(dc, ownerAgent)); // SessionCreated
  await policyCall(dc, owner, 'setRecipients', [session.address, [providerAgent, 99n], true]); // RecipientsSet
  await policyCall(dc, owner, 'setRecipients', [session.address, [99n], false]);
  await policyCall(dc, owner, 'setCategories', [session.address, [categoryHash('research')], true]); // CategoriesSet
  // SessionUpdated: everything above 0.4 tUSD8 now needs the owner's co-signature
  await policyCall(dc, owner, 'updateSession', [
    session.address,
    await sessionConfig(dc, ownerAgent, { approvalThreshold: 400_000n, recipientAllowlistOnly: true }),
  ]);
  // PolicySpend: direct, escrow A (delivered + session-confirmed), escrow B (never delivered → refund → claimRefund)
  ids.direct = (await payViaPolicy(dc, relayer, session, { ...base(), mode: 'direct' }, owner.account)).paymentId;
  const a = await payViaPolicy(dc, relayer, session, { ...base(), mode: 'escrow' }, owner.account);
  ids.escrowA = a.paymentId;
  ids.requestA = a.intent.requestId;
  await submitCompletion(dc, provider, a.paymentId);
  const ca = await signConsumerAction(
    dc,
    session,
    a.paymentId,
    ConsumerActionKind.CONFIRM_ESCROW,
    CONFIRM_ESCROW_DATA_HASH,
  );
  await policyCall(dc, relayer, 'confirmEscrow', [a.paymentId, ca.deadline, ca.signature]); // ConsumerActionRelayed
  const b = await payViaPolicy(dc, relayer, session, { ...base(), mode: 'escrow' }, owner.account);
  ids.escrowB = b.paymentId;
  await dc.testClient.increaseTime({ seconds: 61 });
  await mine(dc.rpcUrl, 1);
  await escrowCall(dc, relayer, 'refundExpired', [b.paymentId]);
  await policyCall(dc, relayer, 'claimRefund', [b.paymentId]); // RefundCredited
  await policyCall(dc, owner, 'withdraw', [500_000n]); // Withdrawn
  await createSession(dc, owner, session2.address, await sessionConfig(dc, ownerAgent));
  await policyCall(dc, owner, 'revokeSession', [session2.address]); // SessionRevoked
  await policyCall(dc, owner, 'freeze', []); // Frozen(true)
  await policyCall(dc, owner, 'unfreeze', []); // Frozen(false)
  await policyCall(dc, owner, 'freeze', []); // Frozen(true)
  // the paying session key gives feedback itself (it got a little gas, as `chainpe policy session create --feedback-gas` does)
  await fundAccount(dc, session.address, { native: 10n ** 17n });
  const sessionActor: Actor = {
    account: session,
    address: session.address,
    wallet: createWalletClient({ account: session, chain: toViemChain(dc.cfg), transport: http(dc.rpcUrl) }),
  };
  await giveFeedback(dc, sessionActor, providerAgent, 90n, a.intent.requestId);
  await indexAll();
}, 600_000);

afterAll(async () => {
  await t?.drop();
  await dc?.stop();
});

const sk = () => session.address.toLowerCase();

describe('PaymentPolicy projections, one per event', () => {
  it('SessionCreated + SessionUpdated → spending_policies (config of the last update, all fields as strings)', async () => {
    const s = await one<Record<string, unknown>>(
      t.db,
      sql`SELECT owner, agent_id::text, config, active, finality FROM spending_policies WHERE session_key = ${sk()}`,
    );
    expect(s.owner).toBe(owner.address.toLowerCase());
    expect(s.agent_id).toBe(ownerAgent.toString());
    const cfg = s.config as Record<string, unknown>;
    expect(cfg.approvalThreshold).toBe('400000');
    expect(cfg.maxPerTx).toBe('1000000');
    expect(cfg.recipientAllowlistOnly).toBe(true);
    expect(cfg.agentId).toBe(ownerAgent.toString());
    expect(s.active).toBe(true);
    expect(s.finality).toBe('confirmed');
  });

  it('SessionRevoked → active = false', async () => {
    const s = await one<{ active: boolean }>(
      t.db,
      sql`SELECT active FROM spending_policies WHERE session_key = ${session2.address.toLowerCase()}`,
    );
    expect(s.active).toBe(false);
  });

  it('RecipientsSet / CategoriesSet → policy_allowlists (last write per value wins)', async () => {
    const rows = (
      await t.db.execute(
        sql`SELECT kind, value, allowed FROM policy_allowlists WHERE session_key = ${sk()} ORDER BY kind, value`,
      )
    ).rows;
    expect(rows).toEqual([
      { kind: 'category', value: categoryHash('research'), allowed: true },
      { kind: 'recipient', value: providerAgent.toString(), allowed: true },
      { kind: 'recipient', value: '99', allowed: false },
    ]);
  });

  it('PolicySpend → payments.session_key and spending_policies.spent_total_atomic', async () => {
    for (const k of ['direct', 'escrowA', 'escrowB']) {
      const p = await one<{ session_key: string; payer: string }>(
        t.db,
        sql`SELECT session_key, payer FROM payments WHERE payment_id = ${ids[k]!}`,
      );
      expect(p).toEqual({ session_key: sk(), payer: policyAddress(dc).toLowerCase() });
    }
    const s = await one<{ spent: string }>(
      t.db,
      sql`SELECT spent_total_atomic::text AS spent FROM spending_policies WHERE session_key = ${sk()}`,
    );
    expect(s.spent).toBe('1500000'); // refunds do not restore the caps (B.6)
  });

  it('ConsumerActionRelayed → service_requests.last_actor is the session key (not the vault)', async () => {
    const r = await one<{ status: string; last_actor: string }>(
      t.db,
      sql`SELECT status, last_actor FROM service_requests WHERE payment_id = ${ids.escrowA!}`,
    );
    expect(r).toEqual({ status: 'released', last_actor: sk() });
  });

  it('RefundCredited → payments.refund_credited_atomic', async () => {
    const p = await one<{ refunded: string; credited: string; escrow_status: string }>(
      t.db,
      sql`SELECT refunded_atomic::text AS refunded, refund_credited_atomic::text AS credited, escrow_status
          FROM payments WHERE payment_id = ${ids.escrowB!}`,
    );
    expect(p).toEqual({ refunded: '500000', credited: '500000', escrow_status: 'refunded' });
  });

  it('Deposited − PolicySpend + RefundCredited − Withdrawn → policy_balances = balanceOf[owner] on chain (I-3)', async () => {
    const b = await one<{ balance: string; frozen: boolean }>(
      t.db,
      sql`SELECT balance_atomic::text AS balance, frozen FROM policy_balances WHERE owner = ${owner.address.toLowerCase()}`,
    );
    const onchain = (await dc.publicClient.readContract({
      address: policyAddress(dc),
      abi: paymentPolicyAbi,
      functionName: 'balanceOf',
      args: [owner.address],
    })) as bigint;
    expect(b.balance).toBe('1500000');
    expect(BigInt(b.balance)).toBe(onchain);
    const sum = await one<{ s: string }>(
      t.db,
      sql`SELECT coalesce(sum(balance_atomic), 0)::text AS s FROM policy_balances`,
    );
    const vault = (await dc.publicClient.readContract({
      address: dc.cfg.paymentTokens[0]!.address,
      abi: fiatTokenAbi,
      functionName: 'balanceOf',
      args: [policyAddress(dc)],
    })) as bigint;
    expect(BigInt(sum.s)).toBe(vault);
  });

  it('Frozen (true, false, true) → policy_balances.frozen and spending_policies.frozen of every session of the owner', async () => {
    const b = await one<{ frozen: boolean }>(
      t.db,
      sql`SELECT frozen FROM policy_balances WHERE owner = ${owner.address.toLowerCase()}`,
    );
    expect(b.frozen).toBe(true);
    const s = (
      await t.db.execute(
        sql`SELECT frozen FROM spending_policies WHERE owner = ${owner.address.toLowerCase()} ORDER BY session_key`,
      )
    ).rows;
    expect(s).toEqual([{ frozen: true }, { frozen: true }]);
  });

  it('feedback from the session key that paid counts (client rule for vault payments)', async () => {
    const f = await one<{ counted: boolean; rejection_reason: string | null }>(
      t.db,
      sql`SELECT counted, rejection_reason FROM reputation_feedback WHERE request_id = ${ids.requestA!}`,
    );
    expect(f).toEqual({ counted: true, rejection_reason: null });
  });
});

describe('replay and reorg', () => {
  it('re-indexing the whole range leaves every policy table unchanged; a fresh index (chunk 100) equals it', async () => {
    const before = await dumpProjections(t.db);
    await t.db.execute(
      sql`UPDATE indexer_cursors SET last_block = ${dc.cfg.contracts.deployedAtBlock! - 1}, last_block_hash = NULL`,
    );
    await idx.tick();
    expect(await dumpProjections(t.db)).toEqual(before);
    const fresh = await createTestDb();
    try {
      const idx2 = new Indexer({
        db: fresh.db,
        client: dc.publicClient,
        cfg: dc.cfg,
        confirmations: 3,
        chunk: 100,
        logger: silent,
      });
      await idx2.tick();
      expect(await dumpProjections(fresh.db)).toEqual(before);
    } finally {
      await fresh.drop();
    }
  });

  it('a reorg that removes a deposit, an unfreeze and a vault payment rolls balances, sessions and payments back', async () => {
    const before = await dumpProjections(t.db);
    const snap = await snapshot(dc.rpcUrl);
    await policyCall(dc, owner, 'unfreeze', []);
    await depositToPolicy(dc, owner, 1_000_000n);
    const p = await payViaPolicy(dc, relayer, session, { ...base(), amount: 500_000n, mode: 'escrow' }, owner.account);
    await idx.tick(); // indexed while still included
    const mid = await one<{ balance: string; frozen: boolean }>(
      t.db,
      sql`SELECT balance_atomic::text AS balance, frozen FROM policy_balances WHERE owner = ${owner.address.toLowerCase()}`,
    );
    expect(mid).toEqual({ balance: '2000000', frozen: false });
    expect(await revert(dc.rpcUrl, snap)).toBe(true);
    await mine(dc.rpcUrl, 6); // the canonical chain moves past the removed blocks
    await idx.tick();
    const rows = (await t.db.execute(sql`SELECT 1 FROM payments WHERE payment_id = ${p.paymentId}`)).rows;
    expect(rows).toEqual([]);
    const after = await dumpProjections(t.db);
    // same chain state as before the reverted blocks (indexed_events differ only by the removed rows, which the dump excludes)
    for (const k of ['spending_policies', 'policy_allowlists', 'policy_balances', 'payments', 'service_requests'])
      expect(after[k]).toEqual(before[k]);
  });
});
