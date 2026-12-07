/**
 * SybilDetectionService + CounterpartyGraphAnalyzer.
 *   - every test/fixtures/graph/*.json: the pinned clusters / flags recompute exactly, the fixture world is the scenario world,
 *     and the hand-written expectations of graph-scenarios.ts hold (so a regenerated fixture cannot hide a broken detector);
 *   - unit tests per detector and for union-find clustering (signals, neutral funders, shared hosting, determinism);
 *   - §4 complexity: a 10⁴-edge graph runs in < 1 s.
 */
import { readdirSync, readFileSync } from 'node:fs';
import type { Hex } from 'viem';
import { describe, expect, it } from 'vitest';
import {
  analyzeGraph,
  clusterAgents,
  consumerResolver,
  detectAnomalies,
  detectCycles,
  detectReciprocal,
  detectRings,
  detectWash,
  fundedEdges,
  MODEL_V1,
  paidEdges,
  ratedEdges,
  specHash,
  UnionFind,
  type ModelSpec,
  type PaidEdge,
  type RatedEdge,
  type TrustConfig,
  type World,
} from '../src/index.ts';
import { graphScenarios } from './graph-scenarios.ts';
import { pinnedOutput, type PinnedGraphOutput } from './graph-output.ts';
import { CONFIG, DAY, FAUCET, ownerOf, T0, walletOf, WorldBuilder } from './scenarios.ts';

const H = 3600;
const dir = new URL('./fixtures/graph/', import.meta.url);

interface GraphFixture {
  id: string;
  specHash: Hex;
  config: TrustConfig;
  evalTime: number;
  world: World;
  expected: PinnedGraphOutput;
}
const fixtures = readdirSync(dir)
  .filter((f) => f.endsWith('.json'))
  .sort()
  .map((f) => JSON.parse(readFileSync(new URL(f, dir), 'utf8')) as GraphFixture);
const scenarios = new Map(graphScenarios().map((s) => [s.id, s]));

describe('SYBIL §7 graph fixtures', () => {
  it('cover every §7 case', () => {
    expect(fixtures.map((f) => f.id).sort()).toEqual(
      [
        'collusion-ring',
        'cycles',
        'feedback-burst',
        'funded-fanout',
        'honest-marketplace',
        'neutral-faucet',
        'reciprocal-pair',
        'single-owner-fleet',
        'wash-bursts',
      ].sort(),
    );
  });

  describe.each(fixtures.map((f) => [f.id, f] as const))('%s', (id, fx) => {
    const s = scenarios.get(id)!;

    it('is built from the current scenario and model spec', () => {
      expect(s).toBeDefined();
      expect(fx.specHash).toBe(specHash(MODEL_V1));
      expect(fx.world).toEqual(JSON.parse(JSON.stringify(s.world)));
      expect(fx.evalTime).toBe(s.evalTime);
    });

    it('recomputes the pinned clusters, flags and evidence exactly', () => {
      expect(pinnedOutput(fx.world, fx.config, fx.evalTime)).toEqual(fx.expected);
    });

    it('meets the hand-written expectation', () => {
      const out = pinnedOutput(fx.world, fx.config, fx.evalTime);
      expect(Object.fromEntries(Object.entries(out.clusters).map(([k, v]) => [k, v.members]))).toEqual(
        s.expect.clusters,
      );
      expect(Object.fromEntries(Object.entries(out.graphFlags).map(([k, v]) => [k, v.map((f) => f.code)]))).toEqual(
        s.expect.graphFlags,
      );
      for (const [agent, codes] of Object.entries(s.expect.riskFlags ?? {}))
        for (const c of codes) expect(out.riskFlags[agent] ?? []).toContain(c);
      for (const [agent, codes] of Object.entries(s.expect.noRiskFlags ?? {}))
        for (const c of codes) expect(out.riskFlags[agent] ?? []).not.toContain(c);
    });
  });

  it('funded fan-out merges on two weak signals with weak confidence', () => {
    const fx = fixtures.find((f) => f.id === 'funded-fanout')!;
    const c = fx.expected.clusters['c:2']!;
    expect(c.confidence).toBe(MODEL_V1.clustering.weakConfidence);
    for (const p of c.signals as Array<{ signals: string[] }>)
      expect(p.signals).toEqual(['common_funder', 'registered_together']);
    const flag = fx.expected.graphFlags['6']!.find((f) => f.code === 'SYBIL_CLUSTER')!;
    expect(flag.evidence).toMatchObject({ clusterId: 'c:2', size: 5, insideShare: 1 });
  });

  it('single-owner fleet is a strong cluster; its one mutual job is far below the inside-share threshold', () => {
    const fx = fixtures.find((f) => f.id === 'single-owner-fleet')!;
    expect(fx.expected.clusters['c:1']!.confidence).toBe(MODEL_V1.clustering.strongConfidence);
  });

  it('collusion ring evidence: density, internal/external weight', () => {
    const fx = fixtures.find((f) => f.id === 'collusion-ring')!;
    const ev = fx.expected.graphFlags['1']!.find((f) => f.code === 'COLLUSION_RING')!.evidence;
    expect(ev).toMatchObject({ nodes: ['a:1', 'a:2', 'a:3', 'a:4', 'a:5'], density: 1, externalWeight: 2 });
    expect((ev.internalWeight as number) / (ev.externalWeight as number)).toBeGreaterThanOrEqual(4);
  });

  it('cycle evidence: path order and span', () => {
    const fx = fixtures.find((f) => f.id === 'cycles')!;
    const three = fx.expected.graphFlags['1']!.find((f) => f.code === 'CIRCULAR_FLOW')!.evidence;
    expect(three).toMatchObject({ length: 3, spanSeconds: 2 * H });
    const four = fx.expected.graphFlags['4']!.find((f) => f.code === 'CIRCULAR_FLOW')!.evidence;
    expect(four).toMatchObject({ length: 4, path: ['4', '5', '6', '7'], spanSeconds: 9 * H });
  });
});

