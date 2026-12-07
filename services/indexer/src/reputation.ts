/**
 * ReputationAggregator in the indexer path: after any change to a feedback entry, its request's
 * eligibility (FeedbackEligible, late or reorged) or its fetched file, the feedback of that requestId is recounted from scratch.
 * Like every projection this is a pure re-derivation, so replaying any range is a no-op.
 */
import { sql } from 'drizzle-orm';
import {
  countFeedback,
  feedbackKey,
  type Eligibility,
  type FeedbackRow,
  type FileState,
} from '@chainpe-aevum/trust-engine';
import type { Q } from './projections.ts';

interface FbDbRow {
  agent_id: string;
  client: string;
  feedback_index: string;
  request_id: string | null;
  revoked: boolean;
  feedback_uri: string | null;
  feedback_hash: string | null;
  file_ok: boolean | null;
  has_json: boolean;
  block_number: string;
  log_index: number;
  block_time: string | Date | null;
}

const secs = (d: string | Date | null) => (d ? Math.floor(new Date(d).getTime() / 1000) : 0);

/** none: no file/hash given; ok: hash + schema match; mismatch: fetched, hash differs; unavailable: not fetched (yet), unreachable, or bad schema */
export function fileState(r: Pick<FbDbRow, 'feedback_uri' | 'feedback_hash' | 'file_ok' | 'has_json'>): FileState {
  if (!r.feedback_uri || !r.feedback_hash) return 'none';
  if (r.file_ok === true) return 'ok';
  if (r.file_ok === false && !r.has_json) return 'mismatch';
  return 'unavailable';
}

/** Every payment's FeedbackEligible for `requestId`, earliest first (several payers may share a requestId). */
export async function loadEligibility(q: Q, chainId: number, requestId: string): Promise<Eligibility[]> {
  const evs = (
    await q.execute(sql`
      SELECT e.args, e.block_time, p.session_key FROM indexed_events e
      LEFT JOIN payments p ON p.chain_id = e.chain_id AND p.payment_id = lower(e.args->>'paymentId')
      WHERE e.chain_id = ${chainId} AND NOT e.removed AND e.event_name = 'FeedbackEligible'
        AND e.entity_keys @> ARRAY[${`request:${requestId}`}]::text[]
      ORDER BY e.block_number, e.log_index`)
  ).rows as Array<{ args: Record<string, string>; block_time: string | Date | null; session_key: string | null }>;
  const seen = new Set<string>();
  const out: Eligibility[] = [];
  for (const ev of evs) {
    const paymentId = String(ev.args.paymentId).toLowerCase();
    if (seen.has(paymentId)) continue; // one eligibility per payment (the first event)
    seen.add(paymentId);
    out.push({
      requestId,
      paymentId,
      payeeAgentId: String(ev.args.payeeAgentId),
      client: String(ev.args.client).toLowerCase(),
      sessionKey: ev.session_key ?? null,
      time: secs(ev.block_time),
    });
  }
  return out;
}

/** Recount every feedback entry naming `requestId` and write counted / rejection_reason. */
export async function recountRequestFeedback(q: Q, chainId: number, requestId: string): Promise<number> {
  const rid = requestId.toLowerCase();
  const rows = (
    await q.execute(sql`
      SELECT agent_id::text AS agent_id, client, feedback_index::text AS feedback_index, request_id, revoked, feedback_uri,
        feedback_hash, file_ok, file_json IS NOT NULL AS has_json, block_number::text AS block_number, log_index, block_time
      FROM reputation_feedback WHERE chain_id = ${chainId} AND request_id = ${rid} AND NOT removed`)
  ).rows as unknown as FbDbRow[];
  if (rows.length === 0) return 0;
  const elig = await loadEligibility(q, chainId, rid);
  const input: FeedbackRow[] = rows.map((r) => ({
    agentId: r.agent_id,
    client: r.client,
    feedbackIndex: r.feedback_index,
    requestId: r.request_id,
    revoked: r.revoked,
    fileState: fileState(r),
    block: parseInt(r.block_number, 10),
    logIndex: r.log_index,
    time: secs(r.block_time),
  }));
  const res = countFeedback(input, elig);
  for (const r of input) {
    const c = res.get(feedbackKey(r))!;
    await q.execute(sql`
      UPDATE reputation_feedback SET counted = ${c.counted}, rejection_reason = ${c.reason}
      WHERE chain_id = ${chainId} AND agent_id = ${r.agentId} AND client = ${r.client} AND feedback_index = ${r.feedbackIndex}
        AND (counted IS DISTINCT FROM ${c.counted} OR rejection_reason IS DISTINCT FROM ${c.reason})`);
  }
  return rows.length;
}

/** Feedback without a parseable `cp:<requestId>` tag can never count (rule 1). */
export async function markNoEligibility(
  q: Q,
  chainId: number,
  agentId: string,
  client: string,
  index: string,
): Promise<void> {
  await q.execute(sql`
    UPDATE reputation_feedback SET counted = false, rejection_reason = 'NO_ELIGIBILITY'
    WHERE chain_id = ${chainId} AND agent_id = ${agentId} AND client = ${client} AND feedback_index = ${index}`);
}
