import { describe, expect, it } from 'vitest';
import { encodeFunctionResult, parseAbi, type Address } from 'viem';
import { assertChain, checkChain, expectedTokenDomainSeparator, toViemChain } from '../src/chain.ts';
import { ChainPeError } from '../src/errors.ts';
import { getNetwork, paymentToken } from '../src/networks/index.ts';

const ABI = parseAbi([
  'function decimals() view returns (uint8)',
  'function DOMAIN_SEPARATOR() view returns (bytes32)',
]);
const SR = '0x1111111111111111111111111111111111111111' as Address;
const cfg = getNetwork('aevum-testnet', {
  env: {},
  deployment: { network: 'aevum-testnet', chainId: 44005, contracts: { serviceRegistry: { address: SR } } },
});
const TOKEN = paymentToken(cfg).address;
/** On-chain DOMAIN_SEPARATOR() of tUSD8. */
const ONCHAIN_DOMAIN = '0x7838e6c46f8f9874236c9747d9896552a03d22c7c3e701b198879de2cb658022';

interface Fake {
  chainId?: number;
  noCode?: Address[];
  decimals?: number;
  domain?: `0x${string}`;
  tokenReverts?: boolean;
}
function fakeClient(f: Fake = {}) {
  return {
    getChainId: async () => f.chainId ?? 44005,
    getCode: async ({ address }: { address: Address }) =>
      f.noCode?.includes(address) ? undefined : ('0x6080' as const),
    readContract: (async ({ functionName }: { functionName: 'decimals' | 'DOMAIN_SEPARATOR' }) => {
      if (f.tokenReverts) throw new Error('execution reverted');
      return functionName === 'decimals' ? (f.decimals ?? 6) : (f.domain ?? ONCHAIN_DOMAIN);
    }) as never,
  };
}

describe('expectedTokenDomainSeparator', () => {
  it('equals the on-chain tUSD8 DOMAIN_SEPARATOR()', () => {
    expect(expectedTokenDomainSeparator(cfg, paymentToken(cfg))).toBe(ONCHAIN_DOMAIN);
  });
});

describe('assertChain', () => {
  it('passes on the right chain', async () => {
    const r = await assertChain(cfg, fakeClient());
    expect(r.ok).toBe(true);
    expect(r.checks.map((c) => c.check)).toEqual([
      'eth_chainId',
      `code at serviceRegistry ${SR}`,
      `code at token tUSD8 ${TOKEN}`,
      'tUSD8 decimals()',
      'tUSD8 DOMAIN_SEPARATOR() (tUSD8/2)',
    ]);
  });

  it('detects a wrong chain id (and stops there)', async () => {
    const r = await checkChain(cfg, fakeClient({ chainId: 44003 }));
    expect(r.ok).toBe(false);
    expect(r.checks).toEqual([{ check: 'eth_chainId', ok: false, expected: '44005', actual: '44003' }]);
    await expect(assertChain(cfg, fakeClient({ chainId: 44003 }))).rejects.toMatchObject({
      code: 'CHAIN_MISMATCH',
      message: expect.stringContaining('eth_chainId expected 44005 got 44003'),
    });
  });

  it('detects wrong decimals', async () => {
    await expect(assertChain(cfg, fakeClient({ decimals: 18 }))).rejects.toThrow('tUSD8 decimals() expected 6 got 18');
  });

  it('detects a wrong EIP-712 domain', async () => {
    const err = await assertChain(cfg, fakeClient({ domain: `0x${'ab'.repeat(32)}` })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ChainPeError);
    expect((err as ChainPeError).details?.failed).toHaveLength(1);
    expect((err as ChainPeError).message).toContain('DOMAIN_SEPARATOR');
  });

  it('detects missing code at a configured contract and at the token', async () => {
    const r = await checkChain(cfg, fakeClient({ noCode: [SR, TOKEN] }));
    expect(r.checks.filter((c) => !c.ok).map((c) => c.check)).toEqual([
      `code at serviceRegistry ${SR}`,
      `code at token tUSD8 ${TOKEN}`,
    ]);
  });

  it('reports token read failures', async () => {
    const r = await checkChain(cfg, fakeClient({ tokenReverts: true }));
    expect(r.checks.at(-1)).toMatchObject({ check: 'tUSD8 token reads', ok: false, actual: 'execution reverted' });
  });

  it('works through a real viem transport (mocked EIP-1193)', async () => {
    const { createPublicClient, custom } = await import('viem');
    const request = async ({ method, params }: { method: string; params?: unknown[] }) => {
      if (method === 'eth_chainId') return '0xabe5';
      if (method === 'eth_getCode') return '0x6080';
      if (method === 'eth_call') {
        const data = (params?.[0] as { data: string }).data;
        if (data.startsWith('0x313ce567'))
          return encodeFunctionResult({ abi: ABI, functionName: 'decimals', result: 6 });
        return encodeFunctionResult({ abi: ABI, functionName: 'DOMAIN_SEPARATOR', result: ONCHAIN_DOMAIN });
      }
      throw new Error(`unexpected ${method}`);
    };
    const client = createPublicClient({ chain: toViemChain(cfg), transport: custom({ request }) });
    expect((await assertChain(cfg, client)).ok).toBe(true);
  });

  it('toViemChain carries explorer and ws only when configured', () => {
    expect(toViemChain(cfg).blockExplorers?.default.url).toBe('https://explorer-test.qday.info');
    expect(toViemChain(cfg).rpcUrls.default.webSocket).toEqual(['wss://rpc-test.qday.info']);
    const local = getNetwork('local', { env: { CHAINPE_TOKEN_ADDRESS: SR }, deployment: null });
    expect(toViemChain(local).blockExplorers).toBeUndefined();
    expect(toViemChain(local).rpcUrls.default.webSocket).toBeUndefined();
  });
});
