/**
 * Reputation reads and counterparties (the dashboard risk screen):
 *   GET /agents/{agentId}/feedback        entries with counted / rejectionReason / responses[]
 *   GET /agents/{agentId}/reputation      counts, decay-weighted mean, histogram, per category (packages/trust-engine aggregateFeedback),
 *                                         and the on-chain cross-check (ReputationRegistry.getSummary over the counted clients)
 * GET /agents/{agentId}/counterparties pair stats per counterparty and role (agent_counterparties), computed from
 *                                         the indexed requests, payments and feedback, with the latest trust run's same-cluster flag
 */
import { sql } from 'drizzle-orm';
import { Router } from 'express';
import { z } from 'zod';
import { reputationRegistryAbi, requireContract, type Address } from '@chainpe-aevum/shared';
import { aggregateFeedback, type CountReason } from '@chainpe-aevum/trust-engine';
import { h, type Ctx } from '../app.ts';
import { band } from './agents.ts';
import { cs, nextCursor, page, parse, rows } from './util.ts';

const zAgent = z.string().regex(/^\d{1,78}$/, 'agentId must be a decimal');
const secs = (d: string | Date | null) => (d ? Math.floor(new Date(d).getTime() / 1000) : 0);
const iso = (d: string | Date | null) => (d ? new Date(d).toISOString() : null);

/** Outcomes that count as a successful job for pair stats. */
const SUCCESS = new Set(['confirmed', 'validated', 'review_timeout', 'satisfied']);
const FAILED = new Set(['unsatisfied', 'provider_cancel', 'completion_timeout', 'dispute_resolved', 'refunded']);

