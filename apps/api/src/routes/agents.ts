/** Agents. Reads come from the indexed chain state; trust fields are null until M4. */
import { sql } from 'drizzle-orm';
import { Router } from 'express';
import { z } from 'zod';
import { validateDocument } from '@chainpe-aevum/shared';
import { principal, requireAgentOwner, requireAuth, requireScope, requireSession } from '../auth/index.ts';
import { h, type Ctx } from '../app.ts';
import { ApiError } from '../errors.ts';
import { storeDocument } from './evidence.ts';
import { cs, nextCursor, one, page, parse, rows, zAddress } from './util.ts';

export interface AgentRow {
  agent_id: string;
  global_id: string;
  owner: string;
  agent_wallet: string | null;
  agent_uri: string | null;
  name: string | null;
  description: string | null;
  image_url: string | null;
  capabilities: string[];
  active: boolean;
  card_valid: boolean;
  domain_verified: boolean;
  registered_at: string | Date;
  finality: string;
  display_name: string | null;
  tags: string[] | null;
  score: number | null;
  confidence: number | null;
  model_version: number | null;
  computed_at: string | null;
}

const AGENT_SELECT = sql`
  SELECT a.agent_id::text, a.global_id, a.owner, a.agent_wallet, a.agent_uri, a.name, a.description, a.image_url, a.capabilities,
    a.active, a.card_valid, a.domain_verified, a.registered_at, a.finality, a.display_name, a.tags,
    t.score, t.confidence, t.model_version, t.computed_at
  FROM agents a LEFT JOIN LATERAL (
    SELECT score, confidence, model_version, computed_at FROM trust_scores ts
    WHERE ts.chain_id = a.chain_id AND ts.agent_id = a.agent_id ORDER BY model_version DESC LIMIT 1) t ON true`;

/**
 * on a shared identity registry (Aevum's) strangers register agents that never touch ChainPe. Public lists and counts show only
 * agents that sell a ChainPe service or took part in a ChainPe payment. `a` = the agents table.
 */
export const usesChainPe = sql`(EXISTS (SELECT 1 FROM agent_services s WHERE s.chain_id = a.chain_id AND s.agent_id = a.agent_id)
  OR EXISTS (SELECT 1 FROM service_requests r WHERE r.chain_id = a.chain_id AND r.payment_id IS NOT NULL
    AND (r.provider_agent_id = a.agent_id OR r.consumer_agent_id = a.agent_id)))`;

export function band(score: number | null): string | null {
  if (score === null) return null;
  return score >= 80 ? 'normal' : score >= 60 ? 'moderate' : score >= 40 ? 'low' : 'restricted';
}

export function agentJson(ctx: Ctx, a: AgentRow) {
  return {
    agentId: a.agent_id,
    globalId: a.global_id,
    owner: cs(a.owner),
    agentWallet: cs(a.agent_wallet),
    agentURI: a.agent_uri,
    name: a.name,
    displayName: a.display_name,
    description: a.description,
    image: a.image_url,
    capabilities: a.capabilities,
    tags: a.tags ?? [],
    active: a.active,
    registeredAt: new Date(a.registered_at).toISOString(),
    finality: a.finality,
    checks: {
      registered: true,
      walletVerified: a.agent_wallet !== null,
      cardValid: a.card_valid,
      domainVerified: a.domain_verified,
    },
    erc8004Canonical: ctx.cfg.contracts.erc8004Canonical,
    trust:
      a.score === null
        ? null
        : {
            score: a.score,
            confidence: a.confidence,
            band: band(a.score),
            flags: [],
            modelVersion: a.model_version,
            computedAt: a.computed_at,
          },
  };
}

export async function getAgent(ctx: Ctx, agentId: string) {
  if (!/^\d{1,78}$/.test(agentId)) throw new ApiError('VALIDATION_ERROR', 'agentId must be a decimal string');
  return one<AgentRow>(
    ctx,
    sql`${AGENT_SELECT} WHERE a.chain_id = ${ctx.cfg.chainId} AND a.agent_id = ${agentId}`,
    `agent ${agentId} is not indexed`,
  );
}

