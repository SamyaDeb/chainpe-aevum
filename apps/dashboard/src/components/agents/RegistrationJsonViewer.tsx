/**
 * RegistrationJsonViewer: the agent registration file, read-only, monospace, collapsible.
 * data: URIs are decoded locally, ChainPe-store documents are read through the API; any other host is only linked (the CSP forbids
 * third-party fetches, and the indexer's "Card valid" check already covers it). Rendered as text, never as HTML.
 */
import { useEvidence } from '../../hooks/data.ts';
import { decodeAgentUri, prettyJson } from '../../lib/documents.ts';
import { ErrorState } from '../ui/ErrorState.tsx';
import { ExternalLink, safeHttpsUrl } from '../ui/ExternalLink.tsx';
import { Skeleton } from '../ui/Skeleton.tsx';
import { CopyButton } from '../ui/CopyButton.tsx';

export function useRegistrationDoc(uri: string | null | undefined) {
  const d = decodeAgentUri(uri);
  const store = useEvidence(d.kind === 'store' ? d.hash : null);
  if (d.kind === 'data') return { decoded: d, doc: d.doc as unknown, loading: false, error: null };
  if (d.kind === 'store')
    return { decoded: d, doc: store.data as unknown, loading: store.isPending, error: store.error };
  return { decoded: d, doc: undefined, loading: false, error: null };
}

export function RegistrationJsonViewer({ uri }: { uri: string | null | undefined }) {
  const r = useRegistrationDoc(uri);
  const source =
    r.decoded.kind === 'data'
      ? 'inline data: URI'
      : r.decoded.kind === 'store'
        ? 'ChainPe document store (content-addressed)'
        : r.decoded.kind === 'external'
          ? 'external host'
          : 'unavailable';
  return (
    <details className="group rounded-input border border-border" data-testid="registration-json">
      <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-3 py-2 text-sm">
        <span>
          Registration file <span className="text-muted">· {source}</span>
        </span>
        <span aria-hidden="true" className="text-muted group-open:rotate-90">
          ›
        </span>
      </summary>
      <div className="border-t border-border p-3">
        {r.decoded.kind === 'invalid' ? (
          <p className="text-sm text-muted">{r.decoded.reason}</p>
        ) : r.decoded.kind === 'external' ? (
          <p className="text-sm text-muted">
            Hosted by the developer at{' '}
            {safeHttpsUrl(r.decoded.href) ? (
              <ExternalLink href={r.decoded.href}>{r.decoded.href}</ExternalLink>
            ) : (
              <span className="mono break-all">{r.decoded.href}</span>
            )}
            . The dashboard does not fetch third-party URLs; the indexer validated it (see “Card valid”).
          </p>
        ) : r.error ? (
          <ErrorState error={r.error} title="Cannot load the registration file" />
        ) : r.loading ? (
          <Skeleton className="h-32" />
        ) : (
          <div className="relative">
            <div className="absolute right-0 top-0">
              <CopyButton value={prettyJson(r.doc)} label="Copy JSON" />
            </div>
            <pre
              className="mono max-h-96 overflow-auto whitespace-pre-wrap break-all pr-8 text-xs"
              aria-label="Registration JSON (read-only)"
            >
              {prettyJson(r.doc)}
            </pre>
          </div>
        )}
      </div>
    </details>
  );
}
