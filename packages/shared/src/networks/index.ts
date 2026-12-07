/**
 * getNetwork(): the single entry point for network values, Node flavour.
 * Order of precedence per value: env override > contracts/deployments/<id>.json > network definition.
 * The resolution itself is in ./config.ts (no Node built-ins, also used by the browser entry `@chainpe-aevum/shared/browser`).
 */
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ChainPeError } from '../errors.ts';
import { resolveNetwork, type DeploymentFile, type GetNetworkOptions } from './config.ts';
import type { NetworkConfig, NetworkId } from './types.ts';

export type * from './types.ts';
export { aevumTestnet } from './aevum-testnet.ts';
export { local } from './local.ts';
export {
  CONTRACT_ENV,
  CONTRACT_NAMES,
  NETWORKS,
  explorerLink,
  isLoopbackUrl,
  paymentToken,
  requireContract,
  resolveNetwork,
  type DeploymentFile,
  type DeploymentLoader,
  type Env,
  type GetNetworkOptions,
} from './config.ts';

/** <repo>/contracts/deployments/<id>.json, resolved from this file (packages/shared/src/networks). */
export function defaultDeploymentFile(id: NetworkId): string {
  return fileURLToPath(new URL(`../../../../contracts/deployments/${id}.json`, import.meta.url));
}

/**
 * The published npm packages (scripts/pack-npm.ts) have no contracts/ folder: the build replaces this identifier with
 * `{ '<network id>': <contracts/deployments/<id>.json> }`. In the repo it does not exist and the files are read from disk.
 */
declare const __CHAINPE_DEPLOYMENTS__: Partial<Record<NetworkId, DeploymentFile>> | undefined;

function defaultDeployment(id: NetworkId): DeploymentFile | null {
  if (typeof __CHAINPE_DEPLOYMENTS__ !== 'undefined') return __CHAINPE_DEPLOYMENTS__[id] ?? null;
  return readDeploymentFile(defaultDeploymentFile(id));
}

/** Reads a deployment file; null when it does not exist (nothing deployed yet). */
export function readDeploymentFile(path: string): DeploymentFile | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as DeploymentFile;
  } catch (cause) {
    throw new ChainPeError('DEPLOYMENT_INVALID', `cannot parse deployment file ${path}`, { path }, cause);
  }
}

function nonEmptyEnv(env: Readonly<Record<string, string | undefined>>, name: string): string | undefined {
  const v = env[name]?.trim();
  return v ? v : undefined;
}

/**
 * Resolve a network. Throws NetworkNotConfigured for an unknown id, a missing payment token address, or a missing
 * contract listed in `opts.require`. Without `opts.deployment` the deployment file is read from CHAINPE_DEPLOYMENT_FILE or
 * contracts/deployments/<id>.json (embedded in the npm packages).
 */
export function getNetwork(id?: NetworkId | string, opts: GetNetworkOptions = {}): NetworkConfig {
  return resolveNetwork(id, { ...opts, env: opts.env ?? process.env }, (netId, env) => {
    const file = nonEmptyEnv(env, 'CHAINPE_DEPLOYMENT_FILE');
    return file ? readDeploymentFile(file) : defaultDeployment(netId);
  });
}
