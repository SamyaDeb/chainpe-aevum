/**
 * Provider side (`@chainpe-aevum/sdk/provider`, "Provider helpers"): answer 402 with the price, let a
 * request through once per confirmed payment, submit the evidence. `createPaymentGate` holds the checks; the CLI proxy
 * (`chainpe start`) and the Express middleware `requirePayment()` both use it, so there is one copy.
 *
 * Two ways to pay:
 *   - ChainPe: X-ChainPe-Request-Id + X-ChainPe-Payment-Id of a confirmed direct payment or a funded escrow (receipt, caps, refunds);
 *   - x402 v2 (docs/adr/011-x402-v2-facilitator.md): PAYMENT-SIGNATURE of a standard client. The gate settles it through the ChainPe
 *     facilitator and checks the transfer on chain itself; a plain transfer, with no escrow and no refund path.
 * Nothing is served before the payment is confirmed. Bodies, signatures and payment headers are never logged.
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { TransactionReceiptNotFoundError, keccak256 } from 'viem';
import {
  ChainPeError,
  X402Error,
  X402_HEADERS,
  agentPaymentEscrowAbi,
  checkX402Payable,
  checkX402Service,
  checkX402Signature,
  checkX402Terms,
  parseX402Payment,
  requireContract,
  serviceRegistryAbi,
  transferConfirmed,
  x402Decode,
  x402Encode,
  x402Key,
  x402Requirements,
  x402Unavailable,
  type Address,
  type Hex32,
  type X402Authorization,
  type X402PaymentRequired,
  type X402SettleResponse,
} from '@chainpe-aevum/shared';
import type { ChainPe, ServiceOnChain } from './chainpe.ts';

// ------------------------------------------------------------------ served-once store

/** Remembers what was served: requestIds, and `from:nonce` for x402. Must survive a restart, or an old payment buys a second answer. */
export interface PaymentStore {
  has(key: string): boolean | Promise<boolean>;
  add(key: string): void | Promise<void>;
}

/**
 * Served payments and the ones being served, per store file (or per custom store object), for the whole process: several gates for one
 * service must not each serve the same payment. On globalThis, because a process can hold two copies of this module.
 */
interface Shared {
  files: Map<string, Set<string>>;
  inFlight: Map<string | PaymentStore, Set<string>>;
}
const G = globalThis as unknown as Record<symbol, Shared | undefined>;
const shared: Shared = (G[Symbol.for('chainpe.provider.stores')] ??= { files: new Map(), inFlight: new Map() });
const entry = <K, V>(m: Map<K, V>, k: K, make: () => V): V => m.get(k) ?? (m.set(k, make()), m.get(k)!);

/** File store `<dir>/<serviceId>.json` (atomic rewrite), for one process per service. Instances on the same file share their state. */
export class ServedStore implements PaymentStore {
  readonly file: string;
  private readonly served: Set<string>;
  constructor(dir: string, serviceId: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.file = join(realpathSync(dir), `${serviceId.toLowerCase()}.json`);
    this.served = entry(
      shared.files,
      this.file,
      () => new Set(existsSync(this.file) ? (JSON.parse(readFileSync(this.file, 'utf8')) as string[]) : []),
    );
  }
  has(id: string) {
    return this.served.has(id.toLowerCase());
  }
  add(id: string) {
    this.served.add(id.toLowerCase());
    writeFileSync(`${this.file}.tmp`, JSON.stringify([...this.served]));
    renameSync(`${this.file}.tmp`, this.file);
  }
  get size() {
    return this.served.size;
  }
}

// ------------------------------------------------------------------ the gate

/** What was paid, for the code behind the gate. */
export type PaidRequest =
  | { via: 'chainpe'; mode: 'direct' | 'escrow'; requestId: Hex32; paymentId: Hex32; service: ServiceOnChain }
  | { via: 'x402'; mode: 'direct'; payer: Address; transaction: Hex32; amount: bigint; service: ServiceOnChain };

