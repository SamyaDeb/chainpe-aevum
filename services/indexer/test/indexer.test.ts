/**
 * on the dev chain (anvil shanghai + the real contracts) and a fresh Postgres: one projection test per event,
 * replay idempotency (DB equal before/after re-indexing any range), finality promotion, chunk halving.
 */
import { sql } from 'drizzle-orm';
import { keccak256, toBytes, type Log } from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createTestDb,
  escrowCall,
  fundEscrow,
  giveFeedback,
  mine,
  newActor,
  payDirect,
  paymentCall,
  publishService,
  registerAgent,
  send,
  startDevChain,
  submitCompletion,
  validationRequest,
  type Actor,
  type DevChain,
  type TestDb,
} from '@chainpe-aevum/devkit';
import { serviceInput } from '@chainpe-aevum/devkit';
import {
  computeValidationRequestHash,
  fiatTokenAbi,
  identityRegistryAbi,
  requireContract,
  reputationRegistryAbi,
  serviceRegistryAbi,
} from '@chainpe-aevum/shared';
import { Indexer, getLogsChunked, isRangeError, MIN_CHUNK } from '../src/indexer.ts';
import { dumpProjections, one } from './util.ts';

let dc: DevChain;
let t: TestDb;
let idx: Indexer;
let provider: Actor, payer: Actor, relayer: Actor, validator: Actor, newOwner: Actor;
let agentId: bigint, payerAgentId: bigint, serviceId: `0x${string}`;
const ids: Record<string, `0x${string}`> = {};
const silent = { info: () => {}, warn: () => {}, error: () => {} };

async function indexAll() {
  await mine(dc.rpcUrl, 3);
  await idx.tick();
}

beforeAll(async () => {
  [dc, t] = await Promise.all([startDevChain(), createTestDb()]);
  idx = new Indexer({ db: t.db, client: dc.publicClient, cfg: dc.cfg, confirmations: 3, logger: silent });
  provider = await newActor(dc);
  payer = await newActor(dc, 10_000_000n);
  relayer = await newActor(dc);
  validator = await newActor(dc);
  newOwner = await newActor(dc);

  agentId = await registerAgent(dc, provider, 'https://provider.example/agent.json');
  payerAgentId = await registerAgent(dc, payer, 'https://payer.example/agent.json');
  serviceId = await publishService(dc, provider, agentId, {
    name: 'research',
    price: 500_000n,
    completionWindow: 60,
    reviewWindow: 60,
  });
  const base = { serviceId, payeeAgentId: agentId, payerAgentId, payTo: provider.address, amount: 500_000n };
  // direct: settle, deliver, confirm, partial refund
  const d = await payDirect(dc, relayer, payer, base);
  ids.direct = d.paymentId;
  await paymentCall(dc, provider, 'recordDelivery', [
    d.paymentId,
    keccak256(toBytes('delivery')),
    'https://provider.example/d.json',
  ]);
  await paymentCall(dc, payer, 'confirmService', [d.paymentId, 1]);
  await send(dc, provider, dc.cfg.paymentTokens[0]!.address, fiatTokenAbi, 'approve', [
    requireContract(dc.cfg, 'chainPePayment'),
    100_000n,
  ]);
  await paymentCall(dc, provider, 'refund', [d.paymentId, 100_000n]);
  // escrow A: fund, submit (with validation hash), confirm → released
  const a = await fundEscrow(dc, relayer, payer, base);
  ids.escrowA = a.paymentId;
  const ev = keccak256(toBytes('evidence-a'));
  const vrh = computeValidationRequestHash({ chainId: dc.chainId, paymentId: a.paymentId, evidenceHash: ev });
  ids.vrh = vrh;
  await validationRequest(dc, provider, validator.address, agentId, vrh);
  await submitCompletion(dc, provider, a.paymentId, ev, 'https://provider.example/ev-a.json', vrh);
  await escrowCall(dc, payer, 'confirmCompletion', [a.paymentId]);
  // escrow B: fund, submit, dispute, arbiter resolves 30 % to payer
  const b = await fundEscrow(dc, relayer, payer, base);
  ids.escrowB = b.paymentId;
  await submitCompletion(dc, provider, b.paymentId);
  await escrowCall(dc, payer, 'dispute', [b.paymentId, keccak256(toBytes('why')), 'https://payer.example/why.json']);
  // escrow C: fund, nobody delivers → refundExpired after the completion window
  const c = await fundEscrow(dc, relayer, payer, base);
  ids.escrowC = c.paymentId;
  await dc.testClient.increaseTime({ seconds: 61 });
  await mine(dc.rpcUrl, 1);
  await escrowCall(dc, relayer, 'refundExpired', [c.paymentId]);
  // reputation + validation response + service update + pause
  ids.requestA = a.intent.requestId;
  await giveFeedback(dc, payer, agentId, 90n, a.intent.requestId);
  await send(dc, provider, requireContract(dc.cfg, 'serviceRegistry'), serviceRegistryAbi, 'updateService', [
    serviceId,
    serviceInput({ name: 'research', price: 600_000n, completionWindow: 60, reviewWindow: 60 }),
  ]);
  await send(dc, provider, requireContract(dc.cfg, 'serviceRegistry'), serviceRegistryAbi, 'setServiceActive', [
    serviceId,
    false,
  ]);
  // arbiter = deployer (unlocked): resolve escrow B
  const { createWalletClient, http } = await import('viem');
  const deployerWallet = createWalletClient({ transport: http(dc.rpcUrl) });
  const { agentPaymentEscrowAbi, toViemChain } = await import('@chainpe-aevum/shared');
  const h = await deployerWallet.writeContract({
    account: dc.deployer,
    chain: toViemChain(dc.cfg),
    address: requireContract(dc.cfg, 'agentPaymentEscrow'),
    abi: agentPaymentEscrowAbi,
    functionName: 'resolveDispute',
    args: [b.paymentId, 3000, keccak256(toBytes('ruling'))],
  });
  await dc.publicClient.waitForTransactionReceipt({ hash: h });
  // ERC-721 transfer of the payer's agent (clears its wallet)
  await send(dc, payer, requireContract(dc.cfg, 'identityRegistry'), identityRegistryAbi, 'transferFrom', [
    payer.address,
    newOwner.address,
    payerAgentId,
  ]);
  await indexAll();
}, 600_000);

