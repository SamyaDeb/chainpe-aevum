/**
 * Projections. Every projection is a **rebuild of one entity from its non-removed events** in
 * (block, logIndex) order, written as upserts of the chain-derived columns only (off-chain columns such as fetched metadata, claims
 * and quotes are kept). Nothing increments: replaying any range, or rebuilding any entity twice, gives the same rows. The same code
 * runs for new events, for finality promotion and for reorg rollback (§5).
 *
 * Entities (indexed_events.entity_keys): agent:<id>, service:<serviceId>, payment:<paymentId>, request:<requestId>,
 * feedback:<agentId>:<client>:<index>, validation:<requestHash>, trust:<agentId>, model:<version>, session:<sessionKey>,
 * policy-owner:<owner> (PaymentPolicy, M5).
 */
import { sql, type SQL } from 'drizzle-orm';
import { enqueue, enqueueOnce, type Db } from '@chainpe-aevum/db';
import { explorerLink, type NetworkConfig } from '@chainpe-aevum/shared';
import { markNoEligibility, recountRequestFeedback } from './reputation.ts';

/** A drizzle transaction or db: anything with execute(). */
export type Q = Pick<Db, 'execute'>;

export interface ProjectionContext {
  chainId: number;
  head: number;
  cfg: NetworkConfig;
  identityRegistry: string;
}

interface EventRow {
  block_number: string | number;
  block_hash: string;
  tx_hash: string;
  log_index: number;
  address: string;
  event_name: string;
  args: Record<string, string | number | boolean | null | Record<string, unknown>>;
  block_time: Date | string | null;
  finality: 'included' | 'confirmed' | 'verified';
}

/** A JS string array as ONE Postgres text[] literal parameter (drizzle would expand a JS array into a value list). */
export function pgTextArray(values: readonly string[]): string {
  return `{${values.map((v) => `"${v.replace(/["\\]/g, (c) => `\\${c}`)}"`).join(',')}}`;
}

async function rows<T>(q: Q, query: SQL): Promise<T[]> {
  return (await q.execute(query)).rows as T[];
}

export async function loadEvents(q: Q, chainId: number, key: string): Promise<EventRow[]> {
  return rows<EventRow>(
    q,
    sql`SELECT block_number, block_hash, tx_hash, log_index, address, event_name, args, block_time, finality
        FROM indexed_events WHERE chain_id = ${chainId} AND NOT removed AND entity_keys @> ARRAY[${key}]::text[]
        ORDER BY block_number, log_index`,
  );
}

const bn = (e: EventRow) => (typeof e.block_number === 'number' ? e.block_number : parseInt(e.block_number, 10));
const str = (v: unknown) => (v === null || v === undefined ? null : String(v));
const secs = (v: unknown) =>
  v === null || v === undefined || v === '0' ? null : new Date(parseInt(String(v), 10) * 1000);
/** timestamptz from raw queries arrives as a string (drizzle's pg type parsers) or a Date. */
const iso = (d: Date | string | null) => (d ? new Date(d).toISOString() : null);
const nz = (addr: unknown) => (!addr || /^0x0{40}$/i.test(String(addr)) ? null : String(addr).toLowerCase());

/** Rebuild every entity named in `keys` (deduplicated). */
export async function rebuildEntities(q: Q, ctx: ProjectionContext, keys: Iterable<string>): Promise<void> {
  const uniq = [...new Set(keys)].sort();
  // requests first resolve to their payments, so a request key whose payment events were all removed is reset too
  for (const key of uniq) {
    const [type, ...rest] = key.split(':');
    const id = rest.join(':');
    switch (type) {
      case 'agent':
        await rebuildAgent(q, ctx, id);
        break;
      case 'service':
        await rebuildService(q, ctx, id);
        break;
      case 'payment':
        await rebuildPayment(q, ctx, id);
        break;
      case 'request':
        await rebuildRequestKey(q, ctx, id);
        break;
      case 'feedback':
        await rebuildFeedback(q, ctx, id);
        break;
      case 'validation':
        await rebuildValidation(q, ctx, id);
        break;
      case 'trust':
        await rebuildTrustCommitment(q, ctx, id);
        break;
      case 'model':
        await rebuildTrustModel(q, ctx, id);
        break;
      case 'session':
        await rebuildSession(q, ctx, id);
        break;
      case 'policy-owner':
        await rebuildPolicyOwner(q, ctx, id);
        break;
      default:
        break;
    }
  }
}

// ------------------------------------------------------------------ agents (IdentityRegistry)

/** jobs.key of an address's `funding.backfill` job. */
export const fundingJobKey = (chainId: number, address: string) => `funding:${chainId}:${address.toLowerCase()}`;

