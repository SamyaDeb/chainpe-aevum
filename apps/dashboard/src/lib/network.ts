/**
 * The dashboard's network = the API's /network (deployment addresses from contracts/deployments/<id>.json, server side) resolved with
 * packages/shared `getNetwork`, and the wagmi chain = shared `toViemChain`. No chain id, RPC or address is typed in the dashboard.
 */
import {
  CONTRACT_NAMES,
  NETWORKS,
  explorerLink,
  getNetwork,
  toViemChain,
  type Address,
  type DeploymentFile,
  type NetworkConfig,
} from '@chainpe-aevum/shared/browser';
import type { Chain } from 'viem';
import type { NetworkResponse } from '../api/generated.ts';
import { bool, int, rec, str } from './view.ts';

export interface DashboardNetwork {
  cfg: NetworkConfig;
  chain: Chain;
  /** from /network */
  explorerUrl: string;
  faucetUrl: string;
  erc8004Canonical: boolean;
  /** the identity registry is Aevum's shared one, not deployed by ChainPe */
  identityShared: boolean;
  /** chain 44005 (or the local chain when allowed): wallet writes may target it */
  writable: boolean;
  /** why writes are off for this network (shown in the chain gate), null when writable */
  blockedReason: string | null;
  /** explorer verification records from the deployment file (contract name → https URL); absent = not recorded */
  verified: Record<string, string>;
}

export function networkFromApi(raw: NetworkResponse, opts: { allowLocalChain: boolean }): DashboardNetwork {
  const r = rec(raw);
  const id = str(r.id);
  const chainId = int(r.chainId);
  if (!id || chainId === undefined) throw new Error('The API /network response has no id or chainId.');
  const contracts = rec(r.contracts);
  const deployment: DeploymentFile = {
    network: id,
    chainId,
    erc8004Canonical: bool(r.erc8004Canonical) ?? false,
    identityShared: bool(r.identityShared) ?? false,
    contracts: Object.fromEntries(
      CONTRACT_NAMES.filter((n) => typeof contracts[n] === 'string').map((n) => [
        n,
        { address: contracts[n] as string },
      ]),
    ),
  };
  const deployedAtBlock = int(r.deployedAtBlock);
  if (deployedAtBlock !== undefined) deployment.deployedAtBlock = deployedAtBlock;
  const tokenAddress = str(rec(r.token).address);
  if (tokenAddress) deployment.token = { address: tokenAddress };
  const rpc = str(r.rpcUrl);
  const confirmations = int(r.confirmations);
  const cfg = getNetwork(id, {
    env: {
      ...(rpc ? { [id === 'local' ? 'LOCAL_RPC_URL' : 'AEVUM_RPC_URL']: rpc } : {}),
      ...(confirmations !== undefined ? { CHAINPE_CONFIRMATIONS: String(confirmations) } : {}),
    },
    deployment,
  });
  const explorerUrl = str(r.explorerUrl) ?? cfg.explorerUrl;
  cfg.explorerUrl = explorerUrl;

  const testnet = NETWORKS['aevum-testnet'];
  let blockedReason: string | null = null;
  if (cfg.chainId === testnet.chainId) {
    const expected = testnet.paymentTokens[0]?.address;
    const actual = cfg.paymentTokens[0]?.address;
    if (expected && actual && expected.toLowerCase() !== actual.toLowerCase())
      blockedReason = `The API reports tUSD8 at ${actual}, not ${expected}. Writes are disabled until this is resolved.`;
  } else if (cfg.chainId === NETWORKS.local.chainId) {
    if (!opts.allowLocalChain)
      blockedReason = 'This build does not write to the local chain (set VITE_ALLOW_LOCAL_CHAIN=1).';
  } else {
    blockedReason = `The API serves chain ${cfg.chainId}, which is not Aevum testnet (${testnet.chainId}).`;
  }

  return {
    cfg,
    chain: toViemChain(cfg),
    explorerUrl,
    faucetUrl: str(r.faucetUrl) ?? cfg.faucetUrl,
    erc8004Canonical: deployment.erc8004Canonical === true,
    identityShared: deployment.identityShared === true,
    writable: blockedReason === null,
    blockedReason,
    verified: Object.fromEntries(
      Object.entries(rec(r.verified)).filter(
        (kv): kv is [string, string] =>
          (CONTRACT_NAMES as readonly string[]).includes(kv[0]) &&
          typeof kv[1] === 'string' &&
          /^https:\/\//.test(kv[1]),
      ),
    ),
  };
}

/** Explorer link from the /network explorer; '' on chains without one (local). */
export function explorerHref(net: DashboardNetwork, kind: 'tx' | 'address', value: string): string {
  return explorerLink(net.cfg, kind, value);
}

export function contractAddress(net: DashboardNetwork, name: (typeof CONTRACT_NAMES)[number]): Address | undefined {
  return net.cfg.contracts[name];
}
