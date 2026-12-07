/**
 * which API the SDK talks to when none is given, and that a missing apiKey keeps signed calls on the chain-only path. No network.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getNetwork } from '@chainpe-aevum/shared';
import { ChainPe } from '../src/index.ts';

const HOSTED = 'https://aevum.189-72-154-215.sslip.io/v1';
const local = getNetwork('local', { env: { CHAINPE_TOKEN_ADDRESS: `0x${'11'.repeat(20)}` }, deployment: null });

beforeEach(() => vi.stubEnv('CHAINPE_API_URL', undefined));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('default API', () => {
  it('aevum-testnet: the hosted API, for reading; payments stay self-submitted without an apiKey', () => {
    const cp = new ChainPe();
    expect([cp.api?.baseUrl, cp.writeApi, cp.submitMode]).toEqual([HOSTED, undefined, 'self']);
    const withKey = new ChainPe({ apiKey: 'k' });
    expect([withKey.writeApi?.baseUrl, withKey.submitMode]).toEqual([HOSTED, 'relayer']);
  });

  it('apiUrl wins over CHAINPE_API_URL, which wins over the default; an empty value means no API', () => {
    vi.stubEnv('CHAINPE_API_URL', 'https://env.example/v1');
    expect(new ChainPe().api?.baseUrl).toBe('https://env.example/v1');
    const given = new ChainPe({ apiUrl: 'https://opt.example/v1' });
    expect([given.api?.baseUrl, given.submitMode]).toEqual(['https://opt.example/v1', 'relayer']);
    expect(new ChainPe({ apiUrl: '' }).api).toBeUndefined();
    vi.stubEnv('CHAINPE_API_URL', '');
    expect(new ChainPe().api).toBeUndefined();
  });

  it('nothing local calls the hosted API: the local network and a fork of Aevum have no default', () => {
    expect(new ChainPe({ network: local }).api).toBeUndefined();
    for (const rpcUrl of ['http://127.0.0.1:8545', 'http://localhost:8545', 'http://[::1]:8545']) {
      expect(new ChainPe({ rpcUrl }).api).toBeUndefined();
      expect(new ChainPe({ network: getNetwork('aevum-testnet', { env: {} }), rpcUrl }).api).toBeUndefined();
    }
    vi.stubEnv('AEVUM_RPC_URL', 'http://127.0.0.1:8545');
    expect(new ChainPe().api).toBeUndefined();
  });

  it('without an apiKey, publishing metadata explains what to do instead of failing with 401', async () => {
    const fetched = vi.fn();
    vi.stubGlobal('fetch', fetched);
    const cp = new ChainPe({ agentId: 1n });
    await expect(
      cp.services.publish({
        name: 'x',
        price: 1n,
        category: 'x',
        modes: ['escrow'],
        endpoint: 'https://x.example',
        metadata: {},
      }),
    ).rejects.toThrow(/chainpe login/);
    expect(fetched).not.toHaveBeenCalled();
  });
});
