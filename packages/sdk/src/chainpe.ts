/**
 * @chainpe-aevum/sdk core: construction (assertChain + token/intent domain re-check), agents,
 * services, payments (direct + escrow; relayer or self-submit), verify, wait (finality level), requests (confirm, dispute,
 * provider submitCompletion / recordDelivery), evidence. M5: PaymentPolicy (`cp.policy`, `viaPolicy` payments signed by a session
 * key, owner approval, session-signed confirm / dispute relayed through the vault), trust and reputation reads (`cp.trust`, `cp.reputation`).
 *
 * Rules: amounts are bigint; signing is local (the account never leaves the process); before signing, the SDK re-reads the service on
 * chain and refuses when payTo or price differ from the quote, or when the price exceeds `maxAmount`.
 */
import {
  createPublicClient,
  createWalletClient,
  decodeEventLog,
  http,
  keccak256,
  toBytes,
  type Account,
  type Hex,
  type LocalAccount,
  type PublicClient,
  type TransactionReceipt,
  type WalletClient,
} from 'viem';
import {
  CONFIRM_ESCROW_DATA_HASH,
  ChainPeError,
  ConsumerActionKind,
  DirectOutcome,
  MODE,
  confirmDirectDataHash,
  consumerActionTypedData,
  disputeDataHash,
  ownerApprovalTypedData,
  paymentPolicyAbi,
  spendTypedData,
  agentPaymentEscrowAbi,
  assertChain,
  chainPePaymentAbi,
  explorerLink,
  expectedTokenDomainSeparator,
  fiatTokenAbi,
  getNetwork,
  hashIntent,
  identityRegistryAbi,
  intentDomain,
  isLoopbackUrl,
  paymentToken,
  randomBytes32,
  receiveAuthorizationFromConfig,
  reputationRegistryAbi,
  requireContract,
  serviceRegistryAbi,
  computeRequestId,
  computeValidationRequestHash,
  validationRegistryAbi,
  toViemChain,
  type Address,
  type Hex32,
  type NetworkConfig,
  type NetworkId,
  type PaymentIntent,
  type PaymentMode,
} from '@chainpe-aevum/shared';
import { hashTypedData } from 'viem';
import { ApiClient } from './api.ts';
import { Policy, ReputationReads, Trust } from './policy.ts';

/**
 * A payment through PaymentPolicy (`viaPolicy`): the vault pays, the session key signs (Spend, ConsumerAction).
 * When the payment needs the owner's co-signature, `owner` (same process) signs at once; otherwise the SDK calls `onApprovalRequired`
 * and waits until the owner approves in the dashboard or with `chainpe policy approve <intentId>`.
 */
export interface ViaPolicy {
  sessionKey: LocalAccount;
  owner?: Account;
  onApprovalRequired?: (a: {
    intentId: string;
    reasonText: string | null;
    amount: bigint;
    payeeAgentId: bigint;
  }) => unknown;
  /** how long to wait for the owner's approval (default 10 min, capped by the intent window) */
  approvalTimeoutMs?: number;
}

/** A payment that was submitted: it may settle whatever happens next in this process. */
export interface SubmittedPayment {
  paymentId: Hex32;
  requestId: Hex32;
  intentId?: string;
  txHash?: Hex32;
}

export interface ChainPeOptions {
  network?: NetworkId | NetworkConfig;
  /** viem LocalAccount (or any Account the wallet client can sign with) */
  account?: Account;
  /** ChainPe API (…/v1). Default: CHAINPE_API_URL, else the network's hosted API; '' = no API (chain only) */
  apiUrl?: string;
  /** needed for writes through the API (quotes, relayer, documents); reads work without it. `chainpe login` creates one */
  apiKey?: string;
  agentId?: bigint;
  confirmations?: number;
  /** RPC override (else the network config's) */
  rpcUrl?: string;
  /** default: 'relayer' when apiUrl or apiKey is set, else 'self' */
  submit?: 'relayer' | 'self';
}

export type Finality = 'included' | 'confirmed' | 'verified';
const FINALITY_ORDER: Record<string, number> = { included: 1, confirmed: 2, verified: 3 };

export interface ServiceOnChain {
  agentId: bigint;
  payTo: Address;
  token: Address;
  price: bigint;
  category: Hex32;
  modes: number;
  requiredValidator: Address;
  minValidationScore: number;
  completionWindow: number;
  reviewWindow: number;
  active: boolean;
  version: number;
  name: string;
  endpoint: string;
  metadataURI: string;
  metadataHash: Hex32;
}

export interface Quote {
  requestId: Hex32;
  intentId?: string;
  paymentId: Hex32;
  target: Address;
  intent: PaymentIntent;
  mode: PaymentMode;
  /** vault payments: the session key and the Spend deadline it signs */
  sessionKey?: Address;
  spendDeadline?: bigint;
}

export interface PaymentStatus {
  paymentId: Hex32;
  mode: PaymentMode;
  finality: Finality;
  txHash: Hex32;
  blockNumber: number | null;
  confirmations: number | null;
  explorerUrl: string | null;
  escrowStatus: string | null;
  receiptStatus: string | null;
  amountAtomic: bigint;
  /** with requestId, the request key (set when read from the API) */
  payer?: Address;
  payerAgentId?: bigint;
}

export interface EvidenceInput {
  requestId: Hex32;
  paymentId: Hex32;
  serviceId: Hex32;
  providerAgentId: bigint;
  consumerAgentId?: bigint;
  input?: unknown;
  output: unknown;
  outputMediaType?: string;
  startedAt: Date;
  finishedAt: Date;
  model?: string;
}

const ZERO32 = `0x${'00'.repeat(32)}` as Hex32;

/** API failures that say nothing about the payment itself (polling continues; after submission the outcome is unknown, not failed). */
const isTransient = (e: unknown) =>
  e instanceof ChainPeError &&
  (['API_UNREACHABLE', 'RATE_LIMITED', 'INDEXER_LAGGING', 'INTERNAL'].includes(e.code) || /^HTTP_5\d\d$/.test(e.code));

/** Read a response body with a hard byte limit (the provider chooses its size). */
async function readLimited(r: Response, maxBytes: number): Promise<Uint8Array> {
  if (!r.body) return new Uint8Array();
  const reader = r.body.getReader();
  const parts: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new ChainPeError('RESPONSE_TOO_LARGE', `the provider response is larger than ${maxBytes} bytes`);
    }
    parts.push(value);
  }
  const out = new Uint8Array(n);
  let at = 0;
  for (const x of parts) {
    out.set(x, at);
    at += x.byteLength;
  }
  return out;
}

function intentFromApi(j: Record<string, string | number>): PaymentIntent {
  return {
    requestId: String(j.requestId) as Hex32,
    payerAgentId: BigInt(String(j.payerAgentId)),
    payeeAgentId: BigInt(String(j.payeeAgentId)),
    serviceId: String(j.serviceId) as Hex32,
    payer: String(j.payer) as Address,
    payTo: String(j.payTo) as Address,
    amount: BigInt(String(j.amount)),
    mode: String(j.mode) === '1' ? MODE.ESCROW : MODE.DIRECT,
    validAfter: BigInt(String(j.validAfter)),
    validBefore: BigInt(String(j.validBefore)),
    salt: String(j.salt) as Hex32,
  };
}

/** Canonical JSON text of a document the API stores; its keccak256 is the on-chain hash (note). */
export function documentHash(doc: unknown): { json: string; hash: Hex32 } {
  const json = JSON.stringify(doc);
  return { json, hash: keccak256(toBytes(json)) };
}

export class ChainPe {
  readonly cfg: NetworkConfig;
  readonly publicClient: PublicClient;
  readonly wallet?: WalletClient;
  readonly account?: Account;
  readonly api?: ApiClient;
  /** `api` for calls that need a key; undefined when the API is only the network default and there is no apiKey (then: chain only) */
  readonly writeApi?: ApiClient;
  agentId?: bigint;
  readonly submitMode: 'relayer' | 'self';
  readonly agents: Agents;
  readonly services: Services;
  readonly payments: Payments;
  readonly requests: Requests;
  readonly reputation: Reputation;
  readonly policy: Policy;
  readonly trust: Trust;

  constructor(o: ChainPeOptions = {}) {
    const base =
      typeof o.network === 'object'
        ? o.network
        : getNetwork(
            o.network ?? 'aevum-testnet',
            o.rpcUrl ? { env: { ...process.env, AEVUM_RPC_URL: o.rpcUrl, LOCAL_RPC_URL: o.rpcUrl } } : {},
          );
    this.cfg = {
      ...base,
      ...(o.rpcUrl ? { rpcUrl: o.rpcUrl } : {}),
      ...(o.confirmations ? { confirmations: o.confirmations } : {}),
    };
    const chain = toViemChain(this.cfg);
    this.publicClient = createPublicClient({ chain, transport: http(this.cfg.rpcUrl), cacheTime: 0 }) as PublicClient;
    if (o.account) {
      this.account = o.account;
      this.wallet = createWalletClient({ account: o.account, chain, transport: http(this.cfg.rpcUrl) });
    }
    // an rpcUrl on this machine is not the hosted API's chain: no default API then (shared resolveNetwork applies the same rule to env)
    const apiUrl = o.apiUrl ?? (o.rpcUrl && isLoopbackUrl(o.rpcUrl) ? process.env.CHAINPE_API_URL : base.apiUrl);
    if (apiUrl) {
      this.api = new ApiClient(apiUrl, o.apiKey);
      if (o.apiUrl || o.apiKey) this.writeApi = this.api;
    }
    this.agentId = o.agentId;
    this.submitMode = o.submit ?? (this.writeApi ? 'relayer' : 'self');
    this.agents = new Agents(this);
    this.services = new Services(this);
    this.payments = new Payments(this);
    this.requests = new Requests(this);
    this.reputation = new Reputation(this);
    this.policy = new Policy(this);
    this.trust = new Trust(this);
  }