export type GateDecision =
  | { ok: false; unpaid: boolean; status: number; body: Record<string, unknown>; headers: Record<string, string> }
  | {
      ok: true;
      payment: PaidRequest;
      headers: Record<string, string>;
      /** Call exactly once: `served: true` after a 2xx (the payment is used up), false to let the payer retry. */
      finish(served: boolean): Promise<void>;
    };

export interface PaymentGate {
  serviceId: Hex32;
  check(headers: IncomingHttpHeaders): Promise<GateDecision>;
}

/** The payer (or the reverse proxy in front of us) hung up: nobody would get the answer. */
export function clientGone(res: ServerResponse): boolean {
  return res.destroyed || res.closed || !res.socket || res.socket.destroyed;
}

/** how long an unpaid caller may get the last quote without a new chain read, and how long it waits for one */
const QUOTE_FRESH_MS = 3000;
const QUOTE_WAIT_MS = 1500;
/** how long the answer of GET /x402/supported is believed */
const SUPPORTED_FRESH_MS = 60_000;
const atMost = <T>(p: Promise<T>, ms: number, late: () => T): Promise<T> =>
  new Promise((resolve) => {
    const t = setTimeout(() => resolve(late()), ms);
    p.then(resolve, () => resolve(late())).finally(() => clearTimeout(t));
  });

/** The facilitator's answer is not enough to hand out the goods: the transfer itself must be on chain with the confirmations. */
async function proven(cp: ChainPe, a: X402Authorization, txHash: Hex32): Promise<boolean> {
  for (let i = 0; i < 10; i++) {
    try {
      if (await transferConfirmed(cp.publicClient, cp.cfg, a, txHash)) return true;
    } catch (e) {
      if (!(e instanceof TransactionReceiptNotFoundError)) throw e;
    }
    await new Promise((r) => setTimeout(r, 500)); // this node may be a block behind the facilitator's
  }
  return false;
}

