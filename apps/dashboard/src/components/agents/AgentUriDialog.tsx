/**
 * AgentForm for updates: edit the registration JSON (or paste your own https/ipfs/data: URI) → the API
 * validates and stores it (POST /agents/registration-file) → the owner's wallet sends setAgentURI(agentId, uri). "Deactivate" is the
 * same transaction with `active: false` in the file (ERC-8004 has no separate deactivate call).
 */
import { useState } from 'react';
import { encodeFunctionData, type Address } from 'viem';
import { identityRegistryAbi } from '@chainpe-aevum/shared/browser';
import { ApiError, api } from '../../api/client.ts';
import { useNet } from '../../app/NetworkContext.tsx';
import { useTx } from '../../hooks/useTx.ts';
import { decodeError } from '../../lib/txErrors.ts';
import { Dialog } from '../ui/Dialog.tsx';
import { TxProgress } from '../ui/TxProgress.tsx';
import { useRegistrationDoc } from './RegistrationJsonViewer.tsx';

export function setAgentUriTx(registry: Address, agentId: string, uri: string) {
  return {
    to: registry,
    data: encodeFunctionData({ abi: identityRegistryAbi, functionName: 'setAgentURI', args: [BigInt(agentId), uri] }),
  };
}

export function AgentUriDialog({
  agentId,
  agentName,
  currentUri,
  mode,
  trigger,
}: {
  agentId: string;
  agentName: string | null | undefined;
  currentUri: string | null | undefined;
  mode: 'update' | 'deactivate';
  trigger: React.ReactNode;
}) {
  const net = useNet();
  const tx = useTx();
  const reg = useRegistrationDoc(currentUri);
  const registry = net.cfg.contracts.identityRegistry;
  const [open, setOpen] = useState(false);
  const [source, setSource] = useState<'json' | 'uri'>('json');
  const [text, setText] = useState('');
  const [uri, setUri] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const start = (o: boolean) => {
    setOpen(o);
    if (!o) return;
    tx.reset();
    setError(null);
    const base =
      reg.doc && typeof reg.doc === 'object'
        ? (reg.doc as Record<string, unknown>)
        : {
            type: 'https://eips.ethereum.org/EIPS/eip-8004#registration-v1',
            name: agentName ?? `agent-${agentId}`,
            description: '',
          };
    setText(JSON.stringify(mode === 'deactivate' ? { ...base, active: false } : base, null, 2));
    setUri('');
  };

  const submit = async () => {
    setError(null);
    if (!registry) return setError('The identity registry is not deployed on this network.');
    let target = uri.trim();
    setBusy(true);
    try {
      if (source === 'json') {
        let doc: unknown;
        try {
          doc = JSON.parse(text);
        } catch {
          return setError('The registration file is not valid JSON.');
        }
        const stored = await api.call('registrationFile', { body: doc as Record<string, unknown> });
        target = stored.uri;
      } else if (!/^(https:\/\/|ipfs:\/\/|data:application\/json)/.test(target)) {
        return setError('The URI must start with https://, ipfs:// or data:application/json.');
      }
      await tx.send(
        mode === 'deactivate' ? 'Deactivate agent' : 'Update agent metadata',
        setAgentUriTx(registry, agentId, target),
        {
          invalidate: [['agent', agentId], ['inspect', agentId], ['owner']],
        },
      );
    } catch (e) {
      setError(
        e instanceof ApiError && e.code === 'VALIDATION_ERROR'
          ? `${e.message}${Array.isArray(e.details.issues) ? `: ${(e.details.issues as unknown[]).map(String).join('; ')}` : ''}`
          : decodeError(e).message,
      );
    } finally {
      setBusy(false);
    }
  };

  const title = mode === 'deactivate' ? `Deactivate agent #${agentId}` : `Update metadata of agent #${agentId}`;
  return (
    <Dialog
      open={open}
      onOpenChange={start}
      title={title}
      wide
      trigger={trigger}
      description={
        mode === 'deactivate'
          ? 'Publishes the registration file with "active": false and points agentURI at it (setAgentURI). Discovery stops listing the agent; it can be re-activated the same way.'
          : 'The new file is validated by the API and stored content-addressed; your wallet then sends setAgentURI. Nothing changes until the transaction is confirmed.'
      }
    >
      <div className="flex flex-col gap-3">
        {mode === 'update' && (
          <div role="radiogroup" aria-label="Source" className="flex gap-3 text-sm">
            <label className="flex items-center gap-1">
              <input type="radio" checked={source === 'json'} onChange={() => setSource('json')} /> Edit the
              registration JSON
            </label>
            <label className="flex items-center gap-1">
              <input type="radio" checked={source === 'uri'} onChange={() => setSource('uri')} /> Use my own URI
            </label>
          </div>
        )}
        {source === 'json' ? (
          <div>
            <label className="label" htmlFor={`reg-${agentId}`}>
              Registration file (agent-registration.schema.json)
            </label>
            <textarea
              id={`reg-${agentId}`}
              className="input mono h-56 py-2 text-xs"
              value={text}
              onChange={(e) => setText(e.target.value)}
              spellCheck={false}
            />
          </div>
        ) : (
          <div>
            <label className="label" htmlFor={`uri-${agentId}`}>
              agentURI
            </label>
            <input
              id={`uri-${agentId}`}
              className="input mono"
              placeholder="https://my-agent.example/registration.json"
              value={uri}
              onChange={(e) => setUri(e.target.value)}
            />
          </div>
        )}
        {error && (
          <p role="alert" className="text-sm text-danger">
            {error}
          </p>
        )}
        <TxProgress state={tx.state} />
        <div className="flex justify-end gap-2">
          <button
            type="button"
            className={mode === 'deactivate' ? 'btn btn-danger' : 'btn btn-primary'}
            disabled={
              busy || tx.state.step === 'wallet' || tx.state.step === 'pending' || tx.state.step === 'confirming'
            }
            onClick={() => void submit()}
          >
            {mode === 'deactivate' ? 'Deactivate (setAgentURI)' : 'Store and send setAgentURI'}
          </button>
        </div>
      </div>
    </Dialog>
  );
}
