/**
 * Full graph run (every 10 min in services/trust-scoring): clusters, pair flags, risk flags.
 */
import type { Hex } from 'viem';
import { ageDays, amountWeight, decay } from '../engine.ts';
import type { ModelSpec } from '../spec.ts';
import type { GraphFlag } from '../types.ts';
import {
  addressIndex,
  addressNode,
  cmpId,
  type FeedbackFact,
  type RequestFact,
  type TrustConfig,
  type World,
} from '../world.ts';
import {
  detectAnomalies,
  detectCycles,
  detectReciprocal,
  detectRings,
  detectWash,
  paidEdges,
  ratedEdges,
  type Anomaly,
} from './detectors.ts';
import { clusterAgents, type ClusterResult } from './sybil.ts';

export * from './detectors.ts';
export * from './sybil.ts';

export interface GraphResult {
  clusters: ClusterResult;
  /** agentId → graph flags */
  flags: Map<string, GraphFlag[]>;
  /** agentId → counterparty agentIds on a pair flag */
  reciprocalPairs: Map<string, Set<string>>;
  circularPairs: Map<string, Set<string>>;
  cycleRequests: Set<Hex>;
  anomalies: Anomaly[];
  stats: {
    agents: number;
    paidEdges: number;
    ratedEdges: number;
    cycles: number;
    expansions: number;
    capped: boolean;
    rings: number;
  };
}

/** consumer agent of a request: the indexed consumer, else the agent owning the payer address (if exactly one). */
export function consumerResolver(world: World) {
  const idx = addressIndex(world);
  return {
    consumerOf: (r: RequestFact) =>
      r.consumer ?? (idx.get(r.payer.toLowerCase())?.length === 1 ? idx.get(r.payer.toLowerCase())![0]! : null),
    clientOf: (f: FeedbackFact) =>
      f.clientAgentId ?? (idx.get(f.client.toLowerCase())?.length === 1 ? idx.get(f.client.toLowerCase())![0]! : null),
    agentsAt: (addr: string) => idx.get(addr.toLowerCase()) ?? [],
  };
}

