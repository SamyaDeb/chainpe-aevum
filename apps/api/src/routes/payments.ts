/**
 * Payments: intents (create / authorize / submit / status / cancel), payment status, verify, history.
 * The API never signs and never sends: `submit` hands a signed intent to the relayer (services/relayer) through Postgres.
 * Flow note: `authorize` stores the signature and moves the intent to `signed` (the relayer queue); `submit` is the
 * idempotent "hand to the relayer" call (checks relayer health, NOTIFY relayer_intents) and returns 202 with the current status.
 * Vault intents: `authorize` takes the session key's Spend signature, runs previewPay (POLICY_REJECTED + the named reason,
 * nothing queued); when the owner must co-sign, the intent waits in `awaiting_approval` and `approval.requested` goes to the owner (WS);
 * the owner's OwnerApproval signature (same route) moves it to `signed`.
 */
import { sql } from 'drizzle-orm';
import { Router } from 'express';
import { recoverTypedDataAddress, type Hex } from 'viem';
import { spendTypedData, ownerApprovalTypedData } from '@chainpe-aevum/shared';
import { z } from 'zod';
import {
  explorerLink,
  fiatTokenAbi,
  fromAtomic,
  paymentToken,
  randomBytes32,
  receiveAuthorizationFromConfig,
  type Address,
} from '@chainpe-aevum/shared';
import { principal, requireAuth, requireScope } from '../auth/index.ts';
import { h, type Ctx } from '../app.ts';
import {
  intentFromJson,
  intentToJson,
  typedDataJson,
  DEFAULT_LIFETIME_S,
  VALID_AFTER_SKEW_S,
} from '../domain/intents.ts';
import { evaluatePolicy } from '../domain/policyEval.ts';
import { compare, readChainPayment, type PaymentFacts } from '../domain/receipts.ts';
import { isVault, ownerApprovalTypedJson, readSession, requirePolicy, spendTypedJson } from '../domain/vault.ts';
import { publishApproval } from '../ws/hub.ts';
import { ApiError } from '../errors.ts';
import { cs, idempotent, nextCursor, one, page, parse, rows, zAddress, zBytes32, zDecimal, zHex } from './util.ts';
import { hashIntent, MODE, type Hex32, type PaymentIntent } from '@chainpe-aevum/shared';

type Checks = Array<{ name: string; ok: boolean; detail: string }>;

/**
 * authorize for a vault intent: the session key's Spend signature (once), previewPay, then either `signed` (relayer queue) or
 * `awaiting_approval` (the owner co-signs OwnerApproval later through the same route). Signatures are checked here so a bad one is
 * refused at once; the vault re-checks both on chain.
 */
