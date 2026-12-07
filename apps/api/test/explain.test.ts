/** TR-02: one plain sentence per component (with and without evidence) and per risk flag code (SYBIL doc §5 style). */
import { describe, expect, it } from 'vitest';
import { MODEL_V1 } from '@chainpe-aevum/trust-engine';
import { COMPONENTS, componentSentence, flagSentence, summary, topFactors } from '../src/domain/explain.ts';

describe('TR-02 explanations', () => {
  it('every component has a sentence, empty and with evidence', () => {
    for (const k of COMPONENTS) {
      const empty = componentSentence(k, { value: 0.5, weight: 0.1, n: 0, detail: { clusters: 0, ageDays: 0 } });
      const full = componentSentence(k, {
        value: 0.84,
        weight: 0.25,
        n: 10,
        effectiveWeight: 7.07,
        detail: { positive: 9, negative: 1, mean: 0.9, clusters: 10, nEff: 9.8, ageDays: 30, domainVerified: 1 },
      });
      for (const s of [empty, full]) {
        expect(s).toMatch(/^[A-Z].*\.$/);
        expect(s.length).toBeLessThan(260);
      }
      expect(full).not.toBe(empty);
    }
    expect(componentSentence('S', { value: 0.844, weight: 0.25, n: 10, detail: { positive: 10, negative: 0 } })).toBe(
      'Service success 0.84 (+8.6 points vs. neutral): 10 finished jobs as a provider, 10 delivered and 0 failed, cancelled or refunded.',
    );
  });

  it('every flag code of model v1 has a sentence built from its evidence', () => {
    const ev: Record<string, Record<string, unknown>> = {
      SYBIL_CLUSTER: { size: 5, insideShare: 0.8 },
      RECIPROCAL_FEEDBACK: {
        a: '12',
        b: '13',
        aToB: 100,
        bToA: 100,
        hoursApart: 3,
        mutualShareA: 0.7,
        mutualShareB: 0.6,
      },
      CIRCULAR_FLOW: { path: ['1', '2', '3'], spanSeconds: 2400 },
      COLLUSION_RING: { nodes: ['a:1', 'a:2', 'a:3'], density: 1, internalWeight: 60, externalWeight: 0 },
      HIGH_FAILURE_RATE: { failed: 3, total: 6 },
      DISPUTE_SPIKE: { lost: 2 },
      NEW_AGENT: { ageDays: 6.2 },
      LOW_DIVERSITY: { jobs: 10, nEff: 1 },
      WASH_PATTERN: { jobs: 12 },
      ENDPOINT_DOWN: { availability24h: 0.5 },
      UNVERIFIED_WALLET: {},
      FEEDBACK_BURST: { count: 7 },
    };
    expect(Object.keys(ev).sort()).toEqual(Object.keys(MODEL_V1.flags).sort());
    for (const [code, e] of Object.entries(ev)) {
      const s = flagSentence(code, e, '12');
      expect(s).toMatch(/\.$/);
      expect(s).not.toMatch(/undefined|NaN/);
    }
    expect(flagSentence('RECIPROCAL_FEEDBACK', ev.RECIPROCAL_FEEDBACK!, '12')).toBe(
      'Agent #12 and #13 rated each other 100 and 100 within 3 hours, and 70 % of their jobs are with each other. Their ratings of each other are not counted.',
    );
    expect(flagSentence('NEW_AGENT', { ageDays: '6.5' }, '1')).toBe(
      'Registered 6 days ago (new agent; no effect on the score).',
    );
    expect(flagSentence('X_UNKNOWN', {}, '1')).toBe('X_UNKNOWN (see evidence).');
  });

  it('top factors and summary', () => {
    const comps = {
      S: {
        value: 0.8,
        weight: 0.25,
        top: [{ kind: 'service_request', id: '0x' + 'ab'.repeat(32), weight: 0.7, x: 1, contribution: 1.4 }],
      },
      V: { value: 0.5, weight: 0.1, top: [] },
      F: {
        value: 0.4,
        weight: 0.2,
        top: [{ kind: 'feedback', id: '0x' + 'cd'.repeat(32), weight: 0.2, x: 0.1, contribution: -0.9 }],
      },
    };
    const t = topFactors(comps);
    expect(t.map((x) => x.effect)).toEqual(['+', '−']);
    expect(summary(comps, [{ severity: 'high' }])).toBe(
      'Strongest: service success (0.80); weakest: feedback quality (0.40). A high-severity flag caps the score.',
    );
    expect(summary({}, [])).toBe('Not scored yet.');
  });
});
