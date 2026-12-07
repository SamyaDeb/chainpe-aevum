/**
 * Trust model v1. Pure: no clock, no I/O, no randomness. Events are evaluated in (block, logIndex)
 * order, so the same inputs give the same output bit for bit. Every constant comes from the model spec (models/v1.json).
 */
import { encodeAbiParameters, keccak256, type Hex } from 'viem';
import { amountTUSD8 } from './amount.ts';
import { assertRegisteredSpec, type Component, type FlagCode, type ModelSpec, type Severity } from './spec.ts';
import type {
  ComponentExplanation,
  ContributingEvent,
  EvidenceItem,
  EvidenceKind,
  FlagOut,
  RequestEvent,
  ScoreInputs,
  ScoreOutput,
} from './types.ts';

const DAY = 86_400;
const COMPONENTS: Component[] = ['S', 'F', 'P', 'H', 'D', 'V', 'X'];

export const r6 = (x: number) => Math.round(x * 1e6) / 1e6;
const clamp = (x: number, lo: number, hi: number) => (x < lo ? lo : x > hi ? hi : x);
const byChain = <T extends { block: number; logIndex: number }>(a: T, b: T) =>
  a.block - b.block || a.logIndex - b.logIndex;

/** age in days (future events count as age 0) */
export const ageDays = (evalTime: number, t: number) => Math.max(0, evalTime - t) / DAY;
export const decay = (age: number, halfLife: number) => Math.pow(2, -age / halfLife);

/** m(e) = 0.5 + 0.5 · min(1, log10(1 + 100·A) / log10(101)), A in tUSD8 */
export function amountWeight(atomic: bigint, spec: ModelSpec): number {
  const a = spec.amountWeight;
  const A = amountTUSD8(atomic);
  return a.min + a.span * Math.min(1, Math.log10(1 + a.scale * A) / Math.log10(a.logBase));
}

/** S outcome value x_e, or null when the outcome is not evidence. */
export function serviceOutcome(e: RequestEvent, spec: ModelSpec): number | null {
  if (e.outcome === 'dispute_resolved') return 1 - (e.payerShareBps ?? 0) / 10_000;
  if (e.outcome === 'refunded') {
    if (e.amountAtomic === 0n) return 1 - spec.service.refundPenalty;
    const ratio = Math.min(1, amountTUSD8(e.refundedAtomic) / amountTUSD8(e.amountAtomic));
    return 1 - spec.service.refundPenalty * ratio;
  }
  const t = spec.service.outcome as Record<string, number>;
  return e.outcome in t ? t[e.outcome]! : null;
}

/** dispute fault of the subject for X (§3.7) */
export function disputeFault(e: RequestEvent, spec: ModelSpec): number {
  const d = spec.dispute;
  if (e.disputeOpen) return d.openFault;
  if (!e.disputeOpened || e.outcome !== 'dispute_resolved' || e.payerShareBps === null) return 0;
  const b = e.payerShareBps;
  if (e.role === 'provider' && b > d.providerLostAboveBps) return 1;
  if (e.role === 'consumer' && b < d.consumerLostBelowBps) return 1;
  if (b >= d.consumerLostBelowBps && b <= d.providerLostAboveBps) return d.splitFault;
  return 0;
}

interface WEvent {
  kind: EvidenceKind;
  id: Hex;
  cluster: string;
  w: number;
  x: number;
}

/** Saturation per counterparty cluster: W'_c = κ·W_c/(κ + W_c); every event in c is scaled by W'_c / W_c. */
export function saturate(events: WEvent[], kappa: number): WEvent[] {
  const W = new Map<string, number>();
  for (const e of events) W.set(e.cluster, (W.get(e.cluster) ?? 0) + e.w);
  return events.map((e) => {
    const wc = W.get(e.cluster)!;
    return wc > 0 ? { ...e, w: e.w * (kappa / (kappa + wc)) } : e;
  });
}

interface Blend {
  value: number;
  sumW: number;
  events: WEvent[];
  denom: number;
}
function blend(events: WEvent[], alpha: number, mu0: number): Blend {
  let sw = 0;
  let swx = 0;
  for (const e of events) {
    sw += e.w;
    swx += e.w * e.x;
  }
  return { value: (swx + alpha * mu0) / (sw + alpha), sumW: sw, events, denom: sw + alpha };
}

const sevRank: Record<Severity, number> = { info: 0, medium: 1, high: 2, critical: 3 };

