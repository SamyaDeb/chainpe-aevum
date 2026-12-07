/**
 * Trust routes. Reads only: the trust worker (services/trust-scoring) is the only writer of
 * trust_scores / history / flags. Explanations come from domain/explain.ts. `/evidence` recomputes the committed computation from
 * the indexer DB (same pipeline as scripts/verify-score.ts) and returns the leaves with OpenZeppelin-compatible proofs.
 */
import { sql } from 'drizzle-orm';
import { Router } from 'express';
import { z } from 'zod';
import { MODE, trustScoreRegistryAbi, type Address, type Hex32, type PaymentIntent } from '@chainpe-aevum/shared';
import { evaluatePolicy } from '../domain/policyEval.ts';
import { readSession } from '../domain/vault.ts';
import { evidenceTree, MODEL_V1, MODELS, specHash, type TrustConfig } from '@chainpe-aevum/trust-engine';
import { requireAgentOwner, requireAuth, requireSession, principal } from '../auth/index.ts';
import { h, type Ctx } from '../app.ts';
import {
  COMPONENTS,
  componentSentence,
  flagSentence,
  summary,
  topFactors,
  type StoredComponent,
} from '../domain/explain.ts';
import { ApiError } from '../errors.ts';
import { band } from './agents.ts';
import { parse, rows, zAddress, zBytes32, zDecimal } from './util.ts';

const zAgent = z.string().regex(/^\d{1,78}$/, 'agentId must be a decimal');
const confBand = (c: number) => (c >= 70 ? 'high' : c >= 40 ? 'medium' : 'low');
const iso = (d: string | Date | null) => (d ? new Date(d).toISOString() : null);

interface Latest {
  score: number;
  confidence: number;
  components: Record<string, string>;
  risk_flags_mask: number;
  evidence_root: string;
  input_block: string;
  computed_at: string | Date;
  model_version: number;
  committed_tx: string | null;
  top_factors: {
    components: Record<string, StoredComponent>;
    confidence?: Record<string, number>;
    offchain?: unknown;
    raw?: number;
  } | null;
}

export function trustConfigFromEnv(ctx: Ctx): TrustConfig {
  const list = (s: string | undefined) =>
    (s ?? '')
      .split(',')
      .map((x) => x.trim().toLowerCase())
      .filter(Boolean);
  return {
    neutralFunders: [
      ...new Set([
        ...(ctx.cfg.infra.faucets ?? []).map((a) => a.toLowerCase()),
        ...list(ctx.env.TRUST_NEUTRAL_FUNDERS),
      ]),
    ].sort(),
    sharedHostSuffixes: list(
      ctx.env.TRUST_SHARED_HOST_SUFFIXES ??
        'vercel.app,railway.app,netlify.app,onrender.com,fly.dev,github.io,pages.dev',
    ),
    chainpeValidators: list(ctx.env.TRUST_VALIDATORS),
  };
}

async function latest(ctx: Ctx, agentId: string): Promise<Latest> {
  const r = (
    await rows<Latest>(
      ctx,
      sql`SELECT t.score, t.confidence, t.components, t.risk_flags_mask, t.evidence_root, t.input_block::text, t.computed_at, t.model_version,
            t.committed_tx,
            (SELECT top_factors FROM trust_score_history hh WHERE hh.chain_id = t.chain_id AND hh.agent_id = t.agent_id
               AND hh.model_version = t.model_version ORDER BY hh.id DESC LIMIT 1) AS top_factors
          FROM trust_scores t WHERE t.chain_id = ${ctx.cfg.chainId} AND t.agent_id = ${agentId}
          ORDER BY t.model_version DESC LIMIT 1`,
    )
  )[0];
  if (!r) {
    const known = await rows(
      ctx,
      sql`SELECT 1 FROM agents WHERE chain_id = ${ctx.cfg.chainId} AND agent_id = ${agentId}`,
    );
    throw new ApiError('NOT_FOUND', known.length ? `agent ${agentId} is not scored yet` : `no agent ${agentId}`);
  }
  return r;
}