  /**
   * Startup checks: assertChain (chain id, code, token decimals + domain), and the intent EIP-712 domains of
   * ChainPePayment / AgentPaymentEscrow equal what the SDK computes. Call once before paying.
   */
  async init(): Promise<this> {
    await assertChain(this.cfg, this.publicClient);
    const t = paymentToken(this.cfg);
    const sep = (await this.publicClient.readContract({
      address: t.address,
      abi: fiatTokenAbi,
      functionName: 'DOMAIN_SEPARATOR',
    })) as Hex;
    if (sep.toLowerCase() !== expectedTokenDomainSeparator(this.cfg, t).toLowerCase()) {
      throw new ChainPeError('CHAIN_MISMATCH', 'token EIP-712 domain differs from the config');
    }
    for (const name of ['chainPePayment', 'agentPaymentEscrow'] as const) {
      const addr = this.cfg.contracts[name];
      if (!addr) continue;
      const probe: PaymentIntent = {
        requestId: ZERO32,
        payerAgentId: 0n,
        payeeAgentId: 1n,
        serviceId: ZERO32,
        payer: addr,
        payTo: addr,
        amount: 1n,
        mode: MODE.DIRECT,
        validAfter: 0n,
        validBefore: 1n,
        salt: ZERO32,
      };
      const onchain = (await this.publicClient.readContract({
        address: addr,
        abi: name === 'chainPePayment' ? chainPePaymentAbi : agentPaymentEscrowAbi,
        functionName: 'hashIntent',
        args: [probe],
      })) as Hex;
      if (onchain !== hashIntent(probe, { chainId: this.cfg.chainId, verifyingContract: addr })) {
        throw new ChainPeError(
          'CHAIN_MISMATCH',
          `${name} intent domain differs from the SDK (${JSON.stringify(intentDomain({ chainId: this.cfg.chainId, verifyingContract: addr }))})`,
        );
      }
    }
    return this;
  }

  requireAccount(): Account {
    if (!this.account || !this.wallet)
      throw new ChainPeError('VALIDATION_ERROR', 'this call signs: construct ChainPe with an account');
    return this.account;
  }

  requireApi(): ApiClient {
    if (!this.api) throw new ChainPeError('VALIDATION_ERROR', 'this call needs the ChainPe API: pass apiUrl');
    return this.api;
  }

  explorer(tx: string): string {
    return explorerLink(this.cfg, 'tx', tx);
  }

  /** Send a contract call from the account and wait for the receipt (throws on revert). */
  /** One transaction at a time per account: two sales at the same moment must not race for the same nonce. */
  async send(
    address: Address,
    abi: readonly unknown[],
    functionName: string,
    args: unknown[],
  ): Promise<TransactionReceipt> {
    const prev = this.sending;
    let release!: () => void;
    this.sending = new Promise<void>((r) => (release = r));
    await prev;
    try {
      return await this.sendNow(address, abi, functionName, args);
    } finally {
      release();
    }
  }

  private sending: Promise<void> = Promise.resolve();

  private async sendNow(
    address: Address,
    abi: readonly unknown[],
    functionName: string,
    args: unknown[],
  ): Promise<TransactionReceipt> {
    const account = this.requireAccount();
    const hash = await this.wallet!.writeContract({
      account,
      chain: toViemChain(this.cfg),
      address,
      abi,
      functionName,
      args,
    } as Parameters<WalletClient['writeContract']>[0]);
    const rc = await this.publicClient.waitForTransactionReceipt({ hash });
    if (rc.status !== 'success') throw new ChainPeError('TX_REVERTED', `${functionName} reverted`, { txHash: hash });
    return rc;
  }

  /**
   * sign + tx + HTTP (`viaPolicy` pays from the PaymentPolicy vault): quote → maxAmount/payTo/price guards → sign → submit → wait
   * confirmed → call the service endpoint with X-ChainPe-Request-Id / X-ChainPe-Payment-Id → verify the evidence (escrow: the provider's
   * evidence outputHash must equal keccak256 of the body received) → confirm (autoConfirm 'on-match') or dispute (autoDispute).
   */
  async request<T = unknown>(
    serviceId: Hex32,
    o: {
      body?: unknown;
      headers?: Record<string, string>;
      method?: 'GET' | 'POST';
      mode?: PaymentMode;
      maxAmount: bigint;
      viaPolicy?: ViaPolicy;
      autoConfirm?: 'on-match' | 'never';
      accept?: (body: T) => boolean;
      autoDispute?: boolean;
      submit?: 'relayer' | 'self';
      endpoint?: string;
      timeoutMs?: number;
      requote?: number;
      onRequote?: Parameters<Payments['pay']>[1]['onRequote'];
      /** told as soon as the payment is submitted: from here on money may have moved, so keep these ids */
      onSubmitted?: (p: SubmittedPayment) => unknown;
      /** stops the run before the payment is signed or submitted; ignored afterwards */
      signal?: AbortSignal;
      /** largest response accepted from the provider (default 5 MB) */
      maxResponseBytes?: number;
    },
  ) {
    const svc = await this.services.getOnChain(serviceId);
    const inputHash = o.body === undefined ? ZERO32 : documentHash(o.body).hash;
    const paid = await this.payments.pay(serviceId, {
      maxAmount: o.maxAmount,
      inputHash,
      ...(o.viaPolicy ? { viaPolicy: o.viaPolicy } : {}),
      ...(o.mode ? { mode: o.mode } : {}),
      ...(o.submit ? { submit: o.submit } : {}),
      ...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}),
      ...(o.requote !== undefined ? { requote: o.requote } : {}),
      ...(o.onRequote ? { onRequote: o.onRequote } : {}),
      ...(o.onSubmitted ? { onSubmitted: o.onSubmitted } : {}),
      ...(o.signal ? { signal: o.signal } : {}),
    });
    // The payment is confirmed. From here every failure is reported in the result (`providerError`, `settleError`), never by losing it.
    let response: Response | undefined;
    let bytes: Uint8Array;
    let providerError: { code: string; message: string } | undefined;
    try {
      response = await fetch(o.endpoint ?? svc.endpoint, {
        method: o.method ?? (o.body === undefined ? 'GET' : 'POST'),
        headers: {
          ...(o.body !== undefined ? { 'content-type': 'application/json' } : {}),
          'x-chainpe-request-id': paid.requestId,
          'x-chainpe-payment-id': paid.paymentId,
          ...o.headers,
        },
        body: o.body === undefined ? undefined : JSON.stringify(o.body),
        redirect: 'manual', // a redirect could point the paid call anywhere, e.g. at this machine's own network
        signal: AbortSignal.timeout(o.timeoutMs ?? 120_000),
      });
      bytes = await readLimited(response, o.maxResponseBytes ?? 5_000_000);
      if (!response.ok)
        providerError = { code: 'PROVIDER_ERROR', message: `the provider answered HTTP ${response.status}` };
    } catch (e) {
      providerError =
        e instanceof ChainPeError
          ? { code: e.code, message: e.message }
          : { code: 'PROVIDER_UNREACHABLE', message: 'the provider did not answer after the payment' };
      bytes = new Uint8Array();
    }
    const text = new TextDecoder().decode(bytes);
    let body: T;
    try {
      body = JSON.parse(text) as T;
    } catch {
      body = text as T;
    }
    const result = {
      requestId: paid.requestId,
      paymentId: paid.paymentId,
      mode: paid.mode,
      txHash: paid.txHash as Hex32,
      explorerUrl: paid.explorerUrl,
      response: response ?? new Response(null, { status: 502 }),
      body,
      /** the provider did not deliver a 2xx response (escrow: refundable after the completion window unless it submitted work) */
      providerError,
      /** confirm / dispute failed after the output was received; the output and the payment stand */
      settleError: undefined as { code: string; message: string } | undefined,
      evidence: undefined as { hash: Hex32; matched: boolean } | undefined,
      confirmed: undefined as Hex32 | undefined,
      disputed: undefined as Hex32 | undefined,
    };
    if (paid.mode !== 'escrow') return result;
    // What counts is the evidence the provider put ON CHAIN for this payment, not the one a response header names (or omits).
    try {
      const onchain = await this.submittedEvidence(paid.paymentId, providerError ? 5_000 : 30_000);
      if (!onchain) return result; // nothing submitted: not releasable, refundable after the completion window
      const matched = !providerError && (await this.evidenceMatches(onchain, paid, bytes));
      result.evidence = { hash: onchain, matched };
      const accepted = matched && (o.accept ? o.accept(body) : true);
      if (accepted && (o.autoConfirm ?? 'on-match') === 'on-match') {
        await this.waitForRequestStatus(paid.requestId, 'submitted', o.timeoutMs ?? 60_000);
        result.confirmed = await this.requests.confirm(paid.paymentId, 'escrow', {
          requestId: paid.requestId,
          ...(o.viaPolicy ? { viaPolicy: o.viaPolicy } : {}),
        });
      } else if (!accepted && (o.autoDispute ?? true)) {
        await this.waitForRequestStatus(paid.requestId, 'submitted', o.timeoutMs ?? 60_000);
        result.disputed = await this.requests.dispute(
          paid.paymentId,
          providerError
            ? { code: 'NOT_DELIVERED', text: 'the provider submitted work on chain but did not return it' }
            : matched
              ? { code: 'WRONG_OUTPUT', text: 'output rejected by the consumer check' }
              : { code: 'HASH_MISMATCH', text: 'evidence outputHash does not match the response' },
          paid.requestId,
          o.viaPolicy,
        );
      }
    } catch (e) {
      result.settleError =
        e instanceof ChainPeError
          ? { code: e.code, message: e.message }
          : { code: 'ERROR', message: 'the escrow step after delivery failed' };
    }
    return result;
  }

  /** The evidence hash the provider submitted on chain for this escrow (waits for the RPC to show it), or null. */
  private async submittedEvidence(paymentId: Hex32, waitMs: number): Promise<Hex32 | null> {
    const end = Date.now() + waitMs;
    for (;;) {
      const e = (await this.publicClient.readContract({
        address: requireContract(this.cfg, 'agentPaymentEscrow'),
        abi: agentPaymentEscrowAbi,
        functionName: 'getEscrow',
        args: [paymentId],
      })) as unknown as { evidenceHash: Hex32 };
      if (e.evidenceHash && e.evidenceHash !== ZERO32) return e.evidenceHash;
      if (Date.now() > end) return null;
      await new Promise((r) => setTimeout(r, 500));
    }
  }

  /** The on-chain evidence document is authentic (its hash), is about THIS payment, and its outputHash is the bytes received. */
  private async evidenceMatches(hash: Hex32, paid: { paymentId: Hex32; requestId: Hex32 }, bytes: Uint8Array) {
    if (!this.api) return false;
    const doc = await this.api.get<Record<string, unknown>>(`/evidence/${hash}`).catch((e: unknown) => {
      if (isTransient(e)) throw e; // unknown is not a mismatch: never dispute because the API was busy
      return null;
    });
    const same = (a: unknown, b: string) => typeof a === 'string' && a.toLowerCase() === b.toLowerCase();
    return (
      !!doc &&
      same(documentHash(doc).hash, hash) &&
      same(doc.paymentId, paid.paymentId) &&
      same(doc.requestId, paid.requestId) &&
      same(doc.outputHash, keccak256(bytes))
    );
  }

  private async waitForRequestStatus(requestId: Hex32, status: string, timeoutMs: number) {
    if (!this.api) return;
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const r = await this.api.get<{ status: string }>(`/requests/${requestId}`).catch((e: unknown) => {
        if (isTransient(e)) return null;
        throw e;
      });
      if (r?.status === status) return;
      await new Promise((x) => setTimeout(x, 300));
    }
    throw new ChainPeError('TIMEOUT', `request ${requestId} did not reach ${status}`);
  }

  static event<T>(rc: TransactionReceipt, abi: readonly unknown[], name: string): T {
    for (const l of rc.logs) {
      try {
        const e = decodeEventLog({ abi: abi as never, data: l.data, topics: l.topics });
        if (e.eventName === name) return e.args as T;
      } catch {
        // another contract's log
      }
    }
    throw new ChainPeError('EVENT_MISSING', `no ${name} event in ${rc.transactionHash}`);
  }
}

