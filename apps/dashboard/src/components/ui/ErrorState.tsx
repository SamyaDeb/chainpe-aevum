/** Inline error: plain sentence + code + retry (spec §4 "Errors"). */
import { decodeError } from '../../lib/txErrors.ts';

export function ErrorState({
  error,
  onRetry,
  title = 'Something went wrong',
}: {
  error: unknown;
  onRetry?: () => void;
  title?: string;
}) {
  const d = decodeError(error);
  return (
    <div role="alert" className="flex flex-col items-start gap-2 rounded-card border border-danger/50 bg-danger/5 p-4">
      <div className="font-medium text-danger">{title}</div>
      <p className="break-words text-sm">{d.message}</p>
      <div className="mono text-xs text-muted">{d.code}</div>
      {onRetry && (
        <button type="button" className="btn" onClick={onRetry}>
          Retry
        </button>
      )}
    </div>
  );
}
