/**
 * Screen 9 body: counterparty graph (lazy chunk, ≤ 50 nodes, coloured by band, cluster hulls),
 * flagged pairs, cycles as sentences. Data: /agents/{id}/counterparties + /trust/{id}/flags. The tables are the accessible fallback.
 */
import { lazy, Suspense, useLayoutEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import type { Counterparty } from '../../api/generated.ts';
import { useAgent, useCounterparties, useTrustFlags } from '../../hooks/data.ts';
import { useIsDesktop } from '../../hooks/useMediaQuery.ts';
import { arr, rec, str } from '../../lib/view.ts';
import { BANDS } from '../trust/bands.ts';
import { Badge, type Tone } from '../ui/Badge.tsx';
import { Card } from '../ui/Card.tsx';
import { EmptyState } from '../ui/EmptyState.tsx';
import { ErrorState } from '../ui/ErrorState.tsx';
import { Skeleton } from '../ui/Skeleton.tsx';
import { PairFlagTable } from './PairFlagTable.tsx';

const CounterpartyGraph = lazy(() => import('./CounterpartyGraph.tsx'));

export interface RiskFlag {
  id?: string;
  code: string;
  severity: string;
  sentence: string;
  relatedAgentIds: string[];
  evidence: Record<string, unknown>;
}

const SEV: Record<string, Tone> = { info: 'info', medium: 'warn', high: 'danger', critical: 'danger' };

export function toRiskFlags(data: unknown): RiskFlag[] {
  return arr(data).map((x) => {
    const f = rec(x);
    return {
      id: str(f.id),
      code: str(f.code) ?? '?',
      severity: str(f.severity) ?? 'info',
      sentence: str(f.sentence) ?? '',
      relatedAgentIds: arr(f.relatedAgentIds).map(String),
      evidence: rec(f.evidence),
    };
  });
}

export interface FlaggedPair {
  a: string;
  b: string;
  reasons: Array<{ code: string; severity: string; sentence: string }>;
}

/** One row per (agent, counterparty) pair named by a flag, plus same-cluster counterparties. */
export function flaggedPairs(agentId: string, flags: RiskFlag[], cps: Counterparty[]): FlaggedPair[] {
  const out = new Map<string, FlaggedPair>();
  const add = (b: string, r: FlaggedPair['reasons'][number]) => {
    if (b === agentId) return;
    const p = out.get(b) ?? { a: agentId, b, reasons: [] };
    if (!p.reasons.some((x) => x.code === r.code)) p.reasons.push(r);
    out.set(b, p);
  };
  for (const f of flags) for (const b of f.relatedAgentIds) add(b, f);
  for (const c of cps)
    if (c.sameCluster)
      add(c.counterpartyAgentId, {
        code: 'SAME_CLUSTER',
        severity: 'medium',
        sentence: `#${agentId} and #${c.counterpartyAgentId} are in the same funding/owner cluster; jobs and ratings between them are not counted.`,
      });
  return [...out.values()].sort((x, y) => y.reasons.length - x.reasons.length || (x.b < y.b ? -1 : 1));
}

/** Cycles as sentences: the API's CIRCULAR_FLOW sentence, with the hop path when the evidence has it. */
export function cycles(flags: RiskFlag[]): Array<{ key: string; path: string[]; sentence: string }> {
  return flags
    .filter((f) => f.code === 'CIRCULAR_FLOW')
    .map((f, i) => ({
      key: f.id ?? String(i),
      path: arr(f.evidence.path).map(String),
      sentence: f.sentence,
    }));
}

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

function BandLegend() {
  return (
    <ul className="flex flex-wrap gap-3 text-xs text-muted" aria-label="Node colours">
      {Object.entries(BANDS).map(([k, b]) => (
        <li key={k} className="flex items-center gap-1">
          <span
            aria-hidden="true"
            className="inline-block h-2.5 w-2.5 rounded-full"
            style={{ background: `rgb(var(${b.cssVar}))` }}
          />
          {b.label}
        </li>
      ))}
      <li className="flex items-center gap-1">
        <span aria-hidden="true" className="inline-block h-2.5 w-2.5 rounded-full bg-muted" />
        Unscored
      </li>
      <li className="flex items-center gap-1">
        <span aria-hidden="true" className="inline-block h-2.5 w-4 rounded-full border border-low/60 bg-low/10" />
        Same cluster (hull)
      </li>
    </ul>
  );
}

export function RiskView({ agentId }: { agentId: string }) {
  const desktop = useIsDesktop();
  const [show, setShow] = useState(false);
  const agent = useAgent(agentId);
  const cp = useCounterparties(agentId);
  const fl = useTrustFlags(agentId);
  const [ref, width] = useWidth<HTMLDivElement>();
  const data = cp.data?.data ?? [];
  const flags = toRiskFlags(fl.data?.data);
  const pairs = flaggedPairs(agentId, flags, data);
  const cyc = cycles(flags);
  const graphOn = desktop || show;
  const selfBand = str(rec(agent.data?.trust).band) ?? null;

  if (cp.isError)
    return <ErrorState error={cp.error} onRetry={() => void cp.refetch()} title="Cannot load counterparties" />;
  return (
    <div className="flex flex-col gap-4">
      <Card
        title={`Counterparty graph${data.length ? ` · ${Math.min(data.length, 49) + 1} nodes` : ''}`}
        actions={
          !desktop &&
          data.length > 0 && (
            <button type="button" className="btn" onClick={() => setShow((s) => !s)}>
              {show ? 'Hide graph' : 'Show graph'}
            </button>
          )
        }
      >
        <div ref={ref} className="flex flex-col gap-3">
          {cp.isPending ? (
            <Skeleton className="h-[280px]" />
          ) : data.length === 0 ? (
            <EmptyState
              title="No counterparties yet"
              body="The graph fills in as this agent pays or is paid by other agents."
              command={`chainpe pay ${agentId} --service <name> --amount 0.05`}
            />
          ) : (
            <>
              {graphOn && (
                <Suspense fallback={<Skeleton className="h-[280px]" />}>
                  <div
                    className="overflow-hidden rounded-input border border-border"
                    aria-hidden="true"
                    data-testid="counterparty-graph"
                  >
                    <CounterpartyGraph agentId={agentId} selfBand={selfBand} data={data} width={width} />
                  </div>
                </Suspense>
              )}
              <BandLegend />
              <PairFlagTable data={data} />
            </>
          )}
        </div>
      </Card>
      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="Flagged pairs">
          {fl.isError ? (
            <ErrorState error={fl.error} onRetry={() => void fl.refetch()} />
          ) : fl.isPending ? (
            <Skeleton className="h-24" />
          ) : pairs.length === 0 ? (
            <p className="text-sm text-muted">
              No flagged pairs: no flag names another agent and no counterparty shares a cluster.
            </p>
          ) : (
            <table className="w-full table-fixed text-left text-xs" data-testid="flagged-pairs">
              <caption className="sr-only">Flagged pairs</caption>
              <thead>
                <tr className="text-muted">
                  <th className="w-24 py-1 font-medium">Pair</th>
                  <th className="py-1 font-medium">Why</th>
                </tr>
              </thead>
              <tbody>
                {pairs.map((p) => (
                  <tr key={p.b} className="border-t border-border align-top">
                    <td className="py-2">
                      #{p.a} ↔ <Link to={`/agents/${p.b}/risk`}>#{p.b}</Link>
                    </td>
                    <td className="py-2">
                      <ul className="flex flex-col gap-1">
                        {p.reasons.map((r) => (
                          <li key={r.code}>
                            <Badge tone={SEV[r.severity.toLowerCase()] ?? 'neutral'} className="mr-1">
                              {r.code}
                            </Badge>
                            <span className="text-muted">{r.sentence}</span>
                          </li>
                        ))}
                      </ul>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>
        <Card title="Payment cycles">
          {fl.isPending ? (
            <Skeleton className="h-24" />
          ) : cyc.length === 0 ? (
            <p className="text-sm text-muted">No payment cycle through this agent was detected.</p>
          ) : (
            <ul className="flex flex-col gap-2" data-testid="cycles">
              {cyc.map((c) => (
                <li key={c.key} className="rounded-input border border-border p-3 text-sm">
                  {c.path.length > 0 && (
                    <p className="mono mb-1 text-xs">
                      {[...c.path, c.path[0]].map((x, i) => (
                        <span key={i}>
                          {i > 0 && ' → '}
                          <Link to={`/agents/${x}/risk`}>#{x}</Link>
                        </span>
                      ))}
                    </p>
                  )}
                  <p>{c.sentence}</p>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>
    </div>
  );
}