// ------------------------------------------------------------------ agents

export class Agents {
  constructor(private readonly cp: ChainPe) {}

  /**
   * tx: calls register(agentURI, [chainpe.version = 1]). With `uri`, that URI is registered as is. Without it, the SDK builds the
   * registration file (API upload or a data: URI); the agentId is only known after the tx, so the first file carries a placeholder id
   * and a second tx (`setAgentURI`) replaces it with the final file that names this agent, which the indexer needs for a valid card.
   */
  async register(input: {
    name: string;
    description: string;
    capabilities?: string[];
    endpoint: string;
    image?: string;
    uri?: string;
  }): Promise<{ agentId: bigint; txHash: Hex; uri: string; uriTxHash: Hex | null; explorerUrl: string }> {
    this.cp.requireAccount();
    const id = requireContract(this.cp.cfg, 'identityRegistry');
    const uri = input.uri ?? (await this.storeRegistrationFile(input, 0n));
    const rc = await this.cp.send(id, identityRegistryAbi, 'register', [
      uri,
      [{ metadataKey: 'chainpe.version', metadataValue: '0x31' }],
    ]);
    const { agentId } = ChainPe.event<{ agentId: bigint }>(rc, identityRegistryAbi, 'Registered');
    this.cp.agentId ??= agentId;
    let finalUri = uri;
    let uriTxHash: Hex | null = null;
    if (!input.uri) {
      ({ uri: finalUri, txHash: uriTxHash } = await this.updateCard(agentId, input));
    }
    return {
      agentId,
      txHash: rc.transactionHash,
      uri: finalUri,
      uriTxHash,
      explorerUrl: this.cp.explorer(rc.transactionHash),
    };
  }

  /** tx: store the registration file that names `agentId` and point the agent at it (also finishes an interrupted `register`). */
  async updateCard(
    agentId: bigint,
    input: { name: string; description: string; capabilities?: string[]; endpoint: string; image?: string },
  ): Promise<{ uri: string; txHash: Hex }> {
    const uri = await this.storeRegistrationFile(input, agentId);
    return { uri, txHash: await this.updateURI(agentId, uri) };
  }

  /** The ERC-8004 registration file for `agentId` on this registry, stored by the API (or a data: URI without one). */
  private async storeRegistrationFile(
    input: { name: string; description: string; capabilities?: string[]; endpoint: string; image?: string },
    agentId: bigint,
  ): Promise<string> {
    const id = requireContract(this.cp.cfg, 'identityRegistry');
    const doc = {
      type: 'https://eips.ethereum.org/EIPS/eip-8004#registration-v1',
      name: input.name,
      description: input.description,
      ...(input.image ? { image: input.image } : {}),
      services: [{ name: 'chainpe', endpoint: input.endpoint }],
      registrations: [
        { agentId: parseInt(agentId.toString(), 10), agentRegistry: `eip155:${this.cp.cfg.chainId}:${id}` },
      ],
      chainpe: { version: '1', ...(input.capabilities?.length ? { capabilities: input.capabilities } : {}) },
    };
    return this.cp.writeApi
      ? (await this.cp.writeApi.post<{ uri: string }>('/agents/registration-file', doc)).uri
      : `data:application/json;base64,${Buffer.from(JSON.stringify(doc)).toString('base64')}`;
  }

  /** sign + tx: the wallet account signs EIP-712 AgentWalletSet; the owner sends setAgentWallet (deadline ≤ 5 min). */
  async setWallet(agentId: bigint, walletAccount: Account & { signTypedData: NonNullable<Account['signTypedData']> }) {
    const owner = this.cp.requireAccount();
    const id = requireContract(this.cp.cfg, 'identityRegistry');
    const now = (await this.cp.publicClient.getBlock()).timestamp;
    const deadline = now + 240n;
    const signature = await walletAccount.signTypedData({
      domain: { name: 'ERC8004IdentityRegistry', version: '1', chainId: this.cp.cfg.chainId, verifyingContract: id },
      types: {
        AgentWalletSet: [
          { name: 'agentId', type: 'uint256' },
          { name: 'newWallet', type: 'address' },
          { name: 'owner', type: 'address' },
          { name: 'deadline', type: 'uint256' },
        ],
      },
      primaryType: 'AgentWalletSet',
      message: { agentId, newWallet: walletAccount.address, owner: owner.address, deadline },
    });
    const rc = await this.cp.send(id, identityRegistryAbi, 'setAgentWallet', [
      agentId,
      walletAccount.address,
      deadline,
      signature,
    ]);
    return rc.transactionHash;
  }

  async updateURI(agentId: bigint, uri: string) {
    return (
      await this.cp.send(requireContract(this.cp.cfg, 'identityRegistry'), identityRegistryAbi, 'setAgentURI', [
        agentId,
        uri,
      ])
    ).transactionHash;
  }

