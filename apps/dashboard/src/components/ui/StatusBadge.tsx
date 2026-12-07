/** StatusBadge: intent_status | request_status | escrow_status | receipt_status → tone + words. */
import { Badge, type Tone } from './Badge.tsx';

export const STATUS_MAP: Record<string, { tone: Tone; label: string }> = {
  // intent_status
  created: { tone: 'neutral', label: 'Created' },
  awaiting_approval: { tone: 'warn', label: 'Awaiting approval' },
  signed: { tone: 'info', label: 'Signed' },
  submitted: { tone: 'info', label: 'Submitted' },
  included: { tone: 'info', label: 'Included' },
  confirmed: { tone: 'ok', label: 'Confirmed' },
  failed: { tone: 'danger', label: 'Failed' },
  expired: { tone: 'neutral', label: 'Expired' },
  cancelled: { tone: 'neutral', label: 'Cancelled' },
  // request_status (also: submitted, confirmed, expired above)
  quoted: { tone: 'neutral', label: 'Quoted' },
  paying: { tone: 'info', label: 'Paying' },
  funded: { tone: 'info', label: 'Funded' },
  paid: { tone: 'ok', label: 'Paid' },
  in_progress: { tone: 'info', label: 'In progress' },
  delivered: { tone: 'info', label: 'Delivered' },
  released: { tone: 'ok', label: 'Released' },
  refunded: { tone: 'warn', label: 'Refunded' },
  disputed: { tone: 'danger', label: 'Disputed' },
  resolved: { tone: 'neutral', label: 'Resolved' },
  // receipt_status
  settled: { tone: 'ok', label: 'Settled' },
  partially_refunded: { tone: 'warn', label: 'Partially refunded' },
};

export function statusInfo(status: string | null | undefined): { tone: Tone; label: string } {
  if (!status) return { tone: 'neutral', label: 'Unknown' };
  return STATUS_MAP[status] ?? { tone: 'neutral', label: status.replace(/_/g, ' ') };
}

export function StatusBadge({ status }: { status: string | null | undefined }) {
  const s = statusInfo(status);
  return (
    <span data-status={status ?? ''}>
      <Badge tone={s.tone}>{s.label}</Badge>
    </span>
  );
}
