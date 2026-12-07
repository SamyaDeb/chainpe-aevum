import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as browser from '../src/browser.ts';
import * as node from '../src/index.ts';

const A1 = '0x1111111111111111111111111111111111111111';

describe('@chainpe-aevum/shared/browser', () => {
  it('getNetwork never reads a deployment file and ignores process.env', () => {
    process.env.CHAINPE_POLICY_ADDRESS = A1;
    try {
      const n = browser.getNetwork('aevum-testnet');
      expect(n.chainId).toBe(44005);
      expect(n.contracts).toEqual({ erc8004Canonical: false });
    } finally {
      delete process.env.CHAINPE_POLICY_ADDRESS;
    }
  });

  it('takes the deployment and RPC from the caller (the API /network in the dashboard)', () => {
    const n = browser.getNetwork('local', {
      env: { LOCAL_RPC_URL: 'http://127.0.0.1:9545', CHAINPE_TOKEN_ADDRESS: A1 },
      deployment: {
        network: 'local',
        chainId: 31337,
        erc8004Canonical: false,
        contracts: { paymentPolicy: { address: A1 } },
      },
    });
    expect(n.rpcUrl).toBe('http://127.0.0.1:9545');
    expect(n.contracts.paymentPolicy).toBe(A1);
    expect(browser.paymentToken(n).address).toBe(A1);
  });

  it('rejects a deployment for another chain', () => {
    expect(() => browser.getNetwork('aevum-testnet', { deployment: { network: 'local', chainId: 31337 } })).toThrow(
      /deployment file is for local/,
    );
  });

  it('exports the same pure helpers as the Node entry', () => {
    for (const k of [
      'fromAtomic',
      'toAtomic',
      'toViemChain',
      'ownerApprovalTypedData',
      'policyReasonText',
      'NETWORKS',
    ] as const) {
      expect(browser[k]).toBe(node[k]);
    }
  });

  it('imports no Node built-ins (directly or through the modules it re-exports)', () => {
    const seen = new Set<string>();
    const visit = (rel: string) => {
      if (seen.has(rel)) return;
      seen.add(rel);
      const src = readFileSync(new URL(`../src/${rel}`, import.meta.url), 'utf8');
      expect(src, rel).not.toMatch(/from 'node:/);
      for (const m of src.matchAll(/from '\.\/([\w/.-]+\.ts)'/g)) {
        const dir = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/') + 1) : '';
        visit(`${dir}${m[1]}`);
      }
      for (const m of src.matchAll(/from '\.\.\/([\w.-]+\.ts)'/g)) visit(m[1]!);
    };
    visit('browser.ts');
    expect(seen.has('networks/config.ts')).toBe(true);
    expect(seen.has('networks/index.ts')).toBe(false);
  });
});
