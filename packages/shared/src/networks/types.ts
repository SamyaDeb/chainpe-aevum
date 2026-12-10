/** Network config types. */
import type { Address } from '../types.ts';

export type NetworkId = 'aevum-testnet' | 'local'; // add 'aevum' when mainnet launches (Feb 2027, per QDay)

export interface TokenConfig {
  symbol: 'tUSD8';
  address: Address;
  decimals: 6;
  eip712: { name: string; version: string }; // { name: 'tUSD8', version: '2' }
  supportsEip3009: boolean;
  supportsPermit: boolean;
}

/** Contract addresses from contracts/deployments/<id>.json (or CHAINPE_*_ADDRESS). undefined = not deployed. */
export interface DeploymentAddresses {
  identityRegistry?: Address;
  reputationRegistry?: Address;
  validationRegistry?: Address;
  serviceRegistry?: Address;
  chainPePayment?: Address;
  agentPaymentEscrow?: Address;
  paymentPolicy?: Address;
  trustScoreRegistry?: Address;
  deployedAtBlock?: number; // indexer start block
  erc8004Canonical: boolean; // false: not the canonical 0x8004… registries
  /**
   * true when identityRegistry is a registry ChainPe did not deploy and shares with everyone on the chain (Aevum: the one by the
   * tUSD8 deployer). Agents of strangers are then indexed too; agents registered before deployedAtBlock are not.
   */
  identityShared?: boolean;
  /** true when identityRegistry is the M1 temporary, non-ERC-8004 test registry, replaced in M2. */
  identityTemporary?: boolean;
  /**
   * Explorer verification records from the deployment file's `verified` map (`{ contractName: explorer URL }`, filled after
   * `forge verify-contract`, step 4). Only for addresses that came from the file (an env override drops it).
   */
  verified?: Partial<Record<ContractName, string>>;
}

export type ContractName = Exclude<
  keyof DeploymentAddresses,
  'deployedAtBlock' | 'erc8004Canonical' | 'identityShared' | 'identityTemporary' | 'verified'
>;

export interface NetworkConfig {
  id: NetworkId;
  displayName: string;
  chainId: number;
  caip2: `eip155:${number}`;
  rpcUrl: string; // env AEVUM_RPC_URL (aevum-testnet) / LOCAL_RPC_URL (local) overrides
  rpcFallbackUrl?: string; // env AEVUM_RPC_URL_FALLBACK
  wsUrl?: string;
  explorerUrl: string; // '' = no explorer (local)
  explorerApiUrl: string;
  faucetUrl: string;
  /** hosted ChainPe API (…/v1) used when the caller gives none; env CHAINPE_API_URL overrides ('' = no API). undefined: none (local) */
  apiUrl?: string;
  nativeCurrency: { name: 'tQDAY' | 'ETH'; symbol: 'tQDAY' | 'ETH'; decimals: 18 };
  evmVersion: 'shanghai';
  confirmations: number; // env CHAINPE_CONFIRMATIONS overrides
  supportsCdkBatchRpc: boolean; // zkevm_* finality RPCs
  paymentTokens: TokenConfig[];
  contracts: DeploymentAddresses;
  /** faucets: neutral funders for the trust funding graph (config `trust.neutralFunders`) */
  infra: {
    create2Deployer: Address;
    multicall3: Address;
    faucets?: Address[];
    /** ERC-8004 identity registry already on the chain, not deployed by ChainPe: a deploy input, the one in use is in the deployment file */
    identityRegistry?: Address;
    /** ERC-4337 EntryPoint v0.7 and Kernel v3.1 smart accounts; bundlerUrl: a public bundler for that EntryPoint, if the chain has one */
    erc4337?: { entryPoint: Address; kernelFactory: Address; kernelEcdsaValidator: Address; bundlerUrl?: string };
  };
}

/** A network before deployment data and env overrides are applied. The local token address is only known after a deploy. */
export interface NetworkDefinition extends Omit<NetworkConfig, 'paymentTokens' | 'contracts'> {
  paymentTokens: Array<Omit<TokenConfig, 'address'> & { address?: Address }>;
}
