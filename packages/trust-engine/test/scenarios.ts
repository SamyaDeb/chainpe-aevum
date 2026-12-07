/**
 * Scenario builder for the TE fixtures. `gen-fixtures.ts` turns each scenario into
 * test/fixtures/TE-xx.json (world + pinned outputs); engine.test.ts recomputes and compares. The builder is deterministic.
 */
import { keccak256, stringToBytes, type Hex } from 'viem';
import { countFeedback, type FeedbackRow } from '../src/reputation.ts';
import type { Outcome } from '../src/types.ts';
import type { AgentFact, FeedbackFact, RequestFact, TrustConfig, ValidationFact, World } from '../src/world.ts';

export const DAY = 86_400;
/** evaluation time of every fixture: 2026-12-01T00:00:00Z */
export const T0 = Date.UTC(2026, 11, 1) / 1000;
export const CHAINPE_VALIDATOR = '0x00000000000000000000000000000000000c0de1';
export const FAUCET = '0x33d1000000000000000000000000000000000acc';

export const CONFIG: TrustConfig = {
  neutralFunders: [FAUCET],
  sharedHostSuffixes: ['vercel.app', 'railway.app'],
  chainpeValidators: [CHAINPE_VALIDATOR],
};

const hex40 = (prefix: string, n: number) => `0x${prefix}${n.toString(16).padStart(40 - prefix.length, '0')}`;
export const ownerOf = (id: number) => hex40('a0', id);
export const walletOf = (id: number) => hex40('b0', id);
const h32 = (s: string) => keccak256(stringToBytes(s));

export class WorldBuilder {
  readonly world: World = {
    agents: [],
    requests: [],
    feedback: [],
    validations: [],
    paymentFailures: [],
    transfers: [],
    raters: {},
    overrides: {},
  };
  private log = 0;
  private seq = 0;
  constructor(readonly evalTime = T0) {}

  private pos(time: number) {
    return { block: Math.floor(time / 2) - 800_000_000, logIndex: this.log++ };
  }

  agent(
    id: number,
    o: {
      regDaysAgo?: number;
      owner?: string;
      wallet?: string | null;
      domainVerified?: boolean;
      hosts?: string[];
      availability?: number | null;
    } = {},
  ): this {
    const registeredAt = this.evalTime - Math.round((o.regDaysAgo ?? 0) * DAY);
    const a: AgentFact = {
      agentId: String(id),
      owner: (o.owner ?? ownerOf(id)).toLowerCase(),
      wallet: o.wallet === null ? null : (o.wallet ?? walletOf(id)).toLowerCase(),
      registeredAt,
      registeredBlock: this.pos(registeredAt).block,
      domainVerified: o.domainVerified ?? false,
      endpointHosts: o.hosts ?? [],
      availability24h: o.availability ?? null,
    };
    this.world.agents.push(a);
    return this;
  }

  /** a terminal (or open) job; returns the requestId */
  job(
    provider: number,
    consumer: number | null,
    o: {
      daysAgo?: number;
      at?: number;
      amount?: string;
      price?: string;
      outcome?: Outcome | null;
      mode?: 'direct' | 'escrow';
      level?: number;
      bps?: number | null;
      refunded?: string;
      dispute?: 'none' | 'open' | 'resolved';
      confirmAfter?: number;
    } = {},
  ): Hex {
    const n = this.seq++;
    const time = o.at ?? this.evalTime - Math.round((o.daysAgo ?? 1) * DAY);
    const outcome = o.outcome === undefined ? 'confirmed' : o.outcome;
    const levelByOutcome: Record<string, number> = {
      confirmed: 2,
      review_timeout: 2,
      validated: 3,
      satisfied: 1,
      unsatisfied: 1,
      provider_cancel: 4,
      completion_timeout: 4,
      dispute_resolved: 4,
      refunded: 4,
    };
    const requestId = h32(`request:${n}`);
    const r: RequestFact = {
      requestId,
      paymentId: h32(`payment:${n}`),
      ...this.pos(time),
      provider: String(provider),
      consumer: consumer === null ? null : String(consumer),
      payer: consumer === null ? hex40('c0', n) : walletOf(consumer),
      mode: o.mode ?? 'escrow',
      outcome,
      payerShareBps: o.bps ?? null,
      amountAtomic: o.amount ?? '500000',
      refundedAtomic: o.refunded ?? '0',
      evidenceLevel: o.level ?? (outcome ? levelByOutcome[outcome]! : 0),
      paidAt: time - 600,
      terminalAt: outcome ? time : null,
      confirmedAt: outcome ? time - 600 + (o.confirmAfter ?? 300) : null,
      priceAtomic: o.price ?? o.amount ?? '500000',
      disputeOpened: (o.dispute ?? (outcome === 'dispute_resolved' ? 'resolved' : 'none')) !== 'none',
      disputeOpen: o.dispute === 'open',
    };
    this.world.requests.push(r);
    return requestId;
  }

