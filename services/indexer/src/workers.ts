/**
 * Off-chain fetch workers on the Postgres `jobs` queue (claimed with SKIP LOCKED):
 *   fetch.registration  GET agentURI → agent-registration schema → card_valid, display fields; /.well-known check → domain_verified
 *   fetch.metadata      GET metadataURI → keccak256(bytes) == metadataHash → metadata_valid (+ category slug if keccak(slug) matches)
 *   fetch.evidence      GET evidence / feedback file → keccak256 check → evidence_objects / reputation_feedback.file_ok
 *   probe.service       HEAD/GET the endpoint every PROBE_INTERVAL_S (no payment) → service_probes, availability_24h
 *   funding.backfill    inbound native + tUSD8 history of one address (Blockscout, or a token getLogs scan without an explorer)
 * → funding_transfers → agent_wallets.first_funder
 * Documents of the ChainPe content-addressed store (`<storeBaseUrl>/v1/evidence/<hash>`, the API's PUBLIC_BASE_URL) are read from
 * `evidence_objects` and hash-checked first, like the validator does; every other fetch goes through the SSRF-guarded client. Network errors retry 1 m, 5 m, 30 m, then every 6 h; a hash mismatch or a
 * schema failure is a result (stored), not an error.
 */
import { recountRequestFeedback } from './reputation.ts';
import { sql } from 'drizzle-orm';
import { keccak256, toBytes, type Address, type PublicClient } from 'viem';
import { claim, complete, enqueue, enqueueOnce, fail, type Db, type Job, type QueueName } from '@chainpe-aevum/db';
import { paymentToken, validateDocument, type NetworkConfig } from '@chainpe-aevum/shared';
import { safeFetch, safeFetchJson, parseJsonLimited, type SafeFetchOptions } from '@chainpe-aevum/shared/node';
import { backfillAddress, BlockscoutClient, firstFunderOf, FUNDING_ANCESTOR_DEPTH } from './funding.ts';
import { fundingJobKey } from './projections.ts';

export interface WorkerContext {
  db: Db;
  cfg: NetworkConfig;
  /** SSRF options; local mode (network `local`) allows http and 127.0.0.1. */
  fetchOptions?: SafeFetchOptions;
  now?: () => Date;
  /** funding.backfill without an explorer API (local network): token getLogs scan over this client. */
  client?: PublicClient;
  /** funding.backfill explorer client; default: one per context from cfg.explorerApiUrl (keeps its rate limit). */
  blockscout?: BlockscoutClient;
  /** the API's PUBLIC_BASE_URL: URIs under `<base>/v1/evidence/<hash>` are read from the shared `evidence_objects` store */
  storeBaseUrl?: string;
}

/**
 * A document of this deployment's content-addressed store, read from `evidence_objects` and checked against the hash in its URI;
 * null when `uri` is not a store URI of `ctx.storeBaseUrl`, or the store does not hold it (the caller then fetches the URI).
 */
export async function fromStore(ctx: WorkerContext, uri: string): Promise<Uint8Array | null> {
  if (!ctx.storeBaseUrl) return null;
  let u: URL, base: URL;
  try {
    u = new URL(uri);
    base = new URL(ctx.storeBaseUrl);
  } catch {
    return null;
  }
  const m = /^\/v1\/evidence\/(0x[0-9a-fA-F]{64})$/.exec(u.pathname);
  if (u.origin !== base.origin || !m || u.search) return null;
  const h = m[1]!.toLowerCase();
  const row = (await ctx.db.execute(sql`SELECT body FROM evidence_objects WHERE hash = ${h}`)).rows[0] as
    { body: Buffer } | undefined;
  if (!row) return null;
  const bytes = new Uint8Array(row.body);
  return keccak256(bytes) === h ? bytes : null;
}

/** Store first, else the SSRF-guarded fetch (non-2xx → retryable error). */
async function getDocument(ctx: WorkerContext, uri: string): Promise<Uint8Array> {
  const stored = await fromStore(ctx, uri);
  if (stored) return stored;
  const r = await safeFetch(uri, opts(ctx));
  if (r.status < 200 || r.status >= 300) throw new Error(`HTTP ${r.status}`);
  return r.body;
}

