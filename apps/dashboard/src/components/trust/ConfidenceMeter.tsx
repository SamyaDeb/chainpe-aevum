/** 3-segment low / medium / high bar + the number (bands: < 40 low, < 70 medium, else high, as the API's confidenceBand). */
export function confidenceBand(c: number): 'low' | 'medium' | 'high' {
  return c >= 70 ? 'high' : c >= 40 ? 'medium' : 'low';
}

export function ConfidenceMeter({ confidence }: { confidence: number | null | undefined }) {
  const c = typeof confidence === 'number' ? confidence : null;
  const b = c === null ? null : confidenceBand(c);
  const lit = b === 'high' ? 3 : b === 'medium' ? 2 : b === 'low' ? 1 : 0;
  return (
    <div
      className="inline-flex flex-col gap-1"
      aria-label={c === null ? 'Confidence unknown' : `Confidence ${c} of 100, ${b}`}
      role="img"
    >
      <div className="flex gap-1" aria-hidden="true">
        {[1, 2, 3].map((i) => (
          <span key={i} className={`h-2 w-8 rounded-full ${i <= lit ? 'bg-accent' : 'bg-surface-2'}`} />
        ))}
      </div>
      <span className="text-xs text-muted">
        confidence <span className="mono text-text">{c ?? '—'}</span> · {b ?? 'unknown'}
      </span>
    </div>
  );
}
