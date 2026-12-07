/** Screen 11 — Transaction details, by payment (/tx/:paymentId) or by request (/requests/:requestId). */
import { useParams } from 'react-router-dom';
import { ApiError } from '../api/client.ts';
import type { ConsumerAction, Payment, ServiceRequest } from '../api/generated.ts';
import { useNet } from '../app/NetworkContext.tsx';
import { PaymentTimeline, type TimelineStep } from '../components/payments/PaymentTimeline.tsx';
import { VerifyResult } from '../components/payments/VerifyResult.tsx';
import { amountOf, paymentStatus, refundedOf } from '../components/payments/paymentView.ts';
import { AgentChip } from '../components/ui/AgentChip.tsx';
import { Amount } from '../components/ui/Amount.tsx';
import { Card } from '../components/ui/Card.tsx';
import { EmptyState } from '../components/ui/EmptyState.tsx';
import { ErrorState } from '../components/ui/ErrorState.tsx';
import { FinalityPill } from '../components/ui/FinalityPill.tsx';
import { Hash } from '../components/ui/Hash.tsx';
import { PageHeader } from '../components/ui/PageHeader.tsx';
import { Skeleton } from '../components/ui/Skeleton.tsx';
import { StatusBadge } from '../components/ui/StatusBadge.tsx';
import { usePayment, usePaymentVerify, useRequest, useRequestActions } from '../hooks/data.ts';
import { dateTime, groupInt } from '../lib/format.ts';
import { atomic, rec, str } from '../lib/view.ts';

export function buildTimeline(
  p: Payment | undefined,
  r: ServiceRequest | undefined,
  actions: ConsumerAction[],
  confirmationsNeeded: number,
): TimelineStep[] {
  const steps: TimelineStep[] = [];
  const status = r?.status ?? '';
  steps.push({ key: 'requested', label: 'Requested (quote + signed intent)', state: r || p ? 'done' : 'current' });
  const escrow = (p?.mode ?? r?.mode) === 'escrow';
  steps.push({
    key: 'submitted',
    label: escrow ? 'Funded in escrow (relayer tx)' : 'Paid directly (relayer tx)',
    state: p ? 'done' : 'current',
    at: p?.blockTime ?? null,
    hash: p?.txHash ?? null,
  });
  steps.push({
    key: 'included',
    label: 'Included in a block',
    state: p?.blockNumber ? 'done' : p ? 'current' : 'todo',
    note: p?.blockNumber ? `block ${groupInt(p.blockNumber)}` : undefined,
  });
  const final = p?.finality === 'confirmed' || p?.finality === 'verified';
  steps.push({
    key: 'confirmed',
    label: `Confirmed (${final ? confirmationsNeeded : Math.min(p?.confirmations ?? 0, confirmationsNeeded)}/${confirmationsNeeded})`,
    state: final ? 'done' : p ? 'current' : 'todo',
    note: final
      ? `${groupInt(p?.confirmations ?? confirmationsNeeded)} blocks deep`
      : 'the provider is served only after this step',
  });
  if (escrow) {
    const delivered =
      Boolean(r?.evidence) ||
      ['submitted', 'delivered', 'confirmed', 'released', 'refunded', 'disputed', 'resolved'].includes(status);
    steps.push({
      key: 'work',
      label: 'Work submitted (evidence hash)',
      state: delivered ? 'done' : final ? 'current' : 'todo',
    });
    const es = p?.escrowStatus ?? '';
    const confirmAction = actions.find((a) => a.action === 'confirmEscrow' || a.action === 'disputeEscrow');
    const terminal: Record<string, { label: string; state: TimelineStep['state'] }> = {
      released: { label: 'Released to the provider', state: 'done' },
      refunded: { label: 'Refunded to the payer', state: 'done' },
      disputed: { label: 'Disputed (waiting for the arbiter)', state: 'failed' },
      resolved: { label: 'Dispute resolved', state: 'done' },
    };
    const t = terminal[es];
    steps.push({
      key: 'outcome',
      label: t?.label ?? 'Release, refund or dispute',
      state: t?.state ?? 'todo',
      at: r?.terminalAt ?? null,
      hash: confirmAction?.txHash ?? null,
      note: confirmAction
        ? `${confirmAction.action} relayed · ${confirmAction.status}${confirmAction.lastErrorCode ? ` · ${confirmAction.lastErrorCode}` : ''}`
        : undefined,
    });
  } else {
    const rs = p?.receiptStatus ?? '';
    steps.push({
      key: 'outcome',
      label: rs === 'refunded' ? 'Refunded' : rs === 'partially_refunded' ? 'Partially refunded' : 'Settled',
      state: p ? (rs === 'refunded' || rs === 'partially_refunded' ? 'failed' : final ? 'done' : 'todo') : 'todo',
    });
  }
  steps.push({
    key: 'verified',
    label: 'ZK batch verified (audit only)',
    state: p?.finality === 'verified' ? 'done' : 'todo',
  });
  return steps;
}

function Fields({ rows }: { rows: Array<[string, React.ReactNode]> }) {
  return (
    <dl className="grid grid-cols-1 gap-x-4 gap-y-1.5 text-sm sm:grid-cols-[auto,1fr]">
      {rows.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-muted">{k}</dt>
          <dd className="min-w-0 truncate">{v ?? '—'}</dd>
        </div>
      ))}
    </dl>
  );
}