export async function createPaymentGate(o: {
  cp: ChainPe;
  serviceId: Hex32;
  store: PaymentStore;
}): Promise<PaymentGate> {
  const { cp, store } = o;
  const serviceId = o.serviceId.toLowerCase() as Hex32;
  if (!cp.api) throw new ChainPeError('VALIDATION_ERROR', 'the payment gate needs the ChainPe API (apiUrl)');
  const api = cp.api;
  let last = await cp.services.getOnChain(serviceId);
  if (!last.active && last.name === '') throw new ChainPeError('NOT_FOUND', `service ${serviceId} is not on chain`);
  /** The chain enforced the price of a ChainPe payment when it was made: prices this process has seen stay acceptable. */
  const prices = new Set([last.price]);
  let lastAt = Date.now();
  const refresh = async () => {
    last = await cp.services.getOnChain(serviceId);
    lastAt = Date.now();
    prices.add(last.price);
    return last;
  };
  /** keys being settled or served right now (A1, M4) */
  const inFlight = entry(shared.inFlight, store instanceof ServedStore ? store.file : store, () => new Set<string>());

  /**
   * x402 is offered only while the facilitator says it settles on this network: an API without it, or with it switched off, leaves the proxy
   * as it was. Unpaid callers wait for the first answer only; later ones are refreshed in the background.
   */
  let supported = false;
  let supportedAt = 0;
  let probing: Promise<boolean> | undefined;
  const probe = () =>
    (probing ??= (async () => {
      try {
        const s = await api.get<{ kinds?: Array<{ scheme?: string; network?: string }> }>('/x402/supported');
        supported = !!s.kinds?.some((k) => k.scheme === 'exact' && k.network === cp.cfg.caip2);
      } catch {
        supported = false;
      }
      supportedAt = Date.now();
      probing = undefined;
      return supported;
    })());
  const x402On = async () => {
    if (Date.now() - supportedAt < SUPPORTED_FRESH_MS) return supported;
    const p = probe();
    return supportedAt === 0 ? atMost(p, QUOTE_WAIT_MS, () => false) : supported;
  };

  const quoteOf = (svc: ServiceOnChain) => ({
    chainpe: {
      version: 1,
      network: cp.cfg.caip2,
      serviceId,
      agentId: svc.agentId.toString(),
      amountAtomic: svc.price.toString(),
      token: cp.cfg.paymentTokens[0]!.address,
      modes: [...((svc.modes & 2) !== 0 ? ['escrow'] : []), ...((svc.modes & 1) !== 0 ? ['direct'] : [])],
      requestEndpoint: `${api.baseUrl.replace(/\/$/, '')}/services/${serviceId}/requests`,
    },
  });
  /** PAYMENT-REQUIRED: the standard x402 v2 offer, with the ChainPe quote as an extension. Nothing when x402 cannot buy this service. */
  const x402Offer = (svc: ServiceOnChain, error: string): Record<string, string> => {
    if (!supported || x402Unavailable(cp.cfg, svc)) return {};
    const offer: X402PaymentRequired = {
      x402Version: 2,
      error,
      resource: { url: svc.endpoint, ...(/^[\x20-\x7e]{1,32}$/.test(svc.name) ? { serviceName: svc.name } : {}) },
      accepts: [x402Requirements(cp.cfg, serviceId, svc)],
      extensions: {
        chainpe: {
          info: quoteOf(svc).chainpe,
          schema: { type: 'object', required: ['version', 'serviceId', 'modes', 'requestEndpoint'] },
        },
      },
    };
    return { [X402_HEADERS.required]: x402Encode(offer) };
  };
  const refuse = (
    status: number,
    code: string,
    message: string,
    headers: Record<string, string> = {},
  ): GateDecision => ({
    ok: false,
    unpaid: false,
    status,
    body: { error: { code, message }, ...(status === 402 ? quoteOf(last) : {}) },
    headers: { ...(status === 402 ? x402Offer(last, message) : {}), ...headers },
  });

  /**
   * Reserve `key` synchronously, so two concurrent requests with the same payment cannot both go through, then look at the persistent
   * store. Released by `finish` (or here, when already served).
   */
  const reserve = async (key: string): Promise<GateDecision | null> => {
    if (inFlight.has(key))
      return refuse(409, 'REQUEST_IN_PROGRESS', 'this request is being served right now: wait for that response');
    inFlight.add(key);
    try {
      if (await store.has(key)) {
        inFlight.delete(key);
        return refuse(409, 'ALREADY_SERVED', 'this request was already served');
      }
    } catch (e) {
      inFlight.delete(key);
      throw e;
    }
    return null;
  };
  const finisher = (key: string) => async (served: boolean) => {
    if (!inFlight.has(key)) return;
    try {
      if (served) await store.add(key); // before the release: there is no moment in which the payment looks unused
    } finally {
      inFlight.delete(key);
    }
  };

  async function chainpePayment(rid: Hex32, pid: Hex32): Promise<GateDecision> {
    // payment facts (indexed) + chain re-read
    let p: Awaited<ReturnType<ChainPe['payments']['get']>>;
    try {
      p = await cp.payments.get(pid);
    } catch {
      return refuse(402, 'PAYMENT_NOT_FOUND', 'no payment with this id (yet): wait for confirmation and retry');
    }
    if (p.finality === 'included')
      return refuse(402, 'PAYMENT_NOT_CONFIRMED', 'payment not confirmed yet: retry in a few seconds');
    // the payment's own request key, so another payer's copy of this requestId cannot make the lookup ambiguous
    const key = p.payer && p.payerAgentId !== undefined ? { payer: p.payer, payerAgentId: p.payerAgentId } : undefined;
    const r = (await cp.requests.status(rid, key)) as { paymentId: string | null; serviceId: string };
    if (r.paymentId?.toLowerCase() !== pid || r.serviceId.toLowerCase() !== serviceId)
      return refuse(402, 'PAYMENT_MISMATCH', 'the payment does not belong to this service / request');
    if (!prices.has(p.amountAtomic)) await refresh();
    if (!prices.has(p.amountAtomic))
      return refuse(402, 'PRICE_MISMATCH', 'the payment amount is not the service price');
    const v = await cp.payments.verify(pid);
    if (!v.match) return refuse(402, 'PAYMENT_UNVERIFIED', 'the indexed payment does not match the chain');
    if (p.mode === 'direct' && p.receiptStatus !== 'settled')
      return refuse(402, 'PAYMENT_NOT_SETTLED', `receipt is ${p.receiptStatus}`);
    if (p.mode === 'escrow') {
      if (p.escrowStatus !== 'funded') return refuse(409, 'ESCROW_NOT_FUNDED', `escrow is ${p.escrowStatus}`);
      // a pause extends the window (capped), so read the escrow's effective deadline instead of the funded snapshot
      const deadline = (await cp.publicClient.readContract({
        address: requireContract(cp.cfg, 'agentPaymentEscrow'),
        abi: agentPaymentEscrowAbi,
        functionName: 'effectiveCompletionDeadline',
        args: [pid],
      })) as bigint;
      const chainNow = (await cp.publicClient.getBlock()).timestamp;
      if (!(chainNow <= deadline)) return refuse(409, 'COMPLETION_WINDOW_OVER', 'the completion window is over');
    }
    const taken = await reserve(rid);
    if (taken) return taken;
    return {
      ok: true,
      payment: { via: 'chainpe', mode: p.mode, requestId: rid, paymentId: pid, service: last },
      headers: {},
      finish: finisher(rid),
    };
  }

  async function x402Payment(header: string): Promise<GateDecision> {
    const failed = (s: Partial<X402SettleResponse>) => ({
      [X402_HEADERS.response]: x402Encode({ success: false, transaction: '', network: cp.cfg.caip2, ...s }),
    });
    await x402On(); // a refusal below carries a fresh offer only when x402 is on
    const svc = await refresh(); // price, payTo and active as they are now, not as they were when the 402 was sent
    let p: ReturnType<typeof parseX402Payment>;
    const req = x402Requirements(cp.cfg, serviceId, svc);
    try {
      p = parseX402Payment(x402Decode(header));
      checkX402Service(cp.cfg, p.authorization, svc);
      checkX402Terms(cp.cfg, p, { ...req, serviceId });
      await checkX402Signature(cp.cfg, p); // before the reservation: nobody else can hold a payer's key
    } catch (e) {
      if (!(e instanceof X402Error)) throw e;
      const malformed = e.reason === 'invalid_payload' || e.reason === 'invalid_x402_version';
      return refuse(
        malformed ? 400 : 402,
        'X402_PAYMENT_INVALID',
        `${e.message} [${e.reason}]`,
        failed({ errorReason: e.reason, errorMessage: e.message }),
      );
    }
    const a = p.authorization;
    const key = x402Key(a);
    const taken = await reserve(key);
    if (taken) return taken;
    const finish = finisher(key);
    const no = async (d: GateDecision) => {
      await finish(false);
      return d;
    };
    /** Not decided yet, or not our payer's fault: the same payment, not a new offer (a second signature could be a second payment). */
    const again = (status: number, code: string, message: string, s: Partial<X402SettleResponse>) =>
      no(
        refuse(status, code, `${message}. Send the same ${X402_HEADERS.signature} again, do not sign a new payment`, {
          'Retry-After': '5',
          ...failed(s),
        }),
      );
    try {
      try {
        await checkX402Payable(cp.publicClient, cp.cfg, a); // window, balance, nonce: no facilitator call for a payment that cannot work
      } catch (e) {
        if (!(e instanceof X402Error)) throw e;
        // an authorization that was used a while ago may be THIS payment, already settled: only the facilitator can tell (and the
        // transfer is proven on chain below before anything is served)
        if (e.reason !== 'invalid_exact_evm_nonce_already_used') {
          const why = { errorReason: e.reason, errorMessage: e.message };
          return await no(refuse(402, 'X402_PAYMENT_INVALID', `${e.message} [${e.reason}]`, failed(why)));
        }
      }
      const s = await api.post<X402SettleResponse>('/x402/settle', {
        x402Version: 2,
        paymentPayload: p.raw,
        paymentRequirements: req,
      });
      if (!s.success) {
        const message = `${s.errorMessage ?? 'the payment was not settled'} [${s.errorReason}]`;
        if (s.errorReason === 'settlement_pending' || s.errorReason === 'unexpected_settle_error')
          return await again(503, 'X402_PENDING', message, s);
        return await no(refuse(402, 'X402_NOT_SETTLED', message, failed(s)));
      }
      if (!(await proven(cp, a, s.transaction as Hex32)))
        return await again(
          502,
          'PAYMENT_UNVERIFIED',
          'this node cannot confirm the transfer the facilitator reported',
          {
            transaction: s.transaction,
            errorReason: 'settlement_pending',
          },
        );
      return {
        ok: true,
        payment: {
          via: 'x402',
          mode: 'direct',
          payer: a.from,
          transaction: s.transaction as Hex32,
          amount: a.value,
          service: svc,
        },
        headers: { [X402_HEADERS.response]: x402Encode(s) },
        finish,
      };
    } catch (e) {
      // nothing is lost: the same PAYMENT-SIGNATURE can be sent again and settles (or is found settled) once
      const code = e instanceof ChainPeError ? e.code : 'RPC_ERROR';
      const message = e instanceof ChainPeError ? e.message : 'the chain could not be read';
      return again(503, 'FACILITATOR_UNAVAILABLE', `${message} [${code}]`, { errorReason: 'unexpected_settle_error' });
    }
  }

  return {
    serviceId,
    async check(headers) {
      const one = (n: string) => String(headers[n] ?? '');
      const rid = one('x-chainpe-request-id').toLowerCase();
      const pid = one('x-chainpe-payment-id').toLowerCase();
      if (/^0x[0-9a-f]{64}$/.test(rid) && /^0x[0-9a-f]{64}$/.test(pid))
        return chainpePayment(rid as Hex32, pid as Hex32);
      const signature = one(X402_HEADERS.signature.toLowerCase());
      if (signature) return x402Payment(signature);
      // unpaid callers are free: a few seconds of cache, and the last quote when the RPC is slow or down
      const [svc] = await Promise.all([
        Date.now() - lastAt < QUOTE_FRESH_MS ? last : atMost(refresh(), QUOTE_WAIT_MS, () => last),
        x402On(),
      ]);
      const quote = quoteOf(svc);
      return {
        ok: false,
        unpaid: true,
        status: 402,
        body: quote,
        headers: {
          'X-ChainPe-Quote': Buffer.from(JSON.stringify(quote)).toString('base64'),
          ...x402Offer(svc, `${X402_HEADERS.signature} header is required`),
        },
      };
    },
  };
}

