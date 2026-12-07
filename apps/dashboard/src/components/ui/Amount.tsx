/** Amount: bigint atomic units in, monospace text out. Never a float. */
import { formatAmount, type AmountPrecision } from '../../lib/amount.ts';

export function Amount({
  atomic,
  decimals = 6,
  symbol = 'tUSD8',
  precision = 'table',
  className = '',
}: {
  atomic: bigint | null | undefined;
  decimals?: number;
  symbol?: string;
  precision?: AmountPrecision;
  className?: string;
}) {
  if (atomic === null || atomic === undefined) return <span className={`mono text-muted ${className}`}>—</span>;
  return (
    <span className={`mono whitespace-nowrap ${className}`} data-atomic={atomic.toString()}>
      {formatAmount(atomic, { decimals, symbol, precision })}
    </span>
  );
}
