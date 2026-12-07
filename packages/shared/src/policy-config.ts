/**
 * PaymentPolicy session configuration, presets, error names and plain-English reasons.
 * One source for the API (policies routes, /policies/evaluate, /trust/{id}/evaluate), the SDK (`cp.policy`) and the CLI (`chainpe policy`):
 *   - `SessionConfig` mirrors `PaymentPolicy.SessionConfig` field by field (bigint for uint64/uint128/uint256, number for uint8/uint32);
 * - `validateSessionConfig` mirrors `PaymentPolicy._validateConfig`, so a bad config is refused
 *     before a tx is built; the contract stays the authority;
 * - `presetConfig` = (standard / strict);
 * - `policyErrorName(selector)` decodes the bytes4 `previewPay` returns; `policyReasonText` turns it into the sentence.
 */
import { keccak256, toBytes, toFunctionSelector, toHex, type Hex } from 'viem';
import { agentPaymentEscrowAbi, chainPePaymentAbi, paymentPolicyAbi } from './abi.ts';
import { fromAtomic } from './money.ts';
import { NO_APPROVAL } from './policy.ts';
import { RISK_FLAG_BITS, type RiskFlagCode } from './types.ts';

export interface SessionConfig {
  agentId: bigint;
  maxPerTx: bigint;
  dailyCap: bigint;
  totalCap: bigint;
  approvalThreshold: bigint;
  validAfter: bigint;
  expiry: bigint;
  minTrustScore: number;
  minConfidence: number;
  maxScoreAge: number;
  blockedRiskFlags: number;
  fullTrustScore: number;
  reducedMaxPerTx: bigint;
  approvalBelowScore: number;
  approvalBelowConfidence: number;
  recipientAllowlistOnly: boolean;
  categoryAllowlistOnly: boolean;
  escrowOnly: boolean;
}

/** JSON form: every number as a decimal string, booleans as booleans (spending_policies.config). */
export type SessionConfigJson = { [K in keyof SessionConfig]: SessionConfig[K] extends boolean ? boolean : string };

const BIG_FIELDS = [
  'agentId',
  'maxPerTx',
  'dailyCap',
  'totalCap',
  'approvalThreshold',
  'validAfter',
  'expiry',
  'reducedMaxPerTx',
] as const;
const NUM_FIELDS = [
  'minTrustScore',
  'minConfidence',
  'maxScoreAge',
  'blockedRiskFlags',
  'fullTrustScore',
  'approvalBelowScore',
  'approvalBelowConfidence',
] as const;
const BOOL_FIELDS = ['recipientAllowlistOnly', 'categoryAllowlistOnly', 'escrowOnly'] as const;
/** Field order of the Solidity struct (ABI tuple order). */
export const SESSION_CONFIG_FIELDS = [
  'agentId',
  'maxPerTx',
  'dailyCap',
  'totalCap',
  'approvalThreshold',
  'validAfter',
  'expiry',
  'minTrustScore',
  'minConfidence',
  'maxScoreAge',
  'blockedRiskFlags',
  'fullTrustScore',
  'reducedMaxPerTx',
  'approvalBelowScore',
  'approvalBelowConfidence',
  'recipientAllowlistOnly',
  'categoryAllowlistOnly',
  'escrowOnly',
] as const satisfies ReadonlyArray<keyof SessionConfig>;

/** PaymentPolicy.MAX_ALLOWLIST_BATCH: setRecipients / setCategories take at most this many entries per call (BatchTooLarge). */
export const MAX_ALLOWLIST_BATCH = 50;

const MAX_U128 = (1n << 128n) - 1n;
const MAX_U64 = (1n << 64n) - 1n;
const MAX_U32 = 2 ** 32 - 1;

export function sessionConfigToJson(c: SessionConfig): SessionConfigJson {
  const out: Record<string, string | boolean> = {};
  for (const k of SESSION_CONFIG_FIELDS) {
    const v = c[k];
    out[k] = typeof v === 'boolean' ? v : v.toString();
  }
  return out as SessionConfigJson;
}

/** Parses the JSON form (or a viem-decoded struct: bigint/number/boolean values). Throws on a malformed field. */
export function sessionConfigFromJson(j: Record<string, unknown>): SessionConfig {
  const out: Record<string, bigint | number | boolean> = {};
  for (const k of BIG_FIELDS) {
    const s = String(j[k]);
    if (!/^\d{1,78}$/.test(s)) throw new Error(`config.${k} must be a decimal string`);
    out[k] = BigInt(s);
  }
  for (const k of NUM_FIELDS) {
    const s = String(j[k]);
    if (!/^\d{1,10}$/.test(s)) throw new Error(`config.${k} must be a decimal string`);
    out[k] = parseInt(s, 10);
  }
  for (const k of BOOL_FIELDS) {
    const v = j[k];
    if (typeof v !== 'boolean' && v !== 'true' && v !== 'false') throw new Error(`config.${k} must be a boolean`);
    out[k] = v === true || v === 'true';
  }
  return out as unknown as SessionConfig;
}

