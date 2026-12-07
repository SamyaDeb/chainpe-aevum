/**
 * ReputationAggregator. Pure: the indexer passes the feedback rows of one requestId plus
 * the eligibility facts of every payment of that requestId and writes back `counted` / `rejection_reason`.
 *
 * a requestId is unique per (payer, payerAgentId) on chain, so several payments (FeedbackEligible events) may share one.
 * Each feedback entry is matched to the eligibility with its payee agent and its client (or the paying session key); rule 3
 * then applies per matched payment. With one eligibility per requestId (everything before) the result is unchanged.
 *
 * Rules, checked in this order for each entry: 1 NO_ELIGIBILITY, 2 CLIENT_MISMATCH, 4 REVOKED, 5 HASH_MISMATCH, 6 TOO_LATE;
 * then rule 3 over the survivors: the earliest (block, logIndex) counts, later ones are DUPLICATE_FOR_REQUEST. Revoking the
 * counted one makes the next earliest survivor counted (revoke-and-re-rate). An unreachable file (or a file not fetched yet, or a
 * hash-matching file that fails the schema) counts at weight × 0.5 with reason FILE_UNAVAILABLE (not a rejection).
 */
export type RejectionReason =
  'NO_ELIGIBILITY' | 'CLIENT_MISMATCH' | 'DUPLICATE_FOR_REQUEST' | 'REVOKED' | 'HASH_MISMATCH' | 'TOO_LATE';
export type CountReason = RejectionReason | 'FILE_UNAVAILABLE';

/** file state from reputation_feedback: no URI/hash, fetched and matching, hash mismatch, or not fetched / unreachable / bad schema */
export type FileState = 'none' | 'ok' | 'mismatch' | 'unavailable';

export interface FeedbackRow {
  agentId: string;
  client: string;
  feedbackIndex: string;
  requestId: string | null;
  revoked: boolean;
  fileState: FileState;
  block: number;
  logIndex: number;
  time: number;
}

export interface Eligibility {
  requestId: string;
  /** FeedbackEligible.paymentId: the unit rule 3 counts per; absent = one payment per requestId */
  paymentId?: string;
  payeeAgentId: string;
  /** FeedbackEligible.client (lower-case) */
  client: string;
  /** PaymentPolicy session key that paid (payments.session_key), if any */
  sessionKey: string | null;
  time: number;
}

export interface CountResult {
  counted: boolean;
  reason: CountReason | null;
}

export const TOO_LATE_SECONDS = 30 * 86_400;

const keyOf = (r: FeedbackRow) => `${r.agentId}:${r.client.toLowerCase()}:${r.feedbackIndex}`;

const eligKey = (e: Eligibility) =>
  e.paymentId ?? `${e.requestId.toLowerCase()}:${e.payeeAgentId}:${e.client.toLowerCase()}`;

/** Apply the counting rules to every feedback row of one requestId (rows may name other requestIds: they are not touched).
 * `elig`: the eligibility of each payment of that requestId, earliest first (a single one or null as before). */
export function countFeedback(
  rows: FeedbackRow[],
  elig: Eligibility | readonly Eligibility[] | null,
): Map<string, CountResult> {
  const eligs: readonly Eligibility[] = elig === null ? [] : Array.isArray(elig) ? elig : [elig as Eligibility];
  const out = new Map<string, CountResult>();
  const survivors: Array<[FeedbackRow, string]> = []; // with the matched payment, in (block, logIndex) order
  for (const r of [...rows].sort((a, b) => a.block - b.block || a.logIndex - b.logIndex)) {
    const client = r.client.toLowerCase();
    const rid = r.requestId?.toLowerCase();
    const forPayee = eligs.filter((e) => rid === e.requestId.toLowerCase() && r.agentId === e.payeeAgentId);
    const e = forPayee.find((x) => client === x.client.toLowerCase() || client === x.sessionKey?.toLowerCase());
    let reason: RejectionReason | null = null;
    if (!rid || forPayee.length === 0) reason = 'NO_ELIGIBILITY';
    else if (!e) reason = 'CLIENT_MISMATCH';
    else if (r.revoked) reason = 'REVOKED';
    else if (r.fileState === 'mismatch') reason = 'HASH_MISMATCH';
    else if (r.time - e.time > TOO_LATE_SECONDS) reason = 'TOO_LATE';
    if (reason || !e) out.set(keyOf(r), { counted: false, reason: reason ?? 'NO_ELIGIBILITY' });
    else survivors.push([r, eligKey(e)]);
  }
  const seen = new Set<string>();
  for (const [r, k] of survivors) {
    out.set(
      keyOf(r),
      seen.has(k)
        ? { counted: false, reason: 'DUPLICATE_FOR_REQUEST' }
        : { counted: true, reason: r.fileState === 'unavailable' ? 'FILE_UNAVAILABLE' : null },
    );
    seen.add(k);
  }
  return out;
}

export const feedbackKey = keyOf;

// ---------------------------------------------------------------- aggregation (§6)
export interface AggregateRow {
  tag1: string;
  value: number;
  counted: boolean;
  reason: CountReason | null;
  time: number;
}

export interface Aggregate {
  countCounted: number;
  countRejected: Partial<Record<RejectionReason, number>>;
  meanValue: number | null;
  lastFeedbackAt: number | null;
  histogram: [number, number, number, number, number];
}

/** Per category (tag1) and overall. meanValue is decay-weighted (half-life halfLifeDays) over counted entries. */
export function aggregateFeedback(
  rows: AggregateRow[],
  evalTime: number,
  halfLifeDays = 45,
): { overall: Aggregate; byTag: Record<string, Aggregate> } {
  const agg = (list: AggregateRow[]): Aggregate => {
    const a: Aggregate = {
      countCounted: 0,
      countRejected: {},
      meanValue: null,
      lastFeedbackAt: null,
      histogram: [0, 0, 0, 0, 0],
    };
    let sw = 0;
    let swx = 0;
    for (const r of list) {
      a.lastFeedbackAt = Math.max(a.lastFeedbackAt ?? 0, r.time);
      if (!r.counted) {
        const reason = r.reason as RejectionReason;
        a.countRejected[reason] = (a.countRejected[reason] ?? 0) + 1;
        continue;
      }
      a.countCounted++;
      const v = Math.min(100, Math.max(0, r.value));
      a.histogram[Math.min(4, Math.floor(v / 20))]!++;
      const w = Math.pow(2, -Math.max(0, evalTime - r.time) / 86_400 / halfLifeDays);
      sw += w;
      swx += w * v;
    }
    a.meanValue = sw > 0 ? Math.round((swx / sw) * 1e4) / 1e4 : null;
    return a;
  };
  const tags = [...new Set(rows.map((r) => r.tag1))].sort();
  return { overall: agg(rows), byTag: Object.fromEntries(tags.map((t) => [t, agg(rows.filter((r) => r.tag1 === t))])) };
}
