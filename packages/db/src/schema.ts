/**
 * PostgreSQL 16 schema, drizzle-orm. Source of truth for `drizzle-kit generate` (packages/db/drizzle/).
 *
 * Conventions: money and agentIds are numeric(78,0) mapped to bigint; addresses use the domain
 * `evm_address` (citext, lower-case 0x + 40 hex), bytes32 values the domain `bytes32`; both domains and the citext extension are
 * created by the hand-written first migration (drizzle/0000_extensions.sql). Chain-derived rows carry provenance columns.
 *
 * Chain-derived projection tables have no foreign keys to each other or to API-created rows: the indexer deletes and rebuilds them
 * from `indexed_events` after a reorg, and the nightly integrity checks cover the relationships.
 * Off-chain tables (users, sessions, api_keys, ...) keep their foreign keys.
 */
import { sql } from 'drizzle-orm';
import {
  bigint,
  bigserial,
  boolean,
  check,
  customType,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

// ------------------------------------------------------------------ types

/** `evm_address` domain: citext, CHECK lower-case `^0x[0-9a-f]{40}$`. */
export const evmAddress = customType<{ data: string; driverData: string }>({ dataType: () => 'evm_address' });
/** `bytes32` domain: text, CHECK `^0x[0-9a-f]{64}$`. */
export const bytes32 = customType<{ data: string; driverData: string }>({ dataType: () => 'bytes32' });
export const tsvector = customType<{ data: string }>({ dataType: () => 'tsvector' });
export const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => 'bytea' });

/** numeric(78,0) ↔ bigint (atomic units, uint256). */
const u256 = (name: string) => numeric(name, { precision: 78, scale: 0, mode: 'bigint' });
const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });
const blockNo = (name: string) => bigint(name, { mode: 'number' });

export const finality = pgEnum('finality', ['included', 'confirmed', 'verified']);
export const paymentMode = pgEnum('payment_mode', ['direct', 'escrow']);
export const intentStatus = pgEnum('intent_status', [
  'created',
  'awaiting_approval',
  'signed',
  'submitted',
  'included',
  'confirmed',
  'failed',
  'expired',
  'cancelled',
]);
export const requestStatus = pgEnum('request_status', [
  'quoted',
  'paying',
  'funded',
  'paid',
  'in_progress',
  'submitted',
  'delivered',
  'confirmed',
  'released',
  'refunded',
  'disputed',
  'resolved',
  'expired',
]);
export const receiptStatus = pgEnum('receipt_status', ['settled', 'partially_refunded', 'refunded']);
export const escrowStatus = pgEnum('escrow_status', [
  'funded',
  'submitted',
  'released',
  'refunded',
  'disputed',
  'resolved',
]);
export const disputeStatus = pgEnum('dispute_status', ['open', 'resolved', 'resolved_timeout']);
export const flagSeverity = pgEnum('flag_severity', ['info', 'medium', 'high', 'critical']);
export const verificationStatus = pgEnum('verification_status', ['unverified', 'verified', 'mismatch']);
export const jobStatus = pgEnum('job_status', ['queued', 'running', 'done', 'failed']);

/** block_number, block_hash, tx_hash, log_index, block_time, finality, removed (§0 "Chain provenance"). */
const provenance = () => ({
  blockNumber: blockNo('block_number').notNull(),
  blockHash: text('block_hash').notNull(),
  txHash: text('tx_hash').notNull(),
  logIndex: integer('log_index').notNull(),
  blockTime: ts('block_time'),
  finality: finality('finality').notNull().default('included'),
  removed: boolean('removed').notNull().default(false),
});

// ------------------------------------------------------------------ users and auth

export const users = pgTable(
  'users',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    address: evmAddress('address').notNull().unique(),
    displayName: text('display_name'),
    createdAt: ts('created_at').notNull().defaultNow(),
    lastLoginAt: ts('last_login_at'),
  },
  (t) => [check('users_display_name_len', sql`char_length(${t.displayName}) <= 64`)],
);

export const siweNonces = pgTable(
  'siwe_nonces',
  {
    nonce: text('nonce').primaryKey(),
    address: evmAddress('address').notNull(),
    expiresAt: ts('expires_at').notNull(),
    usedAt: ts('used_at'),
  },
  (t) => [index('siwe_nonces_expires_idx').on(t.expiresAt)],
);

export const sessions = pgTable(
  'sessions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    createdAt: ts('created_at').notNull().defaultNow(),
    expiresAt: ts('expires_at').notNull(),
    revokedAt: ts('revoked_at'),
    userAgent: text('user_agent'),
  },
  (t) => [index('sessions_user_idx').on(t.userId)],
);

export const apiKeys = pgTable(
  'api_keys',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name'),
    agentId: u256('agent_id'),
    prefix: text('prefix').notNull(),
    keyHash: text('key_hash').notNull().unique(),
    scopes: text('scopes').array().notNull(),
    createdAt: ts('created_at').notNull().defaultNow(),
    lastUsedAt: ts('last_used_at'),
    revokedAt: ts('revoked_at'),
  },
  (t) => [
    index('api_keys_user_idx').on(t.userId),
    check('api_keys_prefix_len', sql`char_length(${t.prefix}) = 8`),
    check(
      'api_keys_scopes_known',
      sql`${t.scopes} <@ ARRAY['read','intents:write','evidence:write','services:write']::text[]`,
    ),
  ],
);

