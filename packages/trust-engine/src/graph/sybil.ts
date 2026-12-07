/**
 * SybilDetectionService: FUNDED edges, union-find wallet clustering, SYBIL_CLUSTER.
 * Two agents merge when any strong signal holds, or two different weak signals hold, for that pair.
 */
import type { ModelSpec } from '../spec.ts';
import { addressIndex, addressNode, cmpId, type TrustConfig, type World } from '../world.ts';

export class UnionFind {
  private readonly parent = new Map<string, string>();
  find(x: string): string {
    let p = this.parent.get(x) ?? x;
    if (p === x) return x;
    p = this.find(p);
    this.parent.set(x, p);
    return p;
  }
  /** union keeps the numerically smallest agentId as root, so cluster ids are deterministic */
  union(a: string, b: string): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra === rb) return;
    if (cmpId(ra, rb) < 0) this.parent.set(rb, ra);
    else this.parent.set(ra, rb);
  }
}

export type Signal =
  | 'same_owner'
  | 'wallet_link'
  | 'common_funder'
  | 'direct_funding'
  | 'same_endpoint_host'
  | 'registered_together'
  /** model v2: both reach the same non-neutral root funder within rootFunderMaxHops FUNDED hops */
  | 'common_root_funder'
  /** model v2: one paid the other while both descend from the same root funder */
  | 'paid_within_root';
export const STRONG: ReadonlySet<Signal> = new Set(['same_owner', 'wallet_link']);

export interface FundedEdge {
  from: string;
  to: string;
  time: number;
  token: string;
}

/**
 * FUNDED edges: the first inbound transfer into each address, plus every transfer within `fundedBeforeFirstActionHours` before
 * the address's first ChainPe action (its agent's registration). Neutral funders (faucets, bridges) never make an edge.
 */
export function fundedEdges(world: World, spec: ModelSpec, cfg: TrustConfig): FundedEdge[] {
  const neutral = new Set(cfg.neutralFunders.map((a) => a.toLowerCase()));
  const firstAction = new Map<string, number>();
  for (const a of world.agents)
    for (const addr of [a.owner, a.wallet]) {
      if (!addr) continue;
      const k = addr.toLowerCase();
      firstAction.set(k, Math.min(firstAction.get(k) ?? Infinity, a.registeredAt));
    }
  const sorted = [...world.transfers].sort((a, b) => a.block - b.block || a.logIndex - b.logIndex);
  const seen = new Set<string>();
  const out: FundedEdge[] = [];
  const key = new Set<string>();
  const push = (e: FundedEdge) => {
    const k = `${e.from}>${e.to}@${e.time}`;
    if (!key.has(k)) {
      key.add(k);
      out.push(e);
    }
  };
  const win = spec.clustering.fundedBeforeFirstActionHours * 3600;
  for (const t of sorted) {
    const to = t.to.toLowerCase();
    const from = t.from.toLowerCase();
    const first = !seen.has(to);
    seen.add(to);
    if (neutral.has(from) || from === to) continue;
    const fa = firstAction.get(to);
    if (first || (fa !== undefined && t.time <= fa && fa - t.time <= win))
      push({ from, to, time: t.time, token: t.token });
  }
  return out;
}

/** registrable domain (eTLD+1, approximated by the last two labels); null for shared hosting suffixes and IPs */
export function registrableDomain(host: string, shared: string[]): string | null {
  const h = host.toLowerCase().replace(/\.$/, '');
  if (/^[0-9.]+$/.test(h) || h.includes(':') || h === 'localhost') return null;
  if (shared.some((s) => h === s.toLowerCase() || h.endsWith(`.${s.toLowerCase()}`))) return null;
  const parts = h.split('.');
  return parts.length < 2 ? null : parts.slice(-2).join('.');
}

export interface ClusterResult {
  /** agentId (and, model v2, address node `addr:0x…`) → cluster id (`c:<smallest id>`) for clusters of size ≥ 2 */
  clusterOf: Map<string, string>;
  clusters: Map<
    string,
    {
      /** agentIds only (what is scored and persisted) */
      members: string[];
      /** model v2 only (absent under v1, so v1 output is unchanged): agentless payer addresses in the cluster (`addr:0x…`) */
      addresses?: string[];
      confidence: number;
      signals: Array<{ pair: [string, string]; signals: Signal[] }>;
    }
  >;
  funded: FundedEdge[];
}

