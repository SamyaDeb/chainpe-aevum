/** AC: the committed migrations apply to an empty database; the schema matches; money is numeric(78,0). */
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb, type TestDb } from '@chainpe-aevum/devkit';
import { migrate } from '../src/index.ts';

const TABLES = [
  'users',
  'siwe_nonces',
  'sessions',
  'api_keys',
  'idempotency_keys',
  'tokens',
  'agents',
  'agent_identities',
  'agent_wallets',
  'agent_services',
  'service_probes',
  'service_requests',
  'payment_intents',
  'payments',
  'payment_receipts',
  'reputation_feedback',
  'reputation_responses',
  'validation_records',
  'disputes',
  'trust_scores',
  'trust_score_history',
  'trust_risk_flags',
  'trust_overrides',
  'trust_runs',
  'agent_clusters',
  'agent_counterparties',
  'spending_policies',
  'policy_allowlists',
  'policy_balances',
  'indexed_events',
  'indexer_cursors',
  'block_headers',
  'evidence_objects',
  'jobs',
  'relayer_nonces',
  'relayer_state',
  'audit_log',
];

let t: TestDb;
beforeAll(async () => {
  t = await createTestDb({ migrated: false });
}, 120_000);
afterAll(async () => t?.drop());

describe('migrations', () => {
  it('apply on an empty database, twice (idempotent)', async () => {
    await migrate(t.db);
    await migrate(t.db);
    const rows = await t.db.execute(
      sql`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`,
    );
    const names = new Set((rows.rows as Array<{ table_name: string }>).map((r) => r.table_name));
    for (const name of TABLES) expect(names.has(name), name).toBe(true);
  });

  it('stores every money column as numeric(78,0)', async () => {
    const rows = await t.db.execute(sql`
      SELECT table_name, column_name, data_type, numeric_precision, numeric_scale FROM information_schema.columns
      WHERE table_schema = 'public' AND (column_name LIKE '%_atomic' OR column_name IN ('agent_id','payer_agent_id','payee_agent_id'))`);
    expect(rows.rows.length).toBeGreaterThan(20);
    for (const r of rows.rows as Array<{
      table_name: string;
      column_name: string;
      data_type: string;
      numeric_precision: number;
      numeric_scale: number;
    }>) {
      expect([r.table_name, r.column_name, r.data_type, r.numeric_precision, r.numeric_scale]).toEqual([
        r.table_name,
        r.column_name,
        'numeric',
        78,
        0,
      ]);
    }
  });

  it('enforces the evm_address / bytes32 domains and lower-case addresses', async () => {
    await expect(t.db.execute(sql`SELECT '0xABCDEF0000000000000000000000000000000001'::evm_address`)).rejects.toThrow();
    await expect(t.db.execute(sql`SELECT 'nope'::bytes32`)).rejects.toThrow();
    const ok = await t.db.execute(
      sql`SELECT '0xabcdef0000000000000000000000000000000001'::evm_address = '0xABCDEF0000000000000000000000000000000001'::citext AS eq`,
    );
    expect((ok.rows[0] as { eq: boolean }).eq).toBe(true);
  });

  it('round-trips a uint256 amount without precision loss and keeps the indexed_events PK (chain_id, tx_hash, log_index)', async () => {
    const max = (1n << 256n) - 1n;
    await t.db.execute(
      sql`INSERT INTO policy_balances (chain_id, owner, balance_atomic) VALUES (31337, '0x0000000000000000000000000000000000000001', ${max.toString()})`,
    );
    const r = await t.db.execute(sql`SELECT balance_atomic::text AS v FROM policy_balances`);
    expect(BigInt((r.rows[0] as { v: string }).v)).toBe(max);
    const pk = await t.db.execute(sql`
      SELECT a.attname FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
      WHERE i.indrelid = 'indexed_events'::regclass AND i.indisprimary ORDER BY array_position(i.indkey, a.attnum)`);
    expect((pk.rows as Array<{ attname: string }>).map((x) => x.attname)).toEqual(['chain_id', 'tx_hash', 'log_index']);
  });

  it('allows one live intent per request (partial unique index)', async () => {
    const ins = (hash: string, status: string) =>
      t.db.execute(sql`
      INSERT INTO payment_intents (chain_id, intent_hash, request_id, target, intent, amount_atomic, status, valid_before)
      VALUES (31337, ${hash}, ${'0x' + '11'.repeat(32)}, '0x0000000000000000000000000000000000000002', '{}'::jsonb, 1, ${status}::intent_status, now())`);
    await ins('0x' + 'a1'.repeat(32), 'failed');
    await ins('0x' + 'a2'.repeat(32), 'created');
    await expect(ins('0x' + 'a3'.repeat(32), 'signed')).rejects.toThrow();
  });
});
