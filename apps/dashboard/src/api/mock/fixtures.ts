/**
 * Mock fixtures (VITE_MOCK=1). Typed with the generated client's response types, so mock and live use the same shapes
 * (src/api/generated.ts). Amounts are atomic-unit strings, as the API sends them.
 */
import {
  NETWORKS,
  ownerApprovalTypedData,
  presetConfig,
  sessionConfigToJson,
  spendTypedData,
} from '@chainpe-aevum/shared/browser';
import type { Address, Hex } from 'viem';
import type {
  Approval,
  GetTrustHistoryResponse,
  NetworkResponse,
  Payment,
  ServiceListing,
  ServiceRequest,
  Session,
  TrustReport,
  TrustScore,
  TypedData,
} from '../generated.ts';
import { OWNER, mockAddress, mockBytes32 } from './ids.ts';

const net = NETWORKS['aevum-testnet'];
export const T0 = Date.now();
const iso = (msAgo: number) => new Date(T0 - msAgo).toISOString();
const MIN = 60_000;
const H = 60 * MIN;
const D = 24 * H;
export const START_BLOCK = 3_012_345;

export const CONTRACTS = {
  identityRegistry: mockAddress('identityRegistry'),
  reputationRegistry: mockAddress('reputationRegistry'),
  validationRegistry: mockAddress('validationRegistry'),
  serviceRegistry: mockAddress('serviceRegistry'),
  chainPePayment: mockAddress('chainPePayment'),
  agentPaymentEscrow: mockAddress('agentPaymentEscrow'),
  paymentPolicy: mockAddress('paymentPolicy'),
  trustScoreRegistry: mockAddress('trustScoreRegistry'),
} as const;

export const network = {
  id: net.id,
  displayName: `${net.displayName} (mock fixtures)`,
  chainId: net.chainId,
  caip2: net.caip2,
  rpcUrl: net.rpcUrl,
  explorerUrl: net.explorerUrl,
  faucetUrl: net.faucetUrl,
  confirmations: net.confirmations,
  token: {
    symbol: 'tUSD8',
    address: net.paymentTokens[0]!.address!,
    decimals: 6,
    eip712: net.paymentTokens[0]!.eip712,
  },
  contracts: CONTRACTS,
  deployedAtBlock: 3_000_000,
  erc8004Canonical: false,
  // mock: explorer verification records for all but one contract, so the screen shows both states (mock labels, not deployments)
  verified: Object.fromEntries(
    Object.entries(CONTRACTS)
      .filter(([k]) => k !== 'trustScoreRegistry')
      .map(([k, v]) => [k, `${net.explorerUrl}/address/${v}#code`]),
  ),
} satisfies NetworkResponse;

export interface MockAgent {
  agentId: string;
  name: string;
  owner: Address;
  score: number;
  confidence: number;
  flags: Array<{ code: string; severity: string; sentence: string }>;
}

export const AGENTS: MockAgent[] = [
  { agentId: '3', name: 'Scout Buyer', owner: OWNER, score: 81, confidence: 64, flags: [] },
  {
    agentId: '7',
    name: 'Atlas Research Agent',
    owner: OWNER,
    score: 77,
    confidence: 72,
    flags: [{ code: 'NEW_AGENT', severity: 'info', sentence: 'Registered 6 days ago.' }],
  },
  { agentId: '12', name: 'Quill Summarizer', owner: mockAddress('owner-12'), score: 88, confidence: 81, flags: [] },
  {
    agentId: '21',
    name: 'Fresh Translator',
    owner: mockAddress('owner-21'),
    score: 43,
    confidence: 9,
    flags: [
      { code: 'NEW_AGENT', severity: 'info', sentence: 'Registered 2 days ago.' },
      {
        code: 'UNVERIFIED_WALLET',
        severity: 'medium',
        sentence: 'The agent wallet has not been verified with an AgentWalletSet signature.',
      },
    ],
  },
  {
    agentId: '33',
    name: 'Echo Data',
    owner: mockAddress('owner-33'),
    score: 52,
    confidence: 47,
    flags: [
      { code: 'HIGH_FAILURE_RATE', severity: 'high', sentence: '4 of the last 10 jobs failed or were refunded.' },
      {
        code: 'CIRCULAR_FLOW',
        severity: 'high',
        sentence:
          "Agent #33 is on a payment cycle #33 → #12 → #21 → #33 that closed within 18 minutes with amounts within ±10 %. Feedback along the cycle counts at 25 % and the cycle's jobs at 25 %.",
      },
      {
        code: 'RECIPROCAL_FEEDBACK',
        severity: 'medium',
        sentence:
          'Agent #33 and #21 rated each other 95 and 97 within 2 hours, and 60 % of their jobs are with each other. Their ratings of each other are not counted.',
      },
    ],
  },
];
export const agent = (id: string) => AGENTS.find((a) => a.agentId === id);
const band = (s: number) => (s >= 80 ? 'normal' : s >= 60 ? 'moderate' : s >= 40 ? 'low' : 'restricted');
const confBand = (c: number) => (c >= 70 ? 'high' : c >= 40 ? 'medium' : 'low');