  /** read: API, chain fallback (ownerOf, tokenURI, getAgentWallet). */
  async get(agentId: bigint) {
    if (this.cp.api) {
      try {
        return await this.cp.api.get<Record<string, unknown>>(`/agents/${agentId}`);
      } catch (e) {
        if (!(e instanceof ChainPeError) || e.code !== 'API_UNREACHABLE') throw e;
      }
    }
    const id = requireContract(this.cp.cfg, 'identityRegistry');
    const r = (fn: string) =>
      this.cp.publicClient.readContract({ address: id, abi: identityRegistryAbi, functionName: fn, args: [agentId] });
    const [owner, uri, wallet] = await Promise.all([r('ownerOf'), r('tokenURI'), r('getAgentWallet')]);
    return { agentId: agentId.toString(), owner, agentURI: uri, agentWallet: wallet, source: 'chain' };
  }

  async inspect(agentId: bigint) {
    return this.cp.requireApi().get<Record<string, unknown>>(`/agents/${agentId}/inspect`);
  }
}

// ------------------------------------------------------------------ services

export interface ServiceInput {
  name: string;
  price: bigint;
  category: string; // slug
  modes: PaymentMode[];
  endpoint: string;
  completionWindowS?: number;
  reviewWindowS?: number;
  validator?: Address;
  minValidationScore?: number;
  metadata?: Record<string, unknown>;
}

export class Services {
  constructor(private readonly cp: ChainPe) {}

  private input(s: ServiceInput, meta: { uri: string; hash: Hex32 }) {
    return {
      name: s.name,
      price: s.price,
      category: keccak256(toBytes(s.category)),
      modes: (s.modes.includes('direct') ? 1 : 0) | (s.modes.includes('escrow') ? 2 : 0),
      requiredValidator: s.validator ?? '0x0000000000000000000000000000000000000000',
      minValidationScore: s.minValidationScore ?? 0,
      completionWindow: s.completionWindowS ?? 600,
      reviewWindow: s.reviewWindowS ?? 120,
      endpoint: s.endpoint,
      metadataURI: meta.uri,
      metadataHash: meta.hash,
    };
  }

  private async storeMetadata(s: ServiceInput): Promise<{ uri: string; hash: Hex32 }> {
    if (!s.metadata) return { uri: '', hash: ZERO32 };
    if (this.cp.writeApi) {
      const r = await this.cp.writeApi.post<{ uri: string; hash: Hex32 }>('/services/metadata', s.metadata);
      if (!/^(https|ipfs):\/\//.test(r.uri)) {
        throw new ChainPeError(
          'VALIDATION_ERROR',
          `ServiceRegistry accepts only https:// or ipfs:// metadata URIs; the API returned ${r.uri}`,
        );
      }
      return r;
    }
    throw new ChainPeError(
      'VALIDATION_ERROR',
      "service metadata needs the ChainPe API with an apiKey (run 'chainpe login', or host it yourself and pass metadataURI)",
    );
  }

  /** tx: metadata (API or data: URI, hash = keccak of the stored bytes) → publishService. */
  async publish(s: ServiceInput, agentId: bigint | undefined = this.cp.agentId) {
    if (agentId === undefined) throw new ChainPeError('VALIDATION_ERROR', 'agentId is required');
    const meta = await this.storeMetadata(s);
    const rc = await this.cp.send(
      requireContract(this.cp.cfg, 'serviceRegistry'),
      serviceRegistryAbi,
      'publishService',
      [agentId, this.input(s, meta)],
    );
    const { serviceId } = ChainPe.event<{ serviceId: Hex32 }>(rc, serviceRegistryAbi, 'ServicePublished');
    return { serviceId, txHash: rc.transactionHash, metadataURI: meta.uri, metadataHash: meta.hash };
  }

  async update(serviceId: Hex32, s: ServiceInput) {
    const meta = await this.storeMetadata(s);
    return (
      await this.cp.send(requireContract(this.cp.cfg, 'serviceRegistry'), serviceRegistryAbi, 'updateService', [
        serviceId,
        this.input(s, meta),
      ])
    ).transactionHash;
  }

  async setActive(serviceId: Hex32, active: boolean) {
    return (
      await this.cp.send(requireContract(this.cp.cfg, 'serviceRegistry'), serviceRegistryAbi, 'setServiceActive', [
        serviceId,
        active,
      ])
    ).transactionHash;
  }

  /** read from chain (the source of truth the SDK checks quotes against). */
  async getOnChain(serviceId: Hex32): Promise<ServiceOnChain> {
    return (await this.cp.publicClient.readContract({
      address: requireContract(this.cp.cfg, 'serviceRegistry'),
      abi: serviceRegistryAbi,
      functionName: 'getService',
      args: [serviceId],
    })) as ServiceOnChain;
  }

  async get(serviceId: Hex32) {
    return this.cp.api
      ? this.cp.requireApi().get<Record<string, unknown>>(`/services/${serviceId}`)
      : this.getOnChain(serviceId);
  }

  async discover(
    q: {
      q?: string;
      category?: string;
      maxPrice?: bigint;
      mode?: PaymentMode;
      minScore?: number;
      minConfidence?: number;
      limit?: number;
      includeUnverified?: boolean;
    } = {},
  ) {
    const p = new URLSearchParams();
    if (q.q) p.set('q', q.q);
    if (q.category) p.set('category', q.category);
    if (q.maxPrice !== undefined) p.set('maxPriceAtomic', q.maxPrice.toString());
    if (q.mode) p.set('mode', q.mode);
    if (q.minScore !== undefined) p.set('minScore', String(q.minScore));
    if (q.minConfidence !== undefined) p.set('minConfidence', String(q.minConfidence));
    if (q.limit !== undefined) p.set('limit', String(q.limit));
    if (q.includeUnverified) p.set('includeUnverified', 'true');
    const r = await this.cp.requireApi().get<{
      data: Array<
        Record<string, unknown> & {
          priceAtomic: string;
          agentId: string;
          name: string;
          rank: number;
          serviceId: Hex32;
        }
      >;
    }>(`/services?${p}`);
    return r.data.map((x) => ({ ...x, priceAtomic: BigInt(x.priceAtomic), agentId: BigInt(x.agentId) }));
  }
}

// ------------------------------------------------------------------ payments

export class Payments {
  constructor(private readonly cp: ChainPe) {}

  /**
   * read: a quote + unsigned intent. With the API: POST /services/{id}/requests. Without it (self mode): built locally from the on-chain
   * service. Either way the result is checked against the chain before anything is signed.
   */
  async quote(
    serviceId: Hex32,
    o: {
      mode?: PaymentMode;
      inputHash?: Hex32;
      payerAgentId?: bigint;
      clientNonce?: Hex32;
      viaPolicy?: ViaPolicy;
    } = {},
  ): Promise<Quote> {
    const clientNonce = o.clientNonce ?? randomBytes32();
    const inputHash = o.inputHash ?? ZERO32;
    // vault payments: payer = PaymentPolicy, payer agent = the session's (AgentMismatch otherwise)
    const vault = o.viaPolicy ? this.cp.policy.address() : null;
    const session = o.viaPolicy ? await this.cp.policy.getSession(o.viaPolicy.sessionKey.address) : null;
    if (o.viaPolicy && !session)
      throw new ChainPeError('SessionNotFound', `no PaymentPolicy session for ${o.viaPolicy.sessionKey.address}`);
    const payer = vault ?? this.cp.requireAccount().address;
    const payerAgentId = session?.config.agentId ?? o.payerAgentId ?? this.cp.agentId ?? 0n;
    if (this.cp.writeApi) {
      const r = await this.cp.writeApi.post<{
        requestId: Hex32;
        intentId: string;
        paymentId: Hex32;
        target: Address;
        intent: Record<string, string | number>;
        quote: { mode: PaymentMode };
        spendDeadline?: string;
      }>(`/services/${serviceId}/requests`, {
        payer,
        inputHash,
        clientNonce,
        ...(o.mode ? { mode: o.mode } : {}),
        ...(payerAgentId > 0n ? { consumerAgentId: payerAgentId.toString() } : {}),
        ...(o.viaPolicy ? { sessionKey: o.viaPolicy.sessionKey.address } : {}),
      });
      return {
        requestId: r.requestId,
        intentId: r.intentId,
        paymentId: r.paymentId,
        target: r.target,
        intent: intentFromApi(r.intent),
        mode: r.quote.mode,
        ...(o.viaPolicy
          ? {
              sessionKey: o.viaPolicy.sessionKey.address,
              spendDeadline: BigInt(String(r.spendDeadline ?? r.intent.validBefore)),
            }
          : {}),
      };
    }
    const s = await this.cp.services.getOnChain(serviceId);
    const mode: PaymentMode = o.mode ?? ((s.modes & 2) !== 0 ? 'escrow' : 'direct');
    const now = (await this.cp.publicClient.getBlock()).timestamp;
    const intent: PaymentIntent = {
      requestId: computeRequestId({
        chainId: this.cp.cfg.chainId,
        payerAgentId,
        payeeAgentId: s.agentId,
        serviceId,
        payer,
        clientNonce,
      }),
      payerAgentId,
      payeeAgentId: s.agentId,
      serviceId,
      payer,
      payTo: s.payTo,
      amount: s.price,
      mode: mode === 'direct' ? MODE.DIRECT : MODE.ESCROW,
      validAfter: now - 60n,
      validBefore: now + 600n,
      salt: randomBytes32(),
    };
    const target = requireContract(this.cp.cfg, mode === 'direct' ? 'chainPePayment' : 'agentPaymentEscrow');
    return {
      requestId: intent.requestId,
      paymentId: hashIntent(intent, { chainId: this.cp.cfg.chainId, verifyingContract: target }),
      target,
      intent,
      mode,
      ...(o.viaPolicy ? { sessionKey: o.viaPolicy.sessionKey.address, spendDeadline: intent.validBefore } : {}),
    };
  }

