/**
 * Engine inputs and outputs. Times are unix seconds (numbers); money is bigint atomic tUSD8 (6 decimals).
 * Counterparty keys: `a:<agentId>` for an agent, `w:<address lower-case>` for an address without an agent.
 */
import type { Hex } from 'viem';
import type { Component, FlagCode, Severity } from './spec.ts';

export type Role = 'provider' | 'consumer';
export type Outcome =
  | 'confirmed'
  | 'validated'
  | 'review_timeout'
  | 'satisfied'
  | 'unsatisfied'
  | 'provider_cancel'
  | 'completion_timeout'
  | 'dispute_resolved'
  | 'refunded';

/** A terminal service request seen from the subject agent (either role). */
export interface RequestEvent {
  requestId: Hex;
  paymentId: Hex;
  block: number;
  logIndex: number;
  /** terminal time */
  time: number;
  role: Role;
  counterparty: string;
  mode: 'direct' | 'escrow';
  outcome: Outcome;
  payerShareBps: number | null;
  amountAtomic: bigint;
  refundedAtomic: bigint;
  /** eligibility evidence level 1..4 */
  evidenceLevel: number;
  /** a dispute was opened (by the consumer) */
  disputeOpened: boolean;
  /** the dispute is still open (no ruling yet) */
  disputeOpen: boolean;
}

/** A counted feedback entry received by the subject (provider). */
export interface FeedbackEvent {
  /** keccak256(abi.encode(agentId, client, feedbackIndex)) */
  id: Hex;
  block: number;
  logIndex: number;
  time: number;
  client: string;
  value: number;
  /** true: file fetched and hash matched; false/null: unavailable or no hash (h = 0.5) */
  fileOk: boolean | null;
  evidenceLevel: number;
  requestId: Hex;
}

export type ValidatorClass = 'same_cluster' | 'chainpe' | 'credible' | 'unknown';

export interface ValidationEvent {
  requestHash: Hex;
  block: number;
  logIndex: number;
  time: number;
  validator: string;
  validatorClass: ValidatorClass;
  response: number;
}

/** A payment failure attributable to the subject (payer-side code, or payee cannot receive). */
export interface PaymentFailureEvent {
  paymentId: Hex;
  block: number;
  logIndex: number;
  time: number;
  role: 'payer' | 'payee';
  code: string;
  amountAtomic: bigint;
  counterparty: string;
}

/** A flag found by the graph analysis. */
export interface GraphFlag {
  code: FlagCode;
  related: string[];
  evidence: Record<string, unknown>;
}

export interface Rater {
  score: number;
  confidence: number;
}

export interface ScoreInputs {
  agentId: string;
  registeredAt: number;
  domainVerified: boolean;
  hasWallet: boolean;
  /** 24 h probe success rate of the agent's services, 0..1 (null: no probes) */
  availability24h: number | null;
  /** cluster id of the subject and of every counterparty key (missing → singleton = the key itself) */
  selfCluster: string;
  clusterOf: Record<string, string>;
  requests: RequestEvent[];
  feedback: FeedbackEvent[];
  validations: ValidationEvent[];
  paymentFailures: PaymentFailureEvent[];
  /** previous committed values per client key (no recursion within a run) */
  raters: Record<string, Rater>;
  /** counterparty keys on a pair flag with the subject */
  pairs: { reciprocal: string[]; circular: string[] };
  /** requestIds on a detected payment cycle (S weight × cycleFactor) */
  cycleRequests: Hex[];
  graphFlags: GraphFlag[];
  /** flag codes suppressed by an admin override (trust_overrides, time-boxed) */
  overrides: FlagCode[];
}

export interface ContributingEvent {
  kind: EvidenceKind;
  id: Hex;
  weight: number;
  x: number;
  /** score points this event moves the component's term (weight_i · 100 · w_e·(x_e − μ0)/(Σw + α)) */
  contribution: number;
}

export interface ComponentExplanation {
  value: number;
  weight: number;
  n: number;
  effectiveWeight: number;
  top: ContributingEvent[];
  detail?: Record<string, number>;
}

export interface FlagOut {
  code: FlagCode;
  bit: number;
  severity: Severity;
  related: string[];
  evidence: Record<string, unknown>;
}

/** Evidence kinds. */
export const EVIDENCE_KIND = {
  service_request: 1,
  feedback: 2,
  validation: 3,
  payment: 4,
  dispute: 5,
  risk_flag: 6,
} as const;
export type EvidenceKind = keyof typeof EVIDENCE_KIND;

export interface EvidenceItem {
  kind: EvidenceKind;
  id: Hex;
  /** effective weight × 1e6 in the item's main component (uint32) */
  weight1e6: number;
  /** score points × 1e6 summed over the linear components (int64) */
  contribution1e6: number;
}

export interface ScoreOutput {
  agentId: string;
  modelVersion: number;
  evalTime: number;
  score: number;
  confidence: number;
  raw: number;
  components: Record<Component, number>;
  riskFlags: FlagOut[];
  riskFlagsMask: number;
  explanations: Record<Component, ComponentExplanation>;
  confidenceDetail: { nReq: number; nFb: number; nVal: number; base: number; ageFactor: number; flagFactor: number };
  evidence: EvidenceItem[];
}
