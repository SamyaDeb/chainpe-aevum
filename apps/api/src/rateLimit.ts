/**
 * In-process fixed-window rate limits (one API replica, no Redis).
 * Sets RateLimit-Limit / -Remaining / -Reset and answers 429 RATE_LIMITED.
 */
import type { NextFunction, Request, Response } from 'express';
import { ApiError } from './errors.ts';

export class RateLimiter {
  private buckets = new Map<string, { count: number; resetAt: number }>();
  constructor(
    readonly limit: number,
    readonly windowMs = 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  hit(key: string): { ok: boolean; remaining: number; resetS: number } {
    const t = this.now();
    let b = this.buckets.get(key);
    if (!b || b.resetAt <= t) {
      b = { count: 0, resetAt: t + this.windowMs };
      this.buckets.set(key, b);
      if (this.buckets.size > 50_000) for (const [k, v] of this.buckets) if (v.resetAt <= t) this.buckets.delete(k);
    }
    b.count++;
    return {
      ok: b.count <= this.limit,
      remaining: Math.max(0, this.limit - b.count),
      resetS: Math.ceil((b.resetAt - t) / 1000),
    };
  }
}

/** One bucket per IPv4 address or per IPv6 /64 (one customer holds a whole /64). */
export function ipBucket(ip: string): string {
  const v = ip.replace(/%.*$/, '').toLowerCase();
  const v4 = /^(?:::ffff:)?(\d+\.\d+\.\d+\.\d+)$/.exec(v);
  if (v4) return v4[1]!;
  if (!v.includes(':')) return v;
  const [head = '', tail = ''] = v.split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const full = v.includes('::') ? [...h, ...Array<string>(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t] : h;
  return full
    .slice(0, 4)
    .map((x) => x.replace(/^0+(?=.)/, ''))
    .join(':');
}

/** Middleware; `keyOf` picks the principal (ip, user, api key, agent). */
export function rateLimit(limiter: RateLimiter, keyOf: (req: Request, res: Response) => string | null) {
  return (req: Request, res: Response, next: NextFunction) => {
    const key = keyOf(req, res);
    if (key === null) return next();
    const r = limiter.hit(key);
    res.setHeader('RateLimit-Limit', String(limiter.limit));
    res.setHeader('RateLimit-Remaining', String(r.remaining));
    res.setHeader('RateLimit-Reset', String(r.resetS));
    if (!r.ok)
      return next(new ApiError('RATE_LIMITED', `rate limit of ${limiter.limit}/min exceeded`, { resetS: r.resetS }));
    return next();
  };
}
