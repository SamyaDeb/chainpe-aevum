/**
 * Postgres job queue: one row per (queue, key); workers claim with
 * `SELECT … FOR UPDATE SKIP LOCKED`, so several workers never take the same job. No Redis.
 */
import { sql } from 'drizzle-orm';
import type { Db } from './client.ts';

export type QueueName =
  | 'fetch.registration'
  | 'fetch.metadata'
  | 'fetch.evidence'
  | 'probe.service'
  // one per address of interest
  | 'funding.backfill';

export interface Job<P = Record<string, unknown>> {
  id: number;
  queue: QueueName;
  key: string;
  payload: P;
  attempts: number;
}

/** Enqueue (or re-arm) a job. An existing job with the same key is re-queued to run now with the new payload. */
export async function enqueue(
  db: Pick<Db, 'execute'>,
  queue: QueueName,
  key: string,
  payload: Record<string, unknown>,
  runAt?: Date,
): Promise<void> {
  // default run_at = the DATABASE's now(): the app host clock may differ from the DB clock (claim() compares with now())
  const at = runAt ? sql`${runAt.toISOString()}::timestamptz` : sql`now()`;
  await db.execute(sql`
    INSERT INTO jobs (queue, key, payload, status, attempts, run_at)
    VALUES (${queue}, ${key}, ${JSON.stringify(payload)}::jsonb, 'queued', 0, ${at})
    ON CONFLICT (queue, key) DO UPDATE SET payload = EXCLUDED.payload, status = 'queued', attempts = 0,
      run_at = EXCLUDED.run_at, last_error = NULL, updated_at = now()`);
}

/**
 * Enqueue only if no job with this (queue, key) exists yet (any status). For idempotent one-off jobs that projections would
 * otherwise re-arm on every replay (e.g. `funding.backfill`, hitting a rate-limited explorer API). Returns true if inserted.
 */
export async function enqueueOnce(
  db: Pick<Db, 'execute'>,
  queue: QueueName,
  key: string,
  payload: Record<string, unknown>,
): Promise<boolean> {
  const res = await db.execute(sql`
    INSERT INTO jobs (queue, key, payload, status, attempts, run_at)
    VALUES (${queue}, ${key}, ${JSON.stringify(payload)}::jsonb, 'queued', 0, now())
    ON CONFLICT (queue, key) DO NOTHING`);
  return (res.rowCount ?? 0) > 0;
}

/** Claim up to `limit` due jobs of `queue` (status → running). Safe with concurrent workers (SKIP LOCKED). */
export async function claim<P = Record<string, unknown>>(db: Db, queue: QueueName, limit = 10): Promise<Job<P>[]> {
  const res = await db.execute(sql`
    UPDATE jobs SET status = 'running', locked_at = now(), attempts = attempts + 1, updated_at = now()
    WHERE id IN (
      SELECT id FROM jobs WHERE queue = ${queue} AND status = 'queued' AND run_at <= now()
      ORDER BY run_at, id LIMIT ${limit} FOR UPDATE SKIP LOCKED)
    RETURNING id, queue, key, payload, attempts`);
  return (res.rows as Array<{ id: string | number; queue: QueueName; key: string; payload: P; attempts: number }>).map(
    (r) => ({ ...r, id: typeof r.id === 'string' ? parseInt(r.id, 10) : r.id }),
  );
}

export async function complete(db: Pick<Db, 'execute'>, id: number): Promise<void> {
  await db.execute(
    sql`UPDATE jobs SET status = 'done', locked_at = NULL, last_error = NULL, updated_at = now() WHERE id = ${id}`,
  );
}

/** Retry schedule: 1 m, 5 m, 30 m, then every 6 h. */
export const RETRY_DELAYS_S = [60, 300, 1800] as const;
export const RETRY_FOREVER_S = 6 * 3600;

export function retryDelayS(attempts: number): number {
  return attempts >= 1 && attempts <= RETRY_DELAYS_S.length ? RETRY_DELAYS_S[attempts - 1]! : RETRY_FOREVER_S;
}

/** Failed attempt: re-queue after the retry delay for this attempt number (from `now`, default the DB clock). */
export async function fail(
  db: Pick<Db, 'execute'>,
  job: Pick<Job, 'id' | 'attempts'>,
  error: string,
  now?: Date,
): Promise<Date> {
  const delay = retryDelayS(job.attempts);
  const res = await db.execute(sql`
    UPDATE jobs SET status = 'queued', locked_at = NULL, last_error = ${error.slice(0, 1000)},
      run_at = ${now ? sql`${now.toISOString()}::timestamptz` : sql`now()`} + make_interval(secs => ${delay}), updated_at = now()
    WHERE id = ${job.id} RETURNING run_at`);
  const row = res.rows[0] as { run_at: string | Date } | undefined;
  return row ? new Date(row.run_at) : new Date((now ?? new Date()).getTime() + delay * 1000);
}
