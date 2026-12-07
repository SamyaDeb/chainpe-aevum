/**
 * Dispute desk:
 *   GET  /disputes                       list (status filter), newest first: public (the disputes are public on-chain events)
 *   GET  /disputes/{paymentId}           one dispute + every document the arbiter reads, by role and side, with its hash:
 *                                        the consumer's reason file, the provider's evidence bundle, the validator report, and the
 *                                        statements both sides added; the CLI re-fetches each document and checks the hash
 *   POST /disputes/{paymentId}/evidence  a party (consumer side: payer EOA or payer agent owner/wallet; provider side: payTo or payee
 *                                        agent owner/wallet) adds a statement while the dispute is open. The stored document wraps
 *                                        the body with paymentId, side and submitter, so its hash binds all three; logged in
 *                                        disputes.evidence
 *   POST /disputes/{paymentId}/ruling    the arbiter (the caller's address must hold ARBITER_ROLE on the escrow, read on-chain) stores
 *                                        the ruling document → rulingHash for `resolveDispute`; audit_log row. Sends nothing: the
 *                                        arbiter signs resolveDispute with its own key (`chainpe admin dispute resolve`)
 */
import { sql } from 'drizzle-orm';
import { Router } from 'express';
import { encodeFunctionData, keccak256, toBytes, type Address, type Hex } from 'viem';
import { z } from 'zod';
import { agentPaymentEscrowAbi, requireContract } from '@chainpe-aevum/shared';
import { principal, requireAuth, requireFreshIndex, requireScope } from '../auth/index.ts';
import { h, type Ctx } from '../app.ts';
import { ApiError } from '../errors.ts';
import { storeDocument } from './evidence.ts';
import { cs, nextCursor, one, page, parse, rows } from './util.ts';

export const ARBITER_ROLE = keccak256(toBytes('ARBITER_ROLE'));
export const DISPUTE_EVIDENCE_SCHEMA = 'chainpe.dispute-evidence.v1';
export const RULING_SCHEMA = 'chainpe.ruling.v1';
/** at most this many statements per dispute (both sides together) */
export const MAX_STATEMENTS = 20;

interface DisputeRow {
  payment_id: string;
  request_id: string;
  opener: string;
  reason_hash: string | null;
  reason_uri: string | null;
  status: 'open' | 'resolved' | 'resolved_timeout';
  dispute_deadline: string | null;
  payer_share_bps: number | null;
  ruling_hash: string | null;
  evidence: Statement[];
  opened_block: string;
  resolved_block: string | null;
  service_id: string | null;
  provider_agent_id: string | null;
  consumer_agent_id: string | null;
  payer: string | null;
  pay_to: string | null;
  amount_atomic: string | null;
  evidence_hash: string | null;
  evidence_uri: string | null;
  validation_request_hash: string | null;
  validation_response: number | null;
  validation_response_uri: string | null;
  validation_response_hash: string | null;
  validator: string | null;
  session_key: string | null;
}

interface Statement {
  side: 'consumer' | 'provider';
  hash: string;
  uri: string;
  submittedBy: string;
  submittedAt: string;
}

const SELECT = sql`
  SELECT d.payment_id, d.request_id, d.opener, d.reason_hash, d.reason_uri, d.status::text AS status, d.dispute_deadline,
    d.payer_share_bps, d.ruling_hash, d.evidence, d.opened_block::text AS opened_block, d.resolved_block::text AS resolved_block,
    r.service_id, r.provider_agent_id::text AS provider_agent_id, r.consumer_agent_id::text AS consumer_agent_id, p.payer,
    p.pay_to, p.amount_atomic::text AS amount_atomic, r.evidence_hash, r.evidence_uri, r.validation_request_hash,
    v.response AS validation_response, v.response_uri AS validation_response_uri, v.response_hash AS validation_response_hash,
    v.validator, p.session_key
  FROM disputes d
  LEFT JOIN service_requests r ON r.chain_id = d.chain_id AND r.payment_id = d.payment_id
  LEFT JOIN payments p ON p.chain_id = d.chain_id AND p.payment_id = d.payment_id AND NOT p.removed
  LEFT JOIN validation_records v ON v.chain_id = d.chain_id AND v.request_hash = r.validation_request_hash AND NOT v.removed`;

const iso = (v: string | null) => (v ? new Date(v).toISOString() : null);