afterAll(async () => {
  await t?.drop();
  await dc?.stop();
});

describe('streams', () => {
  it('index the deployed ERC-8004 + ChainPe contracts + TrustScoreRegistry + PaymentPolicy (nothing skipped)', () => {
    expect(idx.streams.map((s) => s.name)).toEqual(['erc8004', 'chainpe']);
    expect(idx.skipped).toEqual([]);
  });
});

describe('projections, one per event', () => {
  it('Registered + MetadataSet(agentWallet) → agents, agent_identities, agent_wallets', async () => {
    const a = await one<{ owner: string; agent_wallet: string; agent_uri: string; global_id: string }>(
      t.db,
      sql`SELECT owner, agent_wallet, agent_uri, global_id FROM agents WHERE agent_id = ${agentId.toString()}`,
    );
    expect(a.owner).toBe(provider.address.toLowerCase());
    expect(a.agent_wallet).toBe(provider.address.toLowerCase());
    expect(a.agent_uri).toBe('https://provider.example/agent.json');
    expect(a.global_id).toBe(`eip155:31337:${requireContract(dc.cfg, 'identityRegistry').toLowerCase()}:${agentId}`);
    const kinds = (
      await t.db.execute(
        sql`SELECT kind FROM agent_identities WHERE agent_id = ${agentId.toString()} ORDER BY block_number, log_index`,
      )
    ).rows.map((r) => (r as { kind: string }).kind);
    expect(kinds).toEqual(['registered', 'wallet_set']);
    const job = await one<{ queue: string }>(t.db, sql`SELECT queue FROM jobs WHERE key = ${`agent:31337:${agentId}`}`);
    expect(job.queue).toBe('fetch.registration');
  });

  it('ERC-721 Transfer → new owner, agent wallet cleared, transferred history', async () => {
    const a = await one<{ owner: string; agent_wallet: string | null }>(
      t.db,
      sql`SELECT owner, agent_wallet FROM agents WHERE agent_id = ${payerAgentId.toString()}`,
    );
    expect(a.owner).toBe(newOwner.address.toLowerCase());
    expect(a.agent_wallet).toBeNull();
    const kinds = (
      await t.db.execute(
        sql`SELECT kind FROM agent_identities WHERE agent_id = ${payerAgentId.toString()} ORDER BY block_number, log_index`,
      )
    ).rows.map((r) => (r as { kind: string }).kind);
    expect(kinds).toEqual(['registered', 'wallet_set', 'wallet_unset', 'transferred']);
    const w = (
      await t.db.execute(
        sql`SELECT address, role, active FROM agent_wallets WHERE agent_id = ${payerAgentId.toString()} ORDER BY role, address`,
      )
    ).rows;
    expect(w).toContainEqual({ address: newOwner.address.toLowerCase(), role: 'owner', active: true });
    expect(w).toContainEqual({ address: payer.address.toLowerCase(), role: 'owner', active: false });
  });

  it('ServicePublished / ServiceUpdated / ServiceActiveSet → agent_services (snapshot fields read at the event block)', async () => {
    const s = await one<Record<string, unknown>>(
      t.db,
      sql`SELECT * FROM agent_services WHERE service_id = ${serviceId}`,
    );
    expect(s.price_atomic).toBe('600000');
    expect(s.version).toBe(1); // 0 at publish, +1 per update
    expect(s.active).toBe(false);
    expect(s.completion_window_s).toBe(60);
    expect(s.review_window_s).toBe(60);
    expect(s.modes).toBe(3);
    expect(s.category_hash).toBe(keccak256(toBytes('research')));
    expect(s.pay_to).toBe(provider.address.toLowerCase());
  });

  it('PaymentSettled / DeliveryRecorded / ServiceConfirmed / PaymentRefunded / FeedbackEligible (direct)', async () => {
    const p = await one<Record<string, unknown>>(t.db, sql`SELECT * FROM payments WHERE payment_id = ${ids.direct!}`);
    expect([p.mode, p.amount_atomic, p.refunded_atomic, p.receipt_status, p.escrow_status]).toEqual([
      'direct',
      '500000',
      '100000',
      'partially_refunded',
      null,
    ]);
    expect(p.relayer).toBe(relayer.address.toLowerCase());
    const r = await one<Record<string, unknown>>(
      t.db,
      sql`SELECT * FROM service_requests WHERE payment_id = ${ids.direct!}`,
    );
    expect([r.status, r.outcome, r.feedback_eligible, r.mode, r.consumer_agent_id]).toEqual([
      'confirmed',
      'satisfied',
      true,
      'direct',
      payerAgentId.toString(),
    ]);
    expect(r.evidence_hash).toBe(keccak256(toBytes('delivery')));
    const rc = await one<Record<string, unknown>>(
      t.db,
      sql`SELECT * FROM payment_receipts WHERE payment_id = ${ids.direct!}`,
    );
    expect(BigInt(rc.gas_used as string)).toBeGreaterThan(0n);
    expect(rc.finality).toBe('confirmed');
  });

  it('EscrowFunded / CompletionSubmitted / CompletionConfirmed / EscrowReleased / FeedbackEligible (escrow A)', async () => {
    const p = await one<Record<string, unknown>>(
      t.db,
      sql`SELECT escrow_status, refunded_atomic FROM payments WHERE payment_id = ${ids.escrowA!}`,
    );
    expect(p).toEqual({ escrow_status: 'released', refunded_atomic: '0' });
    const r = await one<Record<string, unknown>>(
      t.db,
      sql`SELECT * FROM service_requests WHERE payment_id = ${ids.escrowA!}`,
    );
    expect([r.status, r.outcome, r.feedback_eligible, r.evidence_level, r.last_actor]).toEqual([
      'released',
      'confirmed',
      true,
      2,
      payer.address.toLowerCase(),
    ]);
    expect(r.validation_request_hash).toBe(ids.vrh);
    expect(r.review_deadline).not.toBeNull();
    const job = await one<{ queue: string }>(
      t.db,
      sql`SELECT queue FROM jobs WHERE key = ${`evidence:${keccak256(toBytes('evidence-a'))}`}`,
    );
    expect(job.queue).toBe('fetch.evidence');
  });

  it('DisputeOpened / DisputeResolved → disputes + resolved split (escrow B)', async () => {
    const d = await one<Record<string, unknown>>(
      t.db,
      sql`SELECT status, payer_share_bps, ruling_hash, opener FROM disputes WHERE payment_id = ${ids.escrowB!}`,
    );
    expect(d).toEqual({
      status: 'resolved',
      payer_share_bps: 3000,
      ruling_hash: keccak256(toBytes('ruling')),
      opener: payer.address.toLowerCase(),
    });
    const p = await one<Record<string, unknown>>(
      t.db,
      sql`SELECT escrow_status, refunded_atomic FROM payments WHERE payment_id = ${ids.escrowB!}`,
    );
    expect(p).toEqual({ escrow_status: 'resolved', refunded_atomic: '150000' });
    const r = await one<Record<string, unknown>>(
      t.db,
      sql`SELECT status, outcome, payer_share_bps FROM service_requests WHERE payment_id = ${ids.escrowB!}`,
    );
    expect(r).toEqual({ status: 'resolved', outcome: 'dispute_resolved', payer_share_bps: 3000 });
  });

  it('EscrowRefunded(completion timeout) → refunded (escrow C)', async () => {
    const r = await one<Record<string, unknown>>(
      t.db,
      sql`SELECT status, outcome FROM service_requests WHERE payment_id = ${ids.escrowC!}`,
    );
    expect(r).toEqual({ status: 'refunded', outcome: 'completion_timeout' });
    const p = await one<Record<string, unknown>>(
      t.db,
      sql`SELECT escrow_status, refunded_atomic FROM payments WHERE payment_id = ${ids.escrowC!}`,
    );
    expect(p).toEqual({ escrow_status: 'refunded', refunded_atomic: '500000' });
  });

  it('NewFeedback → reputation_feedback with request_id parsed from tag2, counted by the rules', async () => {
    const f = await one<Record<string, unknown>>(
      t.db,
      sql`SELECT value, request_id, counted, revoked, client FROM reputation_feedback WHERE agent_id = ${agentId.toString()}`,
    );
    expect(f).toEqual({
      value: '90',
      request_id: ids.requestA,
      counted: true,
      revoked: false,
      client: payer.address.toLowerCase(),
    });
  });

  it('ValidationRequest → validation_records linked to the escrow payment', async () => {
    const v = await one<Record<string, unknown>>(
      t.db,
      sql`SELECT agent_id, validator, payment_id, response FROM validation_records WHERE request_hash = ${ids.vrh!}`,
    );
    expect(v).toEqual({
      agent_id: agentId.toString(),
      validator: validator.address.toLowerCase(),
      payment_id: ids.escrowA,
      response: null,
    });
  });

  it('FeedbackRevoked / ResponseAppended / ValidationResponse', async () => {
    await send(dc, provider, requireContract(dc.cfg, 'reputationRegistry'), reputationRegistryAbi, 'appendResponse', [
      agentId,
      payer.address,
      1n,
      'https://provider.example/resp.json',
      `0x${'00'.repeat(32)}`,
    ]);
    await send(dc, payer, requireContract(dc.cfg, 'reputationRegistry'), reputationRegistryAbi, 'revokeFeedback', [
      agentId,
      1n,
    ]);
    const { validationRegistryAbi } = await import('@chainpe-aevum/shared');
    await send(
      dc,
      validator,
      requireContract(dc.cfg, 'validationRegistry'),
      validationRegistryAbi,
      'validationResponse',
      [ids.vrh, 95, 'https://v.example/r.json', keccak256(toBytes('report')), 'chainpe'],
    );
    await indexAll();
    const f = await one<{ revoked: boolean }>(
      t.db,
      sql`SELECT revoked FROM reputation_feedback WHERE agent_id = ${agentId.toString()}`,
    );
    expect(f.revoked).toBe(true);
    const resp = await one<{ responder: string }>(
      t.db,
      sql`SELECT responder FROM reputation_responses WHERE agent_id = ${agentId.toString()}`,
    );
    expect(resp.responder).toBe(provider.address.toLowerCase());
    const v = await one<{ response: number; tag: string }>(
      t.db,
      sql`SELECT response, tag FROM validation_records WHERE request_hash = ${ids.vrh!}`,
    );
    expect(v).toEqual({ response: 95, tag: 'chainpe' });
  });
});

