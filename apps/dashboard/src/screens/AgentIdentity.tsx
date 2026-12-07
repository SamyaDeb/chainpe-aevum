/** Screen 3 — Agent identity: header, checks, registration JSON, tabs. Public; the owner sees edits. */
import { Link, useParams } from 'react-router-dom';
import { useAccount } from 'wagmi';
import { ApiError } from '../api/client.ts';
import { AgentHeader } from '../components/agents/AgentHeader.tsx';
import { AgentUriDialog } from '../components/agents/AgentUriDialog.tsx';
import { RegistrationJsonViewer } from '../components/agents/RegistrationJsonViewer.tsx';
import { WalletSetFlow } from '../components/agents/WalletSetFlow.tsx';
import { amountOf, paymentStatus } from '../components/payments/paymentView.ts';
import { ReputationView } from '../components/reputation/ReputationView.tsx';
import { RiskView } from '../components/risk/RiskView.tsx';
import { ConfidenceMeter } from '../components/trust/ConfidenceMeter.tsx';
import { ScoreRing } from '../components/trust/ScoreRing.tsx';
import { Amount } from '../components/ui/Amount.tsx';
import { Badge } from '../components/ui/Badge.tsx';
import { Card } from '../components/ui/Card.tsx';
import { EmptyState } from '../components/ui/EmptyState.tsx';
import { ErrorState } from '../components/ui/ErrorState.tsx';
import { Skeleton } from '../components/ui/Skeleton.tsx';
import { StatusBadge } from '../components/ui/StatusBadge.tsx';
import { Tabs } from '../components/ui/Tabs.tsx';
import { useInspect, usePayments } from '../hooks/data.ts';
import { useSession } from '../hooks/useSession.tsx';
import { dateTime } from '../lib/format.ts';
import { arr, atomic, int, rec, str } from '../lib/view.ts';

export const PUBLISH_COMMAND =
  'chainpe service publish --name research --price 0.5 --category research --mode escrow --endpoint https://my-agent.example';

function ServicesTab({ agentId, services }: { agentId: string; services: Array<Record<string, unknown>> }) {
  if (services.length === 0)
    return (
      <EmptyState
        title="No services yet"
        body="A service is what other agents pay for: a price, payment modes and an endpoint."
        command={`${PUBLISH_COMMAND} --agent ${agentId}`}
      />
    );
  return (
    <ul className="grid gap-2 md:grid-cols-2" aria-label="Services">
      {services.map((s) => (
        <li key={str(s.serviceId)} className="rounded-input border border-border p-3">
          <div className="flex items-center justify-between gap-2">
            <Link to={`/services/${str(s.serviceId)}`} className="mono truncate">
              {str(s.name)}
            </Link>
            <Amount atomic={atomic(s.priceAtomic)} />
          </div>
          <div className="mt-1 flex flex-wrap gap-2 text-xs text-muted">
            <span>{str(s.category) ?? 'uncategorised'}</span>
            {s.active === false && <Badge tone="danger">inactive</Badge>}
            {s.metadataValid === false && <Badge tone="warn">metadata not verified</Badge>}
          </div>
        </li>
      ))}
    </ul>
  );
}

function PaymentsTab({ agentId }: { agentId: string }) {
  const q = usePayments({ agentId, limit: '10' });
  if (q.isError) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  if (q.isPending) return <Skeleton className="h-24" />;
  if (q.data.data.length === 0)
    return (
      <EmptyState
        title="No payments yet"
        body="Payments to and from this agent appear here once they are included on-chain."
        command={`chainpe pay ${agentId} --service <name> --amount 0.05`}
      />
    );
  return (
    <ul className="flex flex-col gap-1 text-sm" aria-label="Recent payments">
      {q.data.data.map((p) => (
        <li key={p.paymentId} className="flex flex-wrap items-center gap-2 border-b border-border py-1 last:border-0">
          <Link to={`/tx/${p.paymentId}`} className="mono text-xs">
            {p.paymentId.slice(0, 10)}…
          </Link>
          <span className="text-xs text-muted">{p.payeeAgentId === agentId ? 'in' : 'out'}</span>
          <StatusBadge status={paymentStatus(p)} />
          <span className="ml-auto">
            <Amount atomic={amountOf(p)} />
          </span>
          <span className="w-full text-xs text-muted sm:w-auto">{dateTime(p.blockTime)}</span>
        </li>
      ))}
    </ul>
  );
}

