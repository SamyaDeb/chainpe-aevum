/**
 * The ChainPe validator (`chainpe-validator`). One pass (`tick`):
 *   1. pick up indexed, confirmed `ValidationRequest`s addressed to this validator that have no response yet;
 *   2. bind each one to its escrow: the escrow (read on-chain) must reference this requestHash, the hash must equal
 *      keccak256(abi.encode("chainpe.validation.v1", chainId, paymentId, evidenceHash)), the agent must be the payee, and the job
 *      must be submitted (FUNDED → wait; never answer for work that was not committed);
 *   3. fetch the evidence bundle and the output (content-addressed ChainPe store first, else the SSRF-guarded safeFetch) and check
 *      the hashes; run the objective checks (schema, hash, deadline, citations-resolve for research, non-empty);
 *   4. write the report document (content-addressed, `evidence_objects`) and send `validationResponse(requestHash, response,
 *      responseURI, responseHash, "chainpe.<category>.v1")` from the VALIDATOR key (separate from the relayer, scorer and admin).
 * The keeper (services/relayer) then calls `releaseWithValidation` once the response is indexed and the grace period passed.
 *
 * Scoring: response = round(100 × Σ weight of passed checks / Σ weight of applicable checks). For the research category every
 * check applies and this is exactly Σ weight (0–100). Checks on the output (schema, citations, non-empty) only run on an output
 * whose hash matches the committed evidence; an unverified output fails them.
 * The key never leaves the viem account object; nothing here logs it.
 */
import { sql } from 'drizzle-orm';
import {
  keccak256,
  toBytes,
  type Account,
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
  type Transport,
  type WalletClient,
} from 'viem';
import type { Db } from '@chainpe-aevum/db';
import {
  agentPaymentEscrowAbi,
  computeValidationRequestHash,
  requireContract,
  trustScoreRegistryAbi,
  validateWithSchema,
  validationRegistryAbi,
  type Hex32,
  type NetworkConfig,
} from '@chainpe-aevum/shared';
import { parseJsonLimited, safeFetch, type SafeFetchOptions } from '@chainpe-aevum/shared/node';
import type { Logger } from './worker.ts';

export const VALIDATOR_CHECKS = [
  { name: 'schema', weight: 30 },
  { name: 'hash', weight: 20 },
  { name: 'deadline', weight: 10 },
  { name: 'citations-resolve', weight: 30 },
  { name: 'non-empty', weight: 10 },
] as const;
export type CheckName = (typeof VALIDATOR_CHECKS)[number]['name'];

export const REPORT_SCHEMA = 'chainpe.validation-report.v1';
/** ≥ 80 % of cited URLs must answer 2xx/3xx within 5 s */
export const CITATION_PASS_RATIO = 0.8;
export const CITATION_TIMEOUT_MS = 5_000;
/** at most this many distinct cited URLs are fetched (the rest are not counted) */
export const MAX_CITATIONS = 20;

const ZERO32 = `0x${'0'.repeat(64)}`;
const STATUS = { NONE: 0, FUNDED: 1, SUBMITTED: 2 } as const;
const SCORER_ROLE = keccak256(toBytes('SCORER_ROLE'));
const ARBITER_ROLE = keccak256(toBytes('ARBITER_ROLE'));
const DEFAULT_ADMIN_ROLE = ZERO32 as Hex;

export interface CheckResult {
  name: CheckName;
  weight: number;
  applicable: boolean;
  passed: boolean;
  detail: string;
}

export interface ValidationReport {
  schema: typeof REPORT_SCHEMA;
  chainId: number;
  requestHash: string;
  paymentId: string;
  requestId: string;
  serviceId: string;
  agentId: string;
  validator: string;
  category: string;
  evidence: { uri: string | null; hash: string; hashOk: boolean };
  output: { uri: string | null; hash: string | null; hashOk: boolean };
  checks: CheckResult[];
  scoring: string;
  response: number;
  tag: string;
  checkedAtBlock: string;
}

export interface ValidatorOptions {
  db: Db;
  cfg: NetworkConfig;
  publicClient: PublicClient;
  wallet: WalletClient<Transport, Chain, Account>;
  /** public base of the ChainPe document store (the API's PUBLIC_BASE_URL): responseURI = <base>/v1/evidence/<responseHash> */
  reportBaseUrl: string;
  /** SSRF options; default: local network allows http + private addresses, otherwise https + public only */
  fetchOptions?: SafeFetchOptions;
  logger?: Logger;
  /** passes in which a document that cannot be fetched is retried before the request is answered with the failed checks */
  maxAttempts?: number;
}