/** API Idempotency-Key store: same key + same body → same response for 24 h. */
export const idempotencyKeys = pgTable(
  'idempotency_keys',
  {
    key: text('key').notNull(),
    scope: text('scope').notNull(), // principal (user id / api key id / ip) + route
    bodyHash: text('body_hash').notNull(),
    status: integer('status').notNull(),
    response: jsonb('response').notNull(),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.scope, t.key] }), index('idempotency_created_idx').on(t.createdAt)],
);

// ------------------------------------------------------------------ tokens and agents

export const tokens = pgTable(
  'tokens',
  {
    chainId: integer('chain_id').notNull(),
    address: evmAddress('address').notNull(),
    symbol: text('symbol').notNull(),
    decimals: smallint('decimals').notNull(),
    eip712Name: text('eip712_name'),
    eip712Version: text('eip712_version'),
  },
  (t) => [
    primaryKey({ columns: [t.chainId, t.address] }),
    check('tokens_decimals_range', sql`${t.decimals} BETWEEN 0 AND 36`),
  ],
);

export const agents = pgTable(
  'agents',
  {
    chainId: integer('chain_id').notNull(),
    agentId: u256('agent_id').notNull(),
    identityRegistry: evmAddress('identity_registry').notNull(),
    globalId: text('global_id').unique(),
    owner: evmAddress('owner').notNull(),
    agentWallet: evmAddress('agent_wallet'),
    agentUri: text('agent_uri'),
    name: text('name'),
    description: text('description'),
    imageUrl: text('image_url'),
    capabilities: text('capabilities')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    active: boolean('active').notNull().default(true),
    domainVerified: boolean('domain_verified').notNull().default(false),
    cardValid: boolean('card_valid').notNull().default(false),
    registeredBlock: blockNo('registered_block').notNull(),
    registeredAt: ts('registered_at').notNull(),
    finality: finality('finality').notNull().default('included'),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    displayName: text('display_name'), // off-chain (PATCH /agents/{id})
    tags: text('tags').array(),
    search: tsvector('search').generatedAlwaysAs(
      sql`to_tsvector('simple'::regconfig, coalesce(name, '') || ' ' || coalesce(description, '') || ' ' || chainpe_join(capabilities))`,
    ),
  },
  (t) => [
    primaryKey({ columns: [t.chainId, t.agentId] }),
    index('agents_owner_idx').on(t.owner),
    index('agents_wallet_idx').on(t.agentWallet),
    index('agents_search_idx').using('gin', t.search),
    index('agents_registered_at_idx').on(t.registeredAt),
  ],
);

export const agentIdentities = pgTable(
  'agent_identities',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    chainId: integer('chain_id').notNull(),
    agentId: u256('agent_id').notNull(),
    kind: text('kind').notNull(),
    key: text('key'),
    value: bytea('value'),
    actor: evmAddress('actor'),
    ...provenance(),
  },
  (t) => [
    uniqueIndex('agent_identities_event_uq').on(t.chainId, t.txHash, t.logIndex),
    index('agent_identities_agent_idx').on(t.agentId, t.blockNumber),
    check(
      'agent_identities_kind',
      sql`${t.kind} IN ('registered','uri_updated','metadata_set','wallet_set','wallet_unset','transferred')`,
    ),
  ],
);

export const agentWallets = pgTable(
  'agent_wallets',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    chainId: integer('chain_id').notNull(),
    agentId: u256('agent_id').notNull(),
    address: evmAddress('address').notNull(),
    role: text('role').notNull(),
    firstSeenBlock: blockNo('first_seen_block'),
    firstFunder: evmAddress('first_funder'),
    firstFundedAt: ts('first_funded_at'),
    active: boolean('active').notNull().default(true),
  },
  (t) => [
    uniqueIndex('agent_wallets_uq').on(t.chainId, t.agentId, t.address, t.role),
    index('agent_wallets_address_idx').on(t.address),
    index('agent_wallets_funder_idx').on(t.firstFunder),
    check('agent_wallets_role', sql`${t.role} IN ('owner','agent_wallet','session_key','payer')`),
  ],
);