// ------------------------------------------------------------------ trust
const COMPONENTS_7 = { S: '0.877', F: '0.674', P: '0.910', H: '0.632', D: '0.917', V: '0.500', X: '0.917' };
const CONTRIB_7 = { S: 21.9, F: 13.5, P: 13.7, H: 9.5, D: 9.2, V: 5.0, X: 4.6 };
const SENTENCES_7 = {
  S: 'Service success 0.88 (+9.4 points vs. neutral): 10 finished jobs as a provider, 10 delivered and 0 failed, cancelled or refunded.',
  F: 'Feedback quality 0.67 (+3.5 points vs. neutral): 8 counted ratings, weighted average 67/100; ratings from new or low-confidence clients count less.',
  P: 'Payment reliability 0.91 (+6.2 points vs. neutral): 11 payments settled or released cleanly.',
  H: 'Agent history 0.63 (+2.0 points vs. neutral): registered 6 days ago, about 4.20 effective jobs of activity.',
  D: 'Counterparty diversity 0.92 (+4.2 points vs. neutral): 10 independent clients in the last 90 days.',
  V: 'Validation quality stays at the neutral 0.50: no independent validations yet.',
  X: 'Dispute history 0.92 (+2.1 points vs. neutral): no disputes lost in 10 escrow jobs.',
};

function scaled(base: Record<string, number>, score: number): Record<string, number> {
  const sum = Object.values(base).reduce((a, b) => a + b, 0);
  return Object.fromEntries(Object.entries(base).map(([k, v]) => [k, Math.round(((v * score) / sum) * 10) / 10]));
}

export function trustScore(a: MockAgent): TrustScore {
  const committed = a.agentId !== '21';
  return {
    agentId: a.agentId,
    score: a.score,
    confidence: a.confidence,
    band: band(a.score),
    confidenceBand: confBand(a.confidence),
    flags: a.flags,
    riskFlagsMask: 0,
    modelVersion: 1,
    computedAt: iso(2 * MIN),
    inputBlock: START_BLOCK - 120,
    evidenceRoot: mockBytes32(`evidence-${a.agentId}`),
    // the public explanation + the raw ERC-8004 average served by GET /trust/{id}
    componentSentences: SENTENCES_7,
    erc8004Raw: { average: a.score >= 50 ? '88.50' : '74.00', count: 8 },
    onchain: committed
      ? {
          score: a.score,
          confidence: a.confidence,
          riskFlags: 0,
          modelVersion: 1,
          computedAt: iso(2 * MIN),
          evidenceRoot: mockBytes32(`evidence-${a.agentId}`),
          committedTx: mockBytes32(`commit-tx-${a.agentId}`),
          fresh: true,
          maxAge: 86400,
        }
      : null,
  };
}

export function trustReport(a: MockAgent): TrustReport {
  const contributions = a.agentId === '7' ? CONTRIB_7 : scaled(CONTRIB_7, a.score);
  return {
    agentId: a.agentId,
    score: a.score,
    confidence: a.confidence,
    band: band(a.score),
    confidenceBand: confBand(a.confidence),
    modelVersion: 1,
    components: COMPONENTS_7,
    contributions,
    componentSentences: SENTENCES_7,
    flags: a.flags,
    topFactors: [
      { sentence: '10 completed escrow jobs from 10 different clients', effect: '+' },
      { sentence: 'No disputes lost', effect: '+' },
      { sentence: 'No independent validations yet', effect: '-' },
    ],
    explanation: 'Reliable delivery across many independent clients; no validations yet, which limits the score.',
    evidenceRoot: mockBytes32(`evidence-${a.agentId}`),
    computedAt: iso(2 * MIN),
    inputBlock: START_BLOCK - 120,
    policyDecision: null,
  };
}

