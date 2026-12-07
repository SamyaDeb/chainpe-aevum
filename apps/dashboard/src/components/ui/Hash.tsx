/** Hash: shortened 0x3f2a…9c1d with copy and an explorer link; the explorer comes from /network. */
import { useContext } from 'react';
import { NetworkContext } from '../../app/NetworkContext.tsx';
import { explorerHref } from '../../lib/network.ts';
import { shortHash } from '../../lib/format.ts';
import { CopyButton } from './CopyButton.tsx';
import { ExternalLink } from './ExternalLink.tsx';

export function Hash({
  value,
  kind,
  explorer = true,
  full = false,
}: {
  value: string;
  kind: 'tx' | 'address' | 'bytes32';
  explorer?: boolean;
  full?: boolean;
}) {
  const net = useContext(NetworkContext);
  const href = explorer && net && kind !== 'bytes32' ? explorerHref(net, kind, value) : '';
  return (
    <span className="inline-flex max-w-full items-center gap-0.5 align-middle">
      <span className="mono truncate" title={value}>
        {full ? value : shortHash(value)}
      </span>
      <CopyButton value={value} />
      {href && (
        <ExternalLink
          href={href}
          className="inline-flex h-6 min-w-6 items-center justify-center rounded px-1 text-xs text-muted no-underline hover:bg-surface-2 hover:text-text"
          aria-label={`Open ${value} in the explorer`}
        >
          ↗
        </ExternalLink>
      )}
    </span>
  );
}
