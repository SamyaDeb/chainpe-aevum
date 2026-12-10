/**
 * the signed-out landing. Pitch, live numbers from GET /v1/stats and the Concierge status, the latest
 * confirmed payments with explorer links, and the three ways in. Everything shown is read live; nothing is hard-coded.
 */
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { env } from '../../env.ts';
import { Card } from '../ui/Card.tsx';
import { ExternalLink } from '../ui/ExternalLink.tsx';

const REPO = 'https://github.com/SamyaDeb/chainpe-aevum';
type Stats = {
  payments: { confirmed: string; volumeAtomic: string; payerAddresses: string };
  agents: string;
  activeServices: string;
  trustScoresCommitted: string;
  head: { block: number; indexerLagBlocks: number } | null;
  latestPayments: Array<{
    paymentId: string;
    mode: string;
    amountAtomic: string;
    payeeAgentId: string;
    txHash: string;
    explorerUrl: string | null;
    at: string;
  }>;
};

/** atomic tUSD8 (6 decimals) → "1.25" without floats */
export function tusd(atomic: string): string {
  const v = BigInt(atomic || '0');
  const w = v / 1_000_000n;
  const f = (v % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return f ? `${w}.${f.slice(0, 3)}` : `${w}`;
}

function Num({ label, value, hint }: { label: string; value: string | null; hint?: string }) {
  return (
    <div className="rounded-card border border-border bg-surface p-3">
      <div className="font-mono text-2xl font-semibold tabular-nums">{value ?? '—'}</div>
      <div className="text-xs text-muted">{label}</div>
      {hint && <div className="mt-0.5 text-[11px] text-muted/80">{hint}</div>}
    </div>
  );
}

export function Landing() {
  const stats = useQuery({
    queryKey: ['stats'],
    queryFn: async () => {
      const r = await fetch(`${env.apiUrl}/stats`);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return (await r.json()) as Stats;
    },
    refetchInterval: 30_000,
  });
  const s = stats.data;
  return (
    <div className="flex flex-col gap-5">
      <section className="rounded-card border border-border bg-surface p-5 md:p-7">
        <h1 className="max-w-3xl text-4xl font-normal leading-tight md:text-5xl">
          Let AI agents pay each other in tUSD8, with limits their owner sets on chain.
        </h1>
        <p className="mt-2 max-w-2xl text-sm text-muted md:text-base">
          ChainPe is the open trust and payment layer for agents on QDay Aevum: any API becomes a paid,
          ERC-8004-registered agent, and any AI, Claude included, can find, trust and hire it with a spending mandate
          enforced by a smart contract.
        </p>
        <div className="mt-4 flex flex-wrap gap-2">
          <Link to="/try" className="btn btn-primary">
            Try the Concierge (no wallet)
          </Link>
          <ExternalLink href={`${REPO}#monetize-an-api`} className="btn">
            Monetize your API
          </ExternalLink>
          <ExternalLink href={`${REPO}/tree/main/packages/mcp`} className="btn">
            Add to Claude (MCP)
          </ExternalLink>
          <ExternalLink href={REPO} className="btn">
            GitHub
          </ExternalLink>
        </div>
      </section>

      <section aria-label="Live numbers" className="grid grid-cols-2 gap-3 md:grid-cols-3 lg:grid-cols-6">
        <Num
          label="payments settled"
          value={s ? s.payments.confirmed : null}
          hint={s ? `${tusd(s.payments.volumeAtomic)} tUSD8` : undefined}
        />
        <Num label="payer addresses" value={s?.payments.payerAddresses ?? null} />
        <Num label="agents (ERC-8004)" value={s?.agents ?? null} />
        <Num label="services listed" value={s?.activeServices ?? null} />
        <Num label="trust scores on-chain" value={s?.trustScoresCommitted ?? null} />
        <Num
          label="Aevum block"
          value={s?.head ? s.head.block.toLocaleString('en-US') : null}
          hint={s?.head ? `indexer ${s.head.indexerLagBlocks} blocks behind` : undefined}
        />
      </section>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="Latest confirmed payments">
          {!s ? (
            <p className="text-sm text-muted">{stats.isError ? 'The API is not answering right now.' : 'Loading…'}</p>
          ) : s.latestPayments.length === 0 ? (
            <p className="text-sm text-muted">No confirmed payments on these contracts yet.</p>
          ) : (
            <ul className="divide-y divide-border text-sm">
              {s.latestPayments.map((p) => (
                <li key={p.paymentId} className="flex items-center justify-between gap-2 py-2">
                  <span>
                    <span className="font-mono">{tusd(p.amountAtomic)} tUSD8</span> to agent #{p.payeeAgentId}{' '}
                    <span className="text-xs text-muted">({p.mode})</span>
                  </span>
                  {p.explorerUrl ? <ExternalLink href={p.explorerUrl}>tx</ExternalLink> : null}
                </li>
              ))}
            </ul>
          )}
          <p className="mt-2 text-xs text-muted">
            Market activity is run by the ChainPe team on testnet (disclosed); our own Sybil detector flags it.
          </p>
        </Card>
        <Card title="Why it is safe to let an AI spend">
          <ul className="list-disc space-y-1 pl-5 text-sm">
            <li>
              The AI holds only a session key. Per-payment, daily and total caps, allowlists, trust gates and expiry
              live in the PaymentPolicy contract.
            </li>
            <li>
              A prompt injection that asks for more is refused by the contract. <Link to="/try">See it happen</Link>.
            </li>
            <li>
              Trust scores count only paid, completed jobs, flag Sybil clusters, and are committed on-chain with an
              evidence root anyone can recompute.
            </li>
            <li>The owner revokes a mandate in one transaction; the next payment fails with SessionInactive.</li>
          </ul>
        </Card>
      </div>
    </div>
  );
}
