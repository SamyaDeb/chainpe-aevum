/** Screen 5 — Service detail, public: description, schemas (read-only), price, windows, validator. */
import { Link, useParams } from 'react-router-dom';
import { useAccount } from 'wagmi';
import { ApiError } from '../api/client.ts';
import { OnchainVsMetadata, useMetadataCheck } from '../components/services/OnchainVsMetadata.tsx';
import { JsonSchemaView } from '../components/services/JsonSchemaView.tsx';
import { ServiceForm } from '../components/services/ServiceForm.tsx';
import { Amount } from '../components/ui/Amount.tsx';
import { Badge } from '../components/ui/Badge.tsx';
import { Card } from '../components/ui/Card.tsx';
import { EmptyState } from '../components/ui/EmptyState.tsx';
import { ErrorState } from '../components/ui/ErrorState.tsx';
import { Hash } from '../components/ui/Hash.tsx';
import { PageHeader } from '../components/ui/PageHeader.tsx';
import { Skeleton } from '../components/ui/Skeleton.tsx';
import { useAgent, useInspect, useService } from '../hooks/data.ts';
import { useSession } from '../hooks/useSession.tsx';
import { duration } from '../lib/format.ts';
import { atomic, int, rec, str } from '../lib/view.ts';

function Availability({ v }: { v: unknown }) {
  // "0.9700" (numeric as text) → 97.0, without floats parsing (the dashboard bans parseFloat)
  const m = typeof v === 'string' ? /^(\d+)(?:\.(\d{0,3})\d*)?$/.exec(v) : null;
  const pct = m ? (parseInt(m[1]!, 10) * 1000 + parseInt((m[2] ?? '').padEnd(3, '0'), 10)) / 10 : null;
  if (pct === null) return <span className="text-muted">no probes yet</span>;
  return (
    <span className="flex items-center gap-2">
      <span className="h-2 w-24 rounded-full bg-surface-2" aria-hidden="true">
        <span
          className={`block h-2 rounded-full ${pct >= 90 ? 'bg-ok' : pct >= 80 ? 'bg-warn' : 'bg-danger'}`}
          style={{ width: `${Math.min(100, pct)}%` }}
        />
      </span>
      <span className="mono">{pct} %</span>
    </span>
  );
}

export default function ServiceDetail() {
  const { serviceId = '' } = useParams();
  const s = useSession();
  const { address } = useAccount();
  const q = useService(serviceId);
  const agent = useAgent(q.data?.agentId);
  const inspect = useInspect(q.data?.agentId);
  const { doc } = useMetadataCheck(q.data);
  if (q.isError) {
    if (q.error instanceof ApiError && (q.error.status === 404 || q.error.status === 400))
      return <EmptyState title="Service not found" body={`${q.error.message}.`} />;
    return <ErrorState error={q.error} onRetry={() => void q.refetch()} title="Cannot load the service" />;
  }
  if (q.isPending)
    return (
      <div className="grid gap-4 lg:grid-cols-2">
        <Skeleton className="h-64" />
        <Skeleton className="h-64" />
      </div>
    );
  const x = q.data;
  const owner =
    s.status === 'signed-in' &&
    Boolean(agent.data && address && agent.data.owner.toLowerCase() === address.toLowerCase());
  const jobs = rec(inspect.data?.jobs);
  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title={str(doc?.title) ?? x.name}
        subtitle={
          <span className="flex flex-wrap items-center gap-2">
            <span className="mono">{x.name}</span>·
            <Link to={`/agents/${x.agentId}`}>{str(rec(x.provider).name) ?? `Agent #${x.agentId}`}</Link>
            {!x.active && <Badge tone="danger">inactive</Badge>}
          </span>
        }
        actions={
          owner && (
            <ServiceForm
              agents={[{ agentId: x.agentId, name: agent.data?.name ?? null }]}
              service={x}
              trigger={
                <button type="button" className="btn">
                  Edit
                </button>
              }
            />
          )
        }
      />
      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="Terms">
          <dl className="grid grid-cols-[auto,1fr] gap-x-4 gap-y-1.5 text-sm">
            <dt className="text-muted">Price</dt>
            <dd>
              <Amount atomic={atomic(x.priceAtomic)} precision="prose" />
            </dd>
            <dt className="text-muted">Modes</dt>
            <dd>{x.modes.join(', ')}</dd>
            <dt className="text-muted">Completion window</dt>
            <dd>{x.completionWindowS !== undefined ? duration(x.completionWindowS) : '—'}</dd>
            <dt className="text-muted">Review window</dt>
            <dd>{x.reviewWindowS !== undefined ? duration(x.reviewWindowS) : '—'}</dd>
            <dt className="text-muted">Validator</dt>
            <dd className="min-w-0">
              {x.validator ? (
                <>
                  <Hash value={x.validator} kind="address" />{' '}
                  <span className="text-xs text-muted">min score {int(x.minValidationScore) ?? 0}</span>
                </>
              ) : (
                'none'
              )}
            </dd>
            <dt className="text-muted">Pay to</dt>
            <dd className="min-w-0">
              <Hash value={x.payTo} kind="address" />
            </dd>
            <dt className="text-muted">Availability (24 h)</dt>
            <dd>
              <Availability v={x.availability24h} />
            </dd>
            <dt className="text-muted">Provider jobs</dt>
            <dd>
              {inspect.data
                ? `${int(jobs.finished) ?? 0} finished of ${int(jobs.asProvider) ?? 0} paid (all services)`
                : '…'}
            </dd>
          </dl>
          {str(doc?.description) && <p className="mt-3 whitespace-pre-line text-sm">{str(doc?.description)}</p>}
        </Card>
        <Card title="On-chain vs metadata">
          <OnchainVsMetadata s={x} />
        </Card>
      </div>
      <Card title="Schemas (read-only)">
        {doc ? (
          <div className="grid gap-4 md:grid-cols-2">
            <JsonSchemaView label="Input" io={doc.input} />
            <JsonSchemaView label="Output" io={doc.output} />
          </div>
        ) : (
          <p className="text-sm text-muted">No verified metadata document, so no schemas to show.</p>
        )}
      </Card>
    </div>
  );
}
