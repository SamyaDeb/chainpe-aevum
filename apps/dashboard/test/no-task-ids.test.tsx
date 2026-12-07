/** user-facing screens never show internal task ids or roadmap notes. */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import NotFound from '../src/screens/NotFound.tsx';

const TASK_ID = /\bT-\d{3}\b/;
const SRC = join(__dirname, '..', 'src');

function tsxFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) return tsxFiles(p);
    return p.endsWith('.tsx') ? [p] : [];
  });
}

/** Source without comments (`//…`, `/* … *\/`, JSX `{/* … *\/}`), so only rendered strings and code remain. */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
}

describe('no internal task ids in the UI', () => {
  it('NotFound renders a plain message and a link home', () => {
    render(
      <MemoryRouter>
        <NotFound />
      </MemoryRouter>,
    );
    expect(screen.getByText('Page not found')).toBeTruthy();
    expect(screen.getByRole('link').getAttribute('href')).toBe('/');
    expect(document.body.textContent ?? '').not.toMatch(TASK_ID);
  });

  it('no screen or component source contains a task id outside comments', () => {
    const hits = tsxFiles(join(SRC, 'screens'))
      .concat(tsxFiles(join(SRC, 'components')))
      .flatMap((f) =>
        stripComments(readFileSync(f, 'utf8'))
          .split('\n')
          .map((line, i) => ({ f, i, line }))
          .filter((x) => TASK_ID.test(x.line))
          .map((x) => `${x.f.slice(SRC.length + 1)}: ${x.line.trim()}`),
      );
    expect(hits).toEqual([]);
  });
});
