/**
 * Revert decoding for pre-flight and receipts: ChainPe custom errors are decoded
 * with the ABIs from packages/shared (code = the error name); tUSD8 revert strings map to API codes (VERIFIED for tUSD8).
 */
import {
  BaseError,
  ContractFunctionRevertedError,
  ExecutionRevertedError,
  HttpRequestError,
  InsufficientFundsError,
  LimitExceededRpcError,
  NonceTooLowError,
  ResourceUnavailableRpcError,
  RpcRequestError,
  SocketClosedError,
  TimeoutError,
  WebSocketRequestError,
  decodeErrorResult,
  type Abi,
  type Hex,
} from 'viem';
import { agentPaymentEscrowAbi, chainPePaymentAbi, paymentPolicyAbi, serviceRegistryAbi } from '@chainpe-aevum/shared';

const ERROR_ABI = [...paymentPolicyAbi, ...chainPePaymentAbi, ...agentPaymentEscrowAbi, ...serviceRegistryAbi].filter(
  (x, i, all) => x.type === 'error' && all.findIndex((y) => y.type === 'error' && y.name === x.name) === i,
) as Abi;

export const TOKEN_REVERTS: Array<[RegExp, string, string?]> = [
  [/FiatTokenV2: invalid signature|EIP2612: invalid signature/, 'INVALID_SIGNATURE'],
  [/Blacklistable: account is blacklisted/, 'ACCOUNT_BLACKLISTED'],
  [/Pausable: paused/, 'TOKEN_PAUSED'],
  [/ERC20: transfer amount exceeds balance/, 'INSUFFICIENT_BALANCE'],
  [/ERC20: transfer amount exceeds allowance/, 'INSUFFICIENT_ALLOWANCE'],
  [/authorization is expired|permit is expired/, 'INTENT_EXPIRED'],
  [/authorization is not yet valid/, 'VALIDATION_ERROR', 'NOT_YET_VALID'],
  [/authorization is used or canceled/, 'AUTHORIZATION_USED'],
];

export interface DecodedRevert {
  code: string; // API code or contract error name
  contractError?: string;
  reason?: string;
  message: string;
  data?: Hex;
}

function findData(e: unknown): Hex | undefined {
  let cur: unknown = e;
  for (let i = 0; i < 8 && cur; i++) {
    const d = (cur as { data?: unknown }).data;
    if (typeof d === 'string' && d.startsWith('0x')) return d as Hex;
    if (d && typeof d === 'object' && typeof (d as { data?: unknown }).data === 'string')
      return (d as { data: Hex }).data;
    cur = (cur as { cause?: unknown }).cause;
  }
  return undefined;
}

/** Turns a viem error from eth_call / estimateGas / a reverted receipt into a code. Unknown reverts → UNKNOWN_REVERT. */
export function decodeRevert(e: unknown): DecodedRevert {
  const message = e instanceof Error ? ((e as BaseError).shortMessage ?? e.message) : String(e);
  if (e instanceof BaseError) {
    const rev = e.walk((x) => x instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError | null;
    if (rev?.data?.errorName && rev.data.errorName !== 'Error') {
      return { code: rev.data.errorName, contractError: rev.data.errorName, message };
    }
  }
  const data = findData(e);
  if (data && data.length >= 10 && !data.startsWith('0x08c379a0')) {
    try {
      const d = decodeErrorResult({ abi: ERROR_ABI, data });
      return { code: d.errorName, contractError: d.errorName, message, data };
    } catch {
      // not a ChainPe error
    }
  }
  const text = `${message} ${(e as { details?: string })?.details ?? ''} ${e instanceof Error ? e.message : ''}`;
  for (const [re, code, reason] of TOKEN_REVERTS) {
    if (re.test(text)) return { code, ...(reason ? { reason } : {}), message, ...(data ? { data } : {}) };
  }
  return { code: 'UNKNOWN_REVERT', message, ...(data ? { data } : {}) };
}

/**
 * The node's own words. viem's `message` also prints the request, and its calldata is chosen by callers: never match that
 * (`502` inside a nonce is not a bad gateway).
 */
function nodeMessage(e: unknown): string {
  if (!(e instanceof BaseError)) return e instanceof Error ? e.message : String(e);
  const rpc = e.walk((x) => x instanceof RpcRequestError) as RpcRequestError | null;
  return (rpc ?? e).details ?? '';
}
const hasType = (e: unknown, ...types: Array<new (...a: never[]) => Error>) =>
  e instanceof BaseError && e.walk((x) => types.some((t) => x instanceof t)) !== null;

function isRevert(e: unknown): boolean {
  if (hasType(e, ExecutionRevertedError, ContractFunctionRevertedError)) return true;
  return /execution reverted|^vm exception/i.test(nodeMessage(e));
}

/**
 * Transient = retry: the node was not reached or did not answer, or the mempool already holds this nonce. Everything else fails fast (§3
 * retry table). Decided by the decoded revert first, then by the error type; the node's message only for the three mempool answers.
 */
export function isTransient(e: unknown): boolean {
  if (isRevert(e)) return false;
  if (
    hasType(
      e,
      HttpRequestError, // no connection, or any HTTP status that is not 2xx
      TimeoutError,
      WebSocketRequestError,
      SocketClosedError,
      LimitExceededRpcError,
      ResourceUnavailableRpcError,
      NonceTooLowError,
    )
  )
    return true;
  if (e instanceof BaseError) {
    const rpc = e.walk((x) => x instanceof RpcRequestError) as RpcRequestError | null;
    if (rpc?.code === -32005 || rpc?.code === -32002) return true;
  } else if (/^(ECONN|ETIMEDOUT|EPIPE|EAI_AGAIN|ENOTFOUND|UND_ERR)/.test(String((e as { code?: unknown })?.code ?? '')))
    return true;
  return isNonceTooLow(e) || isInMempool(e) || /^replacement transaction underpriced/i.test(nodeMessage(e));
}

/** The node has this very transaction already: a repeated broadcast worked. */
export function isInMempool(e: unknown): boolean {
  return /^(already known|alreadyknown|transaction already imported|known transaction)/i.test(nodeMessage(e));
}

export function isNonceTooLow(e: unknown): boolean {
  if (isRevert(e)) return false;
  return hasType(e, NonceTooLowError) || /^(nonce too low|nonce has already been used)/i.test(nodeMessage(e));
}

export function isOutOfGas(e: unknown): boolean {
  // anchored at the start of the node's message: a contract's revert string comes after "execution reverted: "
  if (
    /^(insufficient funds|(out of gas: )?gas required exceeds allowance|insufficient balance for transfer)/i.test(
      nodeMessage(e),
    )
  )
    return true;
  return !isRevert(e) && hasType(e, InsufficientFundsError);
}

/** Thrown inside a submit transaction, so the nonce reservation rolls back with it; the caller acts after the rollback. */
export class PauseQueue extends Error {
  constructor(
    readonly reason: string,
    readonly neededWei?: bigint,
  ) {
    super(reason);
  }
}
export class RefuseRow extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
