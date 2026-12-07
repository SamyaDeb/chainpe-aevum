/** Screen 8 — Trust. */
import { lazy, Suspense, useLayoutEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { ApiError } from '../api/client.ts';
import { useNet } from '../app/NetworkContext.tsx';
import { PairFlagTable } from '../components/risk/PairFlagTable.tsx';
import { ComponentRow } from '../components/trust/ComponentRow.tsx';
import { ConfidenceMeter } from '../components/trust/ConfidenceMeter.tsx';
import { ContributionBar, type Contributions } from '../components/trust/ContributionBar.tsx';
import { FactorList } from '../components/trust/FactorList.tsx';
import { FlagList, type FlagView } from '../components/trust/FlagList.tsx';
import { PolicyImpact } from '../components/trust/PolicyImpact.tsx';
import { ScoreRing } from '../components/trust/ScoreRing.tsx';
import { TrustHistoryChart, type HistoryPoint } from '../components/trust/TrustHistoryChart.tsx';
import { VerifyScorePanel } from '../components/trust/VerifyScorePanel.tsx';
import { COMPONENTS, type ComponentKey } from '../components/trust/bands.ts';
import { Card } from '../components/ui/Card.tsx';
import { EmptyState } from '../components/ui/EmptyState.tsx';
import { ErrorState } from '../components/ui/ErrorState.tsx';
import { Hash } from '../components/ui/Hash.tsx';
import { PageHeader } from '../components/ui/PageHeader.tsx';
import { Skeleton } from '../components/ui/Skeleton.tsx';
import {
  useAgent,
  useCounterparties,
  useTrust,
  useTrustFlags,
  useTrustHistory,
  useTrustModel,
  useTrustReport,
  type HistoryRange,
} from '../hooks/data.ts';
import { useSession } from '../hooks/useSession.tsx';
import { timeAgo } from '../lib/format.ts';
import { arr, bool, int, rec, str } from '../lib/view.ts';

const CounterpartyGraph = lazy(() => import('../components/risk/CounterpartyGraph.tsx'));

function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [w, setW] = useState(320);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => setW(el.clientWidth));
    ro.observe(el);
    setW(el.clientWidth);
    return () => ro.disconnect();
  }, []);
  return [ref, w] as const;
}

function Counterparties({ agentId }: { agentId: string }) {
  const [show, setShow] = useState(false);
  const cp = useCounterparties(agentId);
  const [ref, width] = useWidth<HTMLDivElement>();
  const data = cp.data?.data ?? [];
  return (
    <Card
      title="Counterparties"
      actions={
        data.length > 0 && (
          <button type="button" className="btn" onClick={() => setShow((s) => !s)}>
            {show ? 'Hide graph' : 'Show graph'}
          </button>
        )
      }
    >
      <div ref={ref}>
        {cp.isError ? (
          <ErrorState error={cp.error} onRetry={() => void cp.refetch()} />
        ) : cp.isPending ? (
          <Skeleton className="h-24" />
        ) : (
          <>
            {show && (
              <Suspense fallback={<Skeleton className="h-[280px]" />}>
                <div className="mb-3 overflow-hidden rounded-input border border-border" aria-hidden="true">
                  <CounterpartyGraph agentId={agentId} data={data} width={width} />
                </div>
              </Suspense>
            )}
            <PairFlagTable data={data} />
          </>
        )}
      </div>
    </Card>
  );
}

