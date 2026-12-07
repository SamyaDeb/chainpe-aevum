/**
 * the live Aevum seed topology, rebuilt by hand.
 *
 *   root team wallet X ──► provider P (agent 1 owner)  ──► market owners C…H (agents 3–8), 0.05 tQDAY each, minutes before they register
 *                      ├─► owner O (agent 2, a client)
 *                      └─► payer Y (agentless client `chainpe-payer`)
 * All market endpoints live on one host. Y and agent 2 are the only clients of C–H.
 *
 * Model v1 (as observed live): cluster c:1 = {1, 3–8} via direct_funding + same_endpoint_host; agent 2 and Y are outside it, so no
 * SYBIL_CLUSTER and nothing else. Model v2: Y is an address node with indexed funding, the root-funder walk reaches X for every team
 * wallet, and paying inside the same root joins agent 2 and Y to the cluster → COMMON_CONTROL on agents 1–8, and SYBIL_CLUSTER on
 * every member whose counterparty weight is now inside it (2–8).
 */
import { describe, expect, it } from 'vitest';
import { analyzeGraph, evaluateWorld, MODEL_V1, MODEL_V2, rootFunder, type TrustConfig } from '../src/index.ts';
import { DAY, T0, WorldBuilder } from './scenarios.ts';

const X = '0x34557d84000000000000000000000000000006c6';
const P = '0x74e36d4a7b33057e3928ce4bf4c8c53a93361c34';
const O = '0x68b24daf403605cc37d5cd19b7c063d1b398c5f2';
const Y = '0x9df6f290ec618f3032f0c12c4e88c79e42b44f08';
const MARKET = [
  '0xd34e5f721025e61bd1f71e4749ffd9b463e60823',
  '0x57b71c046a482f02d09f0b9a3c9dbd7f8e382308',
  '0x4e2881bcf1431116cc4c26aa99f45da9bdcfa238',
  '0xd4b2150f033c6ac4c2b124fe619a463cbed2070c',
  '0x6cf5390238e088a0db3e717eb80475452e3348e2',
  '0xe9515715919aaa4726eb4deb691fe03ae126a6e4',
];
const HOST = 'aevum.189-72-154-215.sslip.io';
const CFG: TrustConfig = { neutralFunders: [], sharedHostSuffixes: [], chainpeValidators: [] };
const EVAL = T0 + 5 * DAY;

function seedWorld() {
  const b = new WorldBuilder(EVAL);
  b.agent(1, { regDaysAgo: 22, owner: P, wallet: P, hosts: [HOST] });
  b.agent(2, { regDaysAgo: 1.9, owner: O, wallet: O });
  MARKET.forEach((m, i) => b.agent(3 + i, { regDaysAgo: 2.05 - i / (24 * 60), owner: m, wallet: m, hosts: [HOST] }));
  b.transfer(X, P, EVAL - 23 * DAY); // provider funded weeks before the rest (v1's 72 h common_funder window misses it)
  b.transfer(X, O, EVAL - 2.2 * DAY);
  b.transfer(X, Y, EVAL - 2.2 * DAY + 60);
  MARKET.forEach((m, i) => b.transfer(P, m, EVAL - 2.06 * DAY + i * 30));
  const PRICE = '50000';
  const day1 = { amount: PRICE, mode: 'escrow' as const };
  // day 1: C, E, G by the payer Y (agentless); D, F by agent 2. G never delivered.
  b.job(3, null, { ...day1, daysAgo: 2, outcome: 'validated' });
  b.job(4, 2, { ...day1, daysAgo: 1.99, outcome: 'validated' });
  b.job(5, null, { ...day1, daysAgo: 1.98 });
  b.job(6, 2, { ...day1, daysAgo: 1.97 });
  b.job(7, null, { ...day1, daysAgo: 1.96, outcome: 'completion_timeout' });
  // day 2: clients swap; H never delivered
  b.job(3, 2, { ...day1, daysAgo: 1 });
  b.job(4, null, { ...day1, daysAgo: 0.99, outcome: 'validated' });
  b.job(5, 2, { ...day1, daysAgo: 0.98 });
  b.job(6, null, { ...day1, daysAgo: 0.97 });
  b.job(8, 2, { ...day1, daysAgo: 0.96, outcome: 'completion_timeout' });
  const world = b.finalize();
  for (const r of world.requests) if (r.consumer === null) r.payer = Y; // one agentless payer, as live
  for (const r of world.requests) if (r.consumer === '2') r.payer = O;
  return world;
}

