/**
 * Browser entry (`@chainpe-aevum/shared/browser`, apps/dashboard): the same helpers as the Node entry minus everything that needs Node
 * built-ins (deployment files on disk, Ajv schemas, safe-fetch). Network values still come only from `NETWORKS` + a deployment: in the
 * dashboard the deployment is the API's `/network` response, never a hard-coded address.
 */
import { resolveNetwork, type GetNetworkOptions } from './networks/config.ts';
import type { NetworkConfig, NetworkId } from './networks/types.ts';

export * from './errors.ts';
export * from './money.ts';
export * from './types.ts';
export type * from './networks/types.ts';
export { aevumTestnet } from './networks/aevum-testnet.ts';
export { local } from './networks/local.ts';
export {
  CONTRACT_ENV,
  CONTRACT_NAMES,
  NETWORKS,
  explorerLink,
  paymentToken,
  requireContract,
  resolveNetwork,
  type DeploymentFile,
  type DeploymentLoader,
  type Env,
  type GetNetworkOptions,
} from './networks/config.ts';
export * from './chain.ts';
export * from './intent.ts';
export * from './policy.ts';
export * from './abi.ts';
export * from './policy-config.ts';
export * from './x402.ts';

/**
 * Resolve a network in the browser. There is no deployment file and no process.env: pass `opts.deployment` (from the API's /network)
 * and, when the API reports a different RPC, `opts.env` (`AEVUM_RPC_URL` / `LOCAL_RPC_URL`). Without a deployment no ChainPe contract
 * is configured (the token falls back to the network definition, as in Node).
 */
export function getNetwork(id?: NetworkId | string, opts: GetNetworkOptions = {}): NetworkConfig {
  return resolveNetwork(id, opts, () => null);
}
