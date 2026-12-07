/** Approvals (screen 10, /approvals): intents in awaiting_approval for this owner. */
import { ApprovalCard } from '../components/policy/ApprovalCard.tsx';
import { EmptyState } from '../components/ui/EmptyState.tsx';
import { ErrorState } from '../components/ui/ErrorState.tsx';
import { PageHeader } from '../components/ui/PageHeader.tsx';
import { Skeleton } from '../components/ui/Skeleton.tsx';
import { useApprovals } from '../hooks/data.ts';
import { useSession } from '../hooks/useSession.tsx';

export default function Approvals() {
  const s = useSession();
  const q = useApprovals();
  const key = ['owner', s.address, 'approvals'] as const;
  if (s.status === 'signed-out')
    return (
      <div>
        <PageHeader title="Approvals" />
        <EmptyState
          title="Sign in to see pending approvals"
          body="Payments your policy routes to you for a decision appear here."
        />
      </div>
    );
  return (
    <div>
      <PageHeader
        title="Approvals"
        subtitle="Payments your policy holds for your signature (EIP-712 OwnerApproval). Approving signs; it does not send a transaction."
      />
      {q.isError ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} title="Cannot load approvals" />
      ) : q.isPending ? (
        <Skeleton className="h-48" />
      ) : q.data.data.length === 0 ? (
        <EmptyState
          title="Nothing to approve"
          body="When a payment needs you (low trust, low confidence, or above your threshold), it waits here until it expires."
          command="chainpe policy approve <intentId>"
        />
      ) : (
        <ul className="grid gap-3 lg:grid-cols-2">
          {q.data.data.map((a) => (
            <ApprovalCard key={a.intentId} a={a} invalidate={key} />
          ))}
        </ul>
      )}
    </div>
  );
}