  /** feedback from the consumer's agentWallet on `requestId`; counting rules applied by finalize() */
  feedback(
    provider: number,
    client: number,
    value: number,
    requestId: Hex | null,
    o: { hoursAfter?: number; at?: number; fileOk?: boolean | null } = {},
  ): this {
    const req = this.world.requests.find((r) => r.requestId === requestId);
    const time = o.at ?? (req ? (req.terminalAt ?? req.paidAt) : this.evalTime - DAY) + (o.hoursAfter ?? 1) * 3600;
    const idx =
      this.world.feedback.filter((f) => f.agentId === String(provider) && f.clientAgentId === String(client)).length +
      1;
    const f: FeedbackFact = {
      agentId: String(provider),
      client: walletOf(client),
      clientAgentId: String(client),
      feedbackIndex: idx,
      value,
      requestId,
      ...this.pos(time),
      time,
      counted: false,
      revoked: false,
      fileOk: o.fileOk === undefined ? true : o.fileOk,
      evidenceLevel: req?.evidenceLevel ?? 0,
    };
    this.world.feedback.push(f);
    return this;
  }

  validation(provider: number, validator: string, response: number, requestId: Hex): this {
    const req = this.world.requests.find((r) => r.requestId === requestId)!;
    const time = (req.terminalAt ?? req.paidAt) - 60;
    const v: ValidationFact = {
      requestHash: h32(`validation:${requestId}`),
      agentId: String(provider),
      validator: validator.toLowerCase(),
      response,
      time,
      ...this.pos(time),
    };
    this.world.validations.push(v);
    return this;
  }

  transfer(from: string, to: string, time: number, token: 'native' | 'tusd8' = 'native'): this {
    this.world.transfers.push({ from: from.toLowerCase(), to: to.toLowerCase(), time, ...this.pos(time), token });
    return this;
  }

  rater(id: number, score: number, confidence: number): this {
    this.world.raters[String(id)] = { score, confidence };
    return this;
  }

  /** apply to every feedback entry (eligibility = terminal request with FeedbackEligible) */
  finalize(): World {
    const byReq = new Map<string, FeedbackFact[]>();
    for (const f of this.world.feedback)
      byReq.set(f.requestId ?? `none:${f.block}:${f.logIndex}`, [
        ...(byReq.get(f.requestId ?? `none:${f.block}:${f.logIndex}`) ?? []),
        f,
      ]);
    for (const [rid, list] of byReq) {
      const req = this.world.requests.find((r) => r.requestId === rid && r.outcome !== null);
      const elig = req
        ? { requestId: rid, payeeAgentId: req.provider, client: req.payer, sessionKey: null, time: req.terminalAt! }
        : null;
      const rows: FeedbackRow[] = list.map((f) => ({
        agentId: f.agentId,
        client: f.client,
        feedbackIndex: String(f.feedbackIndex),
        requestId: f.requestId,
        revoked: f.revoked,
        fileState: f.fileOk === true ? 'ok' : 'unavailable',
        block: f.block,
        logIndex: f.logIndex,
        time: f.time,
      }));
      const res = countFeedback(rows, elig);
      for (const f of list) f.counted = res.get(`${f.agentId}:${f.client}:${f.feedbackIndex}`)!.counted;
    }
    return this.world;
  }
}

export interface Scenario {
  id: string;
  title: string;
  subjects: string[];
  /** variants: each is a separate world (e.g. TE-04 a/b, TE-13 with/without validation) */
  variants: Record<string, { world: World; evalTime: number }>;
}

