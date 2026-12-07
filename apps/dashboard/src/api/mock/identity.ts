/**
 * Mock fixtures for screens 2, 3, 5, 7: agent identity (wallet, agentURI, checks), the content-addressed document store,
 * service details with metadata, feedback and reputation summaries. Hashes are real keccak256 of the stored JSON text, so the
 * dashboard's hash checks run on them exactly as on live data. Mined txs to the registries update this state (applyRegistryTx).
 */
import { decodeFunctionData, keccak256, toBytes, type Address, type Hex } from 'viem';
import { identityRegistryAbi, reputationRegistryAbi, serviceRegistryAbi } from '@chainpe-aevum/shared/browser';
import type { Feedback, ReputationSummary, Service } from '../generated.ts';
import { AGENTS, CONTRACTS, SERVICES, T0, agent } from './fixtures.ts';
import { OWNER, mockAddress } from './ids.ts';

const D = 86_400_000;
const iso = (msAgo: number) => new Date(T0 - msAgo).toISOString();
export const MOCK_API_BASE = 'https://api.chainpe.example/v1';

/** content-addressed store: hash = keccak256(JSON.stringify(doc)), like apps/api storeDocument */
export const DOCS = new Map<string, unknown>();
export function storeDoc(doc: unknown): { uri: string; hash: Hex } {
  const text = JSON.stringify(doc);
  const hash = keccak256(toBytes(text));
  DOCS.set(hash, JSON.parse(text));
  return { uri: `${MOCK_API_BASE}/evidence/${hash}`, hash };
}

const registration = (id: string, name: string, description: string, active = true) => ({
  type: 'https://eips.ethereum.org/EIPS/eip-8004#registration-v1',
  name,
  description,
  image: '',
  endpoints: [{ name: 'A2A', endpoint: `https://agents.example/${id}/.well-known/agent-card.json`, version: '0.3.0' }],
  registrations: [{ agentId: parseInt(id, 10), agentRegistry: `eip155:44005:${CONTRACTS.identityRegistry}` }],
  supportedTrust: ['reputation', 'validation'],
  active,
});

const b64 = (s: string) => btoa(String.fromCharCode(...new TextEncoder().encode(s)));

export interface Identity {
  agentWallet: Address | null;
  agentURI: string;
  cardValid: boolean;
  domainVerified: boolean;
  active: boolean;
  registeredAt: string;
}

export const IDENTITY = new Map<string, Identity>(
  AGENTS.map((a, i) => {
    const doc = registration(a.agentId, a.name, `${a.name}: a paid agent on ChainPe.`);
    // agent 7: hosted in the ChainPe store; agent 3: inline data: URI; others: their own https host (not fetchable from here)
    const agentURI =
      a.agentId === '7'
        ? storeDoc(doc).uri
        : a.agentId === '3'
          ? `data:application/json;base64,${b64(JSON.stringify(doc))}`
          : `https://agents.example/${a.agentId}/registration.json`;
    return [
      a.agentId,
      {
        agentWallet: a.agentId === '21' ? null : mockAddress(`wallet-${a.agentId}`),
        agentURI,
        cardValid: a.agentId !== '21',
        domainVerified: a.agentId === '7' || a.agentId === '12',
        active: true,
        registeredAt: iso((6 + i * 3) * D),
      },
    ];
  }),
);

export function agentJson(id: string) {
  const a = agent(id);
  const x = IDENTITY.get(id);
  if (!a || !x) return null;
  return {
    agentId: a.agentId,
    globalId: `eip155:44005:${CONTRACTS.identityRegistry}:${a.agentId}`,
    owner: a.owner,
    agentWallet: x.agentWallet,
    agentURI: x.agentURI,
    name: a.name,
    displayName: null,
    description: `${a.name}: a paid agent on ChainPe.`,
    image: null,
    capabilities: ['a2a'],
    tags: [],
    active: x.active,
    registeredAt: x.registeredAt,
    finality: 'confirmed',
    checks: {
      registered: true,
      walletVerified: x.agentWallet !== null,
      cardValid: x.cardValid,
      domainVerified: x.domainVerified,
    },
    erc8004Canonical: false,
    trust: {
      score: a.score,
      confidence: a.confidence,
      band: a.score >= 80 ? 'normal' : a.score >= 60 ? 'moderate' : a.score >= 40 ? 'low' : 'restricted',
      flags: a.flags.map((f) => f.code),
      modelVersion: 1,
      computedAt: iso(120_000),
    },
  };
}

// ------------------------------------------------------------------ services (on-chain fields + metadata)
type Detail = Service & { metadata: Record<string, unknown> | null; metadataURI: string; metadataHash: Hex };

