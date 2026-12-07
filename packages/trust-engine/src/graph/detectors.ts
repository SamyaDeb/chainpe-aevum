/**
 * CounterpartyGraphAnalyzer: reciprocal feedback, circular flows (bounded DFS),
 * collusion rings (greedy peeling on the cluster-collapsed graph), wash patterns, and the ANOMALY z-score log.
 * All detectors are deterministic: inputs are sorted, ties break on ids.
 */
import type { Hex } from 'viem';
import type { ModelSpec } from '../spec.ts';
import { cmpId, type FeedbackFact, type RequestFact } from '../world.ts';

const H = 3600;
const DAY = 86_400;

export interface PaidEdge {
  requestId: Hex;
  from: string;
  to: string;
  time: number;
  amount: bigint;
}

export interface RatedEdge {
  from: string;
  to: string;
  value: number;
  time: number;
}

/** Agent-to-agent PAID edges (payer agent → payee agent), sorted by (time, requestId). */
export function paidEdges(requests: RequestFact[], consumerOf: (r: RequestFact) => string | null): PaidEdge[] {
  const out: PaidEdge[] = [];
  for (const r of requests) {
    const c = consumerOf(r);
    if (!c || c === r.provider) continue;
    out.push({ requestId: r.requestId, from: c, to: r.provider, time: r.paidAt, amount: BigInt(r.amountAtomic) });
  }
  return out.sort((a, b) => a.time - b.time || (a.requestId < b.requestId ? -1 : 1));
}

export function ratedEdges(feedback: FeedbackFact[], clientOf: (f: FeedbackFact) => string | null): RatedEdge[] {
  const out: RatedEdge[] = [];
  for (const f of feedback) {
    const c = clientOf(f);
    if (!c || f.revoked || c === f.agentId) continue;
    out.push({ from: c, to: f.agentId, value: f.value, time: f.time });
  }
  return out.sort((a, b) => a.time - b.time || cmpId(a.from, b.from) || cmpId(a.to, b.to));
}

const pairKey = (a: string, b: string) => (cmpId(a, b) < 0 ? `${a}|${b}` : `${b}|${a}`);

// ---------------------------------------------------------------- reciprocal feedback
export interface ReciprocalHit {
  a: string;
  b: string;
  aToB: number;
  bToA: number;
  hoursApart: number;
  mutualShareA: number;
  mutualShareB: number;
}

export function detectReciprocal(
  rated: RatedEdge[],
  paid: PaidEdge[],
  spec: ModelSpec,
  evalTime: number,
): ReciprocalHit[] {
  const r = spec.flags.RECIPROCAL_FEEDBACK;
  const jobsFrom = evalTime - r.jobsWindowDays * DAY;
  const jobs = new Map<string, number>();
  const mutual = new Map<string, number>();
  for (const e of paid) {
    if (e.time < jobsFrom || e.time > evalTime) continue;
    jobs.set(e.from, (jobs.get(e.from) ?? 0) + 1);
    jobs.set(e.to, (jobs.get(e.to) ?? 0) + 1);
    const k = pairKey(e.from, e.to);
    mutual.set(k, (mutual.get(k) ?? 0) + 1);
  }
  const high = rated.filter((e) => e.value >= r.minValue);
  const byDir = new Map<string, RatedEdge[]>();
  for (const e of high)
    (byDir.get(`${e.from}>${e.to}`) ?? byDir.set(`${e.from}>${e.to}`, []).get(`${e.from}>${e.to}`)!).push(e);
  const hits = new Map<string, ReciprocalHit>();
  for (const e of high) {
    const k = pairKey(e.from, e.to);
    if (hits.has(k)) continue;
    const back = (byDir.get(`${e.to}>${e.from}`) ?? []).find((b) => Math.abs(b.time - e.time) <= r.withinDays * DAY);
    if (!back) continue;
    const m = mutual.get(k) ?? 0;
    const sa = m / Math.max(1, jobs.get(e.from) ?? 0);
    const sb = m / Math.max(1, jobs.get(e.to) ?? 0);
    if (!(sa > r.mutualShare || sb > r.mutualShare)) continue;
    const [a, b, ab, ba] =
      cmpId(e.from, e.to) < 0 ? [e.from, e.to, e.value, back.value] : [e.to, e.from, back.value, e.value];
    hits.set(k, {
      a,
      b,
      aToB: ab,
      bToA: ba,
      hoursApart: Math.round((Math.abs(back.time - e.time) / H) * 100) / 100,
      mutualShareA: Math.round((a === e.from ? sa : sb) * 1e4) / 1e4,
      mutualShareB: Math.round((a === e.from ? sb : sa) * 1e4) / 1e4,
    });
  }
  return [...hits.values()];
}

