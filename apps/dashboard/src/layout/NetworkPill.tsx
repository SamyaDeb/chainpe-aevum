/** "Aevum testnet · 44005 · block 3,012,345 · lag 0" from /network + /health (spec §2 global chrome). */
import { useNet } from '../app/NetworkContext.tsx';
import { useHealth } from '../hooks/data.ts';
import { groupInt } from '../lib/format.ts';
import { int, rec } from '../lib/view.ts';

export function NetworkPill() {
  const net = useNet();
  const h = useHealth();
  const health = rec(h.data);
  const block = int(rec(health.rpc).block);
  const lag = int(rec(health.indexer).lagBlocks);
  const ok = health.ok === true;
  const dot = h.isError ? 'bg-danger' : h.data ? (ok ? 'bg-ok' : 'bg-warn') : 'bg-muted';
  const status = h.isError ? 'API unreachable' : h.data ? (ok ? 'healthy' : 'degraded') : 'checking';
  return (
    <div
      className="flex h-8 min-w-0 items-center gap-2 rounded-full border border-border bg-surface px-3 text-xs"
      title={`API ${status}`}
      data-testid="network-pill"
    >
      <span className={`h-2 w-2 shrink-0 rounded-full ${dot}`} aria-hidden="true" />
      <span className="sr-only">API {status}:</span>
      <span className="truncate">{net.cfg.id === 'local' ? 'Local anvil' : 'Aevum testnet'}</span>
      <span className="mono text-muted">· {net.cfg.chainId}</span>
      <span className="mono hidden text-muted sm:inline">· block {block !== undefined ? groupInt(block) : '—'}</span>
      <span className="mono hidden text-muted lg:inline">· lag {lag ?? '—'}</span>
    </div>
  );
}
