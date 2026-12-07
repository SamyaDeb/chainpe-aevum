import { Link } from 'react-router-dom';
import { useApprovals } from '../hooks/data.ts';
import { useSession } from '../hooks/useSession.tsx';

export function ApprovalsBell() {
  const s = useSession();
  const a = useApprovals();
  const n = a.data?.data.length ?? 0;
  if (s.status !== 'signed-in') return null;
  return (
    <Link
      to="/approvals"
      className="relative inline-flex h-9 w-9 items-center justify-center rounded-input border border-border-strong bg-surface-2 text-text no-underline hover:bg-surface"
      aria-label={`Approvals: ${n} pending`}
      data-testid="approvals-bell"
    >
      <svg
        width="16"
        height="16"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        aria-hidden="true"
      >
        <path d="M18 8a6 6 0 1 0-12 0c0 7-3 9-3 9h18s-3-2-3-9M13.7 21a2 2 0 0 1-3.4 0" />
      </svg>
      {n > 0 && (
        <span className="mono absolute -right-1.5 -top-1.5 flex h-5 min-w-5 items-center justify-center rounded-full bg-warn px-1 text-xs font-semibold text-on-accent">
          {n}
        </span>
      )}
    </Link>
  );
}
