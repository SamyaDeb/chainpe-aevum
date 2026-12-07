/** "Why ranked here": each rank factor × its weight (packages/agent-discovery). */
import { WEIGHTS } from '@chainpe-aevum/agent-discovery';
import { Popover } from '../ui/Popover.tsx';

const LABELS: Record<keyof typeof WEIGHTS, [string, string]> = {
  score: ['Trust score', 'the provider’s trust score / 100'],
  confidence: ['Confidence', 'how much evidence backs the score'],
  relevance: ['Relevance', 'text match with your search (0.5 without a search)'],
  availability: ['Availability', '24 h probe success rate'],
  priceFit: ['Price fit', '1 − price / your max price (0.5 without a max price)'],
};

export function RankWhyPopover({
  rank,
  factors,
  position,
}: {
  rank: number;
  factors: Partial<Record<keyof typeof WEIGHTS, number>>;
  position: number;
}) {
  const keys = Object.keys(WEIGHTS) as Array<keyof typeof WEIGHTS>;
  return (
    <Popover
      label="Why ranked here"
      trigger={
        <button type="button" className="text-xs text-accent underline">
          Why ranked here?
        </button>
      }
    >
      <h3 className="font-medium">Ranked #{position}</h3>
      <p className="mt-0.5 text-xs text-muted">
        rank = Σ weight × factor = <span className="mono text-text">{rank.toFixed(3)}</span>
      </p>
      <table className="mt-2 w-full text-xs">
        <thead>
          <tr className="text-left text-muted">
            <th className="py-1 font-medium">Factor</th>
            <th className="py-1 text-right font-medium">Value</th>
            <th className="py-1 text-right font-medium">× weight</th>
            <th className="py-1 text-right font-medium">= part</th>
          </tr>
        </thead>
        <tbody>
          {keys.map((k) => {
            const v = factors[k] ?? 0;
            return (
              <tr key={k} className="border-t border-border" title={LABELS[k][1]}>
                <td className="py-1">{LABELS[k][0]}</td>
                <td className="mono py-1 text-right">{v.toFixed(2)}</td>
                <td className="mono py-1 text-right">{WEIGHTS[k].toFixed(2)}</td>
                <td className="mono py-1 text-right">{(v * WEIGHTS[k]).toFixed(3)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <p className="mt-2 text-xs text-muted">Agents with a critical risk flag are hidden. Ties break on service id.</p>
    </Popover>
  );
}
