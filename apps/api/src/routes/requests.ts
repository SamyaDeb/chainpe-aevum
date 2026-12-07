/**
 * Requests: status, confirm, dispute; and the feedback "prepare" call.
 * EOA payers get unsigned transactions ({ to, data }) to send themselves. Vault payments (PaymentPolicy): the first
 * call returns the ConsumerAction typed data for the session key that paid; the same call with `sessionSignature` + `deadline` queues
 * the action (consumer_actions) and the relayer submits PaymentPolicy.confirmEscrow / confirmDirect / disputeEscrow (gasless).
 * Feedback on a vault payment is sent by that session key itself.
 */
import { sql } from 'drizzle-orm';
import { Router } from 'express';
import { encodeFunctionData, recoverTypedDataAddress, type Hex } from 'viem';
import { z } from 'zod';
import {
  CONFIRM_ESCROW_DATA_HASH,
  ConsumerActionKind,
  DirectOutcome,
  confirmDirectDataHash,
  consumerActionTypedData,
  disputeDataHash,
  agentPaymentEscrowAbi,
  chainPePaymentAbi,
  reputationRegistryAbi,
  requireContract,
  validateDocument,
} from '@chainpe-aevum/shared';
import { principal, requireAuth } from '../auth/index.ts';
import { h, type Ctx } from '../app.ts';
import { consumerActionTypedJson, readSpend, requirePolicy } from '../domain/vault.ts';
import { ApiError } from '../errors.ts';
import { storeDocument } from './evidence.ts';
import { cs, one, parse, rows, zAddress, zBytes32, zDecimal, zHex } from './util.ts';

/** Default lifetime of a ConsumerAction signature handed out by the API. */
export const ACTION_LIFETIME_S = 600n;

interface RequestRow {
  request_id: string;
  payment_id: string | null;
  service_id: string;
  provider_agent_id: string;
  consumer_agent_id: string | null;
  payer: string | null;
  payer_agent_id: string;
  mode: 'direct' | 'escrow' | null;
  status: string;
  amount_atomic: string | null;
  input_hash: string | null;
  evidence_hash: string | null;
  evidence_uri: string | null;
  validation_request_hash: string | null;
  completion_deadline: string | null;
  review_deadline: string | null;
  dispute_deadline: string | null;
  outcome: string | null;
  payer_share_bps: number | null;
  feedback_eligible: boolean;
  evidence_level: number | null;
  terminal_at: string | null;
  via_policy: boolean | null;
  session_key: string | null;
  category_slug: string | null;
  endpoint: string | null;
}

/** Optional request-key filter: a requestId is unique per (payer, payerAgentId), not on its own. */
export interface RequestKeyFilter {
  payer?: string;
  payerAgentId?: string;
}

const zKeyFilter = { payer: zAddress.optional(), payerAgentId: zDecimal.optional() };

/** `?payer=&payerAgentId=` of a request route. */
export const keyFilter = (query: unknown): RequestKeyFilter => parse(z.object(zKeyFilter), query ?? {});

/**
 * The request named by `requestId` (+ the optional payer / payerAgentId filter). Several payers can use one requestId on chain
 * without a filter the row this API quoted wins (it is bound to its payer by the requestId derivation), a single row is
 * returned as is, and anything else is REQUEST_AMBIGUOUS (409) listing the candidates.
 */