export function agentRoutes(ctx: Ctx): Router {
  const r = Router();
  r.post(
    '/agents/registration-file',
    requireAuth,
    requireScope('services:write'),
    h(async (req, res) => {
      const v = validateDocument('agent-registration', req.body);
      if (!v.ok)
        throw new ApiError('VALIDATION_ERROR', 'registration file does not match agent-registration.schema.json', {
          issues: v.errors,
        });
      const s = await storeDocument(ctx, req.body, principal(res)!.userId);
      res.status(201).json({
        uri: s.uri,
        hash: s.hash,
        dataUri: `data:application/json;base64,${s.bytes.toString('base64')}`,
      });
    }),
  );
  r.get(
    '/agents',
    h(async (req, res) => {
      const q = parse(
        z.object({
          q: z.string().max(128).optional(),
          capability: z.string().max(64).optional(),
          active: z.enum(['true', 'false']).optional(),
          owner: zAddress.optional(),
          minScore: z
            .string()
            .regex(/^\d{1,3}$/)
            .optional(),
          minConfidence: z
            .string()
            .regex(/^\d{1,3}$/)
            .optional(),
          sort: z.enum(['score', 'recent', 'jobs']).optional(),
          limit: z.string().optional(),
          cursor: z.string().optional(),
        }),
        req.query,
      );
      const { limit, offset } = page(q);
      const where = [sql`a.chain_id = ${ctx.cfg.chainId}`];
      if (q.q) where.push(sql`a.search @@ plainto_tsquery('simple', ${q.q})`);
      if (q.capability) where.push(sql`${q.capability} = ANY(a.capabilities)`);
      if (q.active) where.push(sql`a.active = ${q.active === 'true'}`);
      if (q.owner) where.push(sql`a.owner = ${q.owner.toLowerCase()}`);
      else if (ctx.cfg.contracts.identityShared) where.push(usesChainPe);
      if (q.minScore) where.push(sql`t.score >= ${parseInt(q.minScore, 10)}`);
      if (q.minConfidence) where.push(sql`t.confidence >= ${parseInt(q.minConfidence, 10)}`);
      const order =
        q.sort === 'score'
          ? sql`t.score DESC NULLS LAST, a.agent_id`
          : q.sort === 'recent'
            ? sql`a.registered_at DESC, a.agent_id`
            : sql`a.agent_id`;
      const list = await rows<AgentRow>(
        ctx,
        sql`${AGENT_SELECT} WHERE ${sql.join(where, sql` AND `)} ORDER BY ${order} LIMIT ${limit} OFFSET ${offset}`,
      );
      res.json({ data: list.map((a) => agentJson(ctx, a)), nextCursor: nextCursor(offset, limit, list.length) });
    }),
  );
  r.get(
    '/agents/:agentId',
    h(async (req, res) => {
      res.json(agentJson(ctx, await getAgent(ctx, String(req.params.agentId))));
    }),
  );
  r.get(
    '/agents/:agentId/inspect',
    h(async (req, res) => {
      const id = String(req.params.agentId);
      const a = await getAgent(ctx, id);
      const services = await rows<Record<string, unknown>>(
        ctx,
        sql`SELECT service_id AS "serviceId", name, price_atomic::text AS "priceAtomic", modes, active, endpoint, metadata_valid AS "metadataValid",
              category_slug AS category FROM agent_services WHERE chain_id = ${ctx.cfg.chainId} AND agent_id = ${id} ORDER BY name`,
      );
      const rep = (
        await rows<{ total: string; counted: string; revoked: string }>(
          ctx,
          sql`SELECT count(*)::text AS total, count(*) FILTER (WHERE counted)::text AS counted, count(*) FILTER (WHERE revoked)::text AS revoked
              FROM reputation_feedback WHERE chain_id = ${ctx.cfg.chainId} AND agent_id = ${id} AND NOT removed`,
        )
      )[0]!;
      const jobs = (
        await rows<{ total: string; terminal: string }>(
          ctx,
          sql`SELECT count(*)::text AS total, count(*) FILTER (WHERE terminal_at IS NOT NULL)::text AS terminal
              FROM service_requests WHERE chain_id = ${ctx.cfg.chainId} AND provider_agent_id = ${id} AND payment_id IS NOT NULL`,
        )
      )[0]!;
      res.json({
        agent: agentJson(ctx, a),
        services,
        reputation: {
          feedback: parseInt(rep.total, 10),
          counted: parseInt(rep.counted, 10),
          revoked: parseInt(rep.revoked, 10),
        },
        jobs: { asProvider: parseInt(jobs.total, 10), finished: parseInt(jobs.terminal, 10) },
        trust: agentJson(ctx, a).trust,
        flags: [],
        checks: agentJson(ctx, a).checks,
      });
    }),
  );
  r.post(
    '/agents/:agentId/claim',
    requireSession,
    requireAgentOwner(ctx.auth, (req) => String(req.params.agentId)),
    h(async (req, res) => {
      await ctx.db.execute(sql`
        UPDATE agents SET user_id = ${principal(res)!.userId} WHERE chain_id = ${ctx.cfg.chainId} AND agent_id = ${String(req.params.agentId)}`);
      res.json(agentJson(ctx, await getAgent(ctx, String(req.params.agentId))));
    }),
  );
  r.patch(
    '/agents/:agentId',
    requireSession,
    requireAgentOwner(ctx.auth, (req) => String(req.params.agentId)),
    h(async (req, res) => {
      const b = parse(
        z.strictObject({
          displayName: z.string().max(64).optional(),
          tags: z.array(z.string().min(1).max(32)).max(16).optional(),
        }),
        req.body,
      );
      const id = String(req.params.agentId);
      if (b.displayName !== undefined) {
        await ctx.db.execute(
          sql`UPDATE agents SET display_name = ${b.displayName} WHERE chain_id = ${ctx.cfg.chainId} AND agent_id = ${id}`,
        );
      }
      if (b.tags !== undefined) {
        const lit = `{${b.tags.map((t) => `"${t.replace(/["\\]/g, '')}"`).join(',')}}`;
        await ctx.db.execute(
          sql`UPDATE agents SET tags = ${lit}::text[] WHERE chain_id = ${ctx.cfg.chainId} AND agent_id = ${id}`,
        );
      }
      res.json(agentJson(ctx, await getAgent(ctx, id)));
    }),
  );
  return r;
}