function metadataFor(s: (typeof SERVICES)[number]) {
  return {
    schema: 'chainpe.service.v1',
    name: s.name,
    category: String(s.category),
    title: String(s.title),
    description: `${String(s.title)}: delivered by ${String((s.provider as { name: string }).name)}.`,
    tags: [String(s.category)],
    input: {
      mediaType: 'application/json',
      jsonSchema: {
        type: 'object',
        required: ['query'],
        properties: {
          query: { type: 'string', description: 'What to work on', maxLength: 2000 },
          depth: { type: 'integer', minimum: 1, maximum: 5, description: 'How deep to go' },
        },
      },
    },
    output: {
      mediaType: 'application/json',
      jsonSchema: {
        type: 'object',
        required: ['result'],
        properties: {
          result: { type: 'string' },
          citations: { type: 'array', items: { type: 'string', format: 'uri' } },
        },
      },
    },
    sla: { p50LatencyS: 40, completionWindowS: 600 },
    pricing: { token: 'tUSD8', amountAtomic: s.priceAtomic },
    paymentModes: s.modes as string[],
    validator: (s.validator as string | null) ?? null,
  };
}

export const SERVICE_DETAILS = new Map<string, Detail>();
for (const s of SERVICES) {
  const meta = metadataFor(s);
  const stored = storeDoc(meta);
  // 'dataset': the on-chain hash no longer matches the hosted document (the provider edited it in place)
  const tampered = s.name === 'dataset';
  if (tampered) DOCS.set(stored.hash, { ...meta, description: 'edited after publishing' });
  SERVICE_DETAILS.set(s.serviceId, {
    serviceId: s.serviceId,
    agentId: s.agentId,
    name: s.name,
    category: String(s.category),
    categoryHash: keccak256(toBytes(String(s.category))),
    payTo: mockAddress(`wallet-${s.agentId}`),
    token: mockAddress('token-label'),
    priceAtomic: s.priceAtomic,
    modes: s.modes as Array<'direct' | 'escrow'>,
    validator: (s.validator as string | null) ?? null,
    minValidationScore: s.validator ? 70 : 0,
    completionWindowS: 600,
    reviewWindowS: 3600,
    endpoint: String(s.endpoint),
    metadataURI: stored.uri,
    metadataHash: stored.hash,
    metadataValid: !tampered,
    metadata: tampered ? null : meta,
    active: true,
    version: 1,
    availability24h: String(s.availability24h),
    finality: 'confirmed',
    provider: { agentId: s.agentId, name: (s.provider as { name: string }).name },
  });
}

// ------------------------------------------------------------------ reputation
const REASONS = ['NO_ELIGIBILITY', 'DUPLICATE_FOR_REQUEST', 'TOO_LATE', 'HASH_MISMATCH', 'CLIENT_MISMATCH'] as const;

export const FEEDBACK = new Map<string, Feedback[]>(
  AGENTS.map((a) => {
    const n = a.agentId === '21' ? 0 : a.agentId === '7' ? 9 : 4;
    const list: Feedback[] = [];
    for (let i = 0; i < n; i++) {
      const counted = a.agentId === '7' ? i < 7 : i % 2 === 0;
      const reason = counted ? null : REASONS[i % REASONS.length]!;
      list.push({
        client: mockAddress(`client-${a.agentId}-${i % 5}`),
        feedbackIndex: String(i + 1),
        value: String(60 + ((i * 7) % 40)),
        valueDecimals: 0,
        tag1: i % 3 === 0 ? 'research' : 'quality',
        tag2: null,
        requestId:
          counted || reason === 'DUPLICATE_FOR_REQUEST'
            ? keccak256(toBytes(`chainpe.mock.request-${(i % 3) + 1}`))
            : null,
        feedbackUri: null,
        feedbackHash: null,
        revoked: false,
        counted,
        rejectionReason: reason,
        blockTime: iso((i + 1) * D * 0.7),
        txHash: keccak256(toBytes(`chainpe.mock.feedback-tx-${a.agentId}-${i}`)),
        responses:
          a.agentId === '7' && i === 1
            ? [
                {
                  responder: OWNER,
                  responseUri: storeDoc({ text: 'Thanks, fixed the citation format.' }).uri,
                  blockTime: iso(D),
                },
              ]
            : [],
      });
    }
    return [a.agentId, list];
  }),
);

