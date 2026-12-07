/** Postgres pool + drizzle instance + forward-only migrations. */
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { migrate as drizzleMigrate } from 'drizzle-orm/node-postgres/migrator';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import * as schema from './schema.ts';

export type Db = NodePgDatabase<typeof schema> & { $client: pg.Pool };

export const MIGRATIONS_DIR = fileURLToPath(new URL('../drizzle', import.meta.url));

// int8 → string by default in pg; drizzle maps per column mode. numeric stays a string (drizzle maps to bigint per column).

export function createPool(url: string, max = 10): pg.Pool {
  return new pg.Pool({ connectionString: url, max, application_name: 'chainpe-aevum' });
}

export function createDb(urlOrPool: string | pg.Pool): Db {
  const pool = typeof urlOrPool === 'string' ? createPool(urlOrPool) : urlOrPool;
  return drizzle(pool, { schema }) as Db;
}

/** Apply every committed migration in order (idempotent). */
export async function migrate(db: Db): Promise<void> {
  await drizzleMigrate(db, { migrationsFolder: MIGRATIONS_DIR });
}

/** Run `fn` inside a transaction. */
export async function tx<T>(
  db: Db,
  fn: (t: Parameters<Parameters<Db['transaction']>[0]>[0]) => Promise<T>,
): Promise<T> {
  return db.transaction(fn);
}
