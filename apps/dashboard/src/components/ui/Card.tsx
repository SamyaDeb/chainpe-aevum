import type { ReactNode } from 'react';

export function Card({
  title,
  actions,
  padding = true,
  children,
  className = '',
  ...rest
}: {
  title?: ReactNode;
  actions?: ReactNode;
  padding?: boolean;
  children?: ReactNode;
  className?: string;
} & Omit<React.HTMLAttributes<HTMLElement>, 'title'>) {
  return (
    <section className={`min-w-0 rounded-card border border-border bg-surface ${className}`} {...rest}>
      {(title || actions) && (
        <header className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
          {title && <h2 className="text-sm font-semibold">{title}</h2>}
          {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
        </header>
      )}
      <div className={padding ? 'p-4' : ''}>{children}</div>
    </section>
  );
}
