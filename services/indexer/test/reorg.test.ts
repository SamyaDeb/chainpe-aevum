/**
 * reorg handling on anvil with evm_snapshot / evm_revert (IDX-REORG-1..3).
 * After every handled reorg the DB must equal a fresh index of the same chain.
 */
import { sql } from 'drizzle-orm';
import { encodeFunctionData, keccak256, toBytes } from 'viem';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createTestDb,
  escrowCall,
  fundEscrow,
  mine,
  newActor,
  publishService,
  registerAgent,
  revert,
  signedIntent,
  snapshot,
  startDevChain,
  submitCompletion,
  type Actor,
  type DevChain,
  type TestDb,
} from '@chainpe-aevum/devkit';
import { chainPePaymentAbi, toViemChain } from '@chainpe-aevum/shared';
import { Indexer, ReorgTooDeep } from '../src/indexer.ts';
import { dumpProjections, one } from './util.ts';

const silent = { info: () => {}, warn: () => {}, error: () => {} };
let dc: DevChain;
let t: TestDb;
let idx: Indexer;
let provider: Actor, payer: Actor, relayer: Actor;
let agentId: bigint, serviceId: `0x${string}`;

beforeEach(async () => {
  [dc, t] = await Promise.all([startDevChain(), createTestDb()]);
  idx = new Indexer({ db: t.db, client: dc.publicClient, cfg: dc.cfg, confirmations: 3, logger: silent });
  provider = await newActor(dc);
  payer = await newActor(dc, 5_000_000n);
  relayer = await newActor(dc);
  agentId = await registerAgent(dc, provider);
  serviceId = await publishService(dc, provider, agentId, { price: 500_000n, completionWindow: 60, reviewWindow: 60 });
  await mine(dc.rpcUrl, 3);
  await idx.tick();
});

afterEach(async () => {
  await t?.drop();
  await dc?.stop();
});

/** The reorged DB equals a fresh index of the same (current) chain. */
async function expectEqualsFreshIndex() {
  const fresh = await createTestDb();
  try {
    const idx2 = new Indexer({ db: fresh.db, client: dc.publicClient, cfg: dc.cfg, confirmations: 3, logger: silent });
    await idx2.tick();
    await idx.tick(); // same head for both
    expect(await dumpProjections(t.db)).toEqual(await dumpProjections(fresh.db));
  } finally {
    await fresh.drop();
  }
}

const base = () => ({ serviceId, payeeAgentId: agentId, payTo: provider.address, amount: 500_000n });

describe('IDX-REORG-1: shallow reorg that replaces logs', () => {
  it('the same settlement re-mined in another block: old row flips back to removed = false with the new block hash', async () => {
    const s = await signedIntent(dc, payer, { ...base(), mode: 'direct' });
    const req = await relayer.wallet.prepareTransactionRequest({
      account: relayer.account,
      chain: toViemChain(dc.cfg),
      to: s.target,
      data: encodeFunctionData({
        abi: chainPePaymentAbi,
        functionName: 'settleWithAuthorization',
        args: [s.intent, s.signature],
      }),
      gas: 600_000n,
    });
    const raw = await relayer.account.signTransaction(req as Parameters<typeof relayer.account.signTransaction>[0]);
    const snap = await snapshot(dc.rpcUrl);
    const h1 = await dc.publicClient.sendRawTransaction({ serializedTransaction: raw });
    const r1 = await dc.publicClient.waitForTransactionReceipt({ hash: h1 });
    await idx.tick();
    const before = await one<{ block_number: string; block_hash: string; finality: string }>(
      t.db,
      sql`SELECT block_number, block_hash, finality FROM payments WHERE payment_id = ${s.paymentId}`,
    );
    expect(before.block_hash).toBe(r1.blockHash.toLowerCase());
    expect(before.finality).toBe('included');

    await revert(dc.rpcUrl, snap);
    await mine(dc.rpcUrl, 1); // the re-mined tx lands one block later
    const h2 = await dc.publicClient.sendRawTransaction({ serializedTransaction: raw });
    expect(h2).toBe(h1);
    const r2 = await dc.publicClient.waitForTransactionReceipt({ hash: h2 });
    expect(r2.blockHash).not.toBe(r1.blockHash);
    await mine(dc.rpcUrl, 3);
    await idx.tick();
    expect(idx.metrics.reorgs).toBe(2); // detected and rolled back once per stream (erc8004, chainpe)
    const after = await one<{ block_number: string; block_hash: string }>(
      t.db,
      sql`SELECT block_number, block_hash FROM payments WHERE payment_id = ${s.paymentId}`,
    );
    expect(after.block_hash).toBe(r2.blockHash.toLowerCase());
    expect(BigInt(after.block_number)).toBe(r2.blockNumber);
    const ev = await one<{ removed: boolean; block_hash: string; finality: string }>(
      t.db,
      sql`SELECT removed, block_hash, finality FROM indexed_events WHERE tx_hash = ${h1.toLowerCase()} AND event_name = 'PaymentSettled'`,
    );
    expect(ev).toEqual({ removed: false, block_hash: r2.blockHash.toLowerCase(), finality: 'confirmed' });
    await expectEqualsFreshIndex();
  });
});

