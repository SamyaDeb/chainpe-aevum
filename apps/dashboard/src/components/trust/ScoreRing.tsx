import { bandColor, bandLabel } from './bands.ts';

/** Score 0–100 as an arc in the band colour, with the band name as text. */
export function ScoreRing({
  score,
  band,
  size = 96,
}: {
  score: number | null | undefined;
  band: string | null | undefined;
  size?: number;
}) {
  const r = size / 2 - 6;
  const c = 2 * Math.PI * r;
  const s = typeof score === 'number' ? Math.max(0, Math.min(100, score)) : 0;
  const small = size < 64;
  return (
    <div
      className="inline-flex flex-col items-center gap-1"
      role="img"
      aria-label={typeof score === 'number' ? `Trust score ${score} of 100, ${bandLabel(band)}` : 'Not scored yet'}
    >
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true">
        <circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          fill="none"
          stroke="rgb(var(--surface-2))"
          strokeWidth={small ? 4 : 8}
        />
        <circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          fill="none"
          stroke={bandColor(band)}
          strokeWidth={small ? 4 : 8}
          strokeLinecap="round"
          strokeDasharray={`${(c * s) / 100} ${c}`}
          transform={`rotate(-90 ${size / 2} ${size / 2})`}
          style={{ transition: 'stroke-dasharray 600ms ease-out' }}
        />
        <text
          x="50%"
          y="50%"
          textAnchor="middle"
          dominantBaseline="central"
          fill="rgb(var(--text))"
          fontFamily="JetBrains Mono, monospace"
          fontSize={small ? 12 : size / 3.6}
        >
          {typeof score === 'number' ? score : '—'}
        </text>
      </svg>
      {!small && (
        <span className="text-xs font-medium" style={{ color: bandColor(band) }}>
          {bandLabel(band)}
        </span>
      )}
    </div>
  );
}