// ---------------------------------------------------------------- circular flows
export interface CycleHit {
  members: string[];
  /** hop order */
  path: string[];
  requestIds: Hex[];
  spanSeconds: number;
}

/**
 * Bounded DFS (length 2..maxLength) over PAID edges. A cycle counts when every hop is no earlier than the previous one,
 * the last hop is within windowHours of the first, and every hop's amount is within ±amountTolerance of the first hop's.
 * Expansions are capped (spec maxExpansions); `capped` says the cap was hit.
 */
export function detectCycles(
  paid: PaidEdge[],
  spec: ModelSpec,
): { cycles: CycleHit[]; expansions: number; capped: boolean } {
  const c = spec.flags.CIRCULAR_FLOW;
  const win = c.windowHours * H;
  const tolPerMille = BigInt(Math.round(c.amountTolerance * 1000));
  const out = new Map<string, PaidEdge[]>();
  for (const e of paid) (out.get(e.from) ?? out.set(e.from, []).get(e.from)!).push(e); // already time-sorted
  const firstAtOrAfter = (list: PaidEdge[], t: number) => {
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (list[mid]!.time < t) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  let expansions = 0;
  let capped = false;
  const found = new Map<string, CycleHit>();
  for (const e0 of paid) {
    if (capped) break;
    const start = e0.from;
    const within = (a: bigint) => {
      const d = a > e0.amount ? a - e0.amount : e0.amount - a;
      return d * 1000n <= e0.amount * tolPerMille;
    };
    const path: PaidEdge[] = [e0];
    const visited = new Set([start, e0.to]);
    const dfs = (node: string, last: number): void => {
      const list = out.get(node) ?? [];
      for (let i = firstAtOrAfter(list, last); i < list.length; i++) {
        const e = list[i]!;
        if (e.time > e0.time + win) break;
        if (++expansions > c.maxExpansions) {
          capped = true;
          return;
        }
        if (e.requestId === e0.requestId || !within(e.amount)) continue;
        if (e.to === start && path.length + 1 >= c.minLength) {
          const hops = [...path, e];
          const ids = hops.map((h) => h.requestId);
          const key = [...ids].sort().join(',');
          if (!found.has(key))
            found.set(key, {
              members: [...new Set(hops.map((h) => h.from))].sort(cmpId),
              path: hops.map((h) => h.from),
              requestIds: ids,
              spanSeconds: e.time - e0.time,
            });
          continue;
        }
        if (path.length + 1 >= c.maxLength || visited.has(e.to)) continue;
        visited.add(e.to);
        path.push(e);
        dfs(e.to, e.time);
        path.pop();
        visited.delete(e.to);
        if (capped) return;
      }
    };
    dfs(e0.to, e0.time);
  }
  return { cycles: [...found.values()], expansions: Math.min(expansions, c.maxExpansions), capped };
}

// ---------------------------------------------------------------- collusion rings
export interface RingHit {
  /** cluster-collapsed node ids */
  nodes: string[];
  density: number;
  internalWeight: number;
  externalWeight: number;
}

/**
 * Greedy peeling (Charikar) on the 30-day PAID ∪ RATED graph collapsed by cluster. Within each connected component, nodes
 * are peeled by smallest internal weighted degree (ties: largest id first); every intermediate set of ≥ minSize nodes is a
 * candidate. A candidate is a ring when its edge density ≥ minDensity, internal/external weight ≥ ratio, and money flows
 * around inside it (every node both pays and is paid by a node of the set: closed flow, addition). The best
 * candidate (highest internal weight per node, then larger) is reported, removed, and the search repeats on the rest.
 */
export function detectRings(
  paid: PaidEdge[],
  rated: RatedEdge[],
  nodeOf: (agentId: string) => string,
  spec: ModelSpec,
  evalTime: number,
): RingHit[] {
  const r = spec.flags.COLLUSION_RING;
  const from = evalTime - r.windowDays * DAY;
  const adj = new Map<string, Map<string, number>>();
  const pays = new Map<string, Set<string>>();
  const addW = (a: string, b: string) => {
    if (a === b) return;
    for (const [x, y] of [
      [a, b],
      [b, a],
    ] as const) {
      const m = adj.get(x) ?? adj.set(x, new Map()).get(x)!;
      m.set(y, (m.get(y) ?? 0) + 1);
    }
  };
  for (const e of paid) {
    if (e.time < from || e.time > evalTime) continue;
    const a = nodeOf(e.from);
    const b = nodeOf(e.to);
    if (a === b) continue;
    addW(a, b);
    (pays.get(a) ?? pays.set(a, new Set()).get(a)!).add(b);
  }
  for (const e of rated) if (e.time >= from && e.time <= evalTime) addW(nodeOf(e.from), nodeOf(e.to));

  const remaining = new Set([...adj.keys()].sort());
  const hits: RingHit[] = [];
  for (;;) {
    // connected components of the remaining graph
    const seen = new Set<string>();
    let best: (RingHit & { score: number }) | null = null;
    for (const s of remaining) {
      if (seen.has(s)) continue;
      const comp: string[] = [];
      const stack = [s];
      seen.add(s);
      while (stack.length) {
        const x = stack.pop()!;
        comp.push(x);
        for (const y of adj.get(x)!.keys())
          if (remaining.has(y) && !seen.has(y)) {
            seen.add(y);
            stack.push(y);
          }
      }
      if (comp.length < r.minSize) continue;
      const cand = peel(comp, adj, pays, r);
      if (
        cand &&
        (!best || cand.score > best.score || (cand.score === best.score && cand.nodes.length > best.nodes.length))
      )
        best = cand;
    }
    if (!best) break;
    hits.push({
      nodes: best.nodes,
      density: best.density,
      internalWeight: best.internalWeight,
      externalWeight: best.externalWeight,
    });
    for (const n of best.nodes) remaining.delete(n);
  }
  return hits;
}

function peel(
  comp: string[],
  adj: Map<string, Map<string, number>>,
  pays: Map<string, Set<string>>,
  r: ModelSpec['flags']['COLLUSION_RING'],
): (RingHit & { score: number }) | null {
  const S = new Set(comp);
  const deg = new Map<string, number>(); // internal weighted degree
  let internalW = 0;
  let edges = 0;
  let externalW = 0;
  for (const x of comp)
    for (const [y, w] of adj.get(x)!) {
      if (S.has(y)) {
        deg.set(x, (deg.get(x) ?? 0) + w);
        if (x < y) {
          internalW += w;
          edges++;
        }
      } else externalW += w;
    }
  let best: (RingHit & { score: number }) | null = null;
  const closed = () => {
    const paidIn = new Set<string>();
    for (const x of S) {
      let out = false;
      for (const y of pays.get(x) ?? [])
        if (S.has(y)) {
          out = true;
          paidIn.add(y);
        }
      if (!out) return false;
    }
    for (const x of S) if (!paidIn.has(x)) return false;
    return true;
  };
  while (S.size >= r.minSize) {
    const n = S.size;
    const density = edges / ((n * (n - 1)) / 2);
    const ratio = externalW === 0 ? Infinity : internalW / externalW;
    if (density >= r.minDensity && ratio >= r.minInternalExternalRatio && closed()) {
      const score = internalW / n;
      if (!best || score > best.score || (score === best.score && n > best.nodes.length))
        best = {
          nodes: [...S].sort(),
          density: Math.round(density * 1e4) / 1e4,
          internalWeight: internalW,
          externalWeight: externalW,
          score,
        };
    }
    // peel the node with the smallest internal degree (ties: largest id)
    let pick = '';
    let pd = Infinity;
    for (const x of S) {
      const d = deg.get(x) ?? 0;
      if (d < pd || (d === pd && x > pick)) {
        pick = x;
        pd = d;
      }
    }
    S.delete(pick);
    for (const [y, w] of adj.get(pick)!) {
      if (S.has(y)) {
        deg.set(y, deg.get(y)! - w);
        internalW -= w;
        edges--;
        externalW += w; // the edge now leaves S
      } else if (y !== pick) externalW -= w; // the edge left S through `pick`, now outside entirely
    }
  }
  return best;
}

// ---------------------------------------------------------------- wash pattern
export interface WashHit {
  provider: string;
  consumerNode: string;
  consumers: string[];
  jobs: number;
  requestIds: Hex[];
  windowStart: number;
}

export function detectWash(
  requests: RequestFact[],
  consumerOf: (r: RequestFact) => string | null,
  nodeOf: (id: string) => string,
  spec: ModelSpec,
): WashHit[] {
  const w = spec.flags.WASH_PATTERN;
  const groups = new Map<string, RequestFact[]>();
  for (const q of [...requests].sort((a, b) => a.paidAt - b.paidAt || (a.requestId < b.requestId ? -1 : 1))) {
    const c = consumerOf(q);
    if (!c || q.confirmedAt === null) continue;
    if (BigInt(q.amountAtomic) !== BigInt(q.priceAtomic)) continue;
    if (q.confirmedAt - q.paidAt >= w.maxConfirmSeconds) continue;
    const k = `${q.provider}|${nodeOf(c)}`;
    (groups.get(k) ?? groups.set(k, []).get(k)!).push(q);
  }
  const hits: WashHit[] = [];
  for (const [k, list] of [...groups].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    for (let i = 0, j = 0; i < list.length; i++) {
      while (list[i]!.paidAt - list[j]!.paidAt > w.windowHours * H) j++;
      if (i - j + 1 >= w.minJobs) {
        const win = list.slice(j, i + 1);
        const [provider, consumerNode] = k.split('|') as [string, string];
        hits.push({
          provider,
          consumerNode,
          consumers: [...new Set(win.map((q) => consumerOf(q)!))].sort(cmpId),
          jobs: win.length,
          requestIds: win.map((q) => q.requestId),
          windowStart: list[j]!.paidAt,
        });
        break;
      }
    }
  }
  return hits;
}

// ---------------------------------------------------------------- anomaly log (no automatic flag in v1)
export interface Anomaly {
  agentId: string;
  day: number;
  count: number;
  mean: number;
  std: number;
  z: number | 'inf';
}

export function detectAnomalies(feedback: FeedbackFact[], spec: ModelSpec, evalTime: number): Anomaly[] {
  const a = spec.anomaly;
  const today = Math.floor(evalTime / DAY);
  const per = new Map<string, Map<number, number>>();
  for (const f of feedback) {
    if (!f.counted || f.revoked) continue;
    const d = Math.floor(f.time / DAY);
    if (d > today || d < today - a.baselineDays) continue;
    const m = per.get(f.agentId) ?? per.set(f.agentId, new Map()).get(f.agentId)!;
    m.set(d, (m.get(d) ?? 0) + 1);
  }
  const out: Anomaly[] = [];
  for (const [agentId, m] of [...per].sort((x, y) => cmpId(x[0], y[0]))) {
    const count = m.get(today) ?? 0;
    if (count < a.minItems) continue;
    const base: number[] = [];
    for (let d = today - a.baselineDays; d < today; d++) base.push(m.get(d) ?? 0);
    const mean = base.reduce((s, x) => s + x, 0) / base.length;
    const std = Math.sqrt(base.reduce((s, x) => s + (x - mean) ** 2, 0) / base.length);
    const z = std > 0 ? (count - mean) / std : count > mean ? Infinity : 0;
    if (z > a.minZ)
      out.push({
        agentId,
        day: today,
        count,
        mean: Math.round(mean * 1e4) / 1e4,
        std: Math.round(std * 1e4) / 1e4,
        z: z === Infinity ? 'inf' : Math.round(z * 1e4) / 1e4,
      });
  }
  return out;
}
