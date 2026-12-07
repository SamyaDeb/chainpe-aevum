/**
 * Mock API (VITE_MOCK=1): answers the generated client's operations from fixtures, with the same JSON shapes and error envelope as
 * apps/api. In-memory only; reload resets it.
 */
import { encodeFunctionData, getAddress, isAddress, type Address } from 'viem';
import {
  paymentPolicyAbi,
  presetConfig,
  sessionConfigFromJson,
  sessionConfigToJson,
  validateSessionConfig,
  type PolicyPreset,
} from '@chainpe-aevum/shared/browser';
import { ApiError } from '../client.ts';
import type { OperationResponses, PrepareSessionArgs } from '../generated.ts';
import {
  AGENTS,
  CONTRACTS,
  PAYMENTS,
  SERVICES,
  agent,
  network,
  requestFor,
  trustFlags,
  trustHistory,
  trustModel,
  trustReport,
  trustScore,
  verifyFor,
} from './fixtures.ts';
import { DOCS, FEEDBACK, SERVICE_DETAILS, agentJson, reputationFor, storeDoc } from './identity.ts';
import { OWNER } from './ids.ts';
import { currentBlock, setSignedIn, state } from './state.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const notFound = (what: string) => new ApiError(404, 'NOT_FOUND', `${what} not found`);
const unauth = () => new ApiError(401, 'UNAUTHENTICATED', 'sign in first');
const lower = (s: string) => s.toLowerCase();

function needSession() {
  if (!state.signedIn) throw unauth();
}

type Handler = (m: RegExpMatchArray, q: URLSearchParams, body: unknown) => unknown;
const routes: Array<[string, RegExp, Handler]> = [];
const on = (method: string, re: RegExp, h: Handler) => routes.push([method, re, h]);

on('GET', /^\/network$/, () => network satisfies OperationResponses['network']);
on('GET', /^\/health$/, () => {
  const block = currentBlock();
  return {
    ok: true,
    db: true,
    rpc: { chainId: network.chainId, block, lagS: 1 },
    indexer: { block: block - 1, lagBlocks: 1 },
    relayer: { gasBalance: '4.2', queue: 0, paused: false, pauseReason: null },
    trust: { lastRun: new Date(Date.now() - 120_000).toISOString() },
  };
});

on('POST', /^\/auth\/nonce$/, (_m, _q, body) => {
  const address = String((body as { address?: unknown }).address ?? '');
  if (!isAddress(address)) throw new ApiError(400, 'VALIDATION_ERROR', 'address is not an address');
  const nonce = Math.random().toString(36).slice(2, 12);
  const host = typeof location !== 'undefined' ? location.host : 'localhost';
  const message = [
    `${host} wants you to sign in with your Ethereum account:`,
    getAddress(address),
    '',
    'Sign in to the ChainPe dashboard (mock mode).',
    '',
    `URI: ${typeof location !== 'undefined' ? location.origin : 'http://localhost'}`,
    'Version: 1',
    `Chain ID: ${network.chainId}`,
    `Nonce: ${nonce}`,
    `Issued At: ${new Date().toISOString()}`,
    `Expiration Time: ${new Date(Date.now() + 600_000).toISOString()}`,
  ].join('\n');
  return { nonce, message } satisfies OperationResponses['authNonce'];
});
on('POST', /^\/auth\/verify$/, () => {
  setSignedIn(true);
  return { user: { id: 'mock-user', address: OWNER } } satisfies OperationResponses['authVerify'];
});
on('POST', /^\/auth\/logout$/, () => {
  needSession();
  setSignedIn(false);
  return undefined;
});
on('GET', /^\/me$/, () => {
  needSession();
  return {
    user: { id: 'mock-user', address: OWNER },
    agents: AGENTS.filter((a) => a.owner === OWNER).map((a) => ({ agentId: a.agentId, name: a.name })),
  } satisfies OperationResponses['me'];
});

