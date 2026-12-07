import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Hex } from 'viem';
import { describe, expect, it } from 'vitest';
import {
  aggregateFeedback,
  amountTUSD8,
  amountWeight,
  canonicalJson,
  computeScore,
  countFeedback,
  disputeFault,
  evidenceTree,
  hashCanonical,
  merkleLayers,
  MODEL_V1,
  processProof,
  registrableDomain,
  serviceOutcome,
  ZERO32,
  type FeedbackRow,
  type RequestEvent,
} from '../src/index.ts';
import { emptyInputs } from './engine.test.ts';

const T = 1_800_000_000;
const id = (n: number) => `0x${n.toString(16).padStart(64, '0')}` as Hex;
const req = (n: number, o: Partial<RequestEvent> = {}): RequestEvent => ({
  requestId: id(n),
  paymentId: id(1000 + n),
  block: n,
  logIndex: 0,
  time: T - 86_400,
  role: 'provider',
  counterparty: `a:${100 + n}`,
  mode: 'escrow',
  outcome: 'confirmed',
  payerShareBps: null,
  amountAtomic: 500_000n,
  refundedAtomic: 0n,
  evidenceLevel: 2,
  disputeOpened: false,
  disputeOpen: false,
  ...o,
});

describe('A3 amountTUSD8 (the single bigint → float conversion)', () => {
  it('converts atomic units with 6 decimals', () => {
    expect(amountTUSD8(0n)).toBe(0);
    expect(amountTUSD8(1n)).toBe(0.000001);
    expect(amountTUSD8(500_000n)).toBe(0.5);
    expect(amountTUSD8(100_000_000n)).toBe(100);
    expect(() => amountTUSD8(-1n)).toThrow(RangeError);
  });
  it('m(e): 0.01 → 0.57, 0.5 → 0.92, ≥ 1 → 1.0', () => {
    expect(amountWeight(10_000n, MODEL_V1)).toBeCloseTo(0.5751, 3);
    expect(amountWeight(500_000n, MODEL_V1)).toBeCloseTo(0.926, 3);
    expect(amountWeight(1_000_000n, MODEL_V1)).toBe(1);
    expect(amountWeight(10n ** 30n, MODEL_V1)).toBe(1);
  });
});

