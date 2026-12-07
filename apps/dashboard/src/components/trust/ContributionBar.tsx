/**
 * "Why this score": the 7 contributions as one stacked bar that sums exactly to the score.
 * The API rounds each contribution to 0.1 point, and flag penalties / caps can make the raw sum differ from the score, so the bar
 * allocates the score's tenths by largest remainder (integers, deterministic); the labels show the API's own numbers.
 */
import { COMPONENTS, COMPONENT_COLOR, COMPONENT_LABEL, type ComponentKey } from './bands.ts';
import { Tooltip } from '../ui/Tooltip.tsx';

export type Contributions = Partial<Record<ComponentKey, number | null>>;

/** Tenths of a point per component, summing to score × 10. */
export function allocateTenths(contributions: Contributions, score: number): Record<ComponentKey, number> {
  const total = Math.max(0, Math.round(score * 10));
  const raw = COMPONENTS.map((k) => Math.max(0, contributions[k] ?? 0));
  const sum = raw.reduce((a, b) => a + b, 0);
  const out = Object.fromEntries(COMPONENTS.map((k) => [k, 0])) as Record<ComponentKey, number>;
  if (sum <= 0 || total === 0) return out;
  const exact = raw.map((v) => (v / sum) * total);
  const floors = exact.map((v) => Math.floor(v));
  let left = total - floors.reduce((a, b) => a + b, 0);
  const order = exact.map((v, i) => ({ i, rem: v - Math.floor(v) })).sort((a, b) => b.rem - a.rem || a.i - b.i);
  for (const { i } of order) {
    if (left <= 0) break;
    floors[i] = floors[i]! + 1;
    left--;
  }
  COMPONENTS.forEach((k, i) => (out[k] = floors[i]!));
  return out;
}

export function ContributionBar({
  contributions,
  score,
  sentences = {},
}: {
  contributions: Contributions;
  score: number;
  sentences?: Partial<Record<ComponentKey, string>>;
}) {
  const tenths = allocateTenths(contributions, score);
  const rawSum = COMPONENTS.reduce((a, k) => a + Math.max(0, contributions[k] ?? 0), 0);
  const adjustment = Math.round((score - rawSum) * 10) / 10;
  return (
    <div>
      <div
        className="flex h-5 w-full overflow-hidden rounded-full bg-surface-2"
        data-testid="contribution-bar"
        data-score={score}
      >
        {COMPONENTS.filter((k) => tenths[k] > 0).map((k) => (
          <Tooltip key={k} content={sentences[k] ?? `${COMPONENT_LABEL[k]}: ${contributions[k] ?? 0} points`}>
            <span
              tabIndex={0}
              data-component={k}
              data-tenths={tenths[k]}
              aria-label={`${COMPONENT_LABEL[k]} ${(tenths[k] / 10).toFixed(1)} points`}
              className="h-full border-r border-bg last:border-0"
              style={{ width: `${tenths[k] / 10}%`, background: COMPONENT_COLOR[k] }}
            />
          </Tooltip>
        ))}
      </div>
      <div className="mt-1 flex justify-between text-xs text-muted">
        <span>0</span>
        <span>
          <span className="mono text-text">{score}</span> / 100
          {Math.abs(adjustment) >= 1 && (
            <span>
              {' '}
              · {adjustment > 0 ? '+' : ''}
              {adjustment} from flag penalties and caps (beyond rounding)
            </span>
          )}
        </span>
      </div>
    </div>
  );
}
