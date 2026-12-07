/**
 * Payment/request timeline: created → submitted → included → confirmed → (funded → submitted →
 * released/refunded/disputed). A step is "done" only from indexed chain state; "confirmed" needs the network's confirmations.
 */
import { Hash } from '../ui/Hash.tsx';
import { dateTime } from '../../lib/format.ts';

export interface TimelineStep {
  key: string;
  label: string;
  state: 'done' | 'current' | 'todo' | 'failed';
  at?: string | null;
  hash?: string | null;
  note?: string;
}

const DOT = {
  done: 'bg-ok',
  current: 'bg-accent animate-pulse',
  todo: 'bg-surface-2 border border-border-strong',
  failed: 'bg-danger',
} as const;
const WORD = { done: 'done', current: 'in progress', todo: 'not yet', failed: 'failed' } as const;

export function PaymentTimeline({ steps }: { steps: TimelineStep[] }) {
  return (
    <ol className="flex flex-col" aria-label="Timeline">
      {steps.map((s, i) => (
        <li key={s.key} className="relative flex gap-3 pb-4 last:pb-0" data-step={s.key} data-state={s.state}>
          {i < steps.length - 1 && (
            <span className="absolute left-[5px] top-4 h-full w-px bg-border" aria-hidden="true" />
          )}
          <span
            className={`relative mt-1.5 h-[11px] w-[11px] shrink-0 rounded-full ${DOT[s.state]}`}
            aria-hidden="true"
          />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <span className={s.state === 'todo' ? 'text-muted' : 'font-medium'}>
                {s.label} <span className="sr-only">({WORD[s.state]})</span>
              </span>
              {s.at && <span className="mono text-xs text-muted">{dateTime(s.at)}</span>}
            </div>
            {s.hash && (
              <div className="text-xs">
                <Hash value={s.hash} kind="tx" />
              </div>
            )}
            {s.note && <p className="text-xs text-muted">{s.note}</p>}
          </div>
        </li>
      ))}
    </ol>
  );
}
