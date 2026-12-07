/** Shared route helpers: zod parsing (unknown fields rejected), Idempotency-Key, address formatting, row access. */
import { createHash } from 'node:crypto';
import { sql, type SQL } from 'drizzle-orm';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { getAddress } from 'viem';
import { z } from 'zod';
import { principal } from '../auth/index.ts';
import type { Ctx } from '../app.ts';
import { ApiError } from '../errors.ts';

export const zAddress = z.string().regex(/^0x[0-9a-fA-F]{40}$/, 'must be a 0x address');
export const zBytes32 = z.string().regex(/^0x[0-9a-fA-F]{64}$/, 'must be 0x + 64 hex');
export const zDecimal = z.string().regex(/^\d{1,78}$/, 'must be a decimal string');
export const zHex = z.string().regex(/^0x[0-9a-fA-F]*$/);

export function parse<T extends z.ZodType>(schema: T, v: unknown): z.infer<T> {
  return schema.parse(v);
}

/** Checksummed address for responses; null stays null. */
export const cs = (a: string | null | undefined) => (a ? getAddress(a) : null);

export async function rows<T = Record<string, unknown>>(ctx: Ctx, q: SQL): Promise<T[]> {
  return (await ctx.db.execute(q)).rows as T[];
}

export async function one<T = Record<string, unknown>>(ctx: Ctx, q: SQL, notFound: string): Promise<T> {
  const r = (await rows<T>(ctx, q))[0];
  if (!r) throw new ApiError('NOT_FOUND', notFound);
  return r;
}

/** Stable JSON (sorted keys) for request-body hashing. */
function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v ?? null);
}

/**
 * Idempotency-Key: same key + same body → the stored response (24 h); same key + different body →
 * 409 IDEMPOTENCY_CONFLICT. Keys are scoped to the caller and the route.
 */
export function idempotent(ctx: Ctx): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction) => {
    const key = req.headers['idempotency-key'];
    if (typeof key !== 'string') return next();
    try {
      if (key.length === 0 || key.length > 128)
        throw new ApiError('VALIDATION_ERROR', 'Idempotency-Key must be 1..128 chars');
      const p = principal(res);
      const scope = `${p ? `${p.kind}:${p.apiKeyId ?? p.userId}` : `ip:${req.ip}`}:${req.method}:${req.baseUrl}${req.path}`;
      const bodyHash = createHash('sha256').update(stable(req.body)).digest('hex');
      const prev = (
        await ctx.db.execute(sql`
          SELECT body_hash, status, response FROM idempotency_keys
          WHERE scope = ${scope} AND key = ${key} AND created_at > now() - interval '24 hours'`)
      ).rows[0] as { body_hash: string; status: number; response: unknown } | undefined;
      if (prev) {
        if (prev.body_hash !== bodyHash)
          throw new ApiError('IDEMPOTENCY_CONFLICT', 'Idempotency-Key reused with a different body');
        res.setHeader('Idempotent-Replayed', 'true');
        return res.status(prev.status).json(prev.response);
      }
      const json = res.json.bind(res);
      res.json = (body: unknown) => {
        if (res.statusCode < 500) {
          void ctx.db
            .execute(
              sql`
              INSERT INTO idempotency_keys (scope, key, body_hash, status, response)
              VALUES (${scope}, ${key}, ${bodyHash}, ${res.statusCode}, ${JSON.stringify(body)}::jsonb)
              ON CONFLICT (scope, key) DO UPDATE SET body_hash = EXCLUDED.body_hash, status = EXCLUDED.status,
                response = EXCLUDED.response, created_at = now()`,
            )
            .catch(() => {});
        }
        return json(body);
      };
      return next();
    } catch (e) {
      return next(e);
    }
  };
}

/** Pagination: limit 1..100 (default 20), opaque cursor = base64url offset. */
export function page(q: Record<string, unknown>): { limit: number; offset: number } {
  const limit = q.limit === undefined ? 20 : parseInt(String(q.limit), 10);
  if (!(limit >= 1 && limit <= 100)) throw new ApiError('VALIDATION_ERROR', 'limit must be 1..100');
  let offset = 0;
  if (q.cursor !== undefined) {
    const s = Buffer.from(String(q.cursor), 'base64url').toString('utf8');
    if (!/^o:\d{1,9}$/.test(s)) throw new ApiError('VALIDATION_ERROR', 'invalid cursor');
    offset = parseInt(s.slice(2), 10);
  }
  return { limit, offset };
}

export const nextCursor = (offset: number, limit: number, got: number) =>
  got === limit ? Buffer.from(`o:${offset + limit}`).toString('base64url') : null;
