/**
 * Network resolution without Node built-ins, shared by the Node entry (`./index.ts`, which reads
 * contracts/deployments/<id>.json from disk) and the browser entry (`../browser.ts`, where the deployment comes from the API's /network).
 * Order of precedence per value: env override > deployment > network definition. Env names: "Shared".
 */
import { getAddress, isAddress } from 'viem';
import { ChainPeError, NetworkNotConfigured } from '../errors.ts';
import type { Address } from '../types.ts';
import { aevumTestnet } from './aevum-testnet.ts';
import { local } from './local.ts';
import type { ContractName, DeploymentAddresses, NetworkConfig, NetworkDefinition, NetworkId } from './types.ts';

export const NETWORKS: Readonly<Record<NetworkId, NetworkDefinition>> = { 'aevum-testnet': aevumTestnet, local };

/** Contract name → address override env var. */
export const CONTRACT_ENV: Readonly<Record<ContractName, string>> = {
  identityRegistry: 'CHAINPE_IDENTITY_REGISTRY_ADDRESS',
  reputationRegistry: 'CHAINPE_REPUTATION_REGISTRY_ADDRESS',
  validationRegistry: 'CHAINPE_VALIDATION_REGISTRY_ADDRESS',
  serviceRegistry: 'CHAINPE_SERVICE_REGISTRY_ADDRESS',
  chainPePayment: 'CHAINPE_PAYMENT_ADDRESS',
  agentPaymentEscrow: 'CHAINPE_ESCROW_ADDRESS',
  paymentPolicy: 'CHAINPE_POLICY_ADDRESS',
  trustScoreRegistry: 'CHAINPE_TRUST_REGISTRY_ADDRESS',
};
export const CONTRACT_NAMES = Object.keys(CONTRACT_ENV) as ContractName[];

/** The parts of contracts/deployments/<id>.json that config reads (full format). */
export interface DeploymentFile {
  network: string;
  chainId: number;
  deployedAtBlock?: number;
  token?: { address: string; symbol?: string; decimals?: number };
  erc8004Canonical?: boolean;
  identityShared?: boolean;
  identityTemporary?: boolean;
  contracts?: Partial<Record<ContractName, { address?: string; proxy?: string }>>;
  /** contract name → explorer URL of the verified source */
  verified?: Partial<Record<string, string>>;
}

export type Env = Readonly<Record<string, string | undefined>>;

export interface GetNetworkOptions {
  /** Node `getNetwork`: defaults to process.env. Browser `getNetwork`: defaults to {}. */
  env?: Env;
  /**
   * A parsed deployment file. When omitted: Node reads CHAINPE_DEPLOYMENT_FILE or contracts/deployments/<id>.json; the browser has none
   * (pass the API's /network contracts instead).
   */
  deployment?: DeploymentFile | null;
  /** Contracts that must be configured; a missing one throws NetworkNotConfigured. */
  require?: readonly ContractName[];
}

function toAddress(value: string, source: string): Address {
  if (!isAddress(value, { strict: false })) {
    throw new ChainPeError('VALIDATION_ERROR', `${source} is not an address: "${value}"`, { source });
  }
  return getAddress(value);
}

function nonEmpty(env: Env, name: string): string | undefined {
  const v = env[name]?.trim();
  return v ? v : undefined;
}

/** True for a URL on this machine (localhost, 127.0.0.0/8, ::1). */
export function isLoopbackUrl(url: string): boolean {
  try {
    return /^(localhost|127(\.\d{1,3}){3}|\[::1\])$/.test(new URL(url).hostname);
  } catch {
    return false;
  }
}

function parseConfirmations(value: string): number {
  if (!/^\d{1,4}$/.test(value) || parseInt(value, 10) < 1) {
    throw new ChainPeError('VALIDATION_ERROR', `CHAINPE_CONFIRMATIONS must be an integer 1..9999, got "${value}"`);
  }
  return parseInt(value, 10);
}

