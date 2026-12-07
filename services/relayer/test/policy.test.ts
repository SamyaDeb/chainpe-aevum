/**
 * on the dev chain + Postgres: the PaymentPolicy path of the relayer.
 *   BE-REL-POL-1 pre-flight with previewPay: a vault check failing is stored by name (OverPerTxCap), nothing is sent;
 *   BE-REL-POL-2 a payment that needs the owner fails without the OwnerApproval signature and is sent with it;
 *   BE-REL-POL-3 session-signed consumer actions (confirmEscrow, confirmDirect, disputeEscrow) relayed; a wrong signer is refused in pre-flight;
 *   E2E-03 (keeper part) provider never delivers → refundExpired → claimRefund credits the owner (RefundCredited, I-3);
 *   E2E-05 (keeper part) dispute (session-signed) + arbiter silent 7 d → resolveDisputeTimeout 50/50 (I-7) → claimRefund of the payer half;
 *   E2E-11 (keeper part) validator answers 95 → after the grace period releaseWithValidation → EscrowReleased(reason 3).
 */
import { sql } from 'drizzle-orm';
import { keccak256, toBytes } from 'viem';
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createSession,
  createTestDb,
  depositToPolicy,
  fundAccount,
  mine,
  newActor,
  policyAddress,
  policyIntent,
  publishService,
  registerAgent,
  send,
  sessionConfig,
  signConsumerAction,
  signPolicyPay,
  startDevChain,
  submitCompletion,
  validationRequest,
  type Actor,
  type DevChain,
  type TestDb,
} from '@chainpe-aevum/devkit';
import { Indexer } from '@chainpe-aevum/indexer';
import {
  CONFIRM_ESCROW_DATA_HASH,
  ConsumerActionKind,
  DirectOutcome,
  agentPaymentEscrowAbi,
  computeValidationRequestHash,
  confirmDirectDataHash,
  disputeDataHash,
  fiatTokenAbi,
  paymentPolicyAbi,
  requireContract,
  serviceRegistryAbi,
  validationRegistryAbi,
  type Hex32,
} from '@chainpe-aevum/shared';
import { runKeeper } from '../src/keeper.ts';
import { policyPayData } from '../src/policy.ts';
import { Relayer } from '../src/relayer.ts';

let dc: DevChain;
let t: TestDb;
let idx: Indexer;
let provider: Actor, owner: Actor, validator: Actor;
let session: PrivateKeyAccount;
let providerAgent: bigint, ownerAgent: bigint, serviceId: Hex32, validatedService: Hex32, priceyService: Hex32;
const relayerAccount = privateKeyToAccount(generatePrivateKey());
const mkRelayer = () => new Relayer({ db: t.db, cfg: dc.cfg, client: dc.publicClient, account: relayerAccount });

const read = <T>(address: `0x${string}`, abi: typeof paymentPolicyAbi, functionName: string, args: unknown[]) =>
  dc.publicClient.readContract({ address, abi, functionName, args }) as Promise<T>;
const vaultBalance = () => read<bigint>(policyAddress(dc), paymentPolicyAbi, 'balanceOf', [owner.address]);
const escrowStatus = async (pid: Hex32) =>
  (
    await read<{ status: number }>(requireContract(dc.cfg, 'agentPaymentEscrow'), agentPaymentEscrowAbi, 'getEscrow', [
      pid,
    ])
  ).status;

