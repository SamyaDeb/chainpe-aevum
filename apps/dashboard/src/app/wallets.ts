/**
 * Wallets offered by RainbowKit: MetaMask and any injected wallet, plus WalletConnect only when
 * VITE_WALLETCONNECT_PROJECT_ID is set. MetaMask is connected through its injected provider (no MetaMask SDK, no extra hosts in the CSP).
 */
import { connectorsForWallets, type Wallet } from '@rainbow-me/rainbowkit';
import { injectedWallet, walletConnectWallet } from '@rainbow-me/rainbowkit/wallets';
import { createConnector, type CreateConnectorFn } from 'wagmi';
import { injected } from 'wagmi/connectors';
import { env } from '../env.ts';

const METAMASK_ICON =
  'data:image/svg+xml;utf8,' +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 28 28"><rect width="28" height="28" rx="6" fill="#fff"/><path d="M6 7l7 5-1.3-3zM22 7l-7 5 1.3-3zM8 19l3 2 1-3zm12 0l-3 2-1-3zM9 12l1 4h8l1-4-5 2z" fill="#f6851a"/></svg>',
  );

function hasMetaMask(): boolean {
  const eth = (globalThis as { ethereum?: { isMetaMask?: boolean; providers?: Array<{ isMetaMask?: boolean }> } })
    .ethereum;
  return Boolean(eth?.isMetaMask || eth?.providers?.some((p) => p.isMetaMask));
}

const metaMaskInjectedWallet = (): Wallet => ({
  id: 'metaMask',
  name: 'MetaMask',
  rdns: 'io.metamask',
  iconUrl: METAMASK_ICON,
  iconBackground: '#fff',
  installed: hasMetaMask(),
  downloadUrls: { browserExtension: 'https://metamask.io/download' },
  createConnector: (details) =>
    createConnector((config) => ({ ...injected({ target: 'metaMask' })(config), ...details })),
});

/** `mockWallets` replaces the list in mock mode (src/api/mock/wallet.ts); a live build never contains it. */
export function walletConnectors(mockWallets?: Array<() => Wallet>): CreateConnectorFn[] {
  const wallets = mockWallets ?? [
    metaMaskInjectedWallet,
    injectedWallet,
    ...(env.walletConnectProjectId ? [walletConnectWallet] : []),
  ];
  return connectorsForWallets([{ groupName: 'Wallets', wallets }], {
    appName: 'ChainPe on Aevum',
    // only read by walletConnectWallet, which is listed only when the id is set
    projectId: env.walletConnectProjectId ?? 'walletconnect-disabled',
  });
}