  /** read: the guards before signing. Throws PRICE_MISMATCH / PAYTO_MISMATCH / MAX_AMOUNT_EXCEEDED / SERVICE_INACTIVE. */
  async checkQuote(q: Quote, maxAmount: bigint): Promise<void> {
    const s = await this.cp.services.getOnChain(q.intent.serviceId);
    if (!s.active) throw new ChainPeError('SERVICE_INACTIVE', 'the service is paused');
    if (s.payTo.toLowerCase() !== q.intent.payTo.toLowerCase())
      throw new ChainPeError('PAYTO_MISMATCH', 'quote payTo differs from the on-chain service');
    if (s.price !== q.intent.amount)
      throw new ChainPeError('PRICE_MISMATCH', 'quote price differs from the on-chain service price');
    if (q.intent.amount > maxAmount) {
      throw new ChainPeError('MAX_AMOUNT_EXCEEDED', `price ${q.intent.amount} is above maxAmount ${maxAmount}`, {
        price: q.intent.amount.toString(),
        maxAmount: maxAmount.toString(),
      });
    }
    const target = requireContract(this.cp.cfg, q.mode === 'direct' ? 'chainPePayment' : 'agentPaymentEscrow');
    if (target.toLowerCase() !== q.target.toLowerCase())
      throw new ChainPeError('VALIDATION_ERROR', 'quote target is not the configured contract');
    if (hashIntent(q.intent, { chainId: this.cp.cfg.chainId, verifyingContract: target }) !== q.paymentId) {
      throw new ChainPeError('VALIDATION_ERROR', 'quote paymentId does not hash from its intent');
    }
  }

  /** sign: EIP-3009 ReceiveWithAuthorization (tUSD8 domain from config, nonce = intentHash). */
  async signTokenAuthorization(intent: PaymentIntent, target: Address): Promise<Hex> {
    const account = this.cp.requireAccount();
    if (!account.signTypedData) throw new ChainPeError('VALIDATION_ERROR', 'account cannot sign typed data');
    const typed = receiveAuthorizationFromConfig(this.cp.cfg, intent, target);
    return account.signTypedData(typed);
  }

  /** The digest the token verifies (SDK-02 golden vectors). */
  tokenAuthorizationDigest(intent: PaymentIntent, target: Address): Hex32 {
    return hashTypedData(receiveAuthorizationFromConfig(this.cp.cfg, intent, target));
  }

  /** tx: relayer (API authorize + submit; gasless) or self (the account sends settle/fund and pays gas). */
  async submit(
    q: Quote,
    signature: Hex,
    mode: 'relayer' | 'self' = this.cp.submitMode,
  ): Promise<{ txHash?: Hex32; intentId?: string }> {
    if (mode === 'relayer') {
      const api = this.cp.requireApi();
      if (!q.intentId)
        throw new ChainPeError('VALIDATION_ERROR', 'relayer submission needs an API quote (pass apiKey)');
      await api.post(`/payments/intents/${q.intentId}/authorize`, { tokenSignature: signature });
      const r = await api.post<{ txHash: Hex32 | null }>(`/payments/intents/${q.intentId}/submit`);
      return { intentId: q.intentId, ...(r.txHash ? { txHash: r.txHash } : {}) };
    }
    if (q.intentId && this.cp.writeApi)
      await this.cp.writeApi
        .post(`/payments/intents/${q.intentId}/authorize`, { tokenSignature: signature })
        .catch(() => undefined);
    const rc = await this.cp.send(
      q.target,
      q.mode === 'direct' ? chainPePaymentAbi : agentPaymentEscrowAbi,
      q.mode === 'direct' ? 'settleWithAuthorization' : 'fundWithAuthorization',
      [q.intent, signature],
    );
    return { txHash: rc.transactionHash };
  }

  /** read: payment status from the API (indexed, with finality), or from the chain when there is no API. */
  async get(paymentId: Hex32): Promise<PaymentStatus> {
    const r = await this.cp.requireApi().get<Record<string, unknown>>(`/payments/${paymentId}`);
    return {
      paymentId,
      mode: r.mode as PaymentMode,
      finality: r.finality as Finality,
      txHash: r.txHash as Hex32,
      blockNumber: r.blockNumber as number | null,
      confirmations: r.confirmations as number | null,
      explorerUrl: r.explorerUrl as string | null,
      escrowStatus: r.escrowStatus as string | null,
      receiptStatus: r.receiptStatus as string | null,
      amountAtomic: BigInt(String(r.amountAtomic)),
      ...(r.payer ? { payer: r.payer as Address } : {}),
      ...(r.payerAgentId !== undefined && r.payerAgentId !== null
        ? { payerAgentId: BigInt(String(r.payerAgentId)) }
        : {}),
    };
  }

  /** read: wait until the payment reaches `finality` (default confirmed). Polls the API; chain-only when there is no API. */
  async wait(
    paymentId: Hex32,
    o: { finality?: Finality; timeoutMs?: number; intentId?: string; pollMs?: number } = {},
  ): Promise<PaymentStatus> {
    const want = FINALITY_ORDER[o.finality ?? 'confirmed']!;
    const deadline = Date.now() + (o.timeoutMs ?? 120_000);
    for (;;) {
      if (this.cp.api) {
        try {
          const s = await this.get(paymentId);
          if ((FINALITY_ORDER[s.finality] ?? 0) >= want) return s;
        } catch (e) {
          if (!(e instanceof ChainPeError) || (e.code !== 'NOT_FOUND' && !isTransient(e))) throw e;
          if (o.intentId && e.code === 'NOT_FOUND') {
            const i = await this.cp.api
              .get<{ status: string; lastErrorCode: string | null; lastError: string | null }>(
                `/payments/intents/${o.intentId}`,
              )
              .catch((x: unknown) => {
                if (isTransient(x)) return null;
                throw x;
              });
            if (i && ['failed', 'expired', 'cancelled'].includes(i.status)) {
              throw new ChainPeError(i.lastErrorCode ?? 'INTENT_FAILED', i.lastError ?? `intent ${i.status}`, {
                intentId: o.intentId,
                notPaid: true,
              });
            }
          }
        }
      } else {
        const s = await this.waitOnChain(paymentId);
        if (s) return s;
      }
      if (Date.now() > deadline)
        throw new ChainPeError('TIMEOUT', `payment ${paymentId} not ${o.finality ?? 'confirmed'} in time`);
      await new Promise((r) => setTimeout(r, o.pollMs ?? 500));
    }
  }

  private async waitOnChain(paymentId: Hex32): Promise<PaymentStatus | null> {
    for (const [name, abi, ev] of [
      ['chainPePayment', chainPePaymentAbi, 'PaymentSettled'],
      ['agentPaymentEscrow', agentPaymentEscrowAbi, 'EscrowFunded'],
    ] as const) {
      const address = this.cp.cfg.contracts[name];
      if (!address) continue;
      const logs = await this.cp.publicClient.getContractEvents({
        address,
        abi,
        eventName: ev,
        args: { paymentId } as never,
        fromBlock: BigInt(this.cp.cfg.contracts.deployedAtBlock ?? 0),
      });
      const l = logs[0];
      if (!l || l.blockNumber === null) continue;
      const head = await this.cp.publicClient.getBlockNumber({ cacheTime: 0 });
      const conf = head - l.blockNumber + 1n;
      if (conf < BigInt(this.cp.cfg.confirmations)) return null;
      return {
        paymentId,
        mode: name === 'chainPePayment' ? 'direct' : 'escrow',
        finality: 'confirmed',
        txHash: l.transactionHash as Hex32,
        blockNumber: parseInt(l.blockNumber.toString(), 10),
        confirmations: parseInt(conf.toString(), 10),
        explorerUrl: this.cp.explorer(l.transactionHash ?? '') || null,
        escrowStatus: null,
        receiptStatus: null,
        amountAtomic: (l.args as { amount: bigint }).amount,
      };
    }
    return null;
  }

  /** read: API verify (DB vs chain field by field). */
  async verify(paymentId: Hex32) {
    return this.cp.requireApi().get<{
      match: boolean;
      fields: Record<string, { db: string; chain: string | null; ok: boolean }>;
      finality: string;
    }>(`/payments/${paymentId}/verify`);
  }

  async history(f: { agentId?: bigint; role?: 'payer' | 'payee'; limit?: number } = {}) {
    const p = new URLSearchParams();
    if (f.agentId !== undefined) p.set('agentId', f.agentId.toString());
    if (f.role) p.set('role', f.role);
    if (f.limit) p.set('limit', String(f.limit));
    return this.cp
      .requireApi()
      .get<{ data: Array<Record<string, unknown>>; nextCursor: string | null }>(`/payments?${p}`);
  }