/** A signed vault intent row, as the API's authorize leaves it (status signed). */
async function policyRow(mode: 'direct' | 'escrow', o: { amount?: bigint; withOwner?: boolean; service?: Hex32 } = {}) {
  const p = await policyIntent(dc, {
    serviceId: o.service ?? serviceId,
    payeeAgentId: providerAgent,
    payerAgentId: ownerAgent,
    payTo: provider.address,
    amount: o.amount ?? 500_000n,
    mode,
  });
  const s = await signPolicyPay(dc, session, p, o.withOwner ? owner.account : undefined);
  const j = Object.fromEntries(Object.entries(p.intent).map(([k, v]) => [k, typeof v === 'bigint' ? v.toString() : v]));
  const row = (
    await t.db.execute(sql`
      INSERT INTO payment_intents (chain_id, intent_hash, request_id, target, via_policy, session_key, intent, amount_atomic, status,
        session_signature, owner_signature, spend_deadline, valid_before)
      VALUES (31337, ${p.paymentId}, ${p.intent.requestId}, ${p.target.toLowerCase()}, true, ${session.address.toLowerCase()},
        ${JSON.stringify(j)}::jsonb, ${p.intent.amount.toString()}::numeric, 'signed', ${s.sessionSig},
        ${o.withOwner ? s.ownerSig : null}, ${s.deadline.toString()}::numeric, now() + interval '10 minutes') RETURNING id`)
  ).rows[0] as { id: string };
  return { ...p, ...s, id: row.id };
}

const intentRow = async (id: string) =>
  (await t.db.execute(sql`SELECT status, last_error_code, tx_hash FROM payment_intents WHERE id = ${id}`)).rows[0] as {
    status: string;
    last_error_code: string | null;
    tx_hash: string | null;
  };

/** A consumer action row, as the API's confirm/dispute leaves it. */
async function actionRow(
  pid: Hex32,
  requestId: Hex32,
  kind: 'confirmEscrow' | 'disputeEscrow' | 'confirmDirect',
  signer: PrivateKeyAccount = session,
) {
  const reasonHash = keccak256(toBytes('late and wrong'));
  const reasonUri = 'https://api.example/v1/evidence/reason';
  const [action, dataHash, data] =
    kind === 'confirmEscrow'
      ? [ConsumerActionKind.CONFIRM_ESCROW, CONFIRM_ESCROW_DATA_HASH, {}]
      : kind === 'disputeEscrow'
        ? [ConsumerActionKind.DISPUTE_ESCROW, disputeDataHash(reasonHash, reasonUri), { reasonHash, reasonUri }]
        : [ConsumerActionKind.CONFIRM_DIRECT, confirmDirectDataHash(DirectOutcome.SATISFIED), { outcome: 'satisfied' }];
  const s = await signConsumerAction(dc, signer, pid, action, dataHash);
  const row = (
    await t.db.execute(sql`
      INSERT INTO consumer_actions (chain_id, payment_id, request_id, kind, session_key, deadline, data, signature)
      VALUES (31337, ${pid}, ${requestId}, ${kind}, ${session.address.toLowerCase()}, ${s.deadline.toString()}::numeric,
        ${JSON.stringify(data)}::jsonb, ${s.signature}) RETURNING id`)
  ).rows[0] as { id: string };
  return row.id;
}
const actionState = async (id: string) =>
  (await t.db.execute(sql`SELECT status, last_error_code, tx_hash FROM consumer_actions WHERE id = ${id}`)).rows[0] as {
    status: string;
    last_error_code: string | null;
    tx_hash: string | null;
  };

