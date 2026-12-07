/**
 * Graph scenarios for. `gen-graph-fixtures.ts` writes each one to
 * test/fixtures/graph/<id>.json with the pinned clusters and flags; graph.test.ts recomputes them and ALSO checks the
 * hand-written `expect` below, so a regenerated fixture cannot hide a broken detector.
 */
import type { World } from '../src/world.ts';
import { DAY, FAUCET, ownerOf, T0, walletOf, WorldBuilder } from './scenarios.ts';

const H = 3600;

export interface GraphScenario {
  id: string;
  title: string;
  world: World;
  evalTime: number;
  /** hand-written expectations (independent of the pinned output) */
  expect: {
    /** cluster id → members; every other agent is unclustered */
    clusters: Record<string, string[]>;
    /** agentId → graph flag codes (analyzeGraph); agents not listed have none */
    graphFlags: Record<string, string[]>;
    /** agentId → risk flag codes that must be present in computeScore output (e.g. FEEDBACK_BURST) */
    riskFlags?: Record<string, string[]>;
    /** agentId → risk flag codes that must be absent */
    noRiskFlags?: Record<string, string[]>;
  };
}

const ids = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => String(a + i));
const all = (list: string[], codes: string[]) => Object.fromEntries(list.map((id) => [id, codes]));
const done = (b: WorldBuilder) => ({ world: b.finalize(), evalTime: b.evalTime });

/** 1. honest marketplace: 3 providers, 8 independent consumers, independent funders, spread-out jobs and ratings */
function honest(): GraphScenario {
  const b = new WorldBuilder();
  for (let id = 1; id <= 11; id++) b.agent(id, { regDaysAgo: 40 - id, hosts: [`agent${id}.example${id}.com`] });
  for (let id = 1; id <= 11; id++)
    b.transfer(`0x${'f'.repeat(38)}${id.toString(16).padStart(2, '0')}`, ownerOf(id), T0 - (60 - id * 2) * DAY);
  let d = 25;
  for (const p of [1, 2, 3])
    for (let c = 4; c <= 11; c++) {
      const rid = b.job(p, c, { daysAgo: (d -= 0.25) });
      if (c % 2 === 0) b.feedback(p, c, 85 + (c % 10), rid);
    }
  return {
    id: 'honest-marketplace',
    title: 'Honest marketplace: no clusters, no flags',
    ...done(b),
    expect: { clusters: {}, graphFlags: {} },
  };
}

/** 2. one developer's fleet (same owner): a cluster, but outside jobs dominate → no SYBIL_CLUSTER */
function fleet(): GraphScenario {
  const owner = ownerOf(100);
  const b = new WorldBuilder();
  for (const id of [1, 2, 3]) b.agent(id, { regDaysAgo: 30, owner });
  for (let id = 4; id <= 9; id++) b.agent(id, { regDaysAgo: 20 });
  let d = 20;
  for (const p of [1, 2, 3]) for (let c = 4; c <= 9; c++) b.job(p, c, { daysAgo: (d -= 0.3) });
  b.job(1, 2, { daysAgo: 1 }); // one mutual job inside the fleet
  return {
    id: 'single-owner-fleet',
    title: 'Single-owner fleet: cluster c:1, outside jobs dominate, no SYBIL_CLUSTER',
    ...done(b),
    expect: { clusters: { 'c:1': ['1', '2', '3'] }, graphFlags: {} },
  };
}

/** 3. one funder fans out to 5 fresh owners within an hour; they register together and mostly pay each other */
function fanout(): GraphScenario {
  const funder = `0x${'e'.repeat(40)}`;
  const b = new WorldBuilder();
  const reg = T0 - 10 * DAY;
  for (let i = 0; i < 5; i++) {
    const id = 2 + i;
    b.agent(id, { regDaysAgo: 10 - i / (24 * 60) }); // 1 minute apart
    b.transfer(funder, ownerOf(id), reg - H + i * 300); // within 1 h, ≤ 72 h apart → common_funder; registered_together
  }
  b.agent(7, { regDaysAgo: 30 });
  b.transfer(`0x${'d'.repeat(40)}`, ownerOf(7), T0 - 40 * DAY);
  // a DAG of inside jobs (no reverse edge, no closed flow): every lower id is paid by every higher id
  let d = 9;
  for (let payer = 3; payer <= 6; payer++) for (let p = 2; p < payer; p++) b.job(p, payer, { daysAgo: (d -= 0.4) });
  b.job(2, 7, { daysAgo: 0.5 }); // one outside job
  return {
    id: 'funded-fanout',
    title: 'Funded fan-out of 5 wallets: one weak-signal cluster, SYBIL_CLUSTER on every member',
    ...done(b),
    expect: { clusters: { 'c:2': ids(2, 6) }, graphFlags: all(ids(2, 6), ['SYBIL_CLUSTER']) },
  };
}

