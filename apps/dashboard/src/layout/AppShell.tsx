/** Global chrome (spec §2): collapsible left nav (≥ 768 px), bottom nav (< 768 px), top bar, banners. */
import { useEffect, useState, type ReactNode } from 'react';
import { NavLink } from 'react-router-dom';
import { useAccount, useConnect } from 'wagmi';
import { Dialog, DialogClose } from '../components/ui/Dialog.tsx';
import { env } from '../env.ts';
import { ApprovalsBell } from './ApprovalsBell.tsx';
import { Banners } from './Banners.tsx';
import { NetworkPill } from './NetworkPill.tsx';
import { WalletButton } from './WalletButton.tsx';
import { ThemeToggle } from '../components/landing/ThemeToggle.tsx';

const NAV = [
  { to: '/overview', label: 'Overview', icon: 'M3 12l9-8 9 8M5 10v10h14V10', group: 'Explore', mobile: true },
  { to: '/try', label: 'Try it', icon: 'M5 12h14M13 6l6 6-6 6', group: 'Explore', mobile: true },
  { to: '/market', label: 'Market', icon: 'M3 7h18M5 7l1 13h12l1-13M9 7V4h6v3', group: 'Explore', mobile: true },
  {
    to: '/agents',
    label: 'Agents',
    icon: 'M12 12a4 4 0 100-8 4 4 0 000 8zM4 21c0-4 4-6 8-6s8 2 8 6',
    group: 'Explore',
    mobile: true,
  },
  { to: '/services', label: 'Services', icon: 'M4 6h16M4 12h16M4 18h10', group: 'Explore' },
  { to: '/payments', label: 'Payments', icon: 'M3 6h18v12H3zM3 10h18', group: 'Control', mobile: true },
  { to: '/policies', label: 'Mandates', icon: 'M12 3l8 4v5c0 5-3.5 8-8 9-4.5-1-8-4-8-9V7z', group: 'Control' },
  { to: '/approvals', label: 'Approvals', icon: 'M5 12l4 4L19 6', group: 'Control' },
  { to: '/risk', label: 'Risk', icon: 'M12 3l9 16H3zM12 10v4M12 17v.5', group: 'Trust' },
  {
    to: '/network',
    label: 'Network',
    icon: 'M12 3a9 9 0 100 18 9 9 0 000-18zM3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18',
    group: 'Trust',
  },
  { to: '/docs', label: 'Docs', icon: 'M6 3h9l4 4v14H6zM14 3v5h5M9 13h7M9 17h7', group: 'Learn' },
] as const;
const GROUPS = ['Explore', 'Control', 'Trust', 'Learn'] as const;

function Icon({ d }: { d: string }) {
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={d} />
    </svg>
  );
}

const STORE = 'chainpe.nav.collapsed';

/** Mock mode: connect the in-memory wallet on start (no extension involved). */
function MockAutoConnect() {
  const { isConnected } = useAccount();
  const { connect, connectors } = useConnect();
  useEffect(() => {
    if (env.mock && !isConnected && connectors[0]) connect({ connector: connectors[0] });
  }, [isConnected, connect, connectors]);
  return null;
}