on('GET', /^\/agents$/, (_m, q) => {
  const owner = q.get('owner')?.toLowerCase();
  const text = q.get('q')?.toLowerCase();
  const data = AGENTS.filter(
    (a) => (!owner || a.owner.toLowerCase() === owner) && (!text || a.name.toLowerCase().includes(text)),
  )
    .map((a) => agentJson(a.agentId)!)
    .filter(Boolean);
  return { data, nextCursor: null } satisfies OperationResponses['listAgents'];
});
on('GET', /^\/agents\/(\d+)$/, (m) => {
  const a = agentJson(m[1]!);
  if (!a) throw notFound(`agent ${m[1]} is not indexed`);
  return a satisfies OperationResponses['getAgent'];
});
on('GET', /^\/agents\/(\d+)\/inspect$/, (m) => {
  const a = agentJson(m[1]!);
  if (!a) throw notFound(`agent ${m[1]} is not indexed`);
  const services = [...SERVICE_DETAILS.values()]
    .filter((s) => s.agentId === a.agentId)
    .map((s) => ({
      serviceId: s.serviceId,
      name: s.name,
      priceAtomic: s.priceAtomic,
      modes: (s.modes.includes('direct') ? 1 : 0) | (s.modes.includes('escrow') ? 2 : 0),
      active: s.active,
      endpoint: s.endpoint,
      metadataValid: s.metadataValid,
      category: s.category,
    }));
  const fb = FEEDBACK.get(a.agentId) ?? [];
  return {
    agent: a,
    services,
    reputation: { feedback: fb.length, counted: fb.filter((f) => f.counted).length, revoked: 0 },
    jobs: { asProvider: a.agentId === '21' ? 0 : 11, finished: a.agentId === '21' ? 0 : 10 },
    trust: a.trust,
    flags: [],
    checks: a.checks,
  } satisfies OperationResponses['inspectAgent'];
});
on('GET', /^\/agents\/(\d+)\/reputation$/, (m) => {
  if (!agent(m[1]!)) throw notFound(`agent ${m[1]}`);
  return reputationFor(m[1]!) satisfies OperationResponses['reputationSummary'];
});
on('GET', /^\/agents\/(\d+)\/feedback$/, (m, q) => {
  if (!agent(m[1]!)) throw notFound(`agent ${m[1]}`);
  let data = FEEDBACK.get(m[1]!) ?? [];
  const counted = q.get('counted');
  if (counted) data = data.filter((f) => f.counted === (counted === 'true'));
  return { agentId: m[1]!, data, nextCursor: null } satisfies OperationResponses['listFeedback'];
});
on('POST', /^\/agents\/registration-file$/, (_m, _q, body) => {
  needSession();
  const b = body as Record<string, unknown>;
  if (!b || typeof b !== 'object' || typeof b.name !== 'string' || typeof b.type !== 'string')
    throw new ApiError(400, 'VALIDATION_ERROR', 'registration file does not match agent-registration.schema.json', {
      issues: ['type and name are required'],
    });
  const s = storeDoc(b);
  const text = JSON.stringify(b);
  return {
    ...s,
    dataUri: `data:application/json;base64,${btoa(String.fromCharCode(...new TextEncoder().encode(text)))}`,
  } satisfies OperationResponses['registrationFile'];
});
on('POST', /^\/services\/metadata$/, (_m, _q, body) => {
  needSession();
  const b = body as Record<string, unknown>;
  const missing = ['schema', 'name', 'category', 'title', 'description', 'pricing', 'paymentModes'].filter(
    (k) => b?.[k] === undefined,
  );
  if (missing.length || b.schema !== 'chainpe.service.v1')
    throw new ApiError(400, 'VALIDATION_ERROR', 'metadata does not match service-metadata.schema.json', {
      issues: missing.map((k) => `${k} is required`),
    });
  return storeDoc(b) satisfies OperationResponses['uploadServiceMetadata'];
});
on('POST', /^\/evidence$/, (_m, _q, body) => {
  needSession();
  return storeDoc(body) satisfies OperationResponses['uploadEvidence'];
});
on('GET', /^\/evidence\/(0x[0-9a-fA-F]{64})$/, (m) => {
  const d = DOCS.get(m[1]!.toLowerCase());
  if (d === undefined) throw notFound('no such document');
  return d as OperationResponses['getEvidence'];
});
on('GET', /^\/services\/(0x[0-9a-fA-F]{64})$/, (m) => {
  const d = SERVICE_DETAILS.get(m[1]!.toLowerCase());
  if (!d) throw notFound(`service ${m[1]} is not indexed`);
  return d satisfies OperationResponses['getService'];
});
on('GET', /^\/agents\/(\d+)\/counterparties$/, (m) => {
  const a = agent(m[1]!);
  if (!a) throw notFound(`agent ${m[1]}`);
  return {
    agentId: a.agentId,
    data: AGENTS.filter((x) => x.agentId !== a.agentId)
      .slice(0, 4)
      .map((x, i) => ({
        counterpartyAgentId: x.agentId,
        role: i % 2 ? ('consumer' as const) : ('provider' as const),
        jobsTotal: 3 + i,
        jobsSuccess: 3 + i - (x.agentId === '33' ? 2 : 0),
        jobsFailed: x.agentId === '33' ? 2 : 0,
        amountTotalAtomic: String((3 + i) * 200_000),
        firstAt: new Date(Date.now() - 20 * 86_400_000).toISOString(),
        lastAt: new Date(Date.now() - 86_400_000).toISOString(),
        sameCluster: x.agentId === '33' || (a.agentId === '33' && ['12', '21'].includes(x.agentId)),
        feedbackGivenAvg: '72',
        score: x.score,
        band: x.score >= 80 ? 'normal' : x.score >= 60 ? 'moderate' : x.score >= 40 ? 'low' : 'restricted',
      })),
  } satisfies OperationResponses['listCounterparties'];
});