export function analyzeGraph(world: World, spec: ModelSpec, cfg: TrustConfig, evalTime: number): GraphResult {
  const clusters = clusterAgents(world, spec, cfg);
  const node = (id: string) => clusters.clusterOf.get(id) ?? `a:${id}`;
  const { consumerOf, clientOf } = consumerResolver(world);
  const live = world.requests.filter((r) => r.paidAt <= evalTime);
  const paid = paidEdges(live, consumerOf);
  const rated = ratedEdges(
    world.feedback.filter((f) => f.time <= evalTime),
    clientOf,
  );
  const flags = new Map<string, GraphFlag[]>();
  const flag = (id: string, g: GraphFlag) => (flags.get(id) ?? flags.set(id, []).get(id)!).push(g);
  const addPair = (m: Map<string, Set<string>>, a: string, b: string) =>
    (m.get(a) ?? m.set(a, new Set()).get(a)!).add(b);

  // SYBIL_CLUSTER: cluster size ≥ minSize and > insideShare of a member's counterparty weight inside its own cluster.
  // Model v2: an agentless payer is the address node `addr:0x…`, so its weight lands inside the cluster when it is clustered.
  const sy = spec.flags.SYBIL_CLUSTER;
  const cpW = new Map<string, { inside: number; total: number }>();
  const counterpartyOf = (r: RequestFact) =>
    consumerOf(r) ?? (spec.clustering.addressNodes ? addressNode(r.payer) : null);
  for (const r of world.requests) {
    if (r.terminalAt === null || r.terminalAt > evalTime) continue;
    const c = counterpartyOf(r);
    const w =
      decay(ageDays(evalTime, r.terminalAt), spec.decay.halfLifeDays) * amountWeight(BigInt(r.amountAtomic), spec);
    for (const [me, other] of [
      [r.provider, c],
      [c, r.provider],
    ] as const) {
      if (!me) continue;
      const s = cpW.get(me) ?? cpW.set(me, { inside: 0, total: 0 }).get(me)!;
      s.total += w;
      if (
        other &&
        clusters.clusterOf.get(me) !== undefined &&
        clusters.clusterOf.get(me) === clusters.clusterOf.get(other)
      )
        s.inside += w;
    }
  }
  // COMMON_CONTROL (model v2): membership alone in a cluster of ≥ minSize identities (agents + payer addresses)
  const cc = spec.flags.COMMON_CONTROL;
  if (cc)
    for (const [cid, c] of clusters.clusters) {
      const addresses = c.addresses ?? [];
      const size = c.members.length + addresses.length;
      if (size < cc.minSize) continue;
      for (const m of c.members)
        flag(m, {
          code: 'COMMON_CONTROL',
          related: c.members.filter((x) => x !== m),
          evidence: {
            key: cid,
            rule: 'COMMON_CONTROL',
            clusterId: cid,
            size,
            agents: c.members,
            addresses: addresses.map((a) => a.slice('addr:'.length)),
            signals: c.signals,
          },
        });
    }

  for (const [cid, c] of clusters.clusters) {
    if (c.members.length < sy.minSize) continue;
    for (const m of c.members) {
      const s = cpW.get(m);
      if (s && s.total > 0 && s.inside / s.total > sy.insideShare)
        flag(m, {
          code: 'SYBIL_CLUSTER',
          related: c.members.filter((x) => x !== m),
          evidence: {
            key: cid,
            rule: 'SYBIL_CLUSTER',
            clusterId: cid,
            size: c.members.length,
            insideShare: Math.round((s.inside / s.total) * 1e4) / 1e4,
            signals: c.signals,
          },
        });
    }
  }

  // RECIPROCAL_FEEDBACK
  const reciprocalPairs = new Map<string, Set<string>>();
  // expiry as a detection window: a pattern flag is active only while its trigger is younger than its expiry
  const since = (code: 'RECIPROCAL_FEEDBACK' | 'CIRCULAR_FLOW' | 'WASH_PATTERN') =>
    evalTime - ((spec.flagExpiryDays as Record<string, number>)[code] ?? spec.flagExpiryDays.default) * 86_400;
  const ratedRecent = rated.filter((e) => e.time >= since('RECIPROCAL_FEEDBACK'));
  for (const h of detectReciprocal(ratedRecent, paid, spec, evalTime)) {
    const ev = { key: `${h.a}|${h.b}`, rule: 'RECIPROCAL_FEEDBACK', ...h };
    flag(h.a, { code: 'RECIPROCAL_FEEDBACK', related: [h.b], evidence: ev });
    flag(h.b, { code: 'RECIPROCAL_FEEDBACK', related: [h.a], evidence: ev });
    addPair(reciprocalPairs, h.a, h.b);
    addPair(reciprocalPairs, h.b, h.a);
  }

  // CIRCULAR_FLOW
  const cyc = detectCycles(
    paid.filter((e) => e.time >= since('CIRCULAR_FLOW')),
    spec,
  );
  const circularPairs = new Map<string, Set<string>>();
  const cycleRequests = new Set<Hex>();
  const byMembers = new Map<string, typeof cyc.cycles>();
  for (const c of cyc.cycles) {
    for (const id of c.requestIds) cycleRequests.add(id);
    for (let i = 0; i < c.path.length; i++) addPair(circularPairs, c.path[(i + 1) % c.path.length]!, c.path[i]!); // payee ← payer
    const k = c.members.join(',');
    (byMembers.get(k) ?? byMembers.set(k, []).get(k)!).push(c);
  }
  for (const [k, list] of [...byMembers].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const members = k.split(',');
    for (const m of members)
      flag(m, {
        code: 'CIRCULAR_FLOW',
        related: members.filter((x) => x !== m),
        evidence: {
          key: k,
          rule: 'CIRCULAR_FLOW',
          cycles: list.length,
          length: list[0]!.path.length,
          path: list[0]!.path,
          requestIds: list[0]!.requestIds,
          spanSeconds: list[0]!.spanSeconds,
        },
      });
  }

  // COLLUSION_RING (on cluster-collapsed nodes; flag every member agent)
  const rings = detectRings(paid, rated, node, spec, evalTime);
  const membersOf = (n: string) => (n.startsWith('a:') ? [n.slice(2)] : (clusters.clusters.get(n)?.members ?? []));
  for (const r of rings) {
    const agents = r.nodes.flatMap(membersOf).sort(cmpId);
    for (const m of agents)
      flag(m, {
        code: 'COLLUSION_RING',
        related: agents.filter((x) => x !== m),
        evidence: { key: r.nodes.join(','), rule: 'COLLUSION_RING', ...r },
      });
  }

  // WASH_PATTERN (provider and the consumers involved)
  for (const w of detectWash(
    live.filter((r) => r.paidAt >= since('WASH_PATTERN')),
    consumerOf,
    node,
    spec,
  )) {
    const ev = {
      key: `${w.provider}|${w.consumerNode}`,
      rule: 'WASH_PATTERN',
      jobs: w.jobs,
      requestIds: w.requestIds,
      windowStart: w.windowStart,
    };
    flag(w.provider, { code: 'WASH_PATTERN', related: w.consumers, evidence: ev });
    for (const c of w.consumers) flag(c, { code: 'WASH_PATTERN', related: [w.provider], evidence: ev });
  }

  return {
    clusters,
    flags,
    reciprocalPairs,
    circularPairs,
    cycleRequests,
    anomalies: detectAnomalies(world.feedback, spec, evalTime),
    stats: {
      agents: world.agents.length,
      paidEdges: paid.length,
      ratedEdges: rated.length,
      cycles: cyc.cycles.length,
      expansions: cyc.expansions,
      capped: cyc.capped,
      rings: rings.length,
    },
  };
}
