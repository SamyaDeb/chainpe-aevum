import { describe, expect, it } from 'vitest';
import { checkPinned, composeImages, forgeDeps, missingFromProvenance, workflowActions } from '../provenance-check.ts';

describe('dependency pinning', () => {
  it('accepts exact versions and skips workspace packages', () => {
    const r = checkPinned(
      'p.json',
      { dependencies: { viem: '2.0.0', '@chainpe-aevum/shared': '0.0.0' } },
      new Set(['@chainpe-aevum/shared']),
    );
    expect(r).toEqual({ errors: [], deps: ['viem'] });
  });

  it.each(['^1.0.0', '~1.0.0', '*', 'latest', '>=1', '1.x', 'github:a/b'])('rejects %s', (v) => {
    expect(checkPinned('p.json', { devDependencies: { x: v } }, new Set()).errors).toHaveLength(1);
  });

  it('reports dependencies missing', () => {
    expect(missingFromProvenance('| `vitest` | …', ['`vitest`', '`viem`'])).toEqual(['`viem`']);
  });
});

describe('parsers', () => {
  it('reads compose images, workflow actions and forge deps', () => {
    expect(composeImages("services:\n  a:\n    image: 'postgres:16@sha256:ab'\n  b:\n    image: x:1 # c")).toEqual([
      'postgres:16@sha256:ab',
      'x:1',
    ]);
    expect(workflowActions('steps:\n  - uses: actions/checkout@abc # v7\n  - uses: ./local\n    with: {}')).toEqual([
      'actions/checkout@abc',
    ]);
    const sha = 'f'.repeat(40);
    expect(forgeDeps(`DEPS=(\n  "forge-std|https://x|v1.0.0|${sha}"\n)`)).toEqual([
      { name: 'forge-std', tag: 'v1.0.0', commit: sha },
    ]);
  });
});
