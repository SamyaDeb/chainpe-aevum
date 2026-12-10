/**
 * Loads /network, resolves it with packages/shared, and only then creates the wagmi config (one custom chain from `toViemChain`).
 * Mock mode swaps the RPC transport and the wallet for the in-memory ones in src/api/mock/wallet.ts.
 */
import { RainbowKitProvider, lightTheme, type Wallet } from '@rainbow-me/rainbowkit';
import { useQuery } from '@tanstack/react-query';
import { useMemo, type ReactNode } from 'react';
import { createConfig, custom, http, WagmiProvider, type Config } from 'wagmi';
import type { EIP1193Provider } from 'viem';
import { api } from '../api/client.ts';
import { env } from '../env.ts';
import { networkFromApi, type DashboardNetwork } from '../lib/network.ts';
import { ErrorState } from '../components/ui/ErrorState.tsx';
import { Skeleton } from '../components/ui/Skeleton.tsx';
import { NetworkContext } from './NetworkContext.tsx';
import { walletConnectors } from './wallets.ts';

interface Mock {
  provider: EIP1193Provider;
  wallet: () => Wallet;
}

async function load(): Promise<{ net: DashboardNetwork; mock: Mock | null }> {
  const raw = await api.call('network');
  const net = networkFromApi(raw, { allowLocalChain: env.allowLocalChain });
  // a literal comparison, so a live build drops the mock chunks entirely
  if (import.meta.env.VITE_MOCK === '1') {
    const m = await import('../api/mock/wallet.ts');
    const provider = m.mockProvider(net.cfg.chainId);
    return { net, mock: { provider, wallet: m.mockRainbowWallet(provider) } };
  }
  return { net, mock: null };
}

export function makeWagmiConfig(net: DashboardNetwork, mock: Mock | null): Config {
  return createConfig({
    chains: [net.chain],
    connectors: walletConnectors(mock ? [mock.wallet] : undefined),
    transports: { [net.chain.id]: mock ? custom(mock.provider) : http(net.cfg.rpcUrl) },
    multiInjectedProviderDiscovery: !mock,
    pollingInterval: mock ? 300 : 1_000,
    ssr: false,
  });
}

// the house style: ink-black actions on warm paper (src/styles/tokens.css)
const theme = lightTheme({
  accentColor: '#080503',
  accentColorForeground: '#FAFAF9',
  borderRadius: 'large',
  fontStack: 'system',
});

export function Boot({ children }: { children: ReactNode }) {
  const q = useQuery({
    queryKey: ['boot'],
    queryFn: load,
    staleTime: Infinity,
    gcTime: Infinity,
    refetchOnMount: false,
    refetchOnReconnect: false,
    retry: 1,
  });
  const config = useMemo(() => (q.data ? makeWagmiConfig(q.data.net, q.data.mock) : null), [q.data]);
  if (q.error)
    return (
      <div className="mx-auto max-w-xl p-6">
        <ErrorState error={q.error} onRetry={() => void q.refetch()} title="Cannot load the network configuration" />
      </div>
    );
  if (!q.data || !config)
    return (
      <div className="flex min-h-screen flex-col gap-4 p-6" aria-busy="true" aria-label="Loading network configuration">
        <Skeleton className="h-10 w-full" />
        <div className="grid gap-4 md:grid-cols-3">
          <Skeleton className="h-28" />
          <Skeleton className="h-28" />
          <Skeleton className="h-28" />
        </div>
      </div>
    );
  return (
    <NetworkContext.Provider value={q.data.net}>
      <WagmiProvider config={config} reconnectOnMount={!env.mock}>
        <RainbowKitProvider theme={theme} initialChain={q.data.net.chain} modalSize="compact">
          {children}
        </RainbowKitProvider>
      </WagmiProvider>
    </NetworkContext.Provider>
  );
}