export function AppShell({ children }: { children: ReactNode }) {
  const [collapsed, setCollapsed] = useState(() => {
    try {
      return localStorage.getItem(STORE) === '1';
    } catch {
      return false;
    }
  });
  const toggle = () => {
    setCollapsed((c) => {
      try {
        localStorage.setItem(STORE, c ? '0' : '1');
      } catch {
        /* storage unavailable */
      }
      return !c;
    });
  };
  const link = ({ isActive }: { isActive: boolean }) =>
    `flex h-9 items-center gap-3 rounded-full px-3 text-sm no-underline hover:no-underline ${isActive ? 'bg-accent text-on-accent' : 'text-muted hover:bg-surface-2 hover:text-text'}`;
  return (
    <div className="flex min-h-screen w-full">
      {env.mock && <MockAutoConnect />}
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:fixed focus:left-2 focus:top-2 focus:z-50 focus:rounded focus:bg-surface focus:p-2"
      >
        Skip to content
      </a>
      <nav
        aria-label="Main"
        className={`sticky top-0 hidden h-screen shrink-0 flex-col border-r border-border bg-surface md:flex ${collapsed ? 'w-16' : 'w-60'}`}
      >
        <div
          className={`flex h-16 items-center border-b border-border ${collapsed ? 'justify-center' : 'justify-between px-5'}`}
        >
          <NavLink to="/" className="text-text no-underline hover:no-underline" title="ChainPe home">
            <span className="text-xl font-semibold tracking-tight">{collapsed ? 'C' : 'ChainPe'}</span>
          </NavLink>
          {!collapsed && (
            <span className="rounded-full border border-border px-2 py-0.5 font-mono text-[10px] uppercase tracking-wide text-muted">
              testnet
            </span>
          )}
        </div>
        <div className="flex flex-1 flex-col gap-6 overflow-y-auto px-3 py-5">
          {GROUPS.map((g) => (
            <div key={g}>
              {!collapsed && (
                <div className="mb-2 px-3 font-mono text-[11px] uppercase tracking-wider text-muted">{g}</div>
              )}
              <ul className="flex flex-col gap-0.5">
                {NAV.filter((n) => n.group === g).map((n) => (
                  <li key={n.to}>
                    <NavLink
                      to={n.to}
                      className={({ isActive }) =>
                        `flex h-9 items-center gap-3 rounded-full text-sm no-underline transition-colors hover:no-underline ${collapsed ? 'justify-center' : 'px-3'} ${isActive ? 'bg-accent text-on-accent' : 'text-muted hover:bg-surface-2 hover:text-text'}`
                      }
                      title={collapsed ? n.label : undefined}
                    >
                      <Icon d={n.icon} />
                      <span className={collapsed ? 'sr-only' : ''}>{n.label}</span>
                    </NavLink>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
        <div className={`flex items-center gap-1 border-t border-border p-3 ${collapsed ? 'flex-col' : ''}`}>
          <a
            href="https://github.com/SamyaDeb/chainpe-aevum"
            className={`flex h-9 items-center gap-3 rounded-full text-sm text-muted no-underline hover:bg-surface-2 hover:text-text hover:no-underline ${collapsed ? 'w-9 justify-center' : 'flex-1 px-3'}`}
            title="GitHub"
          >
            <Icon d="M9 19c-4 1.5-4-2-6-2.5M15 21v-3.5c0-1 .1-1.4-.5-2 2.8-.3 5.5-1.4 5.5-6a4.6 4.6 0 00-1.3-3.2 4.2 4.2 0 00-.1-3.2s-1-.3-3.4 1.3a11.6 11.6 0 00-6 0C6.8 2.8 5.8 3.1 5.8 3.1a4.2 4.2 0 00-.1 3.2A4.6 4.6 0 004.4 9.5c0 4.6 2.7 5.7 5.5 6-.6.6-.6 1.2-.5 2V21" />
            <span className={collapsed ? 'sr-only' : ''}>GitHub</span>
          </a>
          <button
            type="button"
            className="inline-flex h-9 w-9 items-center justify-center rounded-full text-muted hover:bg-surface-2 hover:text-text"
            onClick={toggle}
            aria-expanded={!collapsed}
            aria-label={collapsed ? 'Expand navigation' : 'Collapse navigation'}
            title={collapsed ? 'Expand' : 'Collapse'}
          >
            <Icon d={collapsed ? 'M9 6l6 6-6 6' : 'M15 6l-6 6 6 6'} />
          </button>
        </div>
      </nav>
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-30 flex h-16 items-center gap-2 border-b border-border bg-bg/95 px-4 backdrop-blur">
          <NavLink
            to="/"
            className="text-lg font-semibold tracking-tight text-text no-underline hover:no-underline md:hidden"
          >
            ChainPe
          </NavLink>
          <div className="min-w-0 flex-1">
            <NetworkPill />
          </div>
          <ThemeToggle />
          <ApprovalsBell />
          <WalletButton />
        </header>
        <Banners />
        <main id="main" className="mx-auto w-full min-w-0 max-w-7xl flex-1 px-4 pb-24 pt-4 md:pb-8">
          {children}
        </main>
      </div>
      <nav
        aria-label="Main (mobile)"
        className="fixed inset-x-0 bottom-0 z-30 flex h-16 border-t border-border bg-surface md:hidden"
      >
        {NAV.filter((n) => 'mobile' in n).map((n) => (
          <NavLink
            key={n.to}
            to={n.to}

            className={({ isActive }) =>
              `flex flex-1 flex-col items-center justify-center gap-0.5 text-[11px] no-underline ${isActive ? 'font-medium text-text' : 'text-muted'}`
            }
          >
            <Icon d={n.icon} />
            {n.label}
          </NavLink>
        ))}
        <Dialog
          title="All screens"
          trigger={
            <button
              type="button"
              className="flex flex-1 flex-col items-center justify-center gap-0.5 text-[11px] text-muted"
            >
              <Icon d="M5 12h.01M12 12h.01M19 12h.01" />
              More
            </button>
          }
        >
          <ul className="grid grid-cols-2 gap-2" aria-label="All screens">
            {NAV.map((n) => (
              <li key={n.to}>
                <DialogClose asChild>
                  <NavLink to={n.to} className={link}>
                    <Icon d={n.icon} />
                    {n.label}
                  </NavLink>
                </DialogClose>
              </li>
            ))}
          </ul>
        </Dialog>
      </nav>
    </div>
  );
}
