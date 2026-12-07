/**
 * Policy evaluation (`POST /policies/evaluate`, domain/policyEval.ts).
 *
 * `previewPay` on chain is the authority: `ok`, `reason` and `needsOwnerApproval` come from it. This module adds the off-chain
 * explanation: one check per PaymentPolicy rule, **in the contract's order** (B.3 + the additions),
 * each naming the error it would raise. `explainPolicy` is pure (facts in, evaluation out); the first failing check must name the same
 * error as `previewPay` — the parity test (apps/api/test/policies.test.ts) checks that over many cases, and a disagreement at run time
 * is reported as `parity: false` (and logged), never hidden.
 */
import { type PublicClient } from 'viem';
import {
  OWNER_APPROVAL_REQUIRED_SELECTOR,
  RISK_FLAG_BITS,
  agentPaymentEscrowAbi,
  chainPePaymentAbi,
  fromAtomic,
  paymentPolicyAbi,
  policyErrorName,
  policyReasonText,
  requireContract,
  serviceRegistryAbi,
  sessionConfigFromJson,
  trustScoreRegistryAbi,
  MODE,
  type Address,
  type Hex32,
  type NetworkConfig,
  type PaymentIntent,
  type SessionConfig,
} from '@chainpe-aevum/shared';

export interface PolicyFacts {
  nowS: bigint;
  policy: Address;
  session: { owner: Address; cfg: SessionConfig; spentTotal: bigint; active: boolean } | null;
  frozen: boolean;
  paused: boolean;
  balance: bigint;
  dailySpent: bigint;
  intentUsed: boolean;
  recipientAllowed: boolean;
  categoryAllowed: boolean;
  serviceCategory: Hex32 | null;
  /** TrustScoreRegistry.getScore(payee); committedAt 0 = never committed */
  trust: { score: number; confidence: number; riskFlags: number; computedAt: bigint; committedAt: bigint };
  preview: { ok: boolean; reason: string | null; needsOwnerApproval: boolean };
}

export interface PolicyCheck {
  name: string;
  ok: boolean;
  detail: string;
  /** the PaymentPolicy error this check raises when it fails */
  error?: string;
}

export interface PolicyEvaluation {
  ok: boolean;
  reason: string | null;
  reasonText: string | null;
  needsOwnerApproval: boolean;
  tier: 'normal' | 'reduced' | 'blocked';
  checks: PolicyCheck[];
  /** the first failing off-chain check's error (null when all pass) */
  offchainReason: string | null;
  /** off-chain explanation agrees with previewPay */
  parity: boolean;
  paused: boolean;
  session: { owner: Address; agentId: string; active: boolean } | null;
}

const usd = (v: bigint) => `${fromAtomic(v)} tUSD8`;
const flagNames = (mask: number) =>
  Object.entries(RISK_FLAG_BITS)
    .filter(([, bit]) => (mask >>> bit) & 1)
    .map(([k]) => k);