/** relayer pass + mine + index, until the queue is idle */
async function settle(r: Relayer) {
  for (let i = 0; i < 3; i++) {
    await r.processOnce();
    await mine(dc.rpcUrl, 1);
    await idx.tick();
  }
}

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
  owner = await newActor(dc, 20_000_000n);
  validator = await newActor(dc);
  session = privateKeyToAccount(generatePrivateKey()); // signs only: no gas, no tUSD8
  await fundAccount(dc, relayerAccount.address, { native: 10n ** 19n });
  providerAgent = await registerAgent(dc, provider);
  ownerAgent = await registerAgent(dc, owner);
  serviceId = await publishService(dc, provider, providerAgent, {
    price: 500_000n,
    completionWindow: 60,
    reviewWindow: 60,
  });
  validatedService = await publishService(dc, provider, providerAgent, {
    name: 'validated',
    price: 500_000n,
    completionWindow: 600,
    reviewWindow: 3600,
    requiredValidator: validator.address,
    minValidationScore: 90,
  });
  priceyService = await publishService(dc, provider, providerAgent, { name: 'pricey', price: 700_000n });
  await depositToPolicy(dc, owner, 10_000_000n);
  // maxPerTx 1, approval above 0.6, daily 5, total 10
  await createSession(
    dc,
    owner,
    session.address,
    await sessionConfig(dc, ownerAgent, {
      maxPerTx: 1_000_000n,
      dailyCap: 5_000_000n,
      totalCap: 10_000_000n,
      approvalThreshold: 600_000n,
      expiry: (await dc.publicClient.getBlock()).timestamp + 60n * 86_400n, // outlives the 7-day dispute warp of E2E-05
    }),
  );
  await idx.tick();
}, 600_000);

afterAll(async () => {
  await t?.drop();
  await dc?.stop();
});

describe('BE-REL-POL-1 pay pre-flight', () => {
  it('a vault payment within the limits is sent as PaymentPolicy.pay, indexed with its session key', async () => {
    const r = mkRelayer();
    const p = await policyRow('direct');
    expect(await r.submitIntent(p.id)).toBe('sent');
    await settle(r);
    expect((await intentRow(p.id)).status).toBe('confirmed');
    const pay = (await t.db.execute(sql`SELECT session_key, payer FROM payments WHERE payment_id = ${p.paymentId}`))
      .rows[0];
    expect(pay).toEqual({ session_key: session.address.toLowerCase(), payer: policyAddress(dc).toLowerCase() });
  });

  it('above maxPerTx: previewPay names the reason (OverPerTxCap) and nothing is sent', async () => {
    const before = await dc.publicClient.getTransactionCount({ address: relayerAccount.address });
    const p = await policyRow('direct', { amount: 1_500_000n });
    expect(await mkRelayer().submitIntent(p.id)).toBe('failed');
    expect(await intentRow(p.id)).toMatchObject({ status: 'failed', last_error_code: 'OverPerTxCap', tx_hash: null });
    expect(await dc.publicClient.getTransactionCount({ address: relayerAccount.address })).toBe(before);
  });

  it("the target's own checks still run in pre-flight (eth_call): a paused service → ServiceInactive", async () => {
    const paused = await publishService(dc, provider, providerAgent, { name: 'paused', price: 500_000n });
    await send(dc, provider, requireContract(dc.cfg, 'serviceRegistry'), serviceRegistryAbi, 'setServiceActive', [
      paused,
      false,
    ]);
    const p = await policyRow('direct', { service: paused });
    expect(await mkRelayer().submitIntent(p.id)).toBe('failed');
    expect((await intentRow(p.id)).last_error_code).toBe('ServiceInactive');
  });

  it('a Spend deadline that passed → AuthDeadlinePassed, nothing sent', async () => {
    const p = await policyRow('direct');
    await t.db.execute(sql`UPDATE payment_intents SET spend_deadline = 1 WHERE id = ${p.id}`);
    expect(await mkRelayer().submitIntent(p.id)).toBe('failed');
    expect((await intentRow(p.id)).last_error_code).toBe('AuthDeadlinePassed');
  });

  it('policyPayData encodes the exact pay() call the vault expects', async () => {
    const p = await policyIntent(dc, {
      serviceId,
      payeeAgentId: providerAgent,
      payerAgentId: ownerAgent,
      payTo: provider.address,
      amount: 500_000n,
      mode: 'escrow',
    });
    const s = await signPolicyPay(dc, session, p);
    const call = policyPayData(dc.cfg, {
      intent: p.intent,
      sessionKey: session.address,
      deadline: s.deadline,
      sessionSignature: s.sessionSig,
      ownerSignature: '0x',
    });
    expect(call.to).toBe(policyAddress(dc));
    await dc.publicClient.call({ account: relayerAccount, to: call.to, data: call.data }); // does not revert
  });
});