export async function rebuildAgent(q: Q, ctx: ProjectionContext, agentId: string): Promise<void> {
  const evs = await loadEvents(q, ctx.chainId, `agent:${agentId}`);
  const reg = evs.find((e) => e.event_name === 'Registered');
  const old = (
    await rows<{ agent_uri: string | null }>(
      q,
      sql`SELECT agent_uri FROM agents WHERE chain_id = ${ctx.chainId} AND agent_id = ${agentId}`,
    )
  )[0];
  await q.execute(sql`DELETE FROM agent_identities WHERE chain_id = ${ctx.chainId} AND agent_id = ${agentId}`);
  if (!reg) {
    await q.execute(
      sql`DELETE FROM agent_wallets WHERE chain_id = ${ctx.chainId} AND agent_id = ${agentId} AND role IN ('owner','agent_wallet')`,
    );
    await q.execute(sql`DELETE FROM agents WHERE chain_id = ${ctx.chainId} AND agent_id = ${agentId}`);
    return;
  }
  let owner = String(reg.args.owner);
  let uri = str(reg.args.agentURI) || null;
  let wallet: string | null = null;
  const owners = new Map<string, number>();
  const wallets = new Map<string, number>();
  owners.set(owner, bn(reg));
  for (const e of evs) {
    let kind: string | null = null;
    let key: string | null = null;
    let value: string | null = null;
    let actor: string | null = null;
    switch (e.event_name) {
      case 'Registered':
        kind = 'registered';
        actor = String(e.args.owner);
        break;
      case 'URIUpdated':
        uri = str(e.args.newURI) || null;
        kind = 'uri_updated';
        actor = String(e.args.updatedBy);
        break;
      case 'MetadataSet': {
        key = String(e.args.metadataKey);
        value = String(e.args.metadataValue);
        if (key === 'agentWallet') {
          wallet = value.length === 42 ? value.toLowerCase() : null;
          kind = wallet ? 'wallet_set' : 'wallet_unset';
          if (wallet && !wallets.has(wallet)) wallets.set(wallet, bn(e));
        } else kind = 'metadata_set';
        break;
      }
      case 'Transfer':
        if (/^0x0{40}$/i.test(String(e.args.from))) break; // mint = part of Registered
        owner = String(e.args.to).toLowerCase();
        if (!owners.has(owner)) owners.set(owner, bn(e));
        kind = 'transferred';
        actor = String(e.args.from);
        key = 'to';
        value = owner;
        break;
      default:
        break;
    }
    if (kind) {
      await q.execute(sql`
        INSERT INTO agent_identities (chain_id, agent_id, kind, key, value, actor, block_number, block_hash, tx_hash, log_index, block_time, finality)
        VALUES (${ctx.chainId}, ${agentId}, ${kind}, ${key}, ${value === null ? null : sql`decode(${value.slice(2)}, 'hex')`},
          ${actor ? actor.toLowerCase() : null}, ${bn(e)}, ${e.block_hash}, ${e.tx_hash}, ${e.log_index}, ${iso(e.block_time)}, ${e.finality})`);
    }
  }
  const globalId = `eip155:${ctx.chainId}:${ctx.identityRegistry.toLowerCase()}:${agentId}`;
  await q.execute(sql`
    INSERT INTO agents (chain_id, agent_id, identity_registry, global_id, owner, agent_wallet, agent_uri, registered_block, registered_at, finality)
    VALUES (${ctx.chainId}, ${agentId}, ${ctx.identityRegistry.toLowerCase()}, ${globalId}, ${owner.toLowerCase()}, ${wallet}, ${uri},
      ${bn(reg)}, ${iso(reg.block_time) ?? new Date(0).toISOString()}, ${reg.finality})
    ON CONFLICT (chain_id, agent_id) DO UPDATE SET identity_registry = EXCLUDED.identity_registry, global_id = EXCLUDED.global_id,
      owner = EXCLUDED.owner, agent_wallet = EXCLUDED.agent_wallet, agent_uri = EXCLUDED.agent_uri,
      registered_block = EXCLUDED.registered_block, registered_at = EXCLUDED.registered_at, finality = EXCLUDED.finality`);
  // wallets: owner and agent_wallet roles seen in the events; active = the current one
  await q.execute(
    sql`DELETE FROM agent_wallets WHERE chain_id = ${ctx.chainId} AND agent_id = ${agentId} AND role IN ('owner','agent_wallet')
        AND NOT (address::text = ANY(${pgTextArray([...owners.keys(), ...wallets.keys()].map((a) => a.toLowerCase()))}::text[]))`,
  );
  const upsertWallet = (address: string, role: string, first: number, active: boolean) =>
    q.execute(sql`
      INSERT INTO agent_wallets (chain_id, agent_id, address, role, first_seen_block, active)
      VALUES (${ctx.chainId}, ${agentId}, ${address.toLowerCase()}, ${role}, ${first}, ${active})
      ON CONFLICT (chain_id, agent_id, address, role) DO UPDATE SET first_seen_block = EXCLUDED.first_seen_block, active = EXCLUDED.active`);
  for (const [a, first] of owners) await upsertWallet(a, 'owner', first, a.toLowerCase() === owner.toLowerCase());
  for (const [a, first] of wallets) await upsertWallet(a, 'agent_wallet', first, a === wallet);
  // backfill the funding history of every address of interest once (the token stream covers later transfers)
  for (const a of new Set([...owners.keys(), ...wallets.keys()].map((x) => x.toLowerCase()))) {
    await enqueueOnce(q, 'funding.backfill', fundingJobKey(ctx.chainId, a), { chainId: ctx.chainId, address: a });
  }
  if (uri && uri !== old?.agent_uri) {
    await enqueue(q, 'fetch.registration', `agent:${ctx.chainId}:${agentId}`, { chainId: ctx.chainId, agentId, uri });
  }
}

// ------------------------------------------------------------------ services (ServiceRegistry)

interface ServiceSnapshot {
  name?: string;
  category?: string;
  token?: string;
  requiredValidator?: string;
  minValidationScore?: string | number;
  completionWindow?: string | number;
  reviewWindow?: string | number;
}

