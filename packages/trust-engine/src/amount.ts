/**
 * The one place where the trust engine turns a money amount into a float.
 * Scores are not money: the amount only shapes an event's weight m(e) inside [0.5, 1.0], so a double is enough here.
 * Every other trust-engine file works on bigint atomic units or on this helper's output; `test/lint.test.ts` checks that no
 * other file under src/ calls Number(…).
 */

/** tUSD8 has 6 decimals. */
const ATOMIC_PER_TUSD8 = 1e6;

/** Atomic tUSD8 (bigint) → tUSD8 as a double, for weights only. Negative amounts are a caller bug. */
export function amountTUSD8(atomic: bigint): number {
  if (atomic < 0n) throw new RangeError('amountTUSD8: negative amount');
  // eslint-disable-next-line no-restricted-syntax -- the single sanctioned bigint→float conversion of the trust engine: it feeds the amount weight m(e) and refund ratios only, never a money computation; precision loss above 2^53 atomic units (9·10^9 tUSD8) cannot change m(e), which saturates at 1 tUSD8
  return Number(atomic) / ATOMIC_PER_TUSD8;
}
