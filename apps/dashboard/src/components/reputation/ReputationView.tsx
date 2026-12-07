/**
 * Screen 7 body: counted vs not counted with the reason in words, decay-weighted mean, histogram,
 * per-category bars, the feedback list with provider responses, and the owner's Respond (appendResponse from the owner wallet;
 * the response text is stored content-addressed through POST /evidence first).
 */
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { encodeFunctionData, type Address, type Hex } from 'viem';
import { useAccount } from 'wagmi';
import { reputationRegistryAbi } from '@chainpe-aevum/shared/browser';
import { api } from '../../api/client.ts';
import type { Feedback } from '../../api/generated.ts';
import { useNet } from '../../app/NetworkContext.tsx';
import { useAgent, useFeedback, useReputation } from '../../hooks/data.ts';
import { useSession } from '../../hooks/useSession.tsx';
import { useTx } from '../../hooks/useTx.ts';
import { rejectionSentence } from '../../lib/documents.ts';
import { dateTime } from '../../lib/format.ts';
import { decodeError } from '../../lib/txErrors.ts';
import { arr, int, rec, str } from '../../lib/view.ts';
import { Badge } from '../ui/Badge.tsx';
import { Card } from '../ui/Card.tsx';
import { Dialog } from '../ui/Dialog.tsx';
import { EmptyState } from '../ui/EmptyState.tsx';
import { ErrorState } from '../ui/ErrorState.tsx';
import { Hash } from '../ui/Hash.tsx';
import { Skeleton } from '../ui/Skeleton.tsx';
import { Stat } from '../ui/Stat.tsx';
import { TxProgress } from '../ui/TxProgress.tsx';

export const GIVE_FEEDBACK_COMMAND = 'chainpe reputation give <requestId> <0-100> --comment "what went well"';

export function appendResponseTx(
  registry: Address,
  agentId: string,
  client: string,
  index: string,
  uri: string,
  hash: Hex,
) {
  return {
    to: registry,
    data: encodeFunctionData({
      abi: reputationRegistryAbi,
      functionName: 'appendResponse',
      args: [BigInt(agentId), client as Address, BigInt(index), uri, hash],
    }),
  };
}

function Histogram({ bins }: { bins: number[] }) {
  const max = Math.max(1, ...bins);
  return (
    <div>
      <div
        className="flex h-20 items-end gap-1"
        role="img"
        aria-label={`Counted ratings by value: ${bins.map((b, i) => `${i * 10}–${i * 10 + 9}: ${b}`).join(', ')}`}
      >
        {bins.map((b, i) => (
          <div key={i} className="flex flex-1 flex-col items-center justify-end gap-0.5">
            <div
              className="w-full rounded-sm bg-accent/70"
              style={{ height: `${(b / max) * 100}%`, minHeight: b ? 2 : 0 }}
            />
          </div>
        ))}
      </div>
      <div className="mt-1 flex justify-between text-[11px] text-muted">
        <span>0</span>
        <span>50</span>
        <span>100</span>
      </div>
    </div>
  );
}

