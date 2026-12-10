/**
 * `chainpe start` 402 proxy. The payment checks are the SDK's payment gate (packages/sdk/src/provider.ts,
 * shared with the `requirePayment` middleware):
 * - no payment headers → 402 with the ChainPe quote (header X-ChainPe-Quote + body) and the standard x402 offer (PAYMENT-REQUIRED);
 * - X-ChainPe-Request-Id + X-ChainPe-Payment-Id of a confirmed payment of this service and request, or PAYMENT-SIGNATURE of a standard
 *   x402 v2 client, settled through the facilitator and confirmed on chain; served once (local store, 2xx only), one at a time (409);
 * - only then forwards to --target (its origin and, when it has one, its path are pinned; redirects elsewhere are not followed); on
 *   2xx in escrow mode builds the evidence (evidence.schema.json), uploads it and sends submitCompletion with the provider key, adding
 *   X-ChainPe-Evidence-Hash; backend ≥ 500 → no completion, retry allowed;
 * - never logs bodies or signature headers; admin endpoints on 127.0.0.1 only.
 */
import type { Server } from 'node:http';
import { join } from 'node:path';
import express, { type Request, type Response } from 'express';
import type { ChainPe } from '@chainpe-aevum/sdk';
import {
  ServedStore,
  clientGone,
  createPaymentGate,
  submitEvidence,
  type GateDecision,
} from '@chainpe-aevum/sdk/provider';
import { ChainPeError, fromAtomic, type Hex32 } from '@chainpe-aevum/shared';
import type { Context } from './context.ts';
import { CliError } from './output.ts';
import type { ProxyEvent } from './style.ts';

export { ServedStore };

export interface ProxyOptions {
  ctx: Context;
  target: string;
  serviceId: Hex32;
  port: number;
  host?: string;
  /** default: built from ctx (provider key + API) */
  cp?: ChainPe;
  /** one call per request, for the live log of `chainpe start` (never bodies or signatures) */
  onEvent?: (e: ProxyEvent) => void;
}

/**
 * where a request goes. The origin is always the target's, whatever the client put on the request line (`//host`, `/\\host`, an
 * absolute URL → 'invalid'). A target with a path serves only that path and the paths below it, after normalisation ('not_found'
 * otherwise; encoded slashes and dots, also doubly encoded, and `..;` are refused, because a backend may turn them into a `..` escape); a target without a path serves every
 * path.
 */
export function upstreamUrl(requestTarget: string, target: URL): URL | 'invalid' | 'not_found' {
  if (!/^\/(?![/\\])/.test(requestTarget)) return 'invalid';
  let url: URL;
  try {
    url = new URL(requestTarget, target.origin);
  } catch {
    return 'invalid';
  }
  if (url.origin !== target.origin) return 'invalid';
  const base = target.pathname.replace(/\/+$/, '');
  if (base === '') return url;
  if (/%(25)*(2f|5c|2e)|(^|\/)\.{1,2};/i.test(url.pathname)) return 'not_found';
  return url.pathname === base || url.pathname.startsWith(`${base}/`) ? url : 'not_found';
}

const MAX_REDIRECTS = 5;

/** fetch that follows redirects only inside the target (same rules as `upstreamUrl`): a Location elsewhere throws. */
async function fetchUpstream(url: URL, target: URL, init: RequestInit): Promise<globalThis.Response> {
  for (let i = 0; ; i++) {
    const res = await fetch(url, { ...init, redirect: 'manual' });
    const location = res.headers.get('location');
    if (![301, 302, 303, 307, 308].includes(res.status) || !location) return res;
    await res.body?.cancel();
    const to = URL.canParse(location, url.href) ? new URL(location, url) : undefined;
    const next = to && to.origin === target.origin ? upstreamUrl(`${to.pathname}${to.search}`, target) : 'invalid';
    if (typeof next === 'string' || i >= MAX_REDIRECTS)
      throw new Error('the backend redirected outside the target; not followed');
    url = next;
    // as fetch does: 303 (and 301/302 on POST) continue as GET without a body
    if ((res.status === 303 && init.method !== 'HEAD') || (res.status < 303 && init.method === 'POST'))
      init = { ...init, method: 'GET', body: undefined };
  }
}

const HOP_HEADERS = new Set([
  'host',
  'connection',
  'content-length',
  'transfer-encoding',
  'keep-alive',
  'upgrade',
  'authorization',
  'cookie',
  'payment-signature',
]);