export default function TxDetails({ kind }: { kind: 'payment' | 'request' }) {
  const params = useParams();
  const net = useNet();
  const paymentParam = kind === 'payment' ? params.paymentId : undefined;
  const requestParam = kind === 'request' ? params.requestId : undefined;
  const pay1 = usePayment(paymentParam);
  const req1 = useRequest(requestParam);
  const requestId = requestParam ?? pay1.data?.requestId;
  const paymentId = paymentParam ?? str(req1.data?.paymentId);
  const pay = usePayment(kind === 'request' ? paymentId : undefined);
  const req = useRequest(kind === 'payment' ? requestId : undefined);
  const p = kind === 'payment' ? pay1.data : pay.data;
  const r = kind === 'request' ? req1.data : req.data;
  const verify = usePaymentVerify(p ? p.paymentId : undefined);
  const actions = useRequestActions(requestId, Boolean(r?.viaPolicy));

  const head = kind === 'payment' ? pay1 : req1;
  if (head.isError) {
    if (head.error instanceof ApiError && head.error.status === 404)
      return (
        <EmptyState
          title="Not found"
          body={`${head.error.message}. It may not be indexed yet; the indexer follows the chain a few blocks behind.`}
        />
      );
    return <ErrorState error={head.error} onRetry={() => void head.refetch()} />;
  }
  if (head.isPending)
    return (
      <div className="grid gap-4 lg:grid-cols-2">
        <Skeleton className="h-72" />
        <Skeleton className="h-72" />
      </div>
    );

  const steps = buildTimeline(p, r, actions.data?.data ?? [], net.cfg.confirmations);
  const deadlines = rec(r?.deadlines);
  const ev = rec(r?.evidence);
  const status = p ? paymentStatus(p) : (r?.status ?? null);

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title={kind === 'payment' ? 'Payment' : 'Request'}
        subtitle={<Hash value={(kind === 'payment' ? paymentParam : requestParam) ?? ''} kind="bytes32" />}
        actions={
          <div className="flex items-center gap-2">
            <StatusBadge status={status} />
            {p && <FinalityPill finality={p.finality} confirmations={p.confirmations} />}
          </div>
        }
      />
      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="Timeline">
          <PaymentTimeline steps={steps} />
        </Card>
        <Card title="Intent">
          {p ? (
            <Fields
              rows={[
                ['Amount', <Amount key="a" atomic={amountOf(p)} />],
                ['Refunded', <Amount key="r" atomic={refundedOf(p)} />],
                ['Mode', p.mode],
                ['Payer agent', p.payerAgentId ? <AgentChip agentId={p.payerAgentId} /> : '—'],
                ['Payee agent', p.payeeAgentId ? <AgentChip agentId={p.payeeAgentId} /> : '—'],
                ['Payer', <Hash key="payer" value={p.payer} kind="address" />],
                ['Pay to', p.payTo ? <Hash value={p.payTo} kind="address" /> : '—'],
                ['Service', p.serviceId ? <Hash value={p.serviceId} kind="bytes32" /> : '—'],
                ['Request', <Hash key="req" value={p.requestId} kind="bytes32" />],
                ['Token', p.token ? <Hash value={p.token} kind="address" /> : '—'],
                ['Relayer', p.relayer ? <Hash value={p.relayer} kind="address" /> : '—'],
                ['Block', p.blockNumber ? groupInt(p.blockNumber) : '—'],
                ['Time', dateTime(p.blockTime)],
              ]}
            />
          ) : (
            <p className="text-sm text-muted">
              No on-chain payment for this request yet (status: {r?.status ?? 'unknown'}).
            </p>
          )}
        </Card>
      </div>
      <div className="grid gap-4 lg:grid-cols-2">
        <Card
          title="On-chain verification"
          actions={
            <button
              type="button"
              className="btn h-7 text-xs"
              onClick={() => void verify.refetch()}
              disabled={!p || verify.isFetching}
            >
              Re-check
            </button>
          }
        >
          {!p ? (
            <p className="text-sm text-muted">Nothing to verify yet.</p>
          ) : verify.isError ? (
            <ErrorState error={verify.error} onRetry={() => void verify.refetch()} title="Verification failed" />
          ) : verify.isPending ? (
            <Skeleton className="h-40" />
          ) : (
            <VerifyResult result={{ match: verify.data.match, fields: rec(verify.data.fields) }} />
          )}
        </Card>
        <Card title="Request, evidence and deadlines">
          {r ? (
            <Fields
              rows={[
                ['Status', <StatusBadge key="s" status={r.status} />],
                ['Via policy', r.viaPolicy ? 'yes (PaymentPolicy vault)' : 'no'],
                ['Session key', r.sessionKey ? <Hash value={r.sessionKey} kind="address" /> : '—'],
                ['Input hash', r.inputHash ? <Hash value={r.inputHash} kind="bytes32" /> : '—'],
                ['Evidence', str(ev.hash) ? <Hash value={str(ev.hash)!} kind="bytes32" /> : 'none yet'],
                ['Evidence level', str(ev.level) ?? '—'],
                ['Completion by', dateTime(str(deadlines.completion))],
                ['Review until', dateTime(str(deadlines.review))],
                ['Dispute until', dateTime(str(deadlines.dispute))],
                ['Outcome', r.outcome ?? '—'],
                [
                  'Payer share',
                  r.payerShareBps !== null && r.payerShareBps !== undefined ? `${r.payerShareBps / 100} %` : '—',
                ],
                ['Amount (request)', <Amount key="ra" atomic={atomic(r.amountAtomic)} />],
              ]}
            />
          ) : req.isPending || req1.isPending ? (
            <Skeleton className="h-40" />
          ) : (
            <p className="text-sm text-muted">The request is not indexed.</p>
          )}
        </Card>
      </div>
    </div>
  );
}
