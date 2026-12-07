/** Emergency stop: PaymentPolicy.freeze() blocks every session of this owner. Typed confirmation (spec §3.10). */
import { useState } from 'react';
import { encodeFunctionData } from 'viem';
import { paymentPolicyAbi } from '@chainpe-aevum/shared/browser';
import { useNet } from '../../app/NetworkContext.tsx';
import { useTx } from '../../hooks/useTx.ts';
import { Dialog } from '../ui/Dialog.tsx';

export function FreezeAllButton({
  confirmPhrase,
  disabled,
  invalidate,
}: {
  confirmPhrase: string;
  disabled: boolean;
  invalidate: readonly unknown[];
}) {
  const net = useNet();
  const tx = useTx();
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState('');
  const policy = net.cfg.contracts.paymentPolicy;
  const busy = ['wallet', 'pending', 'confirming'].includes(tx.state.step);
  const match = typed.trim() === confirmPhrase;
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        if (busy) return;
        setOpen(o);
        setTyped('');
      }}
      title="Freeze all sessions"
      description="Every session key of yours stops paying in the next block. Your vault balance stays withdrawable. You can lift it later with unfreeze."
      trigger={
        <button type="button" className="btn btn-danger" disabled={disabled || !policy}>
          Freeze all
        </button>
      }
    >
      <label className="label" htmlFor="freeze-confirm">
        Type <span className="mono normal-case text-text">{confirmPhrase}</span> to confirm
      </label>
      <input
        id="freeze-confirm"
        className="input"
        autoComplete="off"
        value={typed}
        onChange={(e) => setTyped(e.target.value)}
      />
      <div className="mt-4 flex justify-end gap-2">
        <button type="button" className="btn" onClick={() => setOpen(false)} disabled={busy}>
          Cancel
        </button>
        <button
          type="button"
          className="btn btn-danger"
          disabled={!match || busy}
          onClick={async () => {
            const r = await tx.send(
              'Freeze all sessions',
              { to: policy!, data: encodeFunctionData({ abi: paymentPolicyAbi, functionName: 'freeze', args: [] }) },
              { invalidate: [invalidate as unknown[]] },
            );
            if (r) setOpen(false);
          }}
        >
          {busy ? 'Waiting for confirmation…' : 'Freeze all sessions'}
        </button>
      </div>
    </Dialog>
  );
}
