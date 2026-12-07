import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { getNetwork, type DeploymentFile } from '../../packages/shared/src/index.ts';
import { embeddedDeployments, manifest, packageOf, PACKAGES, parseArgs, runtimeDependencies } from '../pack-npm.ts';

describe('pack-npm', () => {
  it('needs a scope; the version defaults to 0.1.0', () => {
    expect(parseArgs(['--scope', '@acme'])).toEqual({ scope: '@acme', version: '0.1.0' });
    expect(parseArgs(['--scope', '@acme', '--version', '0.2.0-rc.1']).version).toBe('0.2.0-rc.1');
    for (const bad of [[], ['--scope'], ['--scope', 'acme'], ['--scope', '@Acme'], ['--scope', '@a/b']])
      expect(() => parseArgs(bad)).toThrow(/usage/);
    expect(() => parseArgs(['--scope', '@acme', '--version', 'latest'])).toThrow(/not a version/);
  });

  it('runtimeDependencies: external imports and createRequire, no builtins, never an unbundled workspace package', () => {
    const code = 'var f = createRequire(import.meta.url)("ajv-formats");';
    expect(
      runtimeDependencies(code, ['node:fs', 'fs', 'fs/promises', 'viem/siwe', 'viem', 'ajv/dist/2020.js']),
    ).toEqual(['ajv', 'ajv-formats', 'viem']);
    expect(() => runtimeDependencies('', ['@chainpe-aevum/shared'])).toThrow(/was not bundled/);
    expect(packageOf('@modelcontextprotocol/sdk/server/mcp.js')).toBe('@modelcontextprotocol/sdk');
  });

  it('manifest: scoped, public, exact versions, only built files', () => {
    const o = { scope: '@acme', version: '0.1.0', dependencies: ['viem'] };
    const sdk = manifest('sdk', o);
    expect(sdk).toMatchObject({ name: '@acme/sdk', version: '0.1.0', files: ['dist'], type: 'module' });
    expect(sdk.dependencies.viem).toMatch(/^\d+\.\d+\.\d+$/);
    expect(JSON.stringify(sdk)).not.toMatch(/chainpe-aevum\/|"private"|workspace:/);
    expect(manifest('cli', o)).toMatchObject({ bin: { chainpe: 'dist/main.js', 'chainpe-aevum': 'dist/main.js' } });
    expect(manifest('mcp', o)).toMatchObject({ bin: { 'chainpe-mcp': 'dist/main.js' } });
    expect(() => manifest('sdk', { ...o, dependencies: ['left-pad'] })).toThrow(/no exact version for left-pad/);
  });

  it('the embedded addresses resolve to the same network as the deployment file', () => {
    const embedded = JSON.parse(JSON.stringify(embeddedDeployments())) as Record<string, DeploymentFile>;
    expect(getNetwork('aevum-testnet', { env: {}, deployment: embedded['aevum-testnet']! })).toEqual(
      getNetwork('aevum-testnet', { env: {} }),
    );
  });

  it('the READMEs name only the placeholder scope', () => {
    for (const p of Object.keys(PACKAGES)) {
      const text = readFileSync(new URL(`../npm/${p}.md`, import.meta.url), 'utf8');
      expect(text).toContain(`# @yourscope/${p}`);
      expect(text).not.toMatch(/@chainpe/);
    }
  });
});