// ------------------------------------------------------------------ evidence

/** The parsed document when `bytes` is a JSON object/array whose JSON.stringify is exactly these bytes, else undefined. */
export function canonicalJson(bytes: Buffer): unknown {
  const text = bytes.toString('utf8');
  try {
    const doc: unknown = JSON.parse(text);
    return doc !== null && typeof doc === 'object' && JSON.stringify(doc) === text ? doc : undefined;
  } catch {
    return undefined;
  }
}

/** Escrow: build the evidence bundle for an output, store it, submitCompletion. Returns the evidence hash. */
export async function submitEvidence(
  cp: ChainPe,
  payment: Extract<PaidRequest, { via: 'chainpe' }>,
  serviceId: Hex32,
  out: { bytes: Buffer; mediaType: string; startedAt: Date },
): Promise<Hex32> {
  const ev = cp.requests.buildEvidence({
    requestId: payment.requestId,
    paymentId: payment.paymentId,
    serviceId,
    providerAgentId: payment.service.agentId,
    output: out.bytes.toString('utf8'),
    outputMediaType: out.mediaType,
    startedAt: out.startedAt,
    finishedAt: new Date(),
  });
  if (ev.doc.outputHash !== keccak256(out.bytes)) throw new Error('evidence outputHash mismatch');
  // a JSON output in canonical form also goes to the content-addressed store (its hash = evidence.outputHash), so the
  // service's validator can read and check it; other outputs stay with the provider
  const output = canonicalJson(out.bytes);
  if (output !== undefined) {
    const stored = await cp.requireApi().post<{ hash: string }>('/evidence', output);
    if (stored.hash !== ev.doc.outputHash) throw new Error('stored output hash differs from evidence.outputHash');
  }
  await cp.requests.submitCompletion(payment.paymentId, ev);
  return ev.hash;
}