async function authorizeVault(
  ctx: Ctx,
  i: IntentRow,
  b: { sessionSignature?: string; ownerSignature?: string },
  userId: string,
) {
  const intent = intentFromJson(i.intent);
  const sessionKey = i.session_key as Address;
  const checks: Checks = [];
  if (!['created', 'signed', 'awaiting_approval'].includes(i.status)) return { status: i.status, checks };
  const left = intent.validBefore - nowS(ctx);
  checks.push({ name: 'expiry', ok: left >= MIN_SECONDS_LEFT, detail: `${left} s left (need ≥ ${MIN_SECONDS_LEFT})` });
  if (left < MIN_SECONDS_LEFT) {
    if (left <= 0n)
      await ctx.db.execute(sql`UPDATE payment_intents SET status = 'expired', updated_at = now() WHERE id = ${i.id}`);
    throw new ApiError(
      left <= 0n ? 'INTENT_EXPIRED' : 'INTENT_TOO_CLOSE_TO_EXPIRY',
      'the payment window is (nearly) over',
      {
        checks,
      },
    );
  }
  const sessionSig = (b.sessionSignature ?? i.session_signature) as Hex | null;
  if (!sessionSig)
    throw new ApiError('VALIDATION_ERROR', 'sessionSignature (the Spend signature) is required', { checks });
  const vault = { chainId: ctx.cfg.chainId, paymentPolicy: requirePolicy(ctx.cfg) };
  const deadline = BigInt(i.spend_deadline ?? '0');
  const m = { sessionKey, intentHash: i.intent_hash as Hex32, target: i.target as Address, deadline };
  const recovered = await recoverTypedDataAddress({ ...spendTypedData(vault, m), signature: sessionSig }).catch(
    () => '0x',
  );
  const spendOk = recovered.toLowerCase() === sessionKey.toLowerCase();
  checks.push({
    name: 'sessionSignature',
    ok: spendOk,
    detail: spendOk ? 'Spend signed by the session key' : 'not signed by the session key',
  });
  if (!spendOk) throw new ApiError('INVALID_SIGNATURE', 'the Spend signature is not from the session key', { checks });
  const svc = (
    await rows<{ active: boolean; price_atomic: string; pay_to: string }>(
      ctx,
      sql`SELECT active, price_atomic::text, pay_to FROM agent_services WHERE chain_id = ${ctx.cfg.chainId} AND service_id = ${intent.serviceId}`,
    )
  )[0];
  if (!svc?.active) throw new ApiError('SERVICE_INACTIVE', 'the service is paused', { checks });
  if (BigInt(svc.price_atomic) !== intent.amount)
    throw new ApiError('PRICE_MISMATCH', 'the service price changed since the quote', { checks });
  if (svc.pay_to.toLowerCase() !== intent.payTo.toLowerCase())
    throw new ApiError('PAYTO_MISMATCH', 'the service payTo changed since the quote', { checks });
  checks.push({ name: 'service', ok: true, detail: 'active; price and payTo match the indexed service' });
  const ev = await evaluatePolicy(ctx.client, ctx.cfg, intent, sessionKey);
  checks.push(...ev.checks.map(({ name, ok, detail }) => ({ name: `policy.${name}`, ok, detail })));
  if (!ev.ok)
    throw new ApiError('POLICY_REJECTED', ev.reasonText ?? 'blocked by PaymentPolicy', {
      reason: ev.reason,
      reasonText: ev.reasonText,
      tier: ev.tier,
      checks,
    });
  await ctx.db.execute(sql`
    UPDATE payment_intents SET session_signature = ${sessionSig}, updated_at = now() WHERE id = ${i.id}`);
  let ownerSig: string | null = null;
  if (ev.needsOwnerApproval) {
    if (b.ownerSignature) {
      const sess = await readSession(ctx.client, ctx.cfg, sessionKey);
      const owner = sess!.owner;
      // EOA or ERC-1271 owner (viem's verifyTypedData calls isValidSignature for contract accounts)
      const ok = await ctx.client
        .verifyTypedData({
          address: owner,
          ...ownerApprovalTypedData(vault, { ...m, owner }),
          signature: b.ownerSignature as Hex,
          blockTag: 'latest',
        } as unknown as Parameters<typeof ctx.client.verifyTypedData>[0])
        .catch(() => false);
      checks.push({
        name: 'ownerSignature',
        ok,
        detail: ok ? 'OwnerApproval signed by the owner' : 'not signed by the owner',
      });
      if (!ok)
        throw new ApiError('INVALID_SIGNATURE', 'the OwnerApproval signature is not from the session owner', {
          checks,
        });
      ownerSig = b.ownerSignature;
    } else {
      await ctx.db.execute(sql`
        UPDATE payment_intents SET status = 'awaiting_approval', updated_at = now() WHERE id = ${i.id} AND status IN ('created','signed')`);
      await ctx.db.execute(sql`
        UPDATE service_requests SET status = 'paying', updated_at = now() WHERE ${requestOf(ctx, i)} AND status = 'quoted'`);
      const typed = await vaultTyped(ctx, { ...i, status: 'awaiting_approval' });
      await publishApproval(ctx, {
        intentId: i.id,
        owner: typed.owner ?? null,
        sessionKey: cs(sessionKey)!,
        amountAtomic: intent.amount.toString(),
        payeeAgentId: intent.payeeAgentId.toString(),
        reasonText: ev.reasonText,
      });
      await ctx.db.execute(sql`
        INSERT INTO audit_log (actor, action, subject, details)
        VALUES (${`user:${userId}`}, 'approval_requested', ${`intent:${i.id}`},
          ${JSON.stringify({ amountAtomic: intent.amount.toString(), payeeAgentId: intent.payeeAgentId.toString() })}::jsonb)`);
      return {
        status: 'awaiting_approval',
        checks,
        reason: 'OwnerApprovalRequired',
        reasonText: ev.reasonText,
        tier: ev.tier,
        typedData: typed,
      };
    }
  } else if (b.ownerSignature) {
    checks.push({ name: 'ownerSignature', ok: true, detail: 'not needed for this payment (ignored)' });
  }
  await ctx.db.execute(sql`
    UPDATE payment_intents SET owner_signature = ${ownerSig}, status = 'signed', updated_at = now()
    WHERE id = ${i.id} AND status IN ('created','signed','awaiting_approval')`);
  await ctx.db.execute(sql`
    UPDATE service_requests SET status = 'paying', updated_at = now() WHERE ${requestOf(ctx, i)} AND status = 'quoted'`);
  if (ownerSig)
    await ctx.db.execute(sql`
      INSERT INTO audit_log (actor, action, subject, details)
      VALUES (${`user:${userId}`}, 'approval_signed', ${`intent:${i.id}`}, '{}'::jsonb)`);
  await ctx.db.execute(sql`SELECT pg_notify('relayer_intents', ${i.id})`);
  return {
    status: 'signed',
    checks,
    tier: ev.tier,
    ...(ev.reason ? { reason: ev.reason, reasonText: ev.reasonText } : {}),
  };
}

