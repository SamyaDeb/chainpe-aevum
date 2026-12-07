/**
 * Screen 5: the on-chain ServiceRegistry fields next to the metadata document, with the hash-match indicator
 * (lib/documents.ts metadataHashCheck). Where both sides state a value (price, modes, name, completion window), a disagreement is shown.
 */
import type { Service } from '../../api/generated.ts';
import { useEvidence } from '../../hooks/data.ts';
import { metadataHashCheck, storeHashOf, type HashCheck } from '../../lib/documents.ts';
import { duration } from '../../lib/format.ts';
import { arr, atomic, int, rec, str } from '../../lib/view.ts';
import { Amount } from '../ui/Amount.tsx';
import { Badge } from '../ui/Badge.tsx';
import { Hash } from '../ui/Hash.tsx';

export function useMetadataCheck(s: Service | undefined): { check: HashCheck; doc: Record<string, unknown> | null } {
  const h = storeHashOf(str(s?.metadataURI));
  const store = useEvidence(h);
  if (!s) return { check: { state: 'pending', text: '' }, doc: null };
  const stored = h
    ? store.isPending
      ? 'loading'
      : store.data !== undefined
        ? { doc: store.data as unknown }
        : 'missing'
    : null;
  const check = metadataHashCheck(s, stored);
  // the fields shown as "metadata": the verified store copy, else the indexer's copy (only set when it matched)
  const doc =
    check.state === 'match' && stored && typeof stored === 'object'
      ? rec(stored.doc)
      : check.state === 'indexer-ok' && s.metadata
        ? rec(s.metadata)
        : null;
  return { check, doc };
}

const TONE: Record<HashCheck['state'], 'ok' | 'danger' | 'neutral' | 'warn'> = {
  match: 'ok',
  'indexer-ok': 'ok',
  mismatch: 'danger',
  'indexer-bad': 'danger',
  none: 'neutral',
  pending: 'neutral',
};
const LABEL: Record<HashCheck['state'], string> = {
  match: 'hash matches ✓',
  'indexer-ok': 'hash matches (indexer) ✓',
  mismatch: 'hash mismatch',
  'indexer-bad': 'not verified',
  none: 'no metadata',
  pending: 'checking…',
};

export function HashMatchBadge({ check }: { check: HashCheck }) {
  return (
    <span data-testid="hash-match" data-state={check.state} title={check.text}>
      <Badge tone={TONE[check.state]}>{LABEL[check.state]}</Badge>
    </span>
  );
}

export function OnchainVsMetadata({ s }: { s: Service }) {
  const { check, doc } = useMetadataCheck(s);
  const pricing = rec(doc?.pricing);
  const sla = rec(doc?.sla);
  const metaModes = arr(doc?.paymentModes).map(String).sort().join(', ');
  const rows: Array<{ field: string; onchain: React.ReactNode; meta: React.ReactNode; differs?: boolean }> = [
    {
      field: 'name',
      onchain: <span className="mono">{s.name}</span>,
      meta: str(doc?.name) ?? '—',
      differs: Boolean(doc) && str(doc?.name) !== s.name,
    },
    {
      field: 'price',
      onchain: <Amount atomic={atomic(s.priceAtomic)} />,
      meta: str(pricing.amountAtomic) ? <Amount atomic={atomic(pricing.amountAtomic)} /> : '—',
      differs: Boolean(doc) && str(pricing.amountAtomic) !== s.priceAtomic,
    },
    {
      field: 'modes',
      onchain: [...s.modes].sort().join(', '),
      meta: metaModes || '—',
      differs: Boolean(doc) && metaModes !== [...s.modes].sort().join(', '),
    },
    {
      field: 'completion window',
      onchain: s.completionWindowS !== undefined ? duration(s.completionWindowS) : '—',
      meta: int(sla.completionWindowS) !== undefined ? duration(int(sla.completionWindowS)!) : '—',
      differs: int(sla.completionWindowS) !== undefined && int(sla.completionWindowS) !== s.completionWindowS,
    },
    {
      field: 'category',
      onchain: s.category ?? <Hash value={s.categoryHash ?? ''} kind="bytes32" />,
      meta: str(doc?.category) ?? '—',
    },
    {
      field: 'validator',
      onchain: s.validator ? <Hash value={s.validator} kind="address" /> : 'none',
      meta: str(doc?.validator) ?? 'none',
    },
    { field: 'endpoint', onchain: <span className="mono break-all text-xs">{s.endpoint ?? '—'}</span>, meta: '—' },
    { field: 'title', onchain: '—', meta: str(doc?.title) ?? '—' },
  ];
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <HashMatchBadge check={check} />
        <span className="text-muted">{check.text}</span>
      </div>
      <dl className="grid grid-cols-[auto,1fr] gap-x-3 gap-y-1 text-xs">
        <dt className="text-muted">metadataURI</dt>
        <dd className="mono min-w-0 break-all">{str(s.metadataURI) || '—'}</dd>
        <dt className="text-muted">metadataHash</dt>
        <dd className="min-w-0">{str(s.metadataHash) ? <Hash value={str(s.metadataHash)!} kind="bytes32" /> : '—'}</dd>
      </dl>
      <table className="w-full table-fixed text-left text-xs" data-testid="onchain-vs-metadata">
        <caption className="sr-only">On-chain fields vs metadata</caption>
        <thead>
          <tr className="text-muted">
            <th className="w-28 py-1 font-medium">Field</th>
            <th className="py-1 font-medium">On-chain (ServiceRegistry)</th>
            <th className="py-1 font-medium">Metadata document</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr
              key={r.field}
              className="border-t border-border"
              data-field={r.field}
              data-differs={r.differs ? 'true' : 'false'}
            >
              <td className="py-1 text-muted">{r.field}</td>
              <td className="min-w-0 truncate py-1">{r.onchain}</td>
              <td className={`min-w-0 truncate py-1 ${r.differs ? 'text-danger' : ''}`}>
                {r.meta}
                {r.differs && <span className="sr-only"> (differs from on-chain)</span>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {!doc && check.state !== 'none' && check.state !== 'pending' && (
        <p className="text-xs text-warn">
          The metadata fields are not shown because the document is not verified against the on-chain hash.
        </p>
      )}
    </div>
  );
}