/** Pure: the explanation of one intent against one session, in the vault's check order. */
export function explainPolicy(intent: PaymentIntent, facts: PolicyFacts): PolicyEvaluation {
  const checks: PolicyCheck[] = [];
  const push = (name: string, ok: boolean, detail: string, error?: string) =>
    checks.push({ name, ok, detail, ...(ok ? {} : { error }) });
  const s = facts.session;
  const now = facts.nowS;
  let reducedTier = false;
  run: {
    if (!s) {
      push('session', false, 'no session exists for this key', 'SessionNotFound');
      break run;
    }
    push('session', true, `session of owner ${s.owner} for payer agent #${s.cfg.agentId}`);
    push('frozen', !facts.frozen, facts.frozen ? 'the owner froze all sessions' : 'owner not frozen', 'OwnerFrozen');
    if (facts.frozen) break run;
    if (!s.active) {
      push('validity', false, 'session revoked', 'SessionInactive');
      break run;
    }
    if (now < s.cfg.validAfter) {
      push('validity', false, `session valid from ${s.cfg.validAfter}`, 'SessionNotYetValid');
      break run;
    }
    if (now > s.cfg.expiry) {
      push('validity', false, `session expired at ${s.cfg.expiry}`, 'SessionExpired');
      break run;
    }
    push('validity', true, `active until ${new Date(parseInt(s.cfg.expiry.toString(), 10) * 1000).toISOString()}`);
    const payerOk = intent.payer.toLowerCase() === facts.policy.toLowerCase();
    push('payer', payerOk, payerOk ? 'payer is the PaymentPolicy vault' : 'payer is not the vault', 'PayerNotPolicy');
    if (!payerOk) break run;
    const agentOk = intent.payerAgentId === s.cfg.agentId;
    push(
      'agent',
      agentOk,
      agentOk
        ? `payer agent #${intent.payerAgentId}`
        : `session is for agent #${s.cfg.agentId}, intent names #${intent.payerAgentId}`,
      'AgentMismatch',
    );
    if (!agentOk) break run;
    const isEscrow = intent.mode === MODE.ESCROW;
    const modeOk = !(s.cfg.escrowOnly && !isEscrow);
    push(
      'mode',
      modeOk,
      s.cfg.escrowOnly
        ? isEscrow
          ? 'escrow (session is escrow-only)'
          : 'session is escrow-only'
        : isEscrow
          ? 'escrow'
          : 'direct',
      'EscrowRequired',
    );
    if (!modeOk) break run;
    if (now <= intent.validAfter) {
      push('window', false, `intent valid after ${intent.validAfter}`, 'IntentNotYetValid');
      break run;
    }
    if (now >= intent.validBefore) {
      push('window', false, `intent expired at ${intent.validBefore}`, 'IntentExpired');
      break run;
    }
    push('window', true, `${intent.validBefore - now} s left`);
    push(
      'unused',
      !facts.intentUsed,
      facts.intentUsed ? 'this intent was already paid' : 'intent not used yet',
      'IntentAlreadyUsed',
    );
    if (facts.intentUsed) break run;
    const amount = intent.amount;
    const perTxOk = amount <= s.cfg.maxPerTx;
    push('perTx', perTxOk, `${usd(amount)} vs per-payment limit ${usd(s.cfg.maxPerTx)}`, 'OverPerTxCap');
    if (!perTxOk) break run;
    const dailyOk = facts.dailySpent + amount <= s.cfg.dailyCap;
    push('daily', dailyOk, `spent ${usd(facts.dailySpent)} of ${usd(s.cfg.dailyCap)} today`, 'OverDailyCap');
    if (!dailyOk) break run;
    const totalOk = s.spentTotal + amount <= s.cfg.totalCap;
    push('total', totalOk, `spent ${usd(s.spentTotal)} of ${usd(s.cfg.totalCap)} in this session`, 'OverTotalCap');
    if (!totalOk) break run;
    const balOk = amount <= facts.balance;
    push('balance', balOk, `owner vault balance ${usd(facts.balance)}`, 'InsufficientBalance');
    if (!balOk) break run;
    if (s.cfg.recipientAllowlistOnly) {
      push(
        'recipient',
        facts.recipientAllowed,
        `payee #${intent.payeeAgentId} ${facts.recipientAllowed ? 'is' : 'is not'} an approved recipient`,
        'RecipientNotAllowed',
      );
      if (!facts.recipientAllowed) break run;
    }
    if (s.cfg.categoryAllowlistOnly) {
      push(
        'category',
        facts.categoryAllowed,
        `service category ${facts.serviceCategory ?? '0x0'} ${facts.categoryAllowed ? 'is' : 'is not'} approved`,
        'CategoryNotAllowed',
      );
      if (!facts.categoryAllowed) break run;
    }
    const gate = s.cfg.minTrustScore > 0;
    const bands = s.cfg.approvalBelowScore > 0 || s.cfg.approvalBelowConfidence > 0;
    const t = facts.trust;
    const missing = t.committedAt === 0n;
    if (gate) {
      if (missing) {
        push('trust', false, `payee #${intent.payeeAgentId} has no committed trust score`, 'TrustScoreMissing');
        break run;
      }
      if (t.score < s.cfg.minTrustScore) {
        push('trust', false, `score ${t.score} < minimum ${s.cfg.minTrustScore}`, 'TrustScoreTooLow');
        break run;
      }
      if (t.confidence < s.cfg.minConfidence) {
        push('trust', false, `confidence ${t.confidence} < minimum ${s.cfg.minConfidence}`, 'TrustConfidenceTooLow');
        break run;
      }
      const age = now > t.computedAt ? now - t.computedAt : 0n;
      if (age > BigInt(s.cfg.maxScoreAge)) {
        push('trust', false, `score is ${age} s old (max ${s.cfg.maxScoreAge})`, 'TrustScoreStale');
        break run;
      }
      const hit = (t.riskFlags & s.cfg.blockedRiskFlags) >>> 0;
      if (hit !== 0) {
        push('trust', false, `blocked risk flags: ${flagNames(hit).join(', ')}`, 'RiskFlagBlocked');
        break run;
      }
      push('trust', true, `score ${t.score}, confidence ${t.confidence}, ${age} s old`);
      if (t.score < s.cfg.fullTrustScore) {
        reducedTier = true;
        if (amount > s.cfg.reducedMaxPerTx) {
          push(
            'reducedTier',
            false,
            `score ${t.score} < ${s.cfg.fullTrustScore}: cap ${usd(s.cfg.reducedMaxPerTx)}`,
            'OverReducedTrustCap',
          );
          break run;
        }
        if (!isEscrow) {
          push(
            'reducedTier',
            false,
            `score ${t.score} < ${s.cfg.fullTrustScore}: escrow only`,
            'ReducedTrustRequiresEscrow',
          );
          break run;
        }
        push(
          'reducedTier',
          true,
          `reduced tier (score ${t.score} < ${s.cfg.fullTrustScore}): within ${usd(s.cfg.reducedMaxPerTx)}, escrow`,
        );
      }
    }
    const byAmount = amount > s.cfg.approvalThreshold;
    const byScore = s.cfg.approvalBelowScore > 0 && t.score < s.cfg.approvalBelowScore;
    const byConf = s.cfg.approvalBelowConfidence > 0 && t.confidence < s.cfg.approvalBelowConfidence;
    const why = [
      byAmount ? `amount above ${usd(s.cfg.approvalThreshold)}` : null,
      byScore ? `payee score ${missing ? 'missing' : t.score} < ${s.cfg.approvalBelowScore}` : null,
      byConf ? `payee confidence ${missing ? 'missing' : t.confidence} < ${s.cfg.approvalBelowConfidence}` : null,
    ].filter(Boolean);
    push('approval', true, why.length ? `owner approval required: ${why.join('; ')}` : 'no owner approval needed');
    void bands;
  }
  const failing = checks.find((c) => !c.ok);
  const offchainReason = failing?.error ?? null;
  const offchainApproval =
    !failing && (checks.find((c) => c.name === 'approval')?.detail.startsWith('owner approval') ?? false);
  const p = facts.preview;
  const parity = p.ok ? !failing && offchainApproval === p.needsOwnerApproval : offchainReason === p.reason;
  // previewPay is a view and ignores the protocol pause; `pay` reverts EnforcedPause while paused (exits still work)
  const pausedBlock = p.ok && facts.paused;
  if (pausedBlock)
    checks.push({
      name: 'paused',
      ok: false,
      detail: 'PaymentPolicy is paused by the operator',
      error: 'EnforcedPause',
    });
  const ok = p.ok && !pausedBlock;
  const reason = pausedBlock
    ? 'EnforcedPause'
    : p.ok
      ? p.needsOwnerApproval
        ? 'OwnerApprovalRequired'
        : null
      : p.reason;
  const ctx = {
    amount: intent.amount,
    payeeAgentId: intent.payeeAgentId,
    score: facts.trust.committedAt === 0n ? null : facts.trust.score,
    confidence: facts.trust.committedAt === 0n ? null : facts.trust.confidence,
    dailySpent: facts.dailySpent,
    balance: facts.balance,
    ...(s ? { config: s.cfg, spentTotal: s.spentTotal } : {}),
  };
  return {
    ok,
    reason,
    reasonText: reason ? policyReasonText(reason, ctx) : null,
    needsOwnerApproval: ok && p.needsOwnerApproval,
    tier: !ok ? 'blocked' : reducedTier ? 'reduced' : 'normal',
    checks,
    offchainReason,
    parity,
    paused: facts.paused,
    session: s ? { owner: s.owner, agentId: s.cfg.agentId.toString(), active: s.active } : null,
  };
}