function RespondDialog({ agentId, f }: { agentId: string; f: Feedback }) {
  const net = useNet();
  const tx = useTx();
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const registry = net.cfg.contracts.reputationRegistry;
  const submit = async () => {
    setError(null);
    if (!registry) return setError('The reputation registry is not deployed on this network.');
    if (!text.trim()) return setError('Write a response first.');
    try {
      const doc = {
        schema: 'chainpe.response.v1',
        agentId,
        client: f.client,
        feedbackIndex: f.feedbackIndex,
        text: text.trim(),
      };
      const stored = await api.call('uploadEvidence', { body: doc });
      await tx.send(
        'Respond to feedback',
        appendResponseTx(registry, agentId, f.client, f.feedbackIndex, stored.uri, stored.hash as Hex),
        {
          invalidate: [
            ['feedback', agentId],
            ['reputation', agentId],
          ],
        },
      );
    } catch (e) {
      setError(decodeError(e).message);
    }
  };
  return (
    <Dialog
      title={`Respond to feedback #${f.feedbackIndex}`}
      description="Your response is stored content-addressed and appended on-chain (appendResponse). It does not change whether the rating counts."
      onOpenChange={(o) => {
        if (o) {
          tx.reset();
          setText('');
          setError(null);
        }
      }}
      trigger={
        <button type="button" className="btn h-7 px-2 text-xs">
          Respond
        </button>
      }
    >
      <label className="label" htmlFor={`resp-${f.client}-${f.feedbackIndex}`}>
        Response
      </label>
      <textarea
        id={`resp-${f.client}-${f.feedbackIndex}`}
        className="input h-28 py-2"
        maxLength={2000}
        value={text}
        onChange={(e) => setText(e.target.value)}
      />
      {error && (
        <p role="alert" className="mt-2 text-sm text-danger">
          {error}
        </p>
      )}
      <div className="mt-2">
        <TxProgress state={tx.state} />
      </div>
      <div className="mt-3 flex justify-end">
        <button
          type="button"
          className="btn btn-primary"
          disabled={['wallet', 'pending', 'confirming', 'confirmed'].includes(tx.state.step)}
          onClick={() => void submit()}
        >
          Store and send appendResponse
        </button>
      </div>
    </Dialog>
  );
}

function FeedbackItem({ agentId, f, owner }: { agentId: string; f: Feedback; owner: boolean }) {
  const responses = arr(f.responses).map(rec);
  return (
    <li className="rounded-input border border-border p-3" data-testid="feedback-item" data-counted={f.counted}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="mono text-base font-semibold">{f.value}</span>
        {f.counted ? <Badge tone="ok">counted ✓</Badge> : <Badge tone="neutral">not counted</Badge>}
        {f.tag1 && <span className="mono text-xs text-muted">{f.tag1}</span>}
        <span className="ml-auto text-xs text-muted">{dateTime(f.blockTime)}</span>
      </div>
      {!f.counted && (
        <p className="mt-1 text-sm text-muted" data-testid="rejection-reason">
          {rejectionSentence(f.rejectionReason)}.
        </p>
      )}
      <dl className="mt-2 grid grid-cols-[auto,1fr] gap-x-3 gap-y-1 text-xs">
        <dt className="text-muted">Client</dt>
        <dd className="min-w-0">
          <Hash value={f.client} kind="address" />
        </dd>
        {f.requestId && (
          <>
            <dt className="text-muted">Request</dt>
            <dd className="min-w-0">
              <Link to={`/requests/${f.requestId}`} className="mono">
                {f.requestId.slice(0, 10)}…
              </Link>
            </dd>
          </>
        )}
        {f.txHash && (
          <>
            <dt className="text-muted">Tx</dt>
            <dd className="min-w-0">
              <Hash value={f.txHash} kind="tx" />
            </dd>
          </>
        )}
      </dl>
      {responses.length > 0 && (
        <ul className="mt-2 flex flex-col gap-1 border-l-2 border-border pl-3" aria-label="Provider responses">
          {responses.map((r, i) => (
            <li key={i} className="text-xs">
              <span className="text-muted">Response {dateTime(str(r.blockTime))}</span>{' '}
              {str(r.responseUri) && <span className="mono break-all">{str(r.responseUri)}</span>}
            </li>
          ))}
        </ul>
      )}
      {owner && (
        <div className="mt-2 flex justify-end">
          <RespondDialog agentId={agentId} f={f} />
        </div>
      )}
    </li>
  );
}

