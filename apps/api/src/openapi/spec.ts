/**
 * OpenAPI 3.1 source of the API. This typed module is the single source: `npm run api:generate` renders it to
 * `apps/api/openapi.yaml` and to the typed clients (`packages/sdk/src/generated/api.ts`, `apps/dashboard/src/api/generated.ts`);
 * `npm run api:check` (in `npm run ci`) fails when a rendered file is stale, and `apps/api/test/openapi.test.ts` fails when an Express
 * route and this list disagree (method + path), when a schema `$ref` dangles, or when a POST that reads a body has no body schema.
 * Conventions: amounts are atomic decimal strings (`*Atomic`), ids are decimal (agentId) or 0x-hex (bytes32),
 * addresses are checksummed in responses, errors use the envelope `Error`.
 */

export type Schema = Record<string, unknown>;

// ------------------------------------------------------------------ schema helpers
export const ref = (name: string): Schema => ({ $ref: `#/components/schemas/${name}` });
const str = (description?: string): Schema => ({ type: 'string', ...(description ? { description } : {}) });
const pattern = (p: string, description?: string): Schema => ({
  type: 'string',
  pattern: p,
  ...(description ? { description } : {}),
});
export const atomic = pattern('^\\d{1,78}$', 'atomic units (tUSD8: 6 decimals) as a decimal string');
export const decimal = pattern('^\\d{1,78}$', 'uint256 as a decimal string');
export const address = pattern('^0x[0-9a-fA-F]{40}$', 'EVM address');
export const bytes32 = pattern('^0x[0-9a-fA-F]{64}$', '0x + 32 bytes hex');
export const hex = pattern('^0x[0-9a-fA-F]*$', '0x hex');
const dateTime: Schema = { type: 'string', format: 'date-time' };
const int: Schema = { type: 'integer' };
const bool: Schema = { type: 'boolean' };
const nullable = (s: Schema): Schema => ({ anyOf: [s, { type: 'null' }] });
const arr = (items: Schema, extra: Schema = {}): Schema => ({ type: 'array', items, ...extra });
const enm = (...values: string[]): Schema => ({ type: 'string', enum: values });
/** An object; `req` lists required keys; `open` allows extra keys (large report shapes). */
export function obj(props: Record<string, Schema>, req: string[] = [], open = false): Schema {
  return {
    type: 'object',
    properties: props,
    ...(req.length ? { required: req } : {}),
    additionalProperties: open,
  };
}
const anyObject: Schema = { type: 'object', additionalProperties: true };
const listOf = (item: Schema): Schema => obj({ data: arr(item), nextCursor: nullable(str()) }, ['data', 'nextCursor']);

const disputeProps: Record<string, Schema> = {
  paymentId: bytes32,
  requestId: bytes32,
  status: enm('open', 'resolved', 'resolved_timeout'),
  opener: address,
  openedBlock: decimal,
  disputeDeadline: nullable(dateTime),
  serviceId: nullable(bytes32),
  providerAgentId: nullable(decimal),
  consumerAgentId: nullable(decimal),
  payer: nullable(address),
  payTo: nullable(address),
  viaPolicy: bool,
  amountAtomic: nullable(atomic),
  payerShareBps: nullable(int),
  rulingHash: nullable(bytes32),
  resolvedBlock: nullable(decimal),
  statements: int,
};
const disputeRequired = ['paymentId', 'requestId', 'status', 'opener', 'statements'];

