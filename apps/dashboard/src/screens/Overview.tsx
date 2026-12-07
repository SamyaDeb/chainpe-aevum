/** Screen 1 — Overview. */
import { useQueries } from '@tanstack/react-query';
import { useConnectModal } from '@rainbow-me/rainbowkit';
import { Link, useNavigate } from 'react-router-dom';
import { useAccount } from 'wagmi';
import { api } from '../api/client.ts';
import type { Payment } from '../api/generated.ts';
import { useNet } from '../app/NetworkContext.tsx';
import { amountOf, isEarned, isSpent, netOf, paymentStatus, sumAtomic } from '../components/payments/paymentView.ts';
import { Landing } from '../components/landing/Landing.tsx';
import { ConfidenceMeter } from '../components/trust/ConfidenceMeter.tsx';
import { ScoreRing } from '../components/trust/ScoreRing.tsx';
import { bandColor } from '../components/trust/bands.ts';
import { Amount } from '../components/ui/Amount.tsx';
import { Card } from '../components/ui/Card.tsx';
import { EmptyState } from '../components/ui/EmptyState.tsx';
import { ErrorState } from '../components/ui/ErrorState.tsx';
import { PageHeader } from '../components/ui/PageHeader.tsx';
import { Skeleton } from '../components/ui/Skeleton.tsx';
import { Stat } from '../components/ui/Stat.tsx';
import { StatusBadge } from '../components/ui/StatusBadge.tsx';
import { useApprovals, useHealth } from '../hooks/data.ts';
import { useSession } from '../hooks/useSession.tsx';
import { groupInt, shortHash, timeAgo } from '../lib/format.ts';
import { arr, int, rec, str } from '../lib/view.ts';

const WEEK = 7 * 86_400_000;

function Sparkline({ agentId }: { agentId: string }) {
  const from = new Date(Date.now() - 30 * 86_400_000).toISOString();
  const [q] = useQueries({
    queries: [
      {
        queryKey: ['trustHistory', agentId, 30],
        queryFn: () => api.call('getTrustHistory', { params: { agentId }, query: { from, limit: '1000' } }),
      },
    ],
  });
  const pts = arr(q?.data?.data)
    .map((p) => ({ t: Date.parse(str(rec(p).computedAt) ?? ''), s: int(rec(p).score) ?? 0 }))
    .filter((p) => !Number.isNaN(p.t))
    .sort((a, b) => a.t - b.t);
  if (pts.length < 2) return <span className="text-xs text-muted">no 30-day history yet</span>;
  const t0 = pts[0]!.t;
  const t1 = pts[pts.length - 1]!.t;
  const d = pts
    .map(
      (p, i) =>
        `${i ? 'L' : 'M'}${(((p.t - t0) / Math.max(1, t1 - t0)) * 116 + 2).toFixed(1)},${(30 - (p.s / 100) * 28).toFixed(1)}`,
    )
    .join(' ');
  return (
    <svg
      width="120"
      height="32"
      viewBox="0 0 120 32"
      role="img"
      aria-label={`30-day score trend from ${pts[0]!.s} to ${pts[pts.length - 1]!.s}`}
    >
      <path d={d} fill="none" stroke="rgb(var(--accent))" strokeWidth="1.5" />
    </svg>
  );
}

function AgentCard({ agentId, name }: { agentId: string; name: string | undefined }) {
  const [trust] = useQueries({
    queries: [
      { queryKey: ['trust', agentId], queryFn: () => api.call('getTrust', { params: { agentId } }), retry: false },
    ],
  });
  const t = trust?.data;
  return (
    <Link
      to={`/agents/${agentId}/trust`}
      className="block rounded-card border border-border bg-surface p-4 text-text no-underline hover:border-border-strong"
    >
      <div className="flex items-center gap-4">
        {trust?.isPending ? (
          <Skeleton className="h-16 w-16 rounded-full" />
        ) : (
          <ScoreRing score={t?.score} band={t?.band} size={64} />
        )}
        <div className="min-w-0 flex-1">
          <div className="truncate font-medium">{name ?? `Agent #${agentId}`}</div>
          <div className="mono text-xs text-muted">#{agentId}</div>
          {t ? (
            <div className="mt-1 flex flex-wrap items-center gap-3">
              <span className="text-xs font-medium" style={{ color: bandColor(t.band) }}>
                {t.band}
              </span>
              <ConfidenceMeter confidence={t.confidence} />
            </div>
          ) : (
            !trust?.isPending && <div className="mt-1 text-xs text-muted">not scored yet</div>
          )}
        </div>
      </div>
      <div className="mt-3">
        <Sparkline agentId={agentId} />
      </div>
    </Link>
  );
}

