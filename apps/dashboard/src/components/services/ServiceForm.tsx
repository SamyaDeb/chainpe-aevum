/**
 * Publish / edit a service: the metadata document (service-metadata.schema.json) is validated and
 * stored by the API (POST /services/metadata → uri + keccak256 hash), then the owner's wallet sends publishService(agentId, input) or
 * updateService(serviceId, input) with that metadataURI + metadataHash. Same encoding as the SDK's Services.input().
 */
import { useState } from 'react';
import { encodeFunctionData, isAddress, keccak256, toBytes, type Address, type Hex } from 'viem';
import { serviceRegistryAbi } from '@chainpe-aevum/shared/browser';
import { ApiError, api } from '../../api/client.ts';
import type { Service } from '../../api/generated.ts';
import { useNet } from '../../app/NetworkContext.tsx';
import { useTx } from '../../hooks/useTx.ts';
import { exactDecimal } from '../../lib/amount.ts';
import { decodeError } from '../../lib/txErrors.ts';
import { arr, atomic, rec, str } from '../../lib/view.ts';
import { AmountInput } from '../ui/AmountInput.tsx';
import { Dialog } from '../ui/Dialog.tsx';
import { TxProgress } from '../ui/TxProgress.tsx';

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const SLUG = /^[a-z0-9-]{1,64}$/;
const CATEGORY = /^[a-z0-9-]{1,32}$/;

export interface ServiceDraft {
  agentId: string;
  name: string;
  category: string;
  title: string;
  description: string;
  price: bigint | null;
  modes: Array<'direct' | 'escrow'>;
  endpoint: string;
  completionWindowS: number;
  reviewWindowS: number;
  validator: string;
  minValidationScore: number;
  inputSchema: string;
  outputSchema: string;
}