describe('IDX-REORG-2: reorg that removes an escrow transition', () => {
  it('released → back to funded; the projections are rebuilt from the remaining events', async () => {
    const f = await fundEscrow(dc, relayer, payer, base());
    await mine(dc.rpcUrl, 3);
    await idx.tick();
    const snap = await snapshot(dc.rpcUrl);
    await submitCompletion(dc, provider, f.paymentId, keccak256(toBytes('ev')));
    await escrowCall(dc, payer, 'confirmCompletion', [f.paymentId]);
    await idx.tick();
    expect(
      (await one<{ status: string }>(t.db, sql`SELECT status FROM service_requests WHERE payment_id = ${f.paymentId}`))
        .status,
    ).toBe('released');

    await revert(dc.rpcUrl, snap);
    await mine(dc.rpcUrl, 5); // longer chain without the submission / release
    await idx.tick();
    expect(idx.metrics.reorgs).toBe(2); // detected and rolled back once per stream (erc8004, chainpe)
    const r = await one<Record<string, unknown>>(
      t.db,
      sql`SELECT status, outcome, evidence_hash, terminal_at, feedback_eligible FROM service_requests WHERE payment_id = ${f.paymentId}`,
    );
    expect(r).toEqual({
      status: 'funded',
      outcome: null,
      evidence_hash: null,
      terminal_at: null,
      feedback_eligible: false,
    });
    expect(
      (
        await one<{ escrow_status: string }>(
          t.db,
          sql`SELECT escrow_status FROM payments WHERE payment_id = ${f.paymentId}`,
        )
      ).escrow_status,
    ).toBe('funded');
    const removed = (
      await t.db.execute(sql`SELECT event_name FROM indexed_events WHERE removed ORDER BY block_number, log_index`)
    ).rows.map((x) => (x as { event_name: string }).event_name);
    expect(removed).toEqual(['CompletionSubmitted', 'CompletionConfirmed', 'EscrowReleased', 'FeedbackEligible']);
    await expectEqualsFreshIndex();
  });

  it('a reorg that removes the funding itself deletes the payment and the request (no quote row)', async () => {
    const snap = await snapshot(dc.rpcUrl);
    const f = await fundEscrow(dc, relayer, payer, base());
    await idx.tick();
    expect((await t.db.execute(sql`SELECT 1 FROM payments WHERE payment_id = ${f.paymentId}`)).rows.length).toBe(1);
    await revert(dc.rpcUrl, snap);
    await mine(dc.rpcUrl, 4);
    await idx.tick();
    expect((await t.db.execute(sql`SELECT 1 FROM payments WHERE payment_id = ${f.paymentId}`)).rows.length).toBe(0);
    expect(
      (await t.db.execute(sql`SELECT 1 FROM service_requests WHERE request_id = ${f.intent.requestId}`)).rows.length,
    ).toBe(0);
    await expectEqualsFreshIndex();
  });
});