on('GET', /^\/trust\/models\/(\d+)$/, (m) => {
  if (m[1] !== '1') throw notFound(`model ${m[1]}`);
  return trustModel;
});
on('GET', /^\/trust\/(\d+)$/, (m) => {
  const a = agent(m[1]!);
  if (!a) throw notFound(`agent ${m[1]}`);
  return trustScore(a);
});
on('POST', /^\/trust\/(\d+)\/evaluate$/, (m) => {
  needSession();
  const a = agent(m[1]!);
  if (!a) throw notFound(`agent ${m[1]}`);
  return trustReport(a);
});
on('GET', /^\/trust\/(\d+)\/flags$/, (m) => {
  const a = agent(m[1]!);
  if (!a) throw notFound(`agent ${m[1]}`);
  return trustFlags(a) satisfies OperationResponses['getTrustFlags'];
});
on('GET', /^\/trust\/(\d+)\/history$/, (m, q) => {
  const a = agent(m[1]!);
  if (!a) throw notFound(`agent ${m[1]}`);
  return trustHistory(a, q.get('from') ?? undefined);
});

on('GET', /^\/services$/, (_m, q) => {
  let list = [...SERVICES];
  const text = q.get('q')?.toLowerCase();
  if (text)
    list = list.filter((s) => `${s.name} ${String(s.title)} ${String(s.category)}`.toLowerCase().includes(text));
  const cat = q.get('category');
  if (cat) list = list.filter((s) => s.category === cat);
  const max = q.get('maxPriceAtomic');
  if (max && /^\d+$/.test(max)) list = list.filter((s) => BigInt(s.priceAtomic) <= BigInt(max));
  const mode = q.get('mode');
  if (mode) list = list.filter((s) => (s.modes as string[]).includes(mode));
  const minScore = q.get('minScore');
  const provider = (s: (typeof SERVICES)[number]) => s.provider as { score: number; confidence: number };
  if (minScore) list = list.filter((s) => provider(s).score >= parseInt(minScore, 10));
  const minConf = q.get('minConfidence');
  if (minConf) list = list.filter((s) => provider(s).confidence >= parseInt(minConf, 10));
  if (q.get('validator') === 'any') list = list.filter((s) => s.validator);
  if (q.get('available') === 'true') list = list.filter((s) => (s.availability24h as number) >= 0.9);
  const sort = q.get('sort') ?? 'rank';
  list.sort((a, b) =>
    sort === 'price'
      ? BigInt(a.priceAtomic) < BigInt(b.priceAtomic)
        ? -1
        : 1
      : sort === 'score'
        ? provider(b).score - provider(a).score
        : b.rank - a.rank,
  );
  return { data: list, nextCursor: null } satisfies OperationResponses['discoverServices'];
});

