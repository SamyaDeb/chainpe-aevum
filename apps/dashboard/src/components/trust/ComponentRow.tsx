import { COMPONENT_COLOR, COMPONENT_LABEL, type ComponentKey } from './bands.ts';

export function ComponentRow({
  k,
  value,
  contribution,
  sentence,
}: {
  k: ComponentKey;
  value?: string | null;
  contribution?: number | null;
  sentence?: string | null;
}) {
  return (
    <li className="flex gap-3 border-b border-border py-2 last:border-0">
      <span
        aria-hidden="true"
        className="mt-1 h-3 w-3 shrink-0 rounded-sm"
        style={{ background: COMPONENT_COLOR[k] }}
      />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <span className="font-medium">
            {COMPONENT_LABEL[k]} <span className="mono text-xs text-muted">{k}</span>
          </span>
          <span className="mono text-xs text-muted">
            {value ?? '—'} · <span className="text-text">{contribution ?? '—'}</span> pts
          </span>
        </div>
        <p className="mt-0.5 text-sm text-muted">{sentence ?? 'No explanation for this component yet.'}</p>
      </div>
    </li>
  );
}
