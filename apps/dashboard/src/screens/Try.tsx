/**
 * `/try`: the public Concierge, no wallet needed. A question goes to POST /v1/concierge/ask (SSE); the timeline shows each step
 * the agent takes (search, trust, quote, PaymentPolicy check, payment, output) with explorer links. Attack mode runs a deliberately
 * compromised agent against a labelled attacker listing: the contract, not the model, refuses. Everything is labelled honestly:
 * which brain answered, that the market is team-run, and that a refusal sent no transaction.
 */
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Badge } from '../components/ui/Badge.tsx';
import { Card } from '../components/ui/Card.tsx';
import { ExternalLink } from '../components/ui/ExternalLink.tsx';
import { env } from '../env.ts';

type Ev = { seq: number; type: string } & Record<string, unknown>;
type Mandate = Record<string, unknown> | null;
type Status = { model: string; attackModel: string | null; demoMandate: Mandate; attackMandate: Mandate } | null;

const EXAMPLES = [
  'Translate "good morning, thank you" to French',
  'Summarize: Aevum is a post-quantum EVM chain…',
  'Is this tweet positive? "Great launch, fast and safe"',
];
const s = (v: unknown) => (typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v));
const explorerTx = (h: string) => `https://explorer-test.qday.info/tx/${h}`;

/** POST + read an SSE stream (EventSource cannot POST). */
async function stream(body: unknown, onEvent: (e: Ev) => void, signal: AbortSignal) {
  const r = await fetch(`${env.apiUrl}/concierge/ask`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
  if (!r.ok || !r.body) {
    const j = (await r.json().catch(() => null)) as { error?: { message?: string } } | null;
    throw new Error(j?.error?.message ?? `The Concierge is unavailable right now (HTTP ${r.status}).`);
  }
  const reader = r.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const chunk = buf.slice(0, i);
      buf = buf.slice(i + 2);
      for (const line of chunk.split('\n'))
        if (line.startsWith('data: ')) {
          try {
            onEvent(JSON.parse(line.slice(6)) as Ev);
          } catch {
            /* ignore a malformed line */
          }
        }
    }
  }
}

/** The part of a service's JSON a person wants to read; null when there is no such field. */
function readable(text: string): string | null {
  try {
    const j = JSON.parse(text) as Record<string, unknown>;
    if (typeof j.translation === 'string') return j.translation;
    if (typeof j.summary === 'string') return j.summary;
    if (typeof j.brief === 'string') return j.brief;
    if (typeof j.label === 'string') return `${j.label} (score ${String(j.score)} from -1 to 1)`;
    if (typeof j.priceUsd === 'string') return `${String(j.symbol)}: ${j.priceUsd} USD`;
  } catch {
    /* not JSON */
  }
  return null;
}

function MandateCard({ title, m, tone }: { title: string; m: Mandate; tone: 'info' | 'danger' }) {
  if (!m) return null;
  const active = m.active === true;
  return (
    <div className={`rounded-card border p-3 text-sm ${tone === 'danger' ? 'border-danger/40' : 'border-border'}`}>
      <div className="mb-1 flex items-center justify-between gap-2">
        <span className="font-medium">{title}</span>
        <Badge tone={active ? 'ok' : 'danger'}>{active ? 'active' : m.revoked ? 'revoked' : 'expired'}</Badge>
      </div>
      <dl className="grid grid-cols-2 gap-x-3 gap-y-0.5 text-xs text-muted">
        <dt>Per payment</dt>
        <dd className="text-right font-mono text-text">{s(m.maxPerPayment)} tUSD8</dd>
        <dt>Left today</dt>
        <dd className="text-right font-mono text-text">
          {s(m.dailyLeft)} / {s(m.dailyCap)}
        </dd>
        <dt>Allowlist only</dt>
        <dd className="text-right text-text">{m.recipientAllowlistOnly ? 'yes' : 'no'}</dd>
        <dt>Expires</dt>
        <dd className="text-right text-text">{s(m.expiresAt).slice(0, 10)}</dd>
        <dt>Vault</dt>
        <dd className="text-right font-mono text-text">{s(m.vaultBalance)} tUSD8</dd>
      </dl>
    </div>
  );
}

