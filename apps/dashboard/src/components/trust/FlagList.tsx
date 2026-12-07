import { Link } from 'react-router-dom';
import { Badge, type Tone } from '../ui/Badge.tsx';
import { timeAgo } from '../../lib/format.ts';

export interface FlagView {
  id?: string;
  code: string;
  severity: string;
  sentence: string;
  relatedAgentIds?: string[];
  firstSeen?: string | null;
}

const SEV: Record<string, Tone> = { info: 'info', medium: 'warn', high: 'danger', critical: 'danger' };

export function FlagList({ flags }: { flags: FlagView[] }) {
  if (flags.length === 0) return <p className="text-sm text-muted">No active risk flags.</p>;
  return (
    <ul className="flex flex-col gap-2">
      {flags.map((f) => (
        <li key={f.id ?? f.code} className="rounded-input border border-border p-3">
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone={SEV[f.severity.toLowerCase()] ?? 'neutral'}>{f.severity.toLowerCase()}</Badge>
            <span className="mono text-xs">{f.code}</span>
            {f.firstSeen && <span className="text-xs text-muted">since {timeAgo(f.firstSeen)}</span>}
          </div>
          <p className="mt-1 text-sm">{f.sentence}</p>
          {f.relatedAgentIds && f.relatedAgentIds.length > 0 && (
            <p className="mt-1 text-xs text-muted">
              Evidence:{' '}
              {f.relatedAgentIds.map((a, i) => (
                <span key={a}>
                  {i > 0 && ', '}
                  <Link to={`/agents/${a}/trust`}>agent #{a}</Link>
                </span>
              ))}
            </p>
          )}
        </li>
      ))}
    </ul>
  );
}
