/**
 * build the publishable npm packages (sdk, cli, mcp) into dist-npm/<pkg> (git-ignored). Nothing is published.
 *
 *   npm run pack:npm -- --scope @yourscope [--version 0.1.0]
 *
 * Each folder is self-contained: one ESM bundle (the SDK also has .d.ts) with the workspace packages (@chainpe-aevum/*) and the deployed
 * addresses (contracts/deployments/aevum-testnet.json) inside, third-party packages as exact-pinned dependencies, no TypeScript sources
 * and no tsx. The scope is an argument because the owner has not chosen it; the workspace packages stay private and unchanged.
 */
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'tsup';

const root = fileURLToPath(new URL('..', import.meta.url));
export const VERSION = '0.1.0';
const WORKSPACE = '@chainpe-aevum/';

export const PACKAGES = {
  sdk: {
    entry: 'index',
    description: 'ChainPe SDK: pay, sell and check AI agents on QDay Aevum (testnet)',
    keywords: ['sdk', 'payments', 'escrow'],
  },
  cli: {
    entry: 'main',
    bins: ['chainpe', 'chainpe-aevum'],
    description: 'ChainPe CLI: sell an HTTP API to AI agents with one command (QDay Aevum testnet)',
    keywords: ['cli', '402', 'payments'],
  },
  mcp: {
    entry: 'main',
    bins: ['chainpe-mcp'],
    description: 'ChainPe MCP server: lets an AI hire paid agents within on-chain limits (QDay Aevum testnet)',
    keywords: ['mcp', 'model-context-protocol', 'payments'],
  },
} as const;
export type PackageName = keyof typeof PACKAGES;

export function parseArgs(argv: string[]): { scope: string; version: string } {
  const get = (name: string) => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const scope = get('scope');
  if (!scope || !/^@[a-z0-9][a-z0-9._-]*$/.test(scope))
    throw new Error('usage: npm run pack:npm -- --scope @yourscope [--version 0.1.0]');
  const version = get('version') ?? VERSION;
  if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) throw new Error(`"${version}" is not a version like 0.1.0`);
  return { scope, version };
}

/** "viem/siwe" → "viem", "@scope/pkg/sub.js" → "@scope/pkg" */
export const packageOf = (specifier: string) =>
  specifier
    .split('/')
    .slice(0, specifier.startsWith('@') ? 2 : 1)
    .join('/');

/** Third-party packages a bundle loads at runtime: `import`s esbuild left external, and `createRequire(…)('x')`. */
export function runtimeDependencies(code: string, externalImports: string[]): string[] {
  const required = [...code.matchAll(/createRequire\([^)]*\)\(["']([^"']+)["']\)/g)].map((m) => m[1]!);
  const names = [...externalImports, ...required]
    .filter((s) => !s.startsWith('node:') && !builtinModules.includes(s))
    .map(packageOf);
  const leaked = names.find((n) => n.startsWith(WORKSPACE));
  if (leaked) throw new Error(`${leaked} was not bundled`);
  return [...new Set(names)].sort();
}