export const agentServices = pgTable(
  'agent_services',
  {
    chainId: integer('chain_id').notNull(),
    serviceId: bytes32('service_id').notNull(),
    agentId: u256('agent_id').notNull(),
    name: text('name').notNull(),
    categoryHash: bytes32('category_hash').notNull(),
    categorySlug: text('category_slug'),
    payTo: evmAddress('pay_to').notNull(),
    token: evmAddress('token').notNull(),
    priceAtomic: u256('price_atomic').notNull(),
    modes: smallint('modes').notNull(),
    requiredValidator: evmAddress('required_validator'),
    minValidationScore: smallint('min_validation_score').notNull().default(0),
    completionWindowS: integer('completion_window_s').notNull(),
    reviewWindowS: integer('review_window_s').notNull(),
    endpoint: text('endpoint').notNull(),
    metadataUri: text('metadata_uri'),
    metadataHash: bytes32('metadata_hash'),
    metadata: jsonb('metadata'),
    metadataValid: boolean('metadata_valid').notNull().default(false),
    active: boolean('active').notNull().default(true),
    version: integer('version').notNull().default(1),
    availability24h: numeric('availability_24h', { precision: 5, scale: 4 }),
    publishedBlock: blockNo('published_block').notNull(),
    updatedBlock: blockNo('updated_block').notNull(),
    finality: finality('finality').notNull().default('included'),
    search: tsvector('search').generatedAlwaysAs(
      sql`to_tsvector('simple'::regconfig, coalesce(name, '') || ' ' || coalesce(category_slug, '') || ' ' || coalesce(metadata->>'title', '') || ' ' || coalesce(metadata->>'description', '') || ' ' || coalesce(metadata->>'category', ''))`,
    ),
  },
  (t) => [
    primaryKey({ columns: [t.chainId, t.serviceId] }),
    index('agent_services_agent_idx').on(t.agentId),
    index('agent_services_category_idx').on(t.categoryHash, t.active),
    index('agent_services_price_idx').on(t.priceAtomic),
    index('agent_services_search_idx').using('gin', t.search),
    check('agent_services_price_pos', sql`${t.priceAtomic} > 0`),
    check('agent_services_modes', sql`${t.modes} BETWEEN 1 AND 3`),
  ],
);

export const serviceProbes = pgTable(
  'service_probes',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    chainId: integer('chain_id').notNull(),
    serviceId: bytes32('service_id').notNull(),
    probedAt: ts('probed_at').notNull().defaultNow(),
    ok: boolean('ok').notNull(),
    httpStatus: integer('http_status'),
    latencyMs: integer('latency_ms'),
    error: text('error'),
  },
  (t) => [index('service_probes_service_idx').on(t.serviceId, t.probedAt.desc())],
);

// ------------------------------------------------------------------ requests and payments

export const serviceRequests = pgTable(
  'service_requests',
  {
    chainId: integer('chain_id').notNull(),
    requestId: bytes32('request_id').notNull(),
    paymentId: bytes32('payment_id').unique(),
    serviceId: bytes32('service_id').notNull(),
    providerAgentId: u256('provider_agent_id').notNull(),
    consumerAgentId: u256('consumer_agent_id'),
    /** intent.payer (the PaymentPolicy vault on the policy path); part of the request key */
    payer: evmAddress('payer').notNull(),
    /** intent.payerAgentId exactly (0 included; consumer_agent_id is NULL for 0); part of the request key */
    payerAgentId: u256('payer_agent_id').notNull(),
    mode: paymentMode('mode'),
    status: requestStatus('status').notNull(),
    amountAtomic: u256('amount_atomic'),
    inputHash: bytes32('input_hash'),
    evidenceHash: bytes32('evidence_hash'),
    validationRequestHash: bytes32('validation_request_hash'),
    evidenceUri: text('evidence_uri'),
    completionDeadline: ts('completion_deadline'),
    reviewDeadline: ts('review_deadline'),
    disputeDeadline: ts('dispute_deadline'),
    outcome: text('outcome'),
    payerShareBps: integer('payer_share_bps'),
    feedbackEligible: boolean('feedback_eligible').notNull().default(false),
    evidenceLevel: smallint('evidence_level'),
    terminalAt: ts('terminal_at'),
    /** who confirmed / disputed (ConsumerActionRelayed, CompletionConfirmed, ServiceConfirmed) */
    lastActor: evmAddress('last_actor'),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    // a requestId is unique per (payer, payerAgentId) on chain, not globally
    primaryKey({ columns: [t.chainId, t.requestId, t.payer, t.payerAgentId] }),
    index('service_requests_provider_idx').on(t.providerAgentId, t.terminalAt),
    index('service_requests_consumer_idx').on(t.consumerAgentId, t.terminalAt),
    index('service_requests_status_idx').on(t.status),
    index('service_requests_review_idx')
      .on(t.reviewDeadline)
      .where(sql`${t.status} = 'submitted'`),
    index('service_requests_completion_idx')
      .on(t.completionDeadline)
      .where(sql`${t.status} = 'funded'`),
    check('service_requests_amount_pos', sql`${t.amountAtomic} IS NULL OR ${t.amountAtomic} > 0`),
    check(
      'service_requests_outcome',
      sql`${t.outcome} IS NULL OR ${t.outcome} IN ('confirmed','validated','review_timeout','satisfied','unsatisfied','provider_cancel','completion_timeout','dispute_resolved','refunded')`,
    ),
  ],
);

