import type { ReactNode } from 'react';

export function Stat({
  label,
  value,
  delta,
  hint,
}: {
  label: string;
  value: ReactNode;
  delta?: ReactNode;
  hint?: ReactNode;
}) {
  return (
    <div className="min-w-0 rounded-card border border-border bg-surface p-4">
      <div className="text-xs uppercase tracking-wide text-muted">{label}</div>
      <div className="mono mt-1 break-words text-lg font-medium leading-tight">{value}</div>
      {(delta || hint) && (
        <div className="mt-1 text-xs text-muted">
          {delta}
          {delta && hint ? ' · ' : ''}
          {hint}
        </div>
      )}
    </div>
  );
}
