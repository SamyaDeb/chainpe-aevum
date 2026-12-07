/**
 * addresses of interest = owners/agentWallets + every non-vault payer + their first funders up to FUNDING_ANCESTOR_DEPTH levels.
 */
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb, type TestDb } from '@chainpe-aevum/devkit';
import { addressesOfInterest, firstFunderOf, FUNDING_ANCESTOR_DEPTH } from '../src/funding.ts';

const C = 31337;
const A = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const H = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;
let t: TestDb;

const fund = (from: string, to: string, block: number, log = 0) =>
  t.db
    .execute(sql`INSERT INTO funding_transfers (chain_id, tx_hash, log_index, from_address, to_address, token, value_atomic,
    block_number, source) VALUES (${C}, ${H(block * 100 + log)}, ${log}, ${from}, ${to}, 'native', 1, ${block}, 'log')`);
const pay = (n: number, payer: string, session: string | null) =>
  t.db
    .execute(sql`INSERT INTO payments (chain_id, payment_id, request_id, service_id, mode, payer, payer_agent_id, payee_agent_id, pay_to,
    token, amount_atomic, session_key, contract, block_number, block_hash, tx_hash, log_index, finality)
    VALUES (${C}, ${H(n)}, ${H(1000 + n)}, ${H(2000)}, 'direct', ${payer}, 0, 1, ${A(9)}, ${A(8)}, 1, ${session}, ${A(7)}, ${n},
      ${H(3000)}, ${H(4000 + n)}, 0, 'confirmed')`);

beforeAll(async () => {
  t = await createTestDb();
  await t.db.execute(sql`INSERT INTO agent_wallets (chain_id, agent_id, address, role, first_seen_block, active)
    VALUES (${C}, 1, ${A(1)}, 'owner', 1, true)`);
  await pay(1, A(2), null); // an agentless EOA payer
  await pay(2, A(3), A(30)); // a vault payment: payer = the PaymentPolicy contract → not of interest
  // A(1) ← A(10) ← A(11) ← A(12) ← A(13); A(2) ← A(10) (first), later A(20)
  await fund(A(10), A(1), 5);
  await fund(A(11), A(10), 4);
  await fund(A(12), A(11), 3);
  await fund(A(13), A(12), 2);
  await fund(A(10), A(2), 6);
  await fund(A(20), A(2), 7);
}, 120_000);
afterAll(async () => t?.drop());

describe('addresses of interest', () => {
  it('owners, non-vault payers and their funders up to depth 2', async () => {
    expect(FUNDING_ANCESTOR_DEPTH).toBe(2);
    const got = await addressesOfInterest(t.db, C);
    expect(got).toEqual([A(1), A(2), A(10), A(11)].sort());
    expect(got).not.toContain(A(3)); // the vault
    expect(got).not.toContain(A(12)); // depth 3: the walk only needs its address, not its history
    expect(got).not.toContain(A(20)); // not a first funder
  });

  it('firstFunderOf: earliest non-removed inbound transfer', async () => {
    expect(await firstFunderOf(t.db, C, A(2))).toBe(A(10));
    await t.db.execute(
      sql`UPDATE funding_transfers SET removed = true WHERE to_address = ${A(2)} AND from_address = ${A(10)}`,
    );
    expect(await firstFunderOf(t.db, C, A(2))).toBe(A(20));
    expect(await firstFunderOf(t.db, C, A(99))).toBeNull();
  });
});