/** The metadata document and the problems that stop a publish (shown next to the fields). */
export function buildMetadata(d: ServiceDraft): {
  doc: Record<string, unknown> | null;
  errors: Record<string, string>;
} {
  const errors: Record<string, string> = {};
  if (!SLUG.test(d.name)) errors.name = 'lower-case letters, digits and dashes (1–64)';
  if (!CATEGORY.test(d.category)) errors.category = 'lower-case letters, digits and dashes (1–32)';
  if (!d.title.trim()) errors.title = 'a title is required';
  if (d.price === null || d.price <= 0n) errors.price = 'a price above 0 is required';
  if (d.modes.length === 0) errors.modes = 'pick at least one payment mode';
  if (!/^https:\/\//.test(d.endpoint)) errors.endpoint = 'the endpoint must be an https:// URL';
  if (d.completionWindowS < 60 || d.completionWindowS > 2_592_000) errors.completionWindowS = '60 s to 30 days';
  if (d.reviewWindowS < 60 || d.reviewWindowS > 2_592_000) errors.reviewWindowS = '60 s to 30 days';
  if (d.validator && !isAddress(d.validator)) errors.validator = 'an address, or empty for none';
  if (d.minValidationScore < 0 || d.minValidationScore > 100) errors.minValidationScore = '0–100';
  const io = (key: 'inputSchema' | 'outputSchema', text: string) => {
    if (!text.trim()) return undefined;
    try {
      const s = JSON.parse(text) as unknown;
      if (!s || typeof s !== 'object' || Array.isArray(s)) throw new Error('not an object');
      return { mediaType: 'application/json', jsonSchema: s };
    } catch {
      errors[key] = 'must be a JSON object (a JSON Schema)';
      return undefined;
    }
  };
  const input = io('inputSchema', d.inputSchema);
  const output = io('outputSchema', d.outputSchema);
  if (Object.keys(errors).length) return { doc: null, errors };
  return {
    errors,
    doc: {
      schema: 'chainpe.service.v1',
      name: d.name,
      category: d.category,
      title: d.title.trim(),
      description: d.description.trim(),
      tags: [d.category],
      ...(input ? { input } : {}),
      ...(output ? { output } : {}),
      sla: { completionWindowS: d.completionWindowS },
      pricing: { token: 'tUSD8', amountAtomic: d.price!.toString(), display: `${exactDecimal(d.price!)} tUSD8` },
      paymentModes: d.modes,
      validator: d.validator ? d.validator : null,
    },
  };
}

export function serviceInput(d: ServiceDraft, meta: { uri: string; hash: Hex }) {
  return {
    name: d.name,
    price: d.price!,
    category: keccak256(toBytes(d.category)),
    modes: (d.modes.includes('direct') ? 1 : 0) | (d.modes.includes('escrow') ? 2 : 0),
    requiredValidator: (d.validator || ZERO_ADDRESS) as Address,
    minValidationScore: d.minValidationScore,
    completionWindow: d.completionWindowS,
    reviewWindow: d.reviewWindowS,
    endpoint: d.endpoint,
    metadataURI: meta.uri,
    metadataHash: meta.hash,
  };
}

function draftFrom(agentId: string, s?: Service): ServiceDraft {
  const m = rec(s?.metadata);
  const schemaText = (k: 'input' | 'output') => {
    const j = rec(m[k]).jsonSchema;
    return j ? JSON.stringify(j, null, 2) : '';
  };
  return {
    agentId: s?.agentId ?? agentId,
    name: s?.name ?? '',
    category: s?.category ?? str(m.category) ?? '',
    title: str(m.title) ?? '',
    description: str(m.description) ?? '',
    price: s ? atomic(s.priceAtomic) : null,
    modes: s ? [...s.modes] : ['escrow'],
    endpoint: s?.endpoint ?? '',
    completionWindowS: s?.completionWindowS ?? 600,
    reviewWindowS: s?.reviewWindowS ?? 120,
    validator: s?.validator ?? '',
    minValidationScore: typeof s?.minValidationScore === 'number' ? s.minValidationScore : 0,
    inputSchema: schemaText('input'),
    outputSchema: schemaText('output'),
  };
}

function Field({
  id,
  label,
  error,
  children,
  hint,
}: {
  id: string;
  label: string;
  error?: string;
  children: React.ReactNode;
  hint?: string;
}) {
  return (
    <div className="min-w-0">
      <label className="label" htmlFor={id}>
        {label}
      </label>
      {children}
      {error ? (
        <p className="mt-1 text-xs text-danger" id={`${id}-err`}>
          {error}
        </p>
      ) : hint ? (
        <p className="mt-1 text-xs text-muted">{hint}</p>
      ) : null}
    </div>
  );
}

export function ServiceForm({
  agents,
  service,
  trigger,
}: {
  agents: Array<{ agentId: string; name?: string | null }>;
  /** edit mode: the current service (its agent is fixed) */
  service?: Service;
  trigger: React.ReactNode;
}) {
  const net = useNet();
  const tx = useTx();
  const registry = net.cfg.contracts.serviceRegistry;
  const [open, setOpen] = useState(false);
  const [d, setD] = useState<ServiceDraft>(() => draftFrom(agents[0]?.agentId ?? '', service));
  const [shown, setShown] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (p: Partial<ServiceDraft>) => setD((x) => ({ ...x, ...p }));
  const built = buildMetadata(d);
  const errs = shown ? built.errors : {};
  const edit = Boolean(service);

  const submit = async () => {
    setShown(true);
    setError(null);
    if (!built.doc) return;
    if (!registry) return setError('The service registry is not deployed on this network.');
    setBusy(true);
    try {
      const meta = await api.call('uploadServiceMetadata', { body: built.doc });
      if (!/^(https|ipfs):\/\//.test(meta.uri))
        return setError(
          `ServiceRegistry accepts only https:// or ipfs:// metadata URIs; the API returned ${meta.uri}.`,
        );
      const input = serviceInput(d, { uri: meta.uri, hash: meta.hash as Hex });
      const data = service
        ? encodeFunctionData({
            abi: serviceRegistryAbi,
            functionName: 'updateService',
            args: [service.serviceId as Hex, input],
          })
        : encodeFunctionData({
            abi: serviceRegistryAbi,
            functionName: 'publishService',
            args: [BigInt(d.agentId), input],
          });
      await tx.send(
        edit ? 'Update service' : 'Publish service',
        { to: registry, data },
        {
          invalidate: [
            ['services'],
            ['inspect', d.agentId],
            ...(service ? [['service', service.serviceId.toLowerCase()]] : []),
          ],
        },
      );
    } catch (e) {
      setError(
        e instanceof ApiError && e.code === 'VALIDATION_ERROR'
          ? `${e.message}${Array.isArray(e.details.issues) ? `: ${arr(e.details.issues).map(String).join('; ')}` : ''}`
          : decodeError(e).message,
      );
    } finally {
      setBusy(false);
    }
  };

  const pre = 'svc';
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        setOpen(o);
        if (o) {
          tx.reset();
          setShown(false);
          setError(null);
          setD(draftFrom(agents[0]?.agentId ?? '', service));
        }
      }}
      wide
      trigger={trigger}
      title={edit ? `Edit service ${service!.name}` : 'Publish a service'}
      description="The metadata is stored first (its keccak256 becomes metadataHash); then your wallet sends the transaction. Nothing is listed until it is confirmed and indexed."
    >
      <form
        className="grid gap-3 sm:grid-cols-2"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
        noValidate
      >
        <Field id={`${pre}-agent`} label="Agent">
          <select
            id={`${pre}-agent`}
            className="input"
            value={d.agentId}
            disabled={edit}
            onChange={(e) => set({ agentId: e.target.value })}
          >
            {agents.map((a) => (
              <option key={a.agentId} value={a.agentId}>
                #{a.agentId} {a.name ?? ''}
              </option>
            ))}
          </select>
        </Field>
        <Field id={`${pre}-name`} label="Name (slug)" error={errs.name}>
          <input
            id={`${pre}-name`}
            className="input mono"
            value={d.name}
            onChange={(e) => set({ name: e.target.value.trim() })}
          />
        </Field>
        <Field id={`${pre}-category`} label="Category" error={errs.category}>
          <input
            id={`${pre}-category`}
            className="input mono"
            value={d.category}
            onChange={(e) => set({ category: e.target.value.trim() })}
          />
        </Field>
        <Field id={`${pre}-title`} label="Title" error={errs.title}>
          <input
            id={`${pre}-title`}
            className="input"
            value={d.title}
            maxLength={120}
            onChange={(e) => set({ title: e.target.value })}
          />
        </Field>
        <div className="sm:col-span-2">
          <Field id={`${pre}-desc`} label="Description">
            <textarea
              id={`${pre}-desc`}
              className="input h-20 py-2"
              maxLength={4000}
              value={d.description}
              onChange={(e) => set({ description: e.target.value })}
            />
          </Field>
        </div>
        <div>
          <AmountInput
            key={service?.serviceId ?? 'new'}
            label="Price"
            defaultValue={d.price !== null ? exactDecimal(d.price) : ''}
            onChange={(a) => set({ price: a })}
          />
          {errs.price && <p className="mt-1 text-xs text-danger">{errs.price}</p>}
        </div>
        <fieldset className="min-w-0">
          <legend className="label">Payment modes</legend>
          <div className="flex gap-4 text-sm">
            {(['escrow', 'direct'] as const).map((m) => (
              <label key={m} className="flex items-center gap-1">
                <input
                  type="checkbox"
                  checked={d.modes.includes(m)}
                  onChange={(e) => set({ modes: e.target.checked ? [...d.modes, m] : d.modes.filter((x) => x !== m) })}
                />
                {m}
              </label>
            ))}
          </div>
          {errs.modes && <p className="mt-1 text-xs text-danger">{errs.modes}</p>}
        </fieldset>
        <div className="sm:col-span-2">
          <Field id={`${pre}-endpoint`} label="Endpoint" error={errs.endpoint}>
            <input
              id={`${pre}-endpoint`}
              className="input mono"
              placeholder="https://my-agent.example/research"
              value={d.endpoint}
              onChange={(e) => set({ endpoint: e.target.value.trim() })}
            />
          </Field>
        </div>
        <Field id={`${pre}-cw`} label="Completion window (s)" error={errs.completionWindowS}>
          <input
            id={`${pre}-cw`}
            className="input mono"
            inputMode="numeric"
            value={String(d.completionWindowS)}
            onChange={(e) =>
              set({ completionWindowS: /^\d{1,7}$/.test(e.target.value) ? parseInt(e.target.value, 10) : 0 })
            }
          />
        </Field>
        <Field id={`${pre}-rw`} label="Review window (s)" error={errs.reviewWindowS}>
          <input
            id={`${pre}-rw`}
            className="input mono"
            inputMode="numeric"
            value={String(d.reviewWindowS)}
            onChange={(e) =>
              set({ reviewWindowS: /^\d{1,7}$/.test(e.target.value) ? parseInt(e.target.value, 10) : 0 })
            }
          />
        </Field>
        <Field id={`${pre}-val`} label="Required validator" error={errs.validator} hint="Empty = none.">
          <input
            id={`${pre}-val`}
            className="input mono"
            placeholder="0x…"
            value={d.validator}
            onChange={(e) => set({ validator: e.target.value.trim() })}
          />
        </Field>
        <Field id={`${pre}-mvs`} label="Min validation score" error={errs.minValidationScore}>
          <input
            id={`${pre}-mvs`}
            className="input mono"
            inputMode="numeric"
            value={String(d.minValidationScore)}
            onChange={(e) =>
              set({ minValidationScore: /^\d{1,3}$/.test(e.target.value) ? parseInt(e.target.value, 10) : 0 })
            }
          />
        </Field>
        <Field id={`${pre}-in`} label="Input JSON Schema (optional)" error={errs.inputSchema}>
          <textarea
            id={`${pre}-in`}
            className="input mono h-24 py-2 text-xs"
            spellCheck={false}
            value={d.inputSchema}
            onChange={(e) => set({ inputSchema: e.target.value })}
          />
        </Field>
        <Field id={`${pre}-out`} label="Output JSON Schema (optional)" error={errs.outputSchema}>
          <textarea
            id={`${pre}-out`}
            className="input mono h-24 py-2 text-xs"
            spellCheck={false}
            value={d.outputSchema}
            onChange={(e) => set({ outputSchema: e.target.value })}
          />
        </Field>
        <div className="flex flex-col gap-2 sm:col-span-2">
          {error && (
            <p role="alert" className="text-sm text-danger">
              {error}
            </p>
          )}
          <TxProgress state={tx.state} />
          <div className="flex justify-end">
            <button
              type="submit"
              className="btn btn-primary"
              disabled={busy || ['wallet', 'pending', 'confirming', 'confirmed'].includes(tx.state.step)}
            >
              {edit ? 'Store metadata and send updateService' : 'Store metadata and send publishService'}
            </button>
          </div>
        </div>
      </form>
    </Dialog>
  );
}