  /**
   * sign + tx: quote → guards (maxAmount, payTo, price) → sign → submit → wait (confirmed). The core of `request()`.
   * A price change between the quote and the submission (`PriceMismatch` from the relayer's pre-flight, or `PRICE_MISMATCH` when the
   * API's quote lags the chain) re-quotes and signs again, up to `requote` times (default 2; 0 = off). The new price must still be
   * ≤ maxAmount (`MAX_AMOUNT_EXCEEDED` otherwise, nothing signed); `onRequote` is told before each new attempt.
   */
  async pay(
    serviceId: Hex32,
    o: {
      maxAmount: bigint;
      mode?: PaymentMode;
      submit?: 'relayer' | 'self';
      inputHash?: Hex32;
      finality?: Finality;
      timeoutMs?: number;
      viaPolicy?: ViaPolicy;
      requote?: number;
      onRequote?: (r: { attempt: number; code: string; previousAmount: bigint | null }) => unknown;
      onSubmitted?: (p: SubmittedPayment) => unknown;
      signal?: AbortSignal;
    },
  ) {
    if (typeof o.maxAmount !== 'bigint') throw new ChainPeError('VALIDATION_ERROR', 'maxAmount (bigint) is mandatory');
    const retries = o.requote ?? 2;
    for (let attempt = 0; ; attempt++) {
      let quoted: bigint | null = null;
      try {
        return await this.payOnce(serviceId, o, (q) => (quoted = q.intent.amount));
      } catch (e) {
        const code = e instanceof ChainPeError ? e.code : '';
        if (attempt >= retries || (code !== 'PriceMismatch' && code !== 'PRICE_MISMATCH')) throw e;
        await o.onRequote?.({ attempt: attempt + 1, code, previousAmount: quoted });
        await new Promise((r) => setTimeout(r, 1000 * (attempt + 1))); // let the indexer see the new price
      }
    }
  }

  private async payOnce(serviceId: Hex32, o: Parameters<Payments['pay']>[1], onQuote: (q: Quote) => void) {
    const q = await this.quote(serviceId, {
      ...(o.mode ? { mode: o.mode } : {}),
      ...(o.inputHash ? { inputHash: o.inputHash } : {}),
      ...(o.viaPolicy ? { viaPolicy: o.viaPolicy } : {}),
    });
    onQuote(q);
    await this.checkQuote(q, o.maxAmount);
    if (o.signal?.aborted)
      throw new ChainPeError('CANCELLED', 'cancelled before anything was signed; nothing was paid');
    const ids = { paymentId: q.paymentId, requestId: q.requestId, ...(q.intentId ? { intentId: q.intentId } : {}) };
    let status: PaymentStatus;
    let submitted: { txHash?: Hex32 };
    try {
      submitted = o.viaPolicy
        ? await this.payViaPolicy(q, o.viaPolicy, o.submit ?? this.cp.submitMode)
        : await this.submit(q, await this.signTokenAuthorization(q.intent, q.target), o.submit);
      await o.onSubmitted?.({ ...ids, ...(submitted.txHash ? { txHash: submitted.txHash } : {}) });
      status = await this.wait(q.paymentId, {
        finality: o.finality ?? 'confirmed',
        ...(q.intentId ? { intentId: q.intentId } : {}),
        ...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}),
      });
    } catch (e) {
      // TIMEOUT and API trouble do not mean "not paid": hand back the ids so the caller checks the payment and does not pay again
      if (e instanceof ChainPeError && (e.code === 'TIMEOUT' || isTransient(e)))
        throw new ChainPeError(e.code, e.message, { ...e.details, ...ids, maybePaid: true }, e);
      throw e;
    }
    return { ...q, status, txHash: status.txHash ?? submitted.txHash, explorerUrl: status.explorerUrl ?? '' };
  }

  /** sign: the session key's EIP-712 Spend over the intent hash on the target. */
  signSpend(intent: PaymentIntent, sessionKey: LocalAccount, deadline: bigint, target?: Address): Promise<Hex> {
    const t =
      target ?? requireContract(this.cp.cfg, intent.mode === MODE.ESCROW ? 'agentPaymentEscrow' : 'chainPePayment');
    const intentHash = hashIntent(intent, { chainId: this.cp.cfg.chainId, verifyingContract: t });
    const vault = { chainId: this.cp.cfg.chainId, paymentPolicy: this.cp.policy.address() };
    return sessionKey.signTypedData(
      spendTypedData(vault, { sessionKey: sessionKey.address, intentHash, target: t, deadline }),
    );
  }

  /** sign (owner side): OwnerApproval for a vault payment. */
  async signOwnerApproval(
    intent: PaymentIntent,
    owner: Account,
    sessionKey: Address,
    deadline: bigint,
    target?: Address,
  ) {
    if (!owner.signTypedData) throw new ChainPeError('VALIDATION_ERROR', 'owner account cannot sign typed data');
    const t =
      target ?? requireContract(this.cp.cfg, intent.mode === MODE.ESCROW ? 'agentPaymentEscrow' : 'chainPePayment');
    const intentHash = hashIntent(intent, { chainId: this.cp.cfg.chainId, verifyingContract: t });
    const vault = { chainId: this.cp.cfg.chainId, paymentPolicy: this.cp.policy.address() };
    return owner.signTypedData(
      ownerApprovalTypedData(vault, { owner: owner.address, sessionKey, intentHash, deadline }),
    );
  }

  /**
   * sign + tx: previewPay first (a refused payment is never signed: ChainPeError with the vault's reason and its sentence), the
   * session key signs Spend, then relayer (API authorize → owner approval when needed → submit) or self (the account sends pay).
   */
  private async payViaPolicy(
    q: Quote,
    v: ViaPolicy,
    mode: 'relayer' | 'self',
  ): Promise<{ txHash?: Hex32; intentId?: string }> {
    const decision = await this.cp.policy.preview(q.intent, v.sessionKey.address);
    if (!decision.ok)
      throw new ChainPeError(decision.reason ?? 'POLICY_REJECTED', decision.reasonText ?? 'blocked by PaymentPolicy', {
        reason: decision.reason,
        tier: decision.tier,
        checks: decision.checks,
      });
    const deadline = q.spendDeadline ?? q.intent.validBefore;
    const sessionSignature = await this.signSpend(q.intent, v.sessionKey, deadline, q.target);
    if (mode === 'self') {
      const session = await this.cp.policy.getSession(v.sessionKey.address);
      let ownerSig: Hex = '0x';
      if (decision.needsOwnerApproval) {
        if (!v.owner)
          throw new ChainPeError(
            'OwnerApprovalRequired',
            decision.reasonText ?? 'this payment needs the owner approval',
            {
              reason: 'OwnerApprovalRequired',
            },
          );
        if (session && session.owner.toLowerCase() !== v.owner.address.toLowerCase())
          throw new ChainPeError('NotSessionOwner', `the session owner is ${session.owner}`);
        ownerSig = await this.signOwnerApproval(q.intent, v.owner, v.sessionKey.address, deadline, q.target);
      }
      const rc = await this.cp.send(this.cp.policy.address(), paymentPolicyAbi, 'pay', [
        q.intent,
        v.sessionKey.address,
        deadline,
        sessionSignature,
        ownerSig,
      ]);
      return { txHash: rc.transactionHash as Hex32 };
    }
    const api = this.cp.requireApi();
    if (!q.intentId) throw new ChainPeError('VALIDATION_ERROR', 'relayer submission needs an API quote (pass apiKey)');
    const intentId = q.intentId;
    const a = await api.typed.call('authorizeIntent', { params: { intentId }, body: { sessionSignature } });
    if (a.status === 'awaiting_approval') {
      if (v.owner) {
        const ownerSignature = await this.signOwnerApproval(
          q.intent,
          v.owner,
          v.sessionKey.address,
          deadline,
          q.target,
        );
        const signed = await api.typed.call('authorizeIntent', { params: { intentId }, body: { ownerSignature } });
        if (signed.status !== 'signed')
          throw new ChainPeError('OWNER_APPROVAL_REQUIRED', `the owner approval was not accepted (${signed.status})`, {
            intentId,
          });
      } else {
        const text = (a.reasonText ?? 'This payment needs owner approval. [OWNER_APPROVAL_REQUIRED]').replace(
          '<id>',
          intentId,
        );
        await v.onApprovalRequired?.({
          intentId,
          reasonText: text,
          amount: q.intent.amount,
          payeeAgentId: q.intent.payeeAgentId,
        });
        // approvalTimeoutMs 0: do not wait (the intent stays queued; once the owner approves, the relayer pays it)
        if (v.approvalTimeoutMs === 0)
          throw new ChainPeError('OWNER_APPROVAL_REQUIRED', text, { intentId, requestId: q.requestId });
        const windowMs =
          (parseInt((q.intent.validBefore - BigInt(Math.floor(Date.now() / 1000))).toString(), 10) - 30) * 1000;
        const end = Date.now() + Math.min(v.approvalTimeoutMs ?? 600_000, Math.max(0, windowMs));
        for (;;) {
          const i = await api.typed.call('getIntent', { params: { intentId } });
          if (i.status !== 'awaiting_approval') {
            if (['failed', 'expired', 'cancelled'].includes(i.status))
              throw new ChainPeError(i.lastErrorCode ?? 'INTENT_FAILED', i.lastError ?? `intent ${i.status}`, {
                intentId,
              });
            break;
          }
          if (Date.now() > end)
            throw new ChainPeError('OWNER_APPROVAL_REQUIRED', text, { intentId, requestId: q.requestId });
          await new Promise((r) => setTimeout(r, 500));
        }
      }
    }
    const r = await api.typed.call('submitIntent', { params: { intentId } });
    return { intentId, ...(r.txHash ? { txHash: r.txHash as Hex32 } : {}) };
  }

  /** tx (provider, direct): refund part of a payment (needs a token allowance to ChainPePayment). */
  async refund(paymentId: Hex32, amount: bigint) {
    const pay = requireContract(this.cp.cfg, 'chainPePayment');
    await this.cp.send(paymentToken(this.cp.cfg).address, fiatTokenAbi, 'approve', [pay, amount]);
    return (await this.cp.send(pay, chainPePaymentAbi, 'refund', [paymentId, amount])).transactionHash;
  }
}

