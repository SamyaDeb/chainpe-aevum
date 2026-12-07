/** /auth/nonce, /auth/verify, /auth/logout, /me, /keys. */
import { sql } from 'drizzle-orm';
import { Router } from 'express';
import { z } from 'zod';
import {
  COOKIE,
  SCOPES,
  SESSION_TTL_MS,
  createApiKey,
  issueNonce,
  principal,
  requireSession,
  verifySiwe,
} from '../auth/index.ts';
import { h, type Ctx } from '../app.ts';
import { ApiError } from '../errors.ts';
import { cs, parse, rows, zAddress, zDecimal, zHex } from './util.ts';

export function authRoutes(ctx: Ctx): Router {
  const r = Router();
  r.post(
    '/auth/nonce',
    h(async (req, res) => {
      const b = parse(z.strictObject({ address: zAddress }), req.body);
      res.json(await issueNonce(ctx.auth, b.address));
    }),
  );
  r.post(
    '/auth/verify',
    h(async (req, res) => {
      const b = parse(z.strictObject({ message: z.string().min(1).max(4096), signature: zHex }), req.body);
      const v = await verifySiwe(ctx.auth, b.message, b.signature as `0x${string}`, req.headers['user-agent']);
      const secure = ctx.env.PUBLIC_BASE_URL.startsWith('https://') ? '; Secure' : '';
      res.setHeader(
        'Set-Cookie',
        `${COOKIE}=${encodeURIComponent(v.cookie)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_TTL_MS / 1000}${secure}`,
      );
      res.json({ user: { id: v.user.id, address: cs(v.user.address) } });
    }),
  );
  r.post(
    '/auth/logout',
    requireSession,
    h(async (_req, res) => {
      await ctx.db.execute(sql`UPDATE sessions SET revoked_at = now() WHERE id = ${principal(res)!.sessionId!}`);
      res.setHeader('Set-Cookie', `${COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
      res.status(204).end();
    }),
  );
  r.get(
    '/me',
    requireSession,
    h(async (_req, res) => {
      const p = principal(res)!;
      const agents = await rows<{ agent_id: string; name: string | null }>(
        ctx,
        sql`SELECT agent_id::text, name FROM agents WHERE chain_id = ${ctx.cfg.chainId} AND owner = ${p.address} ORDER BY agent_id`,
      );
      res.json({
        user: { id: p.userId, address: cs(p.address) },
        agents: agents.map((a) => ({ agentId: a.agent_id, name: a.name })),
      });
    }),
  );
  r.post(
    '/keys',
    requireSession,
    h(async (req, res) => {
      const b = parse(
        z.strictObject({
          name: z.string().min(1).max(64),
          agentId: zDecimal.optional(),
          scopes: z.array(z.enum(SCOPES)).min(1),
        }),
        req.body,
      );
      const p = principal(res)!;
      if (b.agentId) {
        const own = await rows(
          ctx,
          sql`SELECT 1 FROM agents WHERE chain_id = ${ctx.cfg.chainId} AND agent_id = ${b.agentId} AND owner = ${p.address}`,
        );
        if (own.length === 0) throw new ApiError('NOT_AGENT_OWNER', `you are not the owner of agent ${b.agentId}`);
      }
      const k = await createApiKey(ctx.auth, p.userId, b.name, [...new Set(b.scopes)], b.agentId ?? null);
      res.status(201).json(k); // the key is shown once; only its sha256 is stored
    }),
  );
  r.get(
    '/keys',
    requireSession,
    h(async (_req, res) => {
      const list = await rows<Record<string, unknown>>(
        ctx,
        sql`SELECT id, name, prefix, scopes, agent_id::text AS "agentId", created_at AS "createdAt", last_used_at AS "lastUsedAt",
              revoked_at AS "revokedAt" FROM api_keys WHERE user_id = ${principal(res)!.userId} ORDER BY created_at`,
      );
      res.json({ data: list, nextCursor: null });
    }),
  );
  r.delete(
    '/keys/:id',
    requireSession,
    h(async (req, res) => {
      if (!/^[0-9a-f-]{36}$/.test(String(req.params.id))) throw new ApiError('VALIDATION_ERROR', 'id must be a uuid');
      const done = await rows(
        ctx,
        sql`UPDATE api_keys SET revoked_at = coalesce(revoked_at, now()) WHERE id = ${String(req.params.id)} AND user_id = ${principal(res)!.userId} RETURNING id`,
      );
      if (done.length === 0) throw new ApiError('NOT_FOUND', 'no such key');
      res.status(204).end();
    }),
  );
  return r;
}
