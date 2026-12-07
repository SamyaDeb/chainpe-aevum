/** /payments/{id}/verify compare() — one test per mismatch field, plus "unknown on chain". */
import { describe, expect, it } from 'vitest';
import { compare, VERIFY_FIELDS, type PaymentFacts } from '../src/domain/receipts.ts';
import { acceptedModes, chooseMode, quote } from '../src/domain/quotes.ts';

const facts: PaymentFacts = {
  requestId: '0x' + '11'.repeat(32),
  serviceId: '0x' + '22'.repeat(32),
  payer: '0x' + 'aa'.repeat(20),
  payTo: '0x' + 'bb'.repeat(20),
  amount: '500000',
  payerAgentId: '3',
  payeeAgentId: '7',
  status: 'settled',
  refunded: '0',
};

describe('compare', () => {
  it('matches identical facts (case-insensitive hex)', () => {
    expect(compare(facts, { ...facts, payer: facts.payer.toUpperCase().replace('0X', '0x') }).match).toBe(true);
  });
  it.each(VERIFY_FIELDS)('detects a mismatch in %s', (f) => {
    const chain = {
      ...facts,
      [f]:
        f === 'status'
          ? 'refunded'
          : f.endsWith('Id') && f !== 'requestId' && f !== 'serviceId'
            ? '99'
            : /^0x/.test(facts[f])
              ? '0x' + 'ee'.repeat((facts[f].length - 2) / 2)
              : '1',
    };
    const r = compare(facts, chain);
    expect(r.match).toBe(false);
    expect(
      Object.entries(r.fields)
        .filter(([, v]) => !v.ok)
        .map(([k]) => k),
    ).toEqual([f]);
  });
  it('unknown on chain → no match, every field not ok', () => {
    const r = compare(facts, null);
    expect(r.match).toBe(false);
    expect(Object.values(r.fields).every((x) => !x.ok && x.chain === null)).toBe(true);
  });
});

describe('quotes', () => {
  const svc = {
    service_id: '0x',
    agent_id: '7',
    pay_to: '0x',
    price_atomic: '5',
    modes: 3,
    active: true,
    completion_window_s: 60,
    review_window_s: 60,
    required_validator: null,
    endpoint: 'x',
  };
  it('escrow by default, explicit modes must be accepted, paused services refused', () => {
    expect(acceptedModes(3)).toEqual(['escrow', 'direct']);
    expect(chooseMode(3)).toBe('escrow');
    expect(chooseMode(1)).toBe('direct');
    expect(() => chooseMode(1, 'escrow')).toThrow('does not accept escrow');
    expect(() => chooseMode(0)).toThrow();
    expect(() => quote({ ...svc, active: false })).toThrow('paused');
    expect(quote(svc, 'direct').mode).toBe('direct');
  });
});