export type TickOutcome =
  | {
      requestHash: string;
      action: 'responded';
      response: number;
      txHash: Hex;
      responseHash: Hex32;
      responseUri: string;
    }
  | { requestHash: string; action: 'waiting' | 'skipped'; reason: string };

interface PendingRow {
  request_hash: string;
  agent_id: string;
  payment_id: string | null;
  request_id: string | null;
  service_id: string | null;
  evidence_uri: string | null;
}

interface EscrowView {
  requestId: Hex32;
  serviceId: Hex32;
  payeeAgentId: bigint;
  status: number;
  completionDeadline: bigint;
  reviewWindow: number;
  reviewDeadline: bigint;
  evidenceHash: Hex32;
  validationRequestHash: Hex32;
}

class Retry extends Error {}

const silent: Logger = { info: () => {}, warn: () => {}, error: () => {} };

export function fetchOptionsFor(cfg: NetworkConfig): SafeFetchOptions {
  return cfg.id === 'local' ? { allowHttp: true, allowPrivate: true } : {};
}

/** response = round(100 × passed weight / applicable weight); 0 when nothing applies. */
export function scoreChecks(checks: readonly CheckResult[]): number {
  const applicable = checks.filter((c) => c.applicable).reduce((s, c) => s + c.weight, 0);
  const passed = checks.filter((c) => c.applicable && c.passed).reduce((s, c) => s + c.weight, 0);
  return applicable === 0 ? 0 : Math.round((100 * passed) / applicable);
}

