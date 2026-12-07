/** Shared types. Amounts are bigint atomic units. */

export type Hex32 = `0x${string}`;
export type Address = `0x${string}`;
export type Hex = `0x${string}`;
export type PaymentMode = 'direct' | 'escrow';

/** On-chain `ChainPeTypes.Mode`: 0 = DIRECT, 1 = ESCROW. */
export const MODE = { DIRECT: 0, ESCROW: 1 } as const;
export type ModeValue = (typeof MODE)[keyof typeof MODE];

/** Mirrors `ChainPeTypes.PaymentIntent`. */
export interface PaymentIntent {
  requestId: Hex32;
  payerAgentId: bigint;
  payeeAgentId: bigint;
  serviceId: Hex32;
  payer: Address;
  payTo: Address;
  amount: bigint;
  mode: ModeValue;
  validAfter: bigint;
  validBefore: bigint;
  salt: Hex32;
}

/** Risk flag codes and their bit index. */
export const RISK_FLAG_BITS = {
  SYBIL_CLUSTER: 0,
  RECIPROCAL_FEEDBACK: 1,
  CIRCULAR_FLOW: 2,
  COLLUSION_RING: 3,
  HIGH_FAILURE_RATE: 4,
  DISPUTE_SPIKE: 5,
  NEW_AGENT: 6,
  LOW_DIVERSITY: 7,
  WASH_PATTERN: 8,
  ENDPOINT_DOWN: 9,
  UNVERIFIED_WALLET: 10,
  FEEDBACK_BURST: 11,
  /** trust model v2: membership in a cluster of ≥ 3 commonly controlled identities */
  COMMON_CONTROL: 12,
} as const;
export type RiskFlagCode = keyof typeof RISK_FLAG_BITS;
export type RiskSeverity = 'INFO' | 'MEDIUM' | 'HIGH' | 'CRITICAL';

export interface RiskFlag {
  code: RiskFlagCode;
  severity: RiskSeverity;
  relatedAgentIds: bigint[];
  firstSeen: string;
  lastSeen: string;
}

/** One explanation line of a trust report (`topFactors`). */
export interface Factor {
  sentence: string;
  effect: '+' | '-';
}

export type TrustBand = 'normal' | 'moderate' | 'low' | 'restricted';
export type TrustComponent = 'S' | 'F' | 'P' | 'H' | 'D' | 'V' | 'X';

export interface TrustReport {
  agentId: bigint;
  score: number;
  confidence: number;
  band: TrustBand;
  modelVersion: number;
  components: Record<TrustComponent, number>;
  flags: RiskFlag[];
  topFactors: Factor[];
  explanation: string;
  computedAt: string;
}

export interface ServiceListing {
  serviceId: Hex32;
  agentId: bigint;
  name: string;
  category: string;
  priceAtomic: bigint;
  modes: PaymentMode[];
  endpoint: string;
  validator?: Address;
  completionWindowS: number;
  reviewWindowS: number;
  provider: { name: string; score: number; confidence: number; band: TrustBand; flags: RiskFlagCode[] };
  rank: number;
  rankFactors: Record<string, number>;
}

export interface PaidResult<T = unknown> {
  requestId: Hex32;
  paymentId: Hex32;
  mode: PaymentMode;
  txHash: Hex32;
  explorerUrl: string;
  response: Response;
  body: T;
  evidence?: { hash: Hex32; matched: boolean };
}

export interface PolicyDecision {
  ok: boolean;
  tier: 'normal' | 'reduced' | 'blocked';
  needsOwnerApproval: boolean;
  reason?: string;
  reasonText?: string;
  checks: { name: string; ok: boolean; detail: string }[];
}