describe('BE-REL-POL-2 owner approval', () => {
  it('above approvalThreshold: fails OwnerApprovalRequired without the owner signature, is sent with it', async () => {
    const without = await policyRow('escrow', { amount: 700_000n, service: priceyService });
    expect(await mkRelayer().submitIntent(without.id)).toBe('failed');
    expect((await intentRow(without.id)).last_error_code).toBe('OwnerApprovalRequired');
    const r = mkRelayer();
    const withOwner = await policyRow('escrow', { amount: 700_000n, withOwner: true, service: priceyService });
    expect(await r.submitIntent(withOwner.id)).toBe('sent');
    await settle(r);
    expect(await escrowStatus(withOwner.paymentId)).toBe(1); // FUNDED
    const spend = (
      await t.db.execute(
        sql`SELECT args FROM indexed_events WHERE event_name = 'PolicySpend' AND entity_keys @> ARRAY[${`payment:${withOwner.paymentId}`}]::text[]`,
      )
    ).rows[0] as { args: { ownerApproved: boolean } };
    expect(spend.args.ownerApproved).toBe(true);
  });
});

describe('BE-REL-POL-3 session-signed consumer actions', () => {
  it('confirmEscrow: the relayer submits PaymentPolicy.confirmEscrow → RELEASED, last_actor = the session key', async () => {
    const r = mkRelayer();
    const p = await policyRow('escrow');
    await r.submitIntent(p.id);
    await settle(r);
    await submitCompletion(dc, provider, p.paymentId);
    await idx.tick();
    const a = await actionRow(p.paymentId, p.intent.requestId, 'confirmEscrow');
    await settle(r);
    expect((await actionState(a)).status).toBe('included');
    expect(await escrowStatus(p.paymentId)).toBe(3); // RELEASED
    const req = (
      await t.db.execute(sql`SELECT status, last_actor FROM service_requests WHERE payment_id = ${p.paymentId}`)
    ).rows[0];
    expect(req).toEqual({ status: 'released', last_actor: session.address.toLowerCase() });
  });

  it('confirmDirect(SATISFIED) is relayed for a direct vault payment', async () => {
    const r = mkRelayer();
    const p = await policyRow('direct');
    await r.submitIntent(p.id);
    await settle(r);
    const a = await actionRow(p.paymentId, p.intent.requestId, 'confirmDirect');
    await settle(r);
    expect((await actionState(a)).status).toBe('included');
    const req = (
      await t.db.execute(sql`SELECT status, outcome FROM service_requests WHERE payment_id = ${p.paymentId}`)
    ).rows[0];
    expect(req).toEqual({ status: 'confirmed', outcome: 'satisfied' });
  });

  it('a ConsumerAction signed by another key fails pre-flight (BadSessionSignature); nothing is sent', async () => {
    const r = mkRelayer();
    const p = await policyRow('escrow');
    await r.submitIntent(p.id);
    await settle(r);
    await submitCompletion(dc, provider, p.paymentId);
    const before = await dc.publicClient.getTransactionCount({ address: relayerAccount.address });
    const a = await actionRow(
      p.paymentId,
      p.intent.requestId,
      'confirmEscrow',
      privateKeyToAccount(generatePrivateKey()),
    );
    expect(await r.submitAction(a)).toBe('failed');
    expect(await actionState(a)).toMatchObject({
      status: 'failed',
      last_error_code: 'BadSessionSignature',
      tx_hash: null,
    });
    expect(await dc.publicClient.getTransactionCount({ address: relayerAccount.address })).toBe(before);
  });
});