async function activeFlags(ctx: Ctx, agentId: string) {
  const fl = await rows<{
    id: string;
    code: string;
    severity: string;
    related: string[] | null;
    evidence: Record<string, unknown>;
    first_seen: string;
    last_seen: string;
    expires_at: string | null;
  }>(
    ctx,
    sql`SELECT id::text, code, severity::text, related_agent_ids::text[] AS related, evidence, first_seen, last_seen, expires_at
        FROM trust_risk_flags WHERE chain_id = ${ctx.cfg.chainId} AND agent_id = ${agentId} AND active ORDER BY code, id`,
  );
  return fl.map((f) => ({
    id: f.id,
    code: f.code,
    severity: f.severity,
    sentence: flagSentence(f.code, f.evidence, agentId),
    relatedAgentIds: f.related ?? [],
    evidence: f.evidence,
    firstSeen: iso(f.first_seen),
    lastSeen: iso(f.last_seen),
    expiresAt: iso(f.expires_at),
  }));
}

async function onchain(ctx: Ctx, agentId: string, maxAge: number) {
  const [c] = await rows<{
    score: number;
    confidence: number;
    risk_flags_mask: number;
    computed_at: string;
    tx_hash: string;
    evidence_root: string;
    model_version: number;
  }>(
    ctx,
    sql`SELECT score, confidence, risk_flags_mask, computed_at, tx_hash, evidence_root, model_version FROM trust_commitments
        WHERE chain_id = ${ctx.cfg.chainId} AND agent_id = ${agentId} AND NOT removed`,
  );
  if (!c) return null;
  let fresh: boolean | null = null;
  const reg = ctx.cfg.contracts.trustScoreRegistry;
  if (reg)
    fresh = (await ctx.client.readContract({
      address: reg,
      abi: trustScoreRegistryAbi,
      functionName: 'isFresh',
      args: [BigInt(agentId), maxAge],
    })) as boolean;
  return {
    score: c.score,
    confidence: c.confidence,
    riskFlags: c.risk_flags_mask,
    modelVersion: c.model_version,
    computedAt: iso(c.computed_at),
    evidenceRoot: c.evidence_root,
    committedTx: c.tx_hash,
    fresh,
    maxAge,
  };
}

/** Full TrustReport. */
/**
 * What the caller's PaymentPolicy session would do with a payment of `amountAtomic` to `agentId`: previewPay on a synthetic
 * intent (payer = the vault, payer agent = the session's, the payee's service: `serviceId`, else its active service at that price, else
 * its cheapest active one) plus the explanation. Without a session key there is nothing to evaluate.
 */
async function policyDecision(
  ctx: Ctx,
  agentId: string,
  f: { amountAtomic: string; sessionKey?: string; serviceId?: string; mode?: 'direct' | 'escrow' },
) {
  const policy = ctx.cfg.contracts.paymentPolicy;
  if (!policy)
    return { available: false, reason: 'NOT_DEPLOYED', detail: 'PaymentPolicy is not deployed on this network' };
  if (!f.sessionKey)
    return { available: false, reason: 'NO_SESSION', detail: 'pass forPayment.sessionKey to evaluate your session' };
  const svc = (
    await rows<{ service_id: string; pay_to: string; modes: number; price_atomic: string }>(
      ctx,
      sql`SELECT service_id, pay_to, modes, price_atomic::text FROM agent_services
          WHERE chain_id = ${ctx.cfg.chainId} AND agent_id = ${agentId} AND active
            AND (${f.serviceId ?? null}::text IS NULL OR service_id = ${f.serviceId?.toLowerCase() ?? null})
          ORDER BY (price_atomic = ${f.amountAtomic}::numeric) DESC, price_atomic, service_id LIMIT 1`,
    )
  )[0];
  const sess = await readSession(ctx.client, ctx.cfg, f.sessionKey as Address);
  const now = (await ctx.client.getBlock({ blockTag: 'latest' })).timestamp;
  const zero = `0x${'00'.repeat(32)}` as Hex32;
  const mode = f.mode ?? (svc ? ((svc.modes & 2) !== 0 ? 'escrow' : 'direct') : 'escrow');
  const intent: PaymentIntent = {
    requestId: zero,
    payerAgentId: sess?.cfg.agentId ?? 0n,
    payeeAgentId: BigInt(agentId),
    serviceId: (svc?.service_id ?? zero) as Hex32,
    payer: policy,
    payTo: (svc?.pay_to ?? policy) as Address,
    amount: BigInt(f.amountAtomic),
    mode: mode === 'escrow' ? MODE.ESCROW : MODE.DIRECT,
    validAfter: now - 60n,
    validBefore: now + 600n,
    salt: zero,
  };
  const ev = await evaluatePolicy(ctx.client, ctx.cfg, intent, f.sessionKey as Address);
  return {
    available: true,
    ok: ev.ok,
    tier: ev.tier,
    needsOwnerApproval: ev.needsOwnerApproval,
    reason: ev.reason,
    reasonText: ev.reasonText,
    checks: ev.checks.map(({ name, ok, detail }) => ({ name, ok, detail })),
    serviceId: svc?.service_id ?? null,
    mode,
  };
}

