import { Link } from 'react-router-dom';
import type { Counterparty } from '../../api/generated.ts';
import { atomic } from '../../lib/view.ts';
import { Amount } from '../ui/Amount.tsx';

/** Table fallback of the counterparty graph. */
export function PairFlagTable({ data }: { data: Counterparty[] }) {
  if (data.length === 0) return <p className="text-sm text-muted">No counterparties yet.</p>;
  return (
    <table className="w-full table-fixed text-left text-xs">
      <caption className="sr-only">Counterparties</caption>
      <thead>
        <tr className="text-muted">
          <th className="py-1 font-medium">Agent</th>
          <th className="py-1 font-medium">Relationship</th>
          <th className="py-1 text-right font-medium">Jobs ok/fail</th>
          <th className="hidden py-1 text-right font-medium sm:table-cell">Volume</th>
          <th className="py-1 text-right font-medium">Cluster</th>
        </tr>
      </thead>
      <tbody>
        {data.map((c) => (
          <tr key={`${c.counterpartyAgentId}-${c.role}`} className="border-t border-border">
            <td className="py-1">
              <Link to={`/agents/${c.counterpartyAgentId}/trust`}>#{c.counterpartyAgentId}</Link>
            </td>
            {/* `role` is this agent's role in the pair */}
            <td className="py-1">{c.role === 'provider' ? 'client of this agent' : 'provider to this agent'}</td>
            <td className="mono py-1 text-right">
              {c.jobsSuccess}/{c.jobsFailed}
            </td>
            <td className="hidden py-1 text-right sm:table-cell">
              <Amount atomic={atomic(c.amountTotalAtomic)} precision="prose" />
            </td>
            <td className="py-1 text-right">{c.sameCluster ? <span className="text-low">same cluster</span> : '—'}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
