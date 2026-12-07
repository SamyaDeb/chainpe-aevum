/**
 * GET /services (discover): Postgres FTS (`search @@ plainto_tsquery`, `ts_rank`) + filters in SQL,
 * then the weighted ranking in packages/agent-discovery (deterministic serviceId tie-break, CRITICAL hidden by default).
 * Only active services with valid metadata are listed unless `includeUnverified=true` (dev convenience).
 */
import { sql, type SQL } from 'drizzle-orm';
import { keccak256, toBytes } from 'viem';
import { z } from 'zod';
import { rankServices, type Candidate, type Severity } from '@chainpe-aevum/agent-discovery';
import type { Ctx } from '../app.ts';
import { acceptedModes } from '../domain/quotes.ts';
import { ApiError } from '../errors.ts';
import { band } from './agents.ts';
import { cs, nextCursor, page, parse, rows, zAddress, zDecimal } from './util.ts';

const Query = z.object({
  q: z.string().max(128).optional(),
  category: z.string().max(64).optional(),
  maxPriceAtomic: zDecimal.optional(),
  mode: z.enum(['direct', 'escrow']).optional(),
  minScore: z
    .string()
    .regex(/^\d{1,3}$/)
    .optional(),
  minConfidence: z
    .string()
    .regex(/^\d{1,3}$/)
    .optional(),
  validator: z.union([zAddress, z.literal('any')]).optional(),
  available: z.enum(['true', 'false']).optional(),
  includeCritical: z.enum(['true', 'false']).optional(),
  includeUnverified: z.enum(['true', 'false']).optional(),
  sort: z.enum(['rank', 'price', 'score', 'recent']).optional(),
  limit: z.string().optional(),
  cursor: z.string().optional(),
});

export interface Row {
  title: string | null;
  tags: unknown;
  service_id: string;
  agent_id: string;
  name: string;
  category_slug: string | null;
  price_atomic: string;
  modes: number;
  endpoint: string;
  required_validator: string | null;
  completion_window_s: number;
  review_window_s: number;
  availability_24h: number | null;
  updated_block: string;
  provider_name: string | null;
  score: number | null;
  confidence: number | null;
  text_rank: number | null;
  flags: Array<{ code: string; severity: Severity }> | null;
}

/** The candidate set of a discovery query (also used by the ranking.changed producer in ws/hub.ts, with the default query). */
export async function loadCandidates(
  ctx: Ctx,
  where: SQL[],
  textRank: SQL = sql`NULL::real`,
): Promise<Array<Candidate & { row: Row }>> {
  const list = await rows<Row>(
    ctx,
    sql`SELECT s.service_id, s.agent_id::text, s.name, s.category_slug, s.price_atomic::text, s.modes, s.endpoint, s.required_validator,
          s.completion_window_s, s.review_window_s, s.availability_24h::float8 AS availability_24h, s.updated_block::text, a.name AS provider_name, s.metadata->>'title' AS title, s.metadata->'tags' AS tags,
          t.score, t.confidence, ${textRank} AS text_rank,
          (SELECT json_agg(json_build_object('code', f.code, 'severity', f.severity)) FROM trust_risk_flags f
            WHERE f.chain_id = s.chain_id AND f.agent_id = s.agent_id AND f.active) AS flags
        FROM agent_services s
        LEFT JOIN agents a ON a.chain_id = s.chain_id AND a.agent_id = s.agent_id
        LEFT JOIN LATERAL (SELECT score, confidence FROM trust_scores ts WHERE ts.chain_id = s.chain_id AND ts.agent_id = s.agent_id
          ORDER BY model_version DESC LIMIT 1) t ON true
        WHERE ${sql.join(where, sql` AND `)}
        LIMIT 1000`,
  );
  if (list.length === 1000) ctx.log.warn({}, 'discover: candidate set truncated at 1000');
  return list.map((r) => ({
    serviceId: r.service_id,
    priceAtomic: BigInt(r.price_atomic),
    score: r.score,
    confidence: r.confidence,
    textRank: r.text_rank === null ? null : r.text_rank,
    availability24h: r.availability_24h,
    flags: r.flags ?? [],
    row: r,
  }));
}

/** keccak256 of a category slug (or the bytes32 itself), as agent_services.category_hash stores it. */
export const categoryHash = (category: string) =>
  /^0x[0-9a-fA-F]{64}$/.test(category) ? category.toLowerCase() : keccak256(toBytes(category.toLowerCase()));