/** Model v2: payers with no agent (requests with no consumer whose payer is no agent's owner or wallet). */
export function agentlessPayers(world: World): string[] {
  const idx = addressIndex(world);
  const out = new Set<string>();
  for (const r of world.requests) {
    const p = r.payer.toLowerCase();
    if (r.consumer === null && !idx.has(p)) out.add(p);
  }
  return [...out].sort();
}

/**
 * Model v2: the root funder of `address`: follow its earliest FUNDED edge up to `maxHops` times (a cycle or an address with
 * no FUNDED edge stops the walk; neutral funders never make an edge). null when the address has no funder at all.
 */
export function rootFunder(address: string, firstFunder: Map<string, string>, maxHops: number): string | null {
  let cur = address.toLowerCase();
  const seen = new Set([cur]);
  let root: string | null = null;
  for (let hop = 0; hop < maxHops; hop++) {
    const f = firstFunder.get(cur);
    if (!f || seen.has(f)) break;
    seen.add(f);
    root = f;
    cur = f;
  }
  return root;
}

export function clusterAgents(world: World, spec: ModelSpec, cfg: TrustConfig): ClusterResult {
  const agents = [...world.agents].sort((a, b) => cmpId(a.agentId, b.agentId));
  const addrNodes = spec.clustering.addressNodes ? agentlessPayers(world) : [];
  const pairSignals = new Map<string, Set<Signal>>();
  const mark = (a: string, b: string, s: Signal) => {
    if (a === b) return;
    const [x, y] = cmpId(a, b) < 0 ? [a, b] : [b, a];
    const k = `${x}|${y}`;
    if (!pairSignals.has(k)) pairSignals.set(k, new Set());
    pairSignals.get(k)!.add(s);
  };
  const groups = (keyOf: (a: (typeof agents)[number]) => string[], s: Signal) => {
    const g = new Map<string, string[]>();
    for (const a of agents) for (const k of keyOf(a)) (g.get(k) ?? g.set(k, []).get(k)!).push(a.agentId);
    for (const ids of g.values())
      for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) mark(ids[i]!, ids[j]!, s);
  };
  // strong: same owner; one's agentWallet is the other's owner or agentWallet
  groups((a) => [a.owner.toLowerCase()], 'same_owner');
  const byAddr = new Map<string, string[]>();
  for (const a of agents)
    for (const addr of [a.owner, a.wallet])
      if (addr)
        (byAddr.get(addr.toLowerCase()) ?? byAddr.set(addr.toLowerCase(), []).get(addr.toLowerCase())!).push(a.agentId);
  for (const a of agents)
    if (a.wallet) for (const other of byAddr.get(a.wallet.toLowerCase()) ?? []) mark(a.agentId, other, 'wallet_link');
  // model v2: an agentless payer address is its own node (it owns no agent, so no same_owner / wallet_link)
  for (const p of addrNodes) byAddr.set(p, [addressNode(p)]);

  // weak signals from FUNDED edges
  const funded = fundedEdges(world, spec, cfg);
  const fundersOf = new Map<string, Array<{ from: string; time: number }>>(); // agentId → inbound FUNDED
  for (const e of funded)
    for (const id of byAddr.get(e.to) ?? [])
      (fundersOf.get(id) ?? fundersOf.set(id, []).get(id)!).push({ from: e.from, time: e.time });
  const within = spec.clustering.commonFunderWithinHours * 3600;
  const ids = [...agents.map((a) => a.agentId), ...addrNodes.map(addressNode)];
  const regAt = new Map<string, number>(agents.map((a) => [a.agentId, a.registeredAt]));
  const byFunder = new Map<string, Array<{ id: string; time: number }>>();
  for (const id of ids)
    for (const f of fundersOf.get(id) ?? [])
      (byFunder.get(f.from) ?? byFunder.set(f.from, []).get(f.from)!).push({ id, time: f.time });
  const regWin = spec.clustering.registeredWithinMinutes * 60;
  for (const list of byFunder.values())
    for (let i = 0; i < list.length; i++)
      for (let j = i + 1; j < list.length; j++) {
        const a = list[i]!;
        const b = list[j]!;
        if (a.id === b.id) continue;
        if (Math.abs(a.time - b.time) <= within) mark(a.id, b.id, 'common_funder');
        if (regAt.has(a.id) && regAt.has(b.id) && Math.abs(regAt.get(a.id)! - regAt.get(b.id)!) <= regWin)
          mark(a.id, b.id, 'registered_together');
      }
  // one funded the other
  for (const e of funded)
    for (const src of byAddr.get(e.from) ?? [])
      for (const dst of byAddr.get(e.to) ?? []) mark(src, dst, 'direct_funding');
  // model v2: transitive root funder (≤ rootFunderMaxHops); registered_together and paid_within_root across direct funders
  const hops = spec.clustering.rootFunderMaxHops ?? 0;
  if (hops > 0) {
    const firstFunder = new Map<string, string>();
    for (const e of funded) if (!firstFunder.has(e.to)) firstFunder.set(e.to, e.from); // funded is in (block, logIndex) order
    const nodeAddrs = new Map<string, string[]>();
    for (const [addr, list] of byAddr)
      for (const id of list) (nodeAddrs.get(id) ?? nodeAddrs.set(id, []).get(id)!).push(addr);
    const rootsOf = new Map<string, Set<string>>();
    const byRoot = new Map<string, string[]>();
    for (const id of ids) {
      const roots = new Set(
        (nodeAddrs.get(id) ?? []).map((a) => rootFunder(a, firstFunder, hops)).filter((r): r is string => !!r),
      );
      rootsOf.set(id, roots);
      for (const r of roots) (byRoot.get(r) ?? byRoot.set(r, []).get(r)!).push(id);
    }
    for (const list of byRoot.values())
      for (let i = 0; i < list.length; i++)
        for (let j = i + 1; j < list.length; j++) {
          const a = list[i]!;
          const b = list[j]!;
          mark(a, b, 'common_root_funder');
          if (regAt.has(a) && regAt.has(b) && Math.abs(regAt.get(a)! - regAt.get(b)!) <= regWin)
            mark(a, b, 'registered_together');
        }
    const shareRoot = (a: string, b: string) => [...(rootsOf.get(a) ?? [])].some((r) => rootsOf.get(b)?.has(r));
    for (const r of world.requests) {
      const payer = r.consumer ?? byAddr.get(r.payer.toLowerCase())?.[0];
      if (payer && payer !== r.provider && shareRoot(payer, r.provider)) mark(payer, r.provider, 'paid_within_root');
    }
  }
  // same registrable endpoint domain
  groups(
    (a) => [
      ...new Set(
        a.endpointHosts.map((h) => registrableDomain(h, cfg.sharedHostSuffixes)).filter((x): x is string => !!x),
      ),
    ],
    'same_endpoint_host',
  );

  const uf = new UnionFind();
  const merged: Array<{ pair: [string, string]; signals: Signal[] }> = [];
  for (const [k, set] of [...pairSignals].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const sigs = [...set].sort();
    const strong = sigs.some((s) => STRONG.has(s));
    if (strong || sigs.length >= 2) {
      const [a, b] = k.split('|') as [string, string];
      uf.union(a, b);
      merged.push({ pair: [a, b], signals: sigs });
    }
  }
  const members = new Map<string, string[]>();
  for (const id of ids) {
    const r = uf.find(id);
    (members.get(r) ?? members.set(r, []).get(r)!).push(id);
  }
  const clusterOf = new Map<string, string>();
  const clusters: ClusterResult['clusters'] = new Map();
  for (const [root, ms] of members) {
    if (ms.length < 2) continue;
    const cid = `c:${root}`;
    const inSet = new Set(ms);
    const sig = merged.filter((m) => inSet.has(m.pair[0]));
    const strong = sig.some((m) => m.signals.some((s) => STRONG.has(s)));
    const sorted = ms.sort(cmpId);
    if (sorted.every((m) => m.startsWith('addr:'))) continue; // payer addresses only: nothing to score
    clusters.set(cid, {
      members: sorted.filter((m) => !m.startsWith('addr:')),
      ...(spec.clustering.addressNodes ? { addresses: sorted.filter((m) => m.startsWith('addr:')) } : {}),
      confidence: strong ? spec.clustering.strongConfidence : spec.clustering.weakConfidence,
      signals: sig,
    });
    for (const m of ms) clusterOf.set(m, cid);
  }
  return { clusterOf, clusters, funded };
}