export async function getRequest(ctx: Ctx, requestId: string, key: RequestKeyFilter = {}): Promise<RequestRow> {
  if (!/^0x[0-9a-fA-F]{64}$/.test(requestId)) throw new ApiError('VALIDATION_ERROR', 'requestId must be 0x + 64 hex');
  const list = await rows<RequestRow & { quoted: boolean }>(
    ctx,
    sql`SELECT r.request_id, r.payment_id, r.service_id, r.provider_agent_id::text, r.consumer_agent_id::text, r.payer, r.mode, r.status,
          r.amount_atomic::text, r.input_hash, r.evidence_hash, r.evidence_uri, r.validation_request_hash, r.completion_deadline,
          r.review_deadline, r.dispute_deadline, r.outcome, r.payer_share_bps, r.feedback_eligible, r.evidence_level, r.terminal_at,
          (SELECT bool_or(via_policy) FROM payment_intents i WHERE i.chain_id = r.chain_id AND i.request_id = r.request_id
              AND lower(i.intent->>'payer') = lower(r.payer::text) AND (i.intent->>'payerAgentId')::numeric = r.payer_agent_id)
            OR EXISTS (SELECT 1 FROM payments p WHERE p.chain_id = r.chain_id AND p.payment_id = r.payment_id AND p.session_key IS NOT NULL)
            AS via_policy,
          (SELECT p.session_key FROM payments p WHERE p.chain_id = r.chain_id AND p.payment_id = r.payment_id) AS session_key,
          s.category_slug, s.endpoint, r.payer_agent_id::text,
          EXISTS (SELECT 1 FROM payment_intents i WHERE i.chain_id = r.chain_id AND i.request_id = r.request_id
            AND lower(i.intent->>'payer') = lower(r.payer::text) AND (i.intent->>'payerAgentId')::numeric = r.payer_agent_id) AS quoted
        FROM service_requests r LEFT JOIN agent_services s ON s.chain_id = r.chain_id AND s.service_id = r.service_id
        WHERE r.chain_id = ${ctx.cfg.chainId} AND r.request_id = ${requestId.toLowerCase()}
          ${key.payer ? sql`AND r.payer = ${key.payer.toLowerCase()}` : sql``}
          ${key.payerAgentId !== undefined ? sql`AND r.payer_agent_id = ${key.payerAgentId}::numeric` : sql``}
        ORDER BY r.created_at, r.payer, r.payer_agent_id`,
  );
  if (list.length === 0) throw new ApiError('NOT_FOUND', `request ${requestId} not found`);
  if (list.length === 1) return list[0]!;
  const quoted = list.filter((r) => r.quoted);
  if (quoted.length === 1) return quoted[0]!;
  throw new ApiError('REQUEST_AMBIGUOUS', 'several payers used this requestId; pass payer and payerAgentId', {
    candidates: list.map((r) => ({ payer: cs(r.payer), payerAgentId: r.payer_agent_id, paymentId: r.payment_id })),
  });
}

const iso = (v: string | null) => (v ? new Date(v).toISOString() : null);

export function requestJson(r: RequestRow) {
  return {
    requestId: r.request_id,
    paymentId: r.payment_id,
    serviceId: r.service_id,
    providerAgentId: r.provider_agent_id,
    consumerAgentId: r.consumer_agent_id,
    payer: cs(r.payer),
    payerAgentId: r.payer_agent_id,
    mode: r.mode,
    status: r.status,
    amountAtomic: r.amount_atomic,
    inputHash: r.input_hash,
    evidence: r.evidence_hash ? { hash: r.evidence_hash, uri: r.evidence_uri, level: r.evidence_level } : null,
    validationRequestHash: r.validation_request_hash,
    deadlines: {
      completion: iso(r.completion_deadline),
      review: iso(r.review_deadline),
      dispute: iso(r.dispute_deadline),
    },
    outcome: r.outcome,
    payerShareBps: r.payer_share_bps,
    feedbackEligible: r.feedback_eligible,
    terminalAt: iso(r.terminal_at),
    viaPolicy: !!r.via_policy,
    sessionKey: cs(r.session_key),
  };
}

type ActionKind = 'confirmEscrow' | 'disputeEscrow' | 'confirmDirect';
const ACTION_VALUE = {
  confirmEscrow: ConsumerActionKind.CONFIRM_ESCROW,
  disputeEscrow: ConsumerActionKind.DISPUTE_ESCROW,
  confirmDirect: ConsumerActionKind.CONFIRM_DIRECT,
} as const;

const actionJson = (a: Record<string, unknown>) => ({
  actionId: a.id,
  action: a.kind,
  paymentId: a.payment_id,
  requestId: a.request_id,
  sessionKey: cs(a.session_key as string),
  status: a.status,
  txHash: a.tx_hash,
  lastErrorCode: a.last_error_code,
  createdAt: new Date(a.created_at as string).toISOString(),
});

