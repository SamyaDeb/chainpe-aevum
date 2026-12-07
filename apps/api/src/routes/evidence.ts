/**
 * POST /evidence, GET /evidence/{hash}. Content-addressed: hash = keccak256 of the UTF-8 bytes of
 * JSON.stringify(body) (the exact string the SDK hashes), ≤ 256 KB, served as application/json with nosniff, never as HTML.
 */
import { sql } from 'drizzle-orm';
import { Router } from 'express';
import { keccak256, toBytes } from 'viem';
import { principal, requireAuth, requireScope } from '../auth/index.ts';
import { h, type Ctx } from '../app.ts';
import { ApiError } from '../errors.ts';
import { one, rows } from './util.ts';

export const MAX_DOC_BYTES = 262_144;

/** Store a JSON document; returns its keccak hash and public URL. */
export async function storeDocument(ctx: Ctx, doc: unknown, uploader: string | null) {
  const text = JSON.stringify(doc);
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length > MAX_DOC_BYTES)
    throw new ApiError('VALIDATION_ERROR', `document larger than ${MAX_DOC_BYTES} bytes`);
  const hash = keccak256(toBytes(text));
  await ctx.db.execute(sql`
    INSERT INTO evidence_objects (hash, media_type, size, body, uploader)
    VALUES (${hash}, 'application/json', ${bytes.length}, ${bytes}, ${uploader}) ON CONFLICT (hash) DO NOTHING`);
  return { hash, uri: `${ctx.env.PUBLIC_BASE_URL.replace(/\/$/, '')}/v1/evidence/${hash}`, bytes };
}

export function evidenceRoutes(ctx: Ctx): Router {
  const r = Router();
  r.post(
    '/evidence',
    requireAuth,
    requireScope('evidence:write'),
    h(async (req, res) => {
      if (req.body === null || typeof req.body !== 'object')
        throw new ApiError('VALIDATION_ERROR', 'body must be a JSON object or array');
      const s = await storeDocument(ctx, req.body, principal(res)!.userId);
      res.status(201).json({ uri: s.uri, hash: s.hash });
    }),
  );
  r.get(
    '/evidence/:hash',
    h(async (req, res) => {
      const hash = String(req.params.hash).toLowerCase();
      if (!/^0x[0-9a-f]{64}$/.test(hash)) throw new ApiError('VALIDATION_ERROR', 'hash must be 0x + 64 hex');
      const row = await one<{ body: Buffer }>(
        ctx,
        sql`SELECT body FROM evidence_objects WHERE hash = ${hash}`,
        'no such document',
      );
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', "default-src 'none'");
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      res.status(200).end(row.body);
    }),
  );
  void rows;
  return r;
}
