/** Screen 6 — Payments. */
import { keepPreviousData, useInfiniteQuery } from '@tanstack/react-query';
import { useLiveTopics } from '../live/LiveProvider.tsx';
import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api } from '../api/client.ts';
import type { ListPaymentsArgs, Payment } from '../api/generated.ts';
import { amountOf, paymentStatus } from '../components/payments/paymentView.ts';
import { Amount } from '../components/ui/Amount.tsx';
import { Card } from '../components/ui/Card.tsx';
import { DataTable, type Column } from '../components/ui/DataTable.tsx';
import { EmptyState } from '../components/ui/EmptyState.tsx';
import { ErrorState } from '../components/ui/ErrorState.tsx';
import { FinalityPill } from '../components/ui/FinalityPill.tsx';
import { Hash } from '../components/ui/Hash.tsx';
import { PageHeader } from '../components/ui/PageHeader.tsx';
import { StatusBadge } from '../components/ui/StatusBadge.tsx';
import { useSession } from '../hooks/useSession.tsx';
import { downloadText, paymentsCsv } from '../lib/csv.ts';
import { dateTime, timeAgo } from '../lib/format.ts';
import { rec, str } from '../lib/view.ts';

type Query = NonNullable<ListPaymentsArgs['query']>;
const STATUSES = [
  'funded',
  'submitted',
  'released',
  'refunded',
  'disputed',
  'resolved',
  'settled',
  'partially_refunded',
];