/** the unfiltered ERC-8004 average: every non-revoked feedback entry on the agent, no eligibility or Sybil filtering. */
export async function erc8004Raw(ctx: Ctx, agentId: string): Promise<{ average: string | null; count: number }> {
  const [r] = await rows<{ avg: string | null; n: number }>(
    ctx,
    sql`SELECT round(avg(value / power(10, value_decimals))::numeric, 2)::text AS avg, count(*)::int AS n FROM reputation_feedback
        WHERE chain_id = ${ctx.cfg.chainId} AND agent_id = ${agentId} AND NOT removed AND NOT revoked`,
  );
  return { average: r?.avg ?? null, count: r?.n ?? 0 }; // decimal string, 2 places (ratings are 0–100)
}

/** The public explanation of a computation: component values, contributions, sentences, top factors, summary. */
function explanationOf(
  t: { components: unknown; top_factors: { components?: Record<string, StoredComponent> } | null },
  flags: Awaited<ReturnType<typeof activeFlags>>,
) {
  const comps = t.top_factors?.components ?? {};
  return {
    components: t.components,
    contributions: Object.fromEntries(
      COMPONENTS.map((k) => [k, comps[k] ? Math.round(comps[k]!.weight * 100 * comps[k]!.value * 10) / 10 : null]),
    ),
    componentSentences: Object.fromEntries(
      COMPONENTS.filter((k) => comps[k]).map((k) => [k, componentSentence(k, comps[k]!)]),
    ),
    topFactors: topFactors(comps),
    explanation: summary(comps, flags),
  };
}

export async function trustReport(ctx: Ctx, agentId: string) {
  const t = await latest(ctx, agentId);
  const comps = t.top_factors?.components ?? {};
  const flags = await activeFlags(ctx, agentId);
  return {
    agentId,
    score: t.score,
    confidence: t.confidence,
    band: band(t.score),
    confidenceBand: confBand(t.confidence),
    modelVersion: t.model_version,
    components: t.components,
    contributions: Object.fromEntries(
      COMPONENTS.map((k) => [k, comps[k] ? Math.round(comps[k]!.weight * 100 * comps[k]!.value * 10) / 10 : null]),
    ),
    componentSentences: Object.fromEntries(
      COMPONENTS.filter((k) => comps[k]).map((k) => [k, componentSentence(k, comps[k]!)]),
    ),
    flags: flags.map((f) => ({ code: f.code, severity: f.severity, sentence: f.sentence })),
    topFactors: topFactors(comps),
    explanation: summary(comps, flags),
    evidenceRoot: t.evidence_root,
    computedAt: iso(t.computed_at),
    inputBlock: parseInt(t.input_block, 10),
  };
}