// ------------------------------------------------------------------ requests

export class Requests {
  constructor(private readonly cp: ChainPe) {}

  /**
   * A request's status. A requestId is unique per (payer, payerAgentId) on chain, not on its own; without `key` the API
   * returns the request it quoted (or the only one) and answers REQUEST_AMBIGUOUS (409) when several payers used the requestId.
   */
  status(requestId: Hex32, key?: { payer: Address; payerAgentId: bigint }) {
    const qs = key ? `?payer=${key.payer}&payerAgentId=${key.payerAgentId.toString()}` : '';
    return this.cp.requireApi().get<Record<string, unknown>>(`/requests/${requestId}${qs}`);
  }

  /**
   * Vault payments: the session key that paid signs ConsumerAction; with the API the relayer submits it through PaymentPolicy (gasless)
   * and this waits until it is included; without the API the account sends the vault call itself.
   */
  private async vaultAction(
    paymentId: Hex32,
    requestId: Hex32 | undefined,
    kind: 'confirm' | 'dispute',
    v: ViaPolicy,
    o: { outcome?: 'satisfied' | 'unsatisfied'; reason?: { code: string; text: string }; timeoutMs?: number },
  ): Promise<Hex32> {
    const api = this.cp.writeApi;
    if (api) {
      const rid = requestId ?? ((await api.typed.call('getPayment', { params: { paymentId } })).requestId as Hex32);
      const body =
        kind === 'confirm'
          ? { ...(o.outcome ? { outcome: o.outcome } : {}) }
          : { reasonCode: o.reason!.code as 'OTHER', reasonText: o.reason!.text };
      const call = (extra: { sessionSignature?: string; deadline?: string }) =>
        kind === 'confirm'
          ? api.typed.call('confirmRequest', { params: { requestId: rid }, body: { ...body, ...extra } })
          : api.typed.call('disputeRequest', {
              params: { requestId: rid },
              body: { ...(body as { reasonCode: 'OTHER'; reasonText: string }), ...extra },
            });
      const t = await call({});
      if (t.kind !== 'consumerAction' || !t.typedData || !t.deadline)
        throw new ChainPeError(
          'VALIDATION_ERROR',
          'the API did not return ConsumerAction typed data for this vault payment',
        );
      if (t.sessionKey && t.sessionKey.toLowerCase() !== v.sessionKey.address.toLowerCase())
        throw new ChainPeError('BadSessionSignature', `payment ${paymentId} was paid by session ${t.sessionKey}`);
      const chainNow = (await this.cp.publicClient.getBlock()).timestamp;
      const sessionSignature = await v.sessionKey.signTypedData(
        this.localConsumerAction(
          t.typedData,
          paymentId,
          kind,
          v.sessionKey.address,
          BigInt(t.deadline),
          chainNow,
          o.outcome,
        ),
      );
      const r = await call({ sessionSignature, deadline: t.deadline });
      const end = Date.now() + (o.timeoutMs ?? 120_000);
      for (;;) {
        const acts = await api.typed.call('listRequestActions', { params: { requestId: rid } });
        const a = acts.data.find((x) => x.actionId === r.actionId);
        if (a?.status === 'included') return a.txHash as Hex32;
        if (a?.status === 'failed')
          throw new ChainPeError(a.lastErrorCode ?? 'TX_REVERTED', `the relayed ${a.action} failed`, {
            actionId: a.actionId,
          });
        if (Date.now() > end) throw new ChainPeError('TIMEOUT', `relayed ${kind} not included in time`);
        await new Promise((x) => setTimeout(x, 300));
      }
    }
    // no API: sign and send the vault call from the account (pays gas)
    const vault = { chainId: this.cp.cfg.chainId, paymentPolicy: this.cp.policy.address() };
    const deadline = (await this.cp.publicClient.getBlock()).timestamp + 600n;
    const sessionKey = v.sessionKey.address;
    const sign = (action: 1 | 2 | 3, dataHash: Hex32) =>
      v.sessionKey.signTypedData(consumerActionTypedData(vault, { sessionKey, paymentId, action, dataHash, deadline }));
    if (kind === 'dispute') {
      const reasonHash = documentHash({
        schema: 'chainpe.dispute.v1',
        paymentId,
        reasonCode: o.reason!.code,
        reasonText: o.reason!.text,
      }).hash;
      const sig = await sign(ConsumerActionKind.DISPUTE_ESCROW, disputeDataHash(reasonHash, ''));
      return (
        await this.cp.send(vault.paymentPolicy, paymentPolicyAbi, 'disputeEscrow', [
          paymentId,
          reasonHash,
          '',
          deadline,
          sig,
        ])
      ).transactionHash as Hex32;
    }
    const spend = (await this.cp.publicClient.readContract({
      address: vault.paymentPolicy,
      abi: paymentPolicyAbi,
      functionName: 'spends',
      args: [paymentId],
    })) as readonly [Address, Address, Address, bigint, bigint];
    if (spend[2].toLowerCase() === requireContract(this.cp.cfg, 'agentPaymentEscrow').toLowerCase()) {
      const sig = await sign(ConsumerActionKind.CONFIRM_ESCROW, CONFIRM_ESCROW_DATA_HASH);
      return (await this.cp.send(vault.paymentPolicy, paymentPolicyAbi, 'confirmEscrow', [paymentId, deadline, sig]))
        .transactionHash as Hex32;
    }
    const outcome = o.outcome === 'unsatisfied' ? DirectOutcome.UNSATISFIED : DirectOutcome.SATISFIED;
    const sig = await sign(ConsumerActionKind.CONFIRM_DIRECT, confirmDirectDataHash(outcome));
    return (
      await this.cp.send(vault.paymentPolicy, paymentPolicyAbi, 'confirmDirect', [paymentId, outcome, deadline, sig])
    ).transactionHash as Hex32;
  }

  /**
   * The ConsumerAction to sign, built here: domain, session key and paymentId are ours, the action must be the one asked for. From the
   * API's proposal only the deadline (bounded) and, for a dispute, the hash of the stored reason are used, so a wrong or hostile API
   * can never get a Spend signature (money) out of confirm or dispute.
   */
  private localConsumerAction(
    proposed: unknown,
    paymentId: Hex32,
    kind: 'confirm' | 'dispute',
    sessionKey: Address,
    deadline: bigint,
    /** the chain's clock, which is what the contract compares the deadline with */
    chainNow: bigint,
    outcome?: 'satisfied' | 'unsatisfied',
  ) {
    const m = ((proposed ?? {}) as { message?: { action?: unknown; dataHash?: unknown } }).message ?? {};
    const action = [1, 2, 3].find((a) => a === m.action || String(a) === m.action);
    const bad = (why: string) =>
      new ChainPeError('UNEXPECTED_TYPED_DATA', `the API proposed ${why}; nothing was signed`);
    if (deadline > chainNow + 7_200n) throw bad('a deadline more than two hours away');
    let dataHash: Hex32;
    if (kind === 'dispute') {
      if (action !== ConsumerActionKind.DISPUTE_ESCROW) throw bad('an action that is not a dispute');
      if (typeof m.dataHash !== 'string' || !/^0x[0-9a-f]{64}$/i.test(m.dataHash)) throw bad('a malformed reason hash');
      dataHash = m.dataHash as Hex32;
    } else if (action === ConsumerActionKind.CONFIRM_ESCROW) dataHash = CONFIRM_ESCROW_DATA_HASH;
    else if (action === ConsumerActionKind.CONFIRM_DIRECT)
      dataHash = confirmDirectDataHash(outcome === 'unsatisfied' ? DirectOutcome.UNSATISFIED : DirectOutcome.SATISFIED);
    else throw bad('an action that is not a confirmation');
    return consumerActionTypedData(
      { chainId: this.cp.cfg.chainId, paymentPolicy: this.cp.policy.address() },
      { sessionKey, paymentId, action: action as 1 | 2 | 3, dataHash, deadline },
    );
  }