function contractsFrom(id: NetworkId, chainId: number, file: DeploymentFile | null, env: Env): DeploymentAddresses {
  const out: DeploymentAddresses = { erc8004Canonical: false };
  if (file) {
    if (file.chainId !== chainId || (file.network !== undefined && file.network !== id)) {
      throw new ChainPeError(
        'DEPLOYMENT_INVALID',
        `deployment file is for ${file.network} (chain ${file.chainId}), not ${id} (chain ${chainId})`,
        { expected: { id, chainId }, actual: { network: file.network, chainId: file.chainId } },
      );
    }
    for (const name of CONTRACT_NAMES) {
      const entry = file.contracts?.[name];
      const raw = entry?.proxy ?? entry?.address;
      if (raw) out[name] = toAddress(raw, `deployment ${name}`);
    }
    if (file.deployedAtBlock !== undefined) out.deployedAtBlock = file.deployedAtBlock;
    out.erc8004Canonical = file.erc8004Canonical === true;
    if (file.identityShared === true) out.identityShared = true;
    if (file.identityTemporary === true) out.identityTemporary = true;
  }
  const verified: Partial<Record<ContractName, string>> = {};
  for (const name of CONTRACT_NAMES) {
    const url = file?.verified?.[name];
    if (out[name] && typeof url === 'string' && /^https:\/\//.test(url)) verified[name] = url;
  }
  for (const name of CONTRACT_NAMES) {
    const v = nonEmpty(env, CONTRACT_ENV[name]);
    if (v) {
      const a = toAddress(v, CONTRACT_ENV[name]);
      if (a !== out[name]) delete verified[name]; // the record is for the file's address, not the override
      out[name] = a;
    }
  }
  if (Object.keys(verified).length > 0) out.verified = verified;
  return out;
}

/** Supplies the deployment when `opts.deployment` is not given (Node: the file on disk; browser: none). */
export type DeploymentLoader = (id: NetworkId, env: Env) => DeploymentFile | null;

/**
 * Resolve a network. Throws NetworkNotConfigured for an unknown id, a missing payment token address, or a missing
 * contract listed in `opts.require`. `opts.env` defaults to {} here; the Node `getNetwork` passes process.env.
 */
export function resolveNetwork(
  id: NetworkId | string | undefined,
  opts: GetNetworkOptions,
  loadDeployment: DeploymentLoader,
): NetworkConfig {
  const env = opts.env ?? {};
  const netId = (id ?? nonEmpty(env, 'CHAINPE_NETWORK') ?? 'aevum-testnet') as NetworkId;
  const def = NETWORKS[netId];
  if (!def) {
    throw new NetworkNotConfigured(`unknown network "${netId}". Known: ${Object.keys(NETWORKS).join(', ')}`, {
      network: netId,
    });
  }
  const file = opts.deployment !== undefined ? opts.deployment : loadDeployment(netId, env);

  const rpcEnv = netId === 'local' ? 'LOCAL_RPC_URL' : 'AEVUM_RPC_URL';
  const cfg: NetworkConfig = {
    ...def,
    rpcUrl: nonEmpty(env, rpcEnv) ?? def.rpcUrl,
    confirmations: nonEmpty(env, 'CHAINPE_CONFIRMATIONS')
      ? parseConfirmations(nonEmpty(env, 'CHAINPE_CONFIRMATIONS')!)
      : def.confirmations,
    paymentTokens: [],
    contracts: contractsFrom(netId, def.chainId, file, env),
  };
  // the hosted API is a default only for the real chain. With a local RPC (an anvil fork) it would answer about another state.
  const api = env.CHAINPE_API_URL !== undefined ? env.CHAINPE_API_URL.trim() : def.apiUrl;
  if (api && (env.CHAINPE_API_URL !== undefined || !isLoopbackUrl(cfg.rpcUrl))) cfg.apiUrl = api;
  else delete cfg.apiUrl;
  if (netId !== 'local') {
    const fallback = nonEmpty(env, 'AEVUM_RPC_URL_FALLBACK');
    const ws = nonEmpty(env, 'AEVUM_WS_URL');
    if (fallback) cfg.rpcFallbackUrl = fallback;
    if (ws) cfg.wsUrl = ws;
  }

  cfg.paymentTokens = def.paymentTokens.map((t, i) => {
    const override = i === 0 ? nonEmpty(env, 'CHAINPE_TOKEN_ADDRESS') : undefined;
    const fromFile = i === 0 ? file?.token?.address : undefined;
    const raw = override ?? fromFile ?? t.address;
    if (!raw) {
      throw new NetworkNotConfigured(
        `${t.symbol} is not deployed on ${netId} yet. Run the deploy script or set CHAINPE_TOKEN_ADDRESS.`,
        { network: netId, token: t.symbol },
      );
    }
    return { ...t, address: toAddress(raw, override ? 'CHAINPE_TOKEN_ADDRESS' : `${netId} token`) };
  });

  for (const name of opts.require ?? []) requireContract(cfg, name);
  return cfg;
}

/** The address of `name`, or NetworkNotConfigured with the spec message. */
export function requireContract(cfg: NetworkConfig, name: ContractName): Address {
  const addr = cfg.contracts[name];
  if (!addr) {
    throw new NetworkNotConfigured(
      `${name} is not deployed on ${cfg.id} yet. Run the deploy script or set ${CONTRACT_ENV[name]}.`,
      { network: cfg.id, contract: name },
    );
  }
  return addr;
}

/** The first payment token (tUSD8). */
export function paymentToken(cfg: NetworkConfig) {
  const t = cfg.paymentTokens[0];
  if (!t) throw new NetworkNotConfigured(`no payment token configured on ${cfg.id}`, { network: cfg.id });
  return t;
}

/** Explorer link for a tx or address; '' when the network has no explorer. */
export function explorerLink(cfg: NetworkConfig, kind: 'tx' | 'address', value: string): string {
  return cfg.explorerUrl ? `${cfg.explorerUrl}/${kind}/${value}` : '';
}
