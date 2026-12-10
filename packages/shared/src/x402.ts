/**
 * x402 v2, scheme `exact`, asset transfer method `eip3009` on ChainPe (docs/adr/011-x402-v2-facilitator.md): the wire types, the
 * offer built from the on-chain service, the checks every side runs (facilitator, relayer, provider) and the proof that a transaction
 * really executed one authorization. No ChainPe contract is involved: the payer signs a plain EIP-3009 TransferWithAuthorization to the
 * service's `payTo`. Money is bigint; the wire uses decimal strings.
 */
import {
  TransactionReceiptNotFoundError,
  encodeFunctionData,
  getAddress,
  isAddressEqual,
  parseAbi,
  parseEventLogs,
  recoverTypedDataAddress,
  type Log,
  type PublicClient,
} from 'viem';
import { paymentToken } from './networks/config.ts';
import type { NetworkConfig } from './networks/types.ts';
import type { Address, Hex, Hex32 } from './types.ts';

export const X402_VERSION = 2;
/** HTTP transport headers (specs/transports-v2/http.md) */
export const X402_HEADERS = {
  required: 'PAYMENT-REQUIRED',
  signature: 'PAYMENT-SIGNATURE',
  response: 'PAYMENT-RESPONSE',
} as const;
/** `maxTimeoutSeconds` of our offers: a standard client signs validBefore = now + this */
export const X402_MAX_TIMEOUT_S = 300;
/** settle needs at least this much of the validity window left (seconds) */
export const X402_MIN_SECONDS_LEFT = 30n;
/** an authorization valid for longer than this is refused: it bounds how long a used one can be presented again */
export const X402_MAX_WINDOW_S = 3600n;
/** a settled payment can be presented again (after a failed answer) until this long after its `validBefore` */
export const X402_REDEEM_S = 86_400n;
/**
 * blocks searched for a transfer somebody else submitted (one eth_getLogs). The QDay Aevum RPC refuses a range over 1000 blocks
 * ("block range too large, max range: 1000"), and fromBlock..latest counts both ends: stay below it.
 */
export const X402_LOOKBACK_BLOCKS = 900n;
/** a spent nonce without a matching log is final only after it was already spent this many blocks ago (slow log index, reorg) */
export const X402_USED_GRACE_BLOCKS = 10n;

export const TRANSFER_WITH_AUTHORIZATION_TYPES = {
  TransferWithAuthorization: [
    { name: 'from', type: 'address' },
    { name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'validAfter', type: 'uint256' },
    { name: 'validBefore', type: 'uint256' },
    { name: 'nonce', type: 'bytes32' },
  ],
} as const;

/** The `bytes signature` overload, as verified on tUSD8. */
export const eip3009Abi = parseAbi([
  'function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, bytes signature)',
  'function authorizationState(address authorizer, bytes32 nonce) view returns (bool)',
  'function balanceOf(address account) view returns (uint256)',
  'event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)',
  'event Transfer(address indexed from, address indexed to, uint256 value)',
]);

/** Error codes of the spec (§9) and of the reference EVM facilitator, plus `chainpe_*` for what only ChainPe checks. */
export type X402Reason =
  | 'invalid_x402_version'
  | 'invalid_payload'
  | 'invalid_payment_requirements'
  | 'unsupported_scheme'
  | 'invalid_network'
  | 'insufficient_funds'
  | 'invalid_exact_evm_payload_signature'
  | 'invalid_exact_evm_payload_recipient_mismatch'
  | 'invalid_exact_evm_payload_authorization_value_mismatch'
  | 'invalid_exact_evm_payload_authorization_valid_after'
  | 'invalid_exact_evm_payload_authorization_valid_before'
  | 'invalid_exact_evm_nonce_already_used'
  | 'invalid_exact_evm_transaction_simulation_failed'
  | 'invalid_transaction_state'
  | 'unexpected_settle_error'
  | 'settlement_pending'
  | 'chainpe_service_unavailable'
  | 'chainpe_redeem_window_over';

export class X402Error extends Error {
  readonly reason: X402Reason;

  constructor(reason: X402Reason, message: string) {
    super(message);
    this.name = 'X402Error';
    this.reason = reason;
  }
}

export interface X402Requirements {
  scheme: string;
  network: string;
  amount: string;
  asset: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra: Record<string, unknown>;
}

