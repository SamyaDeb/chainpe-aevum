/**
 * Owner approval. The OwnerApproval typed data is built with packages/shared
 * `ownerApprovalTypedData` (never by hand) and compared field by field with the API's copy before the wallet is asked to sign.
 */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import type { Address, Hex } from 'viem';
import { useAccount, useSignTypedData } from 'wagmi';
import { ownerApprovalTypedData } from '@chainpe-aevum/shared/browser';
import { api } from '../../api/client.ts';
import type { Approval } from '../../api/generated.ts';
import { useNet } from '../../app/NetworkContext.tsx';
import type { DashboardNetwork } from '../../lib/network.ts';
import { useRequireChain } from '../../hooks/useRequireChain.ts';
import { useSession } from '../../hooks/useSession.tsx';
import { duration } from '../../lib/format.ts';
import { decodeError } from '../../lib/txErrors.ts';
import { atomic, int, rec, str } from '../../lib/view.ts';
import { PolicyImpact } from '../trust/PolicyImpact.tsx';
import { AgentChip } from '../ui/AgentChip.tsx';
import { Amount } from '../ui/Amount.tsx';
import { Badge } from '../ui/Badge.tsx';
import { Hash } from '../ui/Hash.tsx';
import { useToast } from '../ui/Toast.tsx';
import { bandFor } from '../trust/bands.ts';

export type BuiltApproval = { error: string } | { typedData: ReturnType<typeof ownerApprovalTypedData> };

/** Our OwnerApproval for this approval, or the reason it does not match the API's typed data. */
export function buildOwnerApproval(net: DashboardNetwork, a: Approval, owner: Address): BuiltApproval {
  const policy = net.cfg.contracts.paymentPolicy;
  if (!policy) return { error: 'PaymentPolicy is not deployed on this network.' };
  const api = a.typedData.ownerApproval;
  const m = rec(api.message);
  const d = rec(api.domain);
  const deadline = str(m.deadline);
  if (!deadline || !/^\d+$/.test(deadline)) return { error: 'The approval has no deadline.' };
  const ours = ownerApprovalTypedData(
    { chainId: net.cfg.chainId, paymentPolicy: policy },
    { owner, sessionKey: a.sessionKey as Address, intentHash: a.paymentId as Hex, deadline: BigInt(deadline) },
  );
  const same = (x: unknown, y: unknown) => String(x).toLowerCase() === String(y).toLowerCase();
  const diffs = [
    ['domain.name', d.name, ours.domain.name],
    ['domain.version', d.version, ours.domain.version],
    ['domain.chainId', d.chainId, ours.domain.chainId],
    ['domain.verifyingContract', d.verifyingContract, ours.domain.verifyingContract],
    ['primaryType', api.primaryType, ours.primaryType],
    ['owner', m.owner, owner],
    ['sessionKey', m.sessionKey, a.sessionKey],
    ['intentHash', m.intentHash, a.paymentId],
  ]
    .filter(([, x, y]) => !same(x, y))
    .map(([k]) => k as string);
  if (diffs.length)
    return {
      error: `The API's approval data differs from what this dashboard computes (${diffs.join(', ')}). Not signing.`,
    };
  return { typedData: ours };
}

function useCountdown(iso: string | undefined) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  if (!iso) return null;
  return Math.max(0, Math.floor((Date.parse(iso) - now) / 1000));
}

export function ApprovalCard({ a, invalidate }: { a: Approval; invalidate: readonly unknown[] }) {
  const net = useNet();
  const s = useSession();
  const gate = useRequireChain();
  const { address } = useAccount();
  const { signTypedDataAsync } = useSignTypedData();
  const qc = useQueryClient();
  const toast = useToast();
  const left = useCountdown(a.validBefore);
  const trust = rec(a.trust);
  const score = int(trust.score);
  const confidence = int(trust.confidence);
  const expired = left === 0;

  const approve = useMutation({
    mutationFn: async () => {
      if (!address) throw new Error('Connect your owner wallet.');
      const built = buildOwnerApproval(net, a, address);
      if ('error' in built) throw new Error(built.error);
      const ownerSignature = await signTypedDataAsync(built.typedData);
      return api.call('authorizeIntent', { params: { intentId: a.intentId }, body: { ownerSignature } });
    },
    onSuccess: async (r) => {
      toast.show({
        tone: 'ok',
        title: 'Approved',
        body:
          r.status === 'signed'
            ? 'The relayer submits the payment now. It shows as paid only once it is confirmed on chain.'
            : `Intent status: ${r.status}.`,
      });
      await qc.invalidateQueries({ queryKey: invalidate as unknown[] });
    },
    onError: (e) => toast.show({ tone: 'danger', title: 'Approval failed', body: decodeError(e).message }),
  });
  const reject = useMutation({
    mutationFn: () => api.call('cancelIntent', { params: { intentId: a.intentId } }),
    onSuccess: async () => {
      toast.show({ tone: 'ok', title: 'Rejected', body: 'The payment intent was cancelled; nothing was paid.' });
      await qc.invalidateQueries({ queryKey: invalidate as unknown[] });
    },
    onError: (e) => toast.show({ tone: 'danger', title: 'Reject failed', body: decodeError(e).message }),
  });
  const blocked = !gate.ok || s.mismatch || expired;
  return (
    <li
      className="rounded-card border border-border bg-surface p-4"
      data-testid="approval-card"
      data-intent-id={a.intentId}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="text-xl">
            <Amount atomic={atomic(a.amountAtomic)} precision="prose" />
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-2 text-sm">
            to{' '}
            <AgentChip
              agentId={a.payeeAgentId}
              name={a.payeeName ?? null}
              score={score ?? null}
              band={score !== undefined ? bandFor(score) : null}
            />
            {a.mode && <Badge tone="info">{a.mode}</Badge>}
          </div>
        </div>
        <div className={`mono text-sm ${left !== null && left < 120 ? 'text-warn' : 'text-muted'}`} aria-live="off">
          {left === null ? '' : expired ? 'expired' : `expires in ${duration(left)}`}
        </div>
      </div>
      <div className="mt-3 rounded-input bg-bg p-3 text-sm">
        <div className="mb-1 text-xs uppercase tracking-wide text-muted">
          Trust: score <span className="mono text-text">{score ?? '—'}</span> · confidence{' '}
          <span className="mono text-text">{confidence ?? '—'}</span>
        </div>
        {score !== undefined && confidence !== undefined && <PolicyImpact score={score} confidence={confidence} />}
      </div>
      <div className="mt-2 flex flex-wrap gap-x-4 text-xs text-muted">
        <span>
          session <Hash value={a.sessionKey} kind="address" />
        </span>
        <span>
          intent <Hash value={a.paymentId} kind="bytes32" />
        </span>
      </div>
      <div className="mt-3 flex flex-wrap justify-end gap-2">
        {!gate.ok && <span className="self-center text-xs text-warn">{gate.message}</span>}
        <button
          type="button"
          className="btn"
          disabled={reject.isPending || approve.isPending || s.mismatch}
          onClick={() => reject.mutate()}
        >
          {reject.isPending ? 'Rejecting…' : 'Reject'}
        </button>
        <button
          type="button"
          className="btn btn-primary"
          disabled={blocked || approve.isPending || reject.isPending}
          onClick={() => approve.mutate()}
        >
          {approve.isPending ? 'Sign in your wallet…' : 'Approve'}
        </button>
      </div>
    </li>
  );
}