// ------------------------------------------------------------------------------------------------ unit tests

const spec = MODEL_V1;
const edge = (from: string, to: string, time: number, amount = 500_000n, id = `${from}${to}${time}`): PaidEdge => ({
  requestId: `0x${Buffer.from(id).toString('hex').padEnd(64, '0').slice(0, 64)}` as Hex,
  from,
  to,
  time,
  amount,
});
const withSpec = (patch: (s: ModelSpec) => void): ModelSpec => {
  const s = JSON.parse(JSON.stringify(MODEL_V1)) as ModelSpec;
  patch(s);
  return s;
};

describe('UnionFind', () => {
  it('roots at the numerically smallest agentId, transitively, with path compression', () => {
    const uf = new UnionFind();
    uf.union('10', '9');
    uf.union('9', '100');
    uf.union('100', '100');
    expect(uf.find('10')).toBe('9');
    expect(uf.find('100')).toBe('9');
    uf.union('2', '100');
    expect(['2', '9', '10', '100'].map((x) => uf.find(x))).toEqual(['2', '2', '2', '2']);
    expect(uf.find('7')).toBe('7');
  });
});

describe('clusterAgents signals', () => {
  it('wallet_link is strong: one agent’s agentWallet is the other’s owner', () => {
    const b = new WorldBuilder()
      .agent(1, { wallet: ownerOf(2) })
      .agent(2)
      .agent(3);
    const r = clusterAgents(b.finalize(), spec, CONFIG);
    expect([...r.clusters.keys()]).toEqual(['c:1']);
    expect(r.clusters.get('c:1')).toMatchObject({ members: ['1', '2'], confidence: 1 });
    expect(r.clusters.get('c:1')!.signals[0]!.signals).toContain('wallet_link');
  });

  it('direct funding + same endpoint domain (two weak) merge; one weak signal alone does not', () => {
    const b = new WorldBuilder()
      .agent(1, { hosts: ['api.alpha.io'] })
      .agent(2, { hosts: ['www.alpha.io'] })
      .agent(3, { hosts: ['beta.io'] })
      .agent(4, { hosts: ['x.vercel.app'] })
      .agent(5, { hosts: ['y.vercel.app'] })
      .transfer(ownerOf(1), ownerOf(2), T0 - 50 * DAY)
      .transfer(ownerOf(3), ownerOf(4), T0 - 50 * DAY);
    const r = clusterAgents(b.finalize(), spec, CONFIG);
    expect([...r.clusterOf]).toEqual([
      ['1', 'c:1'],
      ['2', 'c:1'],
    ]);
    expect(r.clusters.get('c:1')!.signals).toEqual([
      { pair: ['1', '2'], signals: ['direct_funding', 'same_endpoint_host'] },
    ]);
    expect(r.clusters.get('c:1')!.confidence).toBe(spec.clustering.weakConfidence);
  });

  it('common funder outside 72 h and registrations > 10 min apart do not merge', () => {
    const f = `0x${'9'.repeat(40)}`;
    const b = new WorldBuilder()
      .agent(1, { regDaysAgo: 20 })
      .agent(2, { regDaysAgo: 10 })
      .transfer(f, ownerOf(1), T0 - 21 * DAY)
      .transfer(f, ownerOf(2), T0 - 11 * DAY);
    expect(clusterAgents(b.finalize(), spec, CONFIG).clusters.size).toBe(0);
  });
});

