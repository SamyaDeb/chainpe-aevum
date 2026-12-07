/** SessionConfig as a reviewable table: every struct field in ABI order, raw value + what it means. */
import {
  NO_APPROVAL,
  RISK_FLAG_BITS,
  SESSION_CONFIG_FIELDS,
  type SessionConfigJson,
} from '@chainpe-aevum/shared/browser';
import { Amount } from '../ui/Amount.tsx';
import { dateTime, duration, unixToIso } from '../../lib/format.ts';
import { atomic } from '../../lib/view.ts';

const AMOUNT_FIELDS = new Set(['maxPerTx', 'dailyCap', 'totalCap', 'approvalThreshold', 'reducedMaxPerTx']);

export function riskFlagNames(mask: string): string[] {
  if (!/^\d+$/.test(mask)) return [];
  const m = BigInt(mask);
  return Object.entries(RISK_FLAG_BITS)
    .filter(([, bit]) => ((m >> BigInt(bit)) & 1n) === 1n)
    .map(([k]) => k);
}

function meaning(k: string, v: string | boolean): React.ReactNode {
  if (typeof v === 'boolean') return v ? 'yes' : 'no';
  if (k === 'approvalThreshold' && /^\d+$/.test(v) && BigInt(v) === NO_APPROVAL) return 'never (no amount threshold)';
  if (AMOUNT_FIELDS.has(k)) return <Amount atomic={atomic(v)} precision="prose" />;
  if (k === 'expiry' || k === 'validAfter') return v === '0' ? 'immediately' : dateTime(unixToIso(v));
  if (k === 'maxScoreAge') return v === '0' ? 'not checked' : duration(parseInt(v, 10));
  if (k === 'blockedRiskFlags') return riskFlagNames(v).join(', ') || 'none';
  if (k === 'agentId') return `agent #${v}`;
  if (['minTrustScore', 'fullTrustScore', 'approvalBelowScore'].includes(k)) return v === '0' ? 'off' : `score ${v}`;
  if (['minConfidence', 'approvalBelowConfidence'].includes(k)) return v === '0' ? 'off' : `confidence ${v}`;
  return v;
}

export function SessionConfigTable({ config }: { config: Partial<SessionConfigJson> | Record<string, unknown> }) {
  return (
    <table className="w-full table-fixed text-left text-xs" data-testid="session-config">
      <caption className="sr-only">SessionConfig</caption>
      <thead>
        <tr className="text-muted">
          <th className="w-40 py-1 font-medium">Field</th>
          <th className="py-1 font-medium">Value (as signed)</th>
          <th className="py-1 font-medium">Meaning</th>
        </tr>
      </thead>
      <tbody>
        {SESSION_CONFIG_FIELDS.map((k) => {
          const v = (config as Record<string, unknown>)[k];
          const val = typeof v === 'boolean' || typeof v === 'string' ? v : undefined;
          return (
            <tr key={k} className="border-t border-border" data-field={k}>
              <td className="py-1">{k}</td>
              <td className="mono truncate py-1" title={String(val ?? '')}>
                {val === undefined ? '—' : String(val)}
              </td>
              <td className="truncate py-1">{val === undefined ? '—' : meaning(k, val)}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