export async function rebuildService(q: Q, ctx: ProjectionContext, serviceId: string): Promise<void> {
  const evs = await loadEvents(q, ctx.chainId, `service:${serviceId}`);
  const pub = evs.find((e) => e.event_name === 'ServicePublished');
  const old = (
    await rows<{ metadata_hash: string | null }>(
      q,
      sql`SELECT metadata_hash FROM agent_services WHERE chain_id = ${ctx.chainId} AND service_id = ${serviceId}`,
    )
  )[0];
  if (!pub) {
    await q.execute(sql`DELETE FROM agent_services WHERE chain_id = ${ctx.chainId} AND service_id = ${serviceId}`);
    return;
  }
  const s = {
    agentId: String(pub.args.agentId),
    name: String(pub.args.name),
    category: String(pub.args.category),
    payTo: String(pub.args.payTo),
    price: String(pub.args.price),
    modes: String(pub.args.modes),
    endpoint: String(pub.args.endpoint),
    metadataURI: str(pub.args.metadataURI),
    metadataHash: str(pub.args.metadataHash),
    active: true,
    version: 0, // ServiceRegistry: 0 at publish, +1 on every update / payTo refresh
    updatedBlock: bn(pub),
    snap: (pub.args.__service ?? {}) as ServiceSnapshot,
  };
  for (const e of evs) {
    if (e.event_name === 'ServiceUpdated') {
      Object.assign(s, {
        version: parseInt(String(e.args.version), 10),
        payTo: String(e.args.payTo),
        price: String(e.args.price),
        modes: String(e.args.modes),
        endpoint: String(e.args.endpoint),
        metadataURI: str(e.args.metadataURI),
        metadataHash: str(e.args.metadataHash),
        updatedBlock: bn(e),
        snap: { ...s.snap, ...((e.args.__service ?? {}) as ServiceSnapshot) },
      });
    } else if (e.event_name === 'ServiceActiveSet') {
      s.active = e.args.active === true || e.args.active === 'true';
      s.updatedBlock = bn(e);
    }
  }
  const metaHash = s.metadataHash && !/^0x0{64}$/.test(s.metadataHash) ? s.metadataHash : null;
  const token = (s.snap.token ?? ctx.cfg.paymentTokens[0]?.address ?? '').toLowerCase();
  await q.execute(sql`
    INSERT INTO agent_services (chain_id, service_id, agent_id, name, category_hash, pay_to, token, price_atomic, modes,
      required_validator, min_validation_score, completion_window_s, review_window_s, endpoint, metadata_uri, metadata_hash,
      active, version, published_block, updated_block, finality)
    VALUES (${ctx.chainId}, ${serviceId}, ${s.agentId}, ${s.name}, ${s.category}, ${s.payTo.toLowerCase()}, ${token},
      ${s.price}::numeric, ${parseInt(s.modes, 10)}, ${nz(s.snap.requiredValidator)},
      ${parseInt(String(s.snap.minValidationScore ?? 0), 10)}, ${parseInt(String(s.snap.completionWindow ?? 0), 10)},
      ${parseInt(String(s.snap.reviewWindow ?? 0), 10)}, ${s.endpoint}, ${s.metadataURI || null}, ${metaHash}, ${s.active},
      ${s.version}, ${bn(pub)}, ${s.updatedBlock}, ${pub.finality})
    ON CONFLICT (chain_id, service_id) DO UPDATE SET agent_id = EXCLUDED.agent_id, name = EXCLUDED.name,
      category_hash = EXCLUDED.category_hash, pay_to = EXCLUDED.pay_to, token = EXCLUDED.token, price_atomic = EXCLUDED.price_atomic,
      modes = EXCLUDED.modes, required_validator = EXCLUDED.required_validator, min_validation_score = EXCLUDED.min_validation_score,
      completion_window_s = EXCLUDED.completion_window_s, review_window_s = EXCLUDED.review_window_s, endpoint = EXCLUDED.endpoint,
      metadata_uri = EXCLUDED.metadata_uri, metadata_hash = EXCLUDED.metadata_hash, active = EXCLUDED.active,
      version = EXCLUDED.version, published_block = EXCLUDED.published_block, updated_block = EXCLUDED.updated_block,
      finality = EXCLUDED.finality,
      metadata = CASE WHEN agent_services.metadata_hash IS DISTINCT FROM EXCLUDED.metadata_hash THEN NULL ELSE agent_services.metadata END,
      metadata_valid = CASE WHEN agent_services.metadata_hash IS DISTINCT FROM EXCLUDED.metadata_hash THEN false ELSE agent_services.metadata_valid END,
      category_slug = CASE WHEN agent_services.metadata_hash IS DISTINCT FROM EXCLUDED.metadata_hash THEN NULL ELSE agent_services.category_slug END`);
  if (metaHash && s.metadataURI && metaHash !== old?.metadata_hash) {
    await enqueue(q, 'fetch.metadata', `service:${ctx.chainId}:${serviceId}:${metaHash}`, {
      chainId: ctx.chainId,
      serviceId,
      uri: s.metadataURI,
      hash: metaHash,
    });
  }
}

// ------------------------------------------------------------------ payments, escrows, requests, disputes

const RELEASE_OUTCOME: Record<string, string> = { '1': 'confirmed', '2': 'review_timeout', '3': 'validated' };
const REFUND_OUTCOME: Record<string, string> = { '1': 'provider_cancel', '2': 'completion_timeout' };

interface RequestState {
  requestId: string;
  serviceId: string;
  provider: string;
  consumer: string | null;
  payer: string;
  /** intent.payerAgentId exactly ('0' included); with payer + requestId the request key */
  payerAgentId: string;
  mode: 'direct' | 'escrow';
  status: string;
  amount: string;
  evidenceHash: string | null;
  evidenceUri: string | null;
  validationRequestHash: string | null;
  completionDeadline: Date | null;
  reviewDeadline: Date | null;
  disputeDeadline: Date | null;
  outcome: string | null;
  payerShareBps: number | null;
  feedbackEligible: boolean;
  evidenceLevel: number | null;
  terminalAt: Date | string | null;
  lastActor: string | null;
}

/** Re-derive the payment(s) behind a request key; a request whose payment events are all gone is reset. */
async function rebuildRequestKey(q: Q, ctx: ProjectionContext, requestId: string): Promise<void> {
  const evs = await loadEvents(q, ctx.chainId, `request:${requestId}`);
  const pids = new Set(evs.map((e) => String(e.args.paymentId)).filter((p) => p !== 'undefined'));
  const known = await rows<{ payment_id: string }>(
    q,
    sql`SELECT payment_id FROM payments WHERE chain_id = ${ctx.chainId} AND request_id = ${requestId}`,
  );
  for (const k of known) pids.add(k.payment_id);
  for (const pid of pids) await rebuildPayment(q, ctx, pid);
  if (pids.size === 0) await resetRequest(q, ctx, requestId);
  // a (late or reorged) FeedbackEligible changes what counts for this request
  await recountRequestFeedback(q, ctx.chainId, requestId);
}

/** One request row: requestId is unique per (payer, payerAgentId) since, not on its own. */
interface RequestKey {
  requestId: string;
  payer: string;
  payerAgentId: string;
}

/** An API quote for exactly this request key (payment_intents.intent carries payer + payerAgentId). */
const quotedBy = (ctx: ProjectionContext) => sql`EXISTS (SELECT 1 FROM payment_intents i
    WHERE i.chain_id = ${ctx.chainId} AND i.request_id = r.request_id AND lower(i.intent->>'payer') = lower(r.payer::text)
      AND (i.intent->>'payerAgentId')::numeric = r.payer_agent_id)`;

/** The request has no payment on chain (any more): keep an API-created quote row (status back to 'paying'), else delete it.
 *  `key` = only that row; without it, every row of the requestId (all of them have lost their payments). */
async function resetRequest(q: Q, ctx: ProjectionContext, requestId: string, key?: RequestKey): Promise<void> {
  const which = key
    ? sql`r.chain_id = ${ctx.chainId} AND r.request_id = ${requestId} AND r.payer = ${key.payer.toLowerCase()}
        AND r.payer_agent_id = ${key.payerAgentId}::numeric`
    : sql`r.chain_id = ${ctx.chainId} AND r.request_id = ${requestId}`;
  await q.execute(sql`DELETE FROM service_requests r WHERE ${which} AND NOT ${quotedBy(ctx)}`);
  await q.execute(sql`
    UPDATE service_requests r SET payment_id = NULL, status = 'paying', evidence_hash = NULL, validation_request_hash = NULL,
      evidence_uri = NULL, completion_deadline = NULL, review_deadline = NULL, dispute_deadline = NULL, outcome = NULL,
      payer_share_bps = NULL, feedback_eligible = false, evidence_level = NULL, terminal_at = NULL, last_actor = NULL, updated_at = now()
    WHERE ${which}`);
}

