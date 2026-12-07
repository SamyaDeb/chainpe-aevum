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

const NAV = [
  { to: '/', label: 'Overview', icon: 'M3 12l9-8 9 8M5 10v10h14V10', end: true, mobile: true },
  { to: '/try', label: 'Try it', icon: 'M5 12h14M13 6l6 6-6 6', mobile: true },
  { to: '/market', label: 'Market', icon: 'M3 7h18M5 7l1 13h12l1-13M9 7V4h6v3', mobile: true },
  { to: '/agents', label: 'Agents', icon: 'M12 12a4 4 0 100-8 4 4 0 000 8zM4 21c0-4 4-6 8-6s8 2 8 6', mobile: true },
  { to: '/services', label: 'Services', icon: 'M4 6h16M4 12h16M4 18h10' },
  { to: '/payments', label: 'Payments', icon: 'M3 6h18v12H3zM3 10h18', mobile: true },
  { to: '/policies', label: 'Policies', icon: 'M12 3l8 4v5c0 5-3.5 8-8 9-4.5-1-8-4-8-9V7z' },
  { to: '/approvals', label: 'Approvals', icon: 'M5 12l4 4L19 6' },
  { to: '/risk', label: 'Risk', icon: 'M12 3l9 16H3zM12 10v4M12 17v.5' },
  {
    to: '/network',
    label: 'Network',
    icon: 'M12 3a9 9 0 100 18 9 9 0 000-18zM3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18',
  },
] as const;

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
    `flex h-9 items-center gap-3 rounded-input px-2 text-sm no-underline ${isActive ? 'bg-surface-2 text-text' : 'text-muted hover:bg-surface-2 hover:text-text'}`;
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
        className={`sticky top-0 hidden h-screen shrink-0 flex-col border-r border-border bg-surface p-2 md:flex ${collapsed ? 'w-14' : 'w-52'}`}
      >
        <div className="mb-4 flex h-9 items-center gap-2 px-2">
          <span className="font-semibold text-accent" aria-hidden="true">
            ◆
          </span>
          {!collapsed && <span className="font-semibold">ChainPe</span>}
        </div>
        <ul className="flex flex-col gap-1">
          {NAV.map((n) => (
            <li key={n.to}>
              <NavLink to={n.to} end={'end' in n} className={link} title={collapsed ? n.label : undefined}>
                <Icon d={n.icon} />
                <span className={collapsed ? 'sr-only' : ''}>{n.label}</span>
              </NavLink>
            </li>
          ))}
        </ul>
        <button
          type="button"
          className="btn btn-ghost mt-auto justify-start px-2"
          onClick={toggle}
          aria-expanded={!collapsed}
          aria-label={collapsed ? 'Expand navigation' : 'Collapse navigation'}
        >
          <Icon d={collapsed ? 'M9 6l6 6-6 6' : 'M15 6l-6 6 6 6'} />
          {!collapsed && <span>Collapse</span>}
        </button>
      </nav>
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-30 flex h-14 items-center gap-2 border-b border-border bg-bg/95 px-4 backdrop-blur">
          <span className="font-semibold text-accent md:hidden" aria-hidden="true">
            ◆
          </span>
          <div className="min-w-0 flex-1">
            <NetworkPill />
          </div>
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
            end={'end' in n}
            className={({ isActive }) =>
              `flex flex-1 flex-col items-center justify-center gap-0.5 text-[11px] no-underline ${isActive ? 'text-accent' : 'text-muted'}`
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
                  <NavLink to={n.to} end={'end' in n} className={link}>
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
