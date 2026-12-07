import { describe, expect, it } from 'vitest';
// @ts-expect-error -- plain .mjs helper of contracts/script/write-deployment.mjs (no type declarations)
import { CHAINPE_KEYS, mergeWithPrevious } from '../../contracts/script/deployment-history.mjs';

type Doc = Record<string, unknown> & { contracts: Record<string, { address?: string; proxy?: string; block: number }> };
const A = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const doc = (base: number, extra: Partial<Doc> = {}): Doc => ({
  network: 'aevum-testnet',
  generatedAt: `2026-12-0${base}T00:00:00.000Z`,
  contracts: {
    identityRegistry: { proxy: A(1), block: 10 },
    ...Object.fromEntries(
      CHAINPE_KEYS.map((k: string, i: number) => [k, { address: A(base * 100 + i), block: base * 1000 + i }]),
    ),
  },
  roles: { admin: A(9), pauser: [A(base * 10)] },
  trustModels: { '1': '0xaa' },
  verified: { identityRegistry: 'https://x/id', serviceRegistry: `https://x/sr${base}` },
  source: { gitCommit: `c${base}` },
  ...extra,
});

describe('deployment history', () => {
  it('no previous file, an erc8004-stage file or another network: unchanged', () => {
    const next = doc(2);
    expect(mergeWithPrevious(null, next)).toBe(next);
    expect(mergeWithPrevious({ ...doc(1), stage: 'erc8004' }, next)).toBe(next);
    expect(mergeWithPrevious({ ...doc(1), network: 'local' }, next)).toBe(next);
    const stage1 = { ...doc(2), stage: 'erc8004' };
    expect(mergeWithPrevious(doc(1), stage1)).toBe(stage1); // re-running stage 1 never moves the ChainPe contracts
  });

  it('a redeploy keeps the old ChainPe contracts as v1 and the unchanged registries keep their verification', () => {
    const m = mergeWithPrevious(doc(1), { ...doc(2), verified: {} });
    expect(m.verified).toEqual({ identityRegistry: 'https://x/id' });
    expect(m.history).toHaveLength(1);
    expect(m.history[0]).toMatchObject({
      label: 'v1',
      retiredAt: '2026-12-02T00:00:00.000Z',
      deployedAtBlock: 1000,
      roles: { pauser: [A(10)] },
      trustModels: { '1': '0xaa' },
      verified: { serviceRegistry: 'https://x/sr1' },
      gitCommit: 'c1',
    });
    expect(Object.keys(m.history[0].contracts)).toEqual(CHAINPE_KEYS);
    expect(m.history[0].contracts.identityRegistry).toBeUndefined();
  });

  it('rewriting the same deployment adds nothing; a second redeploy appends v2', () => {
    const once = mergeWithPrevious(doc(1), doc(2));
    expect(mergeWithPrevious(once, { ...doc(2), verified: {} }).history).toHaveLength(1);
    const twice = mergeWithPrevious(once, doc(3));
    expect(twice.history.map((h: { label: string }) => h.label)).toEqual(['v1', 'v2']);
  });

  it('registries whose address changed move to history too, unchanged ones do not', () => {
    const next = doc(3);
    next.contracts.identityRegistry = { proxy: A(77), block: 10 };
    const m = mergeWithPrevious(doc(2), { ...next, verified: {} });
    expect(m.history[0].contracts.identityRegistry.proxy).toBe(A(1));
    expect(m.history[0].verified.identityRegistry).toBe('https://x/id');
    expect(m.verified).toEqual({});
  });
});