export const MIN_SECONDS_LEFT = 30n;
const TERMINAL = new Set(['failed', 'expired', 'cancelled']);

/** The service_requests row an intent belongs to: requestId + the intent's payer and payerAgentId (request key). */
const requestOf = (ctx: Ctx, i: Pick<IntentRow, 'request_id' | 'intent'>) =>
  sql`chain_id = ${ctx.cfg.chainId} AND request_id = ${i.request_id} AND payer = ${String(i.intent.payer).toLowerCase()}
    AND payer_agent_id = ${String(i.intent.payerAgentId)}::numeric`;

interface IntentRow {
  id: string;
  intent_hash: string;
  request_id: string;
  target: string;
  via_policy: boolean;
  intent: Record<string, unknown>;
  status: string;
  token_signature: string | null;
  session_key: string | null;
  session_signature: string | null;
  owner_signature: string | null;
  spend_deadline: string | null;
  last_error_code: string | null;
  last_error: string | null;
  tx_hash: string | null;
  submit_attempts: number;
  valid_before: string;
  created_by: string | null;
}

const INTENT_COLS =
  sql.raw(`id, intent_hash, request_id, target, via_policy, intent, status, token_signature, session_key,
  session_signature, owner_signature, spend_deadline::text, last_error_code, last_error, tx_hash, submit_attempts, valid_before, created_by`);

async function getIntent(ctx: Ctx, id: string): Promise<IntentRow> {
  if (!/^[0-9a-f-]{36}$/.test(id)) throw new ApiError('VALIDATION_ERROR', 'intentId must be a uuid');
  return one<IntentRow>(
    ctx,
    sql`SELECT ${INTENT_COLS} FROM payment_intents WHERE chain_id = ${ctx.cfg.chainId} AND id = ${id}`,
    `intent ${id} not found`,
  );
}

function intentJson(ctx: Ctx, i: IntentRow) {
  return {
    intentId: i.id,
    paymentId: i.intent_hash,
    requestId: i.request_id,
    target: cs(i.target),
    viaPolicy: i.via_policy,
    sessionKey: cs(i.session_key),
    spendDeadline: i.spend_deadline,
    status: i.status,
    intent: i.intent,
    txHash: i.tx_hash,
    explorerUrl: i.tx_hash ? explorerLink(ctx.cfg, 'tx', i.tx_hash) || null : null,
    submitAttempts: i.submit_attempts,
    lastErrorCode: i.last_error_code,
    lastError: i.last_error,
    validBefore: new Date(i.valid_before).toISOString(),
  };
}

