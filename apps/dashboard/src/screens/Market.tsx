/** Screen 4 — Marketplace. */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { DiscoverServicesArgs } from '../api/generated.ts';
import { ServiceCard } from '../components/market/ServiceCard.tsx';
import { AmountInput } from '../components/ui/AmountInput.tsx';
import { Dialog } from '../components/ui/Dialog.tsx';
import { EmptyState } from '../components/ui/EmptyState.tsx';
import { ErrorState } from '../components/ui/ErrorState.tsx';
import { PageHeader } from '../components/ui/PageHeader.tsx';
import { Skeleton } from '../components/ui/Skeleton.tsx';
import { useServices } from '../hooks/data.ts';
import { useFlip } from '../hooks/useFlip.ts';
import { useIsDesktop } from '../hooks/useMediaQuery.ts';
import { useLiveEvents } from '../live/LiveProvider.tsx';

type Query = NonNullable<DiscoverServicesArgs['query']>;

function Filters({ q, set }: { q: Query; set: (patch: Partial<Query>) => void }) {
  return (
    <div className="flex flex-col gap-4">
      <div>
        <label className="label" htmlFor="f-category">
          Category
        </label>
        <input
          id="f-category"
          className="input"
          placeholder="e.g. research"
          defaultValue={q.category ?? ''}
          onChange={(e) => set({ category: e.target.value.trim() || undefined })}
        />
      </div>
      <AmountInput
        label="Max price"
        defaultValue=""
        onChange={(a) => set({ maxPriceAtomic: a === null ? undefined : a.toString() })}
        hint="Leave empty for any price."
      />
      <div>
        <label className="label" htmlFor="f-mode">
          Mode
        </label>
        <select
          id="f-mode"
          className="input"
          value={q.mode ?? ''}
          onChange={(e) => set({ mode: (e.target.value || undefined) as Query['mode'] })}
        >
          <option value="">any</option>
          <option value="escrow">escrow</option>
          <option value="direct">direct</option>
        </select>
      </div>
      <div className="grid grid-cols-2 gap-3">
        <div>
          <label className="label" htmlFor="f-score">
            Min score
          </label>
          <input
            id="f-score"
            className="input mono"
            inputMode="numeric"
            pattern="\d*"
            defaultValue={q.minScore ?? ''}
            onChange={(e) => set({ minScore: /^\d{1,3}$/.test(e.target.value) ? e.target.value : undefined })}
          />
        </div>
        <div>
          <label className="label" htmlFor="f-conf">
            Min confidence
          </label>
          <input
            id="f-conf"
            className="input mono"
            inputMode="numeric"
            pattern="\d*"
            defaultValue={q.minConfidence ?? ''}
            onChange={(e) => set({ minConfidence: /^\d{1,3}$/.test(e.target.value) ? e.target.value : undefined })}
          />
        </div>
      </div>
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={q.validator === 'any'}
          onChange={(e) => set({ validator: e.target.checked ? 'any' : undefined })}
        />
        Validator required
      </label>
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={q.available === 'true'}
          onChange={(e) => set({ available: e.target.checked ? 'true' : undefined })}
        />
        Available now (≥ 90 % in 24 h)
      </label>
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={q.includeUnverified === 'true'}
          onChange={(e) => set({ includeUnverified: e.target.checked ? 'true' : undefined })}
        />
        Include services with unverified metadata
      </label>
    </div>
  );
}

export default function Market() {
  const desktop = useIsDesktop();
  const [text, setText] = useState('');
  const [q, setQ] = useState<Query>({ sort: 'rank', limit: '50' });
  const set = (patch: Partial<Query>) => setQ((x) => ({ ...x, ...patch }));
  useEffect(() => {
    const t = setTimeout(() => set({ q: text.trim() || undefined }), 250);
    return () => clearTimeout(t);
  }, [text]);
  const res = useServices(q);
  // live re-ordering: ranking.changed invalidates ['services']; the list animates with FLIP and moved cards are highlighted
  const [announce, setAnnounce] = useState('');
  // one announcement per burst: the service that climbed highest
  const best = useRef<{ rank: number; text: string } | null>(null);
  useLiveEvents((e) => {
    if (e.type !== 'ranking.changed' || e.data.newRank === null) return;
    if (e.data.oldRank !== null && e.data.newRank >= e.data.oldRank) return;
    const text = `Ranking updated: a ${e.data.category} service moved to position ${e.data.newRank}.`;
    if (!best.current)
      setTimeout(() => {
        setAnnounce(best.current?.text ?? '');
        best.current = null;
      }, 150);
    if (!best.current || e.data.newRank < best.current.rank) best.current = { rank: e.data.newRank, text };
  });
  const list = useMemo(() => res.data?.data ?? [], [res.data]);
  const ref = useFlip(list.map((s) => s.serviceId));
  const prev = useRef<string[]>([]);
  const [moved, setMoved] = useState<Set<string>>(new Set());
  useEffect(() => {
    const ids = list.map((s) => s.serviceId);
    const changed = ids.filter(
      (id, i) => prev.current.length > 0 && prev.current.indexOf(id) !== -1 && prev.current.indexOf(id) !== i,
    );
    prev.current = ids;
    if (changed.length) {
      setMoved(new Set(changed));
      const t = setTimeout(() => setMoved(new Set()), 1500);
      return () => clearTimeout(t);
    }
    return undefined;
  }, [list]);

  return (
    <div>
      <PageHeader
        title="Marketplace"
        subtitle="Services ranked by trust, confidence, relevance, availability and price fit."
      />
      <div className="mb-4 flex flex-wrap gap-2">
        <input
          type="search"
          className="input min-w-0 flex-1"
          placeholder="Search services"
          aria-label="Search services"
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        <select
          className="input w-auto"
          aria-label="Sort by"
          value={q.sort}
          onChange={(e) => set({ sort: e.target.value as Query['sort'] })}
        >
          <option value="rank">Sort: rank</option>
          <option value="price">Sort: price</option>
          <option value="score">Sort: score</option>
          <option value="recent">Sort: recent</option>
        </select>
        {!desktop && (
          <Dialog
            title="Filters"
            trigger={
              <button type="button" className="btn">
                Filters
              </button>
            }
          >
            <Filters q={q} set={set} />
          </Dialog>
        )}
      </div>
      <p className="sr-only" role="status" aria-live="polite">
        {announce}
      </p>
      <div className="grid grid-cols-1 gap-4 md:grid-cols-[240px,minmax(0,1fr)]">
        {desktop && (
          <aside aria-label="Filters" className="rounded-card border border-border bg-surface p-4">
            <Filters q={q} set={set} />
          </aside>
        )}
        <div className="min-w-0">
          {res.isError ? (
            <ErrorState error={res.error} onRetry={() => void res.refetch()} title="Cannot load services" />
          ) : res.isPending ? (
            <div className="grid grid-cols-1 gap-3 xl:grid-cols-2">
              {[0, 1, 2, 3].map((i) => (
                <Skeleton key={i} className="h-40" />
              ))}
            </div>
          ) : list.length === 0 ? (
            <EmptyState
              title="No services match"
              body="Loosen the filters, or publish the first service in this category."
              command="chainpe service publish --name research --price 0.5 --category research --mode escrow --endpoint https://my-agent.example"
            />
          ) : (
            <ul className="grid grid-cols-1 gap-3 xl:grid-cols-2" aria-label="Services">
              {list.map((s, i) => (
                <ServiceCard
                  key={s.serviceId}
                  ref={ref(s.serviceId)}
                  s={s}
                  position={i + 1}
                  highlight={moved.has(s.serviceId)}
                />
              ))}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}