export async function rebuildPayment(q: Q, ctx: ProjectionContext, paymentId: string): Promise<void> {
  const evs = await loadEvents(q, ctx.chainId, `payment:${paymentId}`);
  const created = evs.find((e) => e.event_name === 'PaymentSettled' || e.event_name === 'EscrowFunded');
  if (!created) {
    const prev = await rows<{ request_id: string; payer: string; payer_agent_id: string }>(
      q,
      sql`SELECT request_id, payer::text, payer_agent_id::text FROM payments WHERE chain_id = ${ctx.chainId} AND payment_id = ${paymentId}
          UNION SELECT request_id, payer::text, payer_agent_id::text FROM service_requests
            WHERE chain_id = ${ctx.chainId} AND payment_id = ${paymentId}`,
    );
    await q.execute(sql`DELETE FROM payment_receipts WHERE chain_id = ${ctx.chainId} AND payment_id = ${paymentId}`);
    await q.execute(sql`DELETE FROM disputes WHERE chain_id = ${ctx.chainId} AND payment_id = ${paymentId}`);
    await q.execute(sql`DELETE FROM payments WHERE chain_id = ${ctx.chainId} AND payment_id = ${paymentId}`);
    await q.execute(
      sql`UPDATE validation_records SET payment_id = NULL WHERE chain_id = ${ctx.chainId} AND payment_id = ${paymentId}`,
    );
    await q.execute(sql`
      UPDATE payment_intents SET status = 'submitted', updated_at = now()
      WHERE chain_id = ${ctx.chainId} AND intent_hash = ${paymentId} AND status IN ('included','confirmed')`);
    for (const p of prev)
      await resetRequest(q, ctx, p.request_id, {
        requestId: p.request_id,
        payer: p.payer,
        payerAgentId: p.payer_agent_id,
      });
    return;
  }
  const a = created.args;
  const direct = created.event_name === 'PaymentSettled';
  const amount = String(a.amount);
  let refunded = '0';
  let escrowStatus: string | null = direct ? null : 'funded';
  let receiptStatus: string | null = direct ? 'settled' : null;
  const r: RequestState = {
    requestId: String(a.requestId),
    serviceId: String(a.serviceId),
    provider: String(a.payeeAgentId),
    consumer: a.payerAgentId === '0' ? null : String(a.payerAgentId),
    payer: String(a.payer),
    payerAgentId: String(a.payerAgentId),
    mode: direct ? 'direct' : 'escrow',
    status: direct ? 'paid' : 'funded',
    amount,
    evidenceHash: null,
    evidenceUri: null,
    validationRequestHash: null,
    completionDeadline: direct ? null : secs(a.completionDeadline),
    reviewDeadline: null,
    disputeDeadline: null,
    outcome: null,
    payerShareBps: null,
    feedbackEligible: false,
    evidenceLevel: null,
    terminalAt: null,
    lastActor: null,
  };
  let dispute: {
    opener: string;
    reasonHash: string | null;
    reasonUri: string | null;
    deadline: Date | null;
    status: string;
    bps: number | null;
    ruling: string | null;
    openedBlock: number;
    resolvedBlock: number | null;
  } | null = null;
  // PaymentPolicy (M5): the session key that paid, refunds credited back to the owner, consumer actions relayed by the vault
  const policy = (ctx.cfg.contracts.paymentPolicy ?? '').toLowerCase();
  let sessionKey: string | null = null;
  let refundCredited = '0';
  let relayedBy: string | null = null;
  /** the actor of a consumer step: the session key when the vault relayed it (ConsumerActionRelayed just before), else the caller */
  const actor = (who: unknown) => {
    const a = str(who);
    if (a && relayedBy && a.toLowerCase() === policy) {
      const k = relayedBy;
      relayedBy = null;
      return k;
    }
    return a;
  };
  const terminal = (e: EventRow, status: string, outcome: string) => {
    r.status = status;
    r.outcome = outcome;
    r.terminalAt = e.block_time;
  };
  for (const e of evs) {
    const x = e.args;
    switch (e.event_name) {
      case 'DeliveryRecorded':
        r.status = 'delivered';
        r.evidenceHash = str(x.deliveryHash);
        r.evidenceUri = str(x.deliveryURI) || null;
        break;
      case 'ServiceConfirmed':
        r.lastActor = actor(x.confirmer);
        terminal(e, 'confirmed', String(x.outcome) === '2' ? 'unsatisfied' : 'satisfied');
        break;
      case 'PaymentRefunded':
        refunded = String(x.totalRefunded);
        receiptStatus = BigInt(refunded) >= BigInt(amount) ? 'refunded' : 'partially_refunded';
        if (receiptStatus === 'refunded') terminal(e, 'refunded', 'refunded');
        break;
      case 'CompletionSubmitted':
        escrowStatus = 'submitted';
        r.status = 'submitted';
        r.evidenceHash = str(x.evidenceHash);
        r.evidenceUri = str(x.evidenceURI) || null;
        r.validationRequestHash = /^0x0{64}$/.test(String(x.validationRequestHash))
          ? null
          : str(x.validationRequestHash);
        r.reviewDeadline = secs(x.reviewDeadline);
        break;
      case 'CompletionConfirmed':
        r.lastActor = actor(x.confirmer);
        break;
      case 'EscrowReleased':
        escrowStatus = 'released';
        terminal(e, 'released', RELEASE_OUTCOME[String(x.reason)] ?? 'confirmed');
        break;
      case 'EscrowRefunded':
        escrowStatus = 'refunded';
        refunded = String(x.amount);
        terminal(e, 'refunded', REFUND_OUTCOME[String(x.reason)] ?? 'refunded');
        break;
      case 'DisputeOpened':
        escrowStatus = 'disputed';
        r.status = 'disputed';
        r.disputeDeadline = secs(x.disputeDeadline);
        r.lastActor = actor(x.opener);
        dispute = {
          opener: String(x.opener),
          reasonHash: str(x.reasonHash),
          reasonUri: str(x.reasonURI) || null,
          deadline: secs(x.disputeDeadline),
          status: 'open',
          bps: null,
          ruling: null,
          openedBlock: bn(e),
          resolvedBlock: null,
        };
        break;
      case 'DisputeResolved': {
        escrowStatus = 'resolved';
        refunded = String(x.toPayer);
        r.payerShareBps = parseInt(String(x.payerShareBps), 10);
        terminal(e, 'resolved', 'dispute_resolved');
        if (dispute) {
          const byTimeout = x.byTimeout === true || x.byTimeout === 'true';
          dispute.status = byTimeout ? 'resolved_timeout' : 'resolved';
          dispute.bps = r.payerShareBps;
          dispute.ruling = /^0x0{64}$/.test(String(x.rulingHash)) ? null : str(x.rulingHash);
          dispute.resolvedBlock = bn(e);
        }
        break;
      }
      case 'FeedbackEligible':
        r.feedbackEligible = true;
        r.evidenceLevel = parseInt(String(x.evidenceLevel), 10);
        break;
      case 'PolicySpend':
        sessionKey = String(x.sessionKey).toLowerCase();
        break;
      case 'RefundCredited':
        refundCredited = String(x.totalCredited);
        break;
      case 'ConsumerActionRelayed':
        relayedBy = String(x.sessionKey).toLowerCase();
        break;
      default:
        break;
    }
  }
  const relayer = nz(a.relayer);
  // an EOA payer (not the PaymentPolicy vault) is a graph node; backfill its funding history once
  if (!sessionKey)
    await enqueueOnce(q, 'funding.backfill', fundingJobKey(ctx.chainId, r.payer), {
      chainId: ctx.chainId,
      address: r.payer.toLowerCase(),
    });
  await q.execute(sql`
    INSERT INTO payments (chain_id, payment_id, request_id, service_id, mode, payer, payer_agent_id, payee_agent_id, pay_to, token,
      amount_atomic, refunded_atomic, relayer, session_key, refund_credited_atomic, escrow_status, receipt_status, contract, block_number,
      block_hash, tx_hash, log_index, block_time, finality, removed)
    VALUES (${ctx.chainId}, ${paymentId}, ${r.requestId}, ${r.serviceId}, ${r.mode}, ${r.payer.toLowerCase()}, ${String(a.payerAgentId)},
      ${String(a.payeeAgentId)}, ${String(a.payTo).toLowerCase()}, ${(ctx.cfg.paymentTokens[0]?.address ?? '').toLowerCase()},
      ${amount}::numeric, ${refunded}::numeric, ${relayer}, ${sessionKey}, ${refundCredited}::numeric, ${escrowStatus}, ${receiptStatus},
      ${created.address}, ${bn(created)},
      ${created.block_hash}, ${created.tx_hash}, ${created.log_index}, ${iso(created.block_time)}, ${created.finality}, false)
    ON CONFLICT (chain_id, payment_id) DO UPDATE SET request_id = EXCLUDED.request_id, service_id = EXCLUDED.service_id,
      mode = EXCLUDED.mode, payer = EXCLUDED.payer, payer_agent_id = EXCLUDED.payer_agent_id, payee_agent_id = EXCLUDED.payee_agent_id,
      pay_to = EXCLUDED.pay_to, token = EXCLUDED.token, amount_atomic = EXCLUDED.amount_atomic, refunded_atomic = EXCLUDED.refunded_atomic,
      relayer = EXCLUDED.relayer, session_key = EXCLUDED.session_key, refund_credited_atomic = EXCLUDED.refund_credited_atomic,
      escrow_status = EXCLUDED.escrow_status, receipt_status = EXCLUDED.receipt_status,
      contract = EXCLUDED.contract, block_number = EXCLUDED.block_number, block_hash = EXCLUDED.block_hash, tx_hash = EXCLUDED.tx_hash,
      log_index = EXCLUDED.log_index, block_time = EXCLUDED.block_time, finality = EXCLUDED.finality, removed = false`);
  const rc = (a.__receipt ?? {}) as { gasUsed?: string; effectiveGasPrice?: string };
  const confirmations = Math.max(0, ctx.head - bn(created) + 1);
  await q.execute(sql`
    INSERT INTO payment_receipts (chain_id, payment_id, tx_hash, block_number, block_time, gas_used, effective_gas_price, explorer_url,
      confirmations, finality, updated_at)
    VALUES (${ctx.chainId}, ${paymentId}, ${created.tx_hash}, ${bn(created)}, ${iso(created.block_time)}, ${rc.gasUsed ?? null},
      ${rc.effectiveGasPrice ?? null}, ${explorerLink(ctx.cfg, 'tx', created.tx_hash) || null}, ${confirmations}, ${created.finality}, now())
    ON CONFLICT (chain_id, payment_id) DO UPDATE SET tx_hash = EXCLUDED.tx_hash, block_number = EXCLUDED.block_number,
      block_time = EXCLUDED.block_time, gas_used = EXCLUDED.gas_used, effective_gas_price = EXCLUDED.effective_gas_price,
      explorer_url = EXCLUDED.explorer_url, confirmations = EXCLUDED.confirmations, finality = EXCLUDED.finality, updated_at = now()`);
  await q.execute(sql`
    INSERT INTO service_requests (chain_id, request_id, payment_id, service_id, provider_agent_id, consumer_agent_id, payer,
      payer_agent_id, mode, status,
      amount_atomic, evidence_hash, validation_request_hash, evidence_uri, completion_deadline, review_deadline, dispute_deadline,
      outcome, payer_share_bps, feedback_eligible, evidence_level, terminal_at, last_actor, updated_at)
    VALUES (${ctx.chainId}, ${r.requestId}, ${paymentId}, ${r.serviceId}, ${r.provider}, ${r.consumer}, ${r.payer.toLowerCase()},
      ${r.payerAgentId}::numeric, ${r.mode}, ${r.status}, ${amount}::numeric, ${r.evidenceHash}, ${r.validationRequestHash}, ${r.evidenceUri},
      ${iso(r.completionDeadline)}, ${iso(r.reviewDeadline)}, ${iso(r.disputeDeadline)}, ${r.outcome}, ${r.payerShareBps},
      ${r.feedbackEligible}, ${r.evidenceLevel}, ${iso(r.terminalAt)}, ${r.lastActor ? r.lastActor.toLowerCase() : null}, now())
    ON CONFLICT (chain_id, request_id, payer, payer_agent_id) DO UPDATE SET payment_id = EXCLUDED.payment_id,
      service_id = EXCLUDED.service_id, provider_agent_id = EXCLUDED.provider_agent_id, consumer_agent_id = EXCLUDED.consumer_agent_id,
      mode = EXCLUDED.mode, status = EXCLUDED.status, amount_atomic = EXCLUDED.amount_atomic, evidence_hash = EXCLUDED.evidence_hash,
      validation_request_hash = EXCLUDED.validation_request_hash, evidence_uri = EXCLUDED.evidence_uri,
      completion_deadline = EXCLUDED.completion_deadline, review_deadline = EXCLUDED.review_deadline,
      dispute_deadline = EXCLUDED.dispute_deadline, outcome = EXCLUDED.outcome, payer_share_bps = EXCLUDED.payer_share_bps,
      feedback_eligible = EXCLUDED.feedback_eligible, evidence_level = EXCLUDED.evidence_level, terminal_at = EXCLUDED.terminal_at,
      last_actor = EXCLUDED.last_actor, updated_at = now()`);
  if (dispute) {
    const d = dispute;
    await q.execute(sql`
      INSERT INTO disputes (chain_id, payment_id, request_id, opener, reason_hash, reason_uri, status, dispute_deadline, payer_share_bps,
        ruling_hash, opened_block, resolved_block)
      VALUES (${ctx.chainId}, ${paymentId}, ${r.requestId}, ${d.opener.toLowerCase()}, ${d.reasonHash}, ${d.reasonUri}, ${d.status},
        ${iso(d.deadline)}, ${d.bps}, ${d.ruling}, ${d.openedBlock}, ${d.resolvedBlock})
      ON CONFLICT (chain_id, payment_id) DO UPDATE SET request_id = EXCLUDED.request_id, opener = EXCLUDED.opener,
        reason_hash = EXCLUDED.reason_hash, reason_uri = EXCLUDED.reason_uri, status = EXCLUDED.status,
        dispute_deadline = EXCLUDED.dispute_deadline, payer_share_bps = EXCLUDED.payer_share_bps, ruling_hash = EXCLUDED.ruling_hash,
        opened_block = EXCLUDED.opened_block, resolved_block = EXCLUDED.resolved_block`);
  } else {
    await q.execute(sql`DELETE FROM disputes WHERE chain_id = ${ctx.chainId} AND payment_id = ${paymentId}`);
  }
  await q.execute(sql`
    UPDATE payment_intents SET status = ${created.finality === 'included' ? 'included' : 'confirmed'}::intent_status,
      tx_hash = coalesce(tx_hash, ${created.tx_hash}), updated_at = now()
    WHERE chain_id = ${ctx.chainId} AND intent_hash = ${paymentId} AND status IN ('signed','submitted','included','confirmed')`);
  if (r.validationRequestHash) {
    await q.execute(sql`
      UPDATE validation_records SET payment_id = ${paymentId} WHERE chain_id = ${ctx.chainId} AND request_hash = ${r.validationRequestHash}`);
  }
  if (r.evidenceHash && r.evidenceUri) {
    await enqueue(q, 'fetch.evidence', `evidence:${r.evidenceHash}`, {
      chainId: ctx.chainId,
      kind: 'evidence',
      paymentId,
      uri: r.evidenceUri,
      hash: r.evidenceHash,
    });
  }
}