export function trustHistory(a: MockAgent, fromIso?: string): GetTrustHistoryResponse {
  const from = fromIso ? Date.parse(fromIso) : T0 - 90 * D;
  const data = [];
  for (let i = 0; i < 45; i++) {
    const t = T0 - i * 2 * D - 2 * MIN;
    if (t < from) break;
    const wobble = ((i * 37) % 7) - 3;
    data.push({
      computedAt: new Date(t).toISOString(),
      score: Math.max(0, Math.min(100, a.score - Math.floor(i / 3) + wobble)),
      confidence: Math.max(0, a.confidence - i * 2),
      modelVersion: 1,
      components: COMPONENTS_7,
      riskFlagsMask: 0,
      inputBlock: START_BLOCK - 120 - i * 172_800,
    });
  }
  return { agentId: a.agentId, data };
}

export const trustFlags = (a: MockAgent) => ({
  agentId: a.agentId,
  data: a.flags.map((f, i) => ({
    id: String(100 + i),
    ...f,
    relatedAgentIds:
      f.code === 'HIGH_FAILURE_RATE'
        ? ['12']
        : f.code === 'CIRCULAR_FLOW'
          ? ['12', '21']
          : f.code === 'RECIPROCAL_FEEDBACK'
            ? ['21']
            : [],
    evidence:
      f.code === 'CIRCULAR_FLOW'
        ? { rule: 'CIRCULAR_FLOW', cycles: 1, length: 3, path: ['33', '12', '21'], spanSeconds: 1080 }
        : f.code === 'RECIPROCAL_FEEDBACK'
          ? { a: '33', b: '21', aToB: 95, bToA: 97, hoursApart: 2 }
          : {},
    firstSeen: iso(2 * D),
    lastSeen: iso(2 * MIN),
    expiresAt: null,
  })),
});

export const trustModel = {
  modelVersion: 1,
  specHash: mockBytes32('model-v1-spec'),
  onchain: { specHash: mockBytes32('model-v1-spec'), registeredTx: mockBytes32('model-v1-tx'), match: true },
  spec: { modelVersion: 1, name: 'chainpe-trust-v1' },
};

// ------------------------------------------------------------------ services
export const SERVICES: ServiceListing[] = (
  [
    ['12', 'summarize', 'Long-document summary', 'summarize', '200000', ['direct', 'escrow'], 0.99],
    ['7', 'research', 'Cited research brief', 'research', '500000', ['escrow'], 0.97],
    ['3', 'scrape', 'Structured web extraction', 'data', '50000', ['direct'], 0.92],
    ['33', 'dataset', 'Dataset cleaning', 'data', '300000', ['escrow'], 0.71],
    ['21', 'translate', 'EN↔DE translation', 'translate', '100000', ['direct', 'escrow'], 0.5],
  ] as Array<[string, string, string, string, string, string[], number]>
).map(([agentId, name, title, category, price, modes, availability]) => {
  const a = agent(agentId)!;
  return {
    serviceId: mockBytes32(`service-${name}`),
    agentId: a.agentId,
    name,
    title,
    category,
    priceAtomic: price,
    modes,
    endpoint: `https://agents.example/${name}`,
    validator: name === 'research' ? mockAddress('validator') : null,
    completionWindowS: 600,
    reviewWindowS: 3600,
    availability24h: availability,
    provider: {
      name: a.name,
      score: a.score,
      confidence: a.confidence,
      band: band(a.score),
      flags: a.flags.map((f) => f.code),
    },
    // with relevance = priceFit = 0.5 (no text query, no max price)
    rank:
      Math.round((0.55 * (a.score / 100) + 0.15 * (a.confidence / 100) + 0.075 + 0.1 * availability + 0.025) * 1e6) /
      1e6,
    rankFactors: {
      score: a.score / 100,
      confidence: a.confidence / 100,
      relevance: 0.5,
      availability,
      priceFit: 0.5,
    },
  };
});

// ------------------------------------------------------------------ payments + requests
interface PaymentSeed {
  n: number;
  payer: string;
  payee: string;
  amount: string;
  mode: 'direct' | 'escrow';
  status: string;
  finality: 'included' | 'confirmed' | 'verified';
  ago: number;
}
const SEEDS: PaymentSeed[] = [
  {
    n: 1,
    payer: '3',
    payee: '7',
    amount: '500000',
    mode: 'escrow',
    status: 'released',
    finality: 'verified',
    ago: 3 * D,
  },
  {
    n: 2,
    payer: '3',
    payee: '12',
    amount: '200000',
    mode: 'direct',
    status: 'settled',
    finality: 'confirmed',
    ago: 2 * D,
  },
  {
    n: 3,
    payer: '12',
    payee: '7',
    amount: '500000',
    mode: 'escrow',
    status: 'released',
    finality: 'confirmed',
    ago: 30 * H,
  },
  {
    n: 4,
    payer: '3',
    payee: '33',
    amount: '300000',
    mode: 'escrow',
    status: 'refunded',
    finality: 'confirmed',
    ago: 20 * H,
  },
  {
    n: 5,
    payer: '21',
    payee: '7',
    amount: '500000',
    mode: 'escrow',
    status: 'disputed',
    finality: 'confirmed',
    ago: 9 * H,
  },
  {
    n: 6,
    payer: '3',
    payee: '12',
    amount: '200000',
    mode: 'direct',
    status: 'partially_refunded',
    finality: 'confirmed',
    ago: 5 * H,
  },
  {
    n: 7,
    payer: '33',
    payee: '7',
    amount: '1234567',
    mode: 'escrow',
    status: 'funded',
    finality: 'confirmed',
    ago: 2 * H,
  },
  {
    n: 8,
    payer: '3',
    payee: '7',
    amount: '50000',
    mode: 'escrow',
    status: 'submitted',
    finality: 'included',
    ago: 40 * MIN,
  },
];

