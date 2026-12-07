/**
 * assertChain(): refuse to start when the RPC does not serve the configured chain.
 * Checks eth_chainId, code at every configured address, and decimals() + DOMAIN_SEPARATOR() of each payment token.
 */
import { createPublicClient, defineChain, hashDomain, http, parseAbi, type Chain, type PublicClient } from 'viem';
import { ChainPeError } from './errors.ts';
import { CONTRACT_NAMES } from './networks/config.ts';
import type { NetworkConfig } from './networks/types.ts';
import type { Address, Hex32 } from './types.ts';

const TOKEN_ABI = parseAbi([
  'function decimals() view returns (uint8)',
  'function DOMAIN_SEPARATOR() view returns (bytes32)',
]);

/** A viem chain built from config (viem has no built-in Aevum chain). */
export function toViemChain(cfg: NetworkConfig): Chain {
  return defineChain({
    id: cfg.chainId,
    name: cfg.displayName,
    nativeCurrency: cfg.nativeCurrency,
    rpcUrls: { default: { http: [cfg.rpcUrl], ...(cfg.wsUrl ? { webSocket: [cfg.wsUrl] } : {}) } },
    ...(cfg.explorerUrl
      ? { blockExplorers: { default: { name: 'Blockscout', url: cfg.explorerUrl, apiUrl: cfg.explorerApiUrl } } }
      : {}),
  });
}

/** The EIP-712 domain separator a token must have on this chain. */
export function expectedTokenDomainSeparator(
  cfg: NetworkConfig,
  token: { address: Address; eip712: { name: string; version: string } },
): Hex32 {
  return hashDomain({
    domain: {
      name: token.eip712.name,
      version: token.eip712.version,
      chainId: BigInt(cfg.chainId),
      verifyingContract: token.address,
    },
    types: {
      EIP712Domain: [
        { name: 'name', type: 'string' },
        { name: 'version', type: 'string' },
        { name: 'chainId', type: 'uint256' },
        { name: 'verifyingContract', type: 'address' },
      ],
    },
  });
}

export interface ChainCheck {
  check: string;
  ok: boolean;
  expected?: string;
  actual?: string;
}

export interface AssertChainResult {
  ok: boolean;
  checks: ChainCheck[];
}

type Reader = Pick<PublicClient, 'getChainId' | 'getCode' | 'readContract'>;

/** Runs every check and returns them; does not throw. */
export async function checkChain(cfg: NetworkConfig, client?: Reader): Promise<AssertChainResult> {
  const c: Reader = client ?? createPublicClient({ chain: toViemChain(cfg), transport: http(cfg.rpcUrl) });
  const checks: ChainCheck[] = [];
  const chainId = await c.getChainId();
  checks.push({
    check: 'eth_chainId',
    ok: chainId === cfg.chainId,
    expected: String(cfg.chainId),
    actual: String(chainId),
  });
  if (chainId !== cfg.chainId) return { ok: false, checks }; // wrong chain: the other reads mean nothing

  const addresses: Array<[string, Address]> = [];
  for (const name of CONTRACT_NAMES) {
    const a = cfg.contracts[name];
    if (a) addresses.push([name, a]);
  }
  for (const t of cfg.paymentTokens) addresses.push([`token ${t.symbol}`, t.address]);
  for (const [name, address] of addresses) {
    const code = await c.getCode({ address });
    const has = code !== undefined && code !== '0x';
    checks.push({
      check: `code at ${name} ${address}`,
      ok: has,
      expected: 'contract code',
      actual: has ? 'present' : 'none',
    });
  }

  for (const t of cfg.paymentTokens) {
    try {
      const decimals = await c.readContract({ address: t.address, abi: TOKEN_ABI, functionName: 'decimals' });
      checks.push({
        check: `${t.symbol} decimals()`,
        ok: decimals === t.decimals,
        expected: String(t.decimals),
        actual: String(decimals),
      });
      const domain = await c.readContract({ address: t.address, abi: TOKEN_ABI, functionName: 'DOMAIN_SEPARATOR' });
      const expected = expectedTokenDomainSeparator(cfg, t);
      checks.push({
        check: `${t.symbol} DOMAIN_SEPARATOR() (${t.eip712.name}/${t.eip712.version})`,
        ok: domain.toLowerCase() === expected.toLowerCase(),
        expected,
        actual: domain,
      });
    } catch (e) {
      checks.push({ check: `${t.symbol} token reads`, ok: false, actual: e instanceof Error ? e.message : String(e) });
    }
  }
  return { ok: checks.every((x) => x.ok), checks };
}

/** Throws ChainPeError CHAIN_MISMATCH listing every failed check. Call it at startup. */
export async function assertChain(cfg: NetworkConfig, client?: Reader): Promise<AssertChainResult> {
  const res = await checkChain(cfg, client);
  if (!res.ok) {
    const failed = res.checks.filter((x) => !x.ok);
    throw new ChainPeError(
      'CHAIN_MISMATCH',
      `RPC ${cfg.rpcUrl} does not match ${cfg.id}: ` +
        failed.map((f) => `${f.check} expected ${f.expected ?? '?'} got ${f.actual ?? '?'}`).join('; '),
      { network: cfg.id, failed },
    );
  }
  return res;
}