/** Provider-written tags (untrusted): strings only, bounded. */
const tagsOf = (r: Pick<Row, 'tags'>) =>
  Array.isArray(r.tags) ? r.tags.filter((t): t is string => typeof t === 'string' && t.length <= 40).slice(0, 10) : [];

export async function discover(ctx: Ctx, query: unknown) {
  const q = parse(Query, query);
  const { limit, offset } = page(q);
  const where = [sql`s.chain_id = ${ctx.cfg.chainId}`, sql`s.active`];
  if (q.includeUnverified !== 'true') where.push(sql`s.metadata_valid`);
  if (q.q) where.push(sql`s.search @@ plainto_tsquery('simple', ${q.q})`);
  if (q.category) {
    where.push(sql`s.category_hash = ${categoryHash(q.category)}`);
  }
  if (q.maxPriceAtomic) where.push(sql`s.price_atomic <= ${q.maxPriceAtomic}::numeric`);
  if (q.mode) where.push(sql`(s.modes & ${q.mode === 'direct' ? 1 : 2}) <> 0`);
  if (q.minScore) where.push(sql`t.score >= ${parseInt(q.minScore, 10)}`);
  if (q.minConfidence) where.push(sql`t.confidence >= ${parseInt(q.minConfidence, 10)}`);
  if (q.validator === 'any') where.push(sql`s.required_validator IS NOT NULL`);
  else if (q.validator) where.push(sql`s.required_validator = ${q.validator.toLowerCase()}`);
  if (q.available === 'true') where.push(sql`coalesce(s.availability_24h, 0) >= 0.9`);
  const textRank = q.q ? sql`ts_rank(s.search, plainto_tsquery('simple', ${q.q}))` : sql`NULL::real`;
  const candidates = await loadCandidates(ctx, where, textRank);
  let ranked = rankServices(candidates, {
    ...(q.maxPriceAtomic ? { maxPriceAtomic: BigInt(q.maxPriceAtomic) } : {}),
    includeCritical: q.includeCritical === 'true',
  });
  if (q.sort === 'price')
    ranked = [...ranked].sort((a, b) =>
      a.candidate.priceAtomic < b.candidate.priceAtomic
        ? -1
        : a.candidate.priceAtomic > b.candidate.priceAtomic
          ? 1
          : a.candidate.serviceId.localeCompare(b.candidate.serviceId),
    );
  else if (q.sort === 'score')
    ranked = [...ranked].sort(
      (a, b) =>
        (b.candidate.score ?? -1) - (a.candidate.score ?? -1) ||
        a.candidate.serviceId.localeCompare(b.candidate.serviceId),
    );
  else if (q.sort === 'recent')
    ranked = [...ranked].sort(
      (a, b) =>
        parseInt(b.candidate.row.updated_block, 10) - parseInt(a.candidate.row.updated_block, 10) ||
        a.candidate.serviceId.localeCompare(b.candidate.serviceId),
    );
  // listings that label themselves as demo attackers never rank above a real service
  const attacker = (r: (typeof ranked)[number]) => (tagsOf(r.candidate.row).includes('demo-attacker') ? 1 : 0);
  ranked = [...ranked].sort((a, b) => attacker(a) - attacker(b));
  if (offset > ranked.length) throw new ApiError('VALIDATION_ERROR', 'cursor past the end');
  const pageItems = ranked.slice(offset, offset + limit);
  return {
    data: pageItems.map(({ candidate: c, rank, rankFactors }) => ({
      serviceId: c.serviceId,
      agentId: c.row.agent_id,
      name: c.row.name,
      title: c.row.title,
      tags: tagsOf(c.row),
      availability24h: c.availability24h,
      category: c.row.category_slug,
      priceAtomic: c.row.price_atomic,
      modes: acceptedModes(c.row.modes),
      endpoint: c.row.endpoint,
      validator: cs(c.row.required_validator),
      completionWindowS: c.row.completion_window_s,
      reviewWindowS: c.row.review_window_s,
      provider: {
        name: c.row.provider_name,
        score: c.score,
        confidence: c.confidence,
        band: band(c.score),
        flags: c.flags.map((f) => f.code),
      },
      rank,
      rankFactors,
    })),
    nextCursor: nextCursor(offset, limit, pageItems.length),
  };
}
