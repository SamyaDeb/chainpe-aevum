/**
 * WalletSetFlow: two signatures, like `chainpe agent wallet set`.
 *   1. the NEW wallet signs EIP-712 AgentWalletSet { agentId, newWallet, owner, deadline } (deadline = latest block + 240 s; the
 *      registry accepts at most 5 min). Either connect that wallet here, or sign elsewhere and paste the signature.
 *   2. the OWNER sends setAgentWallet(agentId, newWallet, deadline, signature).
 * The signature is recovered locally before step 2, so a wrong account or a stale deadline never costs a transaction.
 */
import { useEffect, useState } from 'react';
import { encodeFunctionData, getAddress, isAddress, verifyTypedData, type Address, type Hex } from 'viem';
import { useAccount, useConfig, useSignTypedData } from 'wagmi';
import { getBlock } from 'wagmi/actions';
import { identityRegistryAbi } from '@chainpe-aevum/shared/browser';
import { useNet } from '../../app/NetworkContext.tsx';
import { env } from '../../env.ts';
import { useTx } from '../../hooks/useTx.ts';
import { duration } from '../../lib/format.ts';
import { decodeError } from '../../lib/txErrors.ts';
import { CopyButton } from '../ui/CopyButton.tsx';
import { Dialog } from '../ui/Dialog.tsx';
import { Hash } from '../ui/Hash.tsx';
import { TxProgress } from '../ui/TxProgress.tsx';

export const WALLET_SET_TTL_S = 240n;

export function agentWalletSetTypedData(
  o: { chainId: number; identityRegistry: Address },
  m: { agentId: bigint; newWallet: Address; owner: Address; deadline: bigint },
) {
  return {
    domain: {
      name: 'ERC8004IdentityRegistry',
      version: '1',
      chainId: o.chainId,
      verifyingContract: o.identityRegistry,
    },
    types: {
      AgentWalletSet: [
        { name: 'agentId', type: 'uint256' },
        { name: 'newWallet', type: 'address' },
        { name: 'owner', type: 'address' },
        { name: 'deadline', type: 'uint256' },
      ],
    },
    primaryType: 'AgentWalletSet' as const,
    message: m,
  };
}

/** Does `signature` recover to `newWallet` for this AgentWalletSet? */
export async function checkWalletSignature(
  typed: ReturnType<typeof agentWalletSetTypedData>,
  signature: string,
): Promise<boolean> {
  if (!/^0x[0-9a-fA-F]{130}$/.test(signature)) return false;
  try {
    return await verifyTypedData({ ...typed, address: typed.message.newWallet, signature: signature as Hex });
  } catch {
    return false;
  }
}

const toJson = (t: ReturnType<typeof agentWalletSetTypedData>) =>
  JSON.stringify(
    { ...t, message: { ...t.message, agentId: t.message.agentId.toString(), deadline: t.message.deadline.toString() } },
    null,
    2,
  );

