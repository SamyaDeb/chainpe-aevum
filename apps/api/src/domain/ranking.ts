/**
 * `ranking.changed`: which services moved in a category's default marketplace listing.
 *
 * The query class is the **default listing of one category**: `GET /services?category=<slug>` with no text query, no other filters,
 * `sort=rank`, CRITICAL hidden (packages/agent-discovery `rankServices`). Positions are 1-based; `null` = not listed (hidden or absent).
 * Only services whose position changed **within the top TOP_N** (old or new position ≤ 20) are reported;
 * moves further down the list are not announced. Other query classes (text search, price filters) are not tracked: a dashboard
 * that receives any `ranking.changed` refetches its own query.
 */
import { rankServices, type Candidate } from '@chainpe-aevum/agent-discovery';

export const TOP_N = 20;

export interface RankChange {
  category: string;
  serviceId: string;
  agentId: string;
  oldRank: number | null;
  newRank: number | null;
}

export interface ScoreOverride {
  score: number | null;
  confidence: number | null;
}

/** 1-based positions by serviceId. */
export function positions(order: readonly string[]): Map<string, number> {
  return new Map(order.map((id, i) => [id, i + 1]));
}

/** The services whose position differs between two orderings (union of both, sorted by new rank, then old rank, then serviceId). */
export function positionChanges(
  category: string,
  before: readonly string[],
  after: readonly string[],
  agentOf: (serviceId: string) => string,
): RankChange[] {
  const b = positions(before);
  const a = positions(after);
  const ids = [...new Set([...before, ...after])];
  const out: RankChange[] = [];
  for (const id of ids) {
    const oldRank = b.get(id) ?? null;
    const newRank = a.get(id) ?? null;
    if (oldRank !== newRank) out.push({ category, serviceId: id, agentId: agentOf(id), oldRank, newRank });
  }
  const k = (x: number | null) => (x === null ? Number.MAX_SAFE_INTEGER : x);
  return out
    .filter((c) => Math.min(k(c.oldRank), k(c.newRank)) <= TOP_N)
    .sort(
      (x, y) =>
        k(x.newRank) - k(y.newRank) ||
        k(x.oldRank) - k(y.oldRank) ||
        (x.serviceId < y.serviceId ? -1 : x.serviceId > y.serviceId ? 1 : 0),
    );
}

/**
 * Old vs new default ranking of one category's candidates. `previous` holds the scores the updated agents had before this trust run
 * (the second-latest trust_score_history row; `null` score for an agent scored for the first time). Every other candidate keeps its
 * current score in both orderings, so only the trust run's effect is measured.
 */
export function rankingChanges<C extends Candidate & { agentId: string }>(
  category: string,
  current: readonly C[],
  previous: ReadonlyMap<string, ScoreOverride>,
): RankChange[] {
  const old = current.map((c) => {
    const p = previous.get(c.agentId);
    return p ? { ...c, score: p.score, confidence: p.confidence } : c;
  });
  const order = (list: readonly C[]) => rankServices(list).map((r) => r.candidate.serviceId);
  const agent = new Map(current.map((c) => [c.serviceId, c.agentId]));
  return positionChanges(category, order(old), order(current), (id) => agent.get(id) ?? '0');
}