on('GET', /^\/payments$/, (_m, q) => {
  // newest first, like the API (block_number DESC)
  let list = [...PAYMENTS].sort((a, b) => (b.blockNumber ?? 0) - (a.blockNumber ?? 0));
  const agentId = q.get('agentId');
  const role = q.get('role');
  if (agentId)
    list = list.filter((p) =>
      role === 'payer'
        ? p.payerAgentId === agentId
        : role === 'payee'
          ? p.payeeAgentId === agentId
          : p.payerAgentId === agentId || p.payeeAgentId === agentId,
    );
  const status = q.get('status');
  if (status) list = list.filter((p) => p.escrowStatus === status || p.receiptStatus === status);
  const from = q.get('from');
  if (from) list = list.filter((p) => (p.blockTime ?? '') >= from);
  const to = q.get('to');
  if (to) list = list.filter((p) => (p.blockTime ?? '') < to);
  const limit = parseInt(q.get('limit') ?? '20', 10);
  const offset = parseInt(q.get('cursor') ?? '0', 10);
  const page = list.slice(offset, offset + limit);
  return {
    data: page,
    nextCursor: offset + limit < list.length ? String(offset + limit) : null,
  } satisfies OperationResponses['listPayments'];
});
on('GET', /^\/payments\/(0x[0-9a-fA-F]{64})$/, (m) => {
  const p = PAYMENTS.find((x) => lower(x.paymentId) === lower(m[1]!));
  if (!p) throw notFound(`payment ${m[1]}`);
  return p;
});
on('GET', /^\/payments\/(0x[0-9a-fA-F]{64})\/verify$/, (m) => {
  const p = PAYMENTS.find((x) => lower(x.paymentId) === lower(m[1]!));
  if (!p) throw notFound(`payment ${m[1]}`);
  return verifyFor(p) satisfies OperationResponses['verifyPayment'];
});
on('GET', /^\/requests\/(0x[0-9a-fA-F]{64})$/, (m) => {
  const p = PAYMENTS.find((x) => lower(x.requestId) === lower(m[1]!));
  if (!p) throw notFound(`request ${m[1]}`);
  return requestFor(p);
});
on('GET', /^\/requests\/(0x[0-9a-fA-F]{64})\/actions$/, (m) => {
  const p = PAYMENTS.find((x) => lower(x.requestId) === lower(m[1]!));
  if (!p) throw notFound(`request ${m[1]}`);
  const done = p.escrowStatus === 'released';
  return {
    requestId: p.requestId,
    data: done
      ? [
          {
            kind: 'relayed' as const,
            actionId: 'act-1',
            action: 'confirmEscrow' as const,
            status: 'included' as const,
            txHash: `${p.txHash!.slice(0, 60)}beef`,
            lastErrorCode: null,
            createdAt: new Date(Date.parse(p.blockTime!) + 3_000_000).toISOString(),
          },
        ]
      : [],
  } satisfies OperationResponses['listRequestActions'];
});