/** `InvalidSessionConfig(field)` with field = left-aligned bytes32 of the name (as the contract encodes it). */
export const configFieldHex = (field: string): Hex => toHex(toBytes(field), { size: 32 });

/**
 * The contract's config rules (`_validateConfig`). Returns the first failing field name, else null.
 * `nowS` = the chain's block time. Range checks for the Solidity types are added so a JSON config cannot overflow the ABI encoding.
 */
export function validateSessionConfig(c: SessionConfig, nowS: bigint): string | null {
  for (const k of ['maxPerTx', 'dailyCap', 'totalCap', 'approvalThreshold', 'reducedMaxPerTx'] as const)
    if (c[k] > MAX_U128) return k;
  for (const k of ['validAfter', 'expiry'] as const) if (c[k] > MAX_U64) return k;
  for (const k of ['maxScoreAge', 'blockedRiskFlags'] as const) if (c[k] > MAX_U32) return k;
  if (c.maxPerTx === 0n) return 'maxPerTx';
  if (c.dailyCap === 0n) return 'dailyCap';
  if (c.totalCap < c.maxPerTx) return 'totalCap';
  if (c.expiry <= nowS || c.expiry > nowS + 365n * 86_400n) return 'expiry';
  if (c.validAfter >= c.expiry) return 'validAfter';
  for (const k of [
    'minTrustScore',
    'minConfidence',
    'fullTrustScore',
    'approvalBelowScore',
    'approvalBelowConfidence',
  ] as const)
    if (c[k] > 100) return k;
  if (c.minTrustScore > 0) {
    if (c.maxScoreAge === 0) return 'maxScoreAge';
    if (c.fullTrustScore < c.minTrustScore) return 'fullTrustScore';
    if (c.reducedMaxPerTx > c.maxPerTx) return 'reducedMaxPerTx';
  } else {
    if (c.minConfidence !== 0) return 'minConfidence';
    if (c.blockedRiskFlags !== 0) return 'blockedRiskFlags';
    if (c.fullTrustScore !== 0) return 'fullTrustScore';
    if (c.reducedMaxPerTx !== 0n) return 'reducedMaxPerTx';
  }
  return null;
}

export const riskMask = (codes: readonly RiskFlagCode[]): number =>
  codes.reduce((m, c) => (m | (1 << RISK_FLAG_BITS[c])) >>> 0, 0);

export type PolicyPreset = 'standard' | 'strict' | 'custom';

export interface PresetInput {
  agentId: bigint;
  maxPerTx: bigint;
  dailyCap: bigint;
  totalCap: bigint;
  expiry: bigint;
  validAfter?: bigint;
  /** amount above which the owner co-signs; default: never (NO_APPROVAL) */
  approvalThreshold?: bigint;
  escrowOnly?: boolean;
  recipientAllowlistOnly?: boolean;
  categoryAllowlistOnly?: boolean;
}

/**
 * `custom` = the gate off (no trust fields); the caller sets the rest. Reduced-tier caps are rounded down
 * (bigint division), and never 0 when maxPerTx > 0 so the reduced tier stays usable for the smallest prices.
 */
export function presetConfig(preset: PolicyPreset, i: PresetInput): SessionConfig {
  const base: SessionConfig = {
    agentId: i.agentId,
    maxPerTx: i.maxPerTx,
    dailyCap: i.dailyCap,
    totalCap: i.totalCap,
    approvalThreshold: i.approvalThreshold ?? NO_APPROVAL,
    validAfter: i.validAfter ?? 0n,
    expiry: i.expiry,
    minTrustScore: 0,
    minConfidence: 0,
    maxScoreAge: 0,
    blockedRiskFlags: 0,
    fullTrustScore: 0,
    reducedMaxPerTx: 0n,
    approvalBelowScore: 0,
    approvalBelowConfidence: 0,
    recipientAllowlistOnly: i.recipientAllowlistOnly ?? false,
    categoryAllowlistOnly: i.categoryAllowlistOnly ?? false,
    escrowOnly: i.escrowOnly ?? false,
  };
  const share = (pct: bigint) => {
    const v = (i.maxPerTx * pct) / 100n;
    return v === 0n && i.maxPerTx > 0n ? 1n : v;
  };
  if (preset === 'standard')
    return {
      ...base,
      minTrustScore: 40,
      fullTrustScore: 80,
      reducedMaxPerTx: share(50n),
      approvalBelowScore: 60,
      minConfidence: 0,
      approvalBelowConfidence: 40,
      maxScoreAge: 86_400,
      blockedRiskFlags: riskMask(['SYBIL_CLUSTER', 'COLLUSION_RING', 'WASH_PATTERN']),
    };
  if (preset === 'strict')
    return {
      ...base,
      minTrustScore: 60,
      fullTrustScore: 85,
      reducedMaxPerTx: share(25n),
      approvalBelowScore: 80,
      minConfidence: 20,
      approvalBelowConfidence: 60,
      maxScoreAge: 21_600,
      blockedRiskFlags: riskMask([
        'SYBIL_CLUSTER',
        'COLLUSION_RING',
        'WASH_PATTERN',
        'HIGH_FAILURE_RATE',
        'DISPUTE_SPIKE',
      ]),
    };
  return base;
}