export function reputationFor(id: string): ReputationSummary {
  const list = FEEDBACK.get(id) ?? [];
  const counted = list.filter((f) => f.counted);
  const rejected: Record<string, number> = {};
  for (const f of list)
    if (!f.counted && f.rejectionReason) rejected[f.rejectionReason] = (rejected[f.rejectionReason] ?? 0) + 1;
  const histogram = Array.from({ length: 10 }, () => 0);
  for (const f of counted) histogram[Math.min(9, Math.floor(parseInt(f.value, 10) / 10))]! += 1;
  const byCategory: Record<string, { count: number; meanValue: number }> = {};
  for (const f of counted) {
    const k = f.tag1 ?? 'untagged';
    const c = (byCategory[k] ??= { count: 0, meanValue: 0 });
    c.meanValue = Math.round(((c.meanValue * c.count + parseInt(f.value, 10)) / (c.count + 1)) * 10) / 10;
    c.count += 1;
  }
  const mean = counted.length
    ? Math.round((counted.reduce((s, f) => s + parseInt(f.value, 10), 0) / counted.length) * 10) / 10
    : null;
  return {
    agentId: id,
    total: list.length,
    counted: counted.length,
    rejected,
    meanValue: mean,
    lastFeedbackAt: list[0]?.blockTime ?? null,
    histogram,
    byCategory,
    onchain: { count: counted.length, summaryValue: mean, match: true },
  };
}

// ------------------------------------------------------------------ mined txs to the registries (what the indexer would project)
export function applyRegistryTx(to: string, data: Hex): void {
  const t = to.toLowerCase();
  if (t === CONTRACTS.identityRegistry.toLowerCase()) {
    const { functionName, args } = decodeFunctionData({ abi: identityRegistryAbi, data });
    const a = (args ?? []) as readonly unknown[];
    const x = IDENTITY.get(String(a[0]));
    if (!x) return;
    if (functionName === 'setAgentURI') {
      x.agentURI = String(a[1]);
      const doc = docFromUri(x.agentURI);
      if (doc && typeof doc === 'object' && 'active' in doc) x.active = (doc as { active: unknown }).active !== false;
    }
    if (functionName === 'setAgentWallet') x.agentWallet = a[1] as Address;
  } else if (t === CONTRACTS.serviceRegistry.toLowerCase()) {
    const { functionName, args } = decodeFunctionData({ abi: serviceRegistryAbi, data });
    const a = (args ?? []) as readonly unknown[];
    const input = a[1] as {
      name: string;
      price: bigint;
      modes: number;
      endpoint: string;
      metadataURI: string;
      metadataHash: Hex;
      completionWindow: bigint | number;
      reviewWindow: bigint | number;
    };
    const meta = DOCS.get(input.metadataHash.toLowerCase()) as Record<string, unknown> | undefined;
    const modes = [...(input.modes & 2 ? ['escrow' as const] : []), ...(input.modes & 1 ? ['direct' as const] : [])];
    if (functionName === 'publishService') {
      const agentId = String(a[0]);
      const serviceId = keccak256(toBytes(`chainpe.mock.service-new-${agentId}-${input.name}-${Date.now()}`));
      SERVICE_DETAILS.set(serviceId, {
        serviceId,
        agentId,
        name: input.name,
        category: meta ? String(meta.category) : null,
        payTo: mockAddress(`wallet-${agentId}`),
        priceAtomic: input.price.toString(),
        modes,
        validator: null,
        completionWindowS: parseInt(String(input.completionWindow), 10),
        reviewWindowS: parseInt(String(input.reviewWindow), 10),
        endpoint: input.endpoint,
        metadataURI: input.metadataURI,
        metadataHash: input.metadataHash,
        metadataValid: Boolean(meta),
        metadata: meta ?? null,
        active: true,
        version: 1,
        availability24h: null,
        finality: 'confirmed',
        provider: { agentId, name: agent(agentId)?.name ?? null },
      });
    }
    if (functionName === 'updateService') {
      const d = SERVICE_DETAILS.get(String(a[0]));
      if (d)
        Object.assign(d, {
          name: input.name,
          priceAtomic: input.price.toString(),
          modes,
          endpoint: input.endpoint,
          metadataURI: input.metadataURI,
          metadataHash: input.metadataHash,
          metadataValid: Boolean(meta),
          metadata: meta ?? null,
          version: (d.version as number) + 1,
        });
    }
  } else if (t === CONTRACTS.reputationRegistry.toLowerCase()) {
    const { functionName, args } = decodeFunctionData({ abi: reputationRegistryAbi, data });
    if (functionName !== 'appendResponse') return;
    const a = (args ?? []) as readonly unknown[];
    const f = FEEDBACK.get(String(a[0]))?.find(
      (x) => x.client.toLowerCase() === String(a[1]).toLowerCase() && x.feedbackIndex === String(a[2]),
    );
    f?.responses?.push({ responder: OWNER, responseUri: String(a[3]), blockTime: new Date().toISOString() });
  }
}

/** The registration JSON behind an agentURI when mock mode has it (data: URI or the mock store). */
export function docFromUri(uri: string): unknown {
  if (uri.startsWith('data:application/json;base64,'))
    return JSON.parse(
      new TextDecoder().decode(
        Uint8Array.from(atob(uri.slice('data:application/json;base64,'.length)), (c) => c.charCodeAt(0)),
      ),
    );
  const m = /\/evidence\/(0x[0-9a-f]{64})$/.exec(uri);
  return m ? DOCS.get(m[1]!) : undefined;
}
