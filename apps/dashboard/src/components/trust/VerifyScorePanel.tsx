import { Hash } from '../ui/Hash.tsx';
import { CopyButton } from '../ui/CopyButton.tsx';

/** "Verify this score": evidence root, model spec hash, the committed tx, and how to recompute it (scripts/verify-score.ts). */
export function VerifyScorePanel({
  agentId,
  networkId,
  evidenceRoot,
  specHash,
  committedTx,
  specOnchainMatch,
}: {
  agentId: string;
  networkId: string;
  evidenceRoot?: string | null;
  specHash?: string | null;
  committedTx?: string | null;
  specOnchainMatch?: boolean | null;
}) {
  const cmd = `DATABASE_URL=<indexer db> npx tsx scripts/verify-score.ts --agent ${agentId} --network ${networkId}`;
  return (
    <dl className="grid grid-cols-1 gap-x-4 gap-y-2 text-sm sm:grid-cols-[auto,1fr]">
      <dt className="text-muted">Evidence root</dt>
      <dd className="min-w-0">{evidenceRoot ? <Hash value={evidenceRoot} kind="bytes32" /> : '—'}</dd>
      <dt className="text-muted">Model spec hash</dt>
      <dd className="min-w-0">
        {specHash ? <Hash value={specHash} kind="bytes32" /> : '—'}
        {specOnchainMatch === true && <span className="ml-2 text-xs text-ok">matches the registered model ✓</span>}
        {specOnchainMatch === false && (
          <span className="ml-2 text-xs text-danger">differs from the registered model</span>
        )}
      </dd>
      <dt className="text-muted">Committed in</dt>
      <dd className="min-w-0">{committedTx ? <Hash value={committedTx} kind="tx" /> : 'not committed on-chain yet'}</dd>
      <dt className="text-muted">Recompute</dt>
      <dd className="min-w-0">
        <p className="text-xs text-muted">
          Anyone can rebuild every leaf from chain data and check it against the committed root: the API&apos;s evidence
          endpoint runs the same pipeline.
        </p>
        <details className="mt-1 text-xs">
          <summary className="cursor-pointer text-muted">For developers</summary>
          <div className="mt-1 flex items-center gap-1 rounded-input bg-bg px-2 py-1">
            <code className="mono truncate text-xs">{cmd}</code>
            <CopyButton value={cmd} label="Copy command" />
          </div>
        </details>
      </dd>
    </dl>
  );
}
