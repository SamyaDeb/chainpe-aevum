/** BE-REL-1..6 on the dev chain + Postgres. */
import { sql } from 'drizzle-orm';
import { keccak256, toBytes } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createTestDb,
  escrowCall,
  fundAccount,
  mine,
  newActor,
  publishService,
  rawRpc,
  registerAgent,
  send,
  signedIntent,
  startDevChain,
  submitCompletion,
  type Actor,
  type DevChain,
  type TestDb,
} from '@chainpe-aevum/devkit';
import { Indexer } from '@chainpe-aevum/indexer';
import { chainPePaymentAbi, serviceRegistryAbi, requireContract } from '@chainpe-aevum/shared';
import { decodeRevert } from '../src/errors.ts';
import { runKeeper } from '../src/keeper.ts';
import { Relayer } from '../src/relayer.ts';

let dc: DevChain;
let t: TestDb;
let idx: Indexer;
let provider: Actor, payer: Actor, poor: Actor;
let agentId: bigint, serviceId: `0x${string}`;
const relayerKey = generatePrivateKey(); // throwaway, in memory only
const relayerAccount = privateKeyToAccount(relayerKey);

const mkRelayer = (o: Partial<ConstructorParameters<typeof Relayer>[0]> = {}) =>
  new Relayer({ db: t.db, cfg: dc.cfg, client: dc.publicClient, account: relayerAccount, stuckAfterMs: 500, ...o });

/** A signed intent row, as the API's authorize leaves it. */
async function signedRow(
  who: Actor,
  mode: 'direct' | 'escrow',
  o: { lifetimeS?: number; serviceId?: `0x${string}`; requestId?: `0x${string}` } = {},
) {
  const s = await signedIntent(dc, who, {
    serviceId: o.serviceId ?? serviceId,
    payeeAgentId: agentId,
    payTo: provider.address,
    amount: 500_000n,
    mode,
    ...(o.lifetimeS ? { lifetimeS: o.lifetimeS } : {}),
    ...(o.requestId ? { requestId: o.requestId } : {}),
  });
  const j = Object.fromEntries(Object.entries(s.intent).map(([k, v]) => [k, typeof v === 'bigint' ? v.toString() : v]));
  const row = (
    await t.db.execute(sql`
      INSERT INTO payment_intents (chain_id, intent_hash, request_id, target, intent, amount_atomic, status, token_signature, valid_before)
      VALUES (31337, ${s.paymentId}, ${s.intent.requestId}, ${s.target.toLowerCase()}, ${JSON.stringify(j)}::jsonb, 500000, 'signed',
        ${s.signature}, now() + interval '10 minutes') RETURNING id`)
  ).rows[0] as { id: string };
  return { ...s, id: row.id };
}

const intentRow = async (id: string) =>
  (
    await t.db.execute(
      sql`SELECT status, last_error_code, tx_hash, tx_nonce, submit_attempts, tx_fees FROM payment_intents WHERE id = ${id}`,
    )
  ).rows[0] as {
    status: string;
    last_error_code: string | null;
    tx_hash: string | null;
    tx_nonce: string | null;
    submit_attempts: number;
    tx_fees: { bumps: number; maxFeePerGas: string };
  };

beforeAll(async () => {
  [dc, t] = await Promise.all([startDevChain(), createTestDb()]);
  idx = new Indexer({
    db: t.db,
    client: dc.publicClient,
    cfg: dc.cfg,
    confirmations: 1,
    logger: { info() {}, warn() {}, error() {} },
  });
  provider = await newActor(dc);
  payer = await newActor(dc, 20_000_000n);
  poor = await newActor(dc, 0n);
  await fundAccount(dc, relayerAccount.address, { native: 10n ** 19n });
  agentId = await registerAgent(dc, provider);
  serviceId = await publishService(dc, provider, agentId, {
    price: 500_000n,
    modes: 3,
    completionWindow: 60,
    reviewWindow: 60,
  });
});
afterAll(async () => {
  await t?.drop();
  await dc?.stop();
});