export interface X402PaymentRequired {
  x402Version: 2;
  error?: string;
  resource: { url: string; description?: string; serviceName?: string };
  accepts: X402Requirements[];
  extensions?: Record<string, { info: unknown; schema: unknown }>;
}

export interface X402SettleResponse {
  success: boolean;
  errorReason?: string;
  errorMessage?: string;
  payer?: string;
  transaction: string;
  network: string;
  amount?: string;
}

export interface X402Authorization {
  from: Address;
  to: Address;
  value: bigint;
  validAfter: bigint;
  validBefore: bigint;
  nonce: Hex32;
}

/** A parsed PaymentPayload. `accepted.extra.serviceId` is what binds the plain transfer to one ChainPe service. */
export interface X402Payment {
  accepted: X402Requirements;
  serviceId: Hex32;
  authorization: X402Authorization;
  signature: Hex;
  raw: Record<string, unknown>;
}

/** The on-chain fields an offer is made of (ServiceRegistry.getService). */
export interface X402Service {
  payTo: Address;
  token: Address;
  price: bigint;
  modes: number;
  active: boolean;
}

// ------------------------------------------------------------------ offer

/** Why a service cannot take x402 payments now, or null. Only direct mode: there is no escrow behind a plain transfer. */
export function x402Unavailable(cfg: NetworkConfig, s: X402Service): string | null {
  if (!s.active) return 'the service is paused';
  if ((s.modes & 1) === 0) return 'the service accepts escrow payments only';
  if (!isAddressEqual(s.token, paymentToken(cfg).address)) return 'the service is priced in another token';
  return null;
}

/** The PaymentRequirements of a service, from its current on-chain price and payTo. */
export function x402Requirements(cfg: NetworkConfig, serviceId: Hex32, s: X402Service): X402Requirements {
  const t = paymentToken(cfg);
  return {
    scheme: 'exact',
    network: cfg.caip2,
    amount: s.price.toString(),
    asset: getAddress(t.address),
    payTo: getAddress(s.payTo),
    maxTimeoutSeconds: X402_MAX_TIMEOUT_S,
    // name/version: the token's EIP-712 domain; paymentFlow 'upfront': settled before the resource runs (spec §6.1)
    extra: { name: t.eip712.name, version: t.eip712.version, paymentFlow: 'upfront', serviceId },
  };
}

// ------------------------------------------------------------------ wire