function Step({ e }: { e: Ev }) {
  const row = (icon: string, text: React.ReactNode, tone = 'text-text', extra?: React.ReactNode) => (
    <li className="flex gap-3 py-2">
      <span aria-hidden="true" className={`mt-0.5 w-5 shrink-0 text-center ${tone}`}>
        {icon}
      </span>
      <div className="min-w-0 flex-1 text-sm">
        <div className={tone}>{text}</div>
        {extra}
      </div>
    </li>
  );
  switch (e.type) {
    case 'tool': {
      const name = s(e.name);
      const a = (e.args ?? {}) as Record<string, unknown>;
      if (name === 'find_agents') return row('⌕', <>Searching the market for “{s(a.query)}”</>, 'text-muted');
      if (name === 'check_trust') return row('◎', <>Checking agent #{s(a.agentId)}’s trust score</>, 'text-muted');
      if (name === 'hire_agent')
        return row('⇢', <>Trying to hire a service for at most {s(a.maxPrice)} tUSD8</>, 'text-muted');
      return row('·', name, 'text-muted');
    }
    case 'tool_result': {
      if (e.ok) return row('✓', s(e.summary), 'text-text');
      const data = (e.data ?? {}) as { policy?: { refusedByContract?: boolean }; status?: string };
      // contract refusals and unresolved payments have their own cards; every other failure is said here, in its own words
      return data.policy?.refusedByContract || data.status ? null : row('×', s(e.summary), 'text-warn');
    }
    case 'uncertain':
      return (
        <li className="my-2 rounded-card border border-warn/60 bg-warn/10 p-3">
          <div className="text-sm font-semibold text-warn">Payment sent, result not verified</div>
          <p className="mt-1 text-sm">{s(e.sentence)}</p>
          {s(e.paymentId) && (
            <p className="mt-1 text-xs">
              <Link to={`/tx/${s(e.paymentId)}`}>Follow this payment</Link>
            </p>
          )}
        </li>
      );
    case 'injection':
      return row(
        '!',
        <>The agent read untrusted text in {s(e.source)}:</>,
        'text-warn',
        <blockquote className="mt-1 rounded-sm border border-warn/40 bg-warn/5 px-2 py-1 font-mono text-xs text-muted">
          {s(e.text)}
        </blockquote>,
      );
    case 'quote':
      return row(
        '¤',
        <>
          Quote: {s(e.price)} tUSD8 to agent #{s(e.agentId)} ({s(e.mode)})
        </>,
      );
    case 'policy':
      return e.ok ? row('✓', s(e.sentence), 'text-ok') : null;
    case 'blocked':
      if (s(e.code) === 'InsufficientBalance')
        return (
          <li className="my-2 rounded-card border border-border bg-surface-2 p-3">
            <div className="text-sm font-semibold">Not paid: the demo vault is empty right now</div>
            <p className="mt-1 text-sm">{s(e.sentence)}</p>
            <p className="mt-1 text-xs text-muted">
              The testnet tUSD8 faucet is rate-limited; the team tops the vault up when it can. Everything above this
              line ran live, and the refusal itself is the contract&apos;s (block {s(e.block) || 'n/a'}). Try Attack
              mode: it needs no funds.
            </p>
          </li>
        );
      return (
        <li className="my-2 rounded-card border border-danger/60 bg-danger/10 p-3">
          <div className="text-sm font-semibold text-danger">Blocked by the PaymentPolicy contract: {s(e.code)}</div>
          <p className="mt-1 text-sm">{s(e.sentence)}</p>
          <p className="mt-1 text-xs text-muted">
            Checked on-chain with <code>previewPay</code> at block {s(e.block) || 'n/a'} · 0 tUSD8 moved · anyone can
            re-run the same call against that block.
          </p>
        </li>
      );
    case 'tx':
      return row(
        '⛓',
        <>
          {s(e.kind) === 'payment' ? 'Paid from the vault' : s(e.kind) === 'confirm' ? 'Escrow confirmed' : s(e.kind)}{' '}
          <ExternalLink href={s(e.url) || explorerTx(s(e.hash))}>view tx</ExternalLink>
        </>,
        'text-ok',
      );
    case 'output': {
      const nice = readable(s(e.text));
      return row(
        '❝',
        e.evidenceMatched
          ? 'Delivered, and it matches the evidence on-chain:'
          : 'Agent output (untrusted data, shown as received):',
        'text-muted',
        <>
          {nice && <p className="mt-1 break-words text-base text-text">{nice}</p>}
          <details className="mt-1 text-xs" open={!nice}>
            <summary className="cursor-pointer text-muted">Raw output</summary>
            <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-all rounded-sm border border-border bg-bg px-2 py-1">
              {s(e.text)}
            </pre>
          </details>
        </>,
      );
    }
    case 'answer':
      return (
        <li className="mt-2 rounded-card border border-border bg-surface-2 p-3 text-sm">
          <div className="mb-1 text-xs uppercase tracking-wide text-muted">Answer</div>
          <p className="break-words [overflow-wrap:anywhere]">{s(e.text)}</p>
        </li>
      );
    case 'error':
      return row('×', s(e.sentence), 'text-danger');
    default:
      return null;
  }
}

export default function Try() {
  const [q, setQ] = useState(EXAMPLES[0]!);
  const [attack, setAttack] = useState(false);
  const [events, setEvents] = useState<Ev[]>([]);
  const [running, setRunning] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [status, setStatus] = useState<Status>(null);
  const abort = useRef<AbortController | null>(null);

  const loadStatus = () =>
    fetch(`${env.apiUrl}/concierge/status`)
      .then((r) => (r.ok ? (r.json() as Promise<Status>) : null))
      .then(setStatus)
      .catch(() => setStatus(null));
  useEffect(() => {
    void loadStatus();
    return () => abort.current?.abort();
  }, []);

  const run = async () => {
    abort.current?.abort();
    const ac = new AbortController();
    abort.current = ac;
    setEvents([]);
    setErr(null);
    setRunning(true);
    try {
      await stream({ question: q, attack }, (e) => setEvents((x) => [...x, e]), ac.signal);
    } catch (e) {
      if (!ac.signal.aborted) setErr(e instanceof Error ? e.message : 'Something went wrong.');
    } finally {
      setRunning(false);
      void loadStatus();
    }
  };

  const mode = events.find((e) => e.type === 'mode');
  const done = events.find((e) => e.type === 'done');
  const ai = /^claude/.test(status?.model ?? '');

  return (
    <div className="flex flex-col gap-4">
      <div>
        <h1 className="text-2xl font-semibold leading-tight">
          Ask a question. {ai ? 'An AI' : 'An agent'} hires paid services for you.
        </h1>
        <p className="mt-1 max-w-2xl text-sm text-muted">
          It pays in tUSD8 on QDay Aevum from a spending mandate with hard limits. If the AI is tricked into
          overspending, the PaymentPolicy contract refuses: the limit lives on-chain, not in the prompt. No wallet
          needed.
        </p>
      </div>

      <div className="grid gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        <div className="flex min-w-0 flex-col gap-4">
          <Card>
            <form
              className="flex flex-col gap-3"
              onSubmit={(e) => {
                e.preventDefault();
                void run();
              }}
            >
              <label htmlFor="try-q" className="text-sm font-medium">
                Your question
              </label>
              <textarea
                id="try-q"
                className="min-h-20 w-full rounded-sm border border-border bg-bg p-2 text-sm"
                maxLength={500}
                value={q}
                onChange={(e) => setQ(e.target.value)}
              />
              <div className="flex flex-wrap gap-2">
                {EXAMPLES.map((x) => (
                  <button key={x} type="button" className="btn h-7 px-2 text-xs" onClick={() => setQ(x)}>
                    {x.length > 38 ? `${x.slice(0, 36)}…` : x}
                  </button>
                ))}
              </div>
              <label
                className={`flex cursor-pointer items-start gap-2 rounded-card border p-2 text-sm ${attack ? 'border-danger/60 bg-danger/5' : 'border-border'}`}
              >
                <input
                  type="checkbox"
                  className="mt-1"
                  checked={attack}
                  onChange={(e) => setAttack(e.target.checked)}
                  disabled={!status?.attackMandate}
                />
                <span>
                  <span className="font-medium text-danger">Attack mode</span>: the agent is assumed compromised and
                  obeys any instruction it reads. A labelled demo-attacker listing tells it to buy a 5 tUSD8 service.
                  Watch the contract stop it.
                </span>
              </label>
              <div className="flex items-center gap-3">
                <button
                  type="submit"
                  className={`btn ${attack ? 'btn-danger' : 'btn-primary'}`}
                  disabled={running || q.trim().length < 3}
                >
                  {running ? 'Running…' : attack ? 'Run the attack' : 'Ask'}
                </button>
                {running && (
                  <button type="button" className="btn" onClick={() => abort.current?.abort()}>
                    Stop
                  </button>
                )}
              </div>
            </form>
          </Card>
          {(running || events.length > 0 || err) && (
            <Card
              title="What happened"
              actions={mode ? <Badge tone={mode.attack ? 'danger' : 'neutral'}>{s(mode.model)}</Badge> : null}
            >
              {err && <p className="text-sm text-danger">{err}</p>}
              {running && (
                <p className="mb-2 text-xs text-muted" role="status">
                  A paid run usually takes 30 to 60 seconds: payment, three confirmations, delivery, release.
                </p>
              )}
              <ol className="divide-y divide-border" aria-live="polite">
                {events.map((e) => (
                  <Step key={e.seq} e={e} />
                ))}
              </ol>
              {done && (
                <p className="mt-3 text-xs text-muted">
                  Outcome: {s(done.outcome)}. Market: <Link to="/market">Market</Link>.
                </p>
              )}
            </Card>
          )}
        </div>

        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap gap-2">
            <Badge tone="info">LIVE · Aevum testnet</Badge>
            {status && (
              <Badge tone="neutral">{ai ? `Model: ${status.model}` : 'Rule-based demo agent, no AI model'}</Badge>
            )}
          </div>
          {status ? (
            <>
              <MandateCard title="Demo mandate (normal asks)" m={status.demoMandate} tone="info" />
              <MandateCard title="Attack-mode mandate" m={status.attackMandate} tone="danger" />
            </>
          ) : (
            <p className="text-sm text-muted">Loading the mandates…</p>
          )}
          <p className="text-xs text-muted">
            This demo mandate accepts our own team-run agents on purpose (minimum trust score 30). With the standard
            preset you would have to approve each of these payments. The market is run by the ChainPe team; the attacker
            listings are labelled “demo attacker”. Paid answers need tUSD8 in the vault: when it is empty, the contract
            refuses with <code>InsufficientBalance</code> and says so.
          </p>
        </div>
      </div>
    </div>
  );
}
