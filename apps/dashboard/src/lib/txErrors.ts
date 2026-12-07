/**
 * Plain-sentence errors: contract custom errors are decoded with the packages/shared ABIs
 * (`policyErrorName`) and worded with `policyReasonText` (the sentences); token revert strings follow
 * API errors keep their code.
 */
import { BaseError, ContractFunctionRevertedError, UserRejectedRequestError, decodeErrorResult, type Hex } from 'viem';
import { fiatTokenAbi, policyErrorName, policyReasonText } from '@chainpe-aevum/shared/browser';
import { ApiError } from '../api/client.ts';

export interface DecodedError {
  code: string;
  message: string;
}

/** tUSD8 revert strings → API code + sentence (table). */
const TOKEN_REVERTS: Array<[RegExp, string, string]> = [
  [/invalid signature/i, 'INVALID_SIGNATURE', 'The token rejected the signature.'],
  [/blacklisted/i, 'ACCOUNT_BLACKLISTED', 'The token admin blacklisted one of the accounts in this transfer.'],
  [/Pausable: paused/i, 'TOKEN_PAUSED', 'tUSD8 is paused by its admin; transfers are stopped.'],
  [/exceeds balance/i, 'INSUFFICIENT_BALANCE', 'Your wallet does not hold enough tUSD8 for this.'],
  [/exceeds allowance/i, 'INSUFFICIENT_ALLOWANCE', 'The token allowance is too low; approve the amount first.'],
  [/is expired/i, 'INTENT_EXPIRED', 'The authorization expired; request a new quote.'],
];

/**
 * PaymentPolicy errors raised by the owner's own transactions (deposit, withdraw, sessions, freeze). The §6 sentences are worded for
 * payments; payment rejections reach the dashboard through the API's `reasonText` instead.
 */
const OWNER_ERRORS: Record<string, string> = {
  InsufficientBalance: 'The vault does not hold that much tUSD8; withdraw at most the vault balance.',
  NotSessionOwner: 'Only the owner who created this session can change it.',
  ZeroAmount: 'The amount must be more than 0.',
  SessionExists: 'This session key was used before; revocation is permanent. Use a new key.',
  InvalidSessionConfig: 'The contract rejected this session configuration.',
  BatchTooLarge: 'Too many allowlist entries in one transaction (max 50).',
  NothingToClaim: 'There is no refund to claim for this payment.',
  NotAgentOperator: 'Your wallet is not the owner or an operator of this agent.',
  ConfigMismatch: 'The session configuration does not match the bound agent.',
  ValidatorIsProvider:
    "The required validator must be independent: it cannot be this agent's owner, an operator or its payout wallet.",
};

export function contractErrorSentence(name: string): string {
  const own = OWNER_ERRORS[name];
  return own ? `${own} [${name}]` : policyReasonText(name);
}

function revertData(e: unknown): Hex | undefined {
  let cur: unknown = e;
  for (let i = 0; i < 12 && cur; i++) {
    const c = cur as { data?: unknown; raw?: unknown; cause?: unknown };
    for (const d of [c.raw, c.data]) {
      if (typeof d === 'string' && /^0x[0-9a-fA-F]{8,}$/.test(d)) return d as Hex;
      const nested = (d as { data?: unknown } | undefined)?.data;
      if (typeof nested === 'string' && /^0x[0-9a-fA-F]{8,}$/.test(nested)) return nested as Hex;
    }
    cur = c.cause;
  }
  return undefined;
}

function fromRevert(data: Hex): DecodedError | null {
  const selector = data.slice(0, 10).toLowerCase();
  if (selector === '0x08c379a0') {
    try {
      const d = decodeErrorResult({ abi: fiatTokenAbi, data });
      const reason = String(d.args?.[0] ?? '');
      const hit = TOKEN_REVERTS.find(([re]) => re.test(reason));
      if (hit) return { code: hit[1], message: `${hit[2]} [${hit[1]}]` };
      return { code: 'REVERTED', message: `The transaction reverted: "${reason}". [REVERTED]` };
    } catch {
      return null;
    }
  }
  const name = policyErrorName(selector);
  if (name && !name.startsWith('0x')) return { code: name, message: contractErrorSentence(name) };
  return null;
}

export function decodeError(e: unknown, ctx: { faucetUrl?: string } = {}): DecodedError {
  if (e instanceof ApiError) {
    const reasonText = typeof e.details.reasonText === 'string' ? e.details.reasonText : null;
    if (reasonText) return { code: e.code, message: reasonText };
    return { code: e.code, message: `${e.message.replace(/\.?$/, '.')} [${e.code}]` };
  }
  if (e instanceof BaseError) {
    if (e.walk((x) => x instanceof UserRejectedRequestError) || /user (rejected|denied)/i.test(e.message))
      return {
        code: 'USER_REJECTED',
        message: 'You rejected the request in your wallet. Nothing was sent. [USER_REJECTED]',
      };
    const reverted = e.walk((x) => x instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError | null;
    if (reverted?.data?.errorName && reverted.data.errorName !== 'Error')
      return { code: reverted.data.errorName, message: contractErrorSentence(reverted.data.errorName) };
    const data = revertData(e);
    const decoded = data ? fromRevert(data) : null;
    if (decoded) return decoded;
    if (/insufficient funds/i.test(e.message))
      return {
        code: 'NO_GAS',
        message: `You need a little tQDAY for gas.${ctx.faucetUrl ? ` Get 5 free at ${ctx.faucetUrl} (once a day),` : ''} then try again. [NO_GAS]`,
      };
    if (/chain mismatch|does not match the target chain/i.test(e.message))
      return {
        code: 'WRONG_CHAIN',
        message: 'Your wallet is on another chain. Switch to Aevum testnet and try again. [WRONG_CHAIN]',
      };
    return { code: 'TX_FAILED', message: `${e.shortMessage} [TX_FAILED]` };
  }
  if (e instanceof Error) return { code: 'ERROR', message: e.message };
  return { code: 'ERROR', message: String(e) };
}