export function fetchOptionsFor(cfg: NetworkConfig): SafeFetchOptions {
  return cfg.id === 'local' ? { allowHttp: true, allowPrivate: true } : {};
}

const opts = (ctx: WorkerContext) => ctx.fetchOptions ?? fetchOptionsFor(ctx.cfg);

/** fetch.registration: { chainId, agentId, uri } */
export async function processRegistration(
  ctx: WorkerContext,
  job: Job<{ chainId: number; agentId: string; uri: string }>,
) {
  const stored = await fromStore(ctx, job.payload.uri);
  const json = stored
    ? parseJsonLimited(Buffer.from(stored).toString('utf8'))
    : (await safeFetchJson(job.payload.uri, opts(ctx))).json;
  const v = validateDocument('agent-registration', json);
  const doc = (v.ok ? json : {}) as {
    name?: string;
    description?: string;
    image?: string;
    active?: boolean;
    services?: Array<{ name: string; endpoint: string }>;
    registrations?: Array<{ agentId: number; agentRegistry: string }>;
    chainpe?: { capabilities?: string[] };
  };
  const registry = ctx.cfg.contracts.identityRegistry?.toLowerCase();
  // the file must name this agent on this registry (eip155:<chain>:<registry>)
  const names = (doc.registrations ?? []).some(
    (r) =>
      String(r.agentId) === job.payload.agentId &&
      r.agentRegistry.toLowerCase() === `eip155:${ctx.cfg.chainId}:${registry}`,
  );
  const cardValid = v.ok && names;
  let domainVerified = false;
  if (cardValid) {
    const endpoint = doc.services?.find((s) => /^https?:\/\//.test(s.endpoint))?.endpoint;
    if (endpoint) {
      try {
        const wk = new URL('/.well-known/agent-registration.json', endpoint).href;
        const r = await safeFetchJson(wk, opts(ctx));
        domainVerified = JSON.stringify(r.json) === JSON.stringify(json);
      } catch {
        domainVerified = false; // optional proof: absence is not an error
      }
    }
  }
  await ctx.db.execute(sql`
    UPDATE agents SET card_valid = ${cardValid}, domain_verified = ${domainVerified},
      name = ${cardValid ? (doc.name ?? null) : null}, description = ${cardValid ? (doc.description ?? null) : null},
      image_url = ${cardValid && doc.image?.startsWith('https://') ? doc.image : null},
      capabilities = ${`{${(cardValid ? (doc.chainpe?.capabilities ?? []) : []).map((c) => `"${c.replace(/["\\]/g, '')}"`).join(',')}}`}::text[],
      active = ${cardValid ? doc.active !== false : true}
    WHERE chain_id = ${job.payload.chainId} AND agent_id = ${job.payload.agentId} AND agent_uri = ${job.payload.uri}`);
  return { cardValid, domainVerified, schemaErrors: v.ok ? [] : v.errors };
}

/** fetch.metadata: { chainId, serviceId, uri, hash } */
export async function processMetadata(
  ctx: WorkerContext,
  job: Job<{ chainId: number; serviceId: string; uri: string; hash: string }>,
) {
  const r = { body: await getDocument(ctx, job.payload.uri) };
  const actual = keccak256(r.body);
  const hashOk = actual === job.payload.hash.toLowerCase();
  let json: unknown = null;
  let schemaOk = false;
  if (hashOk) {
    try {
      json = parseJsonLimited(Buffer.from(r.body).toString('utf8'));
      schemaOk = validateDocument('service-metadata', json).ok;
    } catch {
      schemaOk = false;
    }
  }
  const valid = hashOk && schemaOk;
  const category = valid ? String((json as { category?: string }).category ?? '') : '';
  await ctx.db.execute(sql`
    UPDATE agent_services SET metadata_valid = ${valid}, metadata = ${valid ? JSON.stringify(json) : null}::jsonb,
      category_slug = CASE WHEN ${category} <> '' AND category_hash = ${keccak256(toBytes(category))} THEN ${category} ELSE NULL END
    WHERE chain_id = ${job.payload.chainId} AND service_id = ${job.payload.serviceId} AND metadata_hash = ${job.payload.hash.toLowerCase()}`);
  return { hashOk, schemaOk, actual };
}

/** fetch.evidence: { chainId, kind: 'evidence'|'feedback', uri, hash, paymentId?, feedback? } */
export async function processEvidence(
  ctx: WorkerContext,
  job: Job<{
    chainId: number;
    kind: 'evidence' | 'feedback';
    uri: string;
    hash: string;
    paymentId?: string;
    feedback?: { agentId: string; client: string; index: string };
  }>,
) {
  const r = { body: await getDocument(ctx, job.payload.uri) };
  const hashOk = keccak256(r.body) === job.payload.hash.toLowerCase();
  let json: unknown = null;
  try {
    json = parseJsonLimited(Buffer.from(r.body).toString('utf8'));
  } catch {
    // not JSON: schemaOk stays false
  }
  const schema = job.payload.kind === 'feedback' ? 'feedback' : 'evidence';
  const schemaOk = json !== null && validateDocument(schema, json).ok;
  if (job.payload.kind === 'feedback' && job.payload.feedback) {
    const f = job.payload.feedback;
    await ctx.db.execute(sql`
      UPDATE reputation_feedback SET file_ok = ${hashOk && schemaOk}, file_json = ${hashOk ? JSON.stringify(json) : null}::jsonb
      WHERE chain_id = ${job.payload.chainId} AND agent_id = ${f.agentId} AND client = ${f.client} AND feedback_index = ${f.index}`);
    // HASH_MISMATCH / FILE_UNAVAILABLE depend on the fetch result: recount this request's feedback
    const row = (
      await ctx.db.execute(sql`SELECT request_id FROM reputation_feedback
        WHERE chain_id = ${job.payload.chainId} AND agent_id = ${f.agentId} AND client = ${f.client} AND feedback_index = ${f.index}`)
    ).rows[0] as { request_id: string | null } | undefined;
    if (row?.request_id) await recountRequestFeedback(ctx.db, job.payload.chainId, row.request_id);
  } else if (hashOk && r.body.length <= 262_144) {
    await ctx.db.execute(sql`
      INSERT INTO evidence_objects (hash, media_type, size, body)
      VALUES (${job.payload.hash.toLowerCase()}, 'application/json', ${r.body.length}, ${Buffer.from(r.body)})
      ON CONFLICT (hash) DO NOTHING`);
  }
  if (!hashOk) {
    await ctx.db.execute(sql`
      INSERT INTO audit_log (actor, action, subject, details)
      VALUES ('system:fetch.evidence', 'hash_mismatch', ${job.payload.paymentId ?? job.payload.uri},
        ${JSON.stringify({ kind: job.payload.kind, uri: job.payload.uri, expected: job.payload.hash })}::jsonb)`);
  }
  return { hashOk, schemaOk };
}

/** probe.service: { chainId, serviceId, endpoint } — reachability only, no payment; a 402 counts as up. */
export async function probeService(
  ctx: WorkerContext,
  job: Job<{ chainId: number; serviceId: string; endpoint: string }>,
) {
  const started = Date.now();
  let ok = false;
  let status: number | null = null;
  let error: string | null = null;
  try {
    const r = await safeFetch(job.payload.endpoint, { ...opts(ctx), method: 'HEAD' });
    status = r.status;
    ok = r.status < 500;
  } catch (e) {
    error = e instanceof Error ? e.message.slice(0, 200) : String(e);
  }
  const latency = Date.now() - started;
  await ctx.db.execute(sql`
    INSERT INTO service_probes (chain_id, service_id, ok, http_status, latency_ms, error)
    VALUES (${job.payload.chainId}, ${job.payload.serviceId}, ${ok}, ${status}, ${latency}, ${error})`);
  await ctx.db.execute(sql`
    UPDATE agent_services SET availability_24h = (
      SELECT round(avg(CASE WHEN ok THEN 1 ELSE 0 END)::numeric, 4) FROM service_probes
      WHERE chain_id = ${job.payload.chainId} AND service_id = ${job.payload.serviceId} AND probed_at > now() - interval '24 hours')
    WHERE chain_id = ${job.payload.chainId} AND service_id = ${job.payload.serviceId}`);
  return { ok, status };
}

/** funding.backfill: { chainId, address, depth? }.: then the address's first funder, up to FUNDING_ANCESTOR_DEPTH levels. */
export async function processFundingBackfill(
  ctx: WorkerContext,
  job: Job<{ chainId: number; address: string; depth?: number }>,
) {
  const address = job.payload.address.toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(address)) return { skipped: 'invalid address' }; // a result, not a retryable error
  if (!ctx.blockscout && ctx.cfg.explorerApiUrl) {
    ctx.blockscout = new BlockscoutClient({ apiUrl: ctx.cfg.explorerApiUrl, fetchOptions: opts(ctx) });
  }
  const token = paymentToken(ctx.cfg).address.toLowerCase() as Address;
  const res = await backfillAddress(
    {
      db: ctx.db,
      token,
      ...(ctx.client ? { client: ctx.client } : {}),
      ...(ctx.blockscout ? { blockscout: ctx.blockscout } : {}),
    },
    job.payload.chainId,
    address,
  );
  const depth = job.payload.depth ?? 0;
  const funder = depth < FUNDING_ANCESTOR_DEPTH ? await firstFunderOf(ctx.db, job.payload.chainId, address) : null;
  if (funder)
    await enqueueOnce(ctx.db, 'funding.backfill', fundingJobKey(job.payload.chainId, funder), {
      chainId: job.payload.chainId,
      address: funder,
      depth: depth + 1,
    });
  return { ...res, ...(funder ? { funder } : {}) };
}