/** 4. A↔B rate each other 95 within 3 h and only work with each other; control pair C↔D has many outside jobs */
function reciprocal(): GraphScenario {
  const b = new WorldBuilder();
  for (let id = 1; id <= 12; id++) b.agent(id, { regDaysAgo: 40 });
  const r12 = b.job(2, 1, { daysAgo: 6 });
  const r21 = b.job(1, 2, { daysAgo: 4 });
  b.feedback(2, 1, 95, r12, { at: T0 - 3 * DAY });
  b.feedback(1, 2, 95, r21, { at: T0 - 3 * DAY + 3 * H });
  const r34 = b.job(4, 3, { daysAgo: 8 });
  const r43 = b.job(3, 4, { daysAgo: 6 });
  b.feedback(4, 3, 90, r34, { at: T0 - 5 * DAY });
  b.feedback(3, 4, 90, r43, { at: T0 - 5 * DAY + 2 * H });
  let d = 20;
  for (const p of [3, 4]) for (let c = 5; c <= 12; c++) b.job(p, c, { daysAgo: (d -= 0.5) });
  return {
    id: 'reciprocal-pair',
    title: 'A↔B reciprocal feedback (flagged); C↔D reciprocal but outside jobs dominate (not flagged)',
    ...done(b),
    expect: { clusters: {}, graphFlags: { '1': ['RECIPROCAL_FEEDBACK'], '2': ['RECIPROCAL_FEEDBACK'] } },
  };
}

/** 5. a 3-cycle and a 4-cycle within 24 h at ±10 %; near misses: a +20 % hop, a cycle that closes after 25 h */
function cycles(): GraphScenario {
  const b = new WorldBuilder();
  for (let id = 1; id <= 13; id++) b.agent(id, { regDaysAgo: 40 });
  for (let id = 31; id <= 43; id++) b.agent(id, { regDaysAgo: 40 });
  const t = T0 - 3 * DAY;
  // pay(x → y) = job(provider y, consumer x); job() sets paidAt = at − 600
  const pay = (from: number, to: number, at: number, amount: string) => b.job(to, from, { at: at + 600, amount });
  pay(1, 2, t, '500000');
  pay(2, 3, t + H, '510000');
  pay(3, 1, t + 2 * H, '495000');
  pay(4, 5, t, '1000000');
  pay(5, 6, t + 3 * H, '950000');
  pay(6, 7, t + 6 * H, '1050000');
  pay(7, 4, t + 9 * H, '1000000');
  pay(8, 9, t, '500000');
  pay(9, 10, t + H, '500000');
  pay(10, 8, t + 2 * H, '600000'); // +20 %: not a cycle
  pay(11, 12, t, '500000');
  pay(12, 13, t + 12 * H, '500000');
  pay(13, 11, t + 25 * H, '500000'); // closes after 25 h: not a cycle
  // every member also sells to one outsider, so no member set is a COLLUSION_RING (internal/external < 4)
  for (let id = 1; id <= 13; id++) b.job(id, 30 + id, { daysAgo: 10 });
  return {
    id: 'cycles',
    title: '3-cycle and 4-cycle flagged CIRCULAR_FLOW; amount and window near misses not flagged',
    ...done(b),
    expect: { clusters: {}, graphFlags: all(ids(1, 7), ['CIRCULAR_FLOW']) },
  };
}