type Reader = Pick<PublicClient, 'readContract' | 'getBlock'>;

/** Reads everything `explainPolicy` needs from chain (the indexer DB is not used: these are the vault's live values). */
export async function readPolicyFacts(
  client: Reader,
  cfg: NetworkConfig,
  intent: PaymentIntent,
  sessionKey: Address,
): Promise<PolicyFacts> {
  const policy = requireContract(cfg, 'paymentPolicy');
  const read = <T>(address: Address, abi: typeof paymentPolicyAbi, functionName: string, args: unknown[] = []) =>
    client.readContract({ address, abi, functionName, args }) as Promise<T>;
  const block = await client.getBlock({ blockTag: 'latest' });
  const nowS = block.timestamp;
  const isEscrow = intent.mode === MODE.ESCROW;
  const target = requireContract(cfg, isEscrow ? 'agentPaymentEscrow' : 'chainPePayment');
  const [sess, paused, prev, svc, trust, ih] = await Promise.all([
    read<{ owner: Address; cfg: Record<string, unknown>; spentTotal: bigint; active: boolean }>(
      policy,
      paymentPolicyAbi,
      'getSession',
      [sessionKey],
    ),
    read<boolean>(policy, paymentPolicyAbi, 'paused'),
    read<[boolean, `0x${string}`]>(policy, paymentPolicyAbi, 'previewPay', [intent, sessionKey]),
    read<{ category: Hex32 }>(requireContract(cfg, 'serviceRegistry'), serviceRegistryAbi, 'getService', [
      intent.serviceId,
    ]).catch(() => null),
    read<{ score: number; confidence: number; riskFlags: number; computedAt: bigint; committedAt: bigint }>(
      requireContract(cfg, 'trustScoreRegistry'),
      trustScoreRegistryAbi,
      'getScore',
      [intent.payeeAgentId],
    ),
    read<Hex32>(target, isEscrow ? agentPaymentEscrowAbi : chainPePaymentAbi, 'hashIntent', [intent]),
  ]);
  const exists = !/^0x0{40}$/i.test(sess.owner);
  const owner = sess.owner;
  const day = nowS / 86_400n;
  const [frozen, balance, dailySpent, used, recipientAllowed, categoryAllowed] = await Promise.all([
    exists ? read<boolean>(policy, paymentPolicyAbi, 'frozen', [owner]) : Promise.resolve(false),
    exists ? read<bigint>(policy, paymentPolicyAbi, 'balanceOf', [owner]) : Promise.resolve(0n),
    read<bigint>(policy, paymentPolicyAbi, 'dailySpent', [sessionKey, day]),
    read<boolean>(policy, paymentPolicyAbi, 'intentUsed', [ih]),
    read<boolean>(policy, paymentPolicyAbi, 'recipientAllowed', [sessionKey, intent.payeeAgentId]),
    svc
      ? read<boolean>(policy, paymentPolicyAbi, 'categoryAllowed', [sessionKey, svc.category])
      : Promise.resolve(false),
  ]);
  const needsOwnerApproval = prev[0] && prev[1].toLowerCase() === OWNER_APPROVAL_REQUIRED_SELECTOR.toLowerCase();
  return {
    nowS,
    policy,
    session: exists
      ? { owner, cfg: sessionConfigFromJson(sess.cfg), spentTotal: sess.spentTotal, active: sess.active }
      : null,
    frozen,
    paused,
    balance,
    dailySpent,
    intentUsed: used,
    recipientAllowed,
    categoryAllowed,
    serviceCategory: svc?.category ?? null,
    trust: {
      score: parseInt(String(trust.score), 10),
      confidence: parseInt(String(trust.confidence), 10),
      riskFlags: parseInt(String(trust.riskFlags), 10),
      computedAt: BigInt(trust.computedAt),
      committedAt: BigInt(trust.committedAt),
    },
    preview: { ok: prev[0], reason: policyErrorName(prev[1]), needsOwnerApproval },
  };
}

export async function evaluatePolicy(client: Reader, cfg: NetworkConfig, intent: PaymentIntent, sessionKey: Address) {
  return explainPolicy(intent, await readPolicyFacts(client, cfg, intent, sessionKey));
}