// ------------------------------------------------------------------ reputation (ReputationRegistry)

/** `tag2` = "cp:" + requestId. */
export function parseRequestTag(tag2: unknown): string | null {
  const m = /^cp:(0x[0-9a-fA-F]{64})$/.exec(String(tag2 ?? ''));
  return m ? m[1]!.toLowerCase() : null;
}

export async function rebuildFeedback(q: Q, ctx: ProjectionContext, id: string): Promise<void> {
  const [agentId, client, index] = id.split(':') as [string, string, string];
  const evs = await loadEvents(q, ctx.chainId, `feedback:${id}`);
  const fb = evs.find((e) => e.event_name === 'NewFeedback');
  await q.execute(sql`
    DELETE FROM reputation_responses WHERE chain_id = ${ctx.chainId} AND agent_id = ${agentId} AND client = ${client}
      AND feedback_index = ${index}`);
  if (!fb) {
    const gone = (
      await q.execute(sql`
        DELETE FROM reputation_feedback WHERE chain_id = ${ctx.chainId} AND agent_id = ${agentId} AND client = ${client}
          AND feedback_index = ${index} RETURNING request_id`)
    ).rows[0] as { request_id: string | null } | undefined;
    if (gone?.request_id) await recountRequestFeedback(q, ctx.chainId, gone.request_id); // a reorged-away entry frees its slot
    return;
  }
  const x = fb.args;
  const revoked = evs.some((e) => e.event_name === 'FeedbackRevoked');
  const hash = /^0x0{64}$/.test(String(x.feedbackHash)) ? null : str(x.feedbackHash);
  await q.execute(sql`
    INSERT INTO reputation_feedback (chain_id, agent_id, client, feedback_index, value, value_decimals, tag1, tag2, endpoint, feedback_uri,
      feedback_hash, request_id, revoked, block_number, block_hash, tx_hash, log_index, block_time, finality, removed)
    VALUES (${ctx.chainId}, ${agentId}, ${client}, ${index}, ${String(x.value)}::numeric, ${parseInt(String(x.valueDecimals), 10)},
      ${str(x.tag1)}, ${str(x.tag2)}, ${str(x.endpoint)}, ${str(x.feedbackURI) || null}, ${hash}, ${parseRequestTag(x.tag2)},
      ${revoked}, ${bn(fb)}, ${fb.block_hash}, ${fb.tx_hash}, ${fb.log_index}, ${iso(fb.block_time)}, ${fb.finality}, false)
    ON CONFLICT (chain_id, agent_id, client, feedback_index) DO UPDATE SET value = EXCLUDED.value,
      value_decimals = EXCLUDED.value_decimals, tag1 = EXCLUDED.tag1, tag2 = EXCLUDED.tag2, endpoint = EXCLUDED.endpoint,
      feedback_uri = EXCLUDED.feedback_uri, feedback_hash = EXCLUDED.feedback_hash, request_id = EXCLUDED.request_id,
      revoked = EXCLUDED.revoked, block_number = EXCLUDED.block_number, block_hash = EXCLUDED.block_hash, tx_hash = EXCLUDED.tx_hash,
      log_index = EXCLUDED.log_index, block_time = EXCLUDED.block_time, finality = EXCLUDED.finality, removed = false`);
  for (const e of evs.filter((y) => y.event_name === 'ResponseAppended')) {
    const y = e.args;
    await q.execute(sql`
      INSERT INTO reputation_responses (chain_id, agent_id, client, feedback_index, responder, response_uri, response_hash,
        block_number, block_hash, tx_hash, log_index, block_time, finality)
      VALUES (${ctx.chainId}, ${agentId}, ${client}, ${index}, ${String(y.responder).toLowerCase()}, ${str(y.responseURI) || null},
        ${/^0x0{64}$/.test(String(y.responseHash)) ? null : str(y.responseHash)}, ${bn(e)}, ${e.block_hash}, ${e.tx_hash},
        ${e.log_index}, ${iso(e.block_time)}, ${e.finality})`);
  }
  // counting rules over every feedback entry of this requestId
  const rid = parseRequestTag(x.tag2);
  if (rid) await recountRequestFeedback(q, ctx.chainId, rid);
  else await markNoEligibility(q, ctx.chainId, agentId, client, index);
  const uri = str(x.feedbackURI);
  if (uri && hash) {
    await enqueue(q, 'fetch.evidence', `feedback:${ctx.chainId}:${id}`, {
      chainId: ctx.chainId,
      kind: 'feedback',
      feedback: { agentId, client, index },
      uri,
      hash,
    });
  }
}

