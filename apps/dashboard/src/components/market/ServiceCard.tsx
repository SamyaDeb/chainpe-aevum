import { forwardRef } from 'react';
import { Link } from 'react-router-dom';
import type { ServiceListing } from '../../api/generated.ts';
import { atomic, arr, bool, int, rec, str } from '../../lib/view.ts';
import { ConfidenceMeter } from '../trust/ConfidenceMeter.tsx';
import { ScoreRing } from '../trust/ScoreRing.tsx';
import { bandColor, bandLabel } from '../trust/bands.ts';
import { Amount } from '../ui/Amount.tsx';
import { Badge } from '../ui/Badge.tsx';
import { RankWhyPopover } from './RankWhyPopover.tsx';
import { duration } from '../../lib/format.ts';

const FLAG_WORDS: Record<string, string> = {
  SYBIL_CLUSTER: 'Likely one owner, self-dealing',
  COLLUSION_RING: 'Possible collusion',
  WASH_PATTERN: 'Possible wash trading',
  COMMON_CONTROL: 'Likely one owner',
  ENDPOINT_DOWN: 'Endpoint was down',
  LOW_DIVERSITY: 'Few customers',
  NEW_AGENT: 'New agent',
};
const ORDER = Object.keys(FLAG_WORDS);
/** most serious first; a flag this page has no words for yet counts as serious */
const FLAG_ORDER = (f: string) => ORDER.indexOf(f);
const flagWords = (f: string) => FLAG_WORDS[f] ?? f;

export const ServiceCard = forwardRef<HTMLLIElement, { s: ServiceListing; position: number; highlight?: boolean }>(
  function ServiceCard({ s, position, highlight }, ref) {
    const p = rec(s.provider);
    const score = int(p.score);
    const flags = arr(p.flags)
      .map(String)
      .sort((a, b) => FLAG_ORDER(a) - FLAG_ORDER(b));
    const tags = arr(rec(s).tags).map(String);
    const modes = arr(s.modes).map(String);
    const avail = typeof s.availability24h === 'number' ? Math.round(s.availability24h * 100) : null;
    const f = rec(s.rankFactors);
    const factors = Object.fromEntries(Object.entries(f).map(([k, v]) => [k, typeof v === 'number' ? v : 0]));
    const title = str(s.title) ?? s.name;
    return (
      <li
        ref={ref}
        data-service-id={s.serviceId}
        data-highlight={highlight ? 'true' : undefined}
        className={`rounded-card border bg-surface p-4 transition-colors ${highlight ? 'border-accent' : 'border-border'}`}
      >
        <div className="flex gap-3">
          <ScoreRing score={score} band={str(p.band)} size={56} />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h3 className="truncate font-medium">
                <Link to={`/services/${s.serviceId}`}>{title}</Link>
              </h3>
              <Amount atomic={atomic(s.priceAtomic)} precision="prose" className="text-sm" />
            </div>
            <div className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-muted">
              <Link to={`/agents/${s.agentId}/trust`}>{str(p.name) ?? `Agent #${s.agentId}`}</Link>
              <span style={{ color: bandColor(str(p.band)) }}>{bandLabel(str(p.band))}</span>
              <span className="mono">#{position}</span>
            </div>
          </div>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <ConfidenceMeter confidence={int(p.confidence)} />
          {modes.map((m) => (
            <Badge key={m} tone="info">
              {m}
            </Badge>
          ))}
          {str(s.validator) && <Badge tone="ok">validator</Badge>}
          {tags.includes('demo-attacker') && <Badge tone="danger">Demo attacker</Badge>}
          {tags.includes('team-run') && <Badge tone="neutral">Team-run</Badge>}
          {flags[0] && (
            <Badge tone={flags[0] === 'NEW_AGENT' ? 'neutral' : 'warn'}>
              {flagWords(flags[0])}
              {flags.length > 1 ? ` +${flags.length - 1}` : ''}
            </Badge>
          )}
        </div>
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-xs text-muted">
          <span>
            SLA {int(s.completionWindowS) !== undefined ? duration(int(s.completionWindowS)!) : '—'} · availability{' '}
            {avail !== null ? `${avail} %` : 'unknown'}
            {bool(s.active) === false && ' · inactive'}
          </span>
          <RankWhyPopover rank={s.rank} factors={factors} position={position} />
        </div>
      </li>
    );
  },
);