describe('keeper on vault payments (E2E-03, E2E-05, E2E-11 keeper parts)', () => {
  it('E2E-03: never delivered → keeper refundExpired → keeper claimRefund credits the owner once (RefundCredited, I-3)', async () => {
    const r = mkRelayer();
    const p = await policyRow('escrow');
    await r.submitIntent(p.id);
    await settle(r);
    const afterPay = await vaultBalance();
    await dc.testClient.increaseTime({ seconds: 61 });
    await mine(dc.rpcUrl, 1);
    await idx.tick();
    const first = (await runKeeper(r)).filter((x) => x.txHash).map((x) => `${x.action}:${x.paymentId}`);
    expect(first).toContain(`refundExpired:${p.paymentId}`);
    await mine(dc.rpcUrl, 1);
    await idx.tick();
    const second = (await runKeeper(r)).filter((x) => x.txHash).map((x) => `${x.action}:${x.paymentId}`);
    expect(second).toContain(`claimRefund:${p.paymentId}`);
    await mine(dc.rpcUrl, 1);
    await idx.tick();
    expect(await vaultBalance()).toBe(afterPay + 500_000n);
    const pay = (
      await t.db.execute(
        sql`SELECT refunded_atomic::text AS refunded, refund_credited_atomic::text AS credited FROM payments WHERE payment_id = ${p.paymentId}`,
      )
    ).rows[0];
    expect(pay).toEqual({ refunded: '500000', credited: '500000' });
    const req = (
      await t.db.execute(
        sql`SELECT status, outcome, feedback_eligible, evidence_level FROM service_requests WHERE payment_id = ${p.paymentId}`,
      )
    ).rows[0];
    expect(req).toEqual({
      status: 'refunded',
      outcome: 'completion_timeout',
      feedback_eligible: true,
      evidence_level: 4,
    });
    // claimed exactly once: nothing due any more for this payment
    expect((await runKeeper(r)).some((x) => x.paymentId === p.paymentId)).toBe(false);
    // I-3: the vault holds exactly Σ owner balances (one owner on this chain)
    const vaultTokens = (await dc.publicClient.readContract({
      address: dc.cfg.paymentTokens[0]!.address,
      abi: fiatTokenAbi,
      functionName: 'balanceOf',
      args: [policyAddress(dc)],
    })) as bigint;
    expect(vaultTokens).toBe(await vaultBalance());
  });

  it('E2E-05: session-signed dispute, arbiter silent 7 d → resolveDisputeTimeout 50/50 (I-7) → claimRefund of the payer half', async () => {
    const r = mkRelayer();
    const p = await policyRow('escrow');
    await r.submitIntent(p.id);
    await settle(r);
    await submitCompletion(dc, provider, p.paymentId);
    await idx.tick();
    const a = await actionRow(p.paymentId, p.intent.requestId, 'disputeEscrow');
    await settle(r);
    expect((await actionState(a)).status).toBe('included');
    expect(await escrowStatus(p.paymentId)).toBe(5); // DISPUTED
    const before = await vaultBalance();
    const payToBefore = (await dc.publicClient.readContract({
      address: dc.cfg.paymentTokens[0]!.address,
      abi: fiatTokenAbi,
      functionName: 'balanceOf',
      args: [provider.address],
    })) as bigint;
    await dc.testClient.increaseTime({ seconds: 7 * 86_400 + 1 });
    await mine(dc.rpcUrl, 1);
    await idx.tick();
    const done = (await runKeeper(r)).filter((x) => x.txHash).map((x) => `${x.action}:${x.paymentId}`);
    expect(done).toContain(`resolveDisputeTimeout:${p.paymentId}`);
    await mine(dc.rpcUrl, 1);
    await idx.tick();
    const claim = (await runKeeper(r)).filter((x) => x.txHash).map((x) => `${x.action}:${x.paymentId}`);
    expect(claim).toContain(`claimRefund:${p.paymentId}`);
    await mine(dc.rpcUrl, 1);
    await idx.tick();
    const payToAfter = (await dc.publicClient.readContract({
      address: dc.cfg.paymentTokens[0]!.address,
      abi: fiatTokenAbi,
      functionName: 'balanceOf',
      args: [provider.address],
    })) as bigint;
    // other vault payments may be refunded in the same keeper passes (the 7-day warp expires them): read this spend's own credit
    const spend = await read<readonly [string, string, string, bigint, bigint]>(
      policyAddress(dc),
      paymentPolicyAbi,
      'spends',
      [p.paymentId],
    );
    const payerShare = spend[4];
    expect((await vaultBalance()) - before).toBeGreaterThanOrEqual(payerShare);
    const resolved = (
      await t.db.execute(
        sql`SELECT args FROM indexed_events WHERE event_name = 'DisputeResolved' AND entity_keys @> ARRAY[${`payment:${p.paymentId}`}]::text[]`,
      )
    ).rows[0] as { args: { toPayer: string; toPayTo: string } };
    expect(payerShare).toBe(250_000n);
    expect(BigInt(resolved.args.toPayer)).toBe(payerShare);
    expect(BigInt(resolved.args.toPayer) + BigInt(resolved.args.toPayTo)).toBe(500_000n); // I-7
    expect(payToAfter - payToBefore).toBeGreaterThanOrEqual(BigInt(resolved.args.toPayTo));
    const d = (await t.db.execute(sql`SELECT status, payer_share_bps FROM disputes WHERE payment_id = ${p.paymentId}`))
      .rows[0];
    expect(d).toEqual({ status: 'resolved_timeout', payer_share_bps: 5000 });
  });

  it('E2E-11: the validator answers 95; the keeper waits for the grace period, then releaseWithValidation → reason 3', async () => {
    const r = mkRelayer();
    const p = await policyRow('escrow', { service: validatedService });
    await r.submitIntent(p.id);
    await settle(r);
    const ev = keccak256(toBytes('validated output'));
    const vrh = computeValidationRequestHash({ chainId: dc.chainId, paymentId: p.paymentId, evidenceHash: ev });
    await validationRequest(dc, provider, validator.address, providerAgent, vrh);
    await submitCompletion(dc, provider, p.paymentId, ev, 'https://provider.example/ev.json', vrh);
    await send(
      dc,
      validator,
      requireContract(dc.cfg, 'validationRegistry'),
      validationRegistryAbi,
      'validationResponse',
      [vrh, 95, 'https://validator.example/report.json', keccak256(toBytes('report')), 'chainpe'],
    );
    await mine(dc.rpcUrl, 1);
    await idx.tick();
    const early = await runKeeper(r);
    expect(early.find((x) => x.paymentId === p.paymentId)).toMatchObject({ action: 'releaseWithValidation' });
    expect(early.find((x) => x.paymentId === p.paymentId)?.txHash).toBeUndefined(); // TooEarly: pre-flight skipped it
    await dc.testClient.increaseTime({ seconds: 601 });
    await mine(dc.rpcUrl, 1);
    await idx.tick();
    const due = (await runKeeper(r)).filter((x) => x.txHash).map((x) => `${x.action}:${x.paymentId}`);
    expect(due).toContain(`releaseWithValidation:${p.paymentId}`);
    await mine(dc.rpcUrl, 1);
    await idx.tick();
    const rel = (
      await t.db.execute(
        sql`SELECT args FROM indexed_events WHERE event_name = 'EscrowReleased' AND entity_keys @> ARRAY[${`payment:${p.paymentId}`}]::text[]`,
      )
    ).rows[0] as { args: { reason: string } };
    expect(String(rel.args.reason)).toBe('3');
    const req = (
      await t.db.execute(sql`SELECT outcome, evidence_level FROM service_requests WHERE payment_id = ${p.paymentId}`)
    ).rows[0];
    expect(req).toEqual({ outcome: 'validated', evidence_level: 3 });
  });
});
