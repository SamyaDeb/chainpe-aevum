/**
 * services/indexer entrypoint.
 *   tsx src/main.ts start              loop forever (POLL_MS), finality promotion, NOTIFY 'chainpe_events'
 *   tsx src/main.ts backfill           index up to the head once and exit (parallel fetch when > 10,000 blocks behind)
 *   tsx src/main.ts rebuild --from <n> mark events ≥ n removed, rebuild projections, re-index from n
 *   tsx src/main.ts workers            run the fetch workers (registration, metadata, evidence, funding.backfill) and probes
 * Startup: env (zod) → getNetwork → assertChain → DB → start.
 */
import { createPublicClient, http, type PublicClient } from 'viem';
import { createDb, migrate } from '@chainpe-aevum/db';
import { assertChain, getNetwork, toViemChain } from '@chainpe-aevum/shared';
import { loadEnv } from './config.ts';
import { consoleLogger, Indexer, ReorgTooDeep } from './indexer.ts';
import { runWorkers } from './workers.ts';

async function main(): Promise<number> {
  const env = loadEnv();
  const cmd = process.argv[2] ?? 'start';
  const cfg = getNetwork(env.CHAINPE_NETWORK, { require: ['identityRegistry', 'serviceRegistry'] });
  const client = createPublicClient({
    chain: toViemChain(cfg),
    transport: http(cfg.rpcUrl),
    cacheTime: 0,
  }) as PublicClient;
  await assertChain(cfg, client);
  const db = createDb(env.DATABASE_URL);
  await migrate(db);
  const idx = new Indexer({
    db,
    client,
    cfg,
    confirmations: env.CHAINPE_CONFIRMATIONS ? parseInt(env.CHAINPE_CONFIRMATIONS, 10) : cfg.confirmations,
    chunk: parseInt(env.INDEXER_CHUNK, 10),
    ...(env.INDEXER_START_BLOCK ? { startBlock: parseInt(env.INDEXER_START_BLOCK, 10) } : {}),
  });
  consoleLogger.info(
    { network: cfg.id, streams: idx.streams.map((s) => s.name), skipped: idx.skipped },
    'indexer ready',
  );
  if (cmd === 'backfill') {
    await idx.tick();
    return 0;
  }
  if (cmd === 'rebuild') {
    const i = process.argv.indexOf('--from');
    if (i < 0 || !/^\d+$/.test(process.argv[i + 1] ?? '')) throw new Error('usage: rebuild --from <block>');
    await idx.rebuildFrom(parseInt(process.argv[i + 1]!, 10));
    await idx.tick();
    return 0;
  }
  if (cmd === 'workers') {
    await runWorkers({
      db,
      cfg,
      client,
      probeIntervalS: parseInt(env.PROBE_INTERVAL_S, 10),
      ...(env.PUBLIC_BASE_URL ? { storeBaseUrl: env.PUBLIC_BASE_URL } : {}),
    });
    return 0;
  }
  const poll = parseInt(env.INDEXER_POLL_MS, 10);
  let stop = false;
  process.on('SIGTERM', () => (stop = true));
  process.on('SIGINT', () => (stop = true));
  let lastVerified = 0;
  while (!stop) {
    try {
      await idx.tick();
      if (Date.now() - lastVerified > 60_000) {
        lastVerified = Date.now();
        await idx
          .promoteVerified()
          .catch((e: unknown) =>
            consoleLogger.warn(
              { err: e instanceof Error ? e.message : String(e) },
              'verified finality check failed (optional)',
            ),
          );
      }
    } catch (e) {
      if (e instanceof ReorgTooDeep) consoleLogger.error({ alert: 'reorg_too_deep', stream: e.stream }, e.message);
      else {
        idx.metrics.rpcErrors++;
        consoleLogger.error({ err: e instanceof Error ? e.message : String(e) }, 'tick failed; retrying');
      }
    }
    await new Promise((r) => setTimeout(r, poll));
  }
  await db.$client.end();
  return 0;
}

main().then(
  (c) => (process.exitCode = c),
  (e: unknown) => {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  },
);