export function WalletSetFlow({
  agentId,
  owner,
  currentWallet,
  trigger,
}: {
  agentId: string;
  owner: string;
  currentWallet: string | null | undefined;
  trigger: React.ReactNode;
}) {
  const net = useNet();
  const config = useConfig();
  const tx = useTx();
  const { address } = useAccount();
  const { signTypedDataAsync } = useSignTypedData();
  const registry = net.cfg.contracts.identityRegistry;
  const [open, setOpen] = useState(false);
  const [wallet, setWallet] = useState('');
  const [typed, setTyped] = useState<ReturnType<typeof agentWalletSetTypedData> | null>(null);
  const [sig, setSig] = useState('');
  const [sigOk, setSigOk] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    if (!typed) return undefined;
    const t = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 1000);
    return () => clearInterval(t);
  }, [typed]);

  const left = typed ? parseInt((typed.message.deadline - BigInt(now)).toString(), 10) : 0;
  const expired = typed !== null && left <= 0;
  const isOwner = Boolean(address && address.toLowerCase() === owner.toLowerCase());
  const valid = isAddress(wallet);
  const step = !typed ? 1 : !sigOk ? 2 : 3;

  const reset = (o: boolean) => {
    setOpen(o);
    if (!o) return;
    tx.reset();
    setWallet(address && address.toLowerCase() !== currentWallet?.toLowerCase() ? address : '');
    setTyped(null);
    setSig('');
    setSigOk(null);
    setError(null);
  };

  const prepare = async () => {
    setError(null);
    if (!registry) return setError('The identity registry is not deployed on this network.');
    try {
      const block = await getBlock(config, { chainId: net.cfg.chainId });
      setNow(Math.floor(Date.now() / 1000));
      setTyped(
        agentWalletSetTypedData(
          { chainId: net.cfg.chainId, identityRegistry: registry },
          {
            agentId: BigInt(agentId),
            newWallet: getAddress(wallet),
            owner: getAddress(owner),
            deadline: block.timestamp + WALLET_SET_TTL_S,
          },
        ),
      );
      setSig('');
      setSigOk(null);
    } catch (e) {
      setError(decodeError(e).message);
    }
  };

  const accept = async (signature: string) => {
    if (!typed) return;
    setSig(signature);
    // mock mode: the in-memory wallet returns placeholder signatures that recover to no account
    const ok = env.mock ? /^0x[0-9a-fA-F]{130}$/.test(signature) : await checkWalletSignature(typed, signature);
    setSigOk(ok);
    if (!ok) setError(`The signature does not recover to ${typed.message.newWallet}. Sign with that wallet.`);
    else setError(null);
  };

  const signHere = async () => {
    if (!typed) return;
    setError(null);
    try {
      await accept(await signTypedDataAsync(typed));
    } catch (e) {
      setError(decodeError(e).message);
    }
  };

  const send = async () => {
    if (!typed || !registry) return;
    await tx.send(
      'Set agent wallet',
      {
        to: registry,
        data: encodeFunctionData({
          abi: identityRegistryAbi,
          functionName: 'setAgentWallet',
          args: [typed.message.agentId, typed.message.newWallet, typed.message.deadline, sig as Hex],
        }),
      },
      { invalidate: [['agent', agentId], ['inspect', agentId], ['owner']] },
    );
  };

  const connectedIsWallet = Boolean(
    typed && address && address.toLowerCase() === typed.message.newWallet.toLowerCase(),
  );
  return (
    <Dialog
      open={open}
      onOpenChange={reset}
      wide
      trigger={trigger}
      title={`Set the wallet of agent #${agentId}`}
      description="Payments to this agent go to its agentWallet. The new wallet proves control with a signature; then the owner sends the transaction."
    >
      <ol className="flex flex-col gap-4" aria-label="Wallet set steps">
        <li data-step="1" data-state={step > 1 ? 'done' : 'current'}>
          <h3 className="mb-1 text-sm font-medium">1. New wallet address</h3>
          <div className="flex flex-wrap gap-2">
            <input
              className="input mono min-w-0 flex-1"
              aria-label="New wallet address"
              placeholder="0x…"
              value={wallet}
              disabled={step > 1}
              onChange={(e) => setWallet(e.target.value.trim())}
            />
            {step === 1 ? (
              <button type="button" className="btn btn-primary" disabled={!valid} onClick={() => void prepare()}>
                Prepare signature
              </button>
            ) : (
              <button type="button" className="btn" onClick={() => setTyped(null)}>
                Change
              </button>
            )}
          </div>
          {currentWallet && <p className="mt-1 text-xs text-muted">Current wallet: {currentWallet}</p>}
        </li>
        {typed && (
          <li data-step="2" data-state={sigOk ? 'done' : 'current'}>
            <h3 className="mb-1 text-sm font-medium">2. The new wallet signs AgentWalletSet</h3>
            <p className="text-sm text-muted">
              Expires in <span className="mono">{expired ? 'expired' : duration(left)}</span> (deadline = block time +{' '}
              {WALLET_SET_TTL_S.toString()} s).
            </p>
            {connectedIsWallet ? (
              <button
                type="button"
                className="btn btn-primary mt-2"
                disabled={expired || sigOk === true}
                onClick={() => void signHere()}
              >
                Sign with the connected wallet
              </button>
            ) : (
              <p className="mt-1 text-sm">
                Switch your wallet to <Hash value={typed.message.newWallet} kind="address" />, or sign this typed data
                with that wallet elsewhere and paste the signature.
              </p>
            )}
            <details className="mt-2 rounded-input border border-border">
              <summary className="cursor-pointer px-3 py-1 text-xs text-muted">Typed data (EIP-712)</summary>
              <div className="relative p-2">
                <div className="absolute right-1 top-1">
                  <CopyButton value={toJson(typed)} label="Copy typed data" />
                </div>
                <pre className="mono max-h-48 overflow-auto whitespace-pre-wrap break-all text-xs">{toJson(typed)}</pre>
              </div>
            </details>
            <label className="label mt-2" htmlFor={`sig-${agentId}`}>
              Signature
            </label>
            <input
              id={`sig-${agentId}`}
              className="input mono"
              placeholder="0x… (65 bytes)"
              value={sig}
              onChange={(e) => void accept(e.target.value.trim())}
            />
            {sigOk && <p className="mt-1 text-sm text-ok">Signature checked: it recovers to the new wallet.</p>}
          </li>
        )}
        {typed && sigOk && (
          <li data-step="3" data-state={tx.state.step === 'confirmed' ? 'done' : 'current'}>
            <h3 className="mb-1 text-sm font-medium">3. The owner sends setAgentWallet</h3>
            {!isOwner && (
              <p className="text-sm text-warn">
                Switch your wallet back to the owner <Hash value={owner} kind="address" /> to send the transaction.
              </p>
            )}
            <button
              type="button"
              className="btn btn-primary mt-2"
              disabled={!isOwner || expired || ['wallet', 'pending', 'confirming', 'confirmed'].includes(tx.state.step)}
              onClick={() => void send()}
            >
              Send setAgentWallet
            </button>
            <div className="mt-2">
              <TxProgress state={tx.state} />
            </div>
          </li>
        )}
      </ol>
      {expired && tx.state.step !== 'confirmed' && (
        <p role="alert" className="mt-3 text-sm text-danger">
          The signature deadline passed. Prepare a new signature.
        </p>
      )}
      {error && (
        <p role="alert" className="mt-3 text-sm text-danger">
          {error}
        </p>
      )}
    </Dialog>
  );
}