const HANDLERS: Record<QueueName, (ctx: WorkerContext, job: Job<never>) => Promise<unknown>> = {
  'fetch.registration': processRegistration as never,
  'fetch.metadata': processMetadata as never,
  'fetch.evidence': processEvidence as never,
  'probe.service': probeService as never,
  'funding.backfill': processFundingBackfill as never,
};

/** Claim and run up to `limit` jobs of one queue. Returns what happened per job. */
export async function runQueueOnce(ctx: WorkerContext, queue: QueueName, limit = 10) {
  const jobs = await claim(ctx.db, queue, limit);
  const results: Array<{ id: number; ok: boolean; result?: unknown; error?: string; retryAt?: Date }> = [];
  for (const job of jobs) {
    try {
      const result = await HANDLERS[queue](ctx, job as Job<never>);
      if (queue === 'probe.service') {
        // probes repeat: re-arm for the next interval instead of completing
        await ctx.db.execute(sql`
          UPDATE jobs SET status = 'queued', attempts = 0, locked_at = NULL,
            run_at = now() + make_interval(secs => ${(job.payload as { intervalS?: number }).intervalS ?? 600}) WHERE id = ${job.id}`);
      } else await complete(ctx.db, job.id);
      results.push({ id: job.id, ok: true, result });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const retryAt = await fail(ctx.db, job, msg, ctx.now?.());
      results.push({ id: job.id, ok: false, error: msg, retryAt });
    }
  }
  return results;
}