function NetworkHealth() {
  const net = useNet();
  const h = useHealth();
  const d = rec(h.data);
  const rows: Array<[string, string]> = [
    ['Chain', `${net.cfg.displayName} · ${net.cfg.chainId}`],
    ['Head block', int(rec(d.rpc).block) !== undefined ? groupInt(int(rec(d.rpc).block)!) : '—'],
    ['Indexer lag', int(rec(d.indexer).lagBlocks) !== undefined ? `${int(rec(d.indexer).lagBlocks)} blocks` : '—'],
    ['Relayer queue', d.relayer ? String(int(rec(d.relayer).queue) ?? '—') : 'no heartbeat'],
    ['Confirmations', `${net.cfg.confirmations} blocks = confirmed`],
  ];
  return (
    <Card title="Network health">
      {h.isError ? (
        <ErrorState error={h.error} onRetry={() => void h.refetch()} title="Cannot read /health" />
      ) : (
        <dl className="grid grid-cols-[auto,1fr] gap-x-4 gap-y-1.5 text-sm">
          {rows.map(([k, v]) => (
            <div key={k} className="contents">
              <dt className="text-muted">{k}</dt>
              <dd className="mono truncate text-right">{v}</dd>
            </div>
          ))}
          <dt className="text-muted">Status</dt>
          <dd className="text-right">
            {d.ok === true ? (
              <span className="text-ok">healthy</span>
            ) : h.data ? (
              <span className="text-warn">degraded</span>
            ) : (
              '—'
            )}
          </dd>
        </dl>
      )}
    </Card>
  );
}

