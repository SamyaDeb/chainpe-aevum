/**
 * Local anvil chain (`anvil --chain-id 31337 --hardfork shanghai`) with MockFiatToken.
 * The token address is only known after a local deploy: contracts/deployments/local.json `token.address` or CHAINPE_TOKEN_ADDRESS.
 */
import type { NetworkDefinition } from './types.ts';

export const local: NetworkDefinition = {
  id: 'local',
  displayName: 'Local anvil (shanghai)',
  chainId: 31337,
  caip2: 'eip155:31337',
  rpcUrl: 'http://127.0.0.1:8545',
  explorerUrl: '',
  explorerApiUrl: '',
  faucetUrl: '',
  nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 },
  evmVersion: 'shanghai',
  confirmations: 1,
  supportsCdkBatchRpc: false,
  paymentTokens: [
    {
      symbol: 'tUSD8',
      decimals: 6,
      eip712: { name: 'tUSD8', version: '2' }, // MockFiatToken uses the tUSD8 domain name/version
      supportsEip3009: true,
      supportsPermit: true,
    },
  ],
  infra: {
    create2Deployer: '0x4e59b44847b379578588920ca78fbf26c0b4956c', // anvil pre-deploys the Arachnid CREATE2 proxy
    multicall3: '0xcA11bde05977b3631167028862bE2a173976CA11', // not on plain anvil; only used when present
  },
};
