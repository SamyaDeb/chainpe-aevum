/**
 * Chain gate: wallet writes only when the wallet is on the /network chain and that chain is
 * Aevum testnet 44005 (or the local chain when the build allows it). Switch first; if the wallet does not know the chain, add it.
 */
import { useCallback, useState } from 'react';
import { useAccount, useConfig, useSwitchChain } from 'wagmi';
import { getWalletClient } from 'wagmi/actions';
import { useNet } from '../app/NetworkContext.tsx';
import { decodeError } from '../lib/txErrors.ts';

export type GateReason = 'disconnected' | 'wrong-chain' | 'network-blocked' | null;

export interface ChainGate {
  ok: boolean;
  reason: GateReason;
  message: string;
  targetChainId: number;
  switchChain: () => Promise<void>;
  addChain: () => Promise<void>;
  busy: boolean;
  error: string | null;
}

export function useRequireChain(): ChainGate {
  const net = useNet();
  const config = useConfig();
  const { isConnected, chainId } = useAccount();
  const { switchChainAsync } = useSwitchChain();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reason: GateReason = !net.writable
    ? 'network-blocked'
    : !isConnected
      ? 'disconnected'
      : chainId !== net.cfg.chainId
        ? 'wrong-chain'
        : null;
  const message =
    reason === 'network-blocked'
      ? (net.blockedReason ?? 'Writes are disabled for this network.')
      : reason === 'disconnected'
        ? 'Connect a wallet to continue.'
        : reason === 'wrong-chain'
          ? `Your wallet is on chain ${chainId ?? '?'}. Switch to ${net.cfg.displayName} (${net.cfg.chainId}) to continue.`
          : '';

  const addChain = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      const wallet = await getWalletClient(config);
      await wallet.addChain({ chain: net.chain });
      await switchChainAsync({ chainId: net.cfg.chainId });
    } catch (e) {
      setError(decodeError(e).message);
    } finally {
      setBusy(false);
    }
  }, [config, net, switchChainAsync]);

  const switchChain = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      // wagmi's injected connector already falls back to wallet_addEthereumChain on 4902
      await switchChainAsync({ chainId: net.cfg.chainId });
    } catch (e) {
      setError(`${decodeError(e).message} Try "Add network to wallet".`);
    } finally {
      setBusy(false);
    }
  }, [net.cfg.chainId, switchChainAsync]);

  return { ok: reason === null, reason, message, targetChainId: net.cfg.chainId, switchChain, addChain, busy, error };
}