describe('A3 lint: no other trust-engine file calls Number(', () => {
  it('only src/amount.ts converts with Number()', () => {
    const src = fileURLToPath(new URL('../src/', import.meta.url));
    const files: string[] = [];
    const walk = (d: string) => {
      for (const e of readdirSync(d)) {
        const p = join(d, e);
        if (statSync(p).isDirectory()) walk(p);
        else if (p.endsWith('.ts')) files.push(p);
      }
    };
    walk(src);
    const offenders = files.filter(
      (f) => !f.endsWith('amount.ts') && /(^|[^.\w])Number\s*\(/m.test(readFileSync(f, 'utf8')),
    );
    expect(offenders).toEqual([]);
    expect(readFileSync(join(src, 'amount.ts'), 'utf8').match(/eslint-disable-next-line/g)).toHaveLength(1);
  });
});

describe('outcome tables', () => {
  it('S outcome values', () => {
    expect(serviceOutcome(req(1, { outcome: 'review_timeout' }), MODEL_V1)).toBe(0.8);
    expect(serviceOutcome(req(1, { outcome: 'provider_cancel' }), MODEL_V1)).toBe(0.3);
    expect(serviceOutcome(req(1, { outcome: 'dispute_resolved', payerShareBps: 2500 }), MODEL_V1)).toBe(0.75);
    expect(serviceOutcome(req(1, { outcome: 'dispute_resolved', payerShareBps: null }), MODEL_V1)).toBe(1);
    expect(serviceOutcome(req(1, { outcome: 'refunded', refundedAtomic: 500_000n }), MODEL_V1)).toBeCloseTo(0.3, 9);
    expect(serviceOutcome(req(1, { outcome: 'refunded', refundedAtomic: 250_000n }), MODEL_V1)).toBeCloseTo(0.65, 9);
    expect(serviceOutcome(req(1, { outcome: 'refunded', amountAtomic: 0n }), MODEL_V1)).toBeCloseTo(0.3, 9);
    expect(serviceOutcome(req(1, { outcome: 'nope' as never }), MODEL_V1)).toBeNull();
  });
  it('X faults', () => {
    const d = (o: Partial<RequestEvent>) => disputeFault(req(1, o), MODEL_V1);
    expect(d({ disputeOpen: true, disputeOpened: true })).toBe(0.3);
    expect(d({})).toBe(0);
    expect(d({ disputeOpened: true, outcome: 'dispute_resolved', payerShareBps: 9000 })).toBe(1);
    expect(d({ disputeOpened: true, outcome: 'dispute_resolved', payerShareBps: 1000 })).toBe(0);
    expect(d({ disputeOpened: true, outcome: 'dispute_resolved', payerShareBps: 1000, role: 'consumer' })).toBe(1);
    expect(d({ disputeOpened: true, outcome: 'dispute_resolved', payerShareBps: 9000, role: 'consumer' })).toBe(0);
    expect(d({ disputeOpened: true, outcome: 'dispute_resolved', payerShareBps: 4000 })).toBe(0.5);
  });
});

describe('computeScore branches', () => {
  it('payment failures: payer-side codes count 0, network causes are excluded; frivolous dispute 0.5', () => {
    const base = { ...emptyInputs(), registeredAt: T - 40 * 86_400 };
    const fail = (code: string, role: 'payer' | 'payee') => ({
      paymentId: id(7),
      block: 9,
      logIndex: 0,
      time: T - 3600,
      role,
      code,
      amountAtomic: 1_000_000n,
      counterparty: 'a:9',
    });
    const a = computeScore(
      { ...base, paymentFailures: [fail('INSUFFICIENT_BALANCE', 'payer'), fail('PAYEE_BLACKLISTED', 'payee')] },
      MODEL_V1,
      T,
    );
    expect(a.components.P).toBeLessThan(0.5);
    const b = computeScore(
      { ...base, paymentFailures: [fail('RPC_ERROR', 'payer'), fail('TOKEN_PAUSED', 'payee')] },
      MODEL_V1,
      T,
    );
    expect(b.components.P).toBe(0.5);
    const c = computeScore(
      {
        ...base,
        requests: [req(1, { role: 'consumer', outcome: 'dispute_resolved', payerShareBps: 1000, disputeOpened: true })],
      },
      MODEL_V1,
      T,
    );
    expect(c.explanations.P.top[0]!.x).toBe(0.5);
    expect(c.evidence.map((e) => e.kind)).toEqual(['service_request', 'payment', 'dispute']);
  });

  it('flags: ENDPOINT_DOWN (medium −5), FEEDBACK_BURST, overrides suppress, reciprocal/circular pair factors, same-cluster exclusion', () => {
    const fb = (n: number, client: string, t = T - 3600 + n * 60) => ({
      id: id(n),
      block: n,
      logIndex: 0,
      time: t,
      client,
      value: 100,
      fileOk: n % 2 === 0 ? true : null,
      evidenceLevel: 2,
      requestId: id(n),
    });
    const inputs = {
      ...emptyInputs(),
      registeredAt: T - 40 * 86_400,
      availability24h: 0.5,
      selfCluster: 'c:1',
      clusterOf: { 'a:50': 'c:1' },
      requests: [req(1, { counterparty: 'a:50' }), req(2, { counterparty: 'a:51' })],
      feedback: [1, 2, 3, 4, 5, 6]
        .map((n) => fb(n, `a:${60 + n}`))
        .concat([fb(7, 'a:70'), fb(8, 'a:71'), fb(9, 'a:50')]),
      pairs: { reciprocal: ['a:70'], circular: ['a:71'] },
      raters: { 'a:61': { score: 80, confidence: 90 } },
    };
    const o = computeScore(inputs, MODEL_V1, T);
    expect(o.riskFlags.map((f) => f.code)).toEqual(['ENDPOINT_DOWN', 'FEEDBACK_BURST']);
    expect(o.raw - 10).toBeCloseTo(o.score, 0);
    expect(o.explanations.S.n).toBe(1); // a:50 is in the subject's cluster
    const w = Object.fromEntries(o.explanations.F.top.map((e) => [e.id, e.weight]));
    expect(Object.keys(w)).not.toContain(id(9));
    const all = computeScore({ ...inputs, overrides: ['ENDPOINT_DOWN', 'FEEDBACK_BURST'] }, MODEL_V1, T);
    expect(all.riskFlags).toEqual([]);
    expect(all.score).toBe(Math.round(all.raw));
  });

  it('graph flags merge per code; CRITICAL caps 39 and halves confidence; credible/unknown validators', () => {
    const o = computeScore(
      {
        ...emptyInputs(),
        registeredAt: T - 90 * 86_400,
        domainVerified: true,
        graphFlags: [
          { code: 'COLLUSION_RING', related: ['3'], evidence: { key: 'x' } },
          { code: 'COLLUSION_RING', related: ['2'], evidence: { key: 'y' } },
        ],
        validations: [
          {
            requestHash: id(1),
            block: 1,
            logIndex: 0,
            time: T,
            validator: 'v1',
            validatorClass: 'credible',
            response: 100,
          },
          {
            requestHash: id(2),
            block: 1,
            logIndex: 1,
            time: T,
            validator: 'v2',
            validatorClass: 'unknown',
            response: 100,
          },
        ],
        requests: Array.from({ length: 12 }, (_, i) => req(i + 1)),
      },
      MODEL_V1,
      T,
    );
    expect(o.riskFlags).toHaveLength(1);
    expect(o.riskFlags[0]!.related).toEqual(['2', '3']);
    expect(o.score).toBe(39);
    expect(o.confidenceDetail.flagFactor).toBe(0.5);
    expect(o.confidenceDetail.nVal).toBe(1);
    expect(o.explanations.H.detail!.domainVerified).toBe(1);
  });
});

describe('canonical JSON', () => {
  it('sorts keys, drops undefined, encodes bigint as string, rejects non-finite/unsupported', () => {
    expect(canonicalJson({ b: 1, a: [true, null, 'x', 2n], c: undefined })).toBe('{"a":[true,null,"x","2"],"b":1}');
    expect(() => canonicalJson(Infinity)).toThrow();
    expect(() => canonicalJson(() => 1)).toThrow();
    expect(hashCanonical({ a: 1 })).toBe(hashCanonical({ a: 1 }));
  });
});

describe('evidence Merkle tree', () => {
  it('empty → 0, one leaf → leaf; every proof verifies; odd levels promote', () => {
    expect(evidenceTree('1', []).root).toBe(ZERO32);
    const one = evidenceTree('1', [{ kind: 'feedback', id: id(1), weight1e6: 1, contribution1e6: -2 }]);
    expect(one.root).toBe(one.leaves[0]!.leaf);
    const items = Array.from({ length: 7 }, (_, i) => ({
      kind: (i % 2 ? 'payment' : 'service_request') as 'payment' | 'service_request',
      id: id(7 - i),
      weight1e6: i,
      contribution1e6: i - 3,
    }));
    const t = evidenceTree('42', items);
    expect(t.leaves.map((l) => l.kind)).toEqual([
      'service_request',
      'service_request',
      'service_request',
      'service_request',
      'payment',
      'payment',
      'payment',
    ]);
    for (const l of t.leaves) expect(processProof(l.leaf, l.proof)).toBe(t.root);
    expect(merkleLayers(t.leaves.map((l) => l.leaf)).length).toBe(4);
  });
});

describe('registrable domain', () => {
  it('eTLD+1 approximation, shared hosting and IPs excluded', () => {
    expect(registrableDomain('api.Atlas.example.dev.', [])).toBe('example.dev');
    expect(registrableDomain('x.vercel.app', ['vercel.app'])).toBeNull();
    expect(registrableDomain('127.0.0.1', [])).toBeNull();
    expect(registrableDomain('localhost', [])).toBeNull();
    expect(registrableDomain('single', [])).toBeNull();
  });
});

describe('counting rules (REP-02, pure part)', () => {
  const elig = { requestId: id(1), payeeAgentId: '7', client: '0xc1', sessionKey: '0x5e', time: T };
  const row = (n: number, o: Partial<FeedbackRow> = {}): FeedbackRow => ({
    agentId: '7',
    client: '0xc1',
    feedbackIndex: String(n),
    requestId: id(1),
    revoked: false,
    fileState: 'ok',
    block: n,
    logIndex: 0,
    time: T + 60,
    ...o,
  });
  const res = (rows: FeedbackRow[], e: typeof elig | null = elig) => [...countFeedback(rows, e).values()];
  it('one test per reason', () => {
    expect(res([row(1)], null)[0]).toEqual({ counted: false, reason: 'NO_ELIGIBILITY' });
    expect(res([row(1, { requestId: null })])[0]!.reason).toBe('NO_ELIGIBILITY');
    expect(res([row(1, { agentId: '8' })])[0]!.reason).toBe('NO_ELIGIBILITY');
    expect(res([row(1, { client: '0xbad' })])[0]!.reason).toBe('CLIENT_MISMATCH');
    expect(res([row(1, { client: '0x5E' })])[0]).toEqual({ counted: true, reason: null }); // PolicySpend session key
    expect(res([row(1, { revoked: true })])[0]!.reason).toBe('REVOKED');
    expect(res([row(1, { fileState: 'mismatch' })])[0]!.reason).toBe('HASH_MISMATCH');
    expect(res([row(1, { time: T + 31 * 86_400 })])[0]!.reason).toBe('TOO_LATE');
    expect(res([row(1, { fileState: 'unavailable' })])[0]).toEqual({ counted: true, reason: 'FILE_UNAVAILABLE' });
    expect(res([row(2), row(1)])).toEqual([
      { counted: true, reason: null },
      { counted: false, reason: 'DUPLICATE_FOR_REQUEST' },
    ]);
  });
  it('revoke-and-re-rate: the next earliest non-revoked one becomes counted', () => {
    expect(res([row(1, { revoked: true }), row(2), row(3)]).map((r) => r.reason)).toEqual([
      'REVOKED',
      null,
      'DUPLICATE_FOR_REQUEST',
    ]);
  });
  it("a copied requestId (another payer, another payee) does not take the genuine payment's slot", () => {
    // attacker paid the victim's requestId first, to its own agent 9, and left feedback on agent 7 under the same tag
    const attacker = {
      requestId: id(1),
      paymentId: id(9),
      payeeAgentId: '9',
      client: '0xa7',
      sessionKey: null,
      time: T - 10,
    };
    const victim = { ...elig, paymentId: id(2) };
    const out = [
      ...countFeedback(
        [row(1, { client: '0xa7' }), row(2), row(3, { agentId: '9', client: '0xa7' })],
        [attacker, victim],
      ).values(),
    ];
    expect(out).toEqual([
      { counted: false, reason: 'CLIENT_MISMATCH' }, // the attacker is not the client of a payment to agent 7
      { counted: true, reason: null }, // the victim's feedback still counts
      { counted: true, reason: null }, // the attacker's own payment counts on its own agent only
    ]);
  });
  it('rule 3 is per payment; a single eligibility behaves as before', () => {
    const p1 = { ...elig, paymentId: id(2) };
    const p2 = { ...elig, client: '0xc2', sessionKey: null, paymentId: id(3) }; // a second payer on the same requestId + payee
    const out = [...countFeedback([row(1), row(2, { client: '0xc2' }), row(3)], [p1, p2]).values()];
    expect(out.map((r) => r.reason)).toEqual([null, null, 'DUPLICATE_FOR_REQUEST']);
    expect(res([row(1)], [] as never)).toEqual([{ counted: false, reason: 'NO_ELIGIBILITY' }]);
    expect([...countFeedback([row(2), row(1)], [elig]).values()]).toEqual(res([row(2), row(1)]));
  });
  it('aggregation: counts, reasons, decay-weighted mean, histogram, per tag', () => {
    const a = aggregateFeedback(
      [
        { tag1: 'research', value: 100, counted: true, reason: null, time: T },
        { tag1: 'research', value: 0, counted: true, reason: null, time: T - 45 * 86_400 },
        { tag1: 'code', value: 50, counted: false, reason: 'TOO_LATE', time: T },
      ],
      T,
    );
    expect(a.overall.countCounted).toBe(2);
    expect(a.overall.countRejected).toEqual({ TOO_LATE: 1 });
    expect(a.overall.meanValue).toBeCloseTo(66.6667, 3);
    expect(a.overall.histogram).toEqual([1, 0, 0, 0, 1]);
    expect(a.byTag.code!.meanValue).toBeNull();
  });
});