/** keccak256 of a category slug: ServiceRegistry `category` / PaymentPolicy `setCategories` value. */
export const categoryHash = (slug: string): Hex => keccak256(toBytes(slug));

type ErrorItem = { type: string; name?: string; inputs?: ReadonlyArray<{ type: string }> };
const POLICY_ERRORS = new Map<string, string>(
  ([...paymentPolicyAbi, ...chainPePaymentAbi, ...agentPaymentEscrowAbi] as readonly ErrorItem[])
    .filter((x) => x.type === 'error' && x.name)
    .map((e) => [toFunctionSelector(`${e.name}(${(e.inputs ?? []).map((i) => i.type).join(',')})`), e.name!]),
);
/** previewPay's bytes4 → the error name (PaymentPolicy, or the file-level errors it shares with the targets, e.g. IntentExpired) (or the selector itself when unknown; null for 0x00000000). */
export function policyErrorName(selector: string): string | null {
  const s = selector.toLowerCase();
  if (/^0x0{8}$/.test(s)) return null;
  return POLICY_ERRORS.get(s) ?? s;
}
export const OWNER_APPROVAL_REQUIRED_SELECTOR = toFunctionSelector('OwnerApprovalRequired()');

/** Facts the reason sentence can use; every field optional (the API fills what it read from chain + DB). */
export interface ReasonContext {
  amount?: bigint;
  payeeAgentId?: bigint | string;
  score?: number | null;
  confidence?: number | null;
  config?: Pick<
    SessionConfig,
    'maxPerTx' | 'dailyCap' | 'totalCap' | 'minTrustScore' | 'minConfidence' | 'reducedMaxPerTx' | 'fullTrustScore'
  >;
  dailySpent?: bigint;
  spentTotal?: bigint;
  balance?: bigint;
}

const usd = (v: bigint) => {
  const s = fromAtomic(v);
  return s.includes('.') ? (s.split('.')[1]!.length === 1 ? `${s}0` : s) : `${s}.00`;
};

/**
 * Plain sentence for a PaymentPolicy reason, with the error name in brackets. Used by `/policies/evaluate`
 * (`reasonText`), the SDK `PolicyDecision.reasonText` and the CLI.
 */
