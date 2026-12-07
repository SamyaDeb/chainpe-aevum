/**
 * ERC-8004 vendor check: contracts/src/vendor/erc8004/ holds the pinned upstream files byte for byte. Fails when:
 *   1. a vendored file is missing, differs from its sha256 in scripts/erc8004-upstream.json, or is not listed there;
 *   2. (--upstream) the file at the pinned commit on GitHub has a different sha256 than the manifest
 *      (fetched with `git fetch --depth 1 <repo> <commit>` into a temp dir).
 *
 * Usage: tsx scripts/check-erc8004-vendor.ts [--upstream]
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const sha256 = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex');

export const VENDOR_DIR = 'contracts/src/vendor/erc8004';

export interface VendorFile {
  path: string;
  upstreamPath: string;
  sha256: string;
}

export interface UpstreamManifest {
  repo: string;
  commit: string;
  files: VendorFile[];
}

/** Errors for vendored files vs the manifest. `read` returns null for a missing file. */
export function checkVendorFiles(
  manifest: UpstreamManifest,
  present: readonly string[],
  read: (path: string) => Buffer | null,
): string[] {
  const errors: string[] = [];
  const listed = new Set(manifest.files.map((f) => f.path));
  for (const f of manifest.files) {
    const data = read(f.path);
    if (data === null) errors.push(`${f.path}: missing (listed in the upstream manifest)`);
    else if (sha256(data) !== f.sha256) errors.push(`${f.path}: sha256 differs from upstream ${f.upstreamPath}`);
  }
  for (const p of present) {
    if (!listed.has(p)) errors.push(`${p}: not in scripts/erc8004-upstream.json (only unmodified upstream files here)`);
  }
  return errors;
}

/** Errors for manifest hashes vs the bytes at the pinned upstream commit. `fetch` returns null if absent. */
export function checkAgainstUpstream(
  manifest: UpstreamManifest,
  fetch: (upstreamPath: string) => Buffer | null,
): string[] {
  const errors: string[] = [];
  for (const f of manifest.files) {
    const data = fetch(f.upstreamPath);
    if (data === null) errors.push(`${f.upstreamPath}: not found at upstream ${manifest.commit}`);
    else if (sha256(data) !== f.sha256) {
      errors.push(`${f.path}: manifest sha256 != upstream ${f.upstreamPath} @ ${manifest.commit.slice(0, 7)}`);
    }
  }
  return errors;
}

function upstreamFetcher(repo: string, commit: string): { fetch: (p: string) => Buffer | null; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'erc8004-upstream-'));
  const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '--quiet');
  git('fetch', '--quiet', '--depth', '1', repo, commit);
  return {
    fetch: (p) => {
      try {
        return git('show', `${commit}:${p}`);
      } catch {
        return null;
      }
    },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function main(): number {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const manifest = JSON.parse(readFileSync(join(root, 'scripts/erc8004-upstream.json'), 'utf8')) as UpstreamManifest;
  const vendorAbs = join(root, VENDOR_DIR);
  const present = existsSync(vendorAbs) ? readdirSync(vendorAbs).map((f) => `${VENDOR_DIR}/${f}`) : [];
  const read = (p: string) => (existsSync(join(root, p)) ? readFileSync(join(root, p)) : null);

  const errors = checkVendorFiles(manifest, present, read);
  if (process.argv.includes('--upstream')) {
    const up = upstreamFetcher(manifest.repo, manifest.commit);
    try {
      errors.push(...checkAgainstUpstream(manifest, up.fetch));
    } finally {
      up.cleanup();
    }
    console.log(
      `check-erc8004-vendor: compared ${manifest.files.length} files with ${manifest.repo} @ ${manifest.commit}`,
    );
  }
  if (errors.length > 0) {
    for (const e of errors) console.error(`FAIL ${e}`);
    return 1;
  }
  console.log(`check-erc8004-vendor: OK (${manifest.files.length} files byte-identical to the manifest)`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
