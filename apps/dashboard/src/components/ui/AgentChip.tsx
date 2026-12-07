import { Link } from 'react-router-dom';
import { bandColor, bandLabel } from '../trust/bands.ts';

export function AgentChip({
  agentId,
  name,
  score,
  band,
}: {
  agentId: string;
  name?: string | null;
  score?: number | null;
  band?: string | null;
}) {
  return (
    <Link
      to={`/agents/${agentId}/trust`}
      className="inline-flex min-w-0 max-w-full items-center gap-2 text-text no-underline hover:underline"
    >
      <span
        aria-hidden="true"
        className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-surface-2 text-xs"
      >
        {(name ?? '#').slice(0, 1).toUpperCase()}
      </span>
      {name ? <span className="truncate">{name}</span> : null}
      <span className={`mono ${name ? 'text-xs text-muted' : ''}`}>#{agentId}</span>
      {typeof score === 'number' && (
        <span className="mono text-xs" style={{ color: bandColor(band) }} title={bandLabel(band)}>
          {score}
        </span>
      )}
    </Link>
  );
}
