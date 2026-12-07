/**
 * Auth.
 * - SIWE (EIP-4361) via viem/siwe: domain, uri, chainId, single-use nonce (siwe_nonces, 10-minute expiry), ERC-1271 through the RPC.
 * - Sessions: cookie `cp_session=<uuid>.<hmac>` (HMAC-SHA256 with SESSION_SECRET); the sessions row is read on every request, so a
 *   revoked session stops at once.
 * - API keys: `cpk_<prefix 8>_<secret>`, stored as sha256 (hex), compared in constant time, scoped; no cache → revocation is immediate.
 * - Guards: requireSession, requireAuth (session or key), requireScope, requireAgentOwner (owner per indexed chain state, ≤ 3 blocks
 *   lag, else 503 INDEXER_LAGGING).
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { getAddress, isAddress, type PublicClient } from 'viem';
import { createSiweMessage, parseSiweMessage, validateSiweMessage } from 'viem/siwe';
import type { Db } from '@chainpe-aevum/db';
import { ApiError } from '../errors.ts';

export const SCOPES = ['read', 'intents:write', 'evidence:write', 'services:write'] as const;
export type Scope = (typeof SCOPES)[number];
export const NONCE_TTL_MS = 10 * 60_000;
export const SESSION_TTL_MS = 7 * 24 * 3600_000;
export const COOKIE = 'cp_session';

export interface Principal {
  kind: 'session' | 'apiKey';
  userId: string;
  address: string; // lower-case
  scopes: readonly Scope[];
  sessionId?: string;
  apiKeyId?: string;
  agentId?: string | null;
}

export interface AuthDeps {
  db: Db;
  client: Pick<PublicClient, 'verifySiweMessage'>;
  chainId: number;
  domain: string;
  uri: string;
  sessionSecret: string;
  /** current indexer lag in blocks (requireAgentOwner refuses writes when > maxLagBlocks) */
  indexerLag: () => Promise<number>;
  maxLagBlocks: number;
  now?: () => Date;
}

/** Constant-time string equality (length leak only). */
export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

// ------------------------------------------------------------------ SIWE

export async function issueNonce(d: AuthDeps, address: string) {
  if (!isAddress(address, { strict: false })) throw new ApiError('VALIDATION_ERROR', 'address is not an EVM address');
  const now = d.now?.() ?? new Date();
  const nonce = randomBytes(16).toString('hex'); // ≥ 8 alphanumerics (EIP-4361)
  const expiresAt = new Date(now.getTime() + NONCE_TTL_MS);
  await d.db.execute(sql`
    INSERT INTO siwe_nonces (nonce, address, expires_at) VALUES (${nonce}, ${address.toLowerCase()}, ${expiresAt.toISOString()})`);
  await d.db.execute(sql`DELETE FROM siwe_nonces WHERE expires_at < now() - interval '24 hours'`);
  const message = createSiweMessage({
    domain: d.domain,
    address: getAddress(address),
    statement: 'Sign in to ChainPe on QDay Aevum.',
    uri: d.uri,
    version: '1',
    chainId: d.chainId,
    nonce,
    issuedAt: now,
    expirationTime: expiresAt,
  });
  return { nonce, message };
}