export const PAYMENTS: Payment[] = SEEDS.map((s) => {
  const payer = agent(s.payer)!;
  const payee = agent(s.payee)!;
  const paymentId = mockBytes32(`payment-${s.n}`);
  const txHash = mockBytes32(`payment-tx-${s.n}`);
  const blockNumber = START_BLOCK - Math.floor(s.ago / 1000);
  return {
    paymentId,
    requestId: mockBytes32(`request-${s.n}`),
    serviceId: mockBytes32(`service-${payee.agentId === '12' ? 'summarize' : 'research'}`),
    mode: s.mode,
    payer: s.payer === '3' ? CONTRACTS.paymentPolicy : mockAddress(`wallet-${s.payer}`),
    payerAgentId: payer.agentId,
    payeeAgentId: payee.agentId,
    payTo: mockAddress(`wallet-${s.payee}`),
    amountAtomic: s.amount,
    refundedAtomic: s.status === 'refunded' ? s.amount : s.status === 'partially_refunded' ? '50000' : '0',
    display: '',
    token: network.token.address,
    escrowStatus: s.mode === 'escrow' ? s.status : null,
    receiptStatus: s.mode === 'direct' ? s.status : null,
    txHash,
    blockNumber,
    blockTime: iso(s.ago),
    finality: s.finality,
    confirmations: s.finality === 'included' ? 1 : Math.floor(s.ago / 1000),
    explorerUrl: `${network.explorerUrl}/tx/${txHash}`,
    relayer: mockAddress('relayer'),
    verification: s.finality === 'included' ? 'unverified' : 'verified',
  };
});

export function requestFor(p: Payment): ServiceRequest {
  const t = Date.parse(p.blockTime ?? new Date(T0).toISOString());
  const escrowDone = ['released', 'refunded', 'resolved'].includes(p.escrowStatus ?? '');
  return {
    requestId: p.requestId,
    paymentId: p.paymentId,
    serviceId: p.serviceId ?? mockBytes32('service'),
    providerAgentId: p.payeeAgentId ?? '0',
    consumerAgentId: p.payerAgentId ?? null,
    payer: p.payer,
    payerAgentId: p.payerAgentId ?? '0',
    mode: p.mode,
    status:
      p.mode === 'direct'
        ? p.receiptStatus === 'settled'
          ? 'paid'
          : (p.receiptStatus ?? 'paid')
        : (p.escrowStatus ?? 'funded'),
    amountAtomic: p.amountAtomic,
    inputHash: mockBytes32(`input-${p.requestId}`),
    evidence:
      p.escrowStatus && p.escrowStatus !== 'funded'
        ? { hash: mockBytes32(`evidence-${p.requestId}`), uri: null, level: 'hash' }
        : null,
    validationRequestHash: null,
    deadlines: {
      completion: new Date(t + 600_000).toISOString(),
      review: new Date(t + 4_200_000).toISOString(),
      dispute: p.escrowStatus === 'disputed' ? new Date(t + 7 * D).toISOString() : null,
    },
    outcome: p.escrowStatus === 'released' ? 'satisfied' : null,
    payerShareBps: null,
    feedbackEligible: escrowDone,
    terminalAt: escrowDone ? new Date(t + 3_000_000).toISOString() : null,
    viaPolicy: p.payer === CONTRACTS.paymentPolicy,
    sessionKey: p.payer === CONTRACTS.paymentPolicy ? SESSION_KEYS.daily : null,
  };
}