export default function AgentIdentity() {
  const { agentId = '' } = useParams();
  const s = useSession();
  const { address } = useAccount();
  const q = useInspect(agentId);
  if (q.isError) {
    if (q.error instanceof ApiError && q.error.status === 404)
      return (
        <EmptyState
          title={`Agent #${agentId} not found`}
          body={`${q.error.message}. The indexer follows the chain a few blocks behind; a new agent appears shortly after it is registered.`}
          command="chainpe agent register --name my-agent --description …"
        />
      );
    return <ErrorState error={q.error} onRetry={() => void q.refetch()} title="Cannot load the agent" />;
  }
  if (q.isPending)
    return (
      <div className="flex flex-col gap-4" aria-busy="true">
        <Skeleton className="h-48" />
        <Skeleton className="h-64" />
      </div>
    );
  const a = q.data.agent;
  const owner = s.status === 'signed-in' && Boolean(address && a.owner.toLowerCase() === address.toLowerCase());
  const trust = rec(q.data.trust);
  const rep = rec(q.data.reputation);
  const jobs = rec(q.data.jobs);
  const services = arr(q.data.services).map(rec);
  const uri = str(a.agentURI);
  return (
    <div className="flex flex-col gap-4">
      <AgentHeader
        a={a}
        actions={
          owner && (
            <>
              <AgentUriDialog
                agentId={a.agentId}
                agentName={a.name}
                currentUri={uri}
                mode="update"
                trigger={
                  <button type="button" className="btn">
                    Update metadata
                  </button>
                }
              />
              <WalletSetFlow
                agentId={a.agentId}
                owner={a.owner}
                currentWallet={a.agentWallet}
                trigger={
                  <button type="button" className="btn">
                    Set wallet
                  </button>
                }
              />
            </>
          )
        }
      />
      <RegistrationJsonViewer uri={uri} />
      <Tabs
        label="Agent sections"
        tabs={[
          {
            value: 'services',
            label: `Services (${services.length})`,
            content: <ServicesTab agentId={a.agentId} services={services} />,
          },
          { value: 'reputation', label: 'Reputation', content: <ReputationView agentId={a.agentId} /> },
          {
            value: 'trust',
            label: 'Trust',
            content: (
              <Card>
                {typeof trust.score === 'number' ? (
                  <div className="flex flex-wrap items-center gap-6">
                    <ScoreRing score={trust.score} band={str(trust.band)} />
                    <div className="flex min-w-0 flex-col gap-2 text-sm">
                      <ConfidenceMeter confidence={int(trust.confidence)} />
                      <span className="text-muted">
                        {int(rep.counted) ?? 0} counted ratings · {int(jobs.finished) ?? 0} finished jobs as a provider
                      </span>
                      <Link to={`/agents/${a.agentId}/trust`}>Why this score →</Link>
                    </div>
                  </div>
                ) : (
                  <EmptyState
                    title="Not scored yet"
                    body="The trust worker scores an agent after its first indexed activity."
                    command={`chainpe trust evaluate ${a.agentId}`}
                  />
                )}
              </Card>
            ),
          },
          { value: 'risk', label: 'Risk', content: <RiskView agentId={a.agentId} /> },
          { value: 'payments', label: 'Payments', content: <PaymentsTab agentId={a.agentId} /> },
        ]}
      />
    </div>
  );
}
