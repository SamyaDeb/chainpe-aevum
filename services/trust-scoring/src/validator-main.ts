/**
 * Validator process (`npm run validator -w @chainpe-aevum/trust-scoring`): env → getNetwork → assertChain → DB →
 * separate-key check → loop: tick every VALIDATOR_POLL_MS, woken early by a confirmed indexer NOTIFY.
 */
import pg from 'pg';
import { createPublicClient, createWalletClient, http, type PublicClient } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { createDb, migrate } from '@chainpe-aevum/db';
import { assertChain, getNetwork, toViemChain } from '@chainpe-aevum/shared';
import { loadValidatorEnv } from './config.ts';
import { ValidatorService } from './validator.ts';
import { confirmedEvents } from './worker.ts';

const env = loadValidatorEnv();
const cfg = getNetwork(env.CHAINPE_NETWORK, { require: ['validationRegistry', 'agentPaymentEscrow'] });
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
const account = privateKeyToAccount(env.VALIDATOR_PRIVATE_KEY as `0x${string}`);
const validator = new ValidatorService({
  db,
  cfg,
  publicClient: client,
  wallet: createWalletClient({ account, chain, transport: http(cfg.rpcUrl) }),
  reportBaseUrl: env.VALIDATOR_REPORT_BASE_URL,
  logger: log,
  maxAttempts: parseInt(env.VALIDATOR_MAX_ATTEMPTS, 10),
});
await validator.assertSeparateKey();
log.info({ validator: account.address }, 'validator on');

const listener = new pg.Client({ connectionString: env.DATABASE_URL });
await listener.connect();
let wake: (() => void) | null = null;
listener.on('notification', (n) => {
  if (confirmedEvents(n.payload ?? '').length > 0) wake?.();
});
await listener.query('LISTEN chainpe_events');
let stop = false;
process.on('SIGTERM', () => (stop = true));
process.on('SIGINT', () => (stop = true));
while (!stop) {
  try {
    await validator.tick();
  } catch (e) {
    log.error({ err: e instanceof Error ? e.message.split('\n')[0] : String(e) }, 'validator pass failed; retrying');
  }
  await new Promise<void>((r) => {
    wake = r;
    setTimeout(r, parseInt(env.VALIDATOR_POLL_MS, 10));
  });
}
await listener.end();
await db.$client.end();
