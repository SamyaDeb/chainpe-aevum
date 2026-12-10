/** AgentHeader. */
import type { ReactNode } from 'react';
import type { Agent } from '../../api/generated.ts';
import { useNet } from '../../app/NetworkContext.tsx';
import { dateTime } from '../../lib/format.ts';
import { rec, str } from '../../lib/view.ts';
import { ScoreRing } from '../trust/ScoreRing.tsx';
import { Badge } from '../ui/Badge.tsx';
import { CopyButton } from '../ui/CopyButton.tsx';
import { ExternalLink, safeHttpsUrl } from '../ui/ExternalLink.tsx';
import { Hash } from '../ui/Hash.tsx';
import { Tooltip } from '../ui/Tooltip.tsx';
import { IdentityChecks } from './IdentityChecks.tsx';

export function NonCanonicalBadge() {
  const net = useNet();
  if (net.identityShared)
    return (
      <Tooltip content="This agent is registered in the ERC-8004 identity registry already on Aevum, deployed by the tUSD8 deployer. ChainPe deployed the matching reputation and validation registries (unmodified upstream code).">
        <button type="button" className="inline-flex" data-testid="non-canonical-badge">
          <Badge tone="info">ERC-8004 · Aevum identity registry</Badge>
        </button>
      </Tooltip>
    );
  return (
    <Tooltip content="The ERC-8004 registries on this network were deployed by ChainPe for the testnet (unmodified upstream code); QDay's own registry was not open for the challenge. Agent ids are valid on this deployment.">
      <button type="button" className="inline-flex" data-testid="non-canonical-badge">
        <Badge tone="info">ERC-8004 · registries deployed by ChainPe</Badge>
      </button>
    </Tooltip>
  );
}

export function AgentHeader({ a, actions }: { a: Agent; actions?: ReactNode }) {
  const net = useNet();
  const trust = rec(a.trust);
  const img = safeHttpsUrl(a.image);
  const uri = str(a.agentURI);
  return (
    <header className="mb-4 flex flex-col gap-3 rounded-card border border-border bg-surface p-4">
      <div className="flex flex-wrap items-start gap-4">
        {img ? (
          <img
            src={img}
            alt=""
            referrerPolicy="no-referrer"
            className="h-14 w-14 shrink-0 rounded-card border border-border object-cover"
          />
        ) : (
          <span
            aria-hidden="true"
            className="inline-flex h-14 w-14 shrink-0 items-center justify-center rounded-card bg-surface-2 text-xl"
          >
            {(a.name ?? '#').slice(0, 1).toUpperCase()}
          </span>
        )}
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-3xl font-normal leading-tight">{a.name ?? `Agent #${a.agentId}`}</h1>
          <div className="mt-1 flex flex-wrap items-center gap-2 text-sm text-muted">
            <span className="mono">#{a.agentId}</span>
            {a.active === false && <Badge tone="danger">inactive</Badge>}
            {(a.erc8004Canonical === false || !net.erc8004Canonical) && <NonCanonicalBadge />}
          </div>
          {a.description && <p className="mt-2 max-w-prose text-sm">{a.description}</p>}
        </div>
        <ScoreRing score={typeof trust.score === 'number' ? trust.score : null} band={str(trust.band)} size={72} />
      </div>
      <dl className="grid grid-cols-1 gap-x-4 gap-y-1.5 text-sm sm:grid-cols-[auto,1fr]">
        <dt className="text-muted">Global id</dt>
        <dd className="flex min-w-0 items-center gap-1">
          <span className="mono truncate" title={a.globalId}>
            {a.globalId ?? '—'}
          </span>
          {a.globalId && <CopyButton value={a.globalId} label="Copy global id" />}
        </dd>
        <dt className="text-muted">Owner</dt>
        <dd className="min-w-0">
          <Hash value={a.owner} kind="address" />
        </dd>
        <dt className="text-muted">Agent wallet</dt>
        <dd className="min-w-0">
          {a.agentWallet ? <Hash value={a.agentWallet} kind="address" /> : <span className="text-warn">not set</span>}
        </dd>
        <dt className="text-muted">Registration file</dt>
        <dd className="min-w-0 truncate">
          {uri ? (
            uri.startsWith('data:') ? (
              <span className="text-muted">inline data: URI (shown below)</span>
            ) : safeHttpsUrl(uri) ? (
              <ExternalLink href={uri} className="mono text-xs">
                {uri}
              </ExternalLink>
            ) : (
              <span className="mono text-xs">{uri}</span>
            )
          ) : (
            '—'
          )}
        </dd>
        <dt className="text-muted">Registered</dt>
        <dd>{dateTime(a.registeredAt)}</dd>
      </dl>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <IdentityChecks checks={rec(a.checks)} />
        {actions && <div className="flex flex-wrap gap-2">{actions}</div>}
      </div>
    </header>
  );
}
