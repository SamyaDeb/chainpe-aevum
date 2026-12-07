/**
 * Create-session wizard: 1 agent + session key → 2 preset → 3 limits → 4 allowlists → review.
 * The review shows the SessionConfig the API validated AND decodes the createSession calldata it returned; signing is allowed only
 * when both are identical and the target is the PaymentPolicy from /network. The owner sends each tx from the wallet (useTx).
 */
import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { decodeFunctionData, isAddress } from 'viem';
import {
  paymentPolicyAbi,
  sessionConfigFromJson,
  sessionConfigToJson,
  type PolicyPreset,
  type SessionConfigJson,
} from '@chainpe-aevum/shared/browser';
import { api } from '../../api/client.ts';
import type { PrepareSessionResponse, Tx } from '../../api/generated.ts';
import { useNet } from '../../app/NetworkContext.tsx';
import { useRequireChain } from '../../hooks/useRequireChain.ts';
import { useSession } from '../../hooks/useSession.tsx';
import { useTx } from '../../hooks/useTx.ts';
import { AmountInput } from '../ui/AmountInput.tsx';
import { Dialog } from '../ui/Dialog.tsx';
import { ErrorState } from '../ui/ErrorState.tsx';
import { SessionConfigTable } from './configView.tsx';
import { PresetPicker } from './PresetPicker.tsx';

const STEPS = ['Agent', 'Preset', 'Limits', 'Allowlists', 'Review'] as const;

export interface CalldataCheck {
  ok: boolean;
  problems: string[];
}

/** The createSession tx must target PaymentPolicy and encode exactly `config` for `sessionKey`. */
export function checkCreateSessionTx(
  tx: Tx,
  policy: string | undefined,
  sessionKey: string,
  config: Record<string, unknown>,
): CalldataCheck {
  const problems: string[] = [];
  if (!policy || tx.to.toLowerCase() !== policy.toLowerCase())
    problems.push(`the transaction goes to ${tx.to}, not the PaymentPolicy in /network`);
  try {
    const d = decodeFunctionData({ abi: paymentPolicyAbi, data: tx.data as `0x${string}` });
    if (d.functionName !== 'createSession') problems.push(`the transaction calls ${d.functionName}, not createSession`);
    const [key, cfg] = (d.args ?? []) as readonly [string, Record<string, unknown>];
    if (String(key).toLowerCase() !== sessionKey.toLowerCase())
      problems.push('the session key in the calldata differs');
    const decoded = sessionConfigToJson(sessionConfigFromJson(cfg));
    const shown = sessionConfigToJson(sessionConfigFromJson(config));
    for (const k of Object.keys(shown) as Array<keyof SessionConfigJson>)
      if (String(decoded[k]) !== String(shown[k]))
        problems.push(`${k}: shown ${String(shown[k])}, calldata ${String(decoded[k])}`);
  } catch (e) {
    problems.push(`cannot decode the calldata (${e instanceof Error ? e.message : String(e)})`);
  }
  return { ok: problems.length === 0, problems };
}

const parseIds = (s: string) =>
  s
    .split(/[\s,]+/)
    .map((x) => x.trim())
    .filter(Boolean);

