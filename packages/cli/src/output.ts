/**
 * Output: plain sentences with the code in brackets, or `--json` → `{ ok, data | error: { code, message } }`.
 * Exit codes: 0 ok, 1 user error, 2 network/RPC, 3 internal. bigint values print as decimal strings.
 */
import { ChainPeError } from '@chainpe-aevum/shared';

export interface AskOptions {
  /** hide what is typed (passphrases) */
  secret?: boolean;
  /** used when the answer is empty */
  default?: string;
}

export interface Io {
  out(s: string): void;
  err(s: string): void;
  /** ask the person at the terminal; absent when there is nobody to ask (no TTY, --json) */
  ask?(question: string, o?: AskOptions): Promise<string>;
}

export const NETWORK_CODES = new Set([
  'RPC_ERROR',
  'API_UNREACHABLE',
  'CHAIN_MISMATCH',
  'WRONG_CHAIN',
  'TIMEOUT',
  'RELAYER_UNAVAILABLE',
  'INDEXER_LAGGING',
]);

export const jsonText = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x), 2);

export class CliError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly exit: 1 | 2 | 3 = 1,
  ) {
    super(message);
  }
}

export function exitCodeOf(e: unknown): 1 | 2 | 3 {
  if (e instanceof CliError) return e.exit;
  if (e instanceof ChainPeError) return NETWORK_CODES.has(e.code) ? 2 : 1;
  return 3;
}

export function codeOf(e: unknown): string {
  if (e instanceof CliError || e instanceof ChainPeError) return e.code;
  return 'INTERNAL';
}

/** Messages for the codes the CLI spec lists (§6); others: the error's own message. */
export function sentence(e: unknown, ctx: { faucetUrl?: string; rpcUrl?: string } = {}): string {
  const code = codeOf(e);
  const msg = e instanceof Error ? e.message.split('\n')[0]! : String(e);
  switch (code) {
    case 'NO_GAS':
      return `You need a little tQDAY for gas. Get 5 free at ${ctx.faucetUrl ?? 'https://faucet.qday.info/en'} (once a day), then run this again. [NO_GAS]`;
    case 'NO_TUSD8':
      return `Your wallet has 0 tUSD8. The faucet gives 1 tUSD8 per day (your address must hold ETH, USDT or USDC on Ethereum mainnet). [NO_TUSD8]`;
    case 'PRICE_MISMATCH':
      return `The service price changed since the quote. Run the command again to accept the new price. [PRICE_MISMATCH]`;
    case 'CHAIN_MISMATCH':
      return `The RPC at ${ctx.rpcUrl ?? '?'} does not serve the configured chain: ${msg} [WRONG_CHAIN]`;
    case 'UNAUTHENTICATED':
      return `The ChainPe API needs you to sign in (or your sign-in is no longer valid). Run 'chainpe login', then run this again. [UNAUTHENTICATED]`;
    default:
      // PaymentPolicy sentences (shared policyReasonText) already end with their code in brackets
      return /\[[A-Za-z_]+\]$/.test(msg.trimEnd()) ? msg.trimEnd() : `${msg} [${code}]`;
  }
}