// ------------------------------------------------------------------ validation (ValidationRegistry)

export async function rebuildValidation(q: Q, ctx: ProjectionContext, requestHash: string): Promise<void> {
  const evs = await loadEvents(q, ctx.chainId, `validation:${requestHash}`);
  const req = evs.find((e) => e.event_name === 'ValidationRequest');
  if (!req) {
    await q.execute(
      sql`DELETE FROM validation_records WHERE chain_id = ${ctx.chainId} AND request_hash = ${requestHash}`,
    );
    return;
  }
  const resp = evs.filter((e) => e.event_name === 'ValidationResponse').pop();
  const y = resp?.args;
  await q.execute(sql`
    INSERT INTO validation_records (chain_id, request_hash, agent_id, validator, request_uri, payment_id, response, response_uri,
      response_hash, tag, requested_at, responded_at, block_number, block_hash, tx_hash, log_index, block_time, finality, removed)
    VALUES (${ctx.chainId}, ${requestHash}, ${String(req.args.agentId)}, ${String(req.args.validatorAddress).toLowerCase()},
      ${str(req.args.requestURI)},
      (SELECT payment_id FROM service_requests WHERE chain_id = ${ctx.chainId} AND validation_request_hash = ${requestHash} LIMIT 1),
      ${y ? parseInt(String(y.response), 10) : null}, ${y ? str(y.responseURI) || null : null},
      ${y && !/^0x0{64}$/.test(String(y.responseHash)) ? str(y.responseHash) : null}, ${y ? str(y.tag) || null : null},
      ${iso(req.block_time)}, ${resp ? iso(resp.block_time) : null}, ${bn(req)}, ${req.block_hash}, ${req.tx_hash}, ${req.log_index},
      ${iso(req.block_time)}, ${req.finality}, false)
    ON CONFLICT (chain_id, request_hash) DO UPDATE SET agent_id = EXCLUDED.agent_id, validator = EXCLUDED.validator,
      request_uri = EXCLUDED.request_uri, payment_id = EXCLUDED.payment_id, response = EXCLUDED.response,
      response_uri = EXCLUDED.response_uri, response_hash = EXCLUDED.response_hash, tag = EXCLUDED.tag,
      requested_at = EXCLUDED.requested_at, responded_at = EXCLUDED.responded_at, block_number = EXCLUDED.block_number,
      block_hash = EXCLUDED.block_hash, tx_hash = EXCLUDED.tx_hash, log_index = EXCLUDED.log_index, block_time = EXCLUDED.block_time,
      finality = EXCLUDED.finality, removed = false`);
}