on('GET', /^\/policies\/sessions$/, () => {
  needSession();
  return {
    owner: OWNER,
    balanceAtomic: state.balance.toString(),
    frozen: state.frozen,
    data: state.sessions,
  } satisfies OperationResponses['listSessions'];
});
on('GET', /^\/policies\/sessions\/(0x[0-9a-fA-F]{40})$/, (m) => {
  needSession();
  const s = state.sessions.find((x) => lower(x.sessionKey) === lower(m[1]!));
  if (!s) throw notFound(`session ${m[1]}`);
  return s;
});
on('POST', /^\/policies\/sessions\/prepare$/, (_m, _q, raw) => {
  needSession();
  const b = raw as PrepareSessionArgs['body'];
  if (!isAddress(b.sessionKey))
    throw new ApiError(400, 'VALIDATION_ERROR', 'sessionKey is not an address', { field: 'sessionKey' });
  if (state.sessions.some((s) => lower(s.sessionKey) === lower(b.sessionKey)))
    throw new ApiError(400, 'VALIDATION_ERROR', 'this session key is already used (revocation is permanent)', {
      reason: 'SessionExists',
    });
  if (!AGENTS.some((a) => a.agentId === b.agentId && a.owner === OWNER))
    throw new ApiError(403, 'NOT_AGENT_OWNER', `you are not the owner or an operator of agent ${b.agentId}`);
  const c = b.config;
  for (const k of ['maxPerTx', 'dailyCap', 'totalCap', 'expiry'] as const)
    if (c[k] === undefined) throw new ApiError(400, 'VALIDATION_ERROR', `config.${k} is required`);
  const preset = (b.preset ?? 'standard') as PolicyPreset;
  const base = presetConfig(preset, {
    agentId: BigInt(b.agentId),
    maxPerTx: BigInt(c.maxPerTx!),
    dailyCap: BigInt(c.dailyCap!),
    totalCap: BigInt(c.totalCap!),
    expiry: BigInt(c.expiry!),
  });
  const merged = sessionConfigFromJson({ ...sessionConfigToJson(base), ...c, agentId: b.agentId });
  if (b.recipients?.length) merged.recipientAllowlistOnly = c.recipientAllowlistOnly ?? true;
  if (b.categories?.length) merged.categoryAllowlistOnly = c.categoryAllowlistOnly ?? true;
  const bad = validateSessionConfig(merged, BigInt(Math.floor(Date.now() / 1000)));
  if (bad)
    throw new ApiError(400, 'VALIDATION_ERROR', `invalid session config: ${bad}`, {
      reason: 'InvalidSessionConfig',
      field: bad,
    });
  const key = getAddress(b.sessionKey) as Address;
  const txs = [
    {
      to: CONTRACTS.paymentPolicy,
      data: encodeFunctionData({ abi: paymentPolicyAbi, functionName: 'createSession', args: [key, merged] }),
      description: `createSession(${key}, ${preset})`,
    },
    ...(b.recipients?.length
      ? [
          {
            to: CONTRACTS.paymentPolicy,
            data: encodeFunctionData({
              abi: paymentPolicyAbi,
              functionName: 'setRecipients',
              args: [key, b.recipients.map((r) => BigInt(r)), true],
            }),
            description: `setRecipients(${b.recipients.join(', ')}, true)`,
          },
        ]
      : []),
  ];
  return {
    preset,
    config: sessionConfigToJson(merged),
    from: OWNER,
    tx: txs[0]!,
    txs,
  } satisfies OperationResponses['prepareSession'];
});
on('GET', /^\/policies\/approvals$/, () => {
  needSession();
  return { data: state.approvals } satisfies OperationResponses['listApprovals'];
});
on('POST', /^\/payments\/intents\/([0-9a-f-]{36})\/authorize$/, (m, _q, body) => {
  needSession();
  const i = state.approvals.findIndex((a) => a.intentId === m[1]);
  if (i < 0) throw notFound(`intent ${m[1]}`);
  if (!(body as { ownerSignature?: string }).ownerSignature)
    throw new ApiError(400, 'VALIDATION_ERROR', 'ownerSignature is required');
  state.approvals.splice(i, 1);
  return { status: 'signed', checks: [] } satisfies OperationResponses['authorizeIntent'];
});
on('DELETE', /^\/payments\/intents\/([0-9a-f-]{36})$/, (m) => {
  needSession();
  const i = state.approvals.findIndex((a) => a.intentId === m[1]);
  if (i < 0) throw notFound(`intent ${m[1]}`);
  state.approvals.splice(i, 1);
  return { status: 'cancelled', cancelAuthorization: null } satisfies OperationResponses['cancelIntent'];
});

export async function mockRequest(method: string, path: string, body?: unknown): Promise<unknown> {
  await sleep(120);
  const [p, qs = ''] = path.split('?');
  const q = new URLSearchParams(qs);
  for (const [m, re, h] of routes) {
    if (m !== method) continue;
    const match = p!.match(re);
    if (match) return structuredClone(h(match, q, body));
  }
  throw new ApiError(404, 'NOT_FOUND', `mock mode has no fixture for ${method} ${p}`);
}
