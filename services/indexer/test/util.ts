/** Test helpers: a DB dump of every projection table, to compare a replayed / reorged DB with a fresh index. */
import { sql } from 'drizzle-orm';
import type { Db } from '@chainpe-aevum/db';

const TABLES: Array<[string, string, string]> = [
  // table, columns (time-dependent ones left out), order by
  [
    'agents',
    'chain_id, agent_id, owner, agent_wallet, agent_uri, registered_block, registered_at, finality, global_id',
    'agent_id',
  ],
  [
    'agent_identities',
    'agent_id, kind, key, value, actor, block_number, block_hash, tx_hash, log_index, finality',
    'block_number, log_index',
  ],
  ['agent_wallets', 'agent_id, address, role, first_seen_block, active', 'agent_id, role, address'],
  [
    'agent_services',
    'service_id, agent_id, name, category_hash, pay_to, token, price_atomic, modes, required_validator, min_validation_score, completion_window_s, review_window_s, endpoint, metadata_uri, metadata_hash, active, version, published_block, updated_block, finality',
    'service_id',
  ],
  [
    'payments',
    'payment_id, request_id, service_id, mode, payer, payer_agent_id, payee_agent_id, pay_to, amount_atomic, refunded_atomic, relayer, session_key, refund_credited_atomic, escrow_status, receipt_status, contract, block_number, block_hash, tx_hash, log_index, finality',
    'payment_id',
  ],
  ['payment_receipts', 'payment_id, tx_hash, block_number, gas_used, effective_gas_price, finality', 'payment_id'],
  [
    'service_requests',
    'request_id, payment_id, service_id, provider_agent_id, consumer_agent_id, payer, mode, status, amount_atomic, evidence_hash, validation_request_hash, evidence_uri, completion_deadline, review_deadline, dispute_deadline, outcome, payer_share_bps, feedback_eligible, evidence_level, terminal_at, last_actor',
    'request_id',
  ],
  [
    'disputes',
    'payment_id, request_id, opener, reason_hash, reason_uri, status, dispute_deadline, payer_share_bps, ruling_hash, opened_block, resolved_block',
    'payment_id',
  ],
  [
    'reputation_feedback',
    'agent_id, client, feedback_index, value, value_decimals, tag1, tag2, request_id, revoked, counted, rejection_reason, block_number, block_hash, finality',
    'agent_id, client, feedback_index',
  ],
  [
    'reputation_responses',
    'agent_id, client, feedback_index, responder, response_uri, block_number, log_index',
    'block_number, log_index',
  ],
  [
    'validation_records',
    'request_hash, agent_id, validator, request_uri, payment_id, response, response_uri, tag, block_number, finality',
    'request_hash',
  ],
  [
    'spending_policies',
    'session_key, owner, agent_id, config, spent_total_atomic, active, frozen, created_block, updated_block, block_number, block_hash, tx_hash, log_index, finality',
    'session_key',
  ],
  ['policy_allowlists', 'session_key, kind, value, allowed', 'session_key, kind, value'],
  ['policy_balances', 'owner, balance_atomic, frozen, updated_block', 'owner'],
  [
    'indexed_events',
    'block_number, block_hash, tx_hash, log_index, address, stream, event_name, args, entity_keys, finality',
    'block_number, log_index',
  ],
];

export async function dumpProjections(db: Db): Promise<Record<string, unknown[]>> {
  const out: Record<string, unknown[]> = {};
  for (const [t, cols, order] of TABLES) {
    const where = t === 'indexed_events' ? sql.raw('WHERE NOT removed') : sql.raw('');
    out[t] = (
      await db.execute(sql`SELECT ${sql.raw(cols)} FROM ${sql.raw(t)} ${where} ORDER BY ${sql.raw(order)}`)
    ).rows;
  }
  return out;
}

export async function one<T = Record<string, unknown>>(db: Db, q: ReturnType<typeof sql>): Promise<T> {
  const r = (await db.execute(q)).rows[0];
  if (!r) throw new Error('no row');
  return r as T;
}
