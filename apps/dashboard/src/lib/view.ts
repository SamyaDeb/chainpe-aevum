/**
 * Narrowing helpers for the loosely typed parts of the generated schemas (`{ [key: string]: unknown }`).
 * Amounts stay strings here; callers turn them into bigint with `atomic()`.
 */
export type Rec = Record<string, unknown>;

export const rec = (v: unknown): Rec => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : {});
export const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
export const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
export const int = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v)
    ? v
    : typeof v === 'string' && /^-?\d+$/.test(v)
      ? parseInt(v, 10)
      : undefined;
export const bool = (v: unknown): boolean | undefined => (typeof v === 'boolean' ? v : undefined);

/** A decimal atomic-unit string ("500000") → bigint. Anything else → null (never a float). */
export function atomic(v: unknown): bigint | null {
  if (typeof v === 'bigint') return v >= 0n ? v : null;
  if (typeof v === 'string' && /^\d{1,78}$/.test(v)) return BigInt(v);
  return null;
}