// ------------------------------------------------------------------ TrustScoreRegistry

/** ScoreCommitted → trust_commitments (latest per agent) + trust_scores.committed_tx/at of the committed model version. */
export async function rebuildTrustCommitment(q: Q, ctx: ProjectionContext, agentId: string): Promise<void> {
  const evs = (await loadEvents(q, ctx.chainId, `trust:${agentId}`)).filter((e) => e.event_name === 'ScoreCommitted');
  const last = evs[evs.length - 1];
  if (!last) {
    await q.execute(sql`DELETE FROM trust_commitments WHERE chain_id = ${ctx.chainId} AND agent_id = ${agentId}`);
    await q.execute(sql`UPDATE trust_scores SET committed_tx = NULL, committed_at = NULL
      WHERE chain_id = ${ctx.chainId} AND agent_id = ${agentId}`);
    return;
  }
  const x = last.args;
  await q.execute(sql`
    INSERT INTO trust_commitments (chain_id, agent_id, model_version, score, confidence, risk_flags_mask, computed_at, evidence_root,
      block_number, block_hash, tx_hash, log_index, block_time, finality, removed)
    VALUES (${ctx.chainId}, ${agentId}, ${parseInt(String(x.modelVersion), 10)}, ${parseInt(String(x.score), 10)},
      ${parseInt(String(x.confidence), 10)}, ${parseInt(String(x.riskFlags), 10)}, ${iso(secs(x.computedAt))}, ${str(x.evidenceRoot)},
      ${bn(last)}, ${last.block_hash}, ${last.tx_hash}, ${last.log_index}, ${iso(last.block_time)}, ${last.finality}, false)
    ON CONFLICT (chain_id, agent_id) DO UPDATE SET model_version = EXCLUDED.model_version, score = EXCLUDED.score,
      confidence = EXCLUDED.confidence, risk_flags_mask = EXCLUDED.risk_flags_mask, computed_at = EXCLUDED.computed_at,
      evidence_root = EXCLUDED.evidence_root, block_number = EXCLUDED.block_number, block_hash = EXCLUDED.block_hash,
      tx_hash = EXCLUDED.tx_hash, log_index = EXCLUDED.log_index, block_time = EXCLUDED.block_time, finality = EXCLUDED.finality,
      removed = false`);
  await q.execute(sql`
    UPDATE trust_scores SET committed_tx = ${last.tx_hash}, committed_at = ${iso(last.block_time)}
    WHERE chain_id = ${ctx.chainId} AND agent_id = ${agentId} AND model_version = ${parseInt(String(x.modelVersion), 10)}`);
}

/** ModelRegistered → trust_models */
export async function rebuildTrustModel(q: Q, ctx: ProjectionContext, version: string): Promise<void> {
  const ev = (await loadEvents(q, ctx.chainId, `model:${version}`)).find((e) => e.event_name === 'ModelRegistered');
  if (!ev) {
    await q.execute(
      sql`DELETE FROM trust_models WHERE chain_id = ${ctx.chainId} AND model_version = ${parseInt(version, 10)}`,
    );
    return;
  }
  await q.execute(sql`
    INSERT INTO trust_models (chain_id, model_version, spec_hash, block_number, block_hash, tx_hash, log_index, block_time, finality, removed)
    VALUES (${ctx.chainId}, ${parseInt(version, 10)}, ${str(ev.args.specHash)}, ${bn(ev)}, ${ev.block_hash}, ${ev.tx_hash},
      ${ev.log_index}, ${iso(ev.block_time)}, ${ev.finality}, false)
    ON CONFLICT (chain_id, model_version) DO UPDATE SET spec_hash = EXCLUDED.spec_hash, block_number = EXCLUDED.block_number,
      block_hash = EXCLUDED.block_hash, tx_hash = EXCLUDED.tx_hash, log_index = EXCLUDED.log_index, block_time = EXCLUDED.block_time,
      finality = EXCLUDED.finality, removed = false`);
}

