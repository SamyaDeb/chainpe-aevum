/**
 * Screen 12 — Network configuration: the API's /network as resolved by packages/shared, contract
 * addresses with explorer links and their verification record (deployment file `verified`), erc8004Canonical, indexer/relayer
 * health from /health, and "Add Aevum to wallet" (wallet_addEthereumChain with the chain built by shared `toViemChain`).
 */
import { useState } from 'react';
import { useAccount } from 'wagmi';
import { CONTRACT_NAMES } from '@chainpe-aevum/shared/browser';
import { useNet } from '../app/NetworkContext.tsx';
import { NonCanonicalBadge } from '../components/agents/AgentHeader.tsx';
import { Badge } from '../components/ui/Badge.tsx';
import { Card } from '../components/ui/Card.tsx';
import { ErrorState } from '../components/ui/ErrorState.tsx';
import { ExternalLink, safeHttpsUrl } from '../components/ui/ExternalLink.tsx';
import { Hash } from '../components/ui/Hash.tsx';
import { PageHeader } from '../components/ui/PageHeader.tsx';
import { Skeleton } from '../components/ui/Skeleton.tsx';
import { useHealth } from '../hooks/data.ts';
import { useRequireChain } from '../hooks/useRequireChain.ts';
import { groupInt, timeAgo } from '../lib/format.ts';
import { bool, int, rec, str } from '../lib/view.ts';

const LABELS: Record<string, string> = {
  identityRegistry: 'Identity registry (ERC-8004)',
  reputationRegistry: 'Reputation registry (ERC-8004)',
  validationRegistry: 'Validation registry (ERC-8004)',
  serviceRegistry: 'Service registry',
  chainPePayment: 'ChainPe payment',
  agentPaymentEscrow: 'Agent payment escrow',
  paymentPolicy: 'Payment policy (vault)',
  trustScoreRegistry: 'Trust score registry',
};

function Row({ k, children }: { k: string; children: React.ReactNode }) {
  return (
    <div className="contents">
      <dt className="text-muted">{k}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </div>
  );
}

function Light({ ok, label }: { ok: boolean | null; label: string }) {
  return (
    <Badge tone={ok === null ? 'neutral' : ok ? 'ok' : 'danger'}>
      {ok === null ? 'unknown' : ok ? 'ok' : 'down'} · {label}
    </Badge>
  );
}