/** Schedule probes for every active service that has none yet. */
export async function scheduleProbes(ctx: WorkerContext, intervalS: number) {
  const rows = (
    await ctx.db.execute(sql`
      SELECT s.chain_id, s.service_id, s.endpoint FROM agent_services s
      WHERE s.active AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.queue = 'probe.service' AND j.key = 'probe:' || s.service_id)`)
  ).rows as Array<{ chain_id: number; service_id: string; endpoint: string }>;
  for (const r of rows) {
    await enqueue(ctx.db, 'probe.service', `probe:${r.service_id}`, {
      chainId: r.chain_id,
      serviceId: r.service_id,
      endpoint: r.endpoint,
      intervalS,
    });
  }
  return rows.length;
}

export async function runWorkers(o: {
  db: Db;
  cfg: NetworkConfig;
  probeIntervalS: number;
  client?: PublicClient;
  signal?: AbortSignal;
  storeBaseUrl?: string;
}) {
  const ctx: WorkerContext = {
    db: o.db,
    cfg: o.cfg,
    ...(o.client ? { client: o.client } : {}),
    ...(o.storeBaseUrl ? { storeBaseUrl: o.storeBaseUrl } : {}),
  };
  while (!o.signal?.aborted) {
    await scheduleProbes(ctx, o.probeIntervalS);
    let worked = 0;
    for (const q of Object.keys(HANDLERS) as QueueName[]) worked += (await runQueueOnce(ctx, q)).length;
    if (worked === 0) await new Promise((r) => setTimeout(r, 2_000));
  }
}
