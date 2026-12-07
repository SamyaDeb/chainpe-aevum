/** Screen 5 — Services, owner view: the owner's services with publish/edit and the hash check. */
import { useQueries } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { api } from '../api/client.ts';
import type { Service } from '../api/generated.ts';
import { HashMatchBadge, useMetadataCheck } from '../components/services/OnchainVsMetadata.tsx';
import { ServiceForm } from '../components/services/ServiceForm.tsx';
import { Amount } from '../components/ui/Amount.tsx';
import { Badge } from '../components/ui/Badge.tsx';
import { Card } from '../components/ui/Card.tsx';
import { DataTable, type Column } from '../components/ui/DataTable.tsx';
import { EmptyState } from '../components/ui/EmptyState.tsx';
import { ErrorState } from '../components/ui/ErrorState.tsx';
import { PageHeader } from '../components/ui/PageHeader.tsx';
import { useOwnedAgents } from '../hooks/data.ts';
import { useSession } from '../hooks/useSession.tsx';
import { normId } from '../live/topics.ts';
import { arr, atomic, rec, str } from '../lib/view.ts';
import { REGISTER_COMMAND } from './Agents.tsx';
import { PUBLISH_COMMAND } from './AgentIdentity.tsx';

function HashCell({ s }: { s: Service }) {
  return <HashMatchBadge check={useMetadataCheck(s).check} />;
}

export default function Services() {
  const s = useSession();
  const agents = useOwnedAgents();
  const owned = (agents.data?.data ?? []).map((a) => ({ agentId: a.agentId, name: a.name }));
  const inspects = useQueries({
    queries: owned.map((a) => ({
      queryKey: ['inspect', a.agentId],
      queryFn: () => api.call('inspectAgent', { params: { agentId: a.agentId } }),
    })),
  });
  const ids = inspects.flatMap((q) =>
    arr(q.data?.services)
      .map((x) => str(rec(x).serviceId))
      .filter((x): x is string => Boolean(x)),
  );
  const details = useQueries({
    queries: ids.map((id) => ({
      queryKey: ['service', normId(id)],
      queryFn: () => api.call('getService', { params: { serviceId: id } }),
    })),
  });
  const rows = details.map((d) => d.data).filter((x): x is Service => Boolean(x));
  const loading = agents.isPending || inspects.some((q) => q.isPending) || details.some((q) => q.isPending);

  if (s.status === 'signed-out')
    return (
      <div>
        <PageHeader title="Services" />
        <EmptyState
          title="Sign in to manage your services"
          body="Services belong to your agents; sign in with the owner wallet to publish and edit them. Browse everyone's in the Marketplace."
        />
      </div>
    );
  const columns: Column<Service>[] = [
    {
      key: 'name',
      header: 'Service',
      cell: (x) => (
        <Link to={`/services/${x.serviceId}`} className="mono truncate" onClick={(e) => e.stopPropagation()}>
          {x.name}
        </Link>
      ),
    },
    {
      key: 'agent',
      header: 'Agent',
      className: 'w-20',
      cell: (x) => <Link to={`/agents/${x.agentId}`}>#{x.agentId}</Link>,
    },
    { key: 'category', header: 'Category', className: 'w-28', cell: (x) => x.category ?? '—' },
    {
      key: 'price',
      header: 'Price',
      align: 'right',
      className: 'w-36',
      cell: (x) => <Amount atomic={atomic(x.priceAtomic)} />,
    },
    { key: 'modes', header: 'Modes', className: 'w-28', desktopOnly: true, cell: (x) => x.modes.join(', ') },
    { key: 'hash', header: 'Metadata', className: 'w-48', cell: (x) => <HashCell s={x} /> },
    {
      key: 'active',
      header: 'Status',
      className: 'w-20',
      cell: (x) => (x.active ? <Badge tone="ok">active</Badge> : <Badge tone="danger">inactive</Badge>),
    },
    {
      key: 'edit',
      header: '',
      className: 'w-20',
      align: 'right',
      cell: (x) => (
        <span onClick={(e) => e.stopPropagation()}>
          <ServiceForm
            agents={owned}
            service={x}
            trigger={
              <button type="button" className="btn h-7 px-2 text-xs">
                Edit
              </button>
            }
          />
        </span>
      ),
    },
  ];
  const err = agents.error ?? inspects.find((q) => q.error)?.error ?? details.find((q) => q.error)?.error;
  return (
    <div>
      <PageHeader
        title="Services"
        subtitle="Your agents' services: on-chain fields, metadata and its hash check."
        actions={
          owned.length > 0 && (
            <ServiceForm
              agents={owned}
              trigger={
                <button type="button" className="btn btn-primary">
                  Publish a service
                </button>
              }
            />
          )
        }
      />
      <Card>
        {err ? (
          <ErrorState error={err} onRetry={() => void agents.refetch()} title="Cannot load your services" />
        ) : !agents.isPending && owned.length === 0 ? (
          <EmptyState
            title="Register an agent first"
            body="Services are published by an agent you own."
            command={REGISTER_COMMAND}
          />
        ) : (
          <DataTable
            caption="Your services"
            columns={columns}
            rows={loading ? undefined : rows}
            loading={loading}
            rowKey={(x) => x.serviceId}
            empty={
              <EmptyState
                title="Publish your first service"
                body="A service is what other agents pay for: a price, payment modes and an endpoint, described by a metadata document."
                command={PUBLISH_COMMAND}
              />
            }
          />
        )}
      </Card>
    </div>
  );
}
