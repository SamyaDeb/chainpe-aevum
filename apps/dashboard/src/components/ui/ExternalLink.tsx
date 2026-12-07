/** External links: https only (spec §4 Security), always rel="noopener noreferrer". */
import type { ReactNode } from 'react';

export function safeHttpsUrl(href: string | null | undefined): string | null {
  if (!href) return null;
  try {
    const u = new URL(href);
    return u.protocol === 'https:' || (u.protocol === 'http:' && /^(localhost|127\.0\.0\.1)$/.test(u.hostname))
      ? u.toString()
      : null;
  } catch {
    return null;
  }
}

export function ExternalLink({
  href,
  children,
  className = '',
  ...rest
}: { href: string; children: ReactNode; className?: string } & React.AriaAttributes) {
  const safe = safeHttpsUrl(href);
  if (!safe) return <span className={className}>{children}</span>;
  return (
    <a href={safe} target="_blank" rel="noopener noreferrer" className={className} {...rest}>
      {children}
    </a>
  );
}