describe('finality (CHAINPE_CONFIRMATIONS = 3)', () => {
  it('promotes to confirmed only at depth ≥ 3 with a hash re-check', async () => {
    const before = await idx.lag();
    await send(dc, provider, requireContract(dc.cfg, 'serviceRegistry'), serviceRegistryAbi, 'setServiceActive', [
      serviceId,
      true,
    ]);
    await idx.tick();
    const fin = async () =>
      (
        await one<{ finality: string }>(
          t.db,
          sql`SELECT finality FROM indexed_events WHERE event_name = 'ServiceActiveSet' ORDER BY block_number DESC LIMIT 1`,
        )
      ).finality;
    expect(await fin()).toBe('included');
    await mine(dc.rpcUrl, 1);
    await idx.tick();
    expect(await fin()).toBe('included'); // 2 confirmations
    await mine(dc.rpcUrl, 1);
    await idx.tick();
    expect(await fin()).toBe('confirmed'); // 3 confirmations
    expect(before.lagBlocks).toBe(0);
  });
});

describe('replay idempotency', () => {
  it('re-indexing any range leaves the DB unchanged', async () => {
    await indexAll();
    const before = await dumpProjections(t.db);
    const start = dc.cfg.contracts.deployedAtBlock!;
    // move every cursor back without removing anything: the same logs are fetched, upserted and re-projected
    await t.db.execute(sql`UPDATE indexer_cursors SET last_block = ${start + 5}, last_block_hash = NULL`);
    await idx.tick();
    expect(await dumpProjections(t.db)).toEqual(before);
    await t.db.execute(sql`UPDATE indexer_cursors SET last_block = ${start - 1}, last_block_hash = NULL`);
    await idx.tick();
    expect(await dumpProjections(t.db)).toEqual(before);
  });

  it('a fresh index of the same chain gives the same DB, also with chunk = 100 (many getLogs calls)', async () => {
    const before = await dumpProjections(t.db);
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
});

describe('getLogs chunking', () => {
  it('halves the chunk on range errors down to 100 and keeps the smaller size', async () => {
    const seen: Array<[bigint, bigint]> = [];
    const fake = async (a: bigint, b: bigint): Promise<Log[]> => {
      seen.push([a, b]);
      if (b - a + 1n > 300n) throw new Error('query exceeds max block range 300');
      return [];
    };
    const halves: number[] = [];
    const r = await getLogsChunked(fake, 0, 1999, 2000, (s) => halves.push(s));
    expect(halves).toEqual([1000, 500, 250]);
    expect(r.chunk).toBe(250);
    expect(r.calls.filter(([a, b]) => b - a + 1 <= 300).length).toBe(8); // 2000 / 250
    expect(r.calls[r.calls.length - 1]).toEqual([1750, 1999]);
  });

  it('gives up below the minimum chunk and rethrows non-range errors', async () => {
    const always = async (): Promise<Log[]> => {
      throw new Error('block range too large');
    };
    await expect(getLogsChunked(always, 0, 999, 2000)).rejects.toThrow('block range');
    const other = async (): Promise<Log[]> => {
      throw new Error('connection refused');
    };
    await expect(getLogsChunked(other, 0, 10, 2000)).rejects.toThrow('connection refused');
    expect(isRangeError(new Error('Log response size exceeded'))).toBe(true);
    expect(MIN_CHUNK).toBe(100);
  });
});