export function policyReasonText(reason: string, c: ReasonContext = {}): string {
  const a = c.amount !== undefined ? `${usd(c.amount)} tUSD8` : 'this payment';
  const payee = c.payeeAgentId !== undefined ? `Agent #${c.payeeAgentId}` : 'The payee';
  const conf = (n: number | null | undefined) => (n === null || n === undefined ? 'unknown' : String(n));
  switch (reason) {
    case 'OverPerTxCap':
      return `Payment blocked by your policy: ${a} is above the per-payment limit${c.config ? ` (${usd(c.config.maxPerTx)} tUSD8)` : ''}. [OverPerTxCap]`;
    case 'OverDailyCap':
      return `Payment blocked by your policy: this would exceed the daily limit${
        c.config && c.dailySpent !== undefined
          ? ` (spent ${usd(c.dailySpent)} of ${usd(c.config.dailyCap)} tUSD8 today)`
          : ''
      }. Raise it with 'chainpe policy session update' or wait until 00:00 UTC. [OverDailyCap]`;
    case 'OverTotalCap':
      return `Payment blocked by your policy: this would exceed the session's total limit${
        c.config && c.spentTotal !== undefined ? ` (spent ${usd(c.spentTotal)} of ${usd(c.config.totalCap)} tUSD8)` : ''
      }. Create a new session to keep paying. [OverTotalCap]`;
    case 'InsufficientBalance':
      return `Your policy vault holds ${c.balance !== undefined ? `${usd(c.balance)} tUSD8` : 'too little tUSD8'}, not enough for ${a}. Deposit with 'chainpe policy deposit <amount>'. [InsufficientBalance]`;
    case 'TrustScoreTooLow':
      return `${payee} has trust ${conf(c.score)}/100${c.confidence !== undefined && c.confidence !== null && c.confidence < 40 ? ' (low confidence)' : ''}. Your policy blocks payees under ${c.config?.minTrustScore ?? 'its minimum'}. See 'chainpe trust evaluate ${c.payeeAgentId ?? '<agentId>'}'. [TrustScoreTooLow]`;
    case 'TrustConfidenceTooLow':
      return `${payee} has trust confidence ${conf(c.confidence)}. Your policy blocks payees under confidence ${c.config?.minConfidence ?? 'its minimum'}. [TrustConfidenceTooLow]`;
    case 'TrustScoreMissing':
      return `${payee} has no trust score on chain yet, and your policy requires one. Ask for a commit ('chainpe trust commit') or pay with a session without the trust gate. [TrustScoreMissing]`;
    case 'TrustScoreStale':
      return `${payee}'s on-chain trust score is older than your policy allows. It refreshes with the next commit. [TrustScoreStale]`;
    case 'RiskFlagBlocked':
      return `${payee} carries a risk flag your policy blocks. See 'chainpe trust evaluate ${c.payeeAgentId ?? '<agentId>'}'. [RiskFlagBlocked]`;
    case 'OverReducedTrustCap':
      return `${payee} is in the reduced trust tier (score ${conf(c.score)} < ${c.config?.fullTrustScore ?? 'full trust'}): payments are capped at ${c.config ? `${usd(c.config.reducedMaxPerTx)} tUSD8` : 'the reduced limit'}. [OverReducedTrustCap]`;
    case 'ReducedTrustRequiresEscrow':
      return `${payee} is in the reduced trust tier (score ${conf(c.score)}): your policy pays it only in escrow mode. [ReducedTrustRequiresEscrow]`;
    case 'OwnerApprovalRequired':
      return `This payment needs owner approval (${a} to a payee with confidence ${conf(c.confidence)}). Approval request sent; approve in the dashboard or run 'chainpe policy approve <id>' on the owner's machine. [OWNER_APPROVAL_REQUIRED]`;
    case 'EscrowRequired':
      return `Your session pays only in escrow mode; request the service with mode escrow. [EscrowRequired]`;
    case 'RecipientNotAllowed':
      return `${payee} is not on your session's approved recipients. Add it with 'chainpe policy session update --recipients'. [RecipientNotAllowed]`;
    case 'CategoryNotAllowed':
      return `This service's category is not on your session's approved categories. Add it with 'chainpe policy session update --categories'. [CategoryNotAllowed]`;
    case 'SessionInactive':
      return `This session key was revoked. Create a new session with 'chainpe policy session create'. [SessionInactive]`;
    case 'SessionExpired':
      return `This session key has expired. Create a new session with 'chainpe policy session create'. [SessionExpired]`;
    case 'SessionNotYetValid':
      return `This session key is not valid yet (validAfter is in the future). [SessionNotYetValid]`;
    case 'SessionNotFound':
      return `No PaymentPolicy session exists for this key. Create one with 'chainpe policy session create'. [SessionNotFound]`;
    case 'OwnerFrozen':
      return `The owner froze all sessions (emergency stop). The owner can lift it with 'chainpe policy unfreeze'. [OwnerFrozen]`;
    case 'EnforcedPause':
      return `PaymentPolicy is paused by the operator; payments are stopped (withdrawals still work). [EnforcedPause]`;
    case 'AgentMismatch':
      return `This session is bound to another payer agent than the one in the payment. [AgentMismatch]`;
    case 'PayerAgentMismatch':
      return `The payer agent in this payment is not owned by, operated by or paid out to the paying wallet; use your own agent id or 0. [PayerAgentMismatch]`;
    case 'PayerNotPolicy':
      return `The payment's payer must be the PaymentPolicy vault for a session payment. [PayerNotPolicy]`;
    case 'IntentExpired':
    case 'IntentNotYetValid':
      return `The payment authorization window is not open (${reason === 'IntentExpired' ? 'expired' : 'not yet valid'}); request a new quote. [${reason}]`;
    case 'IntentAlreadyUsed':
      return `This payment intent was already paid. [IntentAlreadyUsed]`;
    case 'BadSessionSignature':
      return `The Spend signature is not from this session key. [BadSessionSignature]`;
    case 'BadOwnerSignature':
      return `The owner approval signature is not from the session's owner. [BadOwnerSignature]`;
    case 'AuthDeadlinePassed':
      return `The signature deadline passed; sign again. [AuthDeadlinePassed]`;
    default:
      return `Payment blocked by PaymentPolicy. [${reason}]`;
  }
}