describe('BE-REL-1 pre-flight', () => {
  it('a token revert is decoded (INSUFFICIENT_BALANCE) and nothing is sent', async () => {
    const r = mkRelayer();
    const before = await dc.publicClient.getTransactionCount({ address: relayerAccount.address });
    const s = await signedRow(poor, 'direct');
    expect(await r.submitIntent(s.id)).toBe('failed');
    expect(await intentRow(s.id)).toMatchObject({
      status: 'failed',
      last_error_code: 'INSUFFICIENT_BALANCE',
      tx_hash: null,
    });
    expect(await dc.publicClient.getTransactionCount({ address: relayerAccount.address })).toBe(before);
  });

  it('a ChainPe custom error is decoded by name (ServiceInactive)', async () => {
    const other = await publishService(dc, provider, agentId, { name: 'paused-svc', price: 500_000n });
    await send(dc, provider, requireContract(dc.cfg, 'serviceRegistry'), serviceRegistryAbi, 'setServiceActive', [
      other,
      false,
    ]);
    const s = await signedRow(payer, 'direct', { serviceId: other });
    expect(await mkRelayer().submitIntent(s.id)).toBe('failed');
    expect((await intentRow(s.id)).last_error_code).toBe('ServiceInactive');
  });

  it('< 30 s left → INTENT_TOO_CLOSE_TO_EXPIRY', async () => {
    const s = await signedRow(payer, 'direct', { lifetimeS: 20 });
    expect(await mkRelayer().submitIntent(s.id)).toBe('failed');
    expect((await intentRow(s.id)).last_error_code).toBe('INTENT_TOO_CLOSE_TO_EXPIRY');
  });

  it('the same payer already paid the requestId (new salt, sent outside the relayer) → REQUEST_ALREADY_PAID, nothing sent', async () => {
    const again = await signedRow(payer, 'direct');
    // the payer settles the same requestId itself with another salt before the relayer gets to the queued intent
    const self = await signedIntent(dc, payer, {
      serviceId,
      payeeAgentId: agentId,
      payTo: provider.address,
      amount: 500_000n,
      mode: 'direct',
      requestId: again.intent.requestId,
    });
    await send(dc, payer, self.target, chainPePaymentAbi, 'settleWithAuthorization', [self.intent, self.signature]);
    const before = await dc.publicClient.getTransactionCount({ address: relayerAccount.address });
    expect(await mkRelayer().submitIntent(again.id)).toBe('failed');
    expect(await intentRow(again.id)).toMatchObject({
      status: 'failed',
      last_error_code: 'REQUEST_ALREADY_PAID',
      tx_hash: null,
    });
    expect(await dc.publicClient.getTransactionCount({ address: relayerAccount.address })).toBe(before);
    // another payer with the same requestId is not blocked (the failed intent above is no longer live)
    const other = await newActor(dc, 1_000_000n);
    const theirs = await signedRow(other, 'direct', { requestId: again.intent.requestId });
    expect(await mkRelayer().submitIntent(theirs.id)).toBe('sent');
  });

  it('decodeRevert maps unknown errors', () => {
    expect(decodeRevert(new Error('boom')).code).toBe('UNKNOWN_REVERT');
    expect(decodeRevert(new Error('execution reverted: Pausable: paused')).code).toBe('TOKEN_PAUSED');
  });
});

describe('BE-REL-2 idempotent resubmit', () => {
  it('two passes (and two relayer instances) send exactly one transaction', async () => {
    const s = await signedRow(payer, 'direct');
    const before = await dc.publicClient.getTransactionCount({ address: relayerAccount.address });
    const [a, b] = await Promise.all([mkRelayer().submitIntent(s.id), mkRelayer().submitIntent(s.id)]);
    expect([a, b].sort()).toEqual(['sent', 'skipped']);
    expect(await mkRelayer().submitIntent(s.id)).toBe('skipped');
    expect(await dc.publicClient.getTransactionCount({ address: relayerAccount.address })).toBe(before + 1);
    await mkRelayer().processOnce();
    expect(['included', 'confirmed']).toContain((await intentRow(s.id)).status); // local: 1 confirmation
  });

  it('an intent already settled on chain (e.g. self-submitted) is marked included without a new tx', async () => {
    const s = await signedRow(payer, 'direct');
    const someoneElse = await newActor(dc);
    await send(
      dc,
      someoneElse,
      s.target,
      (await import('@chainpe-aevum/shared')).chainPePaymentAbi,
      'settleWithAuthorization',
      [s.intent, s.signature],
    );
    const before = await dc.publicClient.getTransactionCount({ address: relayerAccount.address });
    expect(await mkRelayer().submitIntent(s.id)).toBe('included');
    expect(await dc.publicClient.getTransactionCount({ address: relayerAccount.address })).toBe(before);
  });
});

describe('BE-REL-3 nonces across restarts', () => {
  it('a new process continues from the DB nonce; "nonce too low" resyncs from the chain', async () => {
    const s1 = await signedRow(payer, 'escrow');
    await mkRelayer().submitIntent(s1.id);
    const n1 = parseInt(String((await intentRow(s1.id)).tx_nonce), 10);
    const s2 = await signedRow(payer, 'escrow');
    await mkRelayer().submitIntent(s2.id); // a "restarted" relayer: fresh instance, same DB
    expect(parseInt(String((await intentRow(s2.id)).tx_nonce), 10)).toBe(n1 + 1);
    // the DB falls behind the chain (e.g. a manual send): the send fails with nonce too low, the manager resyncs, the tx goes out
    await t.db.execute(sql`UPDATE relayer_nonces SET next_nonce = 0`);
    const s3 = await signedRow(payer, 'escrow');
    expect(await mkRelayer().submitIntent(s3.id)).toBe('sent');
    expect(parseInt(String((await intentRow(s3.id)).tx_nonce), 10)).toBe(n1 + 2);
  });
});