export const paymentIntents = pgTable(
  'payment_intents',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    chainId: integer('chain_id').notNull(),
    intentHash: bytes32('intent_hash').notNull().unique(),
    requestId: bytes32('request_id').notNull(),
    target: evmAddress('target').notNull(),
    viaPolicy: boolean('via_policy').notNull().default(false),
    sessionKey: evmAddress('session_key'),
    intent: jsonb('intent').notNull(),
    amountAtomic: u256('amount_atomic').notNull(),
    status: intentStatus('status').notNull().default('created'),
    tokenSignature: text('token_signature'),
    sessionSignature: text('session_signature'),
    ownerSignature: text('owner_signature'),
    /** PaymentPolicy intents: the Spend.deadline the session key signed (uint256, unix seconds) */
    spendDeadline: u256('spend_deadline'),
    idempotencyKey: text('idempotency_key').unique(),
    submitAttempts: integer('submit_attempts').notNull().default(0),
    lastErrorCode: text('last_error_code'),
    lastError: text('last_error'),
    txHash: text('tx_hash'),
    /** relayer bookkeeping: nonce and fees of the last send (stuck-tx bump, BE-REL-4) */
    txNonce: bigint('tx_nonce', { mode: 'number' }),
    txSentAt: ts('tx_sent_at'),
    txFees: jsonb('tx_fees'),
    validBefore: ts('valid_before').notNull(),
    createdBy: uuid('created_by'),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    index('payment_intents_status_idx').on(t.status, t.validBefore),
    index('payment_intents_request_idx').on(t.requestId),
    uniqueIndex('payment_intents_one_live_per_request')
      .on(t.requestId)
      .where(sql`${t.status} NOT IN ('failed','expired','cancelled')`),
  ],
);

export const payments = pgTable(
  'payments',
  {
    chainId: integer('chain_id').notNull(),
    paymentId: bytes32('payment_id').notNull(),
    requestId: bytes32('request_id').notNull(),
    serviceId: bytes32('service_id').notNull(),
    mode: paymentMode('mode').notNull(),
    payer: evmAddress('payer').notNull(),
    payerAgentId: u256('payer_agent_id').notNull(),
    payeeAgentId: u256('payee_agent_id').notNull(),
    payTo: evmAddress('pay_to').notNull(),
    token: evmAddress('token').notNull(),
    amountAtomic: u256('amount_atomic').notNull(),
    refundedAtomic: u256('refunded_atomic')
      .notNull()
      .default(sql`0`),
    relayer: evmAddress('relayer'),
    sessionKey: evmAddress('session_key'), // vault payments, from PaymentPolicy.PolicySpend (M5)
    /** vault payments: cumulative refund credited back to the owner (PaymentPolicy.RefundCredited.totalCredited, M5) */
    refundCreditedAtomic: u256('refund_credited_atomic')
      .notNull()
      .default(sql`0`),
    escrowStatus: escrowStatus('escrow_status'),
    receiptStatus: receiptStatus('receipt_status'),
    verification: verificationStatus('verification').notNull().default('unverified'),
    contract: evmAddress('contract').notNull(),
    ...provenance(),
  },
  (t) => [
    primaryKey({ columns: [t.chainId, t.paymentId] }),
    // mirrors the contracts' paymentOf(payer, payerAgentId, requestId), per contract
    uniqueIndex('payments_request_key').on(t.chainId, t.contract, t.payer, t.payerAgentId, t.requestId),
    index('payments_request_idx').on(t.chainId, t.requestId),
    index('payments_payer_agent_idx').on(t.payerAgentId, t.blockTime),
    index('payments_payee_agent_idx').on(t.payeeAgentId, t.blockTime),
    index('payments_payer_idx').on(t.payer),
    check('payments_refund_le_amount', sql`${t.refundedAtomic} <= ${t.amountAtomic}`),
  ],
);

export const paymentReceipts = pgTable(
  'payment_receipts',
  {
    chainId: integer('chain_id').notNull(),
    paymentId: bytes32('payment_id').notNull(),
    txHash: text('tx_hash').notNull(),
    blockNumber: blockNo('block_number').notNull(),
    blockTime: ts('block_time'),
    gasUsed: bigint('gas_used', { mode: 'bigint' }),
    effectiveGasPrice: u256('effective_gas_price'),
    explorerUrl: text('explorer_url'),
    confirmations: integer('confirmations').notNull().default(0),
    finality: finality('finality').notNull().default('included'),
    verifiedBatch: bigint('verified_batch', { mode: 'number' }),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.chainId, t.paymentId] })],
);

// ------------------------------------------------------------------ reputation and validation

export const reputationFeedback = pgTable(
  'reputation_feedback',
  {
    chainId: integer('chain_id').notNull(),
    agentId: u256('agent_id').notNull(),
    client: evmAddress('client').notNull(),
    feedbackIndex: bigint('feedback_index', { mode: 'number' }).notNull(),
    value: numeric('value', { precision: 78, scale: 0, mode: 'bigint' }).notNull(), // int128 fits (signed)
    valueDecimals: smallint('value_decimals').notNull(),
    tag1: text('tag1'),
    tag2: text('tag2'),
    endpoint: text('endpoint'),
    feedbackUri: text('feedback_uri'),
    feedbackHash: bytes32('feedback_hash'),
    requestId: bytes32('request_id'),
    fileOk: boolean('file_ok'),
    fileJson: jsonb('file_json'),
    revoked: boolean('revoked').notNull().default(false),
    counted: boolean('counted').notNull().default(false),
    rejectionReason: text('rejection_reason'),
    ...provenance(),
  },
  (t) => [
    primaryKey({ columns: [t.chainId, t.agentId, t.client, t.feedbackIndex] }),
    index('reputation_feedback_agent_idx').on(t.agentId, t.counted),
    index('reputation_feedback_request_idx').on(t.requestId),
    index('reputation_feedback_client_idx').on(t.client),
  ],
);

