/**
 * apps/api app factory: requestId, pino with redaction, JSON body ≤ 256 KB, CORS, rate limits, auth,
 * routes under /v1, error envelope. `createApp(deps)` is used by server.ts and by the tests (no network listener needed).
 */
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import type { Logger } from 'pino';
import type { PublicClient } from 'viem';
import type { Db } from '@chainpe-aevum/db';
import type { NetworkConfig } from '@chainpe-aevum/shared';
import { authenticate, principal, type AuthDeps } from './auth/index.ts';
import type { ApiEnv } from './config.ts';
import { ApiError, errorHandler } from './errors.ts';
import { createLogger } from './logger.ts';
import { RateLimiter, rateLimit } from './rateLimit.ts';
import { agentRoutes } from './routes/agents.ts';
import { authRoutes } from './routes/auth.ts';
import { evidenceRoutes } from './routes/evidence.ts';
import { healthRoutes } from './routes/health.ts';
import { paymentRoutes } from './routes/payments.ts';
import { requestRoutes } from './routes/requests.ts';
import { disputeRoutes } from './routes/disputes.ts';
import { serviceRoutes } from './routes/services.ts';
import { policyRoutes } from './routes/policies.ts';
import { reputationRoutes } from './routes/reputation.ts';
import { trustRoutes } from './routes/trust.ts';
import { statsRoutes } from './routes/stats.ts';
import { x402Routes } from './routes/x402.ts';

export interface AppDeps {
  db: Db;
  cfg: NetworkConfig;
  client: PublicClient;
  env: Pick<
    ApiEnv,
    | 'PUBLIC_BASE_URL'
    | 'SIWE_DOMAIN'
    | 'CORS_ORIGINS'
    | 'SESSION_SECRET'
    | 'RATE_LIMIT_PUBLIC_PER_MIN'
    | 'PAYMENTS_DISABLED'
    | 'INDEXER_MAX_LAG_BLOCKS'
  > &
    Partial<
      Pick<
        ApiEnv,
        | 'TRUST_NEUTRAL_FUNDERS'
        | 'TRUST_SHARED_HOST_SUFFIXES'
        | 'TRUST_VALIDATORS'
        | 'X402_SETTLE_WAIT_S'
        | 'X402_DAILY_SETTLEMENTS'
        | 'X402_DAILY_PER_PAYER'
        | 'X402_DAILY_PER_PAYEE'
        | 'X402_ENABLED'
      >
    >;
  logger?: Logger;
  now?: () => Date;
}

export interface Ctx extends AppDeps {
  auth: AuthDeps;
  log: Logger;
  now: () => Date;
  /** head − slowest indexer cursor, in blocks */
  indexerLag: () => Promise<number>;
  indexerStatus: () => Promise<{ head: number; cursor: number | null; lagBlocks: number }>;
}

/** Wrap an async handler so rejections reach the error handler. */
export const h =
  (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response, next: NextFunction) => {
    fn(req, res).catch(next);
  };

export function createApp(deps: AppDeps): Express {
  const log = deps.logger ?? createLogger();
  const now = deps.now ?? (() => new Date());
  const indexerStatus = async () => {
    const head = parseInt((await deps.client.getBlockNumber({ cacheTime: 0 })).toString(), 10);
    const r = (
      await deps.db.execute(
        sql`SELECT min(last_block)::text AS c FROM indexer_cursors WHERE chain_id = ${deps.cfg.chainId}`,
      )
    ).rows[0] as { c: string | null };
    const cursor = r.c === null ? null : parseInt(r.c, 10);
    return { head, cursor, lagBlocks: cursor === null ? head : Math.max(0, head - cursor) };
  };
  const indexerLag = async () => (await indexerStatus()).lagBlocks;
  const auth: AuthDeps = {
    db: deps.db,
    client: deps.client,
    chainId: deps.cfg.chainId,
    domain: deps.env.SIWE_DOMAIN,
    uri: deps.env.PUBLIC_BASE_URL,
    sessionSecret: deps.env.SESSION_SECRET,
    indexerLag,
    maxLagBlocks: parseInt(deps.env.INDEXER_MAX_LAG_BLOCKS, 10),
    now,
  };
  const ctx: Ctx = { ...deps, auth, log, now, indexerLag, indexerStatus };

  const app = express();
  app.locals.ctx = ctx; // ws/hub.ts attachWebSocket(server, app.locals.ctx)
  app.disable('x-powered-by');
  app.set('trust proxy', 'loopback');
  app.use((req, res, next) => {
    const incoming = req.headers['x-request-id'];
    const requestId = typeof incoming === 'string' && /^[\w-]{8,64}$/.test(incoming) ? incoming : randomUUID();
    res.locals.requestId = requestId;
    res.locals.log = log.child({ requestId });
    res.setHeader('X-Request-Id', requestId);
    const started = Date.now();
    res.on('finish', () =>
      (res.locals.log as Logger).info(
        { method: req.method, path: req.path, status: res.statusCode, ms: Date.now() - started },
        'request',
      ),
    );
    next();
  });
  const origins = new Set(
    deps.env.CORS_ORIGINS.split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin && origins.has(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Vary', 'Origin');
    } else if (req.method === 'GET') res.setHeader('Access-Control-Allow-Origin', '*');
    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Headers', 'content-type, authorization, idempotency-key');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE');
      return res.status(204).end();
    }
    return next();
  });
  app.use(express.json({ limit: '256kb', strict: true }));

  const v1 = express.Router();
  v1.use(authenticate(auth));
  const publicLimiter = new RateLimiter(parseInt(deps.env.RATE_LIMIT_PUBLIC_PER_MIN, 10));
  const sessionLimiter = new RateLimiter(300);
  const keyLimiter = new RateLimiter(600);
  v1.use(
    rateLimit(publicLimiter, (req, res) => (principal(res) ? null : `ip:${req.ip}`)),
    rateLimit(sessionLimiter, (_req, res) =>
      principal(res)?.kind === 'session' ? `user:${principal(res)!.userId}` : null,
    ),
    rateLimit(keyLimiter, (_req, res) =>
      principal(res)?.kind === 'apiKey' ? `key:${principal(res)!.apiKeyId}` : null,
    ),
  );
  v1.use(healthRoutes(ctx));
  v1.use(statsRoutes(ctx));
  v1.use(authRoutes(ctx));
  v1.use(agentRoutes(ctx));
  v1.use(serviceRoutes(ctx));
  v1.use(requestRoutes(ctx));
  v1.use(disputeRoutes(ctx));
  v1.use(paymentRoutes(ctx));
  v1.use(evidenceRoutes(ctx));
  v1.use(trustRoutes(ctx));
  v1.use(policyRoutes(ctx));
  v1.use(reputationRoutes(ctx));
  v1.use(x402Routes(ctx));
  v1.use((req, _res, next) => next(new ApiError('NOT_FOUND', `no route ${req.method} ${req.path}`)));
  app.use('/v1', v1);
  app.use((req, _res, next) => next(new ApiError('NOT_FOUND', `no route ${req.method} ${req.path}`)));
  app.use(errorHandler);
  return app;
}