export function SessionWizard({
  agents,
  onDone,
  invalidate,
}: {
  agents: Array<{ agentId: string; name?: string | undefined }>;
  onDone?: () => void;
  invalidate: readonly unknown[];
}) {
  const net = useNet();
  const s = useSession();
  const gate = useRequireChain();
  const tx = useTx();
  const [open, setOpen] = useState(false);
  const [step, setStep] = useState(0);
  const [agentId, setAgentId] = useState(agents[0]?.agentId ?? '');
  const [sessionKey, setSessionKey] = useState('');
  const [preset, setPreset] = useState<PolicyPreset>('standard');
  const [maxPerTx, setMaxPerTx] = useState<bigint | null>(1_000_000n);
  const [dailyCap, setDailyCap] = useState<bigint | null>(5_000_000n);
  const [totalCap, setTotalCap] = useState<bigint | null>(20_000_000n);
  const [approvalAbove, setApprovalAbove] = useState<bigint | null>(null);
  const [days, setDays] = useState('7');
  const [escrowOnly, setEscrowOnly] = useState(false);
  const [recipients, setRecipients] = useState('');
  const [categories, setCategories] = useState('');
  const [sending, setSending] = useState(false);

  const prepare = useMutation({
    mutationFn: async (): Promise<PrepareSessionResponse> => {
      const expiry = BigInt(Math.floor(Date.now() / 1000)) + BigInt(parseInt(days, 10)) * 86_400n;
      const rec = parseIds(recipients);
      const cats = parseIds(categories);
      return api.call('prepareSession', {
        body: {
          agentId,
          sessionKey,
          preset,
          config: {
            maxPerTx: maxPerTx!.toString(),
            dailyCap: dailyCap!.toString(),
            totalCap: totalCap!.toString(),
            expiry: expiry.toString(),
            ...(approvalAbove !== null ? { approvalThreshold: approvalAbove.toString() } : {}),
            ...(escrowOnly ? { escrowOnly: true } : {}),
          },
          ...(rec.length ? { recipients: rec } : {}),
          ...(cats.length ? { categories: cats } : {}),
        },
      });
    },
  });

  const keyOk = isAddress(sessionKey);
  const keyIsOwner = keyOk && s.address?.toLowerCase() === sessionKey.toLowerCase();
  const limitsOk =
    maxPerTx !== null &&
    dailyCap !== null &&
    totalCap !== null &&
    maxPerTx > 0n &&
    dailyCap >= maxPerTx &&
    totalCap >= dailyCap;
  const idsOk =
    parseIds(recipients).every((x) => /^\d{1,78}$/.test(x)) &&
    parseIds(categories).every((x) => /^[a-z0-9][a-z0-9.-]{0,63}$|^0x[0-9a-fA-F]{64}$/.test(x));
  const canNext = [Boolean(agentId) && keyOk && !keyIsOwner, true, limitsOk, idsOk][step] ?? false;
  const check = prepare.data
    ? checkCreateSessionTx(
        prepare.data.tx,
        net.cfg.contracts.paymentPolicy,
        sessionKey,
        prepare.data.config as Record<string, unknown>,
      )
    : null;

  function reset() {
    setStep(0);
    prepare.reset();
    tx.reset();
  }

  async function signAndSend() {
    if (!prepare.data || !check?.ok) return;
    setSending(true);
    try {
      const txs = prepare.data.txs;
      for (let i = 0; i < txs.length; i++) {
        const t = txs[i]!;
        const r = await tx.send(
          `${i + 1}/${txs.length} ${t.description?.split('(')[0] ?? 'transaction'}`,
          t,
          i === txs.length - 1 ? { invalidate: [invalidate as unknown[]] } : {},
        );
        if (!r) return;
      }
      setOpen(false);
      reset();
      onDone?.();
    } finally {
      setSending(false);
    }
  }

  return (
    <Dialog
      wide
      open={open}
      onOpenChange={(o) => {
        if (sending) return;
        setOpen(o);
        if (!o) reset();
      }}
      title="Create a spending session"
      description="A session key lets your agent pay from your vault within limits the contract enforces."
      trigger={
        <button type="button" className="btn btn-primary" disabled={agents.length === 0 || s.mismatch}>
          New session
        </button>
      }
    >
      <ol className="mb-4 flex flex-wrap gap-1 text-xs" aria-label="Steps">
        {STEPS.map((label, i) => (
          <li
            key={label}
            aria-current={i === step ? 'step' : undefined}
            className={`rounded-full border px-2 py-0.5 ${i === step ? 'border-accent text-accent' : i < step ? 'border-ok/50 text-ok' : 'border-border text-muted'}`}
          >
            {i < 4 ? `${i + 1}. ` : ''}
            {label}
          </li>
        ))}
      </ol>

      {step === 0 && (
        <div className="flex flex-col gap-4">
          <div>
            <label className="label" htmlFor="w-agent">
              Paying agent
            </label>
            <select id="w-agent" className="input" value={agentId} onChange={(e) => setAgentId(e.target.value)}>
              {agents.map((a) => (
                <option key={a.agentId} value={a.agentId}>
                  #{a.agentId} {a.name ?? ''}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="label" htmlFor="w-key">
              Session key address
            </label>
            <input
              id="w-key"
              className="input mono"
              placeholder="0x…"
              autoComplete="off"
              spellCheck={false}
              value={sessionKey}
              onChange={(e) => setSessionKey(e.target.value.trim())}
              aria-invalid={sessionKey !== '' && !keyOk ? true : undefined}
            />
            <p className={`mt-1 text-xs ${sessionKey && (!keyOk || keyIsOwner) ? 'text-danger' : 'text-muted'}`}>
              {sessionKey && !keyOk
                ? 'Not an address.'
                : keyIsOwner
                  ? 'Use a separate key for the agent, not your owner wallet.'
                  : "The agent's own key (e.g. `chainpe keys new` on the agent's machine, then `chainpe keys export-address`). Its private key never comes here."}
            </p>
          </div>
        </div>
      )}
      {step === 1 && <PresetPicker value={preset} onChange={setPreset} />}
      {step === 2 && (
        <div className="grid gap-4 sm:grid-cols-2">
          <AmountInput label="Max per payment" defaultValue="1" onChange={setMaxPerTx} />
          <AmountInput label="Daily cap" defaultValue="5" onChange={setDailyCap} hint="Resets at 00:00 UTC." />
          <AmountInput label="Total cap" defaultValue="20" onChange={setTotalCap} hint="Over the session's lifetime." />
          <AmountInput
            label="Ask me above (optional)"
            defaultValue=""
            onChange={setApprovalAbove}
            hint="Empty: no amount threshold."
          />
          <div>
            <label className="label" htmlFor="w-exp">
              Expires in
            </label>
            <select id="w-exp" className="input" value={days} onChange={(e) => setDays(e.target.value)}>
              {['1', '7', '30', '90'].map((d) => (
                <option key={d} value={d}>
                  {d} day{d === '1' ? '' : 's'}
                </option>
              ))}
            </select>
          </div>
          <label className="flex items-center gap-2 self-end pb-2 text-sm">
            <input type="checkbox" checked={escrowOnly} onChange={(e) => setEscrowOnly(e.target.checked)} />
            Escrow only
          </label>
          {!limitsOk && (
            <p className="text-sm text-danger sm:col-span-2">
              Max per payment must be above 0, the daily cap at least that, and the total cap at least the daily cap.
            </p>
          )}
        </div>
      )}
      {step === 3 && (
        <div className="flex flex-col gap-4">
          <div>
            <label className="label" htmlFor="w-rec">
              Allowed recipients (agent ids, optional)
            </label>
            <input
              id="w-rec"
              className="input mono"
              placeholder="7, 12"
              value={recipients}
              onChange={(e) => setRecipients(e.target.value)}
            />
          </div>
          <div>
            <label className="label" htmlFor="w-cat">
              Allowed categories (slugs, optional)
            </label>
            <input
              id="w-cat"
              className="input mono"
              placeholder="research, summarize"
              value={categories}
              onChange={(e) => setCategories(e.target.value)}
            />
          </div>
          <p className="text-xs text-muted">
            Empty lists = any recipient / category. A non-empty list turns the allowlist on.
          </p>
          {!idsOk && <p className="text-sm text-danger">Agent ids are numbers; categories are lower-case slugs.</p>}
        </div>
      )}
      {step === 4 && (
        <div className="flex flex-col gap-3">
          {prepare.isPending && <p className="text-sm text-muted">Validating with the API…</p>}
          {prepare.isError && <ErrorState error={prepare.error} title="The API rejected this session" />}
          {prepare.data && check && (
            <>
              <p className="text-sm">This is the exact SessionConfig you will sign into PaymentPolicy.createSession:</p>
              <SessionConfigTable config={prepare.data.config as Record<string, unknown>} />
              {check.ok ? (
                <p className="text-sm text-ok" data-testid="calldata-check">
                  ✓ Matches the decoded createSession calldata, sent to PaymentPolicy {net.cfg.contracts.paymentPolicy}.
                </p>
              ) : (
                <div role="alert" className="text-sm text-danger" data-testid="calldata-check">
                  Not signing: {check.problems.join('; ')}.
                </div>
              )}
              <p className="text-xs text-muted">
                {prepare.data.txs.length} transaction{prepare.data.txs.length > 1 ? 's' : ''} from your wallet:{' '}
                {prepare.data.txs.map((t) => t.description?.split('(')[0]).join(', ')}.
              </p>
              {!gate.ok && <p className="text-sm text-warn">{gate.message}</p>}
            </>
          )}
        </div>
      )}

      <div className="mt-5 flex justify-between gap-2">
        <button
          type="button"
          className="btn"
          onClick={() => (step === 0 ? setOpen(false) : (setStep(step - 1), prepare.reset()))}
          disabled={sending}
        >
          {step === 0 ? 'Cancel' : 'Back'}
        </button>
        {step < 4 ? (
          <button
            type="button"
            className="btn btn-primary"
            disabled={!canNext}
            onClick={() => {
              const next = step + 1;
              setStep(next);
              if (next === 4) prepare.mutate();
            }}
          >
            {step === 3 ? 'Review' : 'Next'}
          </button>
        ) : (
          <button
            type="button"
            className="btn btn-primary"
            disabled={!check?.ok || !gate.ok || sending || s.mismatch}
            onClick={() => void signAndSend()}
          >
            {sending ? 'Waiting for confirmations…' : 'Sign and send'}
          </button>
        )}
      </div>
    </Dialog>
  );
}
