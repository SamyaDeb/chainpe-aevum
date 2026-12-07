import { describe, expect, it } from 'vitest';
import {
  checkAgainstUpstream,
  checkVendorFiles,
  sha256,
  VENDOR_DIR,
  type UpstreamManifest,
} from '../check-erc8004-vendor.ts';

const COMMIT = 'b9e466c250744a7e06b13dff9d3c2844ed64f825';
const UPSTREAM = Buffer.from('// SPDX-License-Identifier: MIT\ncontract IdentityRegistryUpgradeable {}\n');
const PATH = `${VENDOR_DIR}/IdentityRegistryUpgradeable.sol`;
const manifest: UpstreamManifest = {
  repo: 'https://github.com/erc-8004/erc-8004-contracts',
  commit: COMMIT,
  files: [{ path: PATH, upstreamPath: 'contracts/IdentityRegistryUpgradeable.sol', sha256: sha256(UPSTREAM) }],
};

describe('checkVendorFiles', () => {
  it('accepts byte-identical files', () => {
    expect(checkVendorFiles(manifest, [PATH], () => UPSTREAM)).toEqual([]);
  });

  it('flags a modified, a missing and an extra file', () => {
    const edited = Buffer.from(UPSTREAM.toString().replace('{}', '{ }'));
    expect(checkVendorFiles(manifest, [PATH], () => edited)[0]).toMatch(/sha256 differs/);
    expect(checkVendorFiles(manifest, [], () => null)[0]).toMatch(/missing/);
    const extra = checkVendorFiles(manifest, [PATH, `${VENDOR_DIR}/Patch.sol`], () => UPSTREAM);
    expect(extra).toEqual([
      `${VENDOR_DIR}/Patch.sol: not in scripts/erc8004-upstream.json (only unmodified upstream files here)`,
    ]);
  });
});

describe('checkAgainstUpstream', () => {
  it('passes when the commit has the same bytes, fails otherwise', () => {
    expect(checkAgainstUpstream(manifest, () => UPSTREAM)).toEqual([]);
    expect(checkAgainstUpstream(manifest, () => Buffer.from('other'))[0]).toMatch(/manifest sha256 != upstream/);
    expect(checkAgainstUpstream(manifest, () => null)[0]).toMatch(/not found at upstream/);
  });
});
