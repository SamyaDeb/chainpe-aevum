import type { ReactNode } from 'react';
import { CopyButton } from './CopyButton.tsx';

export function EmptyState({
  title,
  body,
  command,
  action,
}: {
  title: string;
  body: string;
  command?: string;
  action?: ReactNode;
}) {
  return (
    <div className="flex flex-col items-start gap-2 rounded-card border border-dashed border-border-strong p-6">
      <h3 className="font-medium">{title}</h3>
      <p className="text-muted">{body}</p>
      {command && (
        <div className="flex max-w-full items-center gap-1 rounded-input bg-bg px-2 py-1">
          <code className="mono truncate text-xs">{command}</code>
          <CopyButton value={command} label="Copy command" />
        </div>
      )}
      {action}
    </div>
  );
}
