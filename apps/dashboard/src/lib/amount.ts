/**
 * Amount formatting from bigint atomic units (`Amount`). Uses packages/shared `fromAtomic`; no floats.
 * table  → fixed decimals, grouped:  1,234.500000 tUSD8
 * prose  → trimmed:                  1,234.5 tUSD8
 */
import { TUSD8_DECIMALS, amountPattern, fromAtomic, toAtomic } from '@chainpe-aevum/shared/browser';

export type AmountPrecision = 'table' | 'prose';

const group = (whole: string) => whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');

export function formatAmount(
  atomicValue: bigint,
  { decimals = TUSD8_DECIMALS, symbol = 'tUSD8', precision = 'table' as AmountPrecision } = {},
): string {
  const s = fromAtomic(atomicValue, decimals);
  const [whole = '0', frac = ''] = s.split('.');
  const f = precision === 'table' ? frac.padEnd(decimals, '0') : frac;
  const n = f ? `${group(whole)}.${f}` : group(whole);
  return symbol ? `${n} ${symbol}` : n;
}

/** Plain decimal (no grouping, no unit) for CSV and inputs: exact, e.g. "0.500000". */
export function exactDecimal(atomicValue: bigint, decimals = TUSD8_DECIMALS): string {
  const s = fromAtomic(atomicValue, decimals);
  const [whole = '0', frac = ''] = s.split('.');
  return decimals === 0 ? whole : `${whole}.${frac.padEnd(decimals, '0')}`;
}

export type ParsedAmount = { ok: true; atomic: bigint } | { ok: false; error: string };

/** AmountInput rule: `^\d+(\.\d{1,6})?$`, then toAtomic (bigint). */
export function parseAmountInput(text: string, decimals = TUSD8_DECIMALS): ParsedAmount {
  const t = text.trim();
  if (t === '') return { ok: false, error: 'Enter an amount.' };
  if (!amountPattern(decimals).test(t)) {
    return /^\d+\.\d+$/.test(t)
      ? { ok: false, error: `At most ${decimals} decimals.` }
      : { ok: false, error: 'Use digits and an optional decimal point, e.g. 0.5.' };
  }
  return { ok: true, atomic: toAtomic(t, decimals) };
}

/** Percentage of `part` in `whole` as an integer 0..100, by bigint division (progress bars). */
export function percentOf(part: bigint, whole: bigint): number {
  if (whole <= 0n) return 0;
  const p = (part * 100n) / whole;
  return parseInt((p > 100n ? 100n : p < 0n ? 0n : p).toString(), 10);
}