export const reputationResponses = pgTable(
  'reputation_responses',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    chainId: integer('chain_id').notNull(),
    agentId: u256('agent_id').notNull(),
    client: evmAddress('client').notNull(),
    feedbackIndex: bigint('feedback_index', { mode: 'number' }).notNull(),
    responder: evmAddress('responder').notNull(),
    responseUri: text('response_uri'),
    responseHash: bytes32('response_hash'),
    ...provenance(),
  },
  (t) => [uniqueIndex('reputation_responses_event_uq').on(t.chainId, t.txHash, t.logIndex)],
);

export const validationRecords = pgTable(
  'validation_records',
  {
    chainId: integer('chain_id').notNull(),
    requestHash: bytes32('request_hash').notNull(),
    agentId: u256('agent_id').notNull(),
    validator: evmAddress('validator').notNull(),
    requestUri: text('request_uri'),
    paymentId: bytes32('payment_id'),
    response: smallint('response'),
    responseUri: text('response_uri'),
    responseHash: bytes32('response_hash'),
    tag: text('tag'),
    requestedAt: ts('requested_at'),
    respondedAt: ts('responded_at'),
    validatorWeight: numeric('validator_weight', { precision: 4, scale: 3 }),
    ...provenance(),
  },
  (t) => [
    primaryKey({ columns: [t.chainId, t.requestHash] }),
    index('validation_records_agent_idx').on(t.agentId),
    index('validation_records_validator_idx').on(t.validator),
    index('validation_records_payment_idx').on(t.paymentId),
    check('validation_records_response_range', sql`${t.response} IS NULL OR ${t.response} BETWEEN 0 AND 100`),
  ],
);

export const disputes = pgTable(
  'disputes',
  {
    chainId: integer('chain_id').notNull(),
    paymentId: bytes32('payment_id').notNull(),
    requestId: bytes32('request_id').notNull(),
    opener: evmAddress('opener').notNull(),
    reasonHash: bytes32('reason_hash'),
    reasonUri: text('reason_uri'),
    status: disputeStatus('status').notNull(),
    disputeDeadline: ts('dispute_deadline'),
    payerShareBps: integer('payer_share_bps'),
    rulingHash: bytes32('ruling_hash'),
    resolvedBy: evmAddress('resolved_by'),
    evidence: jsonb('evidence')
      .notNull()
      .default(sql`'[]'::jsonb`),
    openedBlock: blockNo('opened_block').notNull(),
    resolvedBlock: blockNo('resolved_block'),
  },
  (t) => [primaryKey({ columns: [t.chainId, t.paymentId] })],
);

// ------------------------------------------------------------------ trust (filled from M4)

export const trustScores = pgTable(
  'trust_scores',
  {
    chainId: integer('chain_id').notNull(),
    agentId: u256('agent_id').notNull(),
    modelVersion: integer('model_version').notNull(),
    score: smallint('score').notNull(),
    confidence: smallint('confidence').notNull(),
    components: jsonb('components').notNull(),
    riskFlagsMask: integer('risk_flags_mask').notNull().default(0),
    evidenceRoot: bytes32('evidence_root'),
    inputBlock: blockNo('input_block').notNull(),
    computedAt: ts('computed_at').notNull(),
    committedTx: text('committed_tx'),
    committedAt: ts('committed_at'),
  },
  (t) => [
    primaryKey({ columns: [t.chainId, t.agentId, t.modelVersion] }),
    index('trust_scores_score_idx').on(t.score.desc()),
    check('trust_scores_range', sql`${t.score} BETWEEN 0 AND 100 AND ${t.confidence} BETWEEN 0 AND 100`),
  ],
);

export const trustScoreHistory = pgTable(
  'trust_score_history',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    chainId: integer('chain_id').notNull(),
    agentId: u256('agent_id').notNull(),
    modelVersion: integer('model_version').notNull(),
    score: smallint('score').notNull(),
    confidence: smallint('confidence').notNull(),
    components: jsonb('components').notNull(),
    riskFlagsMask: integer('risk_flags_mask').notNull().default(0),
    topFactors: jsonb('top_factors'),
    evidenceRoot: bytes32('evidence_root'),
    inputBlock: blockNo('input_block').notNull(),
    computedAt: ts('computed_at').notNull(),
  },
  (t) => [index('trust_score_history_agent_idx').on(t.agentId, t.computedAt.desc())],
);

export const trustRiskFlags = pgTable(
  'trust_risk_flags',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    chainId: integer('chain_id').notNull(),
    agentId: u256('agent_id').notNull(),
    code: text('code').notNull(),
    severity: flagSeverity('severity').notNull(),
    relatedAgentIds: numeric('related_agent_ids', { precision: 78, scale: 0 }).array(),
    evidence: jsonb('evidence')
      .notNull()
      .default(sql`'{}'::jsonb`),
    firstSeen: ts('first_seen').notNull().defaultNow(),
    lastSeen: ts('last_seen').notNull().defaultNow(),
    active: boolean('active').notNull().default(true),
    expiresAt: ts('expires_at'),
  },
  (t) => [
    uniqueIndex('trust_risk_flags_uq').on(t.chainId, t.agentId, t.code, sql`(${t.evidence}->>'key')`),
    index('trust_risk_flags_agent_idx').on(t.agentId, t.active),
  ],
);