// ------------------------------------------------------------------ Express (or any connect-style) middleware

type Next = (err?: unknown) => void;
type Paid = { payment: PaidRequest; serviceId: Hex32 };
const paidRequests = new WeakMap<IncomingMessage, Paid>();

/** The payment `requirePayment` let this request through with. */
export const paymentOf = (req: IncomingMessage): PaidRequest | undefined => paidRequests.get(req)?.payment;

function answer(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.statusCode = status;
  for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(body));
}
const oneLine = (e: unknown) => (e instanceof Error ? e.message.split('\n')[0]! : 'error');

export interface RequirePaymentOptions {
  /** provider SDK: `apiUrl` is required; `agentId` when the service is given by name; the key is only used by `withEvidence` */
  cp: ChainPe;
  serviceId?: Hex32;
  serviceName?: string;
  /** default: a file store in `storeDir` (one process per service); pass your own for several processes */
  store?: PaymentStore;
  /** default `./.chainpe` */
  storeDir?: string;
}

/**
 * Express middleware with the same checks as `chainpe start`: 402 + quote without a payment, `next()` once per confirmed payment.
 * A 2xx response uses the payment up; with any other status the payer may retry. An escrow service must also submit its evidence: wrap
 * the handler in `withEvidence`.
 */
export function requirePayment(o: RequirePaymentOptions) {
  let gate: Promise<PaymentGate> | undefined;
  const open = async () => {
    let serviceId = o.serviceId;
    if (!serviceId) {
      if (!o.serviceName || o.cp.agentId === undefined)
        throw new ChainPeError('VALIDATION_ERROR', 'requirePayment needs serviceId, or serviceName and cp.agentId');
      serviceId = (await o.cp.publicClient.readContract({
        address: requireContract(o.cp.cfg, 'serviceRegistry'),
        abi: serviceRegistryAbi,
        functionName: 'computeServiceId',
        args: [o.cp.agentId, o.serviceName],
      })) as Hex32;
    }
    const store = o.store ?? new ServedStore(o.storeDir ?? join(process.cwd(), '.chainpe'), serviceId);
    return createPaymentGate({ cp: o.cp, serviceId, store });
  };
  return (req: IncomingMessage, res: ServerResponse, next: Next): void => {
    gate ??= open().catch((e: unknown) => {
      gate = undefined; // e.g. the RPC was down: the next request tries again
      throw e;
    });
    void (async () => {
      let d: GateDecision;
      let serviceId: Hex32;
      try {
        const g = await gate!;
        serviceId = g.serviceId;
        d = await g.check(req.headers);
      } catch (e) {
        return answer(res, 502, { error: { code: 'PAYMENT_CHECK_FAILED', message: oneLine(e) } });
      }
      if (!d.ok) return answer(res, d.status, d.body, d.headers);
      // settling took a while and the payer is gone: do no work nobody receives, and keep the payment usable for the retry
      if (clientGone(res)) return d.finish(false);
      for (const [k, v] of Object.entries(d.headers)) res.setHeader(k, v);
      paidRequests.set(req, { payment: d.payment, serviceId });
      // Decide when the handler ends the response, not when the socket closes: a payer who disconnects on purpose must not get the
      // work done again and again for one payment.
      const end = res.end.bind(res) as (...a: unknown[]) => ServerResponse;
      let ended = false;
      res.end = ((...args: unknown[]) => {
        if (ended) return end(...args);
        ended = true;
        const served = res.statusCode >= 200 && res.statusCode < 300;
        d.finish(served).then(
          () => end(...args),
          (e: unknown) => {
            // not recorded as served: do not hand out the answer (a replay would be possible)
            if (res.headersSent) return res.destroy(e instanceof Error ? e : undefined);
            res.removeHeader('content-length');
            res.statusCode = 500;
            return end('{"error":{"code":"STORE_FAILED","message":"could not record the payment as served"}}');
          },
        );
        return res;
      }) as ServerResponse['end'];
      next();
    })().catch(next);
  };
}

