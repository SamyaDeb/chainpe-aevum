import { describe, expect, it } from 'vitest';
import { ChainPeError } from '../src/errors.ts';
import { amountPattern, fromAtomic, toAtomic } from '../src/money.ts';

const code = (f: () => unknown): string => {
  try {
    f();
  } catch (e) {
    return e instanceof ChainPeError ? e.code : 'not-a-ChainPeError';
  }
  return 'no-throw';
};

describe('toAtomic', () => {
  it.each([
    ['0', 0n],
    ['1', 1_000_000n],
    ['0.5', 500_000n],
    ['0.05', 50_000n],
    ['0.000001', 1n],
    ['1.234567', 1_234_567n],
    ['007', 7_000_000n],
    ['3217400', 3_217_400_000_000n],
  ])('%s → %s', (s, v) => expect(toAtomic(s)).toBe(v));

  it.each(['1e3', '-1', ' 1', '1 ', '1,5', '', '.5', '1.', '+1', '0x10', 'NaN', 'Infinity', '1.2.3', '١'])(
    'rejects %j as VALIDATION_ERROR',
    (s) => expect(code(() => toAtomic(s))).toBe('VALIDATION_ERROR'),
  );

  it.each(['0.1234567', '1.0000000', '0.00000001'])('rejects %s as AMOUNT_PRECISION', (s) =>
    expect(code(() => toAtomic(s))).toBe('AMOUNT_PRECISION'),
  );

  it('rejects non-strings', () => {
    expect(code(() => toAtomic(0.5 as unknown as string))).toBe('VALIDATION_ERROR');
    expect(code(() => toAtomic(5n as unknown as string))).toBe('VALIDATION_ERROR');
  });

  it('rejects values above uint256 and accepts the maximum', () => {
    const max = (1n << 256n) - 1n;
    expect(toAtomic(max.toString(), 0)).toBe(max);
    expect(code(() => toAtomic((max + 1n).toString(), 0))).toBe('VALIDATION_ERROR');
  });

  it('supports other decimals (0 and 18)', () => {
    expect(toAtomic('12', 0)).toBe(12n);
    expect(code(() => toAtomic('1.5', 0))).toBe('AMOUNT_PRECISION');
    expect(toAtomic('1.5', 18)).toBe(1_500_000_000_000_000_000n);
    expect(code(() => toAtomic('1', -1))).toBe('VALIDATION_ERROR');
    expect(code(() => toAtomic('1', 1.5))).toBe('VALIDATION_ERROR');
    expect(code(() => toAtomic('1', 78))).toBe('VALIDATION_ERROR');
  });

  it('uses the strict spec regex for 6 decimals', () => {
    expect(amountPattern().source).toBe('^\\d+(\\.\\d{1,6})?$');
    expect(amountPattern(0).source).toBe('^\\d+$');
  });
});

describe('fromAtomic', () => {
  it.each([
    [0n, '0'],
    [1n, '0.000001'],
    [500_000n, '0.5'],
    [1_000_000n, '1'],
    [1_234_567n, '1.234567'],
    [10_000_000n, '10'],
    [10_500_000n, '10.5'],
  ])('%s → %s', (v, s) => expect(fromAtomic(v)).toBe(s));

  it('rejects negatives, non-bigints and values above uint256', () => {
    expect(code(() => fromAtomic(-1n))).toBe('VALIDATION_ERROR');
    expect(code(() => fromAtomic(1 as unknown as bigint))).toBe('VALIDATION_ERROR');
    expect(code(() => fromAtomic(1n << 256n))).toBe('VALIDATION_ERROR');
  });

  it('formats with 0 decimals', () => {
    expect(fromAtomic(42n, 0)).toBe('42');
  });

  it('round-trips', () => {
    const values = [0n, 1n, 9n, 10n, 99n, 100_000n, 999_999n, 1_000_001n, 123_456_789_012n, (1n << 255n) + 7n];
    for (const v of values) expect(toAtomic(fromAtomic(v))).toBe(v);
    for (const s of ['0', '0.1', '0.000001', '1', '1.5', '999999.999999']) expect(fromAtomic(toAtomic(s))).toBe(s);
  });

  it('round-trips pseudo-random values (fixed seed)', () => {
    let x = 0x2545f4914f6cdd1dn;
    for (let i = 0; i < 500; i++) {
      x = (x * 6364136223846793005n + 1442695040888963407n) & ((1n << 64n) - 1n);
      expect(toAtomic(fromAtomic(x))).toBe(x);
    }
  });
});
