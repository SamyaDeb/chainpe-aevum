/**
 * Test Postgres (M3): the docker-compose `postgres` service (postgres:16, pinned digest). Each test gets its own fresh database
 * (CREATE DATABASE test_<random>), migrated with the committed migrations, and dropped afterwards.
 *
 * Docker is required. If it is not running the helper throws a clear error: integration tests never skip silently.
 */
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { promisify } from 'node:util';
import pg from 'pg';
import { createDb, migrate, type Db } from '@chainpe-aevum/db';
import { REPO_ROOT } from './chain.ts';

const pexec = promisify(execFile);

/** Admin URL of the compose postgres (local-only development credentials, same as .env.example). */
export const ADMIN_URL = process.env.TEST_DATABASE_ADMIN_URL ?? 'postgres://chainpe:chainpe@127.0.0.1:5432/postgres';

let ensured: Promise<void> | undefined;

async function canConnect(url: string): Promise<boolean> {
  const c = new pg.Client({ connectionString: url, connectionTimeoutMillis: 1000 });
  try {
    await c.connect();
    await c.query('SELECT 1');
    return true;
  } catch {
    return false;
  } finally {
    await c.end().catch(() => {});
  }
}

/** Starts the compose postgres if nothing answers on the admin URL. Throws when docker is unavailable. */
export function ensurePostgres(): Promise<void> {
  ensured ??= (async () => {
    if (await canConnect(ADMIN_URL)) return;
    try {
      await pexec('docker', ['info'], { timeout: 15_000 });
    } catch {
      throw new Error(
        'Integration tests need Postgres: docker is not running (or not installed). Start Docker Desktop, or run ' +
          '`docker compose up -d postgres`, or set TEST_DATABASE_ADMIN_URL to a Postgres 16 you control.',
      );
    }
    await pexec('docker', ['compose', 'up', '-d', '--wait', 'postgres'], { cwd: REPO_ROOT, timeout: 180_000 });
    for (let i = 0; i < 60 && !(await canConnect(ADMIN_URL)); i++) await new Promise((r) => setTimeout(r, 500));
    if (!(await canConnect(ADMIN_URL))) throw new Error(`postgres did not answer on ${ADMIN_URL}`);
  })();
  return ensured;
}

export interface TestDb {
  url: string;
  name: string;
  db: Db;
  drop(): Promise<void>;
}

/** A fresh, migrated database. `migrated: false` gives an empty one (migration tests). */
export async function createTestDb(opts: { migrated?: boolean } = {}): Promise<TestDb> {
  await ensurePostgres();
  const name = `test_${randomBytes(6).toString('hex')}`;
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  const url = ADMIN_URL.replace(/\/[^/]*$/, `/${name}`);
  const db = createDb(url);
  // drop() uses FORCE: a connection the pool is still closing may get "terminating connection" (57P01), which is not a test failure
  db.$client.on('connect', (c) => c.on('error', () => {}));
  if (opts.migrated !== false) await migrate(db);
  return {
    url,
    name,
    db,
    async drop() {
      await db.$client.end();
      const a = new pg.Client({ connectionString: ADMIN_URL });
      await a.connect();
      await a.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await a.end();
    },
  };
}