const codes = (m: Map<string, Array<{ code: string }>>, id: string) => (m.get(id) ?? []).map((f) => f.code).sort();

describe('live seed topology', () => {
  it('v1 reproduces the live observation: c:1 = {1, 3–8}, no SYBIL_CLUSTER, no COMMON_CONTROL', () => {
    const g = analyzeGraph(seedWorld(), MODEL_V1, CFG, EVAL);
    expect([...g.clusters.clusters.keys()]).toEqual(['c:1']);
    const c = g.clusters.clusters.get('c:1')!;
    expect(c.members).toEqual(['1', '3', '4', '5', '6', '7', '8']);
    expect(c.addresses).toBeUndefined();
    expect(g.clusters.clusterOf.has('2')).toBe(false);
    for (let id = 1; id <= 8; id++) {
      expect(codes(g.flags, String(id))).not.toContain('SYBIL_CLUSTER');
      expect(codes(g.flags, String(id))).not.toContain('COMMON_CONTROL');
    }
  });

  it('v2: agent 2 and the payer join c:1; COMMON_CONTROL on agents 1–8; SYBIL_CLUSTER where the weight is inside', () => {
    const world = seedWorld();
    const g = analyzeGraph(world, MODEL_V2, CFG, EVAL);
    expect([...g.clusters.clusters.keys()]).toEqual(['c:1']);
    const c = g.clusters.clusters.get('c:1')!;
    expect(c.members).toEqual(['1', '2', '3', '4', '5', '6', '7', '8']);
    expect(c.addresses).toEqual([`addr:${Y}`]);
    const sig = new Set(c.signals.flatMap((s) => s.signals));
    expect(sig.has('common_root_funder')).toBe(true);
    expect(sig.has('paid_within_root')).toBe(true);
    for (let id = 1; id <= 8; id++) expect(codes(g.flags, String(id))).toContain('COMMON_CONTROL');
    for (let id = 2; id <= 8; id++) expect(codes(g.flags, String(id))).toContain('SYBIL_CLUSTER');
    expect(codes(g.flags, '1')).not.toContain('SYBIL_CLUSTER'); // agent 1 has no jobs in the seed
    const ev = g.flags.get('3')!.find((f) => f.code === 'COMMON_CONTROL')!.evidence;
    expect(ev).toMatchObject({ clusterId: 'c:1', size: 9, addresses: [Y] });

    // the score: COMMON_CONTROL is medium (−5, bounded by mediumMax); the high SYBIL_CLUSTER caps it; v1 scores are untouched
    const v1 = evaluateWorld(world, MODEL_V1, CFG, EVAL).scores;
    const v2 = evaluateWorld(world, MODEL_V2, CFG, EVAL).scores;
    for (let id = 1; id <= 8; id++) {
      const f = v2.get(String(id))!.riskFlags;
      expect(f.find((x) => x.code === 'COMMON_CONTROL')).toMatchObject({ bit: 12, severity: 'medium' });
      expect(v1.get(String(id))!.riskFlags.map((x) => x.code)).not.toContain('COMMON_CONTROL');
      expect(v2.get(String(id))!.score).toBeLessThanOrEqual(v1.get(String(id))!.score);
    }
    expect(v2.get('1')!.score).toBe(v1.get('1')!.score - MODEL_V2.score.mediumPenalty);
  });

  it('rootFunder: stops at maxHops, at cycles and at addresses with no funder', () => {
    const ff = new Map([
      ['a', 'b'],
      ['b', 'c'],
      ['c', 'd'],
      ['d', 'e'],
      ['x', 'y'],
      ['y', 'x'],
    ]);
    expect(rootFunder('a', ff, 3)).toBe('d');
    expect(rootFunder('a', ff, 1)).toBe('b');
    expect(rootFunder('x', ff, 3)).toBe('y');
    expect(rootFunder('zz', ff, 3)).toBeNull();
  });

  it('v2 without any agentless payer or shared root behaves like v1 on the clusters', () => {
    const world = seedWorld();
    world.requests = world.requests.filter((r) => r.consumer !== null);
    world.transfers = world.transfers.filter((t) => t.from !== X);
    const g = analyzeGraph(world, MODEL_V2, CFG, EVAL);
    expect(g.clusters.clusters.get('c:1')!.members).toEqual(['1', '3', '4', '5', '6', '7', '8']);
    expect(g.clusters.clusters.get('c:1')!.addresses).toEqual([]);
  });
});