// ------------------------------------------------------------------ components
export const schemas: Record<string, Schema> = {
  Error: obj(
    {
      error: obj(
        {
          code: str('UPPER_SNAKE or a contract error name'),
          message: str(),
          details: anyObject,
          requestId: str(),
        },
        ['code', 'message', 'requestId'],
      ),
    },
    ['error'],
  ),
  Tx: obj({ to: address, data: hex, description: str() }, ['to', 'data']),
  X402PaymentRequirements: obj(
    {
      scheme: enm('exact'),
      network: str('CAIP-2, e.g. eip155:44005'),
      amount: atomic,
      asset: address,
      payTo: address,
      maxTimeoutSeconds: int,
      extra: obj(
        {
          name: str('token EIP-712 name'),
          version: str('token EIP-712 version'),
          paymentFlow: str(),
          serviceId: bytes32,
        },
        ['serviceId'],
        true,
      ),
    },
    ['scheme', 'network', 'amount', 'asset', 'payTo', 'maxTimeoutSeconds', 'extra'],
    true,
  ),
  X402PaymentPayload: obj(
    {
      x402Version: { type: 'integer', enum: [2] },
      resource: anyObject,
      accepted: ref('X402PaymentRequirements'),
      payload: obj(
        {
          signature: hex,
          authorization: obj(
            { from: address, to: address, value: atomic, validAfter: decimal, validBefore: decimal, nonce: bytes32 },
            ['from', 'to', 'value', 'validAfter', 'validBefore', 'nonce'],
          ),
        },
        ['signature', 'authorization'],
      ),
      extensions: anyObject,
    },
    ['x402Version', 'accepted', 'payload'],
    true,
  ),
  X402FacilitatorRequest: obj(
    {
      x402Version: { type: 'integer', enum: [2] },
      paymentPayload: ref('X402PaymentPayload'),
      paymentRequirements: ref('X402PaymentRequirements'),
    },
    ['x402Version', 'paymentPayload', 'paymentRequirements'],
    true,
  ),
  X402Settlement: obj(
    {
      success: bool,
      errorReason: str('x402 error code, or chainpe_service_unavailable; settlement_pending = sent, not confirmed yet'),
      errorMessage: str(),
      payer: address,
      transaction: str('transaction hash, empty when nothing was sent'),
      network: str('CAIP-2'),
      amount: atomic,
    },
    ['success', 'transaction', 'network'],
  ),
  Dispute: obj(disputeProps, disputeRequired),
  DisputeDocument: obj(
    {
      role: enm('reason', 'evidence', 'validation', 'statement', 'ruling'),
      side: enm('consumer', 'provider', 'validator', 'arbiter'),
      uri: nullable(str()),
      hash: bytes32,
      by: nullable(address),
      at: str(),
      response: nullable(int),
    },
    ['role', 'side', 'hash'],
  ),
  DisputeDetail: obj({ ...disputeProps, documents: arr(ref('DisputeDocument')) }, [...disputeRequired, 'documents']),
  TypedData: obj({ types: anyObject, primaryType: str(), domain: anyObject, message: anyObject }, [
    'types',
    'primaryType',
    'domain',
    'message',
  ]),
  PaymentIntent: obj(
    {
      requestId: bytes32,
      payerAgentId: decimal,
      payeeAgentId: decimal,
      serviceId: bytes32,
      payer: address,
      payTo: address,
      amount: atomic,
      mode: { anyOf: [{ type: 'integer', enum: [0, 1] }, enm('0', '1')], description: '0 DIRECT, 1 ESCROW' },
      validAfter: decimal,
      validBefore: decimal,
      salt: bytes32,
    },
    [
      'requestId',
      'payerAgentId',
      'payeeAgentId',
      'serviceId',
      'payer',
      'payTo',
      'amount',
      'mode',
      'validAfter',
      'validBefore',
      'salt',
    ],
  ),
  Check: obj({ name: str(), ok: bool, detail: str(), error: str('the contract error a failing check raises') }, [
    'name',
    'ok',
    'detail',
  ]),
  Agent: obj(
    {
      agentId: decimal,
      globalId: str(),
      owner: address,
      agentWallet: nullable(address),
      name: nullable(str()),
      description: nullable(str()),
      image: nullable(str()),
      capabilities: arr(str()),
      active: bool,
      registeredAt: nullable(dateTime),
      checks: anyObject,
      erc8004Canonical: bool,
      trust: nullable(anyObject),
    },
    ['agentId', 'owner'],
    true,
  ),
  Service: obj(
    {
      serviceId: bytes32,
      agentId: decimal,
      name: str(),
      category: nullable(str()),
      categoryHash: bytes32,
      payTo: address,
      token: address,
      priceAtomic: atomic,
      modes: arr(enm('direct', 'escrow')),
      validator: nullable(address),
      completionWindowS: int,
      reviewWindowS: int,
      endpoint: str(),
      active: bool,
    },
    ['serviceId', 'agentId', 'name', 'payTo', 'priceAtomic', 'modes', 'active'],
    true,
  ),
  ServiceListing: obj(
    {
      serviceId: bytes32,
      agentId: decimal,
      name: str(),
      title: nullable(str()),
      tags: arr(str(), { description: 'provider-written, e.g. team-run, demo-attacker (listed last)' }),
      availability24h: nullable({ type: 'number' }),
      priceAtomic: atomic,
      rank: { type: 'number' },
      rankFactors: anyObject,
    },
    ['serviceId', 'agentId', 'name', 'priceAtomic', 'rank'],
    true,
  ),
  Quote: obj(
    {
      amountAtomic: atomic,
      mode: enm('direct', 'escrow'),
      payTo: address,
      completionWindowS: int,
      reviewWindowS: int,
      validator: nullable(address),
    },
    ['amountAtomic', 'mode', 'payTo'],
    true,
  ),
  RequestCreated: obj(
    {
      requestId: bytes32,
      intentId: str(),
      paymentId: bytes32,
      target: address,
      quote: ref('Quote'),
      intent: ref('PaymentIntent'),
      viaPolicy: bool,
      sessionKey: address,
      spendDeadline: decimal,
      typedData: ref('TypedData'),
    },
    ['requestId', 'intentId', 'paymentId', 'target', 'quote', 'intent', 'viaPolicy', 'typedData'],
  ),
  Intent: obj(
    {
      intentId: str(),
      paymentId: bytes32,
      requestId: bytes32,
      target: address,
      viaPolicy: bool,
      sessionKey: nullable(address),
      spendDeadline: nullable(decimal),
      status: enm(
        'created',
        'awaiting_approval',
        'signed',
        'submitted',
        'included',
        'confirmed',
        'failed',
        'expired',
        'cancelled',
      ),
      intent: ref('PaymentIntent'),
      txHash: nullable(str()),
      explorerUrl: nullable(str()),
      submitAttempts: int,
      lastErrorCode: nullable(str()),
      lastError: nullable(str()),
      validBefore: dateTime,
      typedData: anyObject,
    },
    ['intentId', 'paymentId', 'requestId', 'target', 'viaPolicy', 'status', 'intent'],
  ),
  AuthorizeResult: obj(
    {
      status: str(),
      checks: arr(ref('Check')),
      reason: str(),
      reasonText: nullable(str()),
      tier: enm('normal', 'reduced', 'blocked'),
      typedData: anyObject,
    },
    ['status', 'checks'],
  ),
  Payment: obj(
    {
      paymentId: bytes32,
      requestId: bytes32,
      serviceId: bytes32,
      mode: enm('direct', 'escrow'),
      payer: address,
      payerAgentId: decimal,
      payeeAgentId: decimal,
      payTo: address,
      amountAtomic: atomic,
      refundedAtomic: atomic,
      display: str(),
      token: address,
      escrowStatus: nullable(str()),
      receiptStatus: nullable(str()),
      txHash: str(),
      blockNumber: nullable(int),
      blockTime: nullable(dateTime),
      finality: enm('included', 'confirmed', 'verified'),
      confirmations: nullable(int),
      explorerUrl: nullable(str()),
      relayer: nullable(address),
      verification: str(),
    },
    ['paymentId', 'requestId', 'mode', 'payer', 'amountAtomic', 'finality'],
  ),
  ServiceRequest: obj(
    {
      requestId: bytes32,
      paymentId: nullable(bytes32),
      serviceId: bytes32,
      providerAgentId: decimal,
      consumerAgentId: nullable(decimal),
      payer: nullable(address),
      /** intent.payerAgentId exactly ('0' included); with payer the request key */
      payerAgentId: decimal,
      mode: nullable(enm('direct', 'escrow')),
      status: str(),
      amountAtomic: nullable(atomic),
      inputHash: nullable(bytes32),
      evidence: nullable(anyObject),
      validationRequestHash: nullable(bytes32),
      deadlines: anyObject,
      outcome: nullable(str()),
      payerShareBps: nullable(int),
      feedbackEligible: bool,
      terminalAt: nullable(dateTime),
      viaPolicy: bool,
      sessionKey: nullable(address),
    },
    ['requestId', 'serviceId', 'status', 'viaPolicy'],
  ),
  ConsumerAction: obj(
    {
      kind: enm('consumerAction', 'relayed', 'tx'),
      action: enm('confirmEscrow', 'disputeEscrow', 'confirmDirect'),
      sessionKey: address,
      paymentId: bytes32,
      deadline: decimal,
      data: anyObject,
      typedData: ref('TypedData'),
      actionId: str(),
      status: enm('signed', 'submitted', 'included', 'failed'),
      txHash: nullable(str()),
      lastErrorCode: nullable(str()),
      requestId: bytes32,
      createdAt: dateTime,
      from: nullable(address),
      tx: ref('Tx'),
      reasonUri: str(),
      reasonHash: bytes32,
    },
    ['kind'],
  ),
  SessionConfig: obj(
    {
      agentId: decimal,
      maxPerTx: atomic,
      dailyCap: atomic,
      totalCap: atomic,
      approvalThreshold: atomic,
      validAfter: decimal,
      expiry: decimal,
      minTrustScore: decimal,
      minConfidence: decimal,
      maxScoreAge: decimal,
      blockedRiskFlags: decimal,
      fullTrustScore: decimal,
      reducedMaxPerTx: atomic,
      approvalBelowScore: decimal,
      approvalBelowConfidence: decimal,
      recipientAllowlistOnly: bool,
      categoryAllowlistOnly: bool,
      escrowOnly: bool,
    },
    [],
  ),
  Session: obj(
    {
      sessionKey: address,
      owner: address,
      agentId: decimal,
      config: ref('SessionConfig'),
      spentTotalAtomic: atomic,
      remaining: obj({ dailyAtomic: atomic, totalAtomic: atomic }, ['dailyAtomic', 'totalAtomic']),
      ownerBalanceAtomic: atomic,
      active: bool,
      frozen: bool,
      expired: bool,
      label: nullable(str()),
      recipients: arr(decimal),
      categories: arr(bytes32),
      createdBlock: int,
      updatedBlock: int,
      finality: str(),
    },
    ['sessionKey', 'owner', 'agentId', 'config', 'remaining', 'active', 'frozen'],
  ),
  PolicyEvaluation: obj(
    {
      ok: bool,
      reason: nullable(str()),
      reasonText: nullable(str()),
      needsOwnerApproval: bool,
      tier: enm('normal', 'reduced', 'blocked'),
      checks: arr(ref('Check')),
      offchainReason: nullable(str()),
      parity: bool,
      paused: bool,
      session: nullable(anyObject),
    },
    ['ok', 'reason', 'needsOwnerApproval', 'tier', 'checks', 'parity'],
  ),
  PolicyDecision: obj(
    {
      available: bool,
      reason: nullable(str()),
      detail: str(),
      ok: bool,
      tier: enm('normal', 'reduced', 'blocked'),
      needsOwnerApproval: bool,
      reasonText: nullable(str()),
      checks: arr(ref('Check')),
      serviceId: nullable(bytes32),
      mode: enm('direct', 'escrow'),
    },
    ['available'],
  ),
  Approval: obj(
    {
      intentId: str(),
      paymentId: bytes32,
      requestId: bytes32,
      sessionKey: address,
      amountAtomic: atomic,
      payeeAgentId: decimal,
      payeeName: nullable(str()),
      serviceId: bytes32,
      mode: enm('direct', 'escrow'),
      trust: anyObject,
      validBefore: dateTime,
      createdAt: dateTime,
      typedData: obj({ spend: ref('TypedData'), ownerApproval: ref('TypedData') }, ['spend', 'ownerApproval']),
    },
    ['intentId', 'paymentId', 'sessionKey', 'amountAtomic', 'payeeAgentId', 'typedData'],
  ),
  TrustReport: obj(
    {
      agentId: decimal,
      score: int,
      confidence: int,
      band: str(),
      modelVersion: int,
      components: anyObject,
      flags: arr(anyObject),
      topFactors: arr(anyObject),
      explanation: str(),
      computedAt: dateTime,
      policyDecision: nullable(ref('PolicyDecision')),
    },
    ['agentId', 'score', 'confidence', 'band', 'modelVersion'],
    true,
  ),
  TrustScore: obj(
    {
      agentId: decimal,
      score: int,
      confidence: int,
      band: str(),
      confidenceBand: str(),
      flags: arr(anyObject),
      riskFlagsMask: int,
      modelVersion: int,
      computedAt: dateTime,
      inputBlock: int,
      evidenceRoot: bytes32,
      onchain: nullable(anyObject),
      /** the explanation is public chain data, so it is served without auth */
      components: anyObject,
      contributions: anyObject,
      componentSentences: anyObject,
      topFactors: arr(anyObject),
      explanation: str(),
      /** the unfiltered ERC-8004 feedback average (every non-revoked entry, no eligibility or Sybil filtering), for the side-by-side */
      erc8004Raw: obj({ average: nullable(str()), count: int }, ['average', 'count']),
    },
    [
      'agentId',
      'score',
      'confidence',
      'band',
      'modelVersion',
      'computedAt',
      'onchain',
      'componentSentences',
      'erc8004Raw',
    ],
    true,
  ),
  Feedback: obj(
    {
      client: address,
      feedbackIndex: decimal,
      value: str(),
      valueDecimals: int,
      tag1: nullable(str()),
      tag2: nullable(str()),
      requestId: nullable(bytes32),
      feedbackUri: nullable(str()),
      feedbackHash: nullable(bytes32),
      revoked: bool,
      counted: bool,
      rejectionReason: nullable(str()),
      blockTime: nullable(dateTime),
      txHash: str(),
      responses: arr(anyObject),
    },
    ['client', 'feedbackIndex', 'value', 'counted'],
  ),
  ReputationSummary: obj(
    {
      agentId: decimal,
      total: int,
      counted: int,
      rejected: anyObject,
      meanValue: nullable({ type: 'number' }),
      lastFeedbackAt: nullable(dateTime),
      histogram: arr(int, { minItems: 5, maxItems: 5 }),
      byCategory: anyObject,
      onchain: nullable(anyObject),
    },
    ['agentId', 'total', 'counted', 'histogram'],
  ),
  Counterparty: obj(
    {
      counterpartyAgentId: decimal,
      role: enm('provider', 'consumer'),
      jobsTotal: int,
      jobsSuccess: int,
      jobsFailed: int,
      amountTotalAtomic: atomic,
      firstAt: nullable(dateTime),
      lastAt: nullable(dateTime),
      sameCluster: bool,
      feedbackGivenAvg: nullable(str()),
      /** the counterparty's current trust score and band (null = not scored yet) */
      score: nullable(int),
      band: nullable(enm('normal', 'moderate', 'low', 'restricted')),
    },
    ['counterpartyAgentId', 'role', 'jobsTotal', 'jobsSuccess', 'jobsFailed', 'amountTotalAtomic', 'sameCluster'],
  ),
};