export default function Network() {
  const net = useNet();
  const health = useHealth();
  const gate = useRequireChain();
  const { isConnected, chainId } = useAccount();
  const [added, setAdded] = useState(false);
  const cfg = net.cfg;
  const token = cfg.paymentTokens[0];
  const h = rec(health.data);
  const rpc = rec(h.rpc);
  const idx = rec(h.indexer);
  const rel = h.relayer === null ? null : rec(h.relayer);
  const lag = int(idx.lagBlocks);
  const maxLag = int(idx.maxLagBlocks) ?? 10;
  const onChain = isConnected && chainId === cfg.chainId;
  const deployed = CONTRACT_NAMES.filter((n) => cfg.contracts[n]);
  const missing = CONTRACT_NAMES.filter((n) => !cfg.contracts[n]);
  return (
    <div className="flex flex-col gap-4">
      <PageHeader title="Network" subtitle={`${cfg.displayName} · chain ${cfg.chainId}`} />
      <div className="grid gap-4 lg:grid-cols-2">
        <Card
          title="Chain"
          actions={
            <button
              type="button"
              className="btn btn-primary"
              data-testid="add-to-wallet"
              disabled={!isConnected || gate.busy || !net.writable}
              onClick={() => void gate.addChain().then(() => setAdded(true))}
              title={!isConnected ? 'Connect a wallet first' : undefined}
            >
              {onChain ? `${cfg.displayName} is in your wallet ✓` : 'Add Aevum to wallet'}
            </button>
          }
        >
          <dl className="grid grid-cols-[auto,1fr] gap-x-4 gap-y-1.5 text-sm">
            <Row k="Chain id">
              <span className="mono">
                {cfg.chainId} ({cfg.caip2})
              </span>
            </Row>
            <Row k="RPC">
              <span className="mono text-xs">{cfg.rpcUrl}</span>
            </Row>
            <Row k="Explorer">
              {safeHttpsUrl(net.explorerUrl) ? (
                <ExternalLink href={net.explorerUrl}>{net.explorerUrl}</ExternalLink>
              ) : (
                'none (local chain)'
              )}
            </Row>
            <Row k="Faucet">
              {safeHttpsUrl(net.faucetUrl) ? <ExternalLink href={net.faucetUrl}>{net.faucetUrl}</ExternalLink> : '—'}
            </Row>
            <Row k="Native currency">{cfg.nativeCurrency.symbol}</Row>
            <Row k="Confirmations">
              <span className="mono">{cfg.confirmations}</span> blocks before a payment is final here
            </Row>
            <Row k="EVM">{cfg.evmVersion} (no TSTORE / TLOAD / MCOPY)</Row>
          </dl>
          {!isConnected && <p className="mt-2 text-xs text-muted">Connect a wallet to add the network to it.</p>}
          {gate.error && (
            <p role="alert" className="mt-2 text-sm text-danger">
              {gate.error}
            </p>
          )}
          {added && !gate.error && <p className="mt-2 text-sm text-ok">Network sent to your wallet.</p>}
          {!net.writable && net.blockedReason && <p className="mt-2 text-sm text-warn">{net.blockedReason}</p>}
        </Card>
        <Card title="Payment token">
          {token ? (
            <dl className="grid grid-cols-[auto,1fr] gap-x-4 gap-y-1.5 text-sm">
              <Row k="Symbol">{token.symbol}</Row>
              <Row k="Address">
                <Hash value={token.address} kind="address" />
              </Row>
              <Row k="Decimals">
                <span className="mono">{token.decimals}</span>
              </Row>
              <Row k="EIP-712 domain">
                <span className="mono text-xs">
                  name “{token.eip712.name}”, version “{token.eip712.version}”
                </span>
              </Row>
              <Row k="Gasless">
                {token.supportsEip3009 ? 'EIP-3009 transferWithAuthorization' : 'no EIP-3009'}
                {token.supportsPermit ? ' · EIP-2612 permit' : ''}
              </Row>
            </dl>
          ) : (
            <p className="text-sm text-muted">No payment token configured.</p>
          )}
        </Card>
      </div>
      <Card
        title="Contracts"
        actions={
          <span className="flex flex-wrap items-center gap-2 text-xs">
            erc8004Canonical: <span className="mono">{String(net.erc8004Canonical)}</span>
            {!net.erc8004Canonical && <NonCanonicalBadge />}
          </span>
        }
      >
        <table className="w-full table-fixed text-left text-sm" data-testid="contracts">
          <caption className="sr-only">Contract addresses</caption>
          <thead>
            <tr className="text-xs uppercase tracking-wide text-muted">
              <th className="py-1 font-medium">Contract</th>
              <th className="py-1 font-medium">Address</th>
              <th className="w-36 py-1 font-medium">Source</th>
            </tr>
          </thead>
          <tbody>
            {deployed.map((n) => {
              const v = net.verified[n];
              return (
                <tr key={n} className="border-t border-border" data-contract={n} data-verified={v ? 'true' : 'false'}>
                  <td className="truncate py-1.5 pr-2" title={n}>
                    {LABELS[n] ?? n}
                  </td>
                  <td className="min-w-0 py-1.5">
                    <Hash value={cfg.contracts[n]!} kind="address" />
                  </td>
                  <td className="py-1.5">
                    {v ? (
                      <ExternalLink href={v} className="no-underline">
                        <Badge tone="ok">verified ↗</Badge>
                      </ExternalLink>
                    ) : (
                      <Badge tone="warn">not recorded</Badge>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {missing.length > 0 && (
          <p className="mt-2 text-xs text-muted">
            Not deployed on this network: {missing.map((n) => LABELS[n] ?? n).join(', ')}.
          </p>
        )}
        <p className="mt-2 text-xs text-muted">
          Addresses come from the API (contracts/deployments/{cfg.id}.json). “verified” = the deployment file records an
          explorer link to the verified source; “not recorded” means no record, not that the source is unverified.
        </p>
      </Card>
      <Card
        title="Services health"
        actions={health.isFetching ? <span className="text-xs text-muted">refreshing…</span> : null}
      >
        {health.isError ? (
          <ErrorState error={health.error} onRetry={() => void health.refetch()} title="Cannot load /health" />
        ) : health.isPending ? (
          <Skeleton className="h-24" />
        ) : (
          <div className="flex flex-col gap-3">
            <div className="flex flex-wrap gap-2" data-testid="health">
              <Light ok={bool(h.ok) ?? null} label="API" />
              <Light ok={bool(h.db) ?? null} label="database" />
              <Light ok={int(rpc.chainId) === cfg.chainId} label="RPC" />
              <Light ok={lag === undefined ? null : lag <= maxLag} label="indexer" />
              <Light ok={rel === null ? false : rel.paused === true ? false : true} label="relayer" />
            </div>
            <dl className="grid grid-cols-[auto,1fr] gap-x-4 gap-y-1.5 text-sm">
              <Row k="Head block">
                {int(rpc.block) !== undefined ? <span className="mono">{groupInt(int(rpc.block)!)}</span> : '—'}
              </Row>
              <Row k="Indexer">
                {int(idx.block) !== undefined ? (
                  <>
                    block <span className="mono">{groupInt(int(idx.block)!)}</span> · lag{' '}
                    <span className="mono">{lag ?? '?'}</span> blocks (normal: up to {maxLag})
                  </>
                ) : (
                  'no cursor'
                )}
              </Row>
              <Row k="Relayer">
                {rel === null
                  ? 'no heartbeat: users can still self-submit (they pay gas)'
                  : `${rel.paused === true ? `paused (${str(rel.pauseReason) ?? 'no reason'})` : 'running'} · queue ${String(rel.queue ?? 0)} · gas ${str(rel.gasBalance) ?? '?'} ${cfg.nativeCurrency.symbol}`}
              </Row>
              <Row k="Trust worker">
                {str(rec(h.trust).lastRun) ? `last run ${timeAgo(str(rec(h.trust).lastRun))}` : 'no run reported'}
              </Row>
            </dl>
          </div>
        )}
      </Card>
    </div>
  );
}
