/**
 * Trust-scoring process: env → getNetwork → assertChain → DB → model guard → cold full recompute → loop:
 *   LISTEN chainpe_events (confirmed only) → debounce → recompute; graph job / decay sweep on schedule; publisher tick
 *   (only with SCORER_PRIVATE_KEY); divergence monitor after each commit cycle.
 */
import pg from 'pg';
import { createPublicClient, createWalletClient, http, type PublicClient } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { createDb, migrate } from '@chainpe-aevum/db';
import { assertChain, getNetwork, requireContract, toViemChain } from '@chainpe-aevum/shared';
import { loadEnv, trustConfig } from './config.ts';
import { CommitPublisher } from './publisher.ts';
import { confirmedEvents, selectModel, TrustWorker } from './worker.ts';

const env = loadEnv();
const cfg = getNetwork(env.CHAINPE_NETWORK, { require: ['trustScoreRegistry'] });
const chain = toViemChain(cfg);
const client = createPublicClient({ chain, transport: http(cfg.rpcUrl), cacheTime: 0 }) as PublicClient;
await assertChain(cfg, client);
const db = createDb(env.DATABASE_URL);
await migrate(db);
const log = {
  info: (o: Record<string, unknown>, m?: string) => console.log(JSON.stringify({ level: 'info', msg: m, ...o })),
  warn: (o: Record<string, unknown>, m?: string) => console.warn(JSON.stringify({ level: 'warn', msg: m, ...o })),
  error: (o: Record<string, unknown>, m?: string) => console.error(JSON.stringify({ level: 'error', msg: m, ...o })),
};
// v2 once it is registered on-chain (DeployChainPe registers it with TRUST_MODEL_V2_SPEC_HASH), else v1
const { spec } = await selectModel(db, cfg.chainId, {
  ...(env.TRUST_MODEL_VERSION ? { pin: parseInt(env.TRUST_MODEL_VERSION, 10) } : {}),
  logger: log,
});
const worker = new TrustWorker({
  db,
  chainId: cfg.chainId,
  spec,
  trust: trustConfig(env, { neutralFunders: cfg.infra.faucets ?? [] }),
  logger: log,
  debounceMs: parseInt(env.TRUST_DEBOUNCE_MS, 10),
  graphIntervalMs: parseInt(env.TRUST_GRAPH_INTERVAL_S, 10) * 1000,
});
const guard = await worker.guardModel();
let publisher: CommitPublisher | null = null;
if (env.SCORER_PRIVATE_KEY) {
  const account = privateKeyToAccount(env.SCORER_PRIVATE_KEY as `0x${string}`);
  publisher = new CommitPublisher({
    db,
    chainId: cfg.chainId,
    registry: requireContract(cfg, 'trustScoreRegistry'),
    publicClient: client,
    wallet: createWalletClient({ account, chain, transport: http(cfg.rpcUrl) }),
    logger: log,
    cadenceMs: parseInt(env.TRUST_COMMIT_CADENCE_S, 10) * 1000,
    minTxIntervalMs: parseInt(env.TRUST_COMMIT_MIN_TX_INTERVAL_S, 10) * 1000,
  });
  log.info({ scorer: account.address }, 'commit publisher on');
} else log.warn({}, 'SCORER_PRIVATE_KEY unset: scoring only, no on-chain commits');
await worker.recompute(undefined, {
  reason: guard.staleVersions.length ? 'model_version_change' : 'startup',
  persistGraph: true,
});
worker.markSwept();

const listener = new pg.Client({ connectionString: env.DATABASE_URL });
await listener.connect();
let wake: (() => void) | null = null;
listener.on('notification', (n) => {
  const evs = confirmedEvents(n.payload ?? '');
  if (evs.length === 0) return;
  void worker.agentsForEvents(evs).then((ids) => {
    worker.touch(ids);
    wake?.();
  });
});
await listener.query('LISTEN chainpe_events');
let stop = false;
process.on('SIGTERM', () => (stop = true));
process.on('SIGINT', () => (stop = true));
while (!stop) {
  try {
    const due = worker.due();
    if (due.length > 0) await worker.recompute(due, { reason: 'event' });
    await worker.scheduled();
    if (publisher && (await publisher.tick())?.sent) await publisher.divergence();
  } catch (e) {
    log.error({ err: e instanceof Error ? e.message.split('\n')[0] : String(e) }, 'trust pass failed; retrying');
  }
  await new Promise<void>((r) => {
    wake = r;
    setTimeout(r, 500);
  });
}
await listener.end();
await db.$client.end();
