import { useState } from 'react';
import { encodeFunctionData, type Address } from 'viem';
import { paymentPolicyAbi } from '@chainpe-aevum/shared/browser';
import { useNet } from '../../app/NetworkContext.tsx';
import { useTx } from '../../hooks/useTx.ts';
import { shortHash } from '../../lib/format.ts';
import { Dialog } from '../ui/Dialog.tsx';

export function RevokeButton({
  sessionKey,
  disabled,
  invalidate,
}: {
  sessionKey: string;
  disabled: boolean;
  invalidate: readonly unknown[];
}) {
  const net = useNet();
  const tx = useTx();
  const [open, setOpen] = useState(false);
  const policy = net.cfg.contracts.paymentPolicy;
  const busy = ['wallet', 'pending', 'confirming'].includes(tx.state.step);
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => !busy && setOpen(o)}
      title="Revoke this session?"
      description={`Session key ${shortHash(sessionKey)} can never pay again: revocation is permanent and takes effect in the next block.`}
      trigger={
        <button type="button" className="btn btn-danger h-8" disabled={disabled || !policy}>
          Revoke
        </button>
      }
    >
      <div className="flex justify-end gap-2">
        <button type="button" className="btn" onClick={() => setOpen(false)} disabled={busy}>
          Keep it
        </button>
        <button
          type="button"
          className="btn btn-danger"
          disabled={busy}
          onClick={async () => {
            const r = await tx.send(
              'Revoke session',
              {
                to: policy!,
                data: encodeFunctionData({
                  abi: paymentPolicyAbi,
                  functionName: 'revokeSession',
                  args: [sessionKey as Address],
                }),
              },
              { invalidate: [invalidate as unknown[]] },
            );
            if (r) setOpen(false);
          }}
        >
          {busy ? 'Waiting for confirmation…' : 'Revoke session'}
        </button>
      </div>
    </Dialog>
  );
}
