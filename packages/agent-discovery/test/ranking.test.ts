/** DIS-02: the ranking order matches the fixture expectations. Fixture scores stand in for M4 trust scores. */
import { describe, expect, it } from 'vitest';
import { priceFit, rankServices, WEIGHTS, type Candidate } from '../src/index.ts';

const sid = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;
const c = (n: number, o: Partial<Candidate>): Candidate => ({
  serviceId: sid(n),
  priceAtomic: 500_000n,
  score: 50,
  confidence: 50,
  textRank: 0.1,
  availability24h: 1,
  flags: [],
  ...o,
});

describe('DIS-02 ranking fixtures', () => {
  const fixture = [
    c(1, { score: 77, confidence: 72 }), // trusted, proven
    c(2, { score: 43, confidence: 0 }), // brand-new agent (TE-01 prior)
    c(3, { score: 77, confidence: 72, priceAtomic: 900_000n }), // same trust, pricier
    c(4, { score: 90, confidence: 80, flags: [{ code: 'COLLUSION_RING', severity: 'critical' }] }), // hidden
    c(5, { score: 77, confidence: 72 }), // exact tie with #1 → serviceId order
    c(6, { score: 60, confidence: 40, availability24h: 0 }), // endpoint down
    c(7, { score: 60, confidence: 40, textRank: 0.4 }), // best text match
  ];

  it('orders by the weighted formula; CRITICAL hidden; ties break on serviceId', () => {
    const r = rankServices(fixture, { maxPriceAtomic: 1_000_000n });
    // by hand: #1/#5 0.694, #3 0.674, #7 0.665, #6 0.4525, #2 0.399
    expect(r.map((x) => x.candidate.serviceId)).toEqual([sid(1), sid(5), sid(3), sid(7), sid(6), sid(2)]);
    expect(r.find((x) => x.candidate.serviceId === sid(4))).toBeUndefined();
    const top = r[0]!;
    expect(top.rankFactors).toEqual({ score: 0.77, confidence: 0.72, relevance: 0.25, availability: 1, priceFit: 0.5 });
    expect(top.rank).toBeCloseTo(0.694, 6);
    expect(r.find((x) => x.candidate.serviceId === sid(7))!.rankFactors.relevance).toBe(1);
  });

  it('includeCritical shows flagged agents', () => {
    expect(rankServices(fixture, { includeCritical: true })[0]!.candidate.serviceId).toBe(sid(4));
  });

  it('is deterministic for any input order', () => {
    const a = rankServices(fixture).map((x) => x.candidate.serviceId);
    const b = rankServices([...fixture].reverse()).map((x) => x.candidate.serviceId);
    expect(b).toEqual(a);
  });

  it('priceFit on bigints; unknown availability = 0.5; no trust yet = 0', () => {
    expect(priceFit(250_000n, 1_000_000n)).toBe(0.75);
    expect(priceFit(2_000_000n, 1_000_000n)).toBe(0);
    expect(priceFit(1n, 0n)).toBe(0);
    expect(priceFit(1n, undefined)).toBe(0.5);
    const [x] = rankServices([c(9, { score: null, confidence: null, availability24h: null, textRank: null })]);
    expect(x!.rankFactors).toEqual({ score: 0, confidence: 0, relevance: 0, availability: 0.5, priceFit: 0.5 });
    expect(Object.values(WEIGHTS).reduce((s, w) => s + w, 0)).toBeCloseTo(1, 9);
  });
});
