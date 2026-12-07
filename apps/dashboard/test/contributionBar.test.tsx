import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ContributionBar, allocateTenths, type Contributions } from '../src/components/trust/ContributionBar.tsx';
import { COMPONENTS } from '../src/components/trust/bands.ts';
import { TooltipProvider } from '../src/components/ui/Tooltip.tsx';

const API_EXAMPLE: Contributions = { S: 21.9, F: 13.5, P: 13.7, H: 9.5, D: 9.2, V: 5.0, X: 4.6 }; // score 77
const sum = (r: Record<string, number>) => Object.values(r).reduce((a, b) => a + b, 0);

describe('ContributionBar sums to the score', () => {
  it('API example (raw sum 77.4, score 77)', () => {
    const t = allocateTenths(API_EXAMPLE, 77);
    expect(sum(t)).toBe(770);
    expect(t.S).toBeGreaterThan(t.X);
  });

  it.each([
    [{ S: 10.05, F: 10.05, P: 10.05, H: 10.05, D: 10.05, V: 10.05, X: 10.05 }, 70],
    [{ S: 33.3, F: 33.3, P: 33.3 }, 100],
    [{ S: 30, F: 30, P: 30, H: 10 }, 43], // flag penalties: raw 100, score 43
    [{ S: 1, F: 0, P: 0, H: 0, D: 0, V: 0, X: 0 }, 1],
    [{ S: 12.3, F: null, P: 7.7 }, 20],
    [API_EXAMPLE, 0],
  ] as Array<[Contributions, number]>)('%o → %i', (c, score) => {
    const t = allocateTenths(c, score);
    expect(sum(t)).toBe(sum(t) === 0 && score === 0 ? 0 : score * 10);
    for (const k of COMPONENTS) expect(t[k]).toBeGreaterThanOrEqual(0);
  });

  it('is deterministic for ties', () => {
    const c = { S: 1, F: 1, P: 1 };
    expect(allocateTenths(c, 1)).toEqual(allocateTenths(c, 1));
  });

  it('rendered segments add up to the score', () => {
    const { container } = render(
      <TooltipProvider>
        <ContributionBar contributions={API_EXAMPLE} score={77} />
      </TooltipProvider>,
    );
    const segs = [...container.querySelectorAll<HTMLElement>('[data-component]')];
    expect(segs.length).toBe(7);
    expect(segs.reduce((a, s) => a + parseInt(s.dataset.tenths ?? '0', 10), 0)).toBe(770);
    expect(container.querySelector('[data-testid="contribution-bar"]')).toHaveAttribute('data-score', '77');
  });
});