export default function Overview() {
  const s = useSession();
  const { isConnected } = useAccount();
  const { openConnectModal } = useConnectModal();
  const navigate = useNavigate();
  const agents = (s.me?.agents ?? [])
    .map((a) => ({ agentId: str(rec(a).agentId) ?? '', name: str(rec(a).name) }))
    .filter((a) => a.agentId);
  const approvals = useApprovals();
  const results = useQueries({
    queries: agents.flatMap((a) =>
      (['payee', 'payer'] as const).map((role) => ({
        queryKey: ['payments', { agentId: a.agentId, role, limit: '100' }],
        queryFn: () => api.call('listPayments', { query: { agentId: a.agentId, role, limit: '100' } }),
        refetchInterval: 10_000,
      })),
    ),
  });
  const loading = results.some((r) => r.isPending);
  const failed = results.find((r) => r.isError);
  const incoming: Payment[] = results.filter((_, i) => i % 2 === 0).flatMap((r) => r.data?.data ?? []);
  const outgoing: Payment[] = results.filter((_, i) => i % 2 === 1).flatMap((r) => r.data?.data ?? []);
  const since = Date.now() - WEEK;
  const recent = (p: Payment) => Date.parse(p.blockTime ?? '') >= since;
  const dedupe = (ps: Payment[]) => [...new Map(ps.map((p) => [p.paymentId, p])).values()];
  const revenue = sumAtomic(
    dedupe(incoming)
      .filter((p) => isEarned(p) && recent(p))
      .map(netOf),
  );
  const spend = sumAtomic(
    dedupe(outgoing)
      .filter((p) => isSpent(p) && recent(p))
      .map(netOf),
  );
  const jobs = dedupe(incoming).filter(isEarned).length;
  const openEscrows = dedupe([...incoming, ...outgoing]).filter(
    (p) => p.mode === 'escrow' && ['funded', 'submitted', 'disputed'].includes(p.escrowStatus ?? ''),
  ).length;
  const activity = dedupe([...incoming, ...outgoing])
    .sort((a, b) => (b.blockNumber ?? 0) - (a.blockNumber ?? 0))
    .slice(0, 8);
  const owned = new Set(agents.map((a) => a.agentId));

  if (s.status === 'loading')
    return (
      <div className="grid gap-4 md:grid-cols-5">
        {[0, 1, 2, 3, 4].map((i) => (
          <Skeleton key={i} className="h-24" />
        ))}
      </div>
    );

  if (s.status === 'signed-out')
    return (
      <div className="flex flex-col gap-4">
        <Landing />
        <Card title="Your agents and mandates">
          <p className="mb-3 text-sm text-muted">
            Connect a wallet and sign the Sign-In with Ethereum message to see your agents, payments and spending
            mandates. Signing costs nothing and sends no transaction. The market and every agent’s trust page are
            public.
          </p>
          {isConnected ? (
            <button
              type="button"
              className="btn"
              onClick={() => void s.signIn().catch(() => undefined)}
              disabled={s.signingIn}
            >
              {s.signingIn ? 'Check your wallet…' : 'Sign in'}
            </button>
          ) : (
            <button type="button" className="btn" onClick={openConnectModal}>
              Connect wallet
            </button>
          )}
        </Card>
      </div>
    );

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title="Overview"
        subtitle={
          <>
            Signed in as <span className="mono">{shortHash(s.address ?? '')}</span> ·{' '}
            <button type="button" className="text-accent underline" onClick={() => void s.signOut()}>
              log out
            </button>
          </>
        }
      />
      {failed && (
        <ErrorState
          error={failed.error}
          onRetry={() => results.forEach((r) => void r.refetch())}
          title="Cannot load payments"
        />
      )}
      <section aria-label="Key figures" className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
        <Stat
          label="Revenue 7d"
          value={loading ? '…' : <Amount atomic={revenue} precision="prose" />}
          hint="released or settled, net of refunds"
        />
        <Stat
          label="Spend 7d"
          value={loading ? '…' : <Amount atomic={spend} precision="prose" />}
          hint="confirmed, net of refunds"
        />
        <Stat label="Jobs completed" value={loading ? '…' : jobs} />
        <Stat label="Open escrows" value={loading ? '…' : openEscrows} />
        <Stat
          label="Pending approvals"
          value={approvals.isPending ? '…' : (approvals.data?.data.length ?? (approvals.isError ? '—' : 0))}
          hint={<Link to="/approvals">review</Link>}
        />
      </section>
      <div className="grid gap-4 lg:grid-cols-3">
        <div className="flex flex-col gap-4 lg:col-span-2">
          <Card title="Your agents">
            {agents.length === 0 ? (
              <EmptyState
                title="Register your first agent"
                body="An agent is an ERC-8004 identity with a wallet; once registered it can publish services and get paid."
                command='chainpe agent register --name "My agent" --endpoint https://my-agent.example'
              />
            ) : (
              <div className="grid gap-3 sm:grid-cols-2">
                {agents.map((a) => (
                  <AgentCard key={a.agentId} agentId={a.agentId} name={a.name} />
                ))}
              </div>
            )}
          </Card>
          <Card title="Recent activity" actions={<Link to="/payments">All payments</Link>}>
            {loading ? (
              <div className="flex flex-col gap-2">
                <Skeleton className="h-9" />
                <Skeleton className="h-9" />
              </div>
            ) : activity.length === 0 ? (
              <p className="text-sm text-muted">
                No payments yet. Payments to and from your agents appear here once indexed.
              </p>
            ) : (
              <ul className="flex flex-col">
                {activity.map((p) => {
                  const inbound = owned.has(p.payeeAgentId ?? '');
                  return (
                    <li key={p.paymentId}>
                      <button
                        type="button"
                        onClick={() => navigate(`/tx/${p.paymentId}`)}
                        className="flex w-full items-center gap-3 border-b border-border py-2 text-left last:border-0 hover:bg-surface-2"
                      >
                        <span className={`mono w-8 text-xs ${inbound ? 'text-ok' : 'text-muted'}`}>
                          {inbound ? 'in' : 'out'}
                        </span>
                        <span className="min-w-0 flex-1 truncate text-sm">
                          {inbound ? `from #${p.payerAgentId ?? '?'}` : `to #${p.payeeAgentId ?? '?'}`} ·{' '}
                          {timeAgo(p.blockTime)}
                        </span>
                        <StatusBadge status={paymentStatus(p)} />
                        <Amount atomic={amountOf(p)} className="hidden text-sm sm:inline" />
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </Card>
        </div>
        <NetworkHealth />
      </div>
    </div>
  );
}