/** URLs cited by a research output: `citations` / `sources` arrays of strings or `{ url }` objects (http(s) only, deduplicated). */
export function citedUrls(output: unknown): string[] {
  if (output === null || typeof output !== 'object') return [];
  const o = output as Record<string, unknown>;
  const out: string[] = [];
  for (const key of ['citations', 'sources']) {
    const v = o[key];
    if (!Array.isArray(v)) continue;
    for (const x of v) {
      const u = typeof x === 'string' ? x : x && typeof x === 'object' ? (x as { url?: unknown }).url : undefined;
      if (typeof u === 'string' && /^https?:\/\//i.test(u) && u.length <= 2048) out.push(u);
    }
  }
  return [...new Set(out)];
}

export class ValidatorService {
  private readonly log: Logger;
  private readonly fetchOpts: SafeFetchOptions;
  private readonly maxAttempts: number;
  private readonly attempts = new Map<string, number>();
  /** answered in this process (until the indexer projects the response) */
  private readonly answered = new Set<string>();

  constructor(private readonly o: ValidatorOptions) {
    this.log = o.logger ?? silent;
    this.fetchOpts = o.fetchOptions ?? fetchOptionsFor(o.cfg);
    this.maxAttempts = o.maxAttempts ?? 5;
    if (!/^https?:\/\//.test(o.reportBaseUrl)) throw new Error('reportBaseUrl must be an http(s) URL');
  }

  get address(): Address {
    return this.o.wallet.account.address;
  }

  /**
   * Refuse to run with a key that has another ChainPe duty: a relayer address seen in `relayer_state`, a SCORER_ROLE holder on the
   * TrustScoreRegistry, or an ARBITER_ROLE / admin holder on the escrow (separate ops keys).
   */
  async assertSeparateKey(): Promise<void> {
    const me = this.address.toLowerCase();
    const relayers = (
      await this.o.db.execute(sql`SELECT address FROM relayer_state WHERE chain_id = ${this.o.cfg.chainId}`)
    ).rows as Array<{ address: string }>;
    if (relayers.some((r) => r.address.toLowerCase() === me))
      throw new Error('VALIDATOR_PRIVATE_KEY is a relayer key: use a separate validator key');
    const escrow = requireContract(this.o.cfg, 'agentPaymentEscrow');
    for (const [role, name] of [
      [ARBITER_ROLE, 'ARBITER_ROLE'],
      [DEFAULT_ADMIN_ROLE, 'DEFAULT_ADMIN_ROLE'],
    ] as const) {
      const has = (await this.o.publicClient.readContract({
        address: escrow,
        abi: agentPaymentEscrowAbi,
        functionName: 'hasRole',
        args: [role, this.address],
      })) as boolean;
      if (has) throw new Error(`VALIDATOR_PRIVATE_KEY holds ${name} on the escrow: use a separate validator key`);
    }
    const registry = this.o.cfg.contracts.trustScoreRegistry;
    if (registry) {
      const scorer = (await this.o.publicClient.readContract({
        address: registry,
        abi: trustScoreRegistryAbi,
        functionName: 'hasRole',
        args: [SCORER_ROLE, this.address],
      })) as boolean;
      if (scorer) throw new Error('VALIDATOR_PRIVATE_KEY holds SCORER_ROLE: use a separate validator key');
    }
  }

  /** Confirmed requests addressed to this validator with no indexed response, oldest first. */
  async pending(): Promise<PendingRow[]> {
    return (
      await this.o.db.execute(sql`
        SELECT v.request_hash, v.agent_id::text AS agent_id, r.payment_id, r.request_id, r.service_id, r.evidence_uri
        FROM validation_records v
        LEFT JOIN service_requests r ON r.chain_id = v.chain_id AND r.validation_request_hash = v.request_hash
        WHERE v.chain_id = ${this.o.cfg.chainId} AND v.validator = ${this.address.toLowerCase()} AND v.response IS NULL
          AND NOT v.removed AND v.finality IN ('confirmed','verified')
        ORDER BY v.requested_at, v.request_hash`)
    ).rows as unknown as PendingRow[];
  }

  /** One pass over the pending requests. Never throws for one bad request; the others still run. */
  async tick(): Promise<TickOutcome[]> {
    const out: TickOutcome[] = [];
    for (const row of await this.pending()) {
      if (this.answered.has(row.request_hash)) continue;
      try {
        out.push(await this.handle(row));
      } catch (e) {
        const reason = e instanceof Error ? e.message.split('\n')[0]! : String(e);
        this.log.error({ requestHash: row.request_hash, err: reason }, 'validation failed; retrying next pass');
        out.push({ requestHash: row.request_hash, action: 'waiting', reason });
      }
    }
    return out;
  }

  private async handle(row: PendingRow): Promise<TickOutcome> {
    const rh = row.request_hash as Hex32;
    const registry = requireContract(this.o.cfg, 'validationRegistry');
    const onchain = (await this.o.publicClient.readContract({
      address: registry,
      abi: validationRegistryAbi,
      functionName: 'getValidationStatus',
      args: [rh],
    })) as readonly [Address, bigint, number, Hex, string, bigint];
    if (onchain[0].toLowerCase() !== this.address.toLowerCase())
      return { requestHash: rh, action: 'skipped', reason: 'not addressed to this validator on-chain' };
    if (onchain[3] !== ZERO32) {
      this.answered.add(rh);
      return { requestHash: rh, action: 'skipped', reason: 'already answered on-chain' };
    }
    const built = await this.evaluate(row);
    if ('wait' in built) return { requestHash: rh, action: 'waiting', reason: built.wait };
    if ('skip' in built) {
      this.answered.add(rh); // a permanent refusal: do not re-evaluate every pass
      this.log.warn({ requestHash: rh, reason: built.skip }, 'validation request refused');
      return { requestHash: rh, action: 'skipped', reason: built.skip };
    }
    return this.respond(rh, built.report);
  }

  /** Build the report for one request (no tx). `wait` = try again later; `skip` = never answer this request. */
  async evaluate(row: PendingRow): Promise<{ report: ValidationReport } | { wait: string } | { skip: string }> {
    const rh = row.request_hash as Hex32;
    if (!row.payment_id)
      return { wait: 'no indexed escrow references this request hash yet (submitCompletion pending)' };
    const paymentId = row.payment_id as Hex32;
    const e = (await this.o.publicClient.readContract({
      address: requireContract(this.o.cfg, 'agentPaymentEscrow'),
      abi: agentPaymentEscrowAbi,
      functionName: 'getEscrow',
      args: [paymentId],
    })) as unknown as EscrowView;
    if (e.status === STATUS.NONE) return { skip: 'no escrow on-chain for this payment' };
    if (e.status === STATUS.FUNDED) return { wait: 'escrow funded, completion not submitted yet' };
    if (e.validationRequestHash.toLowerCase() !== rh.toLowerCase())
      return { skip: 'the escrow does not reference this validation request' };
    const expected = computeValidationRequestHash({
      chainId: this.o.cfg.chainId,
      paymentId,
      evidenceHash: e.evidenceHash,
    });
    if (expected.toLowerCase() !== rh.toLowerCase())
      return { skip: 'request hash does not bind this payment and its evidence (chainpe.validation.v1)' };
    if (BigInt(row.agent_id) !== e.payeeAgentId) return { skip: 'the requesting agent is not the payee of the escrow' };

    const svc = (
      await this.o.db.execute(sql`
        SELECT metadata, metadata_valid, category_slug FROM agent_services
        WHERE chain_id = ${this.o.cfg.chainId} AND service_id = ${e.serviceId.toLowerCase()}`)
    ).rows[0] as { metadata: ServiceMeta | null; metadata_valid: boolean; category_slug: string | null } | undefined;
    const meta = svc?.metadata_valid ? svc.metadata : null;
    const category = String(meta?.category ?? svc?.category_slug ?? 'general')
      .toLowerCase()
      .replace(/[^a-z0-9-]/g, '-');

    // evidence bundle → output (hash-checked); a transient fetch failure is retried, then counted as failed
    let evidence: { bytes: Uint8Array; json: EvidenceDoc | null } | null = null;
    let output: Uint8Array | null = null;
    let outputUri: string | null = null;
    let outputHash: string | null = null;
    let fetchNote = '';
    try {
      const b = await this.resolveDocument(row.evidence_uri, e.evidenceHash);
      if (b) {
        let json: EvidenceDoc | null = null;
        try {
          json = parseJsonLimited(Buffer.from(b).toString('utf8')) as EvidenceDoc;
        } catch {
          json = null;
        }
        evidence = { bytes: b, json };
      }
      const ev = evidence?.json;
      if (ev && typeof ev.outputHash === 'string' && /^0x[0-9a-fA-F]{64}$/.test(ev.outputHash)) {
        outputHash = ev.outputHash.toLowerCase();
        outputUri = typeof ev.outputUri === 'string' ? ev.outputUri : null;
        output = await this.resolveDocument(outputUri, outputHash as Hex32);
      }
    } catch (err) {
      if (err instanceof Retry) {
        const n = (this.attempts.get(rh) ?? 0) + 1;
        this.attempts.set(rh, n);
        if (n < this.maxAttempts) return { wait: `${err.message} (attempt ${n}/${this.maxAttempts})` };
        fetchNote = ` (${err.message}; gave up after ${n} attempts)`;
      } else throw err;
    }

    const ev = evidence?.json ?? null;
    const evidenceOk =
      evidence !== null &&
      ev !== null &&
      String(ev.paymentId ?? '').toLowerCase() === paymentId.toLowerCase() &&
      outputHash !== null;
    const outputOk = evidenceOk && output !== null;
    const checks: CheckResult[] = [];

    // schema (30): the output validates against the service's declared output schema
    {
      const declared = meta?.output?.jsonSchema;
      const mediaType = String(ev?.outputMediaType ?? meta?.output?.mediaType ?? 'application/json');
      const isJson = /json/i.test(mediaType);
      let parsed: unknown = undefined;
      let parseError = '';
      if (outputOk && isJson) {
        try {
          parsed = parseJsonLimited(Buffer.from(output!).toString('utf8'));
        } catch (x) {
          parseError = x instanceof Error ? x.message : String(x);
        }
      }
      if (!declared && !isJson)
        checks.push(na('schema', 30, `no output schema declared and output media type ${mediaType} is not JSON`));
      else if (!outputOk) checks.push(fail('schema', 30, 'output not verified against the committed evidence'));
      else if (parseError) checks.push(fail('schema', 30, `output is not JSON: ${parseError}`));
      else if (!declared) checks.push(pass('schema', 30, 'no output schema declared; the output parses as JSON'));
      else {
        const r = validateWithSchema(declared, parsed);
        checks.push(
          r.ok
            ? pass('schema', 30, 'output validates against the declared output schema')
            : fail('schema', 30, `output does not validate: ${r.errors.join('; ')}`),
        );
      }

      // hash (20): keccak256(output bytes) == evidence.outputHash (and the bundle itself matches evidenceHash)
      if (!evidence)
        checks.push(
          fail('hash', 20, `evidence bundle not retrievable or its hash differs from evidenceHash${fetchNote}`),
        );
      else if (!evidenceOk)
        checks.push(fail('hash', 20, 'evidence bundle is not a ChainPe evidence document for this payment'));
      else if (!output)
        checks.push(
          fail('hash', 20, `output not retrievable or keccak256(output) differs from evidence.outputHash${fetchNote}`),
        );
      else
        checks.push(
          pass('hash', 20, 'keccak256(evidence) == evidenceHash and keccak256(output) == evidence.outputHash'),
        );

      // deadline (10): completion submitted before the effective completion deadline (on-chain; + pause credit, capped)
      const submittedAt = e.reviewDeadline - BigInt(e.reviewWindow);
      const effective = (await this.o.publicClient.readContract({
        address: requireContract(this.o.cfg, 'agentPaymentEscrow'),
        abi: agentPaymentEscrowAbi,
        functionName: 'effectiveCompletionDeadline',
        args: [paymentId],
      })) as bigint;
      checks.push(
        e.reviewDeadline > 0n && submittedAt <= effective
          ? pass('deadline', 10, `submitted at ${submittedAt} ≤ effective completionDeadline ${effective}`)
          : fail('deadline', 10, `submitted at ${submittedAt} > effective completionDeadline ${effective}`),
      );

      // citations-resolve (30, research only): ≥ 80 % of cited URLs answer 2xx/3xx within 5 s
      if (category !== 'research')
        checks.push(na('citations-resolve', 30, `category ${category}: not a research service`));
      else if (!outputOk || parsed === undefined)
        checks.push(fail('citations-resolve', 30, 'output not verified or not JSON: citations cannot be read'));
      else {
        const urls = citedUrls(parsed).slice(0, MAX_CITATIONS);
        if (urls.length === 0) checks.push(fail('citations-resolve', 30, 'the output cites no URLs'));
        else {
          const ok = await Promise.all(urls.map((u) => this.resolves(u)));
          const n = ok.filter(Boolean).length;
          const passed = n / urls.length >= CITATION_PASS_RATIO;
          checks.push(
            (passed ? pass : fail)(
              'citations-resolve',
              30,
              `${n}/${urls.length} cited URLs resolved (2xx/3xx within 5 s)`,
            ),
          );
        }
      }

      // non-empty (10): output ≥ the minimum length declared in metadata (default 1 character)
      const minLength = Number.isInteger(meta?.output?.minLength) ? (meta!.output!.minLength as number) : 1;
      if (!outputOk) checks.push(fail('non-empty', 10, 'output not verified against the committed evidence'));
      else {
        const len = Buffer.from(output!).toString('utf8').length;
        checks.push(
          (len >= Math.max(1, minLength) ? pass : fail)(
            'non-empty',
            10,
            `output length ${len}, minimum ${Math.max(1, minLength)}`,
          ),
        );
      }
    }

    const block = await this.o.publicClient.getBlockNumber();
    const response = scoreChecks(checks);
    return {
      report: {
        schema: REPORT_SCHEMA,
        chainId: this.o.cfg.chainId,
        requestHash: rh.toLowerCase(),
        paymentId: paymentId.toLowerCase(),
        requestId: e.requestId.toLowerCase(),
        serviceId: e.serviceId.toLowerCase(),
        agentId: e.payeeAgentId.toString(),
        validator: this.address.toLowerCase(),
        category,
        evidence: { uri: row.evidence_uri, hash: e.evidenceHash.toLowerCase(), hashOk: evidence !== null },
        output: { uri: outputUri, hash: outputHash, hashOk: outputOk },
        checks,
        scoring: 'round(100 × Σ weight of passed checks / Σ weight of applicable checks)',
        response,
        tag: `chainpe.${category}.v1`,
        checkedAtBlock: block.toString(),
      },
    };
  }

  /** Store the report (content-addressed) and send validationResponse; pre-flighted with eth_call. */
  async respond(requestHash: Hex32, report: ValidationReport): Promise<TickOutcome> {
    const text = JSON.stringify(report);
    const bytes = Buffer.from(text, 'utf8');
    const responseHash = keccak256(toBytes(text)) as Hex32;
    await this.o.db.execute(sql`
      INSERT INTO evidence_objects (hash, media_type, size, body)
      VALUES (${responseHash}, 'application/json', ${bytes.length}, ${bytes}) ON CONFLICT (hash) DO NOTHING`);
    const responseUri = `${this.o.reportBaseUrl.replace(/\/$/, '')}/v1/evidence/${responseHash}`;
    const { request } = await this.o.publicClient.simulateContract({
      account: this.o.wallet.account,
      address: requireContract(this.o.cfg, 'validationRegistry'),
      abi: validationRegistryAbi,
      functionName: 'validationResponse',
      args: [requestHash, report.response, responseUri, responseHash, report.tag],
    });
    const txHash = await this.o.wallet.writeContract(request as Parameters<typeof this.o.wallet.writeContract>[0]);
    const rc = await this.o.publicClient.waitForTransactionReceipt({ hash: txHash });
    if (rc.status !== 'success') throw new Error(`validationResponse reverted in ${txHash}`);
    this.answered.add(requestHash);
    this.attempts.delete(requestHash);
    await this.o.db.execute(sql`
      INSERT INTO audit_log (actor, action, subject, details)
      VALUES (${`validator:${this.address.toLowerCase()}`}, 'validationResponse', ${requestHash},
        ${JSON.stringify({ txHash, paymentId: report.paymentId, response: report.response, responseHash, responseUri })}::jsonb)`);
    this.log.info(
      { requestHash, paymentId: report.paymentId, response: report.response, txHash },
      'validation response sent',
    );
    return { requestHash, action: 'responded', response: report.response, txHash, responseHash, responseUri };
  }

  /**
   * Bytes whose keccak256 equals `hash`: the ChainPe content-addressed store first (no network), else `uri` via safeFetch.
   * Returns null when the bytes are reachable but the hash differs (a permanent failure); throws Retry on a transient fetch error.
   */
  private async resolveDocument(uri: string | null, hash: Hex32): Promise<Uint8Array | null> {
    const h = hash.toLowerCase();
    const stored = (await this.o.db.execute(sql`SELECT body FROM evidence_objects WHERE hash = ${h}`)).rows[0] as
      { body: Buffer } | undefined;
    if (stored && keccak256(new Uint8Array(stored.body)) === h) return new Uint8Array(stored.body);
    if (!uri) return null;
    let r;
    try {
      r = await safeFetch(uri, this.fetchOpts);
    } catch (e) {
      const code = (e as { code?: string }).code;
      // SSRF / scheme refusals and oversize bodies are permanent: retrying will not change them
      if (code === 'SSRF_BLOCKED' || code === 'SCHEME_NOT_ALLOWED' || code === 'RESPONSE_TOO_LARGE') return null;
      throw new Retry(`fetch ${code ?? 'failed'} for ${uri}`);
    }
    if (r.status >= 500) throw new Retry(`HTTP ${r.status} for ${uri}`);
    if (r.status < 200 || r.status >= 300) return null;
    return keccak256(r.body) === h ? r.body : null;
  }

  /** A cited URL resolves: HEAD (GET if HEAD is refused) answers 2xx/3xx within 5 s, through the SSRF guard. */
  private async resolves(url: string): Promise<boolean> {
    const o = { ...this.fetchOpts, timeoutMs: CITATION_TIMEOUT_MS, maxBytes: 65_536 };
    try {
      let r = await safeFetch(url, { ...o, method: 'HEAD' });
      if (r.status === 405 || r.status === 501) r = await safeFetch(url, { ...o, method: 'GET' });
      return r.status >= 200 && r.status < 400;
    } catch (e) {
      // a redirect chain longer than allowed still means the URL answered with a 3xx
      return (e as { code?: string }).code === 'TOO_MANY_REDIRECTS';
    }
  }
}

interface ServiceMeta {
  category?: string;
  output?: { mediaType?: string; jsonSchema?: unknown; minLength?: number };
}

interface EvidenceDoc {
  paymentId?: string;
  outputHash?: string;
  outputUri?: string;
  outputMediaType?: string;
}

const pass = (name: CheckName, weight: number, detail: string): CheckResult => ({
  name,
  weight,
  applicable: true,
  passed: true,
  detail,
});
const fail = (name: CheckName, weight: number, detail: string): CheckResult => ({
  name,
  weight,
  applicable: true,
  passed: false,
  detail,
});
const na = (name: CheckName, weight: number, detail: string): CheckResult => ({
  name,
  weight,
  applicable: false,
  passed: false,
  detail,
});