const FB90 = [85, 95, 90, 90, 88, 92, 90, 90, 86, 94];

/** TE-02 base: provider 1 (30 d old), 10 independent new clients 2..11, escrow 0.5 jobs 10..1 days ago, feedback avg 90 */
function te02(
  o: { validated?: boolean; credibleRaters?: boolean; oneClient?: boolean; extra?: string } = {},
): WorldBuilder {
  const b = new WorldBuilder().agent(1, { regDaysAgo: 30 });
  for (let c = 2; c <= 11; c++) b.agent(o.oneClient ? 2 : c, { regDaysAgo: 1 });
  b.world.agents = b.world.agents.filter((a, i, all) => all.findIndex((x) => x.agentId === a.agentId) === i);
  for (let i = 0; i < 10; i++) {
    const client = o.oneClient ? 2 : 2 + i;
    const rid = b.job(1, client, { daysAgo: 10 - i, outcome: o.validated ? 'validated' : 'confirmed' });
    if (o.validated) b.validation(1, CHAINPE_VALIDATOR, 95, rid);
    b.feedback(1, client, FB90[i]!, rid);
    if (o.credibleRaters) b.rater(client, 80, 80);
  }
  if (o.extra) {
    b.agent(12, { regDaysAgo: 1 });
    const rid = b.job(1, 12, { daysAgo: 0.5, amount: o.extra });
    b.feedback(1, 12, 90, rid);
  }
  return b;
}

const one = (b: WorldBuilder) => ({ world: b.finalize(), evalTime: b.evalTime });

