/**
 * the worker scores with the newest model registered on-chain (indexed ModelRegistered → trust_models), falls back to v1, and a
 * pin must match the on-chain hash.
 */
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb, type TestDb } from '@chainpe-aevum/devkit';
import { MODEL_V1, MODEL_V2, specHash } from '@chainpe-aevum/trust-engine';
import { selectModel } from '../src/index.ts';

let t: TestDb;
const CHAIN = 44005;
const lines: string[] = [];
const logger = {
  info: (_: unknown, m?: string) => lines.push(`info ${m}`),
  warn: (_: unknown, m?: string) => lines.push(`warn ${m}`),
  error: () => {},
};

const register = (v: number, hash: string, removed = false) =>
  t.db
    .execute(sql`INSERT INTO trust_models (chain_id, model_version, spec_hash, block_number, block_hash, tx_hash, log_index, removed)
    VALUES (${CHAIN}, ${v}, ${hash}, ${v}, ${'0x' + 'a'.repeat(64)}, ${'0x' + v.toString(16).padStart(64, '0')}, 0, ${removed})
    ON CONFLICT (chain_id, model_version) DO UPDATE SET spec_hash = EXCLUDED.spec_hash, removed = EXCLUDED.removed`);

beforeAll(async () => {
  t = await createTestDb();
}, 120_000);
afterAll(async () => t?.drop());

describe('selectModel', () => {
  it('nothing registered → v1 with a warning', async () => {
    const r = await selectModel(t.db, CHAIN, { logger });
    expect(r).toMatchObject({ reason: 'fallback' });
    expect(r.spec).toBe(MODEL_V1);
    expect(lines.pop()).toMatch(/^warn .*falling back to v1/);
  });

  it('v1 registered → v1; v2 registered with the local hash → v2 (newest wins)', async () => {
    await register(1, specHash(MODEL_V1));
    expect((await selectModel(t.db, CHAIN, { logger })).spec).toBe(MODEL_V1);
    await register(2, specHash(MODEL_V2));
    const r = await selectModel(t.db, CHAIN, { logger });
    expect(r).toMatchObject({ reason: 'registered' });
    expect(r.spec).toBe(MODEL_V2);
    expect(lines.pop()).toBe('info trust model v2 (newest registered on-chain)');
  });

  it('a v2 registered with another hash (or reorged away) is skipped: v1', async () => {
    await register(2, `0x${'b'.repeat(64)}`);
    expect((await selectModel(t.db, CHAIN)).spec).toBe(MODEL_V1);
    await register(2, specHash(MODEL_V2), true);
    expect((await selectModel(t.db, CHAIN)).spec).toBe(MODEL_V1);
  });

  it('a pin must be a known model registered with the local hash', async () => {
    expect((await selectModel(t.db, CHAIN, { pin: 1 })).reason).toBe('pinned');
    await expect(selectModel(t.db, CHAIN, { pin: 2 })).rejects.toThrow(
      /not registered on-chain with the local spec hash/,
    );
    await expect(selectModel(t.db, CHAIN, { pin: 9 })).rejects.toThrow(/no model v9/);
    await register(2, specHash(MODEL_V2));
    expect((await selectModel(t.db, CHAIN, { pin: 1 })).spec).toBe(MODEL_V1); // pin v1 although v2 is registered
  });
});