/** Verifies a signed SIWE message, consumes its nonce, creates the user + session. Returns the cookie value. */
export async function verifySiwe(d: AuthDeps, message: string, signature: `0x${string}`, userAgent?: string) {
  const now = d.now?.() ?? new Date();
  const fields = parseSiweMessage(message);
  if (!fields.address || !fields.nonce) throw new ApiError('UNAUTHENTICATED', 'malformed SIWE message');
  if (!fields.domain || !safeEqual(fields.domain, d.domain))
    throw new ApiError('UNAUTHENTICATED', 'SIWE domain mismatch');
  if (!fields.uri || !safeEqual(fields.uri, d.uri)) throw new ApiError('UNAUTHENTICATED', 'SIWE uri mismatch');
  if (fields.chainId !== d.chainId) throw new ApiError('UNAUTHENTICATED', 'SIWE chainId mismatch');
  if (!validateSiweMessage({ message: fields, domain: d.domain, time: now })) {
    throw new ApiError('UNAUTHENTICATED', 'SIWE message expired or not yet valid');
  }
  // single use: the nonce is consumed atomically before the signature check, so a replay always fails
  const consumed = (
    await d.db.execute(sql`
      UPDATE siwe_nonces SET used_at = now()
      WHERE nonce = ${fields.nonce} AND used_at IS NULL AND expires_at > ${now.toISOString()} AND address = ${fields.address.toLowerCase()}
      RETURNING nonce`)
  ).rows;
  if (consumed.length !== 1) throw new ApiError('UNAUTHENTICATED', 'nonce unknown, expired or already used');
  const ok = await d.client.verifySiweMessage({ message, signature, domain: d.domain, nonce: fields.nonce, time: now });
  if (!ok) throw new ApiError('UNAUTHENTICATED', 'invalid SIWE signature');
  const address = fields.address.toLowerCase();
  const user = (
    await d.db.execute(sql`
      INSERT INTO users (address, last_login_at) VALUES (${address}, now())
      ON CONFLICT (address) DO UPDATE SET last_login_at = now() RETURNING id, address`)
  ).rows[0] as { id: string; address: string };
  const session = (
    await d.db.execute(sql`
      INSERT INTO sessions (user_id, expires_at, user_agent)
      VALUES (${user.id}, ${new Date(now.getTime() + SESSION_TTL_MS).toISOString()}, ${userAgent?.slice(0, 256) ?? null})
      RETURNING id`)
  ).rows[0] as { id: string };
  return { user, sessionId: session.id, cookie: signSession(d.sessionSecret, session.id) };
}

export function signSession(secret: string, id: string): string {
  return `${id}.${createHmac('sha256', secret).update(id).digest('base64url')}`;
}

export function unsignSession(secret: string, value: string): string | null {
  const i = value.lastIndexOf('.');
  if (i < 0) return null;
  const id = value.slice(0, i);
  return safeEqual(signSession(secret, id), value) ? id : null;
}

function readCookie(req: Request, name: string): string | null {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return null;
}

// ------------------------------------------------------------------ API keys

export async function createApiKey(
  d: AuthDeps,
  userId: string,
  name: string,
  scopes: Scope[],
  agentId?: string | null,
) {
  const prefix = randomBytes(6).toString('base64url').slice(0, 8).replace(/[-_]/g, 'x');
  const secret = randomBytes(24).toString('base64url');
  const key = `cpk_${prefix}_${secret}`;
  const row = (
    await d.db.execute(sql`
      INSERT INTO api_keys (user_id, name, agent_id, prefix, key_hash, scopes)
      VALUES (${userId}, ${name}, ${agentId ?? null}, ${prefix}, ${sha256(key)}, ${`{${scopes.join(',')}}`}::text[])
      RETURNING id`)
  ).rows[0] as { id: string };
  return { id: row.id, key, prefix, scopes };
}

async function principalFromKey(d: AuthDeps, bearer: string): Promise<Principal> {
  const m = /^cpk_([A-Za-z0-9]{8})_([A-Za-z0-9_-]{16,})$/.exec(bearer);
  if (!m) throw new ApiError('UNAUTHENTICATED', 'malformed API key');
  const hash = sha256(bearer);
  const row = (
    await d.db.execute(sql`
      SELECT k.id, k.key_hash, k.scopes, k.agent_id::text AS agent_id, k.revoked_at, u.id AS user_id, u.address
      FROM api_keys k JOIN users u ON u.id = k.user_id WHERE k.prefix = ${m[1]!}`)
  ).rows as Array<{
    id: string;
    key_hash: string;
    scopes: Scope[];
    agent_id: string | null;
    revoked_at: unknown;
    user_id: string;
    address: string;
  }>;
  const hit = row.find((r) => safeEqual(r.key_hash, hash));
  if (!hit || hit.revoked_at) throw new ApiError('UNAUTHENTICATED', 'API key unknown or revoked');
  await d.db.execute(sql`UPDATE api_keys SET last_used_at = now() WHERE id = ${hit.id}`);
  return {
    kind: 'apiKey',
    userId: hit.user_id,
    address: hit.address,
    scopes: hit.scopes,
    apiKeyId: hit.id,
    agentId: hit.agent_id,
  };
}

