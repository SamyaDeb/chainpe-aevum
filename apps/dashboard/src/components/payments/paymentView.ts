/** Payment row helpers. Amounts stay bigint; only confirmed/verified payments count as done (never optimistic). */
import type { Payment } from '../../api/generated.ts';
import { atomic } from '../../lib/view.ts';

export const isFinal = (p: Payment) => p.finality === 'confirmed' || p.finality === 'verified';
export const paymentStatus = (p: Payment) => (p.mode === 'escrow' ? p.escrowStatus : p.receiptStatus) ?? null;
export const amountOf = (p: Payment): bigint => atomic(p.amountAtomic) ?? 0n;
export const refundedOf = (p: Payment): bigint => atomic(p.refundedAtomic) ?? 0n;
/** What the payee actually kept (amount − refunded), for revenue sums. */
export const netOf = (p: Payment): bigint => {
  const n = amountOf(p) - refundedOf(p);
  return n > 0n ? n : 0n;
};
export const sumAtomic = (xs: bigint[]): bigint => xs.reduce((a, b) => a + b, 0n);

/** Money that reached the payee for good: released/resolved escrows and settled direct payments, minus refunds. */
export const isEarned = (p: Payment) =>
  isFinal(p) && ['released', 'resolved', 'settled', 'partially_refunded'].includes(paymentStatus(p) ?? '');
/** Money that left the payer (escrow locks count), minus refunds; only once confirmed. */
export const isSpent = (p: Payment) => isFinal(p);
