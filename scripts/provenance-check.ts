/**
 * Dependency pin check. Fails when:
 *   1. a package.json dependency is not pinned to an exact version;
 *   2. a direct npm dependency, a Solidity dependency commit, a container image digest or a CI action commit is missing
 *      from scripts/provenance-pins.json;
 *   3. a container image or GitHub Action is not pinned by digest / full commit SHA.
 *
 * Usage: tsx scripts/provenance-check.ts
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Files that would be committed: tracked + untracked-but-not-ignored. */
export function repoFiles(root: string): string[] {
  const out = execFileSync('git', ['-C', root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    encoding: 'utf8',
  });
  return [...new Set(out.split('\0').filter(Boolean))].sort();
}

const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const DEP_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies'] as const;

export interface PackageJson {
  name?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
}

/** Errors for non-exact versions; returns third-party dependency names (workspace packages excluded). */
export function checkPinned(
  file: string,
  pkg: PackageJson,
  workspaceNames: ReadonlySet<string>,
): { errors: string[]; deps: string[] } {
  const errors: string[] = [];
  const deps: string[] = [];
  for (const field of DEP_FIELDS) {
    for (const [name, version] of Object.entries(pkg[field] ?? {})) {
      if (workspaceNames.has(name)) continue;
      deps.push(name);
      if (!EXACT_VERSION.test(version)) {
        errors.push(`${file}: ${field}.${name} = "${version}" is not an exact version (pin it, e.g. "1.2.3")`);
      }
    }
  }
  return { errors, deps };
}

export function missingFromProvenance(provenance: string, items: readonly string[]): string[] {
  return items.filter((item) => !provenance.includes(item));
}

/** `image:` lines of a compose file. */
export function composeImages(yaml: string): string[] {
  return [...yaml.matchAll(/^\s*image:\s*['"]?([^'"\s#]+)/gm)].map((m) => m[1]!);
}

/** `uses:` references of a GitHub workflow (local `./` actions excluded). */
export function workflowActions(yaml: string): string[] {
  return [...yaml.matchAll(/^\s*-?\s*uses:\s*['"]?([^'"\s#]+)/gm)].map((m) => m[1]!).filter((u) => !u.startsWith('./'));
}

/** `name|url|tag|commit` entries of scripts/install-forge-deps.sh. */
export function forgeDeps(script: string): Array<{ name: string; tag: string; commit: string }> {
  return [...script.matchAll(/^\s*"([^|"]+)\|([^|"]+)\|([^|"]+)\|([0-9a-f]{40})"/gm)].map((m) => ({
    name: m[1]!,
    tag: m[3]!,
    commit: m[4]!,
  }));
}

function main(): number {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const errors: string[] = [];
  const files = repoFiles(root);
  const read = (p: string) => readFileSync(join(root, p));

  const present = files.filter((f) => existsSync(join(root, f)));
  // npm pinning and pin entries
  const provenance = read('scripts/provenance-pins.json').toString('utf8');
  const pkgFiles = present.filter((f) => f === 'package.json' || f.endsWith('/package.json'));
  const pkgs = pkgFiles.map((f) => ({ file: f, pkg: JSON.parse(read(f).toString('utf8')) as PackageJson }));
  const workspaceNames = new Set(pkgs.map((p) => p.pkg.name).filter((n): n is string => Boolean(n)));
  const allDeps = new Set<string>();
  for (const { file, pkg } of pkgs) {
    const r = checkPinned(file, pkg, workspaceNames);
    errors.push(...r.errors);
    r.deps.forEach((d) => allDeps.add(d));
  }
  for (const dep of missingFromProvenance(
    provenance,
    [...allDeps].map((d) => `"${d}"`),
  )) {
    errors.push(`scripts/provenance-pins.json: no entry for npm dependency ${dep}`);
  }

  // Solidity dependencies
  if (present.includes('scripts/install-forge-deps.sh')) {
    for (const d of forgeDeps(read('scripts/install-forge-deps.sh').toString('utf8'))) {
      if (!provenance.includes(d.commit))
        errors.push(`scripts/provenance-pins.json: no entry for ${d.name} ${d.tag} (${d.commit})`);
    }
  }

  // Images and CI actions
  for (const f of present.filter((p) => /(^|\/)docker-compose[^/]*\.ya?ml$/.test(p))) {
    for (const image of composeImages(read(f).toString('utf8'))) {
      const digest = /@(sha256:[0-9a-f]{64})$/.exec(image)?.[1];
      if (!digest) errors.push(`${f}: image ${image} is not pinned by digest`);
      else if (!provenance.includes(digest)) errors.push(`scripts/provenance-pins.json: no entry for image ${image}`);
    }
  }
  const workflowDir = join(root, '.github/workflows');
  const workflows = existsSync(workflowDir)
    ? readdirSync(workflowDir)
        .filter((f) => /\.ya?ml$/.test(f))
        .map((f) => `.github/workflows/${f}`)
    : [];
  for (const f of workflows) {
    for (const uses of workflowActions(read(f).toString('utf8'))) {
      const sha = /@([0-9a-f]{40})$/.exec(uses)?.[1];
      if (!sha) errors.push(`${f}: action ${uses} is not pinned to a full commit SHA`);
      else if (!provenance.includes(sha)) errors.push(`scripts/provenance-pins.json: no entry for action ${uses}`);
    }
  }

  console.log(`provenance-check: ${allDeps.size} npm deps, ${workflows.length} workflow(s)`);
  if (errors.length > 0) {
    for (const e of errors) console.error(`FAIL ${e}`);
    console.error(`provenance-check: ${errors.length} problem(s)`);
    return 1;
  }
  console.log('provenance-check: OK');
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