/**
 * A vault consumer action (B.6). Without a signature: the typed data to sign. With `sessionSignature` + `deadline`: the signature is
 * checked against the session key that paid (PaymentPolicy.spends) and the action is queued for the relayer (idempotent per payment +
 * kind while not failed).
 */
async function vaultAction(
  ctx: Ctx,
  q: RequestRow,
  kind: ActionKind,
  dataHash: Hex,
  data: Record<string, unknown>,
  b: { sessionSignature?: string; deadline?: string },
  userId: string,
) {
  requirePolicy(ctx.cfg);
  const paymentId = q.payment_id as Hex;
  const spend = await readSpend(ctx.client, ctx.cfg, paymentId);
  if (!spend) throw new ApiError('POLICY_REJECTED', 'the vault did not make this payment', { reason: 'UnknownSpend' });
  const sessionKey = spend.sessionKey;
  const action = ACTION_VALUE[kind];
  const vault = { chainId: ctx.cfg.chainId, paymentPolicy: ctx.cfg.contracts.paymentPolicy! };
  if (!b.sessionSignature) {
    const deadline = BigInt(
      b.deadline ?? (BigInt(Math.floor(ctx.now().getTime() / 1000)) + ACTION_LIFETIME_S).toString(),
    );
    return {
      status: 200,
      body: {
        kind: 'consumerAction',
        action: kind,
        sessionKey: cs(sessionKey),
        paymentId,
        deadline: deadline.toString(),
        data,
        typedData: consumerActionTypedJson(ctx.cfg, { sessionKey, paymentId, action, dataHash, deadline }),
      },
    };
  }
  if (!b.deadline)
    throw new ApiError('VALIDATION_ERROR', 'deadline (the one you signed) is required with sessionSignature');
  const deadline = BigInt(b.deadline);
  const typed = consumerActionTypedData(vault, { sessionKey, paymentId, action, dataHash, deadline });
  const signer = await recoverTypedDataAddress({ ...typed, signature: b.sessionSignature as Hex }).catch(() => '0x');
  if (signer.toLowerCase() !== sessionKey.toLowerCase())
    throw new ApiError('INVALID_SIGNATURE', 'the ConsumerAction is not signed by the session key that paid', {
      reason: 'BadSessionSignature',
    });
  const existing = await rows<Record<string, unknown>>(
    ctx,
    sql`SELECT * FROM consumer_actions WHERE chain_id = ${ctx.cfg.chainId} AND payment_id = ${paymentId} AND kind = ${kind}
          AND status <> 'failed'`,
  );
  if (existing[0]) return { status: 202, body: { kind: 'relayed', ...actionJson(existing[0]) } };
  const [row] = await rows<Record<string, unknown>>(
    ctx,
    sql`INSERT INTO consumer_actions (chain_id, payment_id, request_id, kind, session_key, deadline, data, signature, created_by)
        VALUES (${ctx.cfg.chainId}, ${paymentId}, ${q.request_id}, ${kind}, ${sessionKey.toLowerCase()}, ${deadline.toString()}::numeric,
          ${JSON.stringify(data)}::jsonb, ${b.sessionSignature}, ${userId})
        ON CONFLICT DO NOTHING RETURNING *`,
  );
  const a =
    row ??
    (
      await rows<Record<string, unknown>>(
        ctx,
        sql`SELECT * FROM consumer_actions WHERE chain_id = ${ctx.cfg.chainId} AND payment_id = ${paymentId} AND kind = ${kind}
              AND status <> 'failed'`,
      )
    )[0]!;
  await ctx.db.execute(sql`SELECT pg_notify('relayer_intents', ${String(a.id)})`);
  return { status: 202, body: { kind: 'relayed', ...actionJson(a) } };
}

const zActionSig = { sessionSignature: zHex.optional(), deadline: zDecimal.optional() };

