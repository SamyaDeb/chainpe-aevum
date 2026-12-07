/**
 * TE-01…TE-13. Each fixture pins the exact output; the expectations are asserted separately, from
 * the doc, so a regenerated fixture cannot hide a broken expectation.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  computeScore,
  evaluateWorld,
  hashCanonical,
  MODEL_V1,
  MODEL_V2,
  MODELS,
  REGISTERED_SPEC_HASHES,
  specHash,
  type ScoreOutput,
  type TrustConfig,
  type World,
} from '../src/index.ts';

interface Fixture {
  id: string;
  specHash: string;
  config: TrustConfig;
  subjects: string[];
  variants: Record<
    string,
    { evalTime: number; world: World; expected: Record<string, ScoreOutput>; outputHash: string }
  >;
}
const load = (id: string): Fixture =>
  JSON.parse(readFileSync(new URL(`./fixtures/${id}.json`, import.meta.url), 'utf8')) as Fixture;
const IDS = [
  'TE-01',
  'TE-02',
  'TE-02b',
  'TE-03',
  'TE-04',
  'TE-05',
  'TE-06',
  'TE-07',
  'TE-08',
  'TE-09',
  'TE-10',
  'TE-11',
  'TE-12',
  'TE-13',
];

const run = (fx: Fixture, v = 'main') => {
  const { world, evalTime } = fx.variants[v]!;
  return evaluateWorld(world, MODEL_V1, fx.config, evalTime).scores;
};
const out = (id: string, v = 'main', agent?: string) => {
  const fx = load(id);
  return run(fx, v).get(agent ?? fx.subjects[0]!)!;
};
const codes = (o: ScoreOutput) => o.riskFlags.map((f) => f.code);

describe('pinned fixtures', () => {
  for (const id of IDS)
    it(`${id}: recomputed output equals the pinned output exactly`, () => {
      const fx = load(id);
      expect(fx.specHash).toBe(specHash(MODEL_V1));
      for (const [name, v] of Object.entries(fx.variants)) {
        const scores = run(fx, name);
        const got = Object.fromEntries(fx.subjects.map((s) => [s, scores.get(s)!]));
        expect(got).toEqual(v.expected);
        expect(hashCanonical(got)).toBe(v.outputHash);
      }
    });
});

describe('expectations', () => {
  it('TE-01 new agent: 43, confidence 0, NEW_AGENT + UNVERIFIED_WALLET', () => {
    const o = out('TE-01');
    expect([o.score, o.confidence, o.raw]).toEqual([43, 0, 42.5]);
    expect(codes(o)).toEqual(['NEW_AGENT', 'UNVERIFIED_WALLET']);
    expect(o.riskFlagsMask).toBe((1 << 6) | (1 << 10));
  });

  it('TE-02: score 75–79 (pinned 75), confidence 62, no flags', () => {
    const o = out('TE-02');
    expect(o.score).toBeGreaterThanOrEqual(75);
    expect(o.score).toBeLessThanOrEqual(79);
    expect([o.score, o.confidence]).toEqual([75, 62]);
    expect(o.riskFlags).toEqual([]);
  });

  it('TE-02b: validations by the ChainPe validator + credible raters → ≥ 80', () => {
    expect(out('TE-02b').score).toBeGreaterThanOrEqual(80);
  });

  it('TE-03: one client → score below TE-02 by ≥ 10, D = 1/3, LOW_DIVERSITY', () => {
    const o = out('TE-03');
    expect(out('TE-02').score - o.score).toBeGreaterThanOrEqual(10);
    expect(o.components.D).toBeCloseTo(1 / 3, 6);
    expect(codes(o)).toContain('LOW_DIVERSITY');
  });

  it('TE-04: a 100 tUSD8 job and a 0.5 tUSD8 job move the score by ≤ 1 from each other', () => {
    expect(Math.abs(out('TE-04', 'big').score - out('TE-04', 'small').score)).toBeLessThanOrEqual(1);
  });

  it('TE-05: HIGH_FAILURE_RATE, score ≤ 59', () => {
    const o = out('TE-05');
    expect(codes(o)).toContain('HIGH_FAILURE_RATE');
    expect(o.score).toBeLessThanOrEqual(59);
  });

  it('TE-06: RECIPROCAL_FEEDBACK on both, F stays at the prior', () => {
    for (const a of ['1', '2']) {
      const o = out('TE-06', 'main', a);
      expect(codes(o)).toContain('RECIPROCAL_FEEDBACK');
      expect(o.components.F).toBe(0.5);
    }
  });

  it('TE-07: ring members get COLLUSION_RING (CRITICAL) and score ≤ 39', () => {
    for (const a of ['1', '2', '3']) {
      const o = out('TE-07', 'main', a);
      expect(codes(o)).toEqual(expect.arrayContaining(['CIRCULAR_FLOW', 'COLLUSION_RING']));
      expect(o.score).toBeLessThanOrEqual(39);
    }
  });

  it('TE-08: feedback without eligibility is not counted, F = prior', () => {
    const fx = load('TE-08');
    expect(fx.variants.main!.world.feedback.every((f) => !f.counted)).toBe(true);
    expect(out('TE-08').components.F).toBe(0.5);
  });

  it('TE-09: an idle flawless history decays toward the priors and loses confidence', () => {
    const now = out('TE-09', 'now');
    const then = out('TE-09', 'then');
    expect(now.components.S).toBeLessThan(then.components.S);
    expect(now.components.S).toBeGreaterThan(0.5);
    expect(now.confidence).toBeLessThan(then.confidence);
  });

  it('TE-10: identical input twice, and shuffled event order → identical output hash', () => {
    const fx = load('TE-10');
    const v = fx.variants.main!;
    const a = hashCanonical(evaluateWorld(v.world, MODEL_V1, fx.config, v.evalTime).scores.get('1'));
    const b = hashCanonical(evaluateWorld(v.world, MODEL_V1, fx.config, v.evalTime).scores.get('1'));
    const shuffled: World = {
      ...v.world,
      requests: [...v.world.requests].reverse(),
      feedback: [...v.world.feedback].reverse(),
      agents: [...v.world.agents].reverse(),
    };
    const c = hashCanonical(evaluateWorld(shuffled, MODEL_V1, fx.config, v.evalTime).scores.get('1'));
    expect(a).toBe(b);
    expect(c).toBe(a);
    expect(a).toBe(hashCanonical(v.expected['1']));
  });

  it("TE-11: a validator in the provider's cluster leaves V at the prior", () => {
    expect(out('TE-11').components.V).toBe(0.5);
  });

  it('TE-12: two lost disputes → DISPUTE_SPIKE, X below the prior-free level, capped ≤ 59', () => {
    const o = out('TE-12');
    expect(codes(o)).toContain('DISPUTE_SPIKE');
    expect(o.components.X).toBeLessThan(0.6);
    expect(o.score).toBeLessThanOrEqual(59);
  });

  it('TE-13 demo: validated job → 50 (49–51), confidence 10; without the validation → 47', () => {
    const v = out('TE-13', 'validated');
    expect(v.score).toBeGreaterThanOrEqual(49);
    expect(v.score).toBeLessThanOrEqual(51);
    expect([v.score, v.confidence]).toEqual([50, 10]);
    const p = out('TE-13', 'plain');
    expect([p.score, p.confidence]).toEqual([47, 5]);
  });
});

describe('model spec', () => {
  it('specHash of models/v1.json is pinned', () => {
    expect(specHash(MODEL_V1)).toBe('0x432c6a31c84554f5cd84764beb3f971b25246697eb40086e92bc1be1bcf3e4cf');
  });
  it('the engine refuses a spec whose hash is not registered', () => {
    const fx = load('TE-01');
    const bad = structuredClone(MODEL_V1);
    bad.kappa = 4;
    const inputs = { ...emptyInputs() };
    expect(() => computeScore(inputs, bad, fx.variants.main!.evalTime)).toThrow(/spec hash/);
    const v9 = { ...structuredClone(MODEL_V1), modelVersion: 9 };
    expect(() => computeScore(inputs, v9, 0)).toThrow(/not registered/);
    expect(() => computeScore(inputs, MODEL_V1, Number.NaN)).toThrow(/evalTime/);
  });
});

export function emptyInputs() {
  return {
    agentId: '1',
    registeredAt: 0,
    domainVerified: false,
    hasWallet: true,
    availability24h: null,
    selfCluster: 'a:1',
    clusterOf: {},
    requests: [],
    feedback: [],
    validations: [],
    paymentFailures: [],
    raters: {},
    pairs: { reciprocal: [], circular: [] },
    cycleRequests: [],
    graphFlags: [],
    overrides: [],
  };
}

describe('model versions', () => {
  const cc = { code: 'COMMON_CONTROL' as const, related: ['2'], evidence: { rule: 'COMMON_CONTROL' } };
  it('a flag the running model does not define is ignored (COMMON_CONTROL under v1); v2 raises it as medium bit 12', () => {
    const at = 100 * 86_400;
    const v1 = computeScore({ ...emptyInputs(), graphFlags: [cc] }, MODEL_V1, at);
    expect(v1.riskFlags.map((f) => f.code)).not.toContain('COMMON_CONTROL');
    const v2 = computeScore({ ...emptyInputs(), graphFlags: [cc] }, MODEL_V2, at);
    expect(v2.riskFlags.find((f) => f.code === 'COMMON_CONTROL')).toMatchObject({ bit: 12, severity: 'medium' });
    expect(v2.riskFlagsMask & (1 << 12)).toBe(1 << 12);
    expect(v2.score).toBe(v1.score - MODEL_V2.score.mediumPenalty);
  });
  it('MODEL_V2 is registered and differs from v1 only by the knobs', () => {
    expect(specHash(MODEL_V2)).toBe(REGISTERED_SPEC_HASHES[2]);
    expect(MODELS[2]).toBe(MODEL_V2);
    const strip = (s: typeof MODEL_V2) => {
      const c = JSON.parse(JSON.stringify(s)) as Record<string, Record<string, unknown>>;
      delete c.clustering!.addressNodes;
      delete c.clustering!.rootFunderMaxHops;
      delete c.flags!.COMMON_CONTROL;
      delete (c as Record<string, unknown>).modelVersion;
      delete (c as Record<string, unknown>).doc;
      return c;
    };
    expect(strip(MODEL_V2)).toEqual(strip(MODEL_V1));
  });
});