export function reputationRoutes(ctx: Ctx): Router {
  const r = Router();

  r.get(
    '/agents/:agentId/feedback',
    h(async (req, res) => {
      const id = parse(zAgent, String(req.params.agentId));
      const q = parse(
        z.object({
          counted: z.enum(['true', 'false']).optional(),
          tag1: z.string().max(64).optional(),
          limit: z.string().optional(),
          cursor: z.string().optional(),
        }),
        req.query,
      );
      const { limit, offset } = page(q);
      const where = [sql`f.chain_id = ${ctx.cfg.chainId}`, sql`f.agent_id = ${id}`, sql`NOT f.removed`];
      if (q.counted) where.push(sql`f.counted = ${q.counted === 'true'}`);
      if (q.tag1) where.push(sql`f.tag1 = ${q.tag1}`);
      const list = await rows<Record<string, unknown>>(
        ctx,
        sql`SELECT f.client, f.feedback_index::text, f.value::text, f.value_decimals, f.tag1, f.tag2, f.request_id, f.feedback_uri,
              f.feedback_hash, f.revoked, f.counted, f.rejection_reason, f.block_time, f.tx_hash,
              coalesce((SELECT json_agg(json_build_object('responder', x.responder, 'responseUri', x.response_uri, 'blockTime', x.block_time)
                ORDER BY x.block_number, x.log_index) FROM reputation_responses x
                WHERE x.chain_id = f.chain_id AND x.agent_id = f.agent_id AND x.client = f.client
                  AND x.feedback_index = f.feedback_index AND NOT x.removed), '[]') AS responses
            FROM reputation_feedback f WHERE ${sql.join(where, sql` AND `)}
            ORDER BY f.block_number DESC, f.log_index DESC LIMIT ${limit} OFFSET ${offset}`,
      );
      res.json({
        agentId: id,
        data: list.map((f) => ({
          client: cs(f.client as string),
          feedbackIndex: f.feedback_index,
          value: f.value,
          valueDecimals: f.value_decimals,
          tag1: f.tag1,
          tag2: f.tag2,
          requestId: f.request_id,
          feedbackUri: f.feedback_uri,
          feedbackHash: f.feedback_hash,
          revoked: f.revoked,
          counted: f.counted,
          rejectionReason: f.rejection_reason,
          blockTime: iso(f.block_time as string | null),
          txHash: f.tx_hash,
          responses: (
            f.responses as Array<{ responder: string; responseUri: string | null; blockTime: string | null }>
          ).map((x) => ({ responder: cs(x.responder), responseUri: x.responseUri, blockTime: iso(x.blockTime) })),
        })),
        nextCursor: nextCursor(offset, limit, list.length),
      });
    }),
  );

  r.get(
    '/agents/:agentId/reputation',
    h(async (req, res) => {
      const id = parse(zAgent, String(req.params.agentId));
      const list = await rows<{
        client: string;
        value: string;
        value_decimals: number;
        tag1: string | null;
        counted: boolean;
        rejection_reason: string | null;
        revoked: boolean;
        block_time: string | null;
      }>(
        ctx,
        sql`SELECT client, value::text, value_decimals, tag1, counted, rejection_reason, revoked, block_time
            FROM reputation_feedback WHERE chain_id = ${ctx.cfg.chainId} AND agent_id = ${id} AND NOT removed`,
      );
      const now = Math.floor(ctx.now().getTime() / 1000);
      const scaled = (v: string, d: number) => parseInt(v, 10) / 10 ** d; // feedback value (0..100) for display, never money
      const agg = aggregateFeedback(
        list.map((f) => ({
          tag1: f.tag1 ?? '',
          value: scaled(f.value, f.value_decimals),
          counted: f.counted,
          reason: (f.revoked ? 'REVOKED' : f.rejection_reason) as CountReason | null,
          time: secs(f.block_time),
        })),
        now,
      );
      // on-chain cross-check: getSummary over the counted clients equals the raw unweighted sum
      const counted = list.filter((f) => f.counted && !f.revoked);
      const clients = [...new Set(counted.map((f) => f.client.toLowerCase()))] as Address[];
      let onchain: { count: string; summaryValue: string; decimals: number; match: boolean } | null = null;
      if (clients.length > 0) {
        try {
          const [count, sum, dec] = (await ctx.client.readContract({
            address: requireContract(ctx.cfg, 'reputationRegistry'),
            abi: reputationRegistryAbi,
            functionName: 'getSummary',
            args: [BigInt(id), clients, '', ''],
          })) as [bigint, bigint, number];
          // the registry sums every non-revoked entry of those clients (also uncounted ones of the same client)
          const sameClients = list.filter((f) => !f.revoked && clients.includes(f.client.toLowerCase() as Address));
          const raw = sameClients.reduce((a, f) => a + BigInt(f.value), 0n);
          onchain = {
            count: count.toString(),
            summaryValue: sum.toString(),
            decimals: parseInt(String(dec), 10),
            match: count === BigInt(sameClients.length) && (parseInt(String(dec), 10) !== 0 || sum === raw),
          };
        } catch {
          onchain = null;
        }
      }
      res.json({
        agentId: id,
        total: list.length,
        counted: agg.overall.countCounted,
        rejected: agg.overall.countRejected,
        meanValue: agg.overall.meanValue,
        lastFeedbackAt: agg.overall.lastFeedbackAt ? new Date(agg.overall.lastFeedbackAt * 1000).toISOString() : null,
        histogram: agg.overall.histogram,
        byCategory: Object.fromEntries(
          Object.entries(agg.byTag).map(([k, v]) => [
            k || '(none)',
            { counted: v.countCounted, meanValue: v.meanValue, histogram: v.histogram },
          ]),
        ),
        onchain,
      });
    }),
  );

  r.get(
    '/agents/:agentId/counterparties',
    h(async (req, res) => {
      const id = parse(zAgent, String(req.params.agentId));
      const q = parse(
        z.object({ role: z.enum(['provider', 'consumer']).optional(), limit: z.string().optional() }),
        req.query,
      );
      const limit = q.limit ? Math.min(100, Math.max(1, parseInt(q.limit, 10) || 50)) : 50;
      // role is this agent's role in the pair: provider = the counterparty paid it, consumer = it paid the counterparty
      const pairs = await rows<{
        counterparty: string;
        role: 'provider' | 'consumer';
        outcome: string | null;
        amount: string;
        at: string | null;
      }>(
        ctx,
        sql`SELECT CASE WHEN r.provider_agent_id = ${id} THEN r.consumer_agent_id ELSE r.provider_agent_id END::text AS counterparty,
              CASE WHEN r.provider_agent_id = ${id} THEN 'provider' ELSE 'consumer' END AS role,
              r.outcome, coalesce(r.amount_atomic, 0)::text AS amount, coalesce(p.block_time, r.updated_at) AS at
            FROM service_requests r JOIN payments p ON p.chain_id = r.chain_id AND p.payment_id = r.payment_id AND NOT p.removed
            WHERE r.chain_id = ${ctx.cfg.chainId} AND (r.provider_agent_id = ${id} OR r.consumer_agent_id = ${id})
              AND r.consumer_agent_id IS NOT NULL AND r.provider_agent_id <> r.consumer_agent_id`,
      );
      const feedback = await rows<{ counterparty: string; avg: string | null }>(
        ctx,
        sql`SELECT r.consumer_agent_id::text AS counterparty, avg(f.value / power(10, f.value_decimals))::text AS avg
            FROM reputation_feedback f
            -- one request per feedback (several payers may share a requestId): the one paid to this agent by this client
            JOIN LATERAL (
              SELECT r.consumer_agent_id FROM service_requests r
              LEFT JOIN payments p ON p.chain_id = r.chain_id AND p.payment_id = r.payment_id
              WHERE r.chain_id = f.chain_id AND r.request_id = f.request_id AND r.provider_agent_id = f.agent_id
                AND (r.payer = f.client OR p.session_key = f.client OR EXISTS (SELECT 1 FROM agents a WHERE a.chain_id = r.chain_id
                  AND a.agent_id = r.consumer_agent_id AND (a.agent_wallet = f.client OR a.owner = f.client)))
              ORDER BY p.block_number NULLS LAST LIMIT 1
            ) r ON true
            WHERE f.chain_id = ${ctx.cfg.chainId} AND f.agent_id = ${id} AND NOT f.removed AND NOT f.revoked
              AND r.consumer_agent_id IS NOT NULL
            GROUP BY 1`,
      );
      const cluster = await rows<{ agent_id: string }>(
        ctx,
        sql`SELECT c2.agent_id::text FROM agent_clusters c1
            JOIN agent_clusters c2 ON c2.chain_id = c1.chain_id AND c2.run_id = c1.run_id AND c2.cluster_id = c1.cluster_id
            WHERE c1.chain_id = ${ctx.cfg.chainId} AND c1.agent_id = ${id} AND c2.agent_id <> ${id}
              AND c1.run_id = (SELECT c.run_id FROM agent_clusters c JOIN trust_runs t ON t.run_id = c.run_id
                WHERE c.chain_id = ${ctx.cfg.chainId} ORDER BY t.started_at DESC LIMIT 1)`,
      );
      const sameCluster = new Set(cluster.map((c) => c.agent_id));
      const fb = new Map(feedback.map((f) => [f.counterparty, f.avg]));
      const stats = new Map<
        string,
        {
          counterpartyAgentId: string;
          role: 'provider' | 'consumer';
          jobsTotal: number;
          jobsSuccess: number;
          jobsFailed: number;
          amountTotalAtomic: bigint;
          firstAt: number | null;
          lastAt: number | null;
        }
      >();
      for (const p of pairs) {
        if (q.role && p.role !== q.role) continue;
        const k = `${p.counterparty}:${p.role}`;
        const s = stats.get(k) ?? {
          counterpartyAgentId: p.counterparty,
          role: p.role,
          jobsTotal: 0,
          jobsSuccess: 0,
          jobsFailed: 0,
          amountTotalAtomic: 0n,
          firstAt: null,
          lastAt: null,
        };
        s.jobsTotal++;
        if (p.outcome && SUCCESS.has(p.outcome)) s.jobsSuccess++;
        if (p.outcome && FAILED.has(p.outcome)) s.jobsFailed++;
        s.amountTotalAtomic += BigInt(p.amount);
        const t = p.at ? new Date(p.at).getTime() : null;
        if (t !== null) {
          s.firstAt = s.firstAt === null ? t : Math.min(s.firstAt, t);
          s.lastAt = s.lastAt === null ? t : Math.max(s.lastAt, t);
        }
        stats.set(k, s);
      }
      const top = [...stats.values()]
        .sort((a, b) => b.jobsTotal - a.jobsTotal || (a.counterpartyAgentId < b.counterpartyAgentId ? -1 : 1))
        .slice(0, limit);
      // the counterparties' current trust (risk graph colours nodes by band)
      const ids = [...new Set(top.map((s) => s.counterpartyAgentId))];
      const scores = ids.length
        ? await rows<{ agent_id: string; score: number }>(
            ctx,
            sql`SELECT DISTINCT ON (agent_id) agent_id::text, score FROM trust_scores
                WHERE chain_id = ${ctx.cfg.chainId} AND agent_id IN (${sql.join(
                  ids.map((x) => sql`${x}::numeric`),
                  sql`, `,
                )}) ORDER BY agent_id, model_version DESC`,
          )
        : [];
      const scoreOf = new Map(scores.map((x) => [x.agent_id, x.score]));
      const data = top.map((s) => ({
        ...s,
        amountTotalAtomic: s.amountTotalAtomic.toString(),
        firstAt: s.firstAt === null ? null : new Date(s.firstAt).toISOString(),
        lastAt: s.lastAt === null ? null : new Date(s.lastAt).toISOString(),
        sameCluster: sameCluster.has(s.counterpartyAgentId),
        // average rating this counterparty gave the agent (provider role only)
        feedbackGivenAvg: s.role === 'provider' ? (fb.get(s.counterpartyAgentId) ?? null) : null,
        score: scoreOf.get(s.counterpartyAgentId) ?? null,
        band: band(scoreOf.get(s.counterpartyAgentId) ?? null),
      }));
      res.json({ agentId: id, data });
    }),
  );

  return r;
}