// ------------------------------------------------------------------ operations
export type Method = 'get' | 'post' | 'patch' | 'delete';
export type Auth = 'public' | 'session' | 'apiKey' | 'any';

export interface Param {
  name: string;
  schema: Schema;
  required?: boolean;
  description?: string;
}

export interface Operation {
  method: Method;
  path: string;
  operationId: string;
  summary: string;
  auth: Auth;
  scope?: string;
  path_params?: Param[];
  query?: Param[];
  body?: Schema;
  /** status → schema (2xx); errors use the Error envelope */
  responses: Record<string, Schema>;
}

const p = (name: string, schema: Schema = str()): Param => ({ name, schema, required: true });
const q = (name: string, schema: Schema = str(), description?: string): Param => ({
  name,
  schema,
  ...(description ? { description } : {}),
});
const page = [
  q('limit', pattern('^\\d{1,3}$'), '1..100, default 20'),
  q('cursor', str(), 'opaque cursor from nextCursor'),
];
const agentId = p('agentId', decimal);
/** a requestId is unique per (payer, payerAgentId); without these the row this API quoted wins, else REQUEST_AMBIGUOUS (409) */
const requestKey = [
  q('payer', address, 'the payer of the request (request key)'),
  q('payerAgentId', decimal, 'the payer agent id of the request (request key)'),
];
const ok = (s: Schema) => ({ '200': s });
const consumerSig = { sessionSignature: hex, deadline: decimal };

