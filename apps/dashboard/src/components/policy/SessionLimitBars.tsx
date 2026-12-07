import { percentOf } from '../../lib/amount.ts';
import { Amount } from '../ui/Amount.tsx';

function Bar({ label, used, cap }: { label: string; used: bigint; cap: bigint }) {
  const pct = percentOf(used, cap);
  const tone = pct >= 90 ? 'bg-danger' : pct >= 70 ? 'bg-warn' : 'bg-accent';
  return (
    <div className="min-w-0">
      <div className="flex justify-between gap-2 text-xs text-muted">
        <span>{label}</span>
        <span className="truncate">
          <Amount atomic={used} precision="prose" /> / <Amount atomic={cap} precision="prose" />
        </span>
      </div>
      <div
        className="mt-0.5 h-1.5 w-full rounded-full bg-surface-2"
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct}
      >
        <div className={`h-full rounded-full ${tone}`} style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

/** Spent today / total from the indexed remaining amounts (bigint). */
export function SessionLimitBars({
  dailyCap,
  totalCap,
  dailyRemaining,
  totalRemaining,
}: {
  dailyCap: bigint;
  totalCap: bigint;
  dailyRemaining: bigint;
  totalRemaining: bigint;
}) {
  const usedDaily = dailyCap > dailyRemaining ? dailyCap - dailyRemaining : 0n;
  const usedTotal = totalCap > totalRemaining ? totalCap - totalRemaining : 0n;
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <Bar label="today" used={usedDaily} cap={dailyCap} />
      <Bar label="total" used={usedTotal} cap={totalCap} />
    </div>
  );
}