describe('fundedEdges', () => {
  it('first inbound transfer per address + any transfer ≤ 1 h before the first action; neutral and self never edges', () => {
    const x = `0x${'7'.repeat(40)}`;
    const y = `0x${'8'.repeat(40)}`;
    const b = new WorldBuilder().agent(1, { regDaysAgo: 10 });
    const reg = T0 - 10 * DAY;
    b.transfer(FAUCET, ownerOf(1), reg - 5 * DAY) // first, but neutral
      .transfer(x, ownerOf(1), reg - 3 * DAY) // not first, not within 1 h: no edge
      .transfer(y, ownerOf(1), reg - 30 * 60) // within 1 h before registration: edge
      .transfer(ownerOf(1), ownerOf(1), reg - 60) // self
      .transfer(x, walletOf(1), reg + DAY); // first into the wallet: edge
    const e = fundedEdges(b.finalize(), spec, CONFIG);
    expect(e.map((z) => [z.from, z.to])).toEqual([
      [y, ownerOf(1)],
      [x, walletOf(1)],
    ]);
  });
});

describe('consumerResolver', () => {
  it('falls back to the single agent at the payer / client address; ambiguous or unknown → null', () => {
    const shared = `0x${'5'.repeat(40)}`;
    const b = new WorldBuilder().agent(1).agent(2, { owner: shared }).agent(3, { owner: shared }).agent(4);
    const rid = b.job(1, 4);
    const w = b.finalize();
    const r = w.requests.find((q) => q.requestId === rid)!;
    const { consumerOf, clientOf, agentsAt } = consumerResolver(w);
    expect(consumerOf({ ...r, consumer: null })).toBe('4'); // payer = walletOf(4)
    expect(consumerOf({ ...r, consumer: null, payer: shared })).toBeNull();
    expect(consumerOf({ ...r, consumer: null, payer: `0x${'6'.repeat(40)}` })).toBeNull();
    const fb = { ...w.requests[0]!, agentId: '1', client: walletOf(4), clientAgentId: null } as never;
    expect(clientOf(fb)).toBe('4');
    expect(agentsAt(shared.toUpperCase().replace('0X', '0x'))).toEqual(['2', '3']);
  });
});

describe('paidEdges / ratedEdges', () => {
  it('drop self-dealing, payers without an agent, and revoked feedback', () => {
    const b = new WorldBuilder().agent(1).agent(2);
    const r1 = b.job(1, 2);
    b.job(1, 1);
    b.job(1, null);
    b.feedback(1, 2, 90, r1).feedback(1, 1, 90, r1);
    const w = b.finalize();
    w.feedback.push({ ...w.feedback[0]!, feedbackIndex: 9, revoked: true });
    const { consumerOf, clientOf } = consumerResolver(w);
    expect(paidEdges(w.requests, consumerOf).map((e) => [e.from, e.to])).toEqual([['2', '1']]);
    expect(ratedEdges(w.feedback, clientOf).map((e) => [e.from, e.to])).toEqual([['2', '1']]);
  });
});

