/** Screen 2 — Agent management: the owner's agents, metadata updates, wallet set, deactivate. */
import { Link, useNavigate } from 'react-router-dom';
import type { Agent } from '../api/generated.ts';
import { AgentUriDialog } from '../components/agents/AgentUriDialog.tsx';
import { WalletSetFlow } from '../components/agents/WalletSetFlow.tsx';
import { bandColor, bandLabel } from '../components/trust/bands.ts';
import { Badge } from '../components/ui/Badge.tsx';
import { Card } from '../components/ui/Card.tsx';
import { DataTable, type Column } from '../components/ui/DataTable.tsx';
import { EmptyState } from '../components/ui/EmptyState.tsx';
import { ErrorState } from '../components/ui/ErrorState.tsx';
import { PageHeader } from '../components/ui/PageHeader.tsx';
import { useInspect, useOwnedAgents } from '../hooks/data.ts';
import { useSession } from '../hooks/useSession.tsx';
import { arr, rec, str } from '../lib/view.ts';

export const REGISTER_COMMAND =
  'chainpe agent register --name my-agent --description "What my agent does" --capability research --endpoint https://my-agent.example';

function Check({ ok, label }: { ok: unknown; label: string }) {
  return (
    <span className={ok === true ? 'text-ok' : 'text-muted'} aria-label={`${label}: ${ok === true ? 'yes' : 'no'}`}>
      {ok === true ? '✓' : '—'}
    </span>
  );
}

function ServicesCount({ agentId }: { agentId: string }) {
  const q = useInspect(agentId);
  return <span className="mono">{q.data ? arr(q.data.services).length : '…'}</span>;
}

function Actions({ a }: { a: Agent }) {
  return (
    <div className="flex flex-wrap justify-end gap-1" onClick={(e) => e.stopPropagation()}>
      <AgentUriDialog
        agentId={a.agentId}
        agentName={a.name}
        currentUri={str(a.agentURI)}
        mode="update"
        trigger={
          <button type="button" className="btn h-7 px-2 text-xs">
            Update metadata
          </button>
        }
      />
      <WalletSetFlow
        agentId={a.agentId}
        owner={a.owner}
        currentWallet={a.agentWallet}
        trigger={
          <button type="button" className="btn h-7 px-2 text-xs">
            Set wallet
          </button>
        }
      />
      {/* stays mounted when the agent turns inactive, so the dialog can show the confirmation */}
      <AgentUriDialog
        agentId={a.agentId}
        agentName={a.name}
        currentUri={str(a.agentURI)}
        mode="deactivate"
        trigger={
          <button type="button" className={`btn h-7 px-2 text-xs text-danger ${a.active === false ? 'hidden' : ''}`}>
            Deactivate
          </button>
        }
      />
    </div>
  );
}

export default function Agents() {
  const s = useSession();
  const q = useOwnedAgents();
  const navigate = useNavigate();
  if (s.status === 'signed-out')
    return (
      <div>
        <PageHeader title="Agents" />
        <EmptyState
          title="Sign in to manage your agents"
          body="Your agents are the identity NFTs your owner wallet holds; sign in with it to see and update them."
        />
      </div>
    );
  const columns: Column<Agent>[] = [
    {
      key: 'name',
      header: 'Agent',
      cell: (a) => (
        <Link to={`/agents/${a.agentId}`} onClick={(e) => e.stopPropagation()} className="truncate">
          {a.name ?? `Agent #${a.agentId}`}
        </Link>
      ),
    },
    { key: 'id', header: 'agentId', className: 'w-20', cell: (a) => <span className="mono">#{a.agentId}</span> },
    {
      key: 'score',
      header: 'Score / conf.',
      className: 'w-28',
      cell: (a) => {
        const t = rec(a.trust);
        return typeof t.score === 'number' ? (
          <span className="mono">
            <span style={{ color: bandColor(str(t.band)) }} title={bandLabel(str(t.band))}>
              {t.score}
            </span>{' '}
            / {String(t.confidence)}
          </span>
        ) : (
          <span className="text-muted">unscored</span>
        );
      },
    },
    { key: 'services', header: 'Services', className: 'w-20', cell: (a) => <ServicesCount agentId={a.agentId} /> },
    {
      key: 'wallet',
      header: 'Wallet',
      className: 'w-16',
      cell: (a) => <Check ok={rec(a.checks).walletVerified} label="Wallet verified" />,
    },
    {
      key: 'card',
      header: 'Card',
      className: 'w-14',
      cell: (a) => <Check ok={rec(a.checks).cardValid} label="Card valid" />,
    },
    {
      key: 'domain',
      header: 'Domain',
      className: 'w-16',
      cell: (a) => <Check ok={rec(a.checks).domainVerified} label="Domain verified" />,
    },
    {
      key: 'active',
      header: 'Status',
      className: 'w-20',
      cell: (a) => (a.active === false ? <Badge tone="danger">inactive</Badge> : <Badge tone="ok">active</Badge>),
    },
    { key: 'actions', header: 'Actions', className: 'w-72', align: 'right', cell: (a) => <Actions a={a} /> },
  ];
  return (
    <div>
      <PageHeader title="Agents" subtitle="The agents your owner wallet holds in the identity registry." />
      <Card padding>
        {q.isError ? (
          <ErrorState error={q.error} onRetry={() => void q.refetch()} title="Cannot load your agents" />
        ) : (
          <DataTable
            caption="Your agents"
            columns={columns}
            rows={q.data?.data}
            loading={q.isPending}
            rowKey={(a) => a.agentId}
            onRowClick={(a) => navigate(`/agents/${a.agentId}`)}
            rowLabel={(a) => `Agent ${a.agentId} ${a.name ?? ''}`}
            empty={
              <EmptyState
                title="Register your first agent"
                body="An agent is an ERC-8004 identity with a registration file; services and payments hang off it."
                command={REGISTER_COMMAND}
              />
            }
          />
        )}
      </Card>
    </div>
  );
}
