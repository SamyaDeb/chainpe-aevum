/** Owner vault (PaymentPolicy): balance, deposit (approve + deposit) and withdraw, sent from the owner's wallet via useTx. */
import { useState } from 'react';
import { encodeFunctionData } from 'viem';
import { fiatTokenAbi, paymentPolicyAbi } from '@chainpe-aevum/shared/browser';
import { useNet } from '../../app/NetworkContext.tsx';
import { useRequireChain } from '../../hooks/useRequireChain.ts';
import { useSession } from '../../hooks/useSession.tsx';
import { useTx } from '../../hooks/useTx.ts';
import { Amount } from '../ui/Amount.tsx';
import { AmountInput } from '../ui/AmountInput.tsx';
import { Card } from '../ui/Card.tsx';
import { Dialog } from '../ui/Dialog.tsx';

export function VaultBalanceCard({
  balance,
  frozen,
  sessionsKey,
}: {
  balance: bigint | null;
  frozen: boolean;
  sessionsKey: readonly unknown[];
}) {
  const net = useNet();
  const s = useSession();
  const gate = useRequireChain();
  const tx = useTx();
  const [mode, setMode] = useState<'deposit' | 'withdraw' | null>(null);
  const [amount, setAmount] = useState<bigint | null>(null);
  const policy = net.cfg.contracts.paymentPolicy;
  const token = net.cfg.paymentTokens[0]!.address;
  const canWrite = gate.ok && !s.mismatch && Boolean(policy);
  const busy = tx.state.step === 'wallet' || tx.state.step === 'pending' || tx.state.step === 'confirming';

  async function submit() {
    if (!policy || amount === null || amount === 0n) return;
    const invalidate = [sessionsKey as unknown[]];
    if (mode === 'deposit') {
      const a = await tx.send('Approve tUSD8 for the vault', {
        to: token,
        data: encodeFunctionData({ abi: fiatTokenAbi, functionName: 'approve', args: [policy, amount] }),
      });
      if (!a) return;
      const d = await tx.send(
        'Deposit to vault',
        { to: policy, data: encodeFunctionData({ abi: paymentPolicyAbi, functionName: 'deposit', args: [amount] }) },
        { invalidate },
      );
      if (d) setMode(null);
    } else {
      const w = await tx.send(
        'Withdraw from vault',
        { to: policy, data: encodeFunctionData({ abi: paymentPolicyAbi, functionName: 'withdraw', args: [amount] }) },
        { invalidate },
      );
      if (w) setMode(null);
    }
  }

  return (
    <Card title="Policy vault">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <div className="text-xs uppercase tracking-wide text-muted">Balance (indexed)</div>
          <div className="mt-1 text-2xl" data-testid="vault-balance">
            <Amount atomic={balance} />
          </div>
          {frozen && <div className="mt-1 text-sm text-danger">All sessions are frozen.</div>}
        </div>
        <div className="flex gap-2">
          <button type="button" className="btn btn-primary" disabled={!canWrite} onClick={() => setMode('deposit')}>
            Deposit
          </button>
          <button type="button" className="btn" disabled={!canWrite} onClick={() => setMode('withdraw')}>
            Withdraw
          </button>
        </div>
      </div>
      {!policy && (
        <p className="mt-2 text-sm text-warn">
          PaymentPolicy is not deployed on this network (no address in /network).
        </p>
      )}
      {policy && !gate.ok && <p className="mt-2 text-xs text-muted">{gate.message}</p>}
      <Dialog
        open={mode !== null}
        onOpenChange={(o) => !o && !busy && setMode(null)}
        title={mode === 'deposit' ? 'Deposit tUSD8 into the vault' : 'Withdraw tUSD8 from the vault'}
        description={
          mode === 'deposit'
            ? 'Two transactions from your wallet: approve, then deposit. The balance updates once the deposit is confirmed and indexed.'
            : 'Withdrawals always work, even when the protocol is paused.'
        }
      >
        <div className="flex flex-col gap-4">
          <AmountInput
            label="Amount"
            onChange={setAmount}
            {...(mode === 'withdraw' && balance !== null ? { max: balance } : {})}
          />
          <div className="flex justify-end gap-2">
            <button type="button" className="btn" onClick={() => setMode(null)} disabled={busy}>
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={amount === null || amount === 0n || busy || !canWrite}
              onClick={() => void submit()}
            >
              {busy ? 'Waiting for confirmation…' : mode === 'deposit' ? 'Approve and deposit' : 'Withdraw'}
            </button>
          </div>
        </div>
      </Dialog>
    </Card>
  );
}