export function trustRoutes(ctx: Ctx): Router {
  const r = Router();

  r.get(
    '/trust/models/:version',
    h(async (req, res) => {
      const v = parseInt(parse(z.string().regex(/^\d{1,5}$/), String(req.params.version)), 10);
      const spec = MODELS[v]; // every version this engine ships (v1, v2)
      if (!spec) throw new ApiError('NOT_FOUND', `no model version ${v}`);
      const [m] = await rows<{ spec_hash: string; tx_hash: string }>(
        ctx,
        sql`SELECT spec_hash, tx_hash FROM trust_models WHERE chain_id = ${ctx.cfg.chainId} AND model_version = ${v} AND NOT removed`,
      );
      res.json({
        modelVersion: v,
        specHash: specHash(spec),
        onchain: m
          ? { specHash: m.spec_hash, registeredTx: m.tx_hash, match: m.spec_hash.toLowerCase() === specHash(spec) }
          : null,
        spec,
      });
    }),
  );

  r.get(
    '/trust/:agentId',
    h(async (req, res) => {
      const id = parse(zAgent, String(req.params.agentId));
      const maxAge = parseInt(
        parse(
          z
            .string()
            .regex(/^\d{1,9}$/)
            .default('86400'),
          req.query.maxAge,
        ),
        10,
      );
      const t = await latest(ctx, id);
      const flags = await activeFlags(ctx, id);
      res.json({
        agentId: id,
        score: t.score,
        confidence: t.confidence,
        band: band(t.score),
        confidenceBand: confBand(t.confidence),
        flags: flags.map((f) => ({ code: f.code, severity: f.severity, sentence: f.sentence })),
        riskFlagsMask: t.risk_flags_mask,
        modelVersion: t.model_version,
        computedAt: iso(t.computed_at),
        inputBlock: parseInt(t.input_block, 10),
        evidenceRoot: t.evidence_root,
        onchain: await onchain(ctx, id, maxAge),
        ...explanationOf(t, flags),
        erc8004Raw: await erc8004Raw(ctx, id),
      });
    }),
  );

  r.get(
    '/trust/:agentId/confidence',
    h(async (req, res) => {
      const id = parse(zAgent, String(req.params.agentId));
      const t = await latest(ctx, id);
      const c = t.top_factors?.components ?? {};
      res.json({
        agentId: id,
        confidence: t.confidence,
        band: confBand(t.confidence),
        evidenceCount: { requests: c.S?.n ?? 0, feedback: c.F?.n ?? 0, validations: c.V?.n ?? 0 },
        effective: t.top_factors?.confidence ?? null,
        ageDays: Math.floor(c.H?.detail?.ageDays ?? 0),
      });
    }),
  );

  r.get(
    '/trust/:agentId/flags',
    h(async (req, res) => {
      const id = parse(zAgent, String(req.params.agentId));
      await latest(ctx, id);
      res.json({ agentId: id, data: await activeFlags(ctx, id) });
    }),
  );

  r.get(
    '/trust/:agentId/history',
    h(async (req, res) => {
      const id = parse(zAgent, String(req.params.agentId));
      const q = parse(
        z.strictObject({
          from: z.string().datetime().optional(),
          to: z.string().datetime().optional(),
          limit: z
            .string()
            .regex(/^\d{1,4}$/)
            .optional(),
        }),
        req.query,
      );
      const limit = Math.min(1000, parseInt(q.limit ?? '100', 10));
      const pts = await rows<{
        computed_at: string;
        score: number;
        confidence: number;
        model_version: number;
        components: Record<string, string>;
        risk_flags_mask: number;
        input_block: string;
      }>(
        ctx,
        sql`SELECT computed_at, score, confidence, model_version, components, risk_flags_mask, input_block::text FROM trust_score_history
            WHERE chain_id = ${ctx.cfg.chainId} AND agent_id = ${id}
              ${q.from ? sql`AND computed_at >= ${q.from}::timestamptz` : sql``} ${q.to ? sql`AND computed_at <= ${q.to}::timestamptz` : sql``}
            ORDER BY computed_at DESC, id DESC LIMIT ${limit}`,
      );
      res.json({
        agentId: id,
        data: pts.map((p) => ({
          computedAt: iso(p.computed_at),
          score: p.score,
          confidence: p.confidence,
          modelVersion: p.model_version,
          components: p.components,
          riskFlagsMask: p.risk_flags_mask,
          inputBlock: parseInt(p.input_block, 10),
        })),
      });
    }),
  );

  r.get(
    '/trust/:agentId/evidence',
    h(async (req, res) => {
      const id = parse(zAgent, String(req.params.agentId));
      const committed = await onchain(ctx, id, 86_400);
      // the committed computation if any, else the latest one
      const [hrow] = await rows<{
        input_block: string;
        at: string;
        evidence_root: string;
        model_version: number;
        top_factors: { offchain?: Record<string, never> };
      }>(
        ctx,
        sql`SELECT input_block::text, extract(epoch from computed_at)::bigint::text AS at, evidence_root, model_version, top_factors FROM trust_score_history
            WHERE chain_id = ${ctx.cfg.chainId} AND agent_id = ${id}
              ${committed ? sql`AND computed_at = ${committed.computedAt}::timestamptz AND model_version = ${committed.modelVersion}` : sql``}
            ORDER BY id DESC LIMIT 1`,
      );
      if (!hrow) throw new ApiError('NOT_FOUND', `no computation for agent ${id}`);
      const { TrustWorker } = await import('@chainpe-aevum/trust-scoring');
      const w = new TrustWorker({
        db: ctx.db,
        chainId: ctx.cfg.chainId,
        spec: MODELS[hrow.model_version] ?? MODEL_V1, // recompute with the model that produced it
        trust: trustConfigFromEnv(ctx),
      });
      const out = await w.scoreAt(
        id,
        parseInt(hrow.input_block, 10),
        parseInt(hrow.at, 10),
        hrow.top_factors?.offchain,
      );
      const tree = evidenceTree(id, out.evidence);
      res.json({
        agentId: id,
        root: tree.root,
        storedRoot: hrow.evidence_root,
        committedRoot: committed?.evidenceRoot ?? null,
        match:
          tree.root === hrow.evidence_root.toLowerCase() &&
          (!committed || tree.root === committed.evidenceRoot.toLowerCase()),
        inputBlock: parseInt(hrow.input_block, 10),
        computedAt: new Date(parseInt(hrow.at, 10) * 1000).toISOString(),
        leafEncoding:
          'keccak256(abi.encode(uint8 kind, bytes32 id, uint256 agentId, uint32 weight1e6, int64 contribution1e6)); sorted-pair tree (OpenZeppelin MerkleProof)',
        leaves: tree.leaves,
      });
    }),
  );

  r.post(
    '/trust/:agentId/evaluate',
    requireAuth,
    h(async (req, res) => {
      const id = parse(zAgent, String(req.params.agentId));
      const b = parse(
        z.strictObject({
          forPayment: z
            .strictObject({
              amountAtomic: zDecimal,
              sessionKey: zAddress.optional(),
              serviceId: zBytes32.optional(),
              mode: z.enum(['direct', 'escrow']).optional(),
            })
            .optional(),
        }),
        req.body ?? {},
      );
      const report = await trustReport(ctx, id);
      res.json({ ...report, policyDecision: b.forPayment ? await policyDecision(ctx, id, b.forPayment) : null });
    }),
  );

  r.post(
    '/trust/:agentId/appeals',
    requireSession,
    requireAgentOwner(ctx.auth, (req) => String(req.params.agentId)),
    h(async (req, res) => {
      const id = parse(zAgent, String(req.params.agentId));
      const b = parse(
        z.strictObject({ flagId: z.string().regex(/^\d{1,18}$/), text: z.string().min(1).max(2000) }),
        req.body,
      );
      const [flag] = await rows<{ code: string }>(
        ctx,
        sql`SELECT code FROM trust_risk_flags WHERE chain_id = ${ctx.cfg.chainId} AND agent_id = ${id} AND id = ${b.flagId}`,
      );
      if (!flag) throw new ApiError('NOT_FOUND', `no flag ${b.flagId} on agent ${id}`);
      const [a] = await rows<{ id: string }>(
        ctx,
        sql`INSERT INTO audit_log (actor, action, subject, details)
            VALUES (${`user:${principal(res)!.userId}`}, 'trust_appeal', ${`agent:${id}`},
              ${JSON.stringify({ flagId: b.flagId, code: flag.code, text: b.text })}::jsonb) RETURNING id::text`,
      );
      res.status(201).json({ appealId: a!.id, agentId: id, flagId: b.flagId, code: flag.code, status: 'received' });
    }),
  );

  return r;
}
