/**
 * x402 v2 facilitator and discovery. Public: the payment authorises itself. Protocol outcomes (an invalid
 * payment, a failed settlement) are HTTP 200 with `isValid: false` / `success: false`, as the x402 facilitator interface defines;
 * malformed requests, limits and outages use the API's error envelope.
 */
import { sql } from 'drizzle-orm';
import { Router, type Request, type RequestHandler, type Response } from 'express';
import { z } from 'zod';
import {
  X402Error,
  X402_VERSION,
  paymentToken,
  x402Requirements,
  type Address,
  type Hex32,
} from '@chainpe-aevum/shared';
import { h, type Ctx } from '../app.ts';
import { principal } from '../auth/index.ts';
import { parseSettleBody, settleX402, verifyX402 } from '../domain/x402.ts';
import { ApiError } from '../errors.ts';
import { RateLimiter, ipBucket, rateLimit } from '../rateLimit.ts';
import { cs, parse, rows, zAddress } from './util.ts';

// not strict: standard clients may add fields; everything ChainPe relies on is parsed strictly in shared/x402.ts
const Body = z.object({
  x402Version: z.literal(X402_VERSION),
  paymentPayload: z.record(z.string(), z.unknown()),
  paymentRequirements: z.record(z.string(), z.unknown()),
});

export function x402Routes(ctx: Ctx): Router {
  const r = Router();
  // each call costs several RPC reads
  const perMin = Math.ceil(parseInt(ctx.env.RATE_LIMIT_PUBLIC_PER_MIN, 10) / 2);
  const payers = new RateLimiter(10);
  // an account is free to make: the address limit always applies, and an account has one bucket however many API keys it creates
  const limit: RequestHandler[] = [
    (_req, res, next) => {
      res.locals.x402Start = Date.now();
      next();
    },
    rateLimit(new RateLimiter(perMin), (req: Request) => `ip:${ipBucket(req.ip ?? '')}`),
    rateLimit(new RateLimiter(perMin), (_req: Request, res: Response) =>
      principal(res) ? `user:${principal(res)!.userId}` : null,
    ),
  ];

  // kill switch: without X402_ENABLED=1 there is no x402 surface at all, and provider proxies stop offering it
  r.use('/x402', (_req, _res, next) =>
    next(ctx.env.X402_ENABLED === '1' ? undefined : new ApiError('X402_DISABLED', 'x402 payments are switched off')),
  );

  r.get(
    '/x402/supported',
    h(async (_req, res) => {
      const rel = await rows<{ address: string }>(
        ctx,
        sql`SELECT address FROM relayer_state WHERE chain_id = ${ctx.cfg.chainId} AND heartbeat_at > now() - interval '2 minutes'`,
      );
      res.json({
        kinds: [{ x402Version: X402_VERSION, scheme: 'exact', network: ctx.cfg.caip2 }],
        extensions: [],
        signers: { 'eip155:*': rel.map((x) => cs(x.address)) },
      });
    }),
  );

  r.get(
    '/x402/resources',
    h(async (req, res) => {
      const q = parse(
        z.object({
          type: z.string().optional(),
          scheme: z.string().optional(),
          network: z.string().optional(),
          payTo: zAddress.optional(),
          limit: z.coerce.number().int().min(1).max(100).default(20),
          offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
        }),
        req.query,
      );
      const none =
        (q.type ?? 'http') !== 'http' ||
        (q.scheme ?? 'exact') !== 'exact' ||
        (q.network ?? ctx.cfg.caip2) !== ctx.cfg.caip2;
      const token = paymentToken(ctx.cfg).address;
      const list = none
        ? []
        : await rows<{
            service_id: string;
            agent_id: string;
            name: string;
            category_slug: string | null;
            pay_to: string;
            price: string;
            endpoint: string;
            updated_at: string | null;
            total: number;
          }>(
            ctx,
            // the same listings the market shows (active, valid metadata), direct mode only
            sql`SELECT s.service_id, s.agent_id::text, s.name, s.category_slug, s.pay_to, s.price_atomic::text AS price, s.endpoint,
                  (SELECT e.block_time FROM indexed_events e WHERE e.chain_id = s.chain_id AND e.block_number = s.updated_block LIMIT 1) AS updated_at,
                  (count(*) OVER ())::int AS total
                FROM agent_services s
                WHERE s.chain_id = ${ctx.cfg.chainId} AND s.active AND s.metadata_valid AND (s.modes & 1) = 1
                  AND s.token = ${token.toLowerCase()} ${q.payTo ? sql`AND s.pay_to = ${q.payTo.toLowerCase()}` : sql``}
                ORDER BY s.published_block DESC, s.service_id LIMIT ${q.limit} OFFSET ${q.offset}`,
          );
      res.json({
        x402Version: X402_VERSION,
        items: list.map((s) => ({
          resource: s.endpoint,
          type: 'http',
          x402Version: X402_VERSION,
          accepts: [
            x402Requirements(ctx.cfg, s.service_id as Hex32, {
              payTo: s.pay_to as Address,
              token,
              price: BigInt(s.price),
              modes: 1,
              active: true,
            }),
          ],
          lastUpdated: new Date(s.updated_at ?? 0).toISOString(),
          metadata: { serviceId: s.service_id, agentId: s.agent_id, name: s.name, category: s.category_slug },
        })),
        pagination: { limit: q.limit, offset: q.offset, total: list[0]?.total ?? 0 },
      });
    }),
  );

  r.post(
    '/x402/verify',
    ...limit,
    h(async (req, res) => {
      const b = parse(Body, req.body);
      try {
        res.json(await verifyX402(ctx, b));
      } catch (e) {
        if (!(e instanceof X402Error)) throw e;
        res.json({ isValid: false, invalidReason: e.reason, invalidMessage: e.message });
      }
    }),
  );

  r.post(
    '/x402/settle',
    ...limit,
    h(async (req, res) => {
      if (ctx.env.PAYMENTS_DISABLED === '1')
        throw new ApiError('PAYMENTS_DISABLED', 'payments are disabled by the operator');
      const b = parse(Body, req.body);
      try {
        const p = await parseSettleBody(ctx, b);
        // counted after the signature check, so nobody can use up another payer's limit
        if (!payers.hit(p.authorization.from).ok)
          throw new ApiError('RATE_LIMITED', `more than ${payers.limit} settlements per minute for this payer`);
        const deadline = (res.locals.x402Start as number) + parseInt(ctx.env.X402_SETTLE_WAIT_S ?? '25', 10) * 1000;
        const out = await settleX402(ctx, p, deadline);
        res.locals.log?.info({ x402: out.success ? 'settled' : out.errorReason, tx: out.transaction }, 'x402 settle');
        res.json(out);
      } catch (e) {
        if (!(e instanceof X402Error)) throw e;
        res.json({
          success: false,
          errorReason: e.reason,
          errorMessage: e.message,
          transaction: '',
          network: ctx.cfg.caip2,
        });
      }
    }),
  );
  return r;
}