// ------------------------------------------------------------------ PaymentPolicy

const add = (a: string, b: string) => (BigInt(a) + BigInt(b)).toString();
const sub = (a: string, b: string) => (BigInt(a) - BigInt(b)).toString();

/**
 * SessionCreated / SessionUpdated / SessionRevoked / RecipientsSet / CategoriesSet / PolicySpend → spending_policies (+ the owner's
 * frozen flag from its Frozen events) and policy_allowlists (last write per value wins). No session events left → rows deleted.
 */
export async function rebuildSession(q: Q, ctx: ProjectionContext, sessionKey: string): Promise<void> {
  const key = sessionKey.toLowerCase();
  const evs = await loadEvents(q, ctx.chainId, `session:${key}`);
  await q.execute(sql`DELETE FROM policy_allowlists WHERE chain_id = ${ctx.chainId} AND session_key = ${key}`);
  const created = evs.find((e) => e.event_name === 'SessionCreated');
  if (!created) {
    await q.execute(sql`DELETE FROM spending_policies WHERE chain_id = ${ctx.chainId} AND session_key = ${key}`);
    return;
  }
  const owner = String(created.args.owner).toLowerCase();
  let config = created.args.cfg as Record<string, unknown>;
  let active = true;
  let spent = '0';
  const allow = new Map<string, boolean>(); // `${kind}:${value}`
  for (const e of evs) {
    const x = e.args;
    switch (e.event_name) {
      case 'SessionUpdated':
        config = x.cfg as Record<string, unknown>;
        break;
      case 'SessionRevoked':
        active = false;
        break;
      case 'RecipientsSet':
        for (const id of x.agentIds as unknown as string[]) allow.set(`recipient:${id}`, x.allowed === true);
        break;
      case 'CategoriesSet':
        for (const c of x.categories as unknown as string[])
          allow.set(`category:${c.toLowerCase()}`, x.allowed === true);
        break;
      case 'PolicySpend':
        spent = add(spent, String(x.amount));
        break;
      default:
        break;
    }
  }
  const frozen = await ownerFrozen(q, ctx, owner);
  const last = evs[evs.length - 1]!;
  const cfgJson = Object.fromEntries(
    Object.entries(config).map(([k, v]) => [k, typeof v === 'boolean' ? v : String(v)]),
  );
  await q.execute(sql`
    INSERT INTO spending_policies (chain_id, session_key, owner, agent_id, config, spent_total_atomic, active, frozen, created_block,
      updated_block, block_number, block_hash, tx_hash, log_index, block_time, finality, removed)
    VALUES (${ctx.chainId}, ${key}, ${owner}, ${String(created.args.agentId)}, ${JSON.stringify(cfgJson)}::jsonb, ${spent}::numeric,
      ${active}, ${frozen}, ${bn(created)}, ${bn(last)}, ${bn(last)}, ${last.block_hash}, ${last.tx_hash}, ${last.log_index},
      ${iso(last.block_time)}, ${last.finality}, false)
    ON CONFLICT (chain_id, session_key) DO UPDATE SET owner = EXCLUDED.owner, agent_id = EXCLUDED.agent_id, config = EXCLUDED.config,
      spent_total_atomic = EXCLUDED.spent_total_atomic, active = EXCLUDED.active, frozen = EXCLUDED.frozen,
      created_block = EXCLUDED.created_block, updated_block = EXCLUDED.updated_block, block_number = EXCLUDED.block_number,
      block_hash = EXCLUDED.block_hash, tx_hash = EXCLUDED.tx_hash, log_index = EXCLUDED.log_index, block_time = EXCLUDED.block_time,
      finality = EXCLUDED.finality, removed = false`);
  for (const [k, allowed] of allow) {
    const [kind, ...v] = k.split(':');
    await q.execute(sql`
      INSERT INTO policy_allowlists (chain_id, session_key, kind, value, allowed)
      VALUES (${ctx.chainId}, ${key}, ${kind}, ${v.join(':')}, ${allowed})`);
  }
}

async function ownerFrozen(q: Q, ctx: ProjectionContext, owner: string): Promise<boolean> {
  const frozen = (await loadEvents(q, ctx.chainId, `policy-owner:${owner}`)).filter((e) => e.event_name === 'Frozen');
  const last = frozen[frozen.length - 1];
  return last ? last.args.frozen === true : false;
}

/**
 * Deposited − Withdrawn − PolicySpend + RefundCredited → policy_balances (the vault's balanceOf[owner]); Frozen → policy_balances.frozen
 * and spending_policies.frozen of every session of the owner (I-3: Σ balances = the vault's token balance without stray transfers).
 */
export async function rebuildPolicyOwner(q: Q, ctx: ProjectionContext, ownerAddr: string): Promise<void> {
  const owner = ownerAddr.toLowerCase();
  const evs = await loadEvents(q, ctx.chainId, `policy-owner:${owner}`);
  if (evs.length === 0) {
    await q.execute(sql`DELETE FROM policy_balances WHERE chain_id = ${ctx.chainId} AND owner = ${owner}`);
    await q.execute(
      sql`UPDATE spending_policies SET frozen = false WHERE chain_id = ${ctx.chainId} AND owner = ${owner}`,
    );
    return;
  }
  let balance = '0';
  let frozen = false;
  for (const e of evs) {
    const x = e.args;
    switch (e.event_name) {
      case 'Deposited':
        balance = add(balance, String(x.amount));
        break;
      case 'Withdrawn':
      case 'PolicySpend':
        balance = sub(balance, String(x.amount));
        break;
      case 'RefundCredited':
        balance = add(balance, String(x.amount));
        break;
      case 'Frozen':
        frozen = x.frozen === true;
        break;
      default:
        break;
    }
  }
  await q.execute(sql`
    INSERT INTO policy_balances (chain_id, owner, balance_atomic, frozen, updated_block)
    VALUES (${ctx.chainId}, ${owner}, ${balance}::numeric, ${frozen}, ${bn(evs[evs.length - 1]!)})
    ON CONFLICT (chain_id, owner) DO UPDATE SET balance_atomic = EXCLUDED.balance_atomic, frozen = EXCLUDED.frozen,
      updated_block = EXCLUDED.updated_block`);
  await q.execute(
    sql`UPDATE spending_policies SET frozen = ${frozen} WHERE chain_id = ${ctx.chainId} AND owner = ${owner}`,
  );
}