export function x402Encode(v: unknown): string {
  const bytes = new TextEncoder().encode(JSON.stringify(v));
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

export function x402Decode(header: string): unknown {
  try {
    if (header.length > 16_384) throw new Error('too long');
    return JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(header.trim()), (c) => c.charCodeAt(0))));
  } catch {
    throw new X402Error('invalid_payload', 'the payment header is not base64 JSON');
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const matches = (v: unknown, re: RegExp): v is string => typeof v === 'string' && re.test(v);
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const BYTES32 = /^0x[0-9a-fA-F]{64}$/;
const UINT = /^\d{1,77}$/;

export function parseX402Requirements(v: unknown): X402Requirements & { serviceId: Hex32 } {
  const bad = (what: string) => new X402Error('invalid_payment_requirements', `payment requirements: ${what}`);
  if (!isObject(v)) throw bad('not an object');
  if (v.scheme !== 'exact') throw new X402Error('unsupported_scheme', 'only the scheme "exact" is supported');
  if (typeof v.network !== 'string') throw bad('network');
  if (!matches(v.amount, UINT)) throw bad('amount');
  if (!matches(v.asset, ADDRESS)) throw bad('asset');
  if (!matches(v.payTo, ADDRESS)) throw bad('payTo');
  if (typeof v.maxTimeoutSeconds !== 'number') throw bad('maxTimeoutSeconds');
  if (!isObject(v.extra) || !matches(v.extra.serviceId, BYTES32)) throw bad('extra.serviceId (the ChainPe service)');
  if (v.extra.assetTransferMethod !== undefined && v.extra.assetTransferMethod !== 'eip3009')
    throw bad('only the eip3009 transfer method is supported');
  return {
    scheme: v.scheme,
    network: v.network,
    amount: v.amount,
    asset: v.asset,
    payTo: v.payTo,
    maxTimeoutSeconds: v.maxTimeoutSeconds,
    extra: v.extra,
    serviceId: v.extra.serviceId.toLowerCase() as Hex32,
  };
}

/** Strict parse of a v2 PaymentPayload (scheme exact, EIP-3009). Throws X402Error. */
export function parseX402Payment(v: unknown): X402Payment {
  const bad = (what: string) => new X402Error('invalid_payload', `payment payload: ${what}`);
  if (!isObject(v)) throw bad('not an object');
  if (v.x402Version !== X402_VERSION) throw new X402Error('invalid_x402_version', 'only x402 version 2 is supported');
  const { serviceId, ...accepted } = parseX402Requirements(v.accepted);
  if (!isObject(v.payload) || !isObject(v.payload.authorization)) throw bad('payload.authorization is missing');
  // 65 bytes = a plain EOA signature. Contract-wallet signatures (ERC-1271) are refused: their validity can change between the
  // simulation and the block, which would burn the relayer's gas.
  if (!matches(v.payload.signature, /^0x[0-9a-fA-F]{130}$/))
    throw new X402Error('invalid_exact_evm_payload_signature', 'the signature must be 65 bytes (an EOA signature)');
  const a = v.payload.authorization;
  if (!matches(a.from, ADDRESS) || !matches(a.to, ADDRESS)) throw bad('authorization.from / .to');
  if (!matches(a.value, UINT) || !matches(a.validAfter, UINT) || !matches(a.validBefore, UINT))
    throw bad('authorization.value / .validAfter / .validBefore');
  if (!matches(a.nonce, BYTES32)) throw bad('authorization.nonce');
  return {
    accepted,
    serviceId,
    signature: v.payload.signature as Hex,
    authorization: {
      from: a.from.toLowerCase() as Address,
      to: a.to.toLowerCase() as Address,
      value: BigInt(a.value),
      validAfter: BigInt(a.validAfter),
      validBefore: BigInt(a.validBefore),
      nonce: a.nonce.toLowerCase() as Hex32,
    },
    raw: v,
  };
}

/** The key a payment is settled and served once by. */
export const x402Key = (a: Pick<X402Authorization, 'from' | 'nonce'>) => `${a.from}:${a.nonce}`.toLowerCase();

// ------------------------------------------------------------------ checks

/** The TransferWithAuthorization typed data, with the token domain from the network config (never from the payload). */
export function transferAuthorizationTypedData(cfg: NetworkConfig, a: X402Authorization) {
  const t = paymentToken(cfg);
  return {
    domain: {
      name: t.eip712.name,
      version: t.eip712.version,
      chainId: cfg.chainId,
      verifyingContract: t.address,
    },
    types: TRANSFER_WITH_AUTHORIZATION_TYPES,
    primaryType: 'TransferWithAuthorization' as const,
    message: a,
  };
}

export function transferWithAuthorizationData(a: X402Authorization, signature: Hex): Hex {
  return encodeFunctionData({
    abi: eip3009Abi,
    functionName: 'transferWithAuthorization',
    args: [a.from, a.to, a.value, a.validAfter, a.validBefore, a.nonce, signature],
  });
}

/** What was asked for, what was accepted and what was signed must all be this network, this token, this payTo and this exact amount. */
export function checkX402Terms(cfg: NetworkConfig, p: X402Payment, req: X402Requirements & { serviceId: Hex32 }): void {
  const token = paymentToken(cfg).address;
  for (const r of [req, p.accepted]) {
    if (r.network !== cfg.caip2) throw new X402Error('invalid_network', `this facilitator settles on ${cfg.caip2}`);
    if (!isAddressEqual(r.asset as Address, token))
      throw new X402Error('invalid_payment_requirements', `the asset must be ${token}`);
  }
  if (req.serviceId !== p.serviceId)
    throw new X402Error('invalid_payment_requirements', 'the payment was made for another service');
  if (!isAddressEqual(req.payTo as Address, p.authorization.to))
    throw new X402Error('invalid_exact_evm_payload_recipient_mismatch', 'the authorization pays another address');
  if (BigInt(req.amount) !== p.authorization.value)
    throw new X402Error(
      'invalid_exact_evm_payload_authorization_value_mismatch',
      `the authorization is for ${p.authorization.value}, the price is ${req.amount}`,
    );
}

/** The current on-chain service: active, direct mode, same payTo, price exactly the signed value. */
export function checkX402Service(cfg: NetworkConfig, a: X402Authorization, s: X402Service): void {
  const why = x402Unavailable(cfg, s);
  if (why) throw new X402Error('chainpe_service_unavailable', why);
  if (!isAddressEqual(s.payTo, a.to))
    throw new X402Error('invalid_exact_evm_payload_recipient_mismatch', 'payTo is not the service payTo on chain');
  if (s.price !== a.value)
    throw new X402Error(
      'invalid_exact_evm_payload_authorization_value_mismatch',
      `the on-chain price is ${s.price}, the authorization is for ${a.value}`,
    );
}

/** `nowS` is the chain's clock (latest block timestamp). */
export function checkX402Window(a: X402Authorization, nowS: bigint): void {
  if (a.validAfter >= nowS)
    throw new X402Error('invalid_exact_evm_payload_authorization_valid_after', 'the authorization is not valid yet');
  const left = a.validBefore - nowS;
  if (left < X402_MIN_SECONDS_LEFT)
    throw new X402Error(
      'invalid_exact_evm_payload_authorization_valid_before',
      left <= 0n ? 'the authorization expired' : `only ${left} s left (need ${X402_MIN_SECONDS_LEFT})`,
    );
  if (left > X402_MAX_WINDOW_S)
    throw new X402Error(
      'invalid_exact_evm_payload_authorization_valid_before',
      `the authorization is valid for ${left} s (at most ${X402_MAX_WINDOW_S})`,
    );
}

export async function checkX402Signature(cfg: NetworkConfig, p: X402Payment): Promise<void> {
  const signer = await recoverTypedDataAddress({
    ...transferAuthorizationTypedData(cfg, p.authorization),
    signature: p.signature,
  }).catch(() => null);
  if (!signer || !isAddressEqual(signer, p.authorization.from))
    throw new X402Error('invalid_exact_evm_payload_signature', 'the authorization is not signed by its `from` address');
}

// ------------------------------------------------------------------ chain proof

/**
 * True when these logs contain exactly this transfer: the token's AuthorizationUsed(from, nonce) immediately followed by its
 * Transfer(from, to, value), as FiatToken emits them. A nonce spent on another recipient or amount does not match, and neither does an
 * unrelated transfer elsewhere in the same transaction.
 */
export function logsProveTransfer(logs: readonly Log[], token: Address, a: X402Authorization): boolean {
  const own = parseEventLogs({
    abi: eip3009Abi,
    logs: logs.filter((l) => isAddressEqual(l.address, token)),
  });
  return own.some((used) => {
    if (used.eventName !== 'AuthorizationUsed') return false;
    if (!isAddressEqual(used.args.authorizer, a.from) || used.args.nonce.toLowerCase() !== a.nonce.toLowerCase())
      return false;
    const next = own.find((l) => l.logIndex === used.logIndex + 1);
    return (
      next?.eventName === 'Transfer' &&
      isAddressEqual(next.args.from, a.from) &&
      isAddressEqual(next.args.to, a.to) &&
      next.args.value === a.value
    );
  });
}

type ChainReader = Pick<PublicClient, 'readContract' | 'getBlockNumber' | 'getLogs' | 'getTransactionReceipt'>;

export function authorizationUsed(
  client: Pick<PublicClient, 'readContract'>,
  cfg: NetworkConfig,
  a: X402Authorization,
  blockNumber?: bigint,
) {
  return client.readContract({
    address: paymentToken(cfg).address,
    abi: eip3009Abi,
    functionName: 'authorizationState',
    args: [a.from, a.nonce],
    ...(blockNumber === undefined ? {} : { blockNumber }),
  });
}

export type AuthorizationFate =
  | { state: 'unused' }
  /** this exact transfer is on chain, whoever sent it (a front-runner can submit the public payload first; the money still goes to `to`) */
  | { state: 'settled'; txHash: Hex32; blockNumber: bigint }
  /** the nonce was cancelled or spent on another transfer, and that has the confirmations */
  | { state: 'spent' }
  /** spent, but it is too early to say on what: ask again in a few blocks */
  | { state: 'unsure' };

/**
 * What happened to an authorization. Only `unused`, `settled` and the final `spent` are answers: right after a nonce is used, a node may
 * not serve the log yet, and the block may still be reorged away.
 */
export async function authorizationFate(
  client: ChainReader,
  cfg: NetworkConfig,
  a: X402Authorization,
): Promise<AuthorizationFate> {
  if (!(await authorizationUsed(client, cfg, a))) return { state: 'unused' };
  const token = paymentToken(cfg).address;
  const head = await client.getBlockNumber({ cacheTime: 0 });
  const [used] = await client.getLogs({
    address: token,
    event: eip3009Abi[3],
    args: { authorizer: a.from, nonce: a.nonce },
    fromBlock: head > X402_LOOKBACK_BLOCKS ? head - X402_LOOKBACK_BLOCKS : 0n,
    toBlock: 'latest',
  });
  if (used?.transactionHash) {
    const rc = await client.getTransactionReceipt({ hash: used.transactionHash }).catch((e: unknown) => {
      if (e instanceof TransactionReceiptNotFoundError) return null;
      throw e;
    });
    if (!rc) return { state: 'unsure' };
    if (rc.status === 'success' && logsProveTransfer(rc.logs, token, a))
      return { state: 'settled', txHash: rc.transactionHash, blockNumber: rc.blockNumber };
    return { state: head - rc.blockNumber + 1n >= BigInt(cfg.confirmations) ? 'spent' : 'unsure' };
  }
  const grace = X402_USED_GRACE_BLOCKS > BigInt(cfg.confirmations) ? X402_USED_GRACE_BLOCKS : BigInt(cfg.confirmations);
  if (head < grace) return { state: 'unsure' };
  // a node that cannot answer for an old block does not make the failure final
  const before = await authorizationUsed(client, cfg, a, head - grace).catch(() => false);
  return { state: before ? 'spent' : 'unsure' };
}

/**
 * The payer-side checks that need the chain: an already settled authorization passes whatever its window says (the money moved, so it can
 * still be redeemed); an unused one needs its window and the balance.
 */
export async function checkX402Payable(
  client: ChainReader & Pick<PublicClient, 'getBlock'>,
  cfg: NetworkConfig,
  a: X402Authorization,
): Promise<AuthorizationFate> {
  const [fate, block, balance] = await Promise.all([
    authorizationFate(client, cfg, a),
    client.getBlock({ blockTag: 'latest' }),
    client.readContract({
      address: paymentToken(cfg).address,
      abi: eip3009Abi,
      functionName: 'balanceOf',
      args: [a.from],
    }),
  ]);
  checkX402Redeemable(a, block.timestamp);
  if (fate.state === 'spent')
    throw new X402Error(
      'invalid_exact_evm_nonce_already_used',
      'this authorization was cancelled or its nonce was spent on another transfer',
    );
  if (fate.state !== 'unused') return fate;
  checkX402Window(a, block.timestamp);
  if (balance < a.value)
    throw new X402Error('insufficient_funds', `the payer holds ${balance}, the price is ${a.value} (atomic units)`);
  return fate;
}

/** A paid authorization is a ticket for one answer, not forever: the replay protection must not outlive the records it stands on. */
export function checkX402Redeemable(a: X402Authorization, nowS: bigint): void {
  if (nowS > a.validBefore + X402_REDEEM_S)
    throw new X402Error('chainpe_redeem_window_over', 'this payment is too old to be used');
}

/**
 * Provider-side proof, independent of the facilitator's answer: `txHash` executed this authorization, it has the network's confirmations
 * and its block is still canonical.
 */
export async function transferConfirmed(
  client: ChainReader & Pick<PublicClient, 'getBlock'>,
  cfg: NetworkConfig,
  a: X402Authorization,
  txHash: Hex32,
): Promise<boolean> {
  const rc = await client.getTransactionReceipt({ hash: txHash });
  if (rc.status !== 'success' || !logsProveTransfer(rc.logs, paymentToken(cfg).address, a)) return false;
  const head = await client.getBlockNumber({ cacheTime: 0 });
  if (head - rc.blockNumber + 1n < BigInt(cfg.confirmations)) return false;
  return (await client.getBlock({ blockNumber: rc.blockNumber })).hash === rc.blockHash;
}
