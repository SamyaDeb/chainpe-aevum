import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { StatusBadge, statusInfo } from '../src/components/ui/StatusBadge.tsx';

// enums from packages/db/src/schema.ts (intent_status, request_status, escrow_status, receipt_status)
const INTENT = [
  'created',
  'awaiting_approval',
  'signed',
  'submitted',
  'included',
  'confirmed',
  'failed',
  'expired',
  'cancelled',
];
const REQUEST = [
  'quoted',
  'paying',
  'funded',
  'paid',
  'in_progress',
  'submitted',
  'delivered',
  'confirmed',
  'released',
  'refunded',
  'disputed',
  'resolved',
  'expired',
];
const ESCROW = ['funded', 'submitted', 'released', 'refunded', 'disputed', 'resolved'];
const RECEIPT = ['settled', 'partially_refunded', 'refunded'];

describe('StatusBadge mapping', () => {
  it.each([...new Set([...INTENT, ...REQUEST, ...ESCROW, ...RECEIPT])])('%s has an explicit label', (s) => {
    const info = statusInfo(s);
    expect(info.label).not.toBe(s.replace(/_/g, ' ')); // not the fallback
    expect(info.label.length).toBeGreaterThan(2);
  });

  it('tones carry meaning (colour is never the only signal: the label is text)', () => {
    expect(statusInfo('released').tone).toBe('ok');
    expect(statusInfo('settled').tone).toBe('ok');
    expect(statusInfo('confirmed').tone).toBe('ok');
    expect(statusInfo('failed').tone).toBe('danger');
    expect(statusInfo('disputed').tone).toBe('danger');
    expect(statusInfo('awaiting_approval').tone).toBe('warn');
    expect(statusInfo('refunded').tone).toBe('warn');
    expect(statusInfo('submitted').tone).toBe('info');
    expect(statusInfo('created').tone).toBe('neutral');
  });

  it('falls back to readable words for an unknown status, "Unknown" for none', () => {
    expect(statusInfo('some_new_state')).toEqual({ tone: 'neutral', label: 'some new state' });
    expect(statusInfo(null).label).toBe('Unknown');
  });

  it('renders the label', () => {
    render(<StatusBadge status="awaiting_approval" />);
    expect(screen.getByText('Awaiting approval')).toBeInTheDocument();
  });
});