/** Latest on-chain commitment per agent (TrustScoreRegistry.ScoreCommitted projection). */
export const trustCommitments = pgTable(
  'trust_commitments',
  {
    chainId: integer('chain_id').notNull(),
    agentId: u256('agent_id').notNull(),
    modelVersion: integer('model_version').notNull(),
    score: smallint('score').notNull(),
    confidence: smallint('confidence').notNull(),
    riskFlagsMask: integer('risk_flags_mask').notNull(),
    computedAt: ts('computed_at').notNull(),
    evidenceRoot: bytes32('evidence_root').notNull(),
    ...provenance(),
  },
  (t) => [primaryKey({ columns: [t.chainId, t.agentId] })],
);

/** Registered trust models (TrustScoreRegistry.ModelRegistered projection). */
export const trustModels = pgTable(
  'trust_models',
  {
    chainId: integer('chain_id').notNull(),
    modelVersion: integer('model_version').notNull(),
    specHash: bytes32('spec_hash').notNull(),
    ...provenance(),
  },
  (t) => [primaryKey({ columns: [t.chainId, t.modelVersion] })],
);

/** Agents waiting for an on-chain commit. */
export const trustCommitQueue = pgTable(
  'trust_commit_queue',
  {
    chainId: integer('chain_id').notNull(),
    agentId: u256('agent_id').notNull(),
    reason: text('reason').notNull(),
    queuedAt: ts('queued_at').notNull().defaultNow(),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
  },
  (t) => [primaryKey({ columns: [t.chainId, t.agentId] })],
);

/**
 * Inbound value transfers into addresses of interest (funding graph): tUSD8 `Transfer` logs from the indexer's token
 * stream and native tQDAY transfers from the Blockscout backfill (`log_index` = -1 for native).
 */
export const fundingTransfers = pgTable(
  'funding_transfers',
  {
    chainId: integer('chain_id').notNull(),
    txHash: text('tx_hash').notNull(),
    logIndex: integer('log_index').notNull(),
    fromAddress: evmAddress('from_address').notNull(),
    toAddress: evmAddress('to_address').notNull(),
    token: text('token').notNull(),
    valueAtomic: numeric('value_atomic', { precision: 78, scale: 0 }).notNull(),
    blockNumber: blockNo('block_number').notNull(),
    blockTime: ts('block_time'),
    source: text('source').notNull(),
    removed: boolean('removed').notNull().default(false),
  },
  (t) => [
    primaryKey({ columns: [t.chainId, t.txHash, t.logIndex] }),
    index('funding_transfers_to_idx').on(t.toAddress, t.blockNumber),
    check('funding_transfers_token', sql`${t.token} IN ('native','tusd8')`),
    check('funding_transfers_source', sql`${t.source} IN ('log','blockscout')`),
  ],
);

export const trustOverrides = pgTable('trust_overrides', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  chainId: integer('chain_id').notNull(),
  agentId: u256('agent_id').notNull(),
  code: text('code').notNull(),
  reason: text('reason').notNull(),
  createdBy: text('created_by').notNull(),
  expiresAt: ts('expires_at'),
  createdAt: ts('created_at').notNull().defaultNow(),
});

export const trustRuns = pgTable('trust_runs', {
  runId: uuid('run_id').primaryKey().defaultRandom(),
  startedAt: ts('started_at').notNull().defaultNow(),
  finishedAt: ts('finished_at'),
  modelVersion: integer('model_version').notNull(),
  inputBlock: blockNo('input_block').notNull(),
  stats: jsonb('stats'),
});

export const agentClusters = pgTable(
  'agent_clusters',
  {
    chainId: integer('chain_id').notNull(),
    runId: uuid('run_id')
      .notNull()
      .references(() => trustRuns.runId, { onDelete: 'cascade' }),
    clusterId: text('cluster_id').notNull(),
    agentId: u256('agent_id').notNull(),
    signals: jsonb('signals'),
  },
  (t) => [primaryKey({ columns: [t.chainId, t.runId, t.agentId] })],
);

export const agentCounterparties = pgTable(
  'agent_counterparties',
  {
    chainId: integer('chain_id').notNull(),
    agentId: u256('agent_id').notNull(),
    counterpartyAgentId: u256('counterparty_agent_id').notNull(),
    role: text('role').notNull(),
    jobsTotal: integer('jobs_total').notNull().default(0),
    jobsSuccess: integer('jobs_success').notNull().default(0),
    jobsFailed: integer('jobs_failed').notNull().default(0),
    amountTotalAtomic: u256('amount_total_atomic')
      .notNull()
      .default(sql`0`),
    firstAt: ts('first_at'),
    lastAt: ts('last_at'),
    sameCluster: boolean('same_cluster').notNull().default(false),
    feedbackGivenAvg: numeric('feedback_given_avg', { precision: 6, scale: 3 }),
  },
  (t) => [
    primaryKey({ columns: [t.chainId, t.agentId, t.counterpartyAgentId, t.role] }),
    check('agent_counterparties_role', sql`${t.role} IN ('provider','consumer')`),
  ],
);

