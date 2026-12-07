/** DataTable<T>: a table ≥ 768 px, a card list below (no horizontal scroll). 36 px rows. */
import type { ReactNode } from 'react';
import { useIsDesktop } from '../../hooks/useMediaQuery.ts';
import { Skeleton } from './Skeleton.tsx';

export interface Column<T> {
  key: string;
  header: string;
  cell: (row: T) => ReactNode;
  align?: 'left' | 'right';
  /** hidden in the card list */
  desktopOnly?: boolean;
  /** extra classes for th + td (widths, `hidden xl:table-cell`) */
  className?: string;
}

export function DataTable<T>({
  columns,
  rows,
  rowKey,
  loading,
  empty,
  onRowClick,
  rowLabel,
  pagination,
  caption,
}: {
  columns: Column<T>[];
  rows: T[] | undefined;
  rowKey: (row: T) => string;
  loading?: boolean;
  empty: ReactNode;
  onRowClick?: (row: T) => void;
  rowLabel?: (row: T) => string;
  pagination?: { hasMore: boolean; onMore: () => void; loadingMore?: boolean };
  caption: string;
}) {
  const desktop = useIsDesktop();
  if (loading && !rows)
    return (
      <div className="flex flex-col gap-2" aria-busy="true" aria-label={`Loading ${caption}`}>
        {[0, 1, 2, 3].map((i) => (
          <Skeleton key={i} className="h-9" />
        ))}
      </div>
    );
  if (!rows || rows.length === 0) return <>{empty}</>;
  const more = pagination?.hasMore && (
    <div className="mt-3 flex justify-center">
      <button type="button" className="btn" onClick={pagination.onMore} disabled={pagination.loadingMore}>
        {pagination.loadingMore ? 'Loading…' : 'Load more'}
      </button>
    </div>
  );
  if (!desktop)
    return (
      <div>
        <ul className="flex flex-col gap-2" aria-label={caption}>
          {rows.map((r) => (
            <li key={rowKey(r)}>
              <div
                className={`rounded-card border border-border bg-surface-2 p-3 ${onRowClick ? 'cursor-pointer hover:border-border-strong' : ''}`}
                onClick={onRowClick ? () => onRowClick(r) : undefined}
                onKeyDown={onRowClick ? (e) => (e.key === 'Enter' ? onRowClick(r) : undefined) : undefined}
                role={onRowClick ? 'link' : undefined}
                tabIndex={onRowClick ? 0 : undefined}
                aria-label={onRowClick && rowLabel ? rowLabel(r) : undefined}
              >
                <dl className="grid grid-cols-[auto,1fr] gap-x-3 gap-y-1 text-sm">
                  {columns
                    .filter((c) => !c.desktopOnly)
                    .map((c) => (
                      <div key={c.key} className="contents">
                        <dt className="text-muted">{c.header}</dt>
                        <dd className="min-w-0 truncate text-right">{c.cell(r)}</dd>
                      </div>
                    ))}
                </dl>
              </div>
            </li>
          ))}
        </ul>
        {more}
      </div>
    );
  return (
    <div className="min-w-0">
      <table className="w-full table-fixed border-collapse text-sm">
        <caption className="sr-only">{caption}</caption>
        <thead>
          <tr className="border-b border-border text-left text-xs uppercase tracking-wide text-muted">
            {columns.map((c) => (
              <th
                key={c.key}
                scope="col"
                className={`h-9 px-2 font-medium ${c.align === 'right' ? 'text-right' : ''} ${c.className ?? ''}`}
              >
                {c.header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr
              key={rowKey(r)}
              className={`h-row border-b border-border last:border-0 ${onRowClick ? 'cursor-pointer hover:bg-surface-2' : ''}`}
              onClick={onRowClick ? () => onRowClick(r) : undefined}
              onKeyDown={onRowClick ? (e) => (e.key === 'Enter' ? onRowClick(r) : undefined) : undefined}
              tabIndex={onRowClick ? 0 : undefined}
              aria-label={onRowClick && rowLabel ? rowLabel(r) : undefined}
            >
              {columns.map((c) => (
                <td
                  key={c.key}
                  className={`truncate px-2 ${c.align === 'right' ? 'text-right' : ''} ${c.className ?? ''}`}
                >
                  {c.cell(r)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {more}
    </div>
  );
}
