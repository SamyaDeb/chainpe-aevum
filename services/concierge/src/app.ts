/**
 * the Concierge HTTP surface, a separate process from the API (the API holds no key; this one holds two SESSION keys).
 *   POST /concierge/ask   {question, attack?}  → text/event-stream of ConciergeEvent (`data: {seq, type, ...}`)
 *   GET  /concierge/status                      → mode, model label, both mandates (caps, left, active), today's budget
 * Abuse limits: server-side Origin check, JSON only, question ≤ 500 chars, N asks / 10 min per IP,
 * one open stream per IP, a daily ask budget, a per-run time budget, abort on client disconnect. Events are an allowlist (run.ts).
 */
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import { runTool, type ToolContext } from '@chainpe-aevum/mcp';
import type { ConciergeModel } from './model.ts';
import { runConcierge, type ConciergeEvent } from './run.ts';

export interface AppDeps {
  demo: ToolContext;
  attack?: ToolContext;
  /** the model for normal asks (Claude, or the scripted agent without a key) */
  model: () => ConciergeModel;
  /** the model for attack mode (the scripted, deliberately compromised agent) */
  attackModel: () => ConciergeModel;
  origins: string[];
  asksPerIp: number;
  dailyAsks: number;
  network: string;
  now?: () => number;
  deadlineMs?: number;
  /** questions running at the same time, all visitors (default 5) */
  maxConcurrent?: number;
}

/** The rate-limit bucket: an IPv4 address, or the first 64 bits of an IPv6 one (expanded, so `::` cannot split a /64). */
export function ipBucket(ip: string): string {
  const v = ip.replace(/%.*$/, '').toLowerCase();
  const v4 = /^(?:::ffff:)?(\d+\.\d+\.\d+\.\d+)$/.exec(v);
  if (v4) return v4[1]!;
  if (!v.includes(':')) return v;
  const [h = '', t = ''] = v.split('::');
  const head = h ? h.split(':') : [];
  const tail = v.includes('::') && t ? t.split(':') : [];
  const full = v.includes('::')
    ? [...head, ...Array<string>(Math.max(0, 8 - head.length - tail.length)).fill('0'), ...tail]
    : head;
  return full
    .slice(0, 4)
    .map((x) => (x || '0').replace(/^0+(?=.)/, ''))
    .join(':');
}

export function createApp(d: AppDeps): Express {
  const now = d.now ?? Date.now;
  const asks = new Map<string, number[]>();
  const open = new Set<string>();
  let day = '';
  let dayCount = 0;
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 'loopback');
  app.use(express.json({ limit: '8kb', strict: true }));

  const originOk = (req: Request) => {
    const o = req.headers.origin;
    return !o || d.origins.includes(o);
  };
  const fail = (res: Response, status: number, code: string, sentence: string) =>
    res.status(status).json({ error: { code, message: sentence } });

  // the mandates are read from the chain at most once every 10 s, however many visitors poll
  let status: { at: number; body: Promise<Record<string, unknown>> } | null = null;
  const readStatus = async () => {
    const mandate = async (ctx?: ToolContext) =>
      ctx ? ((await runTool('mandate_status', {}, ctx)).data as Record<string, unknown>) : null;
    const [demo, attack] = await Promise.all([mandate(d.demo), mandate(d.attack)]);
    return { demoMandate: demo, attackMandate: attack };
  };
  app.get('/concierge/status', async (_req, res) => {
    if (!status || now() - status.at > 10_000) status = { at: now(), body: readStatus() };
    const today = new Date(now()).toISOString().slice(0, 10);
    res.json({
      network: d.network,
      model: d.model().label,
      attackModel: d.attack ? d.attackModel().label : null,
      ...(await status.body),
      asksToday: day === today ? dayCount : 0,
      dailyAsks: d.dailyAsks,
    });
  });

  app.post('/concierge/ask', async (req, res) => {
    if (!originOk(req)) return fail(res, 403, 'FORBIDDEN_ORIGIN', 'This endpoint only answers the ChainPe dashboard.');
    if (!req.is('application/json')) return fail(res, 415, 'UNSUPPORTED_MEDIA_TYPE', 'Send JSON.');
    const body = (req.body ?? {}) as { question?: unknown; attack?: unknown };
    const question = typeof body.question === 'string' ? body.question.trim() : '';
    const attack = body.attack === true;
    if (question.length < 3 || question.length > 500)
      return fail(res, 400, 'VALIDATION_ERROR', 'Ask a question of 3 to 500 characters.');
    if (attack && !d.attack) return fail(res, 503, 'ATTACK_MODE_OFF', 'Attack mode is not configured on this server.');
    const key = ipBucket(req.ip ?? 'unknown');
    const t = now();
    const recent = (asks.get(key) ?? []).filter((x) => x > t - 600_000);
    if (recent.length >= d.asksPerIp)
      return fail(res, 429, 'RATE_LIMITED', `At most ${d.asksPerIp} questions per 10 minutes. Try again shortly.`);
    if (open.size >= (d.maxConcurrent ?? 5))
      return fail(res, 429, 'BUSY', 'Other visitors are using the demo right now. Try again in a minute.');
    if (open.has(key)) return fail(res, 429, 'RATE_LIMITED', 'One question at a time, please.');
    const today = new Date(t).toISOString().slice(0, 10);
    if (today !== day) {
      day = today;
      dayCount = 0;
    }
    if (dayCount >= d.dailyAsks)
      return fail(res, 429, 'DEMO_PAUSED', 'The demo reached its daily limit. It resets at 00:00 UTC.');
    if (asks.size > 1_000) for (const [k, v] of asks) if ((v.at(-1) ?? 0) < t - 600_000) asks.delete(k);
    recent.push(t);
    asks.set(key, recent);
    dayCount++;
    open.add(key);

    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();
    let seq = 0;
    let closed = false;
    const gone = new AbortController();
    res.on('close', () => {
      closed = true;
      gone.abort(); // nothing new is paid for a visitor who left or pressed Stop; a submitted payment is finished
    });
    const emit = (e: ConciergeEvent) => {
      if (closed) return;
      res.write(`data: ${JSON.stringify({ seq: ++seq, ...e })}\n\n`);
    };
    const ping = setInterval(() => !closed && res.write(': ping\n\n'), 15_000);
    try {
      await runConcierge(
        { question, attack },
        {
          ctx: attack ? { ...d.attack!, discovered: new Map() } : { ...d.demo, discovered: new Map() },
          model: attack ? d.attackModel() : d.model(),
          network: d.network,
          signal: gone.signal,
          ...(d.deadlineMs ? { deadlineMs: d.deadlineMs } : {}),
        },
        emit,
      );
    } finally {
      clearInterval(ping);
      open.delete(key);
      res.end();
    }
    return undefined;
  });

  app.use((_req, res) => fail(res, 404, 'NOT_FOUND', 'Page not found.'));
  // bad JSON, oversized bodies and anything unexpected: one JSON sentence, never a stack trace
  app.use((e: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) return next(e);
    const st = Number((e as { status?: unknown }).status);
    return st >= 400 && st < 500
      ? fail(res, st, 'VALIDATION_ERROR', 'The request could not be read. Send JSON like {"question": "…"}.')
      : fail(res, 500, 'INTERNAL', 'The Concierge had an internal error. Nothing was paid by this request.');
  });
  return app;
}