// ------------------------------------------------------------------ policy (PaymentPolicy, M5)

export const spendingPolicies = pgTable(
  'spending_policies',
  {
    chainId: integer('chain_id').notNull(),
    sessionKey: evmAddress('session_key').notNull(),
    owner: evmAddress('owner').notNull(),
    agentId: u256('agent_id'),
    config: jsonb('config').notNull(),
    spentTotalAtomic: u256('spent_total_atomic')
      .notNull()
      .default(sql`0`),
    active: boolean('active').notNull().default(true),
    frozen: boolean('frozen').notNull().default(false),
    label: text('label'),
    createdBlock: blockNo('created_block').notNull(),
    updatedBlock: blockNo('updated_block').notNull(),
    ...provenance(),
  },
  (t) => [primaryKey({ columns: [t.chainId, t.sessionKey] })],
);

export const policyAllowlists = pgTable(
  'policy_allowlists',
  {
    chainId: integer('chain_id').notNull(),
    sessionKey: evmAddress('session_key').notNull(),
    kind: text('kind').notNull(),
    value: text('value').notNull(),
    allowed: boolean('allowed').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.chainId, t.sessionKey, t.kind, t.value] }),
    check('policy_allowlists_kind', sql`${t.kind} IN ('recipient','category')`),
  ],
);

export const policyBalances = pgTable(
  'policy_balances',
  {
    chainId: integer('chain_id').notNull(),
    owner: evmAddress('owner').notNull(),
    balanceAtomic: u256('balance_atomic')
      .notNull()
      .default(sql`0`),
    /** owner emergency stop (PaymentPolicy.Frozen), M5 */
    frozen: boolean('frozen').notNull().default(false),
    updatedBlock: blockNo('updated_block'),
  },
  (t) => [primaryKey({ columns: [t.chainId, t.owner] })],
);

/**
 * Session-signed consumer actions on vault payments: the API stores the session key's
 * ConsumerAction signature, the relayer submits PaymentPolicy.confirmEscrow / disputeEscrow / confirmDirect. Off-chain queue table.
 */
export const consumerActions = pgTable(
  'consumer_actions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    chainId: integer('chain_id').notNull(),
    paymentId: bytes32('payment_id').notNull(),
    requestId: bytes32('request_id').notNull(),
    kind: text('kind').notNull(),
    sessionKey: evmAddress('session_key').notNull(),
    deadline: u256('deadline').notNull(),
    /** disputeEscrow: { reasonHash, reasonUri }; confirmDirect: { outcome } */
    data: jsonb('data').notNull(),
    signature: text('signature').notNull(),
    status: text('status').notNull().default('signed'),
    txHash: text('tx_hash'),
    txNonce: bigint('tx_nonce', { mode: 'number' }),
    submitAttempts: integer('submit_attempts').notNull().default(0),
    lastErrorCode: text('last_error_code'),
    lastError: text('last_error'),
    createdBy: uuid('created_by'),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    index('consumer_actions_status_idx').on(t.status, t.createdAt),
    uniqueIndex('consumer_actions_one_live')
      .on(t.chainId, t.paymentId, t.kind)
      .where(sql`${t.status} <> 'failed'`),
    check('consumer_actions_kind', sql`${t.kind} IN ('confirmEscrow','disputeEscrow','confirmDirect')`),
    check('consumer_actions_status', sql`${t.status} IN ('signed','submitted','included','failed')`),
  ],
);

/**
 * x402 v2 settlements (docs/adr/011-x402-v2-facilitator.md): one EIP-3009 authorization paid to a service's payTo. Off-chain queue
 * and receipt table written by the API (`signed`) and the relayer (the rest); there is no ChainPe event behind it, so the indexer, the
 * trust engine and `payments` never read it. The unique key makes settling idempotent.
 */
export const x402Settlements = pgTable(
  'x402_settlements',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    chainId: integer('chain_id').notNull(),
    asset: evmAddress('asset').notNull(),
    fromAddress: evmAddress('from_address').notNull(),
    nonce: bytes32('nonce').notNull(),
    /** the service the payment was made for (payload `accepted.extra.serviceId`): one authorization buys one service */
    serviceId: bytes32('service_id').notNull(),
    payTo: evmAddress('pay_to').notNull(),
    valueAtomic: u256('value_atomic').notNull(),
    validAfter: u256('valid_after').notNull(),
    validBefore: u256('valid_before').notNull(),
    signature: text('signature').notNull(),
    status: text('status').notNull().default('signed'),
    /** the transaction that moved the money (ours, or a front-runner's with the same authorization) */
    txHash: text('tx_hash'),
    /** relayer bookkeeping; NULL when `tx_hash` is not the relayer's */
    txNonce: bigint('tx_nonce', { mode: 'number' }),
    /** the signed transaction, stored before it is broadcast: broadcasting it again is idempotent */
    rawTx: text('raw_tx'),
    txSentAt: ts('tx_sent_at'),
    txFees: jsonb('tx_fees'),
    submitAttempts: integer('submit_attempts').notNull().default(0),
    blockNumber: blockNo('block_number'),
    lastErrorCode: text('last_error_code'),
    lastError: text('last_error'),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('x402_settlements_authorization_uq').on(t.chainId, t.asset, t.fromAddress, t.nonce),
    index('x402_settlements_status_idx').on(t.status, t.updatedAt),
    index('x402_settlements_payee_idx').on(t.payTo, t.updatedAt),
    check('x402_settlements_value_pos', sql`${t.valueAtomic} > 0`),
    check('x402_settlements_status', sql`${t.status} IN ('signed','submitted','included','confirmed','failed')`),
  ],
);