export const flagLeafId = (code: string, agentId: string): Hex =>
  keccak256(encodeAbiParameters([{ type: 'string' }, { type: 'uint256' }], [code, BigInt(agentId)]));

export function computeScore(inputs: ScoreInputs, spec: ModelSpec, evalTime: number): ScoreOutput {
  assertRegisteredSpec(spec);
  if (!Number.isFinite(evalTime)) throw new TypeError('computeScore: evalTime must be unix seconds');
  const mu0 = spec.prior;
  const H45 = spec.decay.halfLifeDays;
  const H90 = spec.decay.disputeHalfLifeDays;
  const kappa = spec.kappa;
  const cl = (key: string) => inputs.clusterOf[key] ?? key;
  const same = (key: string) => cl(key) === inputs.selfCluster;
  const requests = [...inputs.requests].sort(byChain);
  const feedback = [...inputs.feedback].sort(byChain);
  const validations = [...inputs.validations].sort(byChain);
  const failures = [...inputs.paymentFailures].sort(byChain);
  const cycle = new Set(inputs.cycleRequests.map((h) => h.toLowerCase()));
  const recip = new Set(inputs.pairs.reciprocal);
  const circ = new Set(inputs.pairs.circular);
  const ageOf = (t: number) => ageDays(evalTime, t);
  const levelW = (lvl: number) => (spec.levelWeight as Record<string, number>)[String(lvl)] ?? 1;

  // ---- S: service success (provider)
  const sRaw: WEvent[] = [];
  const failures7: { failed: number; total: number } = { failed: 0, total: 0 };
  for (const e of requests) {
    if (e.role !== 'provider' || same(e.counterparty)) continue;
    const x = serviceOutcome(e, spec);
    if (x === null) continue;
    const a = ageOf(e.time);
    let w = decay(a, H45) * amountWeight(e.amountAtomic, spec) * levelW(e.evidenceLevel);
    if (cycle.has(e.requestId.toLowerCase())) w *= spec.service.cycleFactor;
    if (x < spec.service.recentFailure.below && a <= spec.service.recentFailure.days)
      w *= spec.service.recentFailure.factor;
    sRaw.push({ kind: 'service_request', id: e.requestId, cluster: cl(e.counterparty), w, x });
    if (a <= spec.flags.HIGH_FAILURE_RATE.windowDays) {
      failures7.total++;
      if (x < spec.service.recentFailure.below) failures7.failed++;
    }
  }
  const S = blend(saturate(sRaw, kappa), spec.alpha.S, mu0);

  // ---- F: feedback quality (provider)
  const fr = spec.feedback.rater;
  const fRaw: WEvent[] = [];
  for (const f of feedback) {
    if (same(f.client)) continue;
    const r = inputs.raters[f.client];
    const R = clamp(
      fr.base + fr.span * ((r?.confidence ?? 0) / 100) * ((r?.score ?? 0) >= fr.minScore ? 1 : 0),
      fr.min,
      fr.max,
    );
    const h = f.fileOk === true ? 1 : spec.feedback.fileUnavailableFactor;
    const p = recip.has(f.client)
      ? spec.feedback.pairFactor.RECIPROCAL_FEEDBACK
      : circ.has(f.client)
        ? spec.feedback.pairFactor.CIRCULAR_FLOW
        : 1;
    const w = decay(ageOf(f.time), H45) * R * levelW(f.evidenceLevel) * h * p;
    fRaw.push({ kind: 'feedback', id: f.id, cluster: cl(f.client), w, x: clamp(f.value, 0, 100) / 100 });
  }
  const F = blend(saturate(fRaw, kappa), spec.alpha.F, mu0);

  // ---- P: payment reliability (either role)
  const pRaw: WEvent[] = [];
  const pay = spec.payment;
  for (const e of requests) {
    if (same(e.counterparty)) continue;
    const w = decay(ageOf(e.time), H45) * amountWeight(e.amountAtomic, spec);
    if (e.role === 'consumer') {
      const frivolous =
        e.disputeOpened &&
        e.outcome === 'dispute_resolved' &&
        e.payerShareBps !== null &&
        e.payerShareBps < pay.frivolousDisputeBelowBps;
      pRaw.push({
        kind: 'payment',
        id: e.paymentId,
        cluster: cl(e.counterparty),
        w,
        x: frivolous ? pay.frivolousDisputeX : 1,
      });
    } else {
      const paid =
        e.mode === 'direct' ||
        e.outcome === 'confirmed' ||
        e.outcome === 'validated' ||
        e.outcome === 'review_timeout' ||
        (e.outcome === 'dispute_resolved' && (e.payerShareBps ?? 0) < 10_000);
      if (paid) pRaw.push({ kind: 'payment', id: e.paymentId, cluster: cl(e.counterparty), w, x: 1 });
    }
  }
  for (const f of failures) {
    if (same(f.counterparty)) continue;
    const codes = f.role === 'payer' ? pay.payerFailureCodes : pay.payeeFailureCodes;
    if (!codes.includes(f.code)) continue; // ChainPe/network causes and unknown codes are excluded
    const w = decay(ageOf(f.time), H45) * amountWeight(f.amountAtomic, spec);
    pRaw.push({ kind: 'payment', id: f.paymentId, cluster: cl(f.counterparty), w, x: 0 });
  }
  const P = blend(saturate(pRaw, kappa), spec.alpha.P, mu0);

  // ---- request weights for H, D, confidence (both roles, d·m, same cluster = 0)
  const qRaw: WEvent[] = [];
  const dW = new Map<string, number>();
  let dJobs = 0;
  for (const e of requests) {
    if (same(e.counterparty)) continue;
    const a = ageOf(e.time);
    const w = decay(a, H45) * amountWeight(e.amountAtomic, spec);
    qRaw.push({ kind: 'service_request', id: e.requestId, cluster: cl(e.counterparty), w, x: 1 });
    if (a <= spec.diversity.windowDays) {
      dW.set(cl(e.counterparty), (dW.get(cl(e.counterparty)) ?? 0) + w);
      dJobs++;
    }
  }
  const q = saturate(qRaw, kappa);
  const nReq = q.reduce((s, e) => s + e.w, 0);

  // ---- H: agent history
  const hs = spec.history;
  const regDays = ageOf(inputs.registeredAt);
  const age = Math.min(1, Math.log(1 + regDays) / Math.log(1 + hs.ageDays));
  const activity = Math.min(1, Math.log(1 + nReq) / Math.log(1 + hs.activityJobs));
  const Hval = Math.min(
    1,
    hs.ageWeight * age + hs.activityWeight * activity + hs.domainBonus * (inputs.domainVerified ? 1 : 0),
  );

  // ---- D: counterparty diversity
  const totalD = [...dW.values()].reduce((s, w) => s + w, 0);
  let nEff = 0;
  if (totalD > 0) {
    let ent = 0;
    for (const w of [...dW.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map((x) => x[1])) {
      const p = w / totalD;
      if (p > 0) ent -= p * Math.log(p);
    }
    nEff = Math.exp(ent);
  }
  const K = spec.diversity.K;
  const nD = dW.size;
  const Draw = nD === 0 ? 0 : (Math.min(nEff, K) - 1) / (K - 1);
  const Dval = (nD * Draw + spec.alpha.D * mu0) / (nD + spec.alpha.D);

  // ---- V: validation quality
  const vRaw: WEvent[] = validations.map((v) => ({
    kind: 'validation' as const,
    id: v.requestHash,
    cluster: v.validator,
    w: decay(ageOf(v.time), H45) * spec.validation.cv[v.validatorClass],
    x: clamp(v.response, 0, 100) / 100,
  }));
  const V = blend(vRaw, spec.alpha.V, mu0);

  // ---- X: dispute history (H = 90 d)
  const xRaw: WEvent[] = [];
  let lost30 = 0;
  const lostIds: Hex[] = [];
  for (const e of requests) {
    if (same(e.counterparty)) continue;
    const fault = disputeFault(e, spec);
    const a = ageOf(e.time);
    xRaw.push({
      kind: e.disputeOpened ? 'dispute' : 'service_request',
      id: e.disputeOpened ? e.paymentId : e.requestId,
      cluster: cl(e.counterparty),
      w: decay(a, H90),
      x: 1 - fault,
    });
    if (fault === 1 && a <= spec.flags.DISPUTE_SPIKE.windowDays) {
      lost30++;
      lostIds.push(e.requestId);
    }
  }
  const X = blend(saturate(xRaw, kappa), spec.alpha.X, mu0);

  // ---- flags
  const fl = spec.flags;
  const raised = new Map<FlagCode, FlagOut>();
  const raise = (code: FlagCode, related: string[], evidence: Record<string, unknown>) => {
    const def = fl[code];
    if (!def) return; // a flag this model version does not define (e.g. COMMON_CONTROL under v1)
    const prev = raised.get(code);
    if (prev) {
      prev.related = [...new Set([...prev.related, ...related])].sort();
      prev.evidence = { ...prev.evidence, more: [...((prev.evidence.more as unknown[]) ?? []), evidence] };
      return;
    }
    raised.set(code, {
      code,
      bit: def.bit,
      severity: def.severity as Severity,
      related: [...new Set(related)].sort(),
      evidence,
    });
  };
  for (const g of inputs.graphFlags) raise(g.code, g.related, g.evidence);
  if (
    failures7.failed >= fl.HIGH_FAILURE_RATE.minFailures &&
    failures7.failed / failures7.total >= fl.HIGH_FAILURE_RATE.minRatio
  )
    raise('HIGH_FAILURE_RATE', [], { rule: 'HIGH_FAILURE_RATE', failed: failures7.failed, total: failures7.total });
  if (lost30 >= fl.DISPUTE_SPIKE.minLost)
    raise('DISPUTE_SPIKE', [], { rule: 'DISPUTE_SPIKE', lost: lost30, requestIds: lostIds });
  if (regDays < fl.NEW_AGENT.underDays) raise('NEW_AGENT', [], { rule: 'NEW_AGENT', ageDays: r6(regDays) });
  if (dJobs >= fl.LOW_DIVERSITY.minJobs && nEff < fl.LOW_DIVERSITY.maxNeff)
    raise('LOW_DIVERSITY', [], { rule: 'LOW_DIVERSITY', nEff: r6(nEff), jobs: dJobs });
  if (inputs.availability24h !== null && inputs.availability24h < fl.ENDPOINT_DOWN.minAvailability)
    raise('ENDPOINT_DOWN', [], { rule: 'ENDPOINT_DOWN', availability24h: inputs.availability24h });
  if (!inputs.hasWallet) raise('UNVERIFIED_WALLET', [], { rule: 'UNVERIFIED_WALLET' });
  {
    const b = fl.FEEDBACK_BURST;
    const burstFrom = evalTime - spec.flagExpiryDays.default * 86_400; // expiry as a detection window (§6)
    const low = feedback.filter(
      (f) => f.time >= burstFrom && (inputs.raters[f.client]?.confidence ?? 0) < b.maxClientConfidence,
    );
    let best = 0;
    let at = 0;
    for (let i = 0, j = 0; i < low.length; i++) {
      while (low[i]!.time - low[j]!.time > b.windowHours * 3600) j++;
      if (i - j + 1 > best) {
        best = i - j + 1;
        at = low[j]!.time;
      }
    }
    if (best >= b.minCount)
      raise('FEEDBACK_BURST', [], {
        rule: 'FEEDBACK_BURST',
        count: best,
        windowStart: at,
        clients: [...new Set(low.map((f) => f.client))].sort(),
      });
  }
  for (const o of inputs.overrides) raised.delete(o);
  const riskFlags = [...raised.values()].sort((a, b) => a.bit - b.bit);
  const riskFlagsMask = riskFlags.reduce((m, f) => m | (1 << f.bit), 0);

  // ---- score (§4)
  const comp: Record<Component, number> = {
    S: S.value,
    F: F.value,
    P: P.value,
    H: Hval,
    D: Dval,
    V: V.value,
    X: X.value,
  };
  const w = spec.weights;
  const raw = r6(100 * COMPONENTS.reduce((s, c) => s + w[c] * comp[c], 0));
  const medium = riskFlags.filter((f) => f.severity === 'medium');
  const adj = raw - spec.score.mediumPenalty * Math.min(spec.score.mediumMax, medium.length);
  const worst = riskFlags.reduce((m, f) => Math.max(m, sevRank[f.severity]), 0);
  const cap = worst >= sevRank.critical ? spec.score.capCritical : worst >= sevRank.high ? spec.score.capHigh : 100;
  const score = Math.round(r6(clamp(Math.min(adj, cap), 0, 100)));

  // ---- confidence (§5)
  const cs = spec.confidence;
  const nFb = F.sumW;
  const nVal = V.sumW;
  const base = 1 - Math.exp(-(nReq + cs.feedbackFactor * nFb + nVal) / cs.scale);
  const ageFactor = Math.min(1, cs.ageBase + regDays / cs.ageDays);
  const flagFactor = worst >= sevRank.high ? cs.flagFactor : 1;
  const confidence = Math.round(r6(100 * base * ageFactor * flagFactor));

  // ---- explanations + evidence
  const contrib = (c: Component, b: Blend): ContributingEvent[] =>
    b.events.map((e) => ({
      kind: e.kind,
      id: e.id,
      weight: r6(e.w),
      x: r6(e.x),
      contribution: r6((w[c] * 100 * e.w * (e.x - mu0)) / b.denom),
    }));
  const linear: Partial<Record<Component, ContributingEvent[]>> = {
    S: contrib('S', S),
    F: contrib('F', F),
    P: contrib('P', P),
    V: contrib('V', V),
    X: contrib('X', X),
  };
  const top = (list: ContributingEvent[]) =>
    [...list]
      .sort((a, b) => Math.abs(b.contribution) - Math.abs(a.contribution) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .slice(0, 5);
  const blends: Partial<Record<Component, Blend>> = { S, F, P, V, X };
  const explanations = {} as Record<Component, ComponentExplanation>;
  for (const c of COMPONENTS) {
    const b = blends[c];
    explanations[c] = {
      value: r6(comp[c]),
      weight: w[c],
      n: b ? b.events.length : c === 'D' ? nD : q.length,
      effectiveWeight: r6(b ? b.sumW : c === 'D' ? totalD : nReq),
      top: b ? top(linear[c]!) : [],
      ...(b
        ? {
            detail: {
              positive: b.events.filter((e) => e.x >= mu0).length,
              negative: b.events.filter((e) => e.x < mu0).length,
              mean: b.sumW > 0 ? r6(b.events.reduce((t, e) => t + e.w * e.x, 0) / b.sumW) : mu0,
            },
          }
        : {}),
      ...(c === 'H'
        ? {
            detail: {
              ageDays: r6(regDays),
              age: r6(age),
              activity: r6(activity),
              domainVerified: inputs.domainVerified ? 1 : 0,
            },
          }
        : {}),
      ...(c === 'D' ? { detail: { nEff: r6(nEff), clusters: nD, jobs: dJobs, raw: r6(Draw) } } : {}),
    };
  }

  // evidence items: one per (kind, id); weight in the main component, contribution summed over linear components
  const items = new Map<string, { kind: EvidenceKind; id: Hex; weight: number; contribution: number }>();
  const add = (kind: EvidenceKind, id: Hex, weight: number, contribution: number, main: boolean) => {
    const k = `${kind}:${id.toLowerCase()}`;
    const it = items.get(k) ?? { kind, id: id.toLowerCase() as Hex, weight: 0, contribution: 0 };
    if (main) it.weight += weight;
    it.contribution += contribution;
    items.set(k, it);
  };
  for (const c of ['S', 'F', 'P', 'V', 'X'] as const)
    for (const e of linear[c]!) add(e.kind, e.id, e.weight, e.contribution, c !== 'X' || e.kind === 'dispute');
  // consumer-side requests and requests with only H/D/confidence weight
  for (const e of q)
    if (!items.has(`service_request:${e.id.toLowerCase()}`)) add('service_request', e.id, e.w, 0, true);
  let mediumLeft = spec.score.mediumMax;
  for (const f of riskFlags) {
    const pts = f.severity === 'medium' && mediumLeft-- > 0 ? -spec.score.mediumPenalty : 0;
    add('risk_flag', flagLeafId(f.code, inputs.agentId), 1, pts, true);
  }
  const kindNo = { service_request: 1, feedback: 2, validation: 3, payment: 4, dispute: 5, risk_flag: 6 } as const;
  const evidence: EvidenceItem[] = [...items.values()]
    .sort((a, b) => kindNo[a.kind] - kindNo[b.kind] || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((it) => ({
      kind: it.kind,
      id: it.id,
      weight1e6: Math.min(0xffffffff, Math.max(0, Math.round(it.weight * 1e6))),
      contribution1e6: Math.round(it.contribution * 1e6),
    }));

  return {
    agentId: inputs.agentId,
    modelVersion: spec.modelVersion,
    evalTime,
    score,
    confidence,
    raw,
    components: Object.fromEntries(COMPONENTS.map((c) => [c, r6(comp[c])])) as Record<Component, number>,
    riskFlags,
    riskFlagsMask,
    explanations,
    confidenceDetail: {
      nReq: r6(nReq),
      nFb: r6(nFb),
      nVal: r6(nVal),
      base: r6(base),
      ageFactor: r6(ageFactor),
      flagFactor,
    },
    evidence,
  };
}
