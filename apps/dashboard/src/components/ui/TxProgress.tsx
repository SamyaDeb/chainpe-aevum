/** Inline state of a useTx send: never "done" before n/n confirmations (spec §4 "Tx UX"). */
import { useNet } from '../../app/NetworkContext.tsx';
import type { TxState } from '../../hooks/useTx.ts';
import { Hash } from './Hash.tsx';

export function TxProgress({ state }: { state: TxState }) {
  const net = useNet();
  if (state.step === 'idle') return null;
  const n = net.cfg.confirmations;
  const text =
    state.step === 'wallet'
      ? 'Confirm in your wallet…'
      : state.step === 'pending'
        ? 'Pending: waiting to be included…'
        : state.step === 'confirming'
          ? `Confirming (${state.depth ?? 0}/${n})…`
          : state.step === 'confirmed'
            ? `Confirmed (${n}/${n})`
            : (state.error?.message ?? 'Failed');
  return (
    <div
      role="status"
      data-testid="tx-progress"
      data-step={state.step}
      className={`flex flex-wrap items-center gap-2 text-sm ${state.step === 'failed' ? 'text-danger' : state.step === 'confirmed' ? 'text-ok' : 'text-muted'}`}
    >
      <span>{text}</span>
      {state.hash && <Hash value={state.hash} kind="tx" />}
      {state.step === 'failed' && state.error?.code && <span className="mono text-xs">{state.error.code}</span>}
    </div>
  );
}