function typedFor(ctx: Ctx, i: IntentRow) {
  return typedDataJson(receiveAuthorizationFromConfig(ctx.cfg, intentFromJson(i.intent), i.target as Address));
}

/** Typed data for a vault intent: the Spend (session key) and, once the owner is known, the OwnerApproval. */
async function vaultTyped(ctx: Ctx, i: IntentRow) {
  const m = {
    sessionKey: i.session_key as Address,
    intentHash: i.intent_hash as Hex32,
    target: i.target as Address,
    deadline: BigInt(i.spend_deadline ?? '0'),
  };
  const sess = await readSession(ctx.client, ctx.cfg, m.sessionKey);
  return {
    spend: spendTypedJson(ctx.cfg, m),
    ...(sess
      ? { owner: cs(sess.owner), ownerApproval: ownerApprovalTypedJson(ctx.cfg, { ...m, owner: sess.owner }) }
      : {}),
  };
}

const nowS = (ctx: Ctx) => BigInt(Math.floor(ctx.now().getTime() / 1000));

export function paymentRoutes(ctx: Ctx): Router {
  const r = Router();

  r.post(
    '/payments/intents',
    requireAuth,
    requireScope('intents:write'),
    idempotent(ctx),
    h(async (req, res) => {
      const b = parse(
        z.strictObject({ requestId: zBytes32, viaPolicy: z.boolean().default(false), sessionKey: zAddress.optional() }),
        req.body,
      );
      if (b.viaPolicy) requirePolicy(ctx.cfg);
      if (b.viaPolicy && !b.sessionKey)
        throw new ApiError('VALIDATION_ERROR', 'viaPolicy needs the sessionKey that signs');
      if (!b.viaPolicy && b.sessionKey)
        throw new ApiError('VALIDATION_ERROR', 'sessionKey is only for viaPolicy intents');
      const live = (
        await rows<IntentRow>(
          ctx,
          sql`SELECT ${INTENT_COLS} FROM payment_intents
              WHERE chain_id = ${ctx.cfg.chainId} AND request_id = ${b.requestId.toLowerCase()} AND status NOT IN ('failed','expired','cancelled')`,
        )
      )[0];
      if (live)
        return res.json({
          ...intentJson(ctx, live),
          typedData: live.via_policy ? await vaultTyped(ctx, live) : { tokenAuthorization: typedFor(ctx, live) },
        });
      // re-quote an expired/failed intent for an existing request (same requestId, new salt and window)
      const q = await one<{
        service_id: string;
        provider_agent_id: string;
        payer_agent_id: string;
        payer: string;
        mode: string;
        amount_atomic: string;
        payment_id: string | null;
        pay_to: string;
      }>(
        ctx,
        // only the row this API quoted (another payer may have used the same requestId on chain)
        sql`SELECT r.service_id, r.provider_agent_id::text, r.payer_agent_id::text, r.payer, r.mode, r.amount_atomic::text, r.payment_id, s.pay_to
            FROM service_requests r JOIN agent_services s ON s.chain_id = r.chain_id AND s.service_id = r.service_id
            WHERE r.chain_id = ${ctx.cfg.chainId} AND r.request_id = ${b.requestId.toLowerCase()}
              AND EXISTS (SELECT 1 FROM payment_intents i WHERE i.chain_id = r.chain_id AND i.request_id = r.request_id
                AND lower(i.intent->>'payer') = lower(r.payer::text) AND (i.intent->>'payerAgentId')::numeric = r.payer_agent_id)`,
        'request not found: create it with POST /services/{serviceId}/requests',
      );
      if (q.payment_id) throw new ApiError('REQUEST_ALREADY_PAID', 'this request is already paid');
      if (b.viaPolicy !== isVault(ctx.cfg, q.payer))
        throw new ApiError(
          'VALIDATION_ERROR',
          b.viaPolicy
            ? 'this request was quoted for an EOA payer; request it again with payer = the PaymentPolicy vault'
            : 'this request is paid by the PaymentPolicy vault: pass viaPolicy and sessionKey',
        );
      const mode = q.mode === 'direct' ? 'direct' : 'escrow';
      const target = mode === 'direct' ? ctx.cfg.contracts.chainPePayment! : ctx.cfg.contracts.agentPaymentEscrow!;
      const t = nowS(ctx);
      const intent: PaymentIntent = {
        requestId: b.requestId.toLowerCase() as Hex32,
        payerAgentId: BigInt(q.payer_agent_id),
        payeeAgentId: BigInt(q.provider_agent_id),
        serviceId: q.service_id as Hex32,
        payer: q.payer as Address,
        payTo: q.pay_to as Address,
        amount: BigInt(q.amount_atomic),
        mode: mode === 'direct' ? MODE.DIRECT : MODE.ESCROW,
        validAfter: t - VALID_AFTER_SKEW_S,
        validBefore: t + DEFAULT_LIFETIME_S,
        salt: randomBytes32(),
      };
      const pid = hashIntent(intent, { chainId: ctx.cfg.chainId, verifyingContract: target });
      await ctx.db.execute(sql`
        INSERT INTO payment_intents (chain_id, intent_hash, request_id, target, via_policy, session_key, spend_deadline, intent,
          amount_atomic, status, valid_before, created_by)
        VALUES (${ctx.cfg.chainId}, ${pid}, ${intent.requestId}, ${target.toLowerCase()}, ${b.viaPolicy},
          ${b.sessionKey ? b.sessionKey.toLowerCase() : null}, ${b.viaPolicy ? intent.validBefore.toString() : null}::numeric,
          ${JSON.stringify(intentToJson(intent))}::jsonb, ${q.amount_atomic}::numeric, 'created',
          ${new Date(parseInt(intent.validBefore.toString(), 10) * 1000).toISOString()}, ${principal(res)!.userId})`);
      const row = await one<IntentRow>(
        ctx,
        sql`SELECT ${INTENT_COLS} FROM payment_intents WHERE intent_hash = ${pid}`,
        'intent',
      );
      return res.status(201).json({
        ...intentJson(ctx, row),
        typedData: row.via_policy ? await vaultTyped(ctx, row) : { tokenAuthorization: typedFor(ctx, row) },
      });
    }),
  );

  r.post(
    '/payments/intents/:intentId/authorize',
    requireAuth,
    requireScope('intents:write'),
    h(async (req, res) => {
      const b = parse(
        z.strictObject({
          tokenSignature: zHex.optional(),
          sessionSignature: zHex.optional(),
          ownerSignature: zHex.optional(),
        }),
        req.body,
      );
      const i = await getIntent(ctx, String(req.params.intentId));
      if (TERMINAL.has(i.status)) throw new ApiError('INTENT_EXPIRED', `intent is ${i.status}`);
      if (i.via_policy) return res.json(await authorizeVault(ctx, i, b, principal(res)!.userId));
      if (b.sessionSignature || b.ownerSignature)
        throw new ApiError('VALIDATION_ERROR', 'session/owner signatures are only for PaymentPolicy (vault) intents');
      if (i.status !== 'created' && i.status !== 'signed') return res.json({ status: i.status, checks: [] });
      if (!b.tokenSignature) throw new ApiError('VALIDATION_ERROR', 'tokenSignature is required for EIP-3009 intents');
      const intent = intentFromJson(i.intent);
      const checks: Array<{ name: string; ok: boolean; detail: string }> = [];
      const left = intent.validBefore - nowS(ctx);
      checks.push({
        name: 'expiry',
        ok: left >= MIN_SECONDS_LEFT,
        detail: `${left} s left (need ≥ ${MIN_SECONDS_LEFT})`,
      });
      if (left < MIN_SECONDS_LEFT) {
        if (left <= 0n)
          await ctx.db.execute(
            sql`UPDATE payment_intents SET status = 'expired', updated_at = now() WHERE id = ${i.id}`,
          );
        throw new ApiError(
          left <= 0n ? 'INTENT_EXPIRED' : 'INTENT_TOO_CLOSE_TO_EXPIRY',
          'the authorization window is (nearly) over; request a new quote',
          { checks },
        );
      }
      const typed = receiveAuthorizationFromConfig(ctx.cfg, intent, i.target as Address);
      let signer: string;
      try {
        signer = await recoverTypedDataAddress({ ...typed, signature: b.tokenSignature as Hex });
      } catch {
        signer = '0x';
      }
      const sigOk = signer.toLowerCase() === intent.payer.toLowerCase();
      checks.push({ name: 'signature', ok: sigOk, detail: sigOk ? 'signed by the payer' : 'not signed by the payer' });
      if (!sigOk)
        throw new ApiError('INVALID_SIGNATURE', 'the token authorization is not signed by the payer', { checks });
      const bal = (await ctx.client.readContract({
        address: paymentToken(ctx.cfg).address,
        abi: fiatTokenAbi,
        functionName: 'balanceOf',
        args: [intent.payer],
      })) as bigint;
      const balOk = bal >= intent.amount;
      checks.push({
        name: 'balance',
        ok: balOk,
        detail: `payer has ${fromAtomic(bal)} tUSD8, needs ${fromAtomic(intent.amount)}`,
      });
      if (!balOk) throw new ApiError('INSUFFICIENT_BALANCE', 'the payer does not hold enough tUSD8', { checks });
      const svc = (
        await rows<{ active: boolean; price_atomic: string; pay_to: string }>(
          ctx,
          sql`SELECT active, price_atomic::text, pay_to FROM agent_services WHERE chain_id = ${ctx.cfg.chainId} AND service_id = ${intent.serviceId}`,
        )
      )[0];
      if (!svc?.active) throw new ApiError('SERVICE_INACTIVE', 'the service is paused', { checks });
      if (BigInt(svc.price_atomic) !== intent.amount)
        throw new ApiError('PRICE_MISMATCH', 'the service price changed since the quote', { checks });
      if (svc.pay_to.toLowerCase() !== intent.payTo.toLowerCase())
        throw new ApiError('PAYTO_MISMATCH', 'the service payTo changed since the quote', { checks });
      checks.push({ name: 'service', ok: true, detail: 'active; price and payTo match the indexed service' });
      await ctx.db.execute(sql`
        UPDATE payment_intents SET token_signature = ${b.tokenSignature}, status = 'signed', updated_at = now()
        WHERE id = ${i.id} AND status IN ('created','signed')`);
      await ctx.db.execute(
        sql`UPDATE service_requests SET status = 'paying', updated_at = now() WHERE ${requestOf(ctx, i)} AND status = 'quoted'`,
      );
      await ctx.db.execute(sql`SELECT pg_notify('relayer_intents', ${i.id})`);
      return res.json({ status: 'signed', checks });
    }),
  );

  r.post(
    '/payments/intents/:intentId/submit',
    requireAuth,
    requireScope('intents:write'),
    h(async (req, res) => {
      const i = await getIntent(ctx, String(req.params.intentId));
      if (i.status === 'created')
        throw new ApiError('VALIDATION_ERROR', 'authorize the intent first (POST …/authorize)');
      if (i.status === 'awaiting_approval')
        throw new ApiError('POLICY_REJECTED', 'the owner has not approved this payment yet', {
          reason: 'OwnerApprovalRequired',
        });
      if (TERMINAL.has(i.status)) {
        throw new ApiError(i.status === 'expired' ? 'INTENT_EXPIRED' : 'VALIDATION_ERROR', `intent is ${i.status}`, {
          lastErrorCode: i.last_error_code,
        });
      }
      const rel = (
        await rows<{ paused: boolean; pause_reason: string | null; fresh: boolean }>(
          ctx,
          sql`SELECT paused, pause_reason, heartbeat_at > now() - interval '2 minutes' AS fresh FROM relayer_state
              WHERE chain_id = ${ctx.cfg.chainId} ORDER BY heartbeat_at DESC LIMIT 1`,
        )
      )[0];
      if (!rel || !rel.fresh)
        throw new ApiError(
          'RELAYER_UNAVAILABLE',
          'the relayer is not running; self-submit with the SDK (submit: "self")',
        );
      if (rel.paused)
        throw new ApiError('RELAYER_OUT_OF_GAS', rel.pause_reason ?? 'the relayer is paused (out of gas)');
      await ctx.db.execute(sql`SELECT pg_notify('relayer_intents', ${i.id})`);
      res.status(202).json({ status: i.status === 'signed' ? 'submitted' : i.status, txHash: i.tx_hash });
    }),
  );

  r.get(
    '/payments/intents/:intentId',
    requireAuth,
    h(async (req, res) => {
      const i = await getIntent(ctx, String(req.params.intentId));
      res.json({ ...intentJson(ctx, i), ...(i.via_policy ? { typedData: await vaultTyped(ctx, i) } : {}) });
    }),
  );

  r.delete(
    '/payments/intents/:intentId',
    requireAuth,
    requireScope('intents:write'),
    h(async (req, res) => {
      const i = await getIntent(ctx, String(req.params.intentId));
      if (!['created', 'awaiting_approval', 'signed'].includes(i.status)) {
        throw new ApiError('VALIDATION_ERROR', `intent is ${i.status}; only unsubmitted intents can be cancelled`);
      }
      // the relayer may have sent it since the read above: never call a payment that is on its way cancelled
      const done = await ctx.db.execute(sql`UPDATE payment_intents SET status = 'cancelled', updated_at = now()
            WHERE id = ${i.id} AND status IN ('created','awaiting_approval','signed') RETURNING id`);
      if (!done.rows.length)
        throw new ApiError(
          'VALIDATION_ERROR',
          'the intent was just submitted; only unsubmitted intents can be cancelled',
        );
      const intent = intentFromJson(i.intent);
      const t = paymentToken(ctx.cfg);
      // EIP-3009 cancelAuthorization(authorizer, nonce, v, r, s): the payer signs this and sends it (or keeps the signature unused)
      res.json({
        status: 'cancelled',
        cancelAuthorization: i.token_signature
          ? {
              token: cs(t.address),
              typedData: {
                domain: {
                  name: t.eip712.name,
                  version: t.eip712.version,
                  chainId: ctx.cfg.chainId,
                  verifyingContract: cs(t.address),
                },
                primaryType: 'CancelAuthorization',
                types: {
                  CancelAuthorization: [
                    { name: 'authorizer', type: 'address' },
                    { name: 'nonce', type: 'bytes32' },
                  ],
                },
                message: { authorizer: cs(intent.payer), nonce: i.intent_hash },
              },
            }
          : null,
      });
    }),
  );

  const PAYMENT_SELECT = sql`
    SELECT p.payment_id, p.request_id, p.service_id, p.mode, p.payer, p.payer_agent_id::text, p.payee_agent_id::text, p.pay_to, p.token,
      p.amount_atomic::text, p.refunded_atomic::text, p.escrow_status, p.receipt_status, p.verification, p.tx_hash, p.block_number,
      p.block_time, p.finality, p.relayer, rc.confirmations, rc.explorer_url, rc.gas_used::text
    FROM payments p LEFT JOIN payment_receipts rc ON rc.chain_id = p.chain_id AND rc.payment_id = p.payment_id`;

  const paymentJson = (p: Record<string, unknown>) => ({
    paymentId: p.payment_id,
    requestId: p.request_id,
    serviceId: p.service_id,
    mode: p.mode,
    payer: cs(p.payer as string),
    payerAgentId: p.payer_agent_id,
    payeeAgentId: p.payee_agent_id,
    payTo: cs(p.pay_to as string),
    amountAtomic: p.amount_atomic,
    refundedAtomic: p.refunded_atomic,
    display: `${fromAtomic(BigInt(p.amount_atomic as string))} tUSD8`,
    token: cs(p.token as string),
    escrowStatus: p.escrow_status,
    receiptStatus: p.receipt_status,
    txHash: p.tx_hash,
    blockNumber: p.block_number === null ? null : parseInt(String(p.block_number), 10),
    blockTime: p.block_time ? new Date(p.block_time as string).toISOString() : null,
    finality: p.finality,
    confirmations: p.confirmations,
    explorerUrl: p.explorer_url,
    relayer: cs(p.relayer as string | null),
    verification: p.verification,
  });

  r.get(
    '/payments/:paymentId',
    h(async (req, res) => {
      const id = parse(zBytes32, String(req.params.paymentId)).toLowerCase();
      res.json(
        paymentJson(
          await one(
            ctx,
            sql`${PAYMENT_SELECT} WHERE p.chain_id = ${ctx.cfg.chainId} AND p.payment_id = ${id}`,
            `payment ${id} not found`,
          ),
        ),
      );
    }),
  );

  r.get(
    '/payments/:paymentId/verify',
    h(async (req, res) => {
      const id = parse(zBytes32, String(req.params.paymentId)).toLowerCase();
      const p = await one<Record<string, string>>(
        ctx,
        sql`${PAYMENT_SELECT} WHERE p.chain_id = ${ctx.cfg.chainId} AND p.payment_id = ${id}`,
        `payment ${id} not found`,
      );
      const dbFacts: PaymentFacts = {
        requestId: p.request_id!,
        serviceId: p.service_id!,
        payer: p.payer!,
        payTo: p.pay_to!,
        amount: p.amount_atomic!,
        payerAgentId: p.payer_agent_id!,
        payeeAgentId: p.payee_agent_id!,
        status: (p.mode === 'direct' ? p.receipt_status : p.escrow_status)!,
        refunded: p.refunded_atomic!,
      };
      const chain = await readChainPayment(ctx.client, ctx.cfg, p.mode as 'direct' | 'escrow', id as `0x${string}`);
      const result = compare(dbFacts, chain);
      await ctx.db.execute(sql`
        UPDATE payments SET verification = ${result.match ? 'verified' : 'mismatch'} WHERE chain_id = ${ctx.cfg.chainId} AND payment_id = ${id}`);
      res.json({ paymentId: id, ...result, finality: p.finality, confirmations: p.confirmations });
    }),
  );

  r.get(
    '/payments',
    h(async (req, res) => {
      const q = parse(
        z.object({
          agentId: zDecimal.optional(),
          role: z.enum(['payer', 'payee']).optional(),
          status: z.string().max(32).optional(),
          from: z.string().datetime().optional(),
          to: z.string().datetime().optional(),
          limit: z.string().optional(),
          cursor: z.string().optional(),
        }),
        req.query,
      );
      const { limit, offset } = page(q);
      const where = [sql`p.chain_id = ${ctx.cfg.chainId}`, sql`NOT p.removed`];
      if (q.agentId) {
        where.push(
          q.role === 'payer'
            ? sql`p.payer_agent_id = ${q.agentId}`
            : q.role === 'payee'
              ? sql`p.payee_agent_id = ${q.agentId}`
              : sql`(p.payer_agent_id = ${q.agentId} OR p.payee_agent_id = ${q.agentId})`,
        );
      }
      if (q.status) where.push(sql`(p.escrow_status::text = ${q.status} OR p.receipt_status::text = ${q.status})`);
      if (q.from) where.push(sql`p.block_time >= ${q.from}`);
      if (q.to) where.push(sql`p.block_time < ${q.to}`);
      const list = await rows<Record<string, unknown>>(
        ctx,
        sql`${PAYMENT_SELECT} WHERE ${sql.join(where, sql` AND `)} ORDER BY p.block_number DESC, p.log_index DESC LIMIT ${limit} OFFSET ${offset}`,
      );
      res.json({ data: list.map(paymentJson), nextCursor: nextCursor(offset, limit, list.length) });
    }),
  );
  return r;
}