describe('IDX-REORG-3: reorg deeper than the stored headers', () => {
  it('stops the stream, alerts, and leaves the cursor and the data unchanged', async () => {
    const snap = await snapshot(dc.rpcUrl);
    await mine(dc.rpcUrl, 300);
    await fundEscrow(dc, relayer, payer, base());
    await idx.tick();
    const cursorsBefore = (
      await t.db.execute(sql`SELECT stream, last_block, last_block_hash FROM indexer_cursors ORDER BY stream`)
    ).rows;
    const dataBefore = await dumpProjections(t.db);
    await revert(dc.rpcUrl, snap);
    await mine(dc.rpcUrl, 320);
    const errors: string[] = [];
    const idx3 = new Indexer({
      db: t.db,
      client: dc.publicClient,
      cfg: dc.cfg,
      confirmations: 3,
      logger: { info: () => {}, warn: () => {}, error: (o) => errors.push(String(o.alert ?? o.reason ?? '')) },
    });
    await expect(idx3.tick()).rejects.toBeInstanceOf(ReorgTooDeep);
    expect(errors).toContain('reorg_too_deep');
    const cursorsAfter = (
      await t.db.execute(sql`SELECT stream, last_block, last_block_hash FROM indexer_cursors ORDER BY stream`)
    ).rows;
    expect(cursorsAfter).toEqual(cursorsBefore);
    const halted = (await t.db.execute(sql`SELECT halted_reason FROM indexer_cursors WHERE halted_reason IS NOT NULL`))
      .rows;
    expect(halted.length).toBeGreaterThan(0);
    // a halted stream writes nothing until an operator rebuilds
    await idx3
      .runStream(
        idx3.streams.find((s) => s.name === 'chainpe')!,
        10_000,
      )
      .catch(() => 0);
    expect(await dumpProjections(t.db)).toEqual(dataBefore);
    // operator: indexer:rebuild --from <deployedAtBlock> recovers to a fresh index
    await idx3.rebuildFrom(dc.cfg.contracts.deployedAtBlock!);
    await idx3.tick();
    idx = idx3;
    await expectEqualsFreshIndex();
  });
});

describe('IDX-REORG-4: another stream already rewrote the reorged headers (E2E-10)', () => {
  it('the funding block re-mined empty after a revert: the escrow stream still rolls the payment back', async () => {
    const snap = await snapshot(dc.rpcUrl);
    const f = await fundEscrow(dc, relayer, payer, base());
    await idx.tick();
    expect(await one(t.db, sql`SELECT finality FROM payments WHERE payment_id = ${f.paymentId}`)).toMatchObject({
      finality: 'included',
    });
    expect(await revert(dc.rpcUrl, snap)).toBe(true);
    await mine(dc.rpcUrl, 3); // new blocks at the same heights, without the funding
    // what a stream that ran first does on its own pass: it stores the NEW canonical headers over the old ones (shared table)
    const heads = (await t.db.execute(sql`SELECT number::text FROM block_headers`)).rows as Array<{ number: string }>;
    for (const h of heads) {
      const b = await dc.publicClient.getBlock({ blockNumber: BigInt(h.number) }).catch(() => null);
      if (b)
        await t.db.execute(sql`UPDATE block_headers SET hash = ${b.hash!.toLowerCase()} WHERE number = ${h.number}`);
    }
    await idx.tick();
    expect((await t.db.execute(sql`SELECT 1 FROM payments WHERE payment_id = ${f.paymentId}`)).rows).toHaveLength(0);
    await expectEqualsFreshIndex();
  });
});