export default function Trust() {
  const { agentId = '' } = useParams();
  const net = useNet();
  const s = useSession();
  const agent = useAgent(agentId);
  const trust = useTrust(agentId);
  const report = useTrustReport(agentId);
  const flags = useTrustFlags(agentId);
  const [range, setRange] = useState<HistoryRange>(30);
  const history = useTrustHistory(agentId, range);
  const model = useTrustModel(trust.data?.modelVersion);

  const name = str(agent.data?.name) ?? `Agent #${agentId}`;
  if (trust.isError) {
    if (trust.error instanceof ApiError && trust.error.status === 404)
      return (
        <div>
          <PageHeader title={name} subtitle={`Agent #${agentId}`} />
          <EmptyState
            title="Not scored yet"
            body={`${trust.error.message}. Scores are computed by the trust worker after the agent's first indexed activity.`}
            command={`chainpe trust evaluate ${agentId}`}
          />
        </div>
      );
    return <ErrorState error={trust.error} onRetry={() => void trust.refetch()} title="Cannot load the trust score" />;
  }
  if (trust.isPending)
    return (
      <div className="grid gap-4 lg:grid-cols-2">
        <Skeleton className="h-48" />
        <Skeleton className="h-48" />
        <Skeleton className="h-64 lg:col-span-2" />
      </div>
    );

  const t = trust.data;
  const onchain = rec(t.onchain);
  // the public GET /trust/{id} carries contributions, sentences and factors; the signed-in report adds the rest
  const r = (report.data ?? t) as Record<string, unknown> | undefined;
  const contributions = rec(r?.contributions) as Contributions;
  const sentences = rec(r?.componentSentences) as Partial<Record<ComponentKey, string>>;
  const historyPoints: HistoryPoint[] = arr(history.data?.data)
    .map((p) => ({
      computedAt: str(rec(p).computedAt) ?? '',
      score: int(rec(p).score) ?? 0,
      confidence: int(rec(p).confidence) ?? 0,
    }))
    .filter((p) => p.computedAt);
  const components = rec(r?.components ?? rec(arr(history.data?.data)[0]).components);
  const flagViews: FlagView[] = arr(flags.data?.data).map((f) => {
    const x = rec(f);
    return {
      id: str(x.id),
      code: str(x.code) ?? '?',
      severity: str(x.severity) ?? 'info',
      sentence: str(x.sentence) ?? '',
      relatedAgentIds: arr(x.relatedAgentIds).map(String),
      firstSeen: str(x.firstSeen) ?? null,
    };
  });
  const factors = arr(r?.topFactors).map((f) => ({
    sentence: str(rec(f).sentence) ?? '',
    effect: str(rec(f).effect) ?? '+',
  }));

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title={name}
        subtitle={<span className="mono">Agent #{agentId}</span>}
        actions={
          <Link to="/market" className="btn no-underline">
            Marketplace
          </Link>
        }
      />
      <div className="grid gap-4 lg:grid-cols-[minmax(0,5fr),minmax(0,7fr)]">
        <Card title="Trust score">
          <div className="flex flex-wrap items-center gap-6">
            <ScoreRing score={t.score} band={t.band} size={112} />
            <div className="flex min-w-0 flex-col gap-2 text-sm">
              <ConfidenceMeter confidence={t.confidence} />
              <span className="text-muted">
                model v<span className="mono">{t.modelVersion}</span> · computed {timeAgo(t.computedAt)}
              </span>
              <span>
                {t.onchain ? (
                  <>
                    committed on-chain{' '}
                    {bool(onchain.fresh) === false ? (
                      <span className="text-warn">(stale)</span>
                    ) : (
                      <span className="text-ok">✓</span>
                    )}{' '}
                    {str(onchain.committedTx) && <Hash value={str(onchain.committedTx)!} kind="tx" />}
                  </>
                ) : (
                  <span className="text-muted">not committed on-chain yet</span>
                )}
              </span>
            </div>
          </div>
          {str(r?.explanation) && <p className="mt-3 text-sm">{str(r?.explanation)}</p>}
        </Card>
        <Card title="Why this score">
          {s.status === 'signed-in' && report.isError ? (
            <ErrorState error={report.error} onRetry={() => void report.refetch()} />
          ) : s.status === 'signed-in' && report.isPending ? (
            <Skeleton className="mb-3 h-5" />
          ) : (
            <div className="mb-3">
              <ContributionBar contributions={contributions} score={t.score} sentences={sentences} />
            </div>
          )}
          <ul>
            {COMPONENTS.map((k) => (
              <ComponentRow
                key={k}
                k={k}
                value={str(components[k]) ?? null}
                contribution={typeof contributions[k] === 'number' ? contributions[k] : null}
                sentence={sentences[k] ?? null}
              />
            ))}
          </ul>
        </Card>
      </div>
      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="Top factors">
          {factors.length ? <FactorList factors={factors} /> : <p className="text-sm text-muted">No factors yet.</p>}
        </Card>
        <Card title="Risk flags">
          {flags.isError ? (
            <ErrorState error={flags.error} onRetry={() => void flags.refetch()} />
          ) : flags.isPending ? (
            <Skeleton className="h-16" />
          ) : (
            <FlagList flags={flagViews} />
          )}
        </Card>
      </div>
      <Card
        title="History"
        actions={
          <div role="group" aria-label="Range" className="flex gap-1">
            {([7, 30, 90] as const).map((d) => (
              <button
                key={d}
                type="button"
                aria-pressed={range === d}
                className={`btn h-7 px-2 text-xs ${range === d ? 'border-accent text-accent' : ''}`}
                onClick={() => setRange(d)}
              >
                {d} d
              </button>
            ))}
          </div>
        }
      >
        {history.isError ? (
          <ErrorState error={history.error} onRetry={() => void history.refetch()} />
        ) : history.isPending ? (
          <Skeleton className="h-44" />
        ) : (
          <TrustHistoryChart points={historyPoints} />
        )}
      </Card>
      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="What this means for payments">
          <PolicyImpact score={t.score} confidence={t.confidence} />
          <p className="mt-2 text-xs text-muted">
            With the standard preset. Your own sessions may differ; the contract decides.
          </p>
        </Card>
        <Card title="Verify this score">
          <VerifyScorePanel
            agentId={agentId}
            networkId={net.cfg.id}
            evidenceRoot={str(onchain.evidenceRoot) ?? t.evidenceRoot ?? null}
            specHash={str(rec(model.data).specHash) ?? null}
            committedTx={str(onchain.committedTx) ?? null}
            specOnchainMatch={bool(rec(rec(model.data).onchain).match) ?? null}
          />
        </Card>
      </div>
      <Counterparties agentId={agentId} />
    </div>
  );
}
