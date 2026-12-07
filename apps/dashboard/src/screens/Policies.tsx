/** Screen 10 — Spending policies: vault, sessions, create wizard, Revoke, Freeze all. */
import { useNavigate, useParams } from 'react-router-dom';
import type { Session } from '../api/generated.ts';
import { FreezeAllButton } from '../components/policy/FreezeAllButton.tsx';
import { RevokeButton } from '../components/policy/RevokeButton.tsx';
import { SessionConfigTable } from '../components/policy/configView.tsx';
import { SessionLimitBars } from '../components/policy/SessionLimitBars.tsx';
import { SessionWizard } from '../components/policy/SessionWizard.tsx';
import { VaultBalanceCard } from '../components/policy/VaultBalanceCard.tsx';
import { Amount } from '../components/ui/Amount.tsx';
import { Badge } from '../components/ui/Badge.tsx';
import { Card } from '../components/ui/Card.tsx';
import { DataTable, type Column } from '../components/ui/DataTable.tsx';
import { EmptyState } from '../components/ui/EmptyState.tsx';
import { ErrorState } from '../components/ui/ErrorState.tsx';
import { Hash } from '../components/ui/Hash.tsx';
import { PageHeader } from '../components/ui/PageHeader.tsx';
import { useSessions } from '../hooks/data.ts';
import { useRequireChain } from '../hooks/useRequireChain.ts';
import { useSession } from '../hooks/useSession.tsx';
import { dateTime, unixToIso } from '../lib/format.ts';
import { atomic, rec, str } from '../lib/view.ts';

function sessionStatus(s: Session): { tone: 'ok' | 'danger' | 'neutral' | 'warn'; label: string } {
  if (!s.active) return { tone: 'neutral', label: 'revoked' };
  if (s.frozen) return { tone: 'danger', label: 'frozen' };
  if (s.expired) return { tone: 'neutral', label: 'expired' };
  return { tone: 'ok', label: 'active' };
}

export default function Policies() {
  const s = useSession();
  const gate = useRequireChain();
  const navigate = useNavigate();
  const { sessionKey } = useParams();
  const q = useSessions();
  const key = ['owner', s.address, 'sessions'] as const;
  const agents = (s.me?.agents ?? [])
    .map((a) => ({ agentId: str(rec(a).agentId) ?? '', name: str(rec(a).name) }))
    .filter((a) => a.agentId);
  const sessions = q.data?.data;
  const live = (sessions ?? []).filter((x) => x.active && !x.expired);
  const liveAgents = [...new Set(live.map((x) => x.agentId))];
  const phrase =
    liveAgents.length === 1
      ? (agents.find((a) => a.agentId === liveAgents[0])?.name ?? `agent #${liveAgents[0]}`)
      : 'freeze all';
  const writeOff = !gate.ok || s.mismatch;
  const selected = sessionKey
    ? sessions?.find((x) => x.sessionKey.toLowerCase() === sessionKey.toLowerCase())
    : undefined;

  if (s.status === 'signed-out')
    return (
      <div>
        <PageHeader title="Spending policies" />
        <EmptyState
          title="Sign in to manage your policies"
          body="Sessions, limits and the vault belong to your owner wallet; sign in with it to see them."
        />
      </div>
    );

  const columns: Column<Session>[] = [
    { key: 'label', header: 'Session', cell: (x) => <span className="truncate">{x.label ?? '—'}</span> },
    { key: 'agent', header: 'Agent', className: 'w-16', cell: (x) => `#${x.agentId}` },
    {
      key: 'key',
      header: 'Key',
      className: 'hidden w-40 lg:table-cell',
      cell: (x) => (
        <span onClick={(e) => e.stopPropagation()}>
          <Hash value={x.sessionKey} kind="address" />
        </span>
      ),
    },
    {
      key: 'max',
      header: 'Max / tx',
      align: 'right',
      desktopOnly: true,
      className: 'hidden w-28 xl:table-cell',
      cell: (x) => <Amount atomic={atomic(x.config.maxPerTx)} precision="prose" />,
    },
    {
      key: 'spent',
      header: 'Spent',
      className: 'w-56 py-1',
      cell: (x) => (
        <SessionLimitBars
          dailyCap={atomic(x.config.dailyCap) ?? 0n}
          totalCap={atomic(x.config.totalCap) ?? 0n}
          dailyRemaining={atomic(x.remaining.dailyAtomic) ?? 0n}
          totalRemaining={atomic(x.remaining.totalAtomic) ?? 0n}
        />
      ),
    },
    {
      key: 'exp',
      header: 'Expires',
      desktopOnly: true,
      className: 'hidden w-28 xl:table-cell',
      cell: (x) => dateTime(unixToIso(x.config.expiry)).slice(0, 10),
    },
    {
      key: 'status',
      header: 'Status',
      className: 'w-24',
      cell: (x) => {
        const st = sessionStatus(x);
        return <Badge tone={st.tone}>{st.label}</Badge>;
      },
    },
    {
      key: 'revoke',
      header: '',
      align: 'right',
      className: 'w-24',
      cell: (x) => (
        <span onClick={(e) => e.stopPropagation()}>
          <RevokeButton sessionKey={x.sessionKey} disabled={!x.active || writeOff} invalidate={key} />
        </span>
      ),
    },
  ];

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title="Spending policies"
        subtitle="Limits are enforced by PaymentPolicy on chain; the dashboard only prepares what you sign."
        actions={
          <>
            <SessionWizard agents={agents} invalidate={key} />
            <FreezeAllButton
              confirmPhrase={phrase}
              disabled={writeOff || live.length === 0 || q.data?.frozen === true}
              invalidate={key}
            />
          </>
        }
      />
      {q.isError ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} title="Cannot load your sessions" />
      ) : (
        <>
          <VaultBalanceCard
            balance={q.data ? atomic(q.data.balanceAtomic) : null}
            frozen={q.data?.frozen === true}
            sessionsKey={key}
          />
          {selected && (
            <Card
              title={`Session ${selected.label ?? ''}`}
              actions={
                <button type="button" className="btn h-7 text-xs" onClick={() => navigate('/policies')}>
                  Close
                </button>
              }
            >
              <div className="mb-3 flex flex-wrap gap-4 text-sm">
                <Hash value={selected.sessionKey} kind="address" full />
                <span>
                  allowed recipients:{' '}
                  {selected.recipients?.length ? selected.recipients.map((r) => `#${r}`).join(', ') : 'any'}
                </span>
              </div>
              <SessionConfigTable config={selected.config as Record<string, unknown>} />
            </Card>
          )}
          <Card title="Sessions">
            <DataTable
              caption="Sessions"
              columns={columns}
              rows={sessions}
              rowKey={(x) => x.sessionKey}
              loading={q.isPending}
              onRowClick={(x) => navigate(`/policies/${x.sessionKey}`)}
              rowLabel={(x) => `Session ${x.label ?? x.sessionKey}`}
              empty={
                <EmptyState
                  title="No sessions yet"
                  body="A session lets one of your agents pay from the vault within limits. Create one here or from the CLI."
                  command="chainpe policy session create --agent <id> --preset standard --max-tx 1 --daily 5 --total 20 --expires 7d"
                />
              }
            />
          </Card>
        </>
      )}
    </div>
  );
}