export function ReputationView({ agentId }: { agentId: string }) {
  const s = useSession();
  const { address } = useAccount();
  const agent = useAgent(agentId);
  const sum = useReputation(agentId);
  const [filter, setFilter] = useState<'all' | 'true' | 'false'>('all');
  const fb = useFeedback(agentId, filter === 'all' ? {} : { counted: filter });
  const owner =
    s.status === 'signed-in' &&
    Boolean(agent.data && address && agent.data.owner.toLowerCase() === address.toLowerCase());

  if (sum.isError)
    return <ErrorState error={sum.error} onRetry={() => void sum.refetch()} title="Cannot load reputation" />;
  if (sum.isPending) return <Skeleton className="h-48" />;
  const r = sum.data;
  const rejected = Object.entries(rec(r.rejected)).filter(([, n]) => (int(n) ?? 0) > 0);
  const byCat = Object.entries(rec(r.byCategory)).map(([k, v]) => ({
    k,
    count: int(rec(v).count) ?? 0,
    mean: rec(v).meanValue,
  }));
  const onchain = rec(r.onchain);
  const notCounted = r.total - r.counted;
  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="Counted" value={String(r.counted)} hint={`of ${r.total} ratings`} />
        <Stat label="Not counted" value={String(notCounted)} hint="see the reasons" />
        <Stat
          label="Decay-weighted mean"
          value={r.meanValue === null || r.meanValue === undefined ? '—' : String(r.meanValue)}
          hint="counted ratings, recent ones weigh more"
        />
        <Stat
          label="On-chain check"
          value={onchain.match === true ? 'matches ✓' : onchain.match === false ? 'differs' : '—'}
          hint="ReputationRegistry.getSummary over counted clients"
        />
      </div>
      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="Counted ratings by value">
          {r.counted ? <Histogram bins={r.histogram} /> : <p className="text-sm text-muted">No counted ratings yet.</p>}
        </Card>
        <Card title="Why ratings were not counted">
          {rejected.length === 0 ? (
            <p className="text-sm text-muted">Every rating counted.</p>
          ) : (
            <ul className="flex flex-col gap-1 text-sm" data-testid="rejected-summary">
              {rejected.map(([code, n]) => (
                <li key={code}>
                  <span className="mono">{String(n)}</span> × {rejectionSentence(code).replace(/^not counted: /, '')}
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>
      {byCat.length > 0 && (
        <Card title="By category (tag1)">
          <ul className="flex flex-col gap-2">
            {byCat.map((c) => (
              <li key={c.k} className="grid grid-cols-[6rem,1fr,3rem] items-center gap-2 text-sm">
                <span className="mono truncate">{c.k}</span>
                <span className="h-2 rounded-full bg-surface-2">
                  <span
                    className="block h-2 rounded-full bg-accent"
                    style={{ width: `${Math.max(0, Math.min(100, typeof c.mean === 'number' ? c.mean : 0))}%` }}
                  />
                </span>
                <span className="mono text-right">{typeof c.mean === 'number' ? c.mean : '—'}</span>
              </li>
            ))}
          </ul>
        </Card>
      )}
      <Card
        title="Feedback"
        actions={
          <select
            className="input h-8 w-auto text-xs"
            aria-label="Filter feedback"
            value={filter}
            onChange={(e) => setFilter(e.target.value as typeof filter)}
          >
            <option value="all">All</option>
            <option value="true">Counted</option>
            <option value="false">Not counted</option>
          </select>
        }
      >
        {fb.isError ? (
          <ErrorState error={fb.error} onRetry={() => void fb.refetch()} />
        ) : fb.isPending ? (
          <Skeleton className="h-24" />
        ) : fb.data.data.length === 0 ? (
          <EmptyState
            title="No feedback yet"
            body="Clients rate an agent after a paid job; only ratings tied to an eligible payment count."
            command={GIVE_FEEDBACK_COMMAND}
          />
        ) : (
          <ul className="flex flex-col gap-2" aria-label="Feedback list">
            {fb.data.data.map((f) => (
              <FeedbackItem key={`${f.client}-${f.feedbackIndex}`} agentId={agentId} f={f} owner={owner} />
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
