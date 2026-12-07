import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { Amount } from '../src/components/ui/Amount.tsx';
import { AmountInput } from '../src/components/ui/AmountInput.tsx';
import { exactDecimal, formatAmount, parseAmountInput, percentOf } from '../src/lib/amount.ts';

describe('formatAmount (bigint → text, no floats)', () => {
  it.each([
    [500_000n, 'table', '0.500000 tUSD8'],
    [500_000n, 'prose', '0.5 tUSD8'],
    [1n, 'table', '0.000001 tUSD8'],
    [1n, 'prose', '0.000001 tUSD8'],
    [0n, 'prose', '0 tUSD8'],
    [1_234_567_890_123n, 'table', '1,234,567.890123 tUSD8'],
    [1_000_000n, 'prose', '1 tUSD8'],
    // beyond 2^53: exact, which a float could not be
    [9_007_199_254_740_993n, 'table', '9,007,199,254.740993 tUSD8'],
  ] as const)('%s (%s) → %s', (atomic, precision, out) => {
    expect(formatAmount(atomic, { precision })).toBe(out);
  });

  it('exactDecimal keeps every decimal (CSV)', () => {
    expect(exactDecimal(500_000n)).toBe('0.500000');
    expect(exactDecimal(123_456_789n)).toBe('123.456789');
    expect(exactDecimal(0n)).toBe('0.000000');
  });

  it('percentOf uses bigint division and clamps', () => {
    expect(percentOf(4_800_000n, 5_000_000n)).toBe(96);
    expect(percentOf(1n, 0n)).toBe(0);
    expect(percentOf(7n, 5n)).toBe(100);
  });
});

describe('<Amount>', () => {
  it('renders monospace text from bigint and keeps the atomic value', () => {
    render(<Amount atomic={1_500_000n} />);
    const el = screen.getByText('1.500000 tUSD8');
    expect(el).toHaveClass('mono');
    expect(el).toHaveAttribute('data-atomic', '1500000');
  });
  it('prose precision and custom symbol', () => {
    render(<Amount atomic={1_500_000n} precision="prose" symbol="USD" />);
    expect(screen.getByText('1.5 USD')).toBeInTheDocument();
  });
  it('shows a dash for a missing amount', () => {
    render(<Amount atomic={null} />);
    expect(screen.getByText('—')).toBeInTheDocument();
  });
});

describe('parseAmountInput / <AmountInput> (^\\d+(\\.\\d{1,6})?$ → bigint)', () => {
  it.each([
    ['0.5', 500_000n],
    ['1', 1_000_000n],
    ['0.000001', 1n],
    ['123456.123456', 123_456_123_456n],
    [' 2 ', 2_000_000n],
  ])('accepts %j', (text, atomic) => {
    expect(parseAmountInput(text)).toEqual({ ok: true, atomic });
  });

  it.each(['', '.5', '1.', '1.1234567', '-1', '1e6', '1,5', '0x10', 'abc', '١'])('rejects %j', (text) => {
    expect(parseAmountInput(text).ok).toBe(false);
  });

  it('emits bigint while valid and null while invalid', () => {
    const onChange = vi.fn();
    render(<AmountInput label="Amount" onChange={onChange} />);
    const input = screen.getByLabelText('Amount');
    fireEvent.change(input, { target: { value: '0.25' } });
    expect(onChange).toHaveBeenLastCalledWith(250_000n);
    fireEvent.change(input, { target: { value: '0.1234567' } });
    expect(onChange).toHaveBeenLastCalledWith(null);
    expect(screen.getByRole('alert')).toHaveTextContent('At most 6 decimals.');
    fireEvent.change(input, { target: { value: '1.5' } });
    expect(onChange).toHaveBeenLastCalledWith(1_500_000n);
    expect(typeof onChange.mock.lastCall?.[0]).toBe('bigint');
  });

  it('respects max (atomic)', () => {
    const onChange = vi.fn();
    render(<AmountInput label="Withdraw" onChange={onChange} max={1_000_000n} />);
    fireEvent.change(screen.getByLabelText('Withdraw'), { target: { value: '1.000001' } });
    expect(onChange).toHaveBeenLastCalledWith(null);
    expect(screen.getByRole('alert')).toHaveTextContent('More than the available amount.');
  });
});