describe('detectReciprocal', () => {
  const t = T0 - 2 * DAY;
  it('needs both directions ≥ 80 within 7 days and > 50 % mutual jobs', () => {
    const rated: RatedEdge[] = [
      { from: '1', to: '2', value: 90, time: t },
      { from: '2', to: '1', value: 85, time: t + 8 * DAY }, // too late
      { from: '3', to: '4', value: 90, time: t },
      { from: '4', to: '3', value: 79, time: t + H }, // too low
      { from: '5', to: '6', value: 100, time: t },
      { from: '6', to: '5', value: 100, time: t + H },
    ];
    const paid = [edge('5', '6', t - DAY), edge('6', '5', t - 3 * DAY)];
    const hits = detectReciprocal(rated, paid, spec, T0);
    expect(hits).toEqual([{ a: '5', b: '6', aToB: 100, bToA: 100, hoursApart: 1, mutualShareA: 1, mutualShareB: 1 }]);
    // without mutual jobs the same ratings do not flag
    expect(detectReciprocal(rated, [], spec, T0)).toEqual([]);
  });
});

describe('detectCycles', () => {
  it('finds a 2-cycle; ignores out-of-window hops; respects maxLength', () => {
    const t = T0 - DAY;
    const two = detectCycles([edge('1', '2', t), edge('2', '1', t + H)], spec);
    expect(two.cycles.map((c) => c.path)).toEqual([['1', '2']]);
    const late = detectCycles([edge('1', '2', t), edge('2', '1', t + 25 * H)], spec);
    expect(late.cycles).toEqual([]);
    const five = ['1', '2', '3', '4', '5'].map((a, i, all) => edge(a, all[(i + 1) % 5]!, t + i * 60));
    expect(detectCycles(five, spec).cycles).toEqual([]); // length 5 > maxLength 4
  });

  it('stops at maxExpansions and reports capped', () => {
    const t = T0 - DAY;
    const dense: PaidEdge[] = [];
    for (let a = 1; a <= 12; a++)
      for (let b = 1; b <= 12; b++) if (a !== b) dense.push(edge(String(a), String(b), t + a * 10 + b));
    const r = detectCycles(
      dense.sort((x, y) => x.time - y.time),
      withSpec((s) => (s.flags.CIRCULAR_FLOW.maxExpansions = 50)),
    );
    expect(r.capped).toBe(true);
    expect(r.expansions).toBe(50);
  });
});

describe('detectRings', () => {
  it('a dense triangle without closed money flow is not a ring; edges outside the 30-day window are ignored', () => {
    const t = T0 - 5 * DAY;
    const node = (id: string) => `a:${id}`;
    // 1 pays 2 and 3, 2 pays 3: dense but 1 is never paid
    const dag = [edge('1', '2', t), edge('1', '3', t), edge('2', '3', t)];
    expect(detectRings(dag, [], node, spec, T0)).toEqual([]);
    const cyc = [edge('1', '2', t), edge('2', '3', t), edge('3', '1', t)];
    expect(detectRings(cyc, [], node, spec, T0).map((r) => r.nodes)).toEqual([['a:1', 'a:2', 'a:3']]);
    const old = cyc.map((e) => ({ ...e, time: T0 - 31 * DAY }));
    expect(detectRings(old, [], node, spec, T0)).toEqual([]);
    // collapsing two members into one cluster node leaves only 2 nodes: no ring
    const merged = (id: string) => (id === '2' || id === '3' ? 'c:2' : `a:${id}`);
    expect(detectRings(cyc, [], merged, spec, T0)).toEqual([]);
  });
});

describe('detectWash', () => {
  it('collapses the consumer side by cluster: two clustered consumers together reach 10 jobs', () => {
    const b = new WorldBuilder().agent(1).agent(2).agent(3);
    const t = T0 - DAY;
    for (let i = 0; i < 10; i++) b.job(1, i % 2 === 0 ? 2 : 3, { at: t + i * 600, confirmAfter: 20 });
    const w = b.finalize();
    const { consumerOf } = consumerResolver(w);
    const solo = detectWash(w.requests, consumerOf, (id) => `a:${id}`, spec);
    expect(solo).toEqual([]);
    const clustered = detectWash(w.requests, consumerOf, (id) => (id === '1' ? 'a:1' : 'c:2'), spec);
    expect(clustered).toHaveLength(1);
    expect(clustered[0]).toMatchObject({ provider: '1', consumerNode: 'c:2', consumers: ['2', '3'], jobs: 10 });
  });

  it('flags the provider and every consumer involved through analyzeGraph', () => {
    const owner = ownerOf(50);
    const b = new WorldBuilder().agent(1).agent(2, { owner }).agent(3, { owner });
    const t = T0 - DAY;
    for (let i = 0; i < 10; i++) b.job(1, i % 2 === 0 ? 2 : 3, { at: t + i * 600, confirmAfter: 20 });
    const g = analyzeGraph(b.finalize(), spec, CONFIG, T0);
    expect(g.flags.get('1')!.map((f) => f.code)).toContain('WASH_PATTERN');
    expect(g.flags.get('1')!.find((f) => f.code === 'WASH_PATTERN')!.related).toEqual(['2', '3']);
    expect(g.flags.get('2')!.map((f) => f.code)).toContain('WASH_PATTERN');
    expect(g.flags.get('3')!.map((f) => f.code)).toContain('WASH_PATTERN');
  });
});