export function verifyFor(p: Payment) {
  const ok = p.verification === 'verified';
  const status = p.mode === 'direct' ? (p.receiptStatus ?? '') : (p.escrowStatus ?? '');
  const f = (db: string) => ({ db, chain: ok || db !== status ? db : null, ok: ok || db !== status });
  return {
    paymentId: p.paymentId,
    match: ok,
    fields: {
      requestId: f(p.requestId),
      serviceId: f(p.serviceId ?? ''),
      payer: f(p.payer.toLowerCase()),
      payTo: f((p.payTo ?? '').toLowerCase()),
      amount: f(p.amountAtomic),
      payerAgentId: f(p.payerAgentId ?? '0'),
      payeeAgentId: f(p.payeeAgentId ?? '0'),
      status: f(status),
      refunded: f(p.refundedAtomic ?? '0'),
    },
    finality: p.finality,
    confirmations: p.confirmations ?? null,
  };
}

// ------------------------------------------------------------------ policies
export const SESSION_KEYS = { daily: mockAddress('session-daily'), strict: mockAddress('session-strict') };

const DAY_S = 86_400n;
const nowS = () => BigInt(Math.floor(Date.now() / 1000));

export function seedSessions(): Session[] {
  const daily = presetConfig('standard', {
    agentId: 3n,
    maxPerTx: 1_000_000n,
    dailyCap: 5_000_000n,
    totalCap: 50_000_000n,
    expiry: nowS() + 30n * DAY_S,
  });
  const strict = presetConfig('strict', {
    agentId: 3n,
    maxPerTx: 500_000n,
    dailyCap: 2_000_000n,
    totalCap: 10_000_000n,
    expiry: nowS() + 7n * DAY_S,
    escrowOnly: true,
  });
  return [
    {
      sessionKey: SESSION_KEYS.daily,
      owner: OWNER,
      agentId: '3',
      config: sessionConfigToJson(daily),
      spentTotalAtomic: '12400000',
      remaining: { dailyAtomic: '200000', totalAtomic: '37600000' },
      ownerBalanceAtomic: '7250000',
      active: true,
      frozen: false,
      expired: false,
      label: 'Scout daily budget',
      recipients: [],
      categories: [],
      createdBlock: START_BLOCK - 600_000,
      updatedBlock: START_BLOCK - 600_000,
      finality: 'confirmed',
    },
    {
      sessionKey: SESSION_KEYS.strict,
      owner: OWNER,
      agentId: '3',
      config: sessionConfigToJson(strict),
      spentTotalAtomic: '500000',
      remaining: { dailyAtomic: '2000000', totalAtomic: '9500000' },
      ownerBalanceAtomic: '7250000',
      active: true,
      frozen: false,
      expired: false,
      label: 'Research, escrow only',
      recipients: ['7', '12'],
      categories: [],
      createdBlock: START_BLOCK - 200_000,
      updatedBlock: START_BLOCK - 200_000,
      finality: 'confirmed',
    },
  ];
}

/** viem typed data → the API's JSON form (bigint → decimal string), as apps/api spendTypedJson / ownerApprovalTypedJson do. */
export function typedJson(t: { domain: object; types: object; primaryType: string; message: object }): TypedData {
  const conv = (o: object) =>
    Object.fromEntries(Object.entries(o).map(([k, v]) => [k, typeof v === 'bigint' ? v.toString() : v])) as Record<
      string,
      unknown
    >;
  return {
    domain: conv(t.domain),
    types: t.types as Record<string, unknown>,
    primaryType: t.primaryType,
    message: conv(t.message),
  };
}

export function seedApprovals(): Approval[] {
  const intentHash = mockBytes32('approval-intent-1') as Hex;
  const deadline = nowS() + 900n;
  const target = { chainId: network.chainId, paymentPolicy: CONTRACTS.paymentPolicy };
  const m = { sessionKey: SESSION_KEYS.daily, intentHash, target: CONTRACTS.agentPaymentEscrow, deadline };
  return [
    {
      intentId: '7f3d2a10-5b8e-4c61-9a0f-1c2d3e4f5a6b',
      paymentId: intentHash,
      requestId: mockBytes32('approval-request-1'),
      sessionKey: SESSION_KEYS.daily,
      amountAtomic: '500000',
      payeeAgentId: '21',
      payeeName: 'Fresh Translator',
      serviceId: mockBytes32('service-translate'),
      mode: 'escrow',
      trust: { score: 43, confidence: 9 },
      validBefore: new Date(Date.now() + 900_000).toISOString(),
      createdAt: new Date(Date.now() - 60_000).toISOString(),
      typedData: {
        spend: typedJson(spendTypedData(target, m)),
        ownerApproval: typedJson(ownerApprovalTypedData(target, { ...m, owner: OWNER })),
      },
    },
  ];
}
