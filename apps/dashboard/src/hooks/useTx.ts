/**
 * useTx: send → "pending" toast with the hash → "confirming (k/n)" → "confirmed (n/n)" → success.
 * n = the network's confirmations (3 on Aevum). Nothing is reported as done before n blocks; the receipt is re-read at depth n
 * (same block hash) as the reorg check. Never optimistic: queries are invalidated only after confirmation.
 * Targets must be contracts from /network (PaymentPolicy, the token, ...): an unknown `to` is refused before the wallet opens.
 */
import { useQueryClient, type QueryKey } from '@tanstack/react-query';
import { useCallback, useState } from 'react';
import type { Address, Hex, TransactionReceipt } from 'viem';
import { useConfig } from 'wagmi';
import { getBlockNumber, getTransactionReceipt, sendTransaction, waitForTransactionReceipt } from 'wagmi/actions';
import { useNet } from '../app/NetworkContext.tsx';
import { useToast } from '../components/ui/Toast.tsx';
import type { DashboardNetwork } from '../lib/network.ts';
import { decodeError, type DecodedError } from '../lib/txErrors.ts';
import { useRequireChain } from './useRequireChain.ts';

export type TxStep = 'idle' | 'wallet' | 'pending' | 'confirming' | 'confirmed' | 'failed';
export interface TxState {
  step: TxStep;
  hash?: Hex;
  depth?: number;
  error?: DecodedError;
}
export interface TxRequest {
  to: Address | string;
  data: Hex | string;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function knownTarget(net: DashboardNetwork, to: string): boolean {
  const known = [
    ...Object.values(net.cfg.contracts).filter((v): v is Address => typeof v === 'string'),
    ...net.cfg.paymentTokens.map((t) => t.address),
  ].map((a) => a.toLowerCase());
  return known.includes(to.toLowerCase());
}

export function useTx() {
  const config = useConfig();
  const net = useNet();
  const toast = useToast();
  const qc = useQueryClient();
  const gate = useRequireChain();
  const [state, setState] = useState<TxState>({ step: 'idle' });

  const send = useCallback(
    async (
      label: string,
      tx: TxRequest,
      opts: { invalidate?: QueryKey[] } = {},
    ): Promise<{ hash: Hex; receipt: TransactionReceipt } | null> => {
      const fail = (error: DecodedError, id?: number) => {
        setState((s) => ({ ...s, step: 'failed', error }));
        if (id === undefined) toast.show({ tone: 'danger', title: `${label} failed`, body: error.message });
        else toast.update(id, { tone: 'danger', title: `${label} failed`, body: error.message });
        return null;
      };
      if (!gate.ok) return fail({ code: 'WRONG_CHAIN', message: gate.message });
      if (!/^0x[0-9a-fA-F]{40}$/.test(tx.to) || !knownTarget(net, tx.to))
        return fail({
          code: 'UNKNOWN_TARGET',
          message: `Refusing to send to ${tx.to}: not a contract in this network's configuration.`,
        });
      const chainId = net.cfg.chainId;
      const need = BigInt(net.cfg.confirmations);
      setState({ step: 'wallet' });
      const id = toast.show({ tone: 'info', title: `${label}: confirm in your wallet` });
      try {
        const hash = await sendTransaction(config, { to: tx.to as Address, data: tx.data as Hex, chainId });
        setState({ step: 'pending', hash });
        toast.update(id, { title: `${label}: pending`, hash });
        const receipt = await waitForTransactionReceipt(config, { hash, chainId, confirmations: 1 });
        if (receipt.status !== 'success')
          return fail(
            { code: 'REVERTED', message: `The transaction reverted in block ${receipt.blockNumber}. [REVERTED]` },
            id,
          );
        for (;;) {
          const head = await getBlockNumber(config, { chainId, cacheTime: 0 });
          const depth = head - receipt.blockNumber + 1n;
          const shown = depth > need ? need : depth;
          setState({ step: 'confirming', hash, depth: parseInt(shown.toString(), 10) });
          toast.update(id, { title: `${label}: confirming (${shown}/${need})` });
          if (depth >= need) break;
          await sleep(config.chains[0]?.id === chainId ? 500 : 1000);
        }
        const again = await getTransactionReceipt(config, { hash, chainId });
        if (again.blockHash !== receipt.blockHash)
          return fail(
            { code: 'REORGED', message: 'The block was reorganised; check the transaction again. [REORGED]' },
            id,
          );
        setState({ step: 'confirmed', hash, depth: parseInt(need.toString(), 10) });
        toast.update(id, { tone: 'ok', title: `${label}: confirmed (${need}/${need})` });
        await Promise.all((opts.invalidate ?? []).map((k) => qc.invalidateQueries({ queryKey: k })));
        return { hash, receipt };
      } catch (e) {
        return fail(decodeError(e, { faucetUrl: net.faucetUrl }), id);
      }
    },
    [config, gate.ok, gate.message, net, qc, toast],
  );

  return { send, state, reset: () => setState({ step: 'idle' }) };
}