describe('BE-REL-4 stuck tx bump', () => {
  it('re-sends with the same nonce and +20 % fees, at most 3 times, and records the mined hash', async () => {
    await rawRpc(dc.rpcUrl, 'evm_setAutomine', [false]);
    try {
      const r = mkRelayer({ stuckAfterMs: 1 });
      const s = await signedRow(payer, 'direct');
      expect(await r.submitIntent(s.id)).toBe('sent');
      const first = await intentRow(s.id);
      await new Promise((x) => setTimeout(x, 10));
      expect(await r.track(s.id)).toBe('bumped');
      const second = await intentRow(s.id);
      expect(second.tx_nonce).toBe(first.tx_nonce);
      expect(second.tx_hash).not.toBe(first.tx_hash);
      expect(BigInt(second.tx_fees.maxFeePerGas)).toBe((BigInt(first.tx_fees.maxFeePerGas) * 120n) / 100n + 1n);
      for (let i = 0; i < 4; i++) {
        await new Promise((x) => setTimeout(x, 10));
        await r.track(s.id);
      }
      expect((await intentRow(s.id)).tx_fees.bumps).toBe(3);
      await mine(dc.rpcUrl, 1);
      expect(await r.track(s.id)).toBe('included');
    } finally {
      await rawRpc(dc.rpcUrl, 'evm_setAutomine', [true]);
    }
  });
});

describe('BE-REL-5 out of gas', () => {
  it('pauses the queue (relayer_state.paused) and resumes when funded', async () => {
    const brokeKey = privateKeyToAccount(generatePrivateKey());
    await fundAccount(dc, brokeKey.address, { native: 1000n });
    const r = new Relayer({ db: t.db, cfg: dc.cfg, client: dc.publicClient, account: brokeKey });
    const s = await signedRow(payer, 'direct');
    expect(await r.submitIntent(s.id)).toBe('paused');
    expect((await intentRow(s.id)).status).toBe('signed'); // stays queued, not failed
    const st = (
      await t.db.execute(
        sql`SELECT paused, pause_reason FROM relayer_state WHERE address = ${brokeKey.address.toLowerCase()}`,
      )
    ).rows[0];
    expect(st).toMatchObject({ paused: true });
    expect(String((st as { pause_reason: string }).pause_reason)).toContain('RELAYER_OUT_OF_GAS');
    await fundAccount(dc, brokeKey.address, { native: 10n ** 19n });
    await r.heartbeat();
    expect(r.paused).toBe(false);
    expect(await r.submitIntent(s.id)).toBe('sent');
  });
});

describe('BE-REL-6 keeper', () => {
  it('releaseAfterReview / refundExpired / resolveDisputeTimeout only when due', async () => {
    const r = mkRelayer();
    const fund = async () => {
      const s = await signedRow(payer, 'escrow');
      await r.submitIntent(s.id);
      return s.paymentId;
    };
    const review = await fund();
    const expire = await fund();
    const dispute = await fund();
    await submitCompletion(dc, provider, review);
    await submitCompletion(dc, provider, dispute);
    await escrowCall(dc, payer, 'dispute', [dispute, keccak256(toBytes('x')), 'https://x.example/r.json']);
    await idx.tick();
    expect(await runKeeper(r)).toEqual([]); // nothing due yet
    await dc.testClient.increaseTime({ seconds: 61 });
    await mine(dc.rpcUrl, 1);
    const notDue = await fund(); // funded after the warp: its completion window is still open
    await idx.tick();
    const done = await runKeeper(r);
    const sent = done.filter((d) => d.txHash).map((d) => `${d.action}:${d.paymentId}`);
    expect(sent).toContain(`releaseAfterReview:${review}`);
    expect(sent).toContain(`refundExpired:${expire}`);
    expect(sent.some((x) => x.endsWith(notDue))).toBe(false);
    // dispute timeout window is longer than 61 s: not due yet
    expect(sent.some((x) => x.startsWith('resolveDisputeTimeout'))).toBe(false);
    await dc.testClient.increaseTime({ seconds: 8 * 86400 });
    await mine(dc.rpcUrl, 1);
    await idx.tick();
    const later = (await runKeeper(r)).filter((d) => d.txHash).map((d) => `${d.action}:${d.paymentId}`);
    expect(later).toContain(`resolveDisputeTimeout:${dispute}`);
    expect(later).toContain(`refundExpired:${notDue}`);
    await idx.tick();
    expect(await runKeeper(r)).toEqual([]); // each action once
  });
});