/** 6. a dense 5-node ring (PAID ∪ RATED, closed flow) with 2 outside edges → COLLUSION_RING on the 5 */
function ring(): GraphScenario {
  const b = new WorldBuilder();
  for (let id = 1; id <= 7; id++) b.agent(id, { regDaysAgo: 60 });
  const edges: Array<[number, number]> = [
    [1, 2],
    [1, 3],
    [2, 3],
    [2, 4],
    [3, 4],
    [3, 5],
    [4, 5],
    [4, 1],
    [5, 1],
    [5, 2],
  ];
  let d = 28;
  for (const [from, to] of edges) {
    const rid = b.job(to, from, { daysAgo: d });
    b.feedback(to, from, 90, rid);
    d -= 2; // 2 days apart: no 24 h cycle
  }
  b.job(1, 6, { daysAgo: 5 });
  b.job(3, 7, { daysAgo: 4 });
  return {
    id: 'collusion-ring',
    title: '5-node ring with 2 outside edges: COLLUSION_RING on 1..5, not on the outsiders',
    ...done(b),
    expect: { clusters: {}, graphFlags: all(ids(1, 5), ['COLLUSION_RING']) },
  };
}

/** 7. wash bursts: 12 min-price jobs in 24 h confirmed in 30 s (flagged); controls: slow confirms, above-price jobs */
function wash(): GraphScenario {
  const b = new WorldBuilder();
  for (let id = 1; id <= 6; id++) b.agent(id, { regDaysAgo: 30 });
  const t = T0 - 2 * DAY;
  for (let i = 0; i < 12; i++) {
    b.job(1, 2, { at: t + i * H, confirmAfter: 30 });
    b.job(3, 4, { at: t + i * H, confirmAfter: 300 });
    b.job(5, 6, { at: t + i * H, confirmAfter: 30, amount: '600000', price: '500000' });
  }
  return {
    id: 'wash-bursts',
    title: 'Wash pattern: provider 1 + consumer 2 flagged; slow-confirm and above-price controls not flagged',
    ...done(b),
    expect: { clusters: {}, graphFlags: { '1': ['WASH_PATTERN'], '2': ['WASH_PATTERN'] } },
  };
}

/** 8. feedback burst: 7 counted ratings in 40 min from clients with confidence 10 (flagged); control at confidence 50 */
function burst(): GraphScenario {
  const b = new WorldBuilder();
  for (let id = 1; id <= 16; id++) b.agent(id, { regDaysAgo: 30 });
  const t = T0 - 2 * DAY;
  for (let k = 0; k < 7; k++) {
    const r1 = b.job(1, 2 + k, { at: t + k * 300 });
    b.feedback(1, 2 + k, 90, r1, { at: t + k * 300 + 600 });
    b.rater(2 + k, 30, 10);
    const r9 = b.job(9, 10 + k, { at: t + k * 300 });
    b.feedback(9, 10 + k, 90, r9, { at: t + k * 300 + 600 });
    b.rater(10 + k, 60, 50);
  }
  return {
    id: 'feedback-burst',
    title: 'Feedback burst from low-confidence raters flags provider 1; credible raters do not flag provider 9',
    ...done(b),
    expect: {
      clusters: {},
      graphFlags: {},
      riskFlags: { '1': ['FEEDBACK_BURST'] },
      noRiskFlags: { '9': ['FEEDBACK_BURST'] },
    },
  };
}

/** 9. the faucet (neutral) funds 5 owners within minutes: no cluster; the same pattern from a private funder clusters */
function faucet(): GraphScenario {
  const b = new WorldBuilder();
  const reg = T0 - 5 * DAY;
  for (let i = 0; i < 5; i++) {
    const id = 1 + i;
    b.agent(id, { regDaysAgo: 5 - i / (24 * 60) });
    b.transfer(FAUCET, ownerOf(id), reg - H + i * 120);
    b.transfer(FAUCET, walletOf(id), reg - H + i * 120 + 30, 'tusd8');
  }
  const priv = `0x${'c'.repeat(40)}`;
  for (const [i, id] of [6, 7].entries()) {
    b.agent(id, { regDaysAgo: 5 - i / (24 * 60) });
    b.transfer(priv, ownerOf(id), reg - H + i * 120);
  }
  return {
    id: 'neutral-faucet',
    title: 'Neutral faucet funder never clusters (1..5); the same pattern from a private funder clusters 6 + 7',
    ...done(b),
    expect: { clusters: { 'c:6': ['6', '7'] }, graphFlags: {} },
  };
}

export function graphScenarios(): GraphScenario[] {
  return [honest(), fleet(), fanout(), reciprocal(), cycles(), ring(), wash(), burst(), faucet()];
}