function summary(d: DisputeRow) {
  return {
    paymentId: d.payment_id,
    requestId: d.request_id,
    status: d.status,
    opener: cs(d.opener),
    openedBlock: d.opened_block,
    disputeDeadline: iso(d.dispute_deadline),
    serviceId: d.service_id,
    providerAgentId: d.provider_agent_id,
    consumerAgentId: d.consumer_agent_id,
    payer: cs(d.payer),
    payTo: cs(d.pay_to),
    viaPolicy: d.session_key !== null,
    amountAtomic: d.amount_atomic,
    payerShareBps: d.payer_share_bps,
    rulingHash: d.ruling_hash,
    resolvedBlock: d.resolved_block,
    statements: (d.evidence ?? []).length,
  };
}

/** Every document the arbiter reads (checklist), with the hash it must match. */
function documents(d: DisputeRow) {
  const docs: Array<Record<string, unknown>> = [];
  if (d.reason_hash)
    docs.push({ role: 'reason', side: 'consumer', uri: d.reason_uri, hash: d.reason_hash, by: cs(d.opener) });
  if (d.evidence_hash)
    docs.push({ role: 'evidence', side: 'provider', uri: d.evidence_uri, hash: d.evidence_hash, by: cs(d.pay_to) });
  if (d.validation_response_hash)
    docs.push({
      role: 'validation',
      side: 'validator',
      uri: d.validation_response_uri,
      hash: d.validation_response_hash,
      by: cs(d.validator),
      response: d.validation_response,
    });
  for (const s of d.evidence ?? [])
    docs.push({ role: 'statement', side: s.side, uri: s.uri, hash: s.hash, by: cs(s.submittedBy), at: s.submittedAt });
  if (d.ruling_hash) docs.push({ role: 'ruling', side: 'arbiter', uri: null, hash: d.ruling_hash, by: null });
  return docs;
}

async function getDispute(ctx: Ctx, paymentIdOrRequestId: string): Promise<DisputeRow> {
  const id = paymentIdOrRequestId.toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(id)) throw new ApiError('VALIDATION_ERROR', 'paymentId must be 0x + 64 hex');
  return one<DisputeRow>(
    ctx,
    sql`${SELECT} WHERE d.chain_id = ${ctx.cfg.chainId} AND (d.payment_id = ${id} OR d.request_id = ${id})
      ORDER BY (d.payment_id = ${id}) DESC, d.opened_block LIMIT 1`, // a requestId may name several payments
    'no dispute for this payment',
  );
}

/** Which side the caller is on: consumer (payer EOA, or owner/wallet of the payer agent), provider (payTo, or owner/wallet of the payee). */
async function sideOf(ctx: Ctx, d: DisputeRow, address: string): Promise<'consumer' | 'provider' | null> {
  const a = address.toLowerCase();
  const agent = async (id: string | null) =>
    id && id !== '0'
      ? ((
          await rows<{ owner: string; agent_wallet: string | null }>(
            ctx,
            sql`SELECT owner, agent_wallet FROM agents WHERE chain_id = ${ctx.cfg.chainId} AND agent_id = ${id}`,
          )
        )[0] ?? null)
      : null;
  const consumer = await agent(d.consumer_agent_id);
  if (
    (d.payer && d.payer.toLowerCase() === a && d.session_key === null) ||
    consumer?.owner === a ||
    consumer?.agent_wallet === a
  )
    return 'consumer';
  const provider = await agent(d.provider_agent_id);
  if ((d.pay_to && d.pay_to.toLowerCase() === a) || provider?.owner === a || provider?.agent_wallet === a)
    return 'provider';
  return null;
}