  /**
   * tx (consumer): escrow confirmCompletion or direct confirmService(SATISFIED). Vault payments (`viaPolicy`): the session key that paid
   * signs ConsumerAction and the relayer submits PaymentPolicy.confirmEscrow / confirmDirect (gasless).
   */
  async confirm(
    paymentId: Hex32,
    mode: PaymentMode,
    o: { viaPolicy?: ViaPolicy; requestId?: Hex32; outcome?: 'satisfied' | 'unsatisfied'; timeoutMs?: number } = {},
  ) {
    if (o.viaPolicy) return this.vaultAction(paymentId, o.requestId, 'confirm', o.viaPolicy, o);
    void mode;
    const rc =
      mode === 'escrow'
        ? await this.cp.send(
            requireContract(this.cp.cfg, 'agentPaymentEscrow'),
            agentPaymentEscrowAbi,
            'confirmCompletion',
            [paymentId],
          )
        : await this.cp.send(requireContract(this.cp.cfg, 'chainPePayment'), chainPePaymentAbi, 'confirmService', [
            paymentId,
            1,
          ]);
    return rc.transactionHash;
  }

  /** tx (consumer, escrow): stores the reason via the API (or hashes it locally) and sends dispute; vault payments: relayed disputeEscrow. */
  async dispute(paymentId: Hex32, reason: { code: string; text: string }, requestId?: Hex32, viaPolicy?: ViaPolicy) {
    if (viaPolicy) return this.vaultAction(paymentId, requestId, 'dispute', viaPolicy, { reason });
    let reasonUri = '';
    let reasonHash: Hex32;
    if (this.cp.writeApi && requestId) {
      const r = await this.cp.writeApi.post<{ reasonUri: string; reasonHash: Hex32 }>(
        `/requests/${requestId}/dispute`,
        {
          reasonCode: reason.code,
          reasonText: reason.text,
        },
      );
      reasonUri = r.reasonUri;
      reasonHash = r.reasonHash;
    } else
      reasonHash = documentHash({
        schema: 'chainpe.dispute.v1',
        paymentId,
        reasonCode: reason.code,
        reasonText: reason.text,
      }).hash;
    return (
      await this.cp.send(requireContract(this.cp.cfg, 'agentPaymentEscrow'), agentPaymentEscrowAbi, 'dispute', [
        paymentId,
        reasonHash,
        reasonUri,
      ])
    ).transactionHash;
  }

  /** pure: the evidence bundle (evidence.schema.json) and its hash. */
  buildEvidence(e: EvidenceInput) {
    const doc = {
      schema: 'chainpe.evidence.v1',
      requestId: e.requestId,
      paymentId: e.paymentId,
      serviceId: e.serviceId,
      providerAgentId: e.providerAgentId.toString(),
      ...(e.consumerAgentId !== undefined ? { consumerAgentId: e.consumerAgentId.toString() } : {}),
      ...(e.input !== undefined ? { inputHash: documentHash(e.input).hash } : {}),
      outputHash: typeof e.output === 'string' ? keccak256(toBytes(e.output)) : documentHash(e.output).hash,
      outputMediaType: e.outputMediaType ?? 'application/json',
      startedAt: e.startedAt.toISOString(),
      finishedAt: e.finishedAt.toISOString(),
      ...(e.model ? { model: e.model } : {}),
    };
    const { json, hash } = documentHash(doc);
    return { doc, json, hash };
  }

  /**
   * tx (provider, escrow): upload the evidence (API) and submitCompletion. When the escrow snapshot names a `requiredValidator` and no
   * `validationRequestHash` is given, it first opens the validation: requestHash =
   * keccak256(abi.encode("chainpe.validation.v1", chainId, paymentId, evidenceHash)), a request document `{ paymentId, requestId,
   * serviceId, evidenceURI, evidenceHash, checks }` stored through the API, and `validationRequest(validator, payeeAgentId, requestURI,
   * requestHash)` from this account (it must be the payee agent's owner or operator; skipped when the request already exists).
   */
  async submitCompletion(paymentId: Hex32, evidence: { doc: unknown; hash: Hex32 }, validationRequestHash?: Hex32) {
    let uri = '';
    if (this.cp.writeApi) {
      const r = await this.cp.writeApi.post<{ uri: string; hash: Hex32 }>('/evidence', evidence.doc);
      if (r.hash !== evidence.hash)
        throw new ChainPeError('VALIDATION_ERROR', 'stored evidence hash differs from the local hash');
      uri = r.uri;
    }
    let vrh = validationRequestHash ?? ZERO32;
    let validationTx: Hex32 | undefined;
    if (validationRequestHash === undefined) {
      const escrow = requireContract(this.cp.cfg, 'agentPaymentEscrow');
      const e = (await this.cp.publicClient.readContract({
        address: escrow,
        abi: agentPaymentEscrowAbi,
        functionName: 'getEscrow',
        args: [paymentId],
      })) as unknown as { requestId: Hex32; serviceId: Hex32; payeeAgentId: bigint; requiredValidator: Address };
      if (e.requiredValidator && !/^0x0{40}$/i.test(e.requiredValidator)) {
        vrh = computeValidationRequestHash({ chainId: this.cp.cfg.chainId, paymentId, evidenceHash: evidence.hash });
        const registry = requireContract(this.cp.cfg, 'validationRegistry');
        const exists = await this.cp.publicClient
          .readContract({
            address: registry,
            abi: validationRegistryAbi,
            functionName: 'getValidationStatus',
            args: [vrh],
          })
          .then(
            () => true,
            () => false, // upstream reverts "unknown" for a hash never requested
          );
        if (!exists) {
          const request = {
            paymentId,
            requestId: e.requestId,
            serviceId: e.serviceId,
            evidenceURI: uri,
            evidenceHash: evidence.hash,
            checks: ['schema', 'hash', 'deadline', 'citations-resolve', 'non-empty'],
          };
          const requestUri = this.cp.writeApi
            ? (await this.cp.writeApi.post<{ uri: string }>('/evidence', request)).uri
            : '';
          validationTx = (
            await this.cp.send(registry, validationRegistryAbi, 'validationRequest', [
              e.requiredValidator,
              e.payeeAgentId,
              requestUri,
              vrh,
            ])
          ).transactionHash as Hex32;
        }
      }
    }
    const rc = await this.cp.send(
      requireContract(this.cp.cfg, 'agentPaymentEscrow'),
      agentPaymentEscrowAbi,
      'submitCompletion',
      [paymentId, evidence.hash, uri, vrh],
    );
    return {
      txHash: rc.transactionHash,
      uri,
      ...(vrh !== ZERO32 ? { validationRequestHash: vrh } : {}),
      ...(validationTx ? { validationTx } : {}),
    };
  }

  /** tx (provider, direct): recordDelivery(deliveryHash, uri). */
  async recordDelivery(paymentId: Hex32, deliveryHash: Hex32, uri = '') {
    return (
      await this.cp.send(requireContract(this.cp.cfg, 'chainPePayment'), chainPePaymentAbi, 'recordDelivery', [
        paymentId,
        deliveryHash,
        uri,
      ])
    ).transactionHash;
  }
}

// ------------------------------------------------------------------ reputation (give only in M3)

export class Reputation extends ReputationReads {
  constructor(private readonly chainpe: ChainPe) {
    super(chainpe);
  }

  /**
   * tx: API prepares (eligibility + file); the eligible client sends giveFeedback: `from` (for a vault payment, the session key that
   * paid; it needs a little tQDAY) or the account.
   */
  async give(requestId: Hex32, value: number, comment?: string, o: { from?: Account } = {}) {
    const cp = this.chainpe;
    const r = await cp
      .requireApi()
      .post<{ call: { to: Address; data: Hex }; client: Address }>('/reputation/feedback/prepare', {
        requestId,
        value,
        ...(comment ? { comment } : {}),
      });
    if (r.call.to.toLowerCase() !== requireContract(cp.cfg, 'reputationRegistry').toLowerCase())
      throw new ChainPeError('UNEXPECTED_TARGET', 'the API proposed a call to another contract; nothing was sent');
    const account = o.from ?? cp.requireAccount();
    if (account.address.toLowerCase() !== r.client.toLowerCase())
      throw new ChainPeError(
        'CLIENT_MISMATCH',
        `this feedback must come from ${r.client} (the eligible client), not ${account.address}`,
      );
    const wallet: WalletClient = o.from
      ? createWalletClient({ account: o.from, chain: toViemChain(cp.cfg), transport: http(cp.cfg.rpcUrl) })
      : cp.wallet!;
    const hash = await wallet.sendTransaction({
      account,
      chain: toViemChain(cp.cfg),
      to: r.call.to,
      data: r.call.data,
    } as Parameters<WalletClient['sendTransaction']>[0]);
    const rc = await cp.publicClient.waitForTransactionReceipt({ hash });
    if (rc.status !== 'success') throw new ChainPeError('TX_REVERTED', 'giveFeedback reverted');
    void reputationRegistryAbi;
    return hash;
  }
}
