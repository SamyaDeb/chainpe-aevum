/**
 * API process: env (zod) → getNetwork → assertChain → DB (+ migrations) → listen.
 * The API holds no private key and cannot move funds.
 */
import { createPublicClient, http, type PublicClient } from 'viem';
import { createDb, migrate } from '@chainpe-aevum/db';
import { assertChain, getNetwork, toViemChain } from '@chainpe-aevum/shared';
import { createApp, type Ctx } from './app.ts';
import { attachWebSocket } from './ws/hub.ts';
import { loadEnv } from './config.ts';
import { createLogger } from './logger.ts';

const env = loadEnv();
const log = createLogger(env.LOG_LEVEL);
const cfg = getNetwork(env.CHAINPE_NETWORK, {
  require: ['identityRegistry', 'serviceRegistry', 'chainPePayment', 'agentPaymentEscrow'],
});
const client = createPublicClient({
  chain: toViemChain(cfg),
  transport: http(cfg.rpcUrl),
  cacheTime: 0,
}) as PublicClient;
await assertChain(cfg, client);
const db = createDb(env.DATABASE_URL);
await migrate(db);
const app = createApp({ db, cfg, client, env, logger: log });
const server = app.listen(parseInt(env.PORT, 10), () => log.info({ port: env.PORT, network: cfg.id }, 'api listening'));
await attachWebSocket(server, app.locals.ctx as Ctx); // /v1/ws
