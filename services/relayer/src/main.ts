/**
 * Relayer process: env → getNetwork → assertChain → DB → loop (NOTIFY relayer_intents + RELAYER_POLL_MS poll; keeper every
 * KEEPER_INTERVAL_S). No HTTP API (health is the relayer_state heartbeat read by the API).
 */
import pg from 'pg';
import { createPublicClient, http, parseEther, type PublicClient } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { createDb, migrate } from '@chainpe-aevum/db';
import { assertChain, getNetwork, toViemChain } from '@chainpe-aevum/shared';
import { loadEnv } from './config.ts';
import { runKeeper } from './keeper.ts';
import { Relayer } from './relayer.ts';

const env = loadEnv();
const cfg = getNetwork(env.CHAINPE_NETWORK, { require: ['chainPePayment', 'agentPaymentEscrow'] });
const client = createPublicClient({
  chain: toViemChain(cfg),
  transport: http(cfg.rpcUrl),
  cacheTime: 0,
}) as PublicClient;
await assertChain(cfg, client);
const db = createDb(env.DATABASE_URL);
await migrate(db);
const log = {
  info: (o: Record<string, unknown>, m?: string) => console.log(JSON.stringify({ level: 'info', msg: m, ...o })),
  warn: (o: Record<string, unknown>, m?: string) => console.warn(JSON.stringify({ level: 'warn', msg: m, ...o })),
  error: (o: Record<string, unknown>, m?: string) => console.error(JSON.stringify({ level: 'error', msg: m, ...o })),
};
const relayer = new Relayer({
  db,
  cfg,
  client,
  account: privateKeyToAccount(env.RELAYER_PRIVATE_KEY as `0x${string}`),
  txType: env.RELAYER_TX_TYPE,
  stuckAfterMs: parseInt(env.RELAYER_STUCK_S, 10) * 1000,
  alertGasWei: parseEther(env.RELAYER_MIN_GAS_BALANCE),
  x402: env.X402_ENABLED === '1',
  logger: log,
});
log.info(
  { network: cfg.id, relayer: relayer.account.address, txType: relayer.txType, x402: relayer.x402 },
  'relayer ready',
);
const listener = new pg.Client({ connectionString: env.DATABASE_URL });
await listener.connect();
let wake: (() => void) | null = null;
listener.on('notification', () => wake?.());
await listener.query('LISTEN relayer_intents');
let lastKeeper = 0;
let stop = false;
process.on('SIGTERM', () => (stop = true));
process.on('SIGINT', () => (stop = true));
while (!stop) {
  try {
    await relayer.processOnce();
    if (Date.now() - lastKeeper > parseInt(env.KEEPER_INTERVAL_S, 10) * 1000) {
      lastKeeper = Date.now();
      await runKeeper(relayer);
    }
  } catch (e) {
    log.error({ err: e instanceof Error ? e.message.split('\n')[0] : String(e) }, 'relayer pass failed; retrying');
  }
  await new Promise<void>((r) => {
    wake = r;
    setTimeout(r, parseInt(env.RELAYER_POLL_MS, 10));
  });
}
await listener.end();
await db.$client.end();
