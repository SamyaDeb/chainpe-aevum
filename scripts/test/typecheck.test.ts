import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { hasTypeScript, workspaceDirs } from '../typecheck.ts';

const root = mkdtempSync(join(tmpdir(), 'typecheck-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const put = (p: string, s = '{}') => {
  mkdirSync(join(root, p, '..'), { recursive: true });
  writeFileSync(join(root, p), s);
};

describe('typecheck helpers (M0 review fix A2)', () => {
  it('finds workspaces and TypeScript files, ignoring node_modules and .d.ts', () => {
    put('packages/a/package.json');
    put('packages/a/src/x.ts', 'export {}');
    put('packages/b/package.json');
    put('packages/b/node_modules/dep/index.ts', 'export {}');
    put('packages/b/types.d.ts', 'export {}');
    put('packages/not-a-workspace/readme.md', '');
    put('contracts/package.json');
    const dirs = workspaceDirs(root, ['packages/*', 'contracts', 'missing/*']).map((d) => relative(root, d));
    expect(dirs).toEqual(['packages/a', 'packages/b', 'contracts']);
    expect(hasTypeScript(join(root, 'packages/a'))).toBe(true);
    expect(hasTypeScript(join(root, 'packages/b'))).toBe(false);
  });
});