async function principalFromSession(d: AuthDeps, cookie: string): Promise<Principal> {
  const id = unsignSession(d.sessionSecret, cookie);
  if (!id) throw new ApiError('UNAUTHENTICATED', 'invalid session');
  const row = (
    await d.db.execute(sql`
      SELECT s.id, s.expires_at, s.revoked_at, u.id AS user_id, u.address FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.id = ${id}`)
  ).rows[0] as
    { id: string; expires_at: string; revoked_at: string | null; user_id: string; address: string } | undefined;
  const now = d.now?.() ?? new Date();
  if (!row || row.revoked_at || new Date(row.expires_at) <= now)
    throw new ApiError('UNAUTHENTICATED', 'session expired or revoked');
  return { kind: 'session', userId: row.user_id, address: row.address, scopes: SCOPES, sessionId: row.id };
}

/** The session principal behind a raw Cookie header (WebSocket upgrade, ws/hub.ts); null when absent or invalid. */
export async function sessionFromCookieHeader(d: AuthDeps, header: string | undefined): Promise<Principal | null> {
  for (const part of (header ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === COOKIE) return principalFromSession(d, decodeURIComponent(v.join('='))).catch(() => null);
  }
  return null;
}

/** Resolves the principal (if any) into res.locals.principal. Invalid credentials are a 401, missing ones are anonymous. */
export function authenticate(d: AuthDeps): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const h = req.headers.authorization;
      if (h) {
        if (!h.startsWith('Bearer ')) throw new ApiError('UNAUTHENTICATED', 'Authorization must be "Bearer cpk_…"');
        res.locals.principal = await principalFromKey(d, h.slice(7).trim());
      } else {
        const c = readCookie(req, COOKIE);
        if (c) res.locals.principal = await principalFromSession(d, c);
      }
      next();
    } catch (e) {
      next(e);
    }
  };
}

export const principal = (res: Response): Principal | undefined => res.locals.principal as Principal | undefined;

export function requireAuth(req: Request, res: Response, next: NextFunction) {
  next(principal(res) ? undefined : new ApiError('UNAUTHENTICATED', 'sign in or send an API key'));
}

export function requireSession(req: Request, res: Response, next: NextFunction) {
  const p = principal(res);
  next(
    p?.kind === 'session' ? undefined : new ApiError('UNAUTHENTICATED', 'this route needs a dashboard session (SIWE)'),
  );
}

export function requireScope(scope: Scope): RequestHandler {
  return (req, res, next) => {
    const p = principal(res);
    if (!p) return next(new ApiError('UNAUTHENTICATED', 'sign in or send an API key'));
    if (!p.scopes.includes(scope))
      return next(new ApiError('SCOPE_MISSING', `the API key lacks the "${scope}" scope`, { scope }));
    return next();
  };
}

/** Write routes: the index must be fresh (≤ maxLagBlocks behind), else 503 INDEXER_LAGGING. */
export function requireFreshIndex(d: AuthDeps): RequestHandler {
  return async (req, res, next) => {
    try {
      const lag = await d.indexerLag();
      if (lag > d.maxLagBlocks)
        throw new ApiError('INDEXER_LAGGING', `the index is ${lag} blocks behind (max ${d.maxLagBlocks})`, {
          lagBlocks: lag,
        });
      next();
    } catch (e) {
      next(e);
    }
  };
}

/** The caller's address must own `agentId` (route param or body field) per the indexed chain state (≤ 3 blocks lag). */
export function requireAgentOwner(d: AuthDeps, pick: (req: Request) => string | undefined): RequestHandler {
  const fresh = requireFreshIndex(d);
  return (req, res, next) =>
    fresh(req, res, async (err?: unknown) => {
      if (err) return next(err);
      try {
        const p = principal(res);
        if (!p) throw new ApiError('UNAUTHENTICATED', 'sign in or send an API key');
        const agentId = pick(req);
        if (!agentId || !/^\d{1,78}$/.test(agentId))
          throw new ApiError('VALIDATION_ERROR', 'agentId must be a decimal string');
        const row = (
          await d.db.execute(sql`SELECT owner FROM agents WHERE chain_id = ${d.chainId} AND agent_id = ${agentId}`)
        ).rows[0] as { owner: string } | undefined;
        if (!row) throw new ApiError('NOT_FOUND', `agent ${agentId} is not indexed`);
        if (!safeEqual(row.owner.toLowerCase(), p.address.toLowerCase())) {
          throw new ApiError('NOT_AGENT_OWNER', `you are not the owner of agent ${agentId}`);
        }
        if (p.kind === 'apiKey' && p.agentId && p.agentId !== agentId) {
          throw new ApiError('FORBIDDEN', `this API key is bound to agent ${p.agentId}`);
        }
        next();
      } catch (e) {
        next(e);
      }
    });
}
