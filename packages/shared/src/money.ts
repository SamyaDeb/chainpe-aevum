/**
 * Money helpers (rule 1). Amounts are bigint atomic units; tUSD8 has 6 decimals.
 * No floats anywhere: parsing is string → bigint with a strict regex, formatting is bigint → string.
 */
import { ChainPeError } from './errors.ts';

export const TUSD8_DECIMALS = 6;
const MAX_UINT256 = (1n << 256n) - 1n;
const GENERAL = /^\d+(\.\d+)?$/;

function checkDecimals(decimals: number): void {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 77) {
    throw new ChainPeError('VALIDATION_ERROR', `decimals must be an integer 0..77, got ${String(decimals)}`);
  }
}

/** The strict pattern for `decimals` places: `^\d+(\.\d{1,6})?$` for tUSD8. */
export function amountPattern(decimals: number = TUSD8_DECIMALS): RegExp {
  checkDecimals(decimals);
  return decimals === 0 ? /^\d+$/ : new RegExp(`^\\d+(\\.\\d{1,${decimals}})?$`);
}

/**
 * "0.5" → 500000n (6 decimals). Rejects signs, exponents, spaces, commas, empty fractions ("1."), and more decimals
 * than the token has (AMOUNT_PRECISION). Never rounds.
 */
export function toAtomic(value: string, decimals: number = TUSD8_DECIMALS): bigint {
  if (typeof value !== 'string') {
    throw new ChainPeError('VALIDATION_ERROR', 'amount must be a decimal string such as "0.5"');
  }
  if (!amountPattern(decimals).test(value)) {
    if (GENERAL.test(value)) {
      throw new ChainPeError('AMOUNT_PRECISION', `amount "${value}" has more than ${decimals} decimals`, {
        value,
        decimals,
      });
    }
    throw new ChainPeError('VALIDATION_ERROR', `amount "${value}" is not a plain decimal such as "0.5"`, { value });
  }
  const [whole, frac = ''] = value.split('.');
  const atomic = BigInt(whole! + frac.padEnd(decimals, '0'));
  if (atomic > MAX_UINT256) throw new ChainPeError('VALIDATION_ERROR', `amount "${value}" exceeds uint256`, { value });
  return atomic;
}

/** 500000n → "0.5", 1000000n → "1", 1n → "0.000001". Trailing zeros are trimmed. */
export function fromAtomic(atomic: bigint, decimals: number = TUSD8_DECIMALS): string {
  checkDecimals(decimals);
  if (typeof atomic !== 'bigint' || atomic < 0n || atomic > MAX_UINT256) {
    throw new ChainPeError('VALIDATION_ERROR', 'atomic amount must be a bigint in 0..2^256-1');
  }
  if (decimals === 0) return atomic.toString();
  const s = atomic.toString().padStart(decimals + 1, '0');
  const whole = s.slice(0, -decimals);
  const frac = s.slice(-decimals).replace(/0+$/, '');
  return frac === '' ? whole : `${whole}.${frac}`;
}