export default function Payments() {
  const s = useSession();
  const navigate = useNavigate();
  const owned = (s.me?.agents ?? [])
    .map((a) => ({ agentId: str(rec(a).agentId) ?? '', name: str(rec(a).name) }))
    .filter((a) => a.agentId);
  const [agentId, setAgentId] = useState<string>('');
  const [role, setRole] = useState<Query['role'] | ''>('');
  const [status, setStatus] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  useEffect(() => {
    if (!agentId && owned[0]) setAgentId(owned[0].agentId);
  }, [agentId, owned]);

  const query: Query = {
    limit: '25',
    ...(agentId ? { agentId } : {}),
    ...(role ? { role } : {}),
    ...(status ? { status } : {}),
    ...(from ? { from: new Date(`${from}T00:00:00Z`).toISOString() } : {}),
    ...(to ? { to: new Date(Date.parse(`${to}T00:00:00Z`) + 86_400_000).toISOString() } : {}),
  };
  const q = useInfiniteQuery({
    queryKey: ['payments', 'list', query],
    queryFn: ({ pageParam }) =>
      api.call('listPayments', { query: { ...query, ...(pageParam ? { cursor: pageParam } : {}) } }),
    initialPageParam: '' as string,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    placeholderData: keepPreviousData,
    refetchInterval: 10_000,
  });
  const rows: Payment[] | undefined = q.data?.pages.flatMap((p) => p.data);
  // live status for the visible rows that can still change finality (the hub has no wildcard topic; new rows come from polling)
  useLiveTopics(
    (rows ?? [])
      .filter((p) => p.finality !== 'verified')
      .slice(0, 40)
      .map((p) => `payment:${p.paymentId}`),
  );

  const columns: Column<Payment>[] = [
    {
      key: 'time',
      header: 'Time',
      className: 'w-28',
      cell: (p) => <span title={dateTime(p.blockTime)}>{timeAgo(p.blockTime)}</span>,
    },
    {
      key: 'dir',
      header: 'Dir',
      className: 'w-12',
      cell: (p) =>
        agentId ? (
          p.payeeAgentId === agentId ? (
            <span className="text-ok">in</span>
          ) : (
            <span className="text-muted">out</span>
          )
        ) : (
          '—'
        ),
    },
    {
      key: 'cp',
      header: 'Counterparty',
      className: 'w-28',
      cell: (p) => {
        const other = agentId && p.payeeAgentId === agentId ? p.payerAgentId : p.payeeAgentId;
        return other ? (
          <Link to={`/agents/${other}/trust`} onClick={(e) => e.stopPropagation()}>
            #{other}
          </Link>
        ) : (
          '—'
        );
      },
    },
    {
      key: 'service',
      header: 'Service',
      desktopOnly: true,
      className: 'hidden xl:table-cell',
      cell: (p) => (p.serviceId ? <Hash value={p.serviceId} kind="bytes32" /> : '—'),
    },
    {
      key: 'amount',
      header: 'Amount',
      align: 'right',
      className: 'w-40',
      cell: (p) => <Amount atomic={amountOf(p)} />,
    },
    { key: 'mode', header: 'Mode', desktopOnly: true, className: 'hidden w-20 lg:table-cell', cell: (p) => p.mode },
    { key: 'status', header: 'Status', className: 'w-40', cell: (p) => <StatusBadge status={paymentStatus(p)} /> },
    {
      key: 'finality',
      header: 'Finality',
      className: 'w-32',
      cell: (p) => <FinalityPill finality={p.finality} confirmations={p.confirmations} />,
    },
    {
      key: 'tx',
      header: 'Tx',
      desktopOnly: true,
      className: 'hidden w-40 xl:table-cell',
      cell: (p) =>
        p.txHash ? (
          <span onClick={(e) => e.stopPropagation()}>
            <Hash value={p.txHash} kind="tx" />
          </span>
        ) : (
          '—'
        ),
    },
  ];

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title="Payments"
        subtitle="Indexed payments with their on-chain finality. A payment counts as done only once confirmed."
        actions={
          <button
            type="button"
            className="btn"
            disabled={!rows || rows.length === 0}
            onClick={() =>
              rows &&
              downloadText(
                `chainpe-payments${agentId ? `-agent-${agentId}` : ''}.csv`,
                paymentsCsv(rows, agentId || undefined),
              )
            }
          >
            Export CSV
          </button>
        }
      />
      <Card>
        <form
          className="grid grid-cols-2 gap-3 md:grid-cols-5"
          onSubmit={(e) => e.preventDefault()}
          aria-label="Payment filters"
        >
          <div>
            <label className="label" htmlFor="p-agent">
              Agent
            </label>
            {owned.length > 0 ? (
              <select id="p-agent" className="input" value={agentId} onChange={(e) => setAgentId(e.target.value)}>
                {owned.map((a) => (
                  <option key={a.agentId} value={a.agentId}>
                    #{a.agentId} {a.name ?? ''}
                  </option>
                ))}
                <option value="">all agents</option>
              </select>
            ) : (
              <input
                id="p-agent"
                className="input mono"
                placeholder="agent id"
                inputMode="numeric"
                value={agentId}
                onChange={(e) => setAgentId(e.target.value.replace(/\D/g, ''))}
              />
            )}
          </div>
          <div>
            <label className="label" htmlFor="p-role">
              Role
            </label>
            <select
              id="p-role"
              className="input"
              value={role}
              onChange={(e) => setRole(e.target.value as Query['role'] | '')}
              disabled={!agentId}
            >
              <option value="">both</option>
              <option value="payee">received</option>
              <option value="payer">paid</option>
            </select>
          </div>
          <div>
            <label className="label" htmlFor="p-status">
              Status
            </label>
            <select id="p-status" className="input" value={status} onChange={(e) => setStatus(e.target.value)}>
              <option value="">any</option>
              {STATUSES.map((x) => (
                <option key={x} value={x}>
                  {x.replace('_', ' ')}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="label" htmlFor="p-from">
              From
            </label>
            <input id="p-from" type="date" className="input" value={from} onChange={(e) => setFrom(e.target.value)} />
          </div>
          <div>
            <label className="label" htmlFor="p-to">
              To
            </label>
            <input id="p-to" type="date" className="input" value={to} onChange={(e) => setTo(e.target.value)} />
          </div>
        </form>
      </Card>
      <Card padding>
        {q.isError ? (
          <ErrorState error={q.error} onRetry={() => void q.refetch()} title="Cannot load payments" />
        ) : (
          <DataTable
            caption="Payments"
            columns={columns}
            rows={rows}
            rowKey={(p) => p.paymentId}
            loading={q.isPending}
            onRowClick={(p) => navigate(`/tx/${p.paymentId}`)}
            rowLabel={(p) => `Payment ${p.paymentId}`}
            pagination={{
              hasMore: q.hasNextPage,
              onMore: () => void q.fetchNextPage(),
              loadingMore: q.isFetchingNextPage,
            }}
            empty={
              <EmptyState
                title="No payments match"
                body="Payments appear here once the indexer sees them on chain. Request a paid service to create the first one."
                command="chainpe pay <agentId> --service research --amount 0.5 --input input.json"
              />
            }
          />
        )}
      </Card>
    </div>
  );
}
