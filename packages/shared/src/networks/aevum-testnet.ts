/**
 * QDay Aevum testnet (chain 44005). The ONLY place these values may appear in code.
 * ChainPe contract addresses are NOT here: they come from contracts/deployments/aevum-testnet.json.
 */
import type { NetworkDefinition } from './types.ts';

export const aevumTestnet: NetworkDefinition = {
  id: 'aevum-testnet',
  displayName: 'QDay Aevum Testnet',
  chainId: 44005,
  caip2: 'eip155:44005',
  rpcUrl: 'https://rpc-test.qday.info',
  wsUrl: 'wss://rpc-test.qday.info', // PUBLISHED but does not upgrade to WebSocket: unused, services poll over HTTP
  explorerUrl: 'https://explorer-test.qday.info',
  explorerApiUrl: 'https://explorer-test.qday.info/api',
  faucetUrl: 'https://faucet.qday.info/en',
  apiUrl: 'https://aevum.189-72-154-215.sslip.io/v1', // hosted ChainPe API, the default of the CLI, MCP server and SDK
  nativeCurrency: { name: 'tQDAY', symbol: 'tQDAY', decimals: 18 },
  evmVersion: 'shanghai',
  confirmations: 3,
  supportsCdkBatchRpc: true,
  paymentTokens: [
    {
      symbol: 'tUSD8',
      address: '0x456569838f1d43009A91ebA4263147Afd7233483', // FiatToken-style proxy, §2
      decimals: 6,
      eip712: { name: 'tUSD8', version: '2' },
      supportsEip3009: true,
      supportsPermit: true,
    },
  ],
  infra: {
    create2Deployer: '0x4e59b44847b379578588920ca78fbf26c0b4956c',
    multicall3: '0xcA11bde05977b3631167028862bE2a173976CA11',
    // neutral funders for the trust funding graph: live tQDAY faucet,
    // tUSD8 faucet, and the old paused tQDAY faucet still linked from qday.io/official-links
    faucets: [
      '0x33d19Bde2e1798c13808f17BfBa1780b28e4bACC',
      '0x4551B2a3dE4F43e6613E23edf798Ab4FB0211564',
      '0xE5074CBbd046AFb491EB8692abD6cF7ECCC6dEE5',
    ],
    // ERC-8004 identity registry deployed by the tUSD8 deployer, version 2.0.0, open.
    // Whether QDay calls it official is UNVERIFIED.
    identityRegistry: '0xF45E7f39Caba1d2055f613970575a7e7069636Be',
    // proven by contracts/test/fork/QdayFork.t.sol test_kernelRegistersAgent
    erc4337: {
      entryPoint: '0x0000000071727De22E5E9d8BAf0edAc6f37da032',
      kernelFactory: '0xaac5D4240AF87249B3f71BC8E4A2cae074A3E419',
      kernelEcdsaValidator: '0x845ADb2C711129d4f3966735eD98a9F09fC4cE57',
      // QDay's public ERC-4337 bundler (Rundler). Checked 2026-12-09 by JSON-RPC: eth_chainId 0xabe5 (44005),
      // eth_supportedEntryPoints [EntryPoint v0.7 above], rundler_maxPriorityFeePerGas 1 gwei. No paymaster is published.
      bundlerUrl: 'https://bundler.qday.info',
    },
  },
};