export function scenarios(): Scenario[] {
  const s: Scenario[] = [];

  s.push({
    id: 'TE-01',
    title: 'new agent, no events, no wallet',
    subjects: ['1'],
    variants: { main: one(new WorldBuilder().agent(1, { wallet: null })) },
  });

  s.push({
    id: 'TE-02',
    title: '10 escrow jobs (0.5) from 10 independent new clients, avg feedback 90, age 30 d, no validations',
    subjects: ['1'],
    variants: { main: one(te02()) },
  });

  s.push({
    id: 'TE-02b',
    title: 'TE-02 + 10 validations at 95 by the ChainPe validator + raters with confidence ≥ 70',
    subjects: ['1'],
    variants: { main: one(te02({ validated: true, credibleRaters: true })) },
  });

  s.push({
    id: 'TE-03',
    title: 'TE-02 but all 10 jobs from one client',
    subjects: ['1'],
    variants: { main: one(te02({ oneClient: true })) },
  });

  s.push({
    id: 'TE-04',
    title: 'TE-02 + one 100 tUSD8 job vs TE-02 + one 0.5 tUSD8 job',
    subjects: ['1'],
    variants: { big: one(te02({ extra: '100000000' })), small: one(te02({ extra: '500000' })) },
  });

  {
    const b = new WorldBuilder().agent(1, { regDaysAgo: 30 });
    for (let c = 2; c <= 7; c++) b.agent(c, { regDaysAgo: 10 });
    [5, 4, 3].forEach((d, i) => b.job(1, 2 + i, { daysAgo: d }));
    [2, 1.5, 1].forEach((d, i) => b.job(1, 5 + i, { daysAgo: d, outcome: 'completion_timeout' }));
    s.push({
      id: 'TE-05',
      title: '3 refundExpired in 2 days out of 6 jobs',
      subjects: ['1'],
      variants: { main: one(b) },
    });
  }

  {
    const b = new WorldBuilder().agent(1, { regDaysAgo: 20 }).agent(2, { regDaysAgo: 20 });
    const r1 = b.job(2, 1, { daysAgo: 2, mode: 'direct', outcome: 'satisfied', amount: '100000' });
    const r2 = b.job(1, 2, {
      daysAgo: 2,
      mode: 'direct',
      outcome: 'satisfied',
      amount: '100000',
      at: T0 - 2 * DAY + 1800,
    });
    b.feedback(2, 1, 100, r1, { hoursAfter: 1 });
    b.feedback(1, 2, 100, r2, { hoursAfter: 2 });
    s.push({
      id: 'TE-06',
      title: 'A↔B mutual 100 ratings within a day, otherwise isolated',
      subjects: ['1', '2'],
      variants: { main: one(b) },
    });
  }

  {
    const b = new WorldBuilder().agent(1, { regDaysAgo: 25 }).agent(2, { regDaysAgo: 25 }).agent(3, { regDaysAgo: 25 });
    for (let round = 0; round < 20; round++) {
      const t = T0 - (20 - round) * DAY;
      b.job(2, 1, { at: t, mode: 'direct', outcome: 'satisfied', amount: '100000' });
      b.job(3, 2, { at: t + 1200, mode: 'direct', outcome: 'satisfied', amount: '100000' });
      b.job(1, 3, { at: t + 2400, mode: 'direct', outcome: 'satisfied', amount: '100000' });
    }
    s.push({
      id: 'TE-07',
      title: 'ring A→B→C→A paying 0.1 each within 1 h, 20 times',
      subjects: ['1', '2', '3'],
      variants: { main: one(b) },
    });
  }

  {
    const b = new WorldBuilder().agent(1, { regDaysAgo: 30 }).agent(2, { regDaysAgo: 30 });
    b.feedback(1, 2, 100, keccak256(stringToBytes('no such request')), { at: T0 - DAY });
    b.feedback(1, 2, 100, null, { at: T0 - DAY / 2 });
    s.push({ id: 'TE-08', title: 'feedback without eligibility', subjects: ['1'], variants: { main: one(b) } });
  }

  {
    const mk = () => {
      const b = new WorldBuilder().agent(1, { regDaysAgo: 60 });
      for (let i = 0; i < 10; i++) {
        b.agent(2 + i, { regDaysAgo: 61 });
        const rid = b.job(1, 2 + i, { daysAgo: 60 - i });
        b.feedback(1, 2 + i, 95, rid);
      }
      return b.finalize();
    };
    s.push({
      id: 'TE-09',
      title: '60-day-old flawless history, no activity since (now vs. right after the last job)',
      subjects: ['1'],
      variants: { now: { world: mk(), evalTime: T0 }, then: { world: mk(), evalTime: T0 - 50 * DAY } },
    });
  }

  s.push({
    id: 'TE-10',
    title: 'identical input twice (TE-02 world; the test also shuffles event order)',
    subjects: ['1'],
    variants: { main: one(te02()) },
  });

  {
    // validator agent 3 has the provider's owner (same cluster) and validates at 100
    const b = new WorldBuilder()
      .agent(1, { regDaysAgo: 30 })
      .agent(2, { regDaysAgo: 30 })
      .agent(3, { regDaysAgo: 30, owner: ownerOf(1) });
    const rid = b.job(1, 2, { daysAgo: 3 });
    b.validation(1, walletOf(3), 100, rid);
    s.push({
      id: 'TE-11',
      title: "validator in the provider's cluster gives 100",
      subjects: ['1'],
      variants: { main: one(b) },
    });
  }

  {
    const b = new WorldBuilder().agent(1, { regDaysAgo: 40 });
    for (let c = 2; c <= 6; c++) b.agent(c, { regDaysAgo: 40 });
    b.job(1, 2, { daysAgo: 20 });
    b.job(1, 3, { daysAgo: 15 });
    b.job(1, 4, { daysAgo: 12, outcome: 'dispute_resolved', bps: 10_000 });
    b.job(1, 5, { daysAgo: 10 });
    b.job(1, 6, { daysAgo: 8, outcome: 'dispute_resolved', bps: 8_000 });
    s.push({ id: 'TE-12', title: 'provider loses 2 disputes', subjects: ['1'], variants: { main: one(b) } });
  }

  {
    const mk = (validated: boolean) => {
      const b = new WorldBuilder().agent(1).agent(2);
      const rid = b.job(2, 1, { at: T0 - 1800, outcome: validated ? 'validated' : 'confirmed' });
      if (validated) b.validation(2, CHAINPE_VALIDATOR, 92, rid);
      b.feedback(2, 1, 90, rid, { at: T0 - 600 });
      return { world: b.finalize(), evalTime: T0 };
    };
    s.push({
      id: 'TE-13',
      title:
        'demo: brand-new B, one escrow job (0.5) from new A, validated at 92, feedback 90 (and without the validation)',
      subjects: ['2'],
      variants: { validated: mk(true), plain: mk(false) },
    });
  }
  return s;
}
