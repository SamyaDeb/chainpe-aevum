/** GET /stats: public counts for the landing page, from the indexed tables; cached 30 s. */
import { sql } from 'drizzle-orm';
import { Router } from 'express';
import { h, type Ctx } from '../app.ts';
import { usesChainPe } from './agents.ts';

export function statsRoutes(ctx: Ctx): Router {
  const r = Router();
  let cache: { at: number; body: Record<string, unknown> } | null = null;
  r.get(
    '/stats',
    h(async (_req, res) => {
      const t = ctx.now().getTime();
      if (cache && t - cache.at < 30_000) return res.json(cache.body);
      const c = ctx.cfg.chainId;
      const one = async <T>(q: ReturnType<typeof sql>) => (await ctx.db.execute(q)).rows[0] as T;
      const [p, a, s, tc, latest, ix] = await Promise.all([
        one<{ n: string; vol: string | null; payers: string }>(
          sql`SELECT count(*)::text AS n, sum(amount_atomic)::text AS vol, count(DISTINCT payer)::text AS payers
              FROM payments WHERE chain_id = ${c} AND finality IN ('confirmed','verified')`,
        ),
        one<{ n: string }>(
          sql`SELECT count(*)::text AS n FROM agents a WHERE a.chain_id = ${c}
              ${ctx.cfg.contracts.identityShared ? sql`AND ${usesChainPe}` : sql``}`,
        ),
        one<{ n: string }>(
          sql`SELECT count(*)::text AS n FROM agent_services WHERE chain_id = ${c} AND active AND metadata_valid`,
        ),
        one<{ n: string }>(sql`SELECT count(*)::text AS n FROM trust_commitments WHERE chain_id = ${c}`),
        ctx.db.execute(
          sql`SELECT payment_id, mode, amount_atomic::text AS amount_atomic, payee_agent_id::text AS payee_agent_id, tx_hash, block_time
              FROM payments WHERE chain_id = ${c} AND finality IN ('confirmed','verified')
              ORDER BY block_number DESC NULLS LAST LIMIT 5`,
        ),
        ctx.indexerStatus().catch(() => null),
      ]);
      const body = {
        chainId: c,
        payments: { confirmed: p.n, volumeAtomic: p.vol ?? '0', payerAddresses: p.payers },
        agents: a.n,
        activeServices: s.n,
        trustScoresCommitted: tc.n,
        head: ix ? { block: ix.head, indexerLagBlocks: ix.lagBlocks } : null,
        latestPayments: latest.rows.map((x) => {
          const r = x as Record<string, unknown>;
          return {
            paymentId: r.payment_id,
            mode: r.mode,
            amountAtomic: r.amount_atomic,
            payeeAgentId: r.payee_agent_id,
            txHash: r.tx_hash,
            explorerUrl: ctx.cfg.explorerUrl ? `${ctx.cfg.explorerUrl}/tx/${String(r.tx_hash)}` : null,
            at: r.block_time,
          };
        }),
      };
      cache = { at: t, body };
      return res.json(body);
    }),
  );
  return r;
}
