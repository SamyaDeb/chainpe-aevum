/**
 * The "world": every confirmed fact the trust engine reads, as loaded from the indexer DB by services/trust-scoring (or
 * written by hand in test fixtures). Numbers are unix seconds / block numbers; money is a decimal string of atomic units.
 */
import type { Hex } from 'viem';
import type { FlagCode } from './spec.ts';
import type { Outcome, Rater } from './types.ts';

export interface AgentFact {
  agentId: string;
  owner: string;
  wallet: string | null;
  registeredAt: number;
  registeredBlock: number;
  domainVerified: boolean;
  /** hostnames of the agent's service endpoints */
  endpointHosts: string[];
  availability24h: number | null;
}

export interface RequestFact {
  requestId: Hex;
  paymentId: Hex;
  block: number;
  logIndex: number;
  provider: string;
  /** consumer agentId (null: the payer has no agent) */
  consumer: string | null;
  payer: string;
  mode: 'direct' | 'escrow';
  /** null while not terminal */
  outcome: Outcome | null;
  payerShareBps: number | null;
  amountAtomic: string;
  refundedAtomic: string;
  evidenceLevel: number;
  paidAt: number;
  terminalAt: number | null;
  /** consumer confirmation / release time (wash detector) */
  confirmedAt: number | null;
  /** the service's price when paid (wash detector: "at the minimum price") */
  priceAtomic: string;
  disputeOpened: boolean;
  disputeOpen: boolean;
}

export interface FeedbackFact {
  agentId: string;
  client: string;
  clientAgentId: string | null;
  feedbackIndex: number;
  value: number;
  requestId: Hex | null;
  block: number;
  logIndex: number;
  time: number;
  counted: boolean;
  revoked: boolean;
  fileOk: boolean | null;
  evidenceLevel: number;
}

export interface ValidationFact {
  requestHash: Hex;
  agentId: string;
  validator: string;
  response: number | null;
  time: number;
  block: number;
  logIndex: number;
}

export interface PaymentFailureFact {
  paymentId: Hex;
  payerAgentId: string | null;
  payer: string;
  payeeAgentId: string;
  /** whose fault: payer-side code or payee cannot receive */
  role: 'payer' | 'payee';
  code: string;
  amountAtomic: string;
  time: number;
  block: number;
  logIndex: number;
}

export interface TransferFact {
  from: string;
  to: string;
  time: number;
  block: number;
  logIndex: number;
  token: 'native' | 'tusd8';
}

export interface World {
  agents: AgentFact[];
  requests: RequestFact[];
  feedback: FeedbackFact[];
  validations: ValidationFact[];
  paymentFailures: PaymentFailureFact[];
  transfers: TransferFact[];
  /** previous committed (score, confidence) per agentId */
  raters: Record<string, Rater>;
  /** active admin overrides per agentId */
  overrides: Record<string, FlagCode[]>;
}

/** Deployment config (not model constants): config `trust.*`. */
export interface TrustConfig {
  neutralFunders: string[];
  sharedHostSuffixes: string[];
  chainpeValidators: string[];
}

export const agentKey = (id: string) => `a:${id}`;
export const walletKey = (addr: string) => `w:${addr.toLowerCase()}`;

/** Address (owner or agentWallet, lower-case) → agentIds, sorted. */
export function addressIndex(world: World): Map<string, string[]> {
  const m = new Map<string, Set<string>>();
  const put = (a: string | null, id: string) => {
    if (!a) return;
    const k = a.toLowerCase();
    if (!m.has(k)) m.set(k, new Set());
    m.get(k)!.add(id);
  };
  for (const a of world.agents) {
    put(a.owner, a.agentId);
    put(a.wallet, a.agentId);
  }
  return new Map([...m].map(([k, v]) => [k, [...v].sort(cmpId)]));
}

/** a payer address without an agent is a graph node of its own, `addr:<lower-case address>`. */
export const addressNode = (address: string) => `addr:${address.toLowerCase()}`;
export const isAddressNode = (id: string) => id.startsWith('addr:');

/** agentIds are uint256 decimals: compare numerically. Address nodes (model v2) sort after every agent, by address. */
export function cmpId(a: string, b: string): number {
  const na = isAddressNode(a);
  const nb = isAddressNode(b);
  if (na || nb) return na && nb ? (a < b ? -1 : a > b ? 1 : 0) : na ? 1 : -1;
  const x = BigInt(a);
  const y = BigInt(b);
  return x < y ? -1 : x > y ? 1 : 0;
}