/** Exact versions pinned by the workspace packages (provenance-check.ts enforces the pins). */
function pinnedVersions(): Record<string, string> {
  const pins: Record<string, string> = {};
  for (const p of ['shared', 'sdk', 'cli', 'mcp']) {
    const pkg = JSON.parse(readFileSync(join(root, 'packages', p, 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>;
    };
    Object.assign(pins, pkg.dependencies);
  }
  return pins;
}

export function manifest(name: PackageName, o: { scope: string; version: string; dependencies: string[] }) {
  const p = PACKAGES[name];
  const pins = pinnedVersions();
  const dependencies = Object.fromEntries(
    o.dependencies.map((d) => {
      if (!pins[d] || !/^\d/.test(pins[d])) throw new Error(`no exact version for ${d} in packages/*/package.json`);
      return [d, pins[d]];
    }),
  );
  return {
    name: `${o.scope}/${name}`,
    version: o.version,
    description: p.description,
    license: 'MIT',
    type: 'module',
    engines: { node: '>=22.12.0' },
    keywords: ['chainpe', 'qday', 'aevum', 'erc-8004', 'ai-agents', ...p.keywords],
    files: ['dist'],
    ...('bins' in p
      ? { bin: Object.fromEntries(p.bins.map((b) => [b, `dist/${p.entry}.js`])) }
      : {
          types: './dist/index.d.ts',
          exports: { '.': { types: './dist/index.d.ts', default: './dist/index.js' } },
          sideEffects: false,
        }),
    dependencies,
    publishConfig: { access: 'public' },
  };
}

/** The addresses the packages carry: only what getNetwork reads, only from the deployment file (never typed in). */
export function embeddedDeployments(file = join(root, 'contracts/deployments/aevum-testnet.json')) {
  const d = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown> & { contracts?: object };
  if (!d.contracts || !('serviceRegistry' in d.contracts)) throw new Error(`${file} has no ChainPe contracts`);
  const {
    network,
    chainId,
    deployedAtBlock,
    token,
    erc8004Canonical,
    identityShared,
    identityTemporary,
    contracts,
    verified,
  } = d;
  return {
    'aevum-testnet': {
      network,
      chainId,
      deployedAtBlock,
      token,
      erc8004Canonical,
      identityShared,
      identityTemporary,
      contracts: Object.fromEntries(
        Object.entries(contracts as Record<string, { address?: string; proxy?: string }>).map(([k, v]) => [
          k,
          { ...(v.proxy ? { proxy: v.proxy } : {}), ...(v.address ? { address: v.address } : {}) },
        ]),
      ),
      verified,
    },
  };
}

async function pack(name: PackageName, o: { scope: string; version: string }, outRoot: string) {
  const p = PACKAGES[name];
  const src = join(root, 'packages', name);
  const out = join(outRoot, name);
  const dist = join(out, 'dist');
  mkdirSync(out, { recursive: true });
  await build({
    config: false,
    silent: true,
    entry: { [p.entry]: join(src, 'src', `${p.entry}.ts`) },
    outDir: dist,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    tsconfig: join(src, 'tsconfig.json'),
    splitting: false,
    treeshake: false, // esbuild already drops unused code; tsup's extra rollup pass is not needed
    metafile: true,
    external: Object.keys(pinnedVersions()).filter((d) => !d.startsWith(WORKSPACE)),
    noExternal: [new RegExp(`^${WORKSPACE}`)],
    // as a path (not a node_modules package) the shared types are written into the SDK's .d.ts
    dts:
      name === 'sdk'
        ? { compilerOptions: { paths: { [`${WORKSPACE}shared`]: [join(root, 'packages/shared/src/index.ts')] } } }
        : false,
    define: {
      __CHAINPE_DEPLOYMENTS__: JSON.stringify(embeddedDeployments()),
      __CHAINPE_VERSION__: JSON.stringify(o.version),
    },
  });
  const metaFile = join(dist, 'metafile-esm.json');
  const meta = JSON.parse(readFileSync(metaFile, 'utf8')) as {
    outputs: Record<string, { imports: Array<{ path: string; external?: boolean }> }>;
  };
  rmSync(metaFile);
  const external = Object.values(meta.outputs).flatMap((x) => x.imports.filter((i) => i.external).map((i) => i.path));
  const code = readFileSync(join(dist, `${p.entry}.js`), 'utf8');
  const pkg = manifest(name, { ...o, dependencies: runtimeDependencies(code, external) });
  writeFileSync(join(out, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');
  const readme = readFileSync(join(root, 'scripts/npm', `${name}.md`), 'utf8').replaceAll('@yourscope', o.scope);
  writeFileSync(join(out, 'README.md'), readme);
  cpSync(join(root, 'LICENSE'), join(out, 'LICENSE'));
  const dts = join(dist, 'index.d.ts');
  if (existsSync(dts) && readFileSync(dts, 'utf8').includes(`from '${WORKSPACE}`))
    throw new Error(`${name}: the .d.ts still imports ${WORKSPACE}*`);
  return pkg;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const o = parseArgs(process.argv.slice(2));
  const outRoot = join(root, 'dist-npm');
  rmSync(outRoot, { recursive: true, force: true });
  for (const name of Object.keys(PACKAGES) as PackageName[]) {
    const pkg = await pack(name, o, outRoot);
    console.log(`dist-npm/${name}  ${pkg.name}@${pkg.version}  (${Object.keys(pkg.dependencies).join(', ')})`);
  }
  console.log('\nNothing was published. The owner publishes with:');
  for (const name of Object.keys(PACKAGES)) console.log(`  npm publish ./dist-npm/${name} --access public`);
}