export function requestRoutes(ctx: Ctx): Router {
  const r = Router();
  r.get(
    '/requests/:requestId',
    h(async (req, res) =>
      res.json(requestJson(await getRequest(ctx, String(req.params.requestId), keyFilter(req.query)))),
    ),
  );

  r.post(
    '/requests/:requestId/confirm',
    requireAuth,
    h(async (req, res) => {
      const b = parse(
        z.strictObject({ ...zActionSig, outcome: z.enum(['satisfied', 'unsatisfied']).optional() }),
        req.body ?? {},
      );
      const q = await getRequest(ctx, String(req.params.requestId), keyFilter(req.query));
      if (!q.payment_id) throw new ApiError('NOT_FOUND', 'the request is not paid');
      if (q.via_policy) {
        if (q.mode === 'escrow' && q.status !== 'submitted')
          throw new ApiError('VALIDATION_ERROR', `escrow is ${q.status}; confirm needs status submitted`);
        const outcome = b.outcome ?? 'satisfied';
        const r2 =
          q.mode === 'escrow'
            ? await vaultAction(ctx, q, 'confirmEscrow', CONFIRM_ESCROW_DATA_HASH, {}, b, principal(res)!.userId)
            : await vaultAction(
                ctx,
                q,
                'confirmDirect',
                confirmDirectDataHash(outcome === 'satisfied' ? DirectOutcome.SATISFIED : DirectOutcome.UNSATISFIED),
                { outcome },
                b,
                principal(res)!.userId,
              );
        return res.status(r2.status).json(r2.body);
      }
      if (b.sessionSignature) throw new ApiError('VALIDATION_ERROR', 'sessionSignature is only for vault payments');
      if (q.mode === 'escrow') {
        if (q.status !== 'submitted')
          throw new ApiError('VALIDATION_ERROR', `escrow is ${q.status}; confirm needs status submitted`);
        return res.json({
          kind: 'tx',
          from: cs(q.payer),
          tx: {
            to: requireContract(ctx.cfg, 'agentPaymentEscrow'),
            data: encodeFunctionData({
              abi: agentPaymentEscrowAbi,
              functionName: 'confirmCompletion',
              args: [q.payment_id as `0x${string}`],
            }),
          },
        });
      }
      return res.json({
        kind: 'tx',
        from: cs(q.payer),
        tx: {
          to: requireContract(ctx.cfg, 'chainPePayment'),
          data: encodeFunctionData({
            abi: chainPePaymentAbi,
            functionName: 'confirmService',
            args: [q.payment_id as `0x${string}`, b.outcome === 'unsatisfied' ? 2 : 1],
          }),
        },
      });
    }),
  );

  r.post(
    '/requests/:requestId/dispute',
    requireAuth,
    h(async (req, res) => {
      const b = parse(
        z.strictObject({
          reasonCode: z.enum(['NOT_DELIVERED', 'WRONG_OUTPUT', 'HASH_MISMATCH', 'LOW_QUALITY', 'OTHER']),
          reasonText: z.string().min(1).max(2000),
          evidenceHash: zBytes32.optional(),
          ...zActionSig,
        }),
        req.body,
      );
      const q = await getRequest(ctx, String(req.params.requestId), keyFilter(req.query));
      if (q.mode !== 'escrow' || !q.payment_id)
        throw new ApiError('VALIDATION_ERROR', 'only funded escrow requests can be disputed');
      if (q.status !== 'submitted')
        throw new ApiError('VALIDATION_ERROR', `escrow is ${q.status}; dispute needs status submitted`);
      const reason = {
        schema: 'chainpe.dispute.v1',
        requestId: q.request_id,
        paymentId: q.payment_id,
        reasonCode: b.reasonCode,
        reasonText: b.reasonText,
        ...(b.evidenceHash ? { evidenceHash: b.evidenceHash } : {}),
        openedBy: principal(res)!.address,
      };
      const s = await storeDocument(ctx, reason, principal(res)!.userId);
      if (q.via_policy) {
        // the reason file is content-addressed: the second call (with the signature) stores the same file and gets the same hash
        const r2 = await vaultAction(
          ctx,
          q,
          'disputeEscrow',
          disputeDataHash(s.hash as Hex, s.uri),
          { reasonHash: s.hash, reasonUri: s.uri },
          b,
          principal(res)!.userId,
        );
        return res.status(r2.status).json({ reasonUri: s.uri, reasonHash: s.hash, ...r2.body });
      }
      if (b.sessionSignature) throw new ApiError('VALIDATION_ERROR', 'sessionSignature is only for vault payments');
      return res.json({
        reasonUri: s.uri,
        reasonHash: s.hash,
        kind: 'tx',
        from: cs(q.payer),
        tx: {
          to: requireContract(ctx.cfg, 'agentPaymentEscrow'),
          data: encodeFunctionData({
            abi: agentPaymentEscrowAbi,
            functionName: 'dispute',
            args: [q.payment_id as `0x${string}`, s.hash, s.uri],
          }),
        },
      });
    }),
  );

  r.post(
    '/reputation/feedback/prepare',
    requireAuth,
    h(async (req, res) => {
      const b = parse(
        z.strictObject({
          requestId: zBytes32,
          ...zKeyFilter,
          value: z.number().int().min(0).max(100),
          comment: z.string().max(1000).optional(),
        }),
        req.body,
      );
      const q = await getRequest(ctx, b.requestId, { payer: b.payer, payerAgentId: b.payerAgentId });
      if (!q.feedback_eligible)
        throw new ApiError('NOT_ELIGIBLE', 'no FeedbackEligible event for this request yet', {
          reason: 'NO_ELIGIBILITY',
        });
      const pay = await one<{ tx_hash: string; pay_to: string; session_key: string | null }>(
        ctx,
        sql`SELECT tx_hash, pay_to, session_key FROM payments WHERE chain_id = ${ctx.cfg.chainId} AND payment_id = ${q.payment_id}`,
        'payment not indexed',
      );
      // vault payments: the session key that paid is the client that sends giveFeedback
      const client = pay.session_key ?? q.payer!;
      // feedback.schema.json (ERC-8004 feedback file + chainpe extension)
      const file = {
        agentRegistry: `eip155:${ctx.cfg.chainId}:${requireContract(ctx.cfg, 'identityRegistry')}`,
        agentId: parseInt(q.provider_agent_id, 10),
        clientAddress: `eip155:${ctx.cfg.chainId}:${cs(client)}`, // CAIP-10
        createdAt: ctx.now().toISOString(),
        value: b.value,
        valueDecimals: 0,
        ...(q.category_slug ? { tag1: q.category_slug } : {}),
        tag2: `cp:${q.request_id}`,
        endpoint: q.endpoint ?? '',
        proofOfPayment: {
          fromAddress: cs(q.payer),
          toAddress: cs(pay.pay_to),
          chainId: String(ctx.cfg.chainId),
          txHash: pay.tx_hash,
        },
        chainpe: {
          requestId: q.request_id,
          paymentId: q.payment_id,
          evidenceLevel: q.evidence_level ?? 1,
          ...(b.comment ? { comment: b.comment } : {}),
        },
      };
      const v = validateDocument('feedback', file);
      const s = await storeDocument(ctx, file, principal(res)!.userId);
      const tag1 = q.category_slug ?? '';
      res.json({
        feedbackUri: s.uri,
        feedbackHash: s.hash,
        schemaValid: v.ok,
        client: cs(client), // the eligible client (FeedbackEligible.client, or the paying session key) must send it
        call: {
          to: requireContract(ctx.cfg, 'reputationRegistry'),
          data: encodeFunctionData({
            abi: reputationRegistryAbi,
            functionName: 'giveFeedback',
            args: [
              BigInt(q.provider_agent_id),
              BigInt(b.value),
              0,
              tag1,
              `cp:${q.request_id}`,
              q.endpoint ?? '',
              s.uri,
              s.hash,
            ],
          }),
        },
      });
    }),
  );
  r.get(
    '/requests/:requestId/actions',
    h(async (req, res) => {
      const q = await getRequest(ctx, String(req.params.requestId), keyFilter(req.query));
      const list = await rows<Record<string, unknown>>(
        ctx,
        q.payment_id
          ? sql`SELECT * FROM consumer_actions WHERE chain_id = ${ctx.cfg.chainId} AND payment_id = ${q.payment_id} ORDER BY created_at`
          : sql`SELECT * FROM consumer_actions WHERE false`,
      );
      res.json({ requestId: q.request_id, data: list.map(actionJson) });
    }),
  );
  return r;
}
