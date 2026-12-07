/**
 * Type-check the whole monorepo (M0 review fix A2).
 *
 * Runs `tsc --noEmit -p <dir>` for the root (scripts/) and for every npm workspace that contains TypeScript.
 * Fails when a workspace has .ts/.tsx files but no tsconfig.json, so new code can never escape the type check.
 *
 * Usage: tsx scripts/typecheck.ts
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SKIP = new Set(['node_modules', 'dist', 'build', 'coverage', 'lib', 'out', 'cache', 'broadcast']);

/** True when `dir` (recursively, outside build/dependency folders) holds a .ts/.tsx/.mts file. */
export function hasTypeScript(dir: string): boolean {
  for (const entry of readdirSync(dir)) {
    if (SKIP.has(entry) || entry.startsWith('.')) continue;
    const p = join(dir, entry);
    const st = statSync(p);
    if (st.isDirectory() ? hasTypeScript(p) : /\.(m?ts|tsx)$/.test(entry) && !entry.endsWith('.d.ts')) return true;
  }
  return false;
}

/** Expand the root package.json `workspaces` globs (only the `dir/*` and `dir` forms are used here). */
export function workspaceDirs(root: string, patterns: readonly string[]): string[] {
  const dirs: string[] = [];
  for (const pat of patterns) {
    if (pat.endsWith('/*')) {
      const base = join(root, pat.slice(0, -2));
      if (!existsSync(base)) continue;
      for (const e of readdirSync(base).sort()) {
        const p = join(base, e);
        if (statSync(p).isDirectory() && existsSync(join(p, 'package.json'))) dirs.push(p);
      }
    } else if (existsSync(join(root, pat, 'package.json'))) {
      dirs.push(join(root, pat));
    }
  }
  return dirs;
}

function main(): number {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { workspaces: string[] };
  const tsc = join(root, 'node_modules/typescript/bin/tsc');
  const projects = [root];
  const errors: string[] = [];
  for (const dir of workspaceDirs(root, pkg.workspaces)) {
    const rel = relative(root, dir);
    const hasConfig = existsSync(join(dir, 'tsconfig.json'));
    const hasTs = hasTypeScript(dir);
    if (hasTs && !hasConfig)
      errors.push(`${rel}: has TypeScript files but no tsconfig.json (extend ../../tsconfig.base.json)`);
    if (hasTs && hasConfig) projects.push(dir);
  }
  for (const e of errors) console.error(`FAIL ${e}`);
  let failed = errors.length;
  for (const p of projects) {
    const name = relative(root, p) || '(root: scripts/)';
    try {
      execFileSync(process.execPath, [tsc, '--noEmit', '-p', p], { stdio: 'inherit' });
      console.log(`typecheck ok   ${name}`);
    } catch {
      console.error(`typecheck FAIL ${name}`);
      failed++;
    }
  }
  return failed === 0 ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