// ------------------------------------------------------------------ indexer

export const indexedEvents = pgTable(
  'indexed_events',
  {
    chainId: integer('chain_id').notNull(),
    blockNumber: blockNo('block_number').notNull(),
    blockHash: text('block_hash').notNull(),
    txHash: text('tx_hash').notNull(),
    logIndex: integer('log_index').notNull(),
    address: evmAddress('address').notNull(),
    stream: text('stream').notNull(),
    eventName: text('event_name').notNull(),
    args: jsonb('args').notNull(),
    /** projection entities this event touches ('agent:7', 'payment:0x…', …): rebuild lookups after a reorg (§5) */
    entityKeys: text('entity_keys')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    blockTime: ts('block_time'),
    finality: finality('finality').notNull().default('included'),
    removed: boolean('removed').notNull().default(false),
  },
  (t) => [
    primaryKey({ columns: [t.chainId, t.txHash, t.logIndex] }),
    index('indexed_events_block_idx').on(t.chainId, t.blockNumber),
    index('indexed_events_name_idx').on(t.eventName, t.blockNumber),
    index('indexed_events_entity_idx').using('gin', t.entityKeys),
  ],
);

export const indexerCursors = pgTable(
  'indexer_cursors',
  {
    chainId: integer('chain_id').notNull(),
    stream: text('stream').notNull(),
    lastBlock: blockNo('last_block').notNull(),
    lastBlockHash: text('last_block_hash'),
    /** set when the stream stopped (e.g. reorg deeper than the stored headers); cleared by an operator rebuild */
    haltedReason: text('halted_reason'),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.chainId, t.stream] })],
);

export const blockHeaders = pgTable(
  'block_headers',
  {
    chainId: integer('chain_id').notNull(),
    number: blockNo('number').notNull(),
    hash: text('hash').notNull(),
    parentHash: text('parent_hash').notNull(),
    time: ts('time').notNull(),
  },
  (t) => [primaryKey({ columns: [t.chainId, t.number] })],
);

// ------------------------------------------------------------------ storage, queue, relayer, audit

export const evidenceObjects = pgTable(
  'evidence_objects',
  {
    hash: bytes32('hash').primaryKey(),
    mediaType: text('media_type').notNull(),
    size: integer('size').notNull(),
    body: bytea('body').notNull(),
    uploader: uuid('uploader'),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [check('evidence_objects_size', sql`${t.size} <= 262144`)],
);

/** Postgres job queue (`SELECT … FOR UPDATE SKIP LOCKED`). */
export const jobs = pgTable(
  'jobs',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    queue: text('queue').notNull(),
    /** dedupe key: one live job per (queue, key) */
    key: text('key').notNull(),
    payload: jsonb('payload').notNull(),
    status: jobStatus('status').notNull().default('queued'),
    attempts: integer('attempts').notNull().default(0),
    runAt: ts('run_at').notNull().defaultNow(),
    lockedAt: ts('locked_at'),
    lastError: text('last_error'),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('jobs_queue_key_uq').on(t.queue, t.key),
    index('jobs_ready_idx')
      .on(t.queue, t.runAt)
      .where(sql`${t.status} = 'queued'`),
  ],
);

/** Relayer nonce manager: one row per sender, updated under a row lock. */
export const relayerNonces = pgTable(
  'relayer_nonces',
  {
    chainId: integer('chain_id').notNull(),
    address: evmAddress('address').notNull(),
    nextNonce: bigint('next_nonce', { mode: 'number' }).notNull(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.chainId, t.address] })],
);

/** Relayer runtime state (paused flag for RELAYER_OUT_OF_GAS, last gas balance), read by the API /health and submit route. */
export const relayerState = pgTable(
  'relayer_state',
  {
    chainId: integer('chain_id').notNull(),
    address: evmAddress('address').notNull(),
    paused: boolean('paused').notNull().default(false),
    pauseReason: text('pause_reason'),
    gasBalance: u256('gas_balance'),
    queueDepth: integer('queue_depth').notNull().default(0),
    heartbeatAt: ts('heartbeat_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.chainId, t.address] })],
);

export const auditLog = pgTable('audit_log', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  actor: text('actor').notNull(),
  action: text('action').notNull(),
  subject: text('subject'),
  details: jsonb('details'),
  createdAt: ts('created_at').notNull().defaultNow(),
});
