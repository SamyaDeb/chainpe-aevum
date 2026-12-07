/** Score + confidence over time (SVG), with a table fallback (spec §4 Accessibility: charts have table fallbacks). */
import { useIsDesktop } from '../../hooks/useMediaQuery.ts';
import { dateTime } from '../../lib/format.ts';

export interface HistoryPoint {
  computedAt: string;
  score: number;
  confidence: number;
  modelVersion?: number;
}
export interface HistoryEvent {
  at: string;
  label: string;
}

export function TrustHistoryChart({ points, events = [] }: { points: HistoryPoint[]; events?: HistoryEvent[] }) {
  const desktop = useIsDesktop();
  const pts = [...points].sort((a, b) => Date.parse(a.computedAt) - Date.parse(b.computedAt));
  if (pts.length === 0) return <p className="text-sm text-muted">No score history in this range yet.</p>;
  const W = 640;
  const H = 180;
  const P = 24;
  const t0 = Date.parse(pts[0]!.computedAt);
  const t1 = Math.max(Date.parse(pts[pts.length - 1]!.computedAt), t0 + 1);
  const x = (iso: string) => P + ((Date.parse(iso) - t0) / (t1 - t0)) * (W - 2 * P);
  const y = (v: number) => H - P - (v / 100) * (H - 2 * P);
  const line = (k: 'score' | 'confidence') =>
    pts.map((p, i) => `${i ? 'L' : 'M'}${x(p.computedAt).toFixed(1)},${y(p[k]).toFixed(1)}`).join(' ');
  const last = pts[pts.length - 1]!;
  return (
    <div>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="h-auto w-full"
        role="img"
        aria-label={`Trust score history: ${pts.length} points, latest score ${last.score}, confidence ${last.confidence}`}
      >
        {[0, 40, 60, 80, 100].map((v) => (
          <g key={v}>
            <line
              x1={P}
              x2={W - P}
              y1={y(v)}
              y2={y(v)}
              stroke="rgb(var(--border))"
              strokeDasharray={v === 0 || v === 100 ? '' : '3 4'}
            />
            <text x={4} y={y(v)} dominantBaseline="central" fontSize="10" fill="rgb(var(--muted))">
              {v}
            </text>
          </g>
        ))}
        {desktop && (
          <path d={line('confidence')} fill="none" stroke="rgb(var(--muted))" strokeWidth="1.5" strokeDasharray="4 3" />
        )}
        <path d={line('score')} fill="none" stroke="rgb(var(--accent))" strokeWidth="2" />
        {pts.map((p) => (
          <circle key={p.computedAt} cx={x(p.computedAt)} cy={y(p.score)} r="2.5" fill="rgb(var(--accent))" />
        ))}
        {events
          .filter((e) => Date.parse(e.at) >= t0 && Date.parse(e.at) <= t1)
          .map((e) => (
            <g key={`${e.at}-${e.label}`}>
              <line
                x1={x(e.at)}
                x2={x(e.at)}
                y1={P}
                y2={H - P}
                stroke="rgb(var(--band-moderate))"
                strokeOpacity="0.5"
              />
              <title>{e.label}</title>
            </g>
          ))}
      </svg>
      <div className="mt-1 flex gap-4 text-xs text-muted">
        <span>
          <span className="mr-1 inline-block h-0.5 w-4 bg-accent align-middle" />
          score
        </span>
        {desktop && (
          <span>
            <span className="mr-1 inline-block h-0 w-4 border-t border-dashed border-muted align-middle" />
            confidence
          </span>
        )}
      </div>
      <details className="mt-2 text-sm">
        <summary className="cursor-pointer text-muted">Show as table</summary>
        <table className="mt-2 w-full text-left text-xs">
          <caption className="sr-only">Trust score history</caption>
          <thead>
            <tr className="text-muted">
              <th className="py-1 font-medium">Computed</th>
              <th className="py-1 text-right font-medium">Score</th>
              <th className="py-1 text-right font-medium">Confidence</th>
            </tr>
          </thead>
          <tbody>
            {[...pts].reverse().map((p) => (
              <tr key={p.computedAt} className="border-t border-border">
                <td className="mono py-1">{dateTime(p.computedAt)}</td>
                <td className="mono py-1 text-right">{p.score}</td>
                <td className="mono py-1 text-right">{p.confidence}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </div>
  );
}