export async function startProxy(
  o: ProxyOptions,
): Promise<{ url: string; server: Server; store: ServedStore; stats: Record<string, number>; close(): Promise<void> }> {
  const cp = o.cp ?? o.ctx.sdk();
  if (!URL.canParse(o.target) || !/^https?:$/.test(new URL(o.target).protocol))
    throw new CliError('VALIDATION_ERROR', '--target must be an http(s) URL');
  const target = new URL(o.target);
  if (!cp.api) throw new CliError('VALIDATION_ERROR', 'the proxy needs the ChainPe API (--api or CHAINPE_API_URL)');
  const store = new ServedStore(join(o.ctx.home, 'proxy'), o.serviceId);
  const gate = await createPaymentGate({ cp, serviceId: o.serviceId, store }).catch((e: unknown) => {
    throw e instanceof ChainPeError ? new CliError(e.code, e.message) : e;
  });
  const stats = { quoted: 0, served: 0, refused: 0, backendErrors: 0, completions: 0 };

  const app = express();
  app.disable('x-powered-by');
  app.get('/chainpe-admin/:what', (req, res) => {
    const ip = req.socket.remoteAddress ?? '';
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(ip)) return res.status(404).end();
    if (req.params.what === 'health') return res.json({ ok: true, serviceId: o.serviceId, target: o.target });
    if (req.params.what === 'stats') return res.json({ ...stats, servedTotal: store.size });
    return res.status(404).end();
  });

  const refuse = (res: Response, status: number, code: string, message: string) => {
    stats.refused++;
    res.status(status).json({ error: { code, message } });
  };

  // before the body is read and before any payment is looked at
  app.use((req, res, next) => {
    const url = upstreamUrl(req.originalUrl, target);
    if (url === 'invalid') return refuse(res, 400, 'INVALID_PATH', 'the request target must be a path');
    if (url === 'not_found') return refuse(res, 404, 'NOT_FOUND', 'this service does not serve this path');
    res.locals.upstream = url;
    return next();
  });
  app.use(express.raw({ type: () => true, limit: '1mb' }));

  app.all('/{*path}', async (req: Request, res: Response) => {
    let pass: Extract<GateDecision, { ok: true }> | undefined;
    let served = false;
    try {
      const d = await gate.check(req.headers);
      if (!d.ok) {
        stats[d.unpaid ? 'quoted' : 'refused']++;
        o.onEvent?.({
          kind: d.unpaid ? 'quoted' : 'refused',
          method: req.method,
          path: req.path,
          status: d.status,
          ...(d.unpaid ? {} : { code: errorCode(d.body) }),
        });
        return res.status(d.status).set(d.headers).json(d.body);
      }
      pass = d;
      const { payment } = d;
      if (clientGone(res)) return; // nobody would get the answer: no work, and the payment stays usable (released in `finally`)
      res.set(d.headers); // PAYMENT-RESPONSE: the payer learns the transaction, also when the backend fails or is not reachable

      // forward (headers minus hop-by-hop and credentials; the body untouched)
      const headers: Record<string, string> = {};
      for (const [k, val] of Object.entries(req.headers))
        if (!HOP_HEADERS.has(k) && typeof val === 'string') headers[k] = val;
      const startedAt = new Date();
      const upstream = await fetchUpstream(res.locals.upstream as URL, target, {
        method: req.method,
        headers,
        body:
          ['GET', 'HEAD'].includes(req.method) || !Buffer.isBuffer(req.body) || req.body.length === 0
            ? undefined
            : req.body,
      });
      const bytes = Buffer.from(await upstream.arrayBuffer());
      if (upstream.status >= 500) {
        stats.backendErrors++;
        res.status(upstream.status).setHeader('content-type', upstream.headers.get('content-type') ?? 'text/plain');
        return res.end(bytes); // no completion, not served: the consumer may retry with the same payment
      }
      if (upstream.status >= 200 && upstream.status < 300) {
        if (payment.via === 'chainpe' && payment.mode === 'escrow') {
          const mediaType = upstream.headers.get('content-type') ?? 'application/octet-stream';
          const hash = await submitEvidence(cp, payment, o.serviceId, { bytes, mediaType, startedAt });
          stats.completions++;
          res.setHeader('X-ChainPe-Evidence-Hash', hash);
        }
        served = true;
        await d.finish(true); // recorded before the answer leaves
        stats.served++;
        o.onEvent?.({
          kind: 'served',
          method: req.method,
          path: req.path,
          status: upstream.status,
          amount: `${fromAtomic(payment.via === 'x402' ? payment.amount : payment.service.price)} tUSD8`,
          ...(payment.via === 'x402' ? { payer: shortHex(payment.payer), tx: shortHex(payment.transaction) } : {}),
        });
      }
      res.status(upstream.status);
      const ct = upstream.headers.get('content-type');
      if (ct) res.setHeader('content-type', ct);
      return res.end(bytes);
    } catch (e) {
      return refuse(res, 502, 'PROXY_ERROR', e instanceof Error ? e.message.split('\n')[0]! : 'proxy error');
    } finally {
      if (!served) await pass?.finish(false);
    }
  });

  const server = await new Promise<Server>((r) => {
    const s = app.listen(o.port, o.host ?? '127.0.0.1', () => r(s));
  });
  return {
    url: `http://${o.host ?? '127.0.0.1'}:${o.port}`,
    server,
    store,
    stats,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

const shortHex = (h: string) => `${h.slice(0, 6)}…${h.slice(-4)}`;
const errorCode = (body: unknown): string | undefined => {
  const e = (body as { error?: { code?: unknown } } | undefined)?.error;
  return typeof e?.code === 'string' ? e.code : undefined;
};