export const operations: Operation[] = [
  // auth
  {
    method: 'post',
    path: '/auth/nonce',
    operationId: 'authNonce',
    summary: 'SIWE nonce + EIP-4361 message (10-minute expiry)',
    auth: 'public',
    body: obj({ address }, ['address']),
    responses: ok(obj({ nonce: str(), message: str() }, ['nonce', 'message'])),
  },
  {
    method: 'post',
    path: '/auth/verify',
    operationId: 'authVerify',
    summary: 'Verify the signed SIWE message; sets cp_session',
    auth: 'public',
    body: obj({ message: str(), signature: hex }, ['message', 'signature']),
    responses: ok(obj({ user: obj({ id: str(), address }, ['id', 'address']) }, ['user'])),
  },
  {
    method: 'post',
    path: '/auth/logout',
    operationId: 'authLogout',
    summary: 'Revoke the session',
    auth: 'session',
    responses: { '204': {} },
  },
  {
    method: 'get',
    path: '/me',
    operationId: 'me',
    summary: 'Current user and owned agents',
    auth: 'session',
    responses: ok(obj({ user: anyObject, agents: arr(anyObject) }, ['user', 'agents'])),
  },
  {
    method: 'post',
    path: '/keys',
    operationId: 'createKey',
    summary: 'Create a scoped API key (shown once)',
    auth: 'session',
    body: obj(
      {
        name: str(),
        agentId: decimal,
        scopes: arr(enm('read', 'intents:write', 'evidence:write', 'services:write'), { minItems: 1 }),
      },
      ['name', 'scopes'],
    ),
    responses: {
      '201': obj({ id: str(), key: str(), prefix: str(), scopes: arr(str()) }, ['id', 'key', 'prefix', 'scopes'], true),
    },
  },
  {
    method: 'get',
    path: '/keys',
    operationId: 'listKeys',
    summary: 'List API keys (no secrets)',
    auth: 'session',
    responses: ok(obj({ data: arr(anyObject) }, ['data'])),
  },
  {
    method: 'delete',
    path: '/keys/{id}',
    operationId: 'revokeKey',
    summary: 'Revoke an API key (immediate)',
    auth: 'session',
    path_params: [p('id')],
    responses: { '204': {} },
  },
  // agents
  {
    method: 'post',
    path: '/agents/registration-file',
    operationId: 'registrationFile',
    summary: 'Validate + store an agent registration JSON; returns uri, hash, dataUri for register(agentURI)',
    auth: 'any',
    scope: 'services:write',
    body: anyObject,
    responses: { '201': obj({ uri: str(), hash: bytes32, dataUri: str() }, ['uri', 'hash'], true) },
  },
  {
    method: 'post',
    path: '/agents/{agentId}/claim',
    operationId: 'claimAgent',
    summary: 'Link an indexed agent to the user (owner only)',
    auth: 'session',
    path_params: [agentId],
    responses: ok(anyObject),
  },
  {
    method: 'get',
    path: '/agents/{agentId}',
    operationId: 'getAgent',
    summary: 'Agent profile',
    auth: 'public',
    path_params: [agentId],
    responses: ok(ref('Agent')),
  },
  {
    method: 'patch',
    path: '/agents/{agentId}',
    operationId: 'patchAgent',
    summary: 'Off-chain display fields (owner only)',
    auth: 'session',
    path_params: [agentId],
    body: obj({ displayName: str(), tags: arr(str(), { maxItems: 16 }) }),
    responses: ok(ref('Agent')),
  },
  {
    method: 'get',
    path: '/agents/{agentId}/inspect',
    operationId: 'inspectAgent',
    summary: 'Identity + services + reputation + trust + checks',
    auth: 'public',
    path_params: [agentId],
    responses: ok(
      obj(
        {
          agent: ref('Agent'),
          services: arr(anyObject),
          reputation: anyObject,
          jobs: anyObject,
          trust: nullable(anyObject),
          flags: arr(anyObject),
          checks: anyObject,
        },
        ['agent', 'services'],
        true,
      ),
    ),
  },
  {
    method: 'get',
    path: '/agents',
    operationId: 'listAgents',
    summary:
      'List / search agents. On a shared identity registry (/network identityShared) only agents with a ChainPe service or payment, unless owner is given',
    auth: 'public',
    query: [
      q('q'),
      q('capability'),
      q('active', enm('true', 'false')),
      q('owner', address),
      q('minScore', pattern('^\\d{1,3}$')),
      q('minConfidence', pattern('^\\d{1,3}$')),
      q('sort', enm('score', 'recent', 'jobs')),
      ...page,
    ],
    responses: ok(listOf(ref('Agent'))),
  },
  // reputation + counterparties
  {
    method: 'get',
    path: '/agents/{agentId}/feedback',
    operationId: 'listFeedback',
    summary: 'Feedback entries with counted / rejectionReason / responses',
    auth: 'public',
    path_params: [agentId],
    query: [q('counted', enm('true', 'false')), q('tag1'), ...page],
    responses: ok(
      obj({ agentId: decimal, data: arr(ref('Feedback')), nextCursor: nullable(str()) }, [
        'agentId',
        'data',
        'nextCursor',
      ]),
    ),
  },
  {
    method: 'get',
    path: '/agents/{agentId}/reputation',
    operationId: 'reputationSummary',
    summary: 'Counts, decay-weighted mean, histogram, per category, on-chain getSummary cross-check',
    auth: 'public',
    path_params: [agentId],
    responses: ok(ref('ReputationSummary')),
  },
  {
    method: 'get',
    path: '/agents/{agentId}/counterparties',
    operationId: 'listCounterparties',
    summary: 'Pair stats per counterparty and role (risk screen)',
    auth: 'public',
    path_params: [agentId],
    query: [q('role', enm('provider', 'consumer')), q('limit', pattern('^\\d{1,3}$'))],
    responses: ok(obj({ agentId: decimal, data: arr(ref('Counterparty')) }, ['agentId', 'data'])),
  },
  {
    method: 'post',
    path: '/reputation/feedback/prepare',
    operationId: 'prepareFeedback',
    summary: 'Eligibility check + feedback file + giveFeedback call data (vault payments: from the paying session key)',
    auth: 'any',
    body: obj(
      {
        requestId: bytes32,
        payer: address,
        payerAgentId: decimal,
        value: { type: 'integer', minimum: 0, maximum: 100 },
        comment: str(),
      },
      ['requestId', 'value'],
    ),
    responses: ok(
      obj({ feedbackUri: str(), feedbackHash: bytes32, schemaValid: bool, client: address, call: ref('Tx') }, [
        'feedbackUri',
        'feedbackHash',
        'client',
        'call',
      ]),
    ),
  },
  // services
  {
    method: 'post',
    path: '/services/metadata',
    operationId: 'uploadServiceMetadata',
    summary: 'Validate + store service metadata JSON',
    auth: 'any',
    scope: 'services:write',
    body: anyObject,
    responses: { '201': obj({ uri: str(), hash: bytes32 }, ['uri', 'hash']) },
  },
  {
    method: 'get',
    path: '/services/{serviceId}',
    operationId: 'getService',
    summary: 'Service + provider summary',
    auth: 'public',
    path_params: [p('serviceId', bytes32)],
    responses: ok(ref('Service')),
  },
  {
    method: 'get',
    path: '/services',
    operationId: 'discoverServices',
    summary: 'Ranked discovery (FTS + filters + ranking)',
    auth: 'public',
    query: [
      q('q'),
      q('category'),
      q('maxPriceAtomic', atomic),
      q('mode', enm('direct', 'escrow')),
      q('minScore', pattern('^\\d{1,3}$')),
      q('minConfidence', pattern('^\\d{1,3}$')),
      q('validator', str('an address or "any"')),
      q('available', enm('true', 'false')),
      q('includeCritical', enm('true', 'false')),
      q('includeUnverified', enm('true', 'false')),
      q('sort', enm('rank', 'price', 'score', 'recent')),
      ...page,
    ],
    responses: ok(listOf(ref('ServiceListing'))),
  },
  {
    method: 'post',
    path: '/services/{serviceId}/requests',
    operationId: 'requestService',
    summary:
      'Quote + unsigned intent + EIP-712 typed data (EIP-3009 for EOA payers, Spend for the PaymentPolicy vault)',
    auth: 'any',
    scope: 'intents:write',
    path_params: [p('serviceId', bytes32)],
    body: obj(
      {
        consumerAgentId: decimal,
        payer: address,
        inputHash: bytes32,
        mode: enm('direct', 'escrow'),
        clientNonce: bytes32,
        sessionKey: {
          ...address,
          description: 'PaymentPolicy payments (payer = the vault): the session key that signs Spend',
        },
      },
      ['payer', 'inputHash', 'clientNonce'],
    ),
    responses: { '201': ref('RequestCreated') },
  },
  // requests
  {
    method: 'get',
    path: '/requests/{requestId}',
    operationId: 'getRequest',
    summary: 'ServiceRequest status, deadlines, evidence',
    auth: 'public',
    path_params: [p('requestId', bytes32)],
    query: requestKey,
    responses: ok(ref('ServiceRequest')),
  },
  {
    method: 'post',
    path: '/requests/{requestId}/confirm',
    operationId: 'confirmRequest',
    summary:
      'EOA payers: unsigned confirm tx. Vault payments: ConsumerAction typed data, then (signed) the relayed action',
    auth: 'any',
    path_params: [p('requestId', bytes32)],
    query: requestKey,
    body: obj({ ...consumerSig, outcome: enm('satisfied', 'unsatisfied') }),
    responses: { '200': ref('ConsumerAction'), '202': ref('ConsumerAction') },
  },
  {
    method: 'post',
    path: '/requests/{requestId}/dispute',
    operationId: 'disputeRequest',
    summary:
      'Store the reason file; unsigned dispute tx (EOA) or ConsumerAction typed data / relayed disputeEscrow (vault)',
    auth: 'any',
    path_params: [p('requestId', bytes32)],
    query: requestKey,
    body: obj(
      {
        reasonCode: enm('NOT_DELIVERED', 'WRONG_OUTPUT', 'HASH_MISMATCH', 'LOW_QUALITY', 'OTHER'),
        reasonText: str(),
        evidenceHash: bytes32,
        ...consumerSig,
      },
      ['reasonCode', 'reasonText'],
    ),
    responses: { '200': ref('ConsumerAction'), '202': ref('ConsumerAction') },
  },
  {
    method: 'get',
    path: '/requests/{requestId}/actions',
    operationId: 'listRequestActions',
    summary: 'Session-signed consumer actions of a vault request and their relay status',
    auth: 'public',
    path_params: [p('requestId', bytes32)],
    query: requestKey,
    responses: ok(obj({ requestId: bytes32, data: arr(ref('ConsumerAction')) }, ['requestId', 'data'])),
  },
  // disputes (dispute desk)
  {
    method: 'get',
    path: '/disputes',
    operationId: 'listDisputes',
    summary: 'Disputes, newest first (status filter, default open)',
    auth: 'public',
    query: [q('status', enm('open', 'resolved', 'resolved_timeout', 'all')), ...page],
    responses: ok(listOf(ref('Dispute'))),
  },
  {
    method: 'get',
    path: '/disputes/{paymentId}',
    operationId: 'getDispute',
    summary: 'One dispute (by paymentId or requestId) with every document the arbiter reads and its hash',
    auth: 'public',
    path_params: [p('paymentId', bytes32)],
    responses: ok(ref('DisputeDetail')),
  },
  {
    method: 'post',
    path: '/disputes/{paymentId}/evidence',
    operationId: 'addDisputeEvidence',
    summary: 'A party (consumer or provider side) adds a statement while the dispute is open',
    auth: 'any',
    scope: 'evidence:write',
    path_params: [p('paymentId', bytes32)],
    body: obj({ document: anyObject, note: str() }, ['document']),
    responses: {
      '201': obj({ paymentId: bytes32, side: enm('consumer', 'provider'), hash: bytes32, uri: str() }, [
        'paymentId',
        'side',
        'hash',
        'uri',
      ]),
    },
  },
  {
    method: 'post',
    path: '/disputes/{paymentId}/ruling',
    operationId: 'storeRuling',
    summary:
      'The arbiter (ARBITER_ROLE on-chain) stores the ruling document → rulingHash + the unsigned resolveDispute tx',
    auth: 'any',
    scope: 'evidence:write',
    path_params: [p('paymentId', bytes32)],
    body: obj(
      {
        payerShareBps: { type: 'integer', minimum: 0, maximum: 10000 },
        note: str(),
        checklist: obj(
          {
            delivered: enm('yes', 'no', 'unclear'),
            matchesDescription: enm('yes', 'no', 'unclear'),
            validatorReport: enm('pass', 'fail', 'none'),
          },
          ['delivered', 'matchesDescription', 'validatorReport'],
        ),
        documents: arr(obj({ role: str(), hash: bytes32, hashOk: bool }, ['role', 'hash', 'hashOk'])),
      },
      ['payerShareBps', 'note'],
    ),
    responses: {
      '201': obj({ paymentId: bytes32, payerShareBps: int, rulingHash: bytes32, rulingUri: str(), tx: ref('Tx') }, [
        'paymentId',
        'payerShareBps',
        'rulingHash',
        'rulingUri',
        'tx',
      ]),
    },
  },
  // evidence
  {
    method: 'post',
    path: '/evidence',
    operationId: 'uploadEvidence',
    summary: 'Upload a JSON document (≤ 256 KB), content-addressed by keccak256',
    auth: 'any',
    scope: 'evidence:write',
    body: anyObject,
    responses: { '201': obj({ uri: str(), hash: bytes32 }, ['uri', 'hash']) },
  },
  {
    method: 'get',
    path: '/evidence/{hash}',
    operationId: 'getEvidence',
    summary: 'Raw JSON (application/json, nosniff)',
    auth: 'public',
    path_params: [p('hash', bytes32)],
    responses: ok(anyObject),
  },
  // payments
  {
    method: 'post',
    path: '/payments/intents',
    operationId: 'createIntent',
    summary: 'Create (or return) the payment intent of a request',
    auth: 'any',
    scope: 'intents:write',
    body: obj({ requestId: bytes32, viaPolicy: bool, sessionKey: address }, ['requestId']),
    responses: { '200': ref('Intent'), '201': ref('Intent') },
  },
  {
    method: 'post',
    path: '/payments/intents/{intentId}/authorize',
    operationId: 'authorizeIntent',
    summary:
      'EIP-3009 signature, or the session key Spend (+ the owner OwnerApproval); previewPay; signed | awaiting_approval',
    auth: 'any',
    scope: 'intents:write',
    path_params: [p('intentId')],
    body: obj({ tokenSignature: hex, sessionSignature: hex, ownerSignature: hex }),
    responses: ok(ref('AuthorizeResult')),
  },
  {
    method: 'post',
    path: '/payments/intents/{intentId}/submit',
    operationId: 'submitIntent',
    summary: 'Hand a signed intent to the relayer (202)',
    auth: 'any',
    scope: 'intents:write',
    path_params: [p('intentId')],
    responses: { '202': obj({ status: str(), txHash: nullable(str()) }, ['status']) },
  },
  {
    method: 'get',
    path: '/payments/intents/{intentId}',
    operationId: 'getIntent',
    summary: 'Intent status incl. lastErrorCode (vault intents: Spend + OwnerApproval typed data)',
    auth: 'any',
    path_params: [p('intentId')],
    responses: ok(ref('Intent')),
  },
  {
    method: 'delete',
    path: '/payments/intents/{intentId}',
    operationId: 'cancelIntent',
    summary: 'Cancel before submission (+ CancelAuthorization typed data)',
    auth: 'any',
    scope: 'intents:write',
    path_params: [p('intentId')],
    responses: ok(obj({ status: str(), cancelAuthorization: nullable(anyObject) }, ['status'])),
  },
  {
    method: 'get',
    path: '/payments/{paymentId}',
    operationId: 'getPayment',
    summary: 'Payment status (on-chain receipt, finality, explorer URL)',
    auth: 'public',
    path_params: [p('paymentId', bytes32)],
    responses: ok(ref('Payment')),
  },
  {
    method: 'get',
    path: '/payments/{paymentId}/verify',
    operationId: 'verifyPayment',
    summary: 'Re-read the chain and compare field by field',
    auth: 'public',
    path_params: [p('paymentId', bytes32)],
    responses: ok(
      obj(
        { paymentId: bytes32, match: bool, fields: anyObject, finality: str(), confirmations: nullable(int) },
        ['paymentId', 'match', 'fields'],
        true,
      ),
    ),
  },
  {
    method: 'get',
    path: '/payments',
    operationId: 'listPayments',
    summary: 'Payment history',
    auth: 'public',
    query: [
      q('agentId', decimal),
      q('role', enm('payer', 'payee')),
      q('status'),
      q('from', dateTime),
      q('to', dateTime),
      ...page,
    ],
    responses: ok(listOf(ref('Payment'))),
  },
  // trust
  {
    method: 'get',
    path: '/trust/{agentId}',
    operationId: 'getTrust',
    summary:
      'Score, confidence, band, flags with sentences, component sentences + factors, raw ERC-8004 average, on-chain commitment (public)',
    auth: 'public',
    path_params: [agentId],
    query: [q('maxAge', pattern('^\\d{1,10}$'), 'freshness window in seconds (default 86400)')],
    responses: ok(ref('TrustScore')),
  },
  {
    method: 'get',
    path: '/trust/{agentId}/confidence',
    operationId: 'getTrustConfidence',
    summary: 'Confidence, band, evidence counts, age',
    auth: 'public',
    path_params: [agentId],
    responses: ok(anyObject),
  },
  {
    method: 'get',
    path: '/trust/{agentId}/flags',
    operationId: 'getTrustFlags',
    summary: 'Active risk flags with sentences + evidence',
    auth: 'public',
    path_params: [agentId],
    responses: ok(obj({ agentId: decimal, data: arr(anyObject) }, ['agentId', 'data'])),
  },
  {
    method: 'get',
    path: '/trust/{agentId}/history',
    operationId: 'getTrustHistory',
    summary: 'Score history points (from, to, limit)',
    auth: 'public',
    path_params: [agentId],
    query: [q('from', dateTime), q('to', dateTime), q('limit', pattern('^\\d{1,4}$'))],
    responses: ok(obj({ agentId: decimal, data: arr(anyObject) }, ['agentId', 'data'])),
  },
  {
    method: 'get',
    path: '/trust/{agentId}/evidence',
    operationId: 'getTrustEvidence',
    summary: 'Merkle leaves + proofs of the committed (else latest) computation, recomputed from the indexer DB',
    auth: 'public',
    path_params: [agentId],
    responses: ok(anyObject),
  },
  {
    method: 'post',
    path: '/trust/{agentId}/evaluate',
    operationId: 'evaluateTrust',
    summary: 'Full TrustReport + policyDecision (previewPay of your session for this payment)',
    auth: 'any',
    path_params: [agentId],
    body: obj({
      forPayment: obj(
        { amountAtomic: atomic, sessionKey: address, serviceId: bytes32, mode: enm('direct', 'escrow') },
        ['amountAtomic'],
      ),
    }),
    responses: ok(ref('TrustReport')),
  },
  {
    method: 'post',
    path: '/trust/{agentId}/appeals',
    operationId: 'appealTrustFlag',
    summary: 'Appeal a flag (owner); recorded for admin review',
    auth: 'session',
    path_params: [agentId],
    body: obj({ flagId: pattern('^\\d{1,18}$'), text: str() }, ['flagId', 'text']),
    responses: {
      '201': obj({ appealId: str(), agentId: decimal, flagId: str(), code: str(), status: str() }, [
        'appealId',
        'status',
      ]),
    },
  },
  {
    method: 'get',
    path: '/trust/models/{version}',
    operationId: 'getTrustModel',
    summary: 'Model spec JSON + specHash (+ on-chain registration)',
    auth: 'public',
    path_params: [p('version', pattern('^\\d{1,5}$'))],
    responses: ok(anyObject),
  },
  // policies
  {
    method: 'post',
    path: '/policies/sessions/prepare',
    operationId: 'prepareSession',
    summary:
      'Validated SessionConfig (preset standard|strict|custom) + unsigned createSession (+ allowlist) txs for the owner',
    auth: 'any',
    body: obj(
      {
        agentId: decimal,
        sessionKey: address,
        preset: enm('standard', 'strict', 'custom'),
        config: ref('SessionConfig'),
        recipients: arr(decimal),
        categories: arr(str('a category slug or its keccak256 hash')),
      },
      ['agentId', 'sessionKey', 'config'],
    ),
    responses: ok(
      obj({ preset: str(), config: ref('SessionConfig'), from: address, tx: ref('Tx'), txs: arr(ref('Tx')) }, [
        'config',
        'tx',
        'txs',
      ]),
    ),
  },
  {
    method: 'post',
    path: '/policies/sessions/{sessionKey}/update/prepare',
    operationId: 'prepareSessionUpdate',
    summary: 'Unsigned updateSession / setRecipients / setCategories txs (owner only)',
    auth: 'any',
    path_params: [p('sessionKey', address)],
    body: obj({
      config: ref('SessionConfig'),
      recipients: obj({ agentIds: arr(decimal), allowed: bool }, ['agentIds', 'allowed']),
      categories: obj({ values: arr(str()), allowed: bool }, ['values', 'allowed']),
    }),
    responses: ok(obj({ from: address, config: nullable(ref('SessionConfig')), txs: arr(ref('Tx')) }, ['txs'])),
  },
  {
    method: 'get',
    path: '/policies/sessions',
    operationId: 'listSessions',
    summary: "The owner's sessions (indexed) with live remaining daily/total caps and the vault balance",
    auth: 'any',
    responses: ok(
      obj({ owner: address, balanceAtomic: atomic, frozen: bool, data: arr(ref('Session')) }, [
        'owner',
        'balanceAtomic',
        'frozen',
        'data',
      ]),
    ),
  },
  {
    method: 'get',
    path: '/policies/sessions/{sessionKey}',
    operationId: 'getSession',
    summary: 'One session',
    auth: 'any',
    path_params: [p('sessionKey', address)],
    responses: ok(ref('Session')),
  },
  {
    method: 'post',
    path: '/policies/evaluate',
    operationId: 'evaluatePolicy',
    summary: 'previewPay on chain + the off-chain explanation (checks in the contract order, parity flag)',
    auth: 'any',
    body: obj({ sessionKey: address, intent: ref('PaymentIntent') }, ['sessionKey', 'intent']),
    responses: ok(ref('PolicyEvaluation')),
  },
  {
    method: 'get',
    path: '/policies/approvals',
    operationId: 'listApprovals',
    summary: 'Payments waiting for the owner (intents in awaiting_approval) with the OwnerApproval typed data',
    auth: 'any',
    responses: ok(obj({ data: arr(ref('Approval')) }, ['data'])),
  },
  // x402 v2 facilitator
  {
    method: 'get',
    path: '/x402/supported',
    operationId: 'x402Supported',
    summary:
      'x402 v2 kinds this facilitator settles (scheme exact, EIP-3009, this network) and the relayer address. All /x402 routes: 503 X402_DISABLED unless X402_ENABLED=1',
    auth: 'public',
    responses: ok(
      obj(
        {
          kinds: arr(obj({ x402Version: int, scheme: str(), network: str() }, ['x402Version', 'scheme', 'network'])),
          extensions: arr(str()),
          signers: anyObject,
        },
        ['kinds', 'extensions', 'signers'],
      ),
    ),
  },
  {
    method: 'get',
    path: '/x402/resources',
    operationId: 'x402Resources',
    summary:
      'Discovery: active listed services that accept direct payments, as x402 v2 resources with their requirements',
    auth: 'public',
    query: [
      q('type', str(), 'only "http" has results'),
      q('scheme', str(), 'only "exact" has results'),
      q('network', str(), 'CAIP-2'),
      q('payTo', address),
      q('limit', pattern('^\\d{1,3}$'), '1..100, default 20'),
      q('offset', pattern('^\\d{1,7}$')),
    ],
    responses: ok(
      obj(
        {
          x402Version: int,
          items: arr(
            obj(
              {
                resource: str('the endpoint URL'),
                type: str(),
                x402Version: int,
                accepts: arr(ref('X402PaymentRequirements')),
                lastUpdated: dateTime,
                metadata: obj({ serviceId: bytes32, agentId: decimal, name: str(), category: nullable(str()) }, [
                  'serviceId',
                  'agentId',
                  'name',
                ]),
              },
              ['resource', 'type', 'x402Version', 'accepts', 'lastUpdated'],
            ),
          ),
          pagination: obj({ limit: int, offset: int, total: int }, ['limit', 'offset', 'total']),
        },
        ['x402Version', 'items', 'pagination'],
      ),
    ),
  },
  {
    method: 'post',
    path: '/x402/verify',
    operationId: 'x402Verify',
    summary:
      'Check an x402 v2 payment against the chain; writes and sends nothing. An invalid payment is 200 { isValid: false }',
    auth: 'public',
    body: ref('X402FacilitatorRequest'),
    responses: ok(obj({ isValid: bool, invalidReason: str(), invalidMessage: str(), payer: address }, ['isValid'])),
  },
  {
    method: 'post',
    path: '/x402/settle',
    operationId: 'x402Settle',
    summary:
      'Settle an x402 v2 payment: the relayer submits transferWithAuthorization once per (from, nonce); success only after the confirmations. Idempotent. A refused payment is 200 { success: false, errorReason }',
    auth: 'public',
    body: ref('X402FacilitatorRequest'),
    responses: ok(ref('X402Settlement')),
  },
  // network + health
  {
    method: 'get',
    path: '/network',
    operationId: 'network',
    summary:
      'Active NetworkConfig: chain, RPC, explorer, faucet, token, contracts, erc8004Canonical, identityShared (true: the identity registry is the one already on Aevum, not deployed by ChainPe), verified (contract name → explorer URL of the verified source, from the deployment file; absent = not recorded)',
    auth: 'public',
    responses: ok(anyObject),
  },
  {
    method: 'get',
    path: '/stats',
    operationId: 'stats',
    summary:
      'Public landing numbers: confirmed payments, volume (atomic tUSD8), payer addresses, agents, active listed services (valid metadata, as the market shows), trust scores committed on-chain, head block and indexer lag; the 5 latest confirmed payments. Cached 30 s',
    auth: 'public',
    responses: ok(anyObject),
  },
  {
    method: 'get',
    path: '/health',
    operationId: 'health',
    summary: 'db, rpc, indexer lag, relayer',
    auth: 'public',
    responses: ok(anyObject),
  },
];

export const info = {
  title: 'ChainPe on QDay Aevum API',
  version: '0.5.0',
  description:
    'REST API of ChainPe on QDay Aevum testnet (chain 44005, tUSD8). Generated from apps/api/src/openapi/spec.ts (npm run api:generate); do not edit by hand. WebSocket: /v1/ws: subscribe to agent:{id}, trust:{id}, payment:{id}, request:{id}, approvals (session), ranking, ranking:{category}; events payment.status, request.status, trust.updated, approval.requested, ranking.changed ({ category, serviceId, agentId, oldRank, newRank }, 1-based positions in the category default listing).',
};