export function disputeRoutes(ctx: Ctx): Router {
  const r = Router();

  r.get(
    '/disputes',
    h(async (req, res) => {
      const status = req.query.status === undefined ? 'open' : String(req.query.status);
      if (!['open', 'resolved', 'resolved_timeout', 'all'].includes(status))
        throw new ApiError('VALIDATION_ERROR', 'status must be open | resolved | resolved_timeout | all');
      const { limit, offset } = page(req.query as Record<string, unknown>);
      const filter = status === 'all' ? sql`` : sql` AND d.status = ${status}::dispute_status`;
      const got = await rows<DisputeRow>(
        ctx,
        sql`${SELECT} WHERE d.chain_id = ${ctx.cfg.chainId}${filter}
          ORDER BY d.opened_block DESC, d.payment_id LIMIT ${limit} OFFSET ${offset}`,
      );
      res.json({ data: got.map(summary), nextCursor: nextCursor(offset, limit, got.length) });
    }),
  );

  r.get(
    '/disputes/:paymentId',
    h(async (req, res) => {
      const d = await getDispute(ctx, String(req.params.paymentId));
      res.json({ ...summary(d), documents: documents(d) });
    }),
  );

  r.post(
    '/disputes/:paymentId/evidence',
    requireAuth,
    requireScope('evidence:write'),
    requireFreshIndex(ctx.auth),
    h(async (req, res) => {
      const b = parse(
        z.strictObject({ document: z.record(z.string(), z.unknown()), note: z.string().max(2000).optional() }),
        req.body,
      );
      const d = await getDispute(ctx, String(req.params.paymentId));
      if (d.status !== 'open')
        throw new ApiError('DISPUTE_CLOSED', `the dispute is ${d.status}; statements are closed`);
      if ((d.evidence ?? []).length >= MAX_STATEMENTS)
        throw new ApiError('VALIDATION_ERROR', `at most ${MAX_STATEMENTS} statements per dispute`);
      const p = principal(res)!;
      const side = await sideOf(ctx, d, p.address);
      if (!side)
        throw new ApiError('NOT_A_PARTY', 'only the consumer or the provider of this payment can add evidence');
      const doc = {
        schema: DISPUTE_EVIDENCE_SCHEMA,
        chainId: ctx.cfg.chainId,
        paymentId: d.payment_id,
        side,
        submittedBy: p.address.toLowerCase(),
        ...(b.note ? { note: b.note } : {}),
        document: b.document,
      };
      const s = await storeDocument(ctx, doc, p.userId);
      const entry: Statement = {
        side,
        hash: s.hash,
        uri: s.uri,
        submittedBy: p.address.toLowerCase(),
        submittedAt: ctx.now().toISOString(),
      };
      await ctx.db.execute(sql`
        UPDATE disputes SET evidence = evidence || ${JSON.stringify([entry])}::jsonb
        WHERE chain_id = ${ctx.cfg.chainId} AND payment_id = ${d.payment_id}
          AND NOT evidence @> ${JSON.stringify([{ hash: s.hash }])}::jsonb`);
      res.status(201).json({ paymentId: d.payment_id, side, hash: s.hash, uri: s.uri });
    }),
  );

  r.post(
    '/disputes/:paymentId/ruling',
    requireAuth,
    requireScope('evidence:write'),
    h(async (req, res) => {
      const b = parse(
        z.strictObject({
          payerShareBps: z.number().int().min(0).max(10_000),
          note: z.string().min(1).max(4000),
          checklist: z
            .strictObject({
              delivered: z.enum(['yes', 'no', 'unclear']),
              matchesDescription: z.enum(['yes', 'no', 'unclear']),
              validatorReport: z.enum(['pass', 'fail', 'none']),
            })
            .optional(),
          documents: z
            .array(
              z.strictObject({
                role: z.string().max(32),
                hash: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
                hashOk: z.boolean(),
              }),
            )
            .max(64)
            .optional(),
        }),
        req.body,
      );
      const d = await getDispute(ctx, String(req.params.paymentId));
      if (d.status !== 'open') throw new ApiError('DISPUTE_CLOSED', `the dispute is ${d.status}`);
      const p = principal(res)!;
      const arbiter = (await ctx.client.readContract({
        address: requireContract(ctx.cfg, 'agentPaymentEscrow'),
        abi: agentPaymentEscrowAbi,
        functionName: 'hasRole',
        args: [ARBITER_ROLE, p.address as Address],
      })) as boolean;
      if (!arbiter) throw new ApiError('NOT_ARBITER', 'the caller does not hold ARBITER_ROLE on the escrow');
      const doc = {
        schema: RULING_SCHEMA,
        chainId: ctx.cfg.chainId,
        paymentId: d.payment_id,
        requestId: d.request_id,
        payerShareBps: b.payerShareBps,
        arbiter: p.address.toLowerCase(),
        note: b.note,
        ...(b.checklist ? { checklist: b.checklist } : {}),
        documents: b.documents ?? [],
      };
      const s = await storeDocument(ctx, doc, p.userId);
      await ctx.db.execute(sql`
        INSERT INTO audit_log (actor, action, subject, details)
        VALUES (${`arbiter:${p.address.toLowerCase()}`}, 'dispute.ruling', ${d.payment_id},
          ${JSON.stringify({ payerShareBps: b.payerShareBps, rulingHash: s.hash, rulingUri: s.uri })}::jsonb)`);
      res.status(201).json({
        paymentId: d.payment_id,
        payerShareBps: b.payerShareBps,
        rulingHash: s.hash,
        rulingUri: s.uri,
        tx: {
          to: requireContract(ctx.cfg, 'agentPaymentEscrow'),
          data: encodeFunctionData({
            abi: agentPaymentEscrowAbi,
            functionName: 'resolveDispute',
            args: [d.payment_id as Hex, b.payerShareBps, s.hash as Hex],
          }),
          description: 'resolveDispute: send from the ARBITER_ROLE key',
        },
      });
    }),
  );

  return r;
}