describe('detectAnomalies (logged, no flag in v1)', () => {
  const fb = (agentId: string, time: number, counted = true) => ({
    agentId,
    client: walletOf(9),
    clientAgentId: '9',
    feedbackIndex: 1,
    value: 90,
    requestId: null,
    block: 1,
    logIndex: 1,
    time,
    counted,
    revoked: false,
    fileOk: true,
    evidenceLevel: 2,
  });
  it('z > 4 with ≥ 6 items today vs the 14-day baseline; a flat zero baseline gives z = inf', () => {
    const today = Math.floor((T0 - 1) / DAY) * DAY;
    const items = [
      ...Array.from({ length: 6 }, (_, i) => fb('1', today + i)), // agent 1: nothing before → inf
      ...Array.from({ length: 6 }, (_, i) => fb('2', today + i)), // agent 2: busy baseline → no anomaly
      // baseline alternating 4 / 6 per day: mean 5, std 1 → z = 1
      ...Array.from({ length: 14 }, (_, d) => d).flatMap((d) =>
        Array.from({ length: d % 2 ? 4 : 6 }, (_, k) => fb('2', today - (1 + d) * DAY + k)),
      ),
      ...Array.from({ length: 5 }, (_, i) => fb('3', today + i)), // < 6 items
      fb('4', today, false),
    ];
    const z = detectAnomalies(items, spec, T0 - 1);
    expect(z).toEqual([{ agentId: '1', day: today / DAY, count: 6, mean: 0, std: 0, z: 'inf' }]);
    // one noisy day in the baseline: finite z
    const noisy = [...Array.from({ length: 12 }, (_, i) => fb('5', today + i)), fb('5', today - 3 * DAY)];
    const r = detectAnomalies(noisy, spec, T0 - 1);
    expect(r).toHaveLength(1);
    expect(typeof r[0]!.z).toBe('number');
    expect(r[0]!.z as number).toBeGreaterThan(4);
  });
});

describe('§4 complexity: 10⁴ edges in < 1 s', () => {
  it('analyzeGraph over 10,000 PAID + RATED edges', () => {
    // deterministic LCG
    let seed = 0x2545f491;
    const rnd = (n: number) => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return seed % n;
    };
    const b = new WorldBuilder();
    const N = 400;
    for (let id = 1; id <= N; id++) b.agent(id, { regDaysAgo: 60, hosts: [`a${id}.host${id % 50}.com`] });
    for (let id = 1; id <= N; id++)
      b.transfer(`0x${(id % 37).toString(16).padStart(40, 'f')}`, ownerOf(id), T0 - (90 - (id % 20)) * DAY);
    let rated = 0;
    for (let i = 0; i < 7100; i++) {
      const p = 1 + rnd(N);
      let c = 1 + rnd(N);
      if (c === p) c = (c % N) + 1;
      const rid = b.job(p, c, { at: T0 - rnd(29 * DAY), amount: String(400_000 + rnd(200_000)) });
      if (rated < 3000) {
        b.feedback(p, c, 60 + rnd(41), rid);
        rated++;
      }
    }
    const w = b.finalize();
    // best of three: one sample measures the machine's other work (parallel suites, coverage), the minimum measures the code
    let ms = Infinity;
    for (let i = 0; i < 3 && ms >= 1000; i++) {
      const started = performance.now();
      const g = analyzeGraph(w, spec, CONFIG, T0);
      ms = Math.min(ms, performance.now() - started);
      expect(g.stats.paidEdges + g.stats.ratedEdges).toBeGreaterThanOrEqual(10_000);
    }
    expect(ms).toBeLessThan(1000);
  }, 60_000);
});
