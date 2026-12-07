/** GET /health, GET /network. */
import { sql } from 'drizzle-orm';
import { Router } from 'express';
import { formatEther } from 'viem';
import { h, type Ctx } from '../app.ts';
import { cs } from './util.ts';

export function healthRoutes(ctx: Ctx): Router {
  const r = Router();
  r.get(
    '/health',
    h(async (_req, res) => {
      const db = await ctx.db.execute(sql`SELECT 1`).then(
        () => true,
        () => false,
      );
      let rpc: { chainId: number | null; block: number | null; lagS: number | null } = {
        chainId: null,
        block: null,
        lagS: null,
      };
      let indexer: { block: number | null; lagBlocks: number | null } = { block: null, lagBlocks: null };
      try {
        const [chainId, blk] = await Promise.all([
          ctx.client.getChainId(),
          ctx.client.getBlock({ blockTag: 'latest' }),
        ]);
        const t = parseInt(blk.timestamp.toString(), 10);
        rpc = {
          chainId,
          block: parseInt(blk.number!.toString(), 10),
          lagS: Math.max(0, Math.floor(ctx.now().getTime() / 1000) - t),
        };
        if (db) {
          const s = await ctx.indexerStatus();
          indexer = { block: s.cursor, lagBlocks: s.lagBlocks };
        }
      } catch {
        // rpc stays null: /health goes red
      }
      const rel = db
        ? ((
            await ctx.db.execute(sql`
              SELECT gas_balance::text AS gas, queue_depth, paused, pause_reason, heartbeat_at FROM relayer_state
              WHERE chain_id = ${ctx.cfg.chainId} ORDER BY heartbeat_at DESC LIMIT 1`)
          ).rows[0] as
            { gas: string | null; queue_depth: number; paused: boolean; pause_reason: string | null } | undefined)
        : undefined;
      // trust worker's last run: newest score write (event, graph job, decay sweep) or finished graph run; null = never ran
      const trustRow = db
        ? ((
            await ctx.db.execute(sql`
              SELECT GREATEST(
                (SELECT max(computed_at) FROM trust_scores WHERE chain_id = ${ctx.cfg.chainId}),
                (SELECT max(finished_at) FROM trust_runs)
              ) AS last_run`)
          ).rows[0] as { last_run: Date | string | null } | undefined)
        : undefined;
      const lastRun = trustRow?.last_run ? new Date(trustRow.last_run).toISOString() : null;
      const maxLag = parseInt(ctx.env.INDEXER_MAX_LAG_BLOCKS, 10);
      const ok = db && rpc.chainId === ctx.cfg.chainId && indexer.lagBlocks !== null && indexer.lagBlocks <= maxLag;
      res.status(ok ? 200 : 503).json({
        ok,
        db,
        rpc,
        indexer: { ...indexer, maxLagBlocks: maxLag },
        relayer: rel
          ? {
              gasBalance: rel.gas ? formatEther(BigInt(rel.gas)) : null,
              queue: rel.queue_depth,
              paused: rel.paused,
              pauseReason: rel.pause_reason,
            }
          : null,
        trust: { lastRun },
      });
    }),
  );
  r.get('/network', (_req, res) => {
    const c = ctx.cfg;
    const t = c.paymentTokens[0]!;
    const contracts = Object.fromEntries(
      Object.entries(c.contracts)
        .filter(([k, v]) => typeof v === 'string' && !['deployedAtBlock'].includes(k))
        .map(([k, v]) => [k, cs(v as string)]),
    );
    res.json({
      id: c.id,
      displayName: c.displayName,
      chainId: c.chainId,
      caip2: c.caip2,
      rpcUrl: c.rpcUrl,
      explorerUrl: c.explorerUrl,
      faucetUrl: c.faucetUrl,
      confirmations: c.confirmations,
      token: { symbol: t.symbol, address: cs(t.address), decimals: t.decimals, eip712: t.eip712 },
      contracts,
      deployedAtBlock: c.contracts.deployedAtBlock ?? null,
      erc8004Canonical: c.contracts.erc8004Canonical,
      identityShared: c.contracts.identityShared === true,
      // explorer verification records from contracts/deployments/<id>.json `verified` (name → URL); absent = not recorded
      verified: c.contracts.verified ?? {},
    });
  });
  return r;
}