/**
 * Wraps the handler of an escrow service (behind `requirePayment`): its 2xx output is buffered, hashed into an evidence bundle, stored, and
 * `submitCompletion` is sent with the provider key before the response leaves, with X-ChainPe-Evidence-Hash. Direct and x402 payments have
 * no completion step: the handler just runs. If the evidence cannot be submitted the answer is 502 and the payer may retry.
 */
export function withEvidence<Req extends IncomingMessage, Res extends ServerResponse>(
  cp: ChainPe,
  handler: (req: Req, res: Res, next: Next) => unknown,
) {
  return (req: Req, res: Res, next: Next): void => {
    const run = () => {
      void (async () => handler(req, res, next))().catch(next);
    };
    const paid = paidRequests.get(req);
    if (!paid) return next(new ChainPeError('VALIDATION_ERROR', 'withEvidence must run behind requirePayment'));
    const { payment, serviceId } = paid;
    if (payment.via !== 'chainpe' || payment.mode !== 'escrow') return run();
    const startedAt = new Date();
    const chunks: Buffer[] = [];
    const push = (c: unknown, enc?: unknown) => {
      if (typeof c === 'string')
        chunks.push(Buffer.from(c, typeof enc === 'string' ? (enc as BufferEncoding) : 'utf8'));
      else if (c instanceof Uint8Array) chunks.push(Buffer.from(c));
    };
    const end = res.end.bind(res) as (b?: unknown) => void;
    res.write = ((c: unknown, enc?: unknown) => (push(c, enc), true)) as ServerResponse['write'];
    let ended = false;
    (res as ServerResponse).end = ((c?: unknown, enc?: unknown) => {
      if (ended) return res;
      ended = true;
      push(c, enc);
      const bytes = Buffer.concat(chunks);
      if (res.statusCode < 200 || res.statusCode >= 300) {
        end(bytes);
        return res;
      }
      const mediaType = String(res.getHeader('content-type') ?? 'application/octet-stream');
      submitEvidence(cp, payment, serviceId, { bytes, mediaType, startedAt }).then(
        (hash) => {
          if (!res.headersSent) res.setHeader('X-ChainPe-Evidence-Hash', hash);
          end(bytes);
        },
        (e: unknown) => {
          if (res.headersSent) return void res.destroy(); // the handler used writeHead(200): a cut connection, never an unproven 200
          for (const h of ['content-length', 'etag', 'content-encoding']) res.removeHeader(h);
          res.statusCode = 502;
          res.setHeader('content-type', 'application/json; charset=utf-8');
          end(JSON.stringify({ error: { code: 'EVIDENCE_FAILED', message: oneLine(e) } }));
        },
      );
      return res;
    }) as ServerResponse['end'];
    run();
  };
}
