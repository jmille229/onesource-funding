import { useEffect, useRef, useState } from 'react';
import { Outlet, NavLink, useLocation } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import {
  LayoutDashboard, FolderKanban, FileText, Users, BarChart3,
  LogOut, Menu, X, Banknote, Settings,
} from 'lucide-react';
import { useAuthStore } from '../../stores/auth.store';
import { api, apiError, formatCurrency } from '../../lib/api';
import { toast } from 'sonner';
import { useFundingAccount } from '../../lib/funding';
import { useInvoiceSummary } from '../../lib/invoices';
import { LedgerMark } from '../brand/LedgerMark';
import { clsx } from 'clsx';

export interface Workspace {
  /** The company has at least one job (the dashboard's Open jobs card). Jobs itself is always in the menu. */
  hasJobs: boolean;
}

/**
 * How this company's app is set up. null while it loads.
 *
 * There is one app, One Source Ledger: invoices, with funding layered on for
 * companies that factor, and jobs for anyone who wants to group invoices by
 * contract. Jobs is always in the menu and never required on an invoice; the
 * deeper project tools (budgets, tasks, subcontracts) live inside a job and
 * Reports is for everyone.
 */
export function useWorkspace(): Workspace | null {
  const user = useAuthStore((s) => s.user);
  // Under ['jobs', …], so creating a job (which invalidates ['jobs']) updates it.
  const { data: jobCount, isError } = useQuery({
    queryKey: ['jobs', 'count'],
    queryFn: () => api.get('/jobs', { params: { per_page: 1 } }).then((r) => Number(r.data.meta?.total ?? 0)),
    enabled: Boolean(user),
    staleTime: 5 * 60_000,
  });
  if (isError) return { hasJobs: true };
  if (jobCount === undefined) return null;
  return { hasJobs: jobCount > 0 };
}

// Invoices first, then jobs (invoices grouped by contract), funding (the
// layer on invoices), contacts, and Reports (receivables, agency payment times).
const nav: { to: string; icon: typeof FileText; label: string; roles?: string[] }[] = [
  { to: '/dashboard', icon: LayoutDashboard, label: 'Dashboard' },
  { to: '/invoices',  icon: FileText,        label: 'Invoices' },
  { to: '/jobs',      icon: FolderKanban,    label: 'Jobs' },
  // Funding shows the company's factoring position, so it is limited to the
  // finance-facing roles. The API enforces the same set independently. It is
  // "Funding" for a company that factors and "Get paid early" for one that
  // doesn't yet (see SidebarContent) — "early", not "now": they set up first.
  { to: '/funding',   icon: Banknote,        label: 'Funding',
    roles: ['owner', 'admin', 'accountant'] },
  { to: '/contacts',  icon: Users,           label: 'Contacts' },
  { to: '/reports',   icon: BarChart3,       label: 'Reports' },
  { to: '/settings',  icon: Settings,        label: 'Settings', roles: ['owner', 'admin'] },
];

/** Sidebar contents — identical in the fixed desktop rail and the mobile drawer. */
function SidebarContent({ onNavigate, ws }: { onNavigate?: () => void; ws: Workspace | null }) {
  const { user, logout } = useAuthStore();
  const funding = useFundingAccount();
  // Their own approved invoices still waiting on agencies: the badge on the
  // way in, when there is any. Shared with the dashboard's query.
  const { data: summary } = useInvoiceSummary();
  const waiting = funding.isProspect ? (summary?.approved_unfunded_amount ?? 0) : 0;
  // Funding is part of the product only for a company that factors. Everyone
  // else sees the way in instead, and nothing while that's being worked out.
  // Reports (receivables aging, how each agency pays) is for everyone.
  const items = nav
    .filter((n) => n.to !== '/funding' || funding.isClient || funding.isProspect)
    .map((n) => (n.to === '/funding' && !funding.isClient
      ? { ...n, label: 'Get paid early', invite: true } : { ...n, invite: false }));

  return (
    <>
      <div className="flex items-center gap-2.5 px-5 h-16 border-b border-white/10 flex-shrink-0">
        <LedgerMark tone="dark" />
      </div>

      <nav className="flex-1 px-3 py-4 space-y-0.5 overflow-y-auto">
        {ws !== null && items
          .filter((item) => !item.roles || (user?.role && item.roles.includes(user.role)))
          .map(({ to, icon: Icon, label, invite }) => (
          <NavLink
            key={to}
            to={to}
            onClick={onNavigate}
            className={({ isActive }) =>
              clsx(
                // min-h-11 keeps every row at a comfortable touch target (~44px).
                'flex items-center gap-3 px-3 min-h-11 rounded-md text-sm font-medium transition-colors',
                // Selected: a lighter panel and a One Source blue edge, readable on navy.
                isActive ? 'bg-white/10 text-white shadow-[inset_3px_0_0_#4b8fe2]'
                  : invite ? 'text-emerald-300 hover:bg-white/5 hover:text-emerald-200'
                  : 'text-slate-300 hover:bg-white/5 hover:text-white'
              )
            }
          >
            <Icon className="w-4 h-4 flex-shrink-0" />
            <span className="whitespace-nowrap">{label}</span>
            {invite && waiting > 0 && (
              /* Just the amount: "Get paid early · $20K". The sidebar is narrow,
                 and the page itself says what it is. */
              <span className="ml-auto whitespace-nowrap rounded-full bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-300"
                    title="Approved invoices still waiting on the agency to pay">
                {formatCurrency(waiting, { short: true })}
              </span>
            )}
          </NavLink>
        ))}
      </nav>


      <div className="px-3 py-4 border-t border-white/10 flex-shrink-0">
        <div className="flex items-center gap-3 px-3 py-2 rounded-md">
          <NavLink to="/account" onClick={onNavigate} title="Your account"
                   className="flex flex-1 min-w-0 items-center gap-3 rounded-md -m-1 p-1 hover:bg-white/5">
            <div className="w-8 h-8 rounded-full bg-link flex items-center justify-center text-sm font-semibold flex-shrink-0">
              {user?.first_name?.[0]}{user?.last_name?.[0]}
            </div>
            <div className="flex-1 min-w-0">
              <p className="text-sm font-medium text-white truncate">
                {user?.first_name} {user?.last_name}
              </p>
              <p className="text-xs text-slate-400 truncate">Your account</p>
            </div>
          </NavLink>
          {/* Always visible. This was opacity-0 until hover, so there was no way
              to log out at all on a touch device. */}
          <button
            onClick={logout}
            className="p-2 -mr-1 rounded-md text-slate-400 hover:text-white hover:bg-white/5 transition-colors"
            aria-label="Log out"
            title="Log out"
          >
            <LogOut className="w-4 h-4" />
          </button>
        </div>
      </div>
    </>
  );
}

export function AppLayout() {
  const [drawerOpen, setDrawerOpen] = useState(false);
  const location = useLocation();
  const closeRef = useRef<HTMLButtonElement>(null);
  const ws = useWorkspace();

  // Close on navigation so tapping a link doesn't leave the drawer over the page.
  useEffect(() => { setDrawerOpen(false); }, [location.pathname]);

  // Escape closes; lock background scroll while the drawer covers the screen.
  useEffect(() => {
    if (!drawerOpen) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setDrawerOpen(false); };
    document.addEventListener('keydown', onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    closeRef.current?.focus();
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = prev;
    };
  }, [drawerOpen]);

  return (
    // 100dvh, not 100vh: on mobile browsers the URL bar makes vh taller than the
    // visible area, which pushed the bottom of the app off-screen.
    <div className="flex h-[100dvh] bg-slate-50">
      {/* Desktop rail — only from lg up. Below that it ate 240px of a 390px
          screen, which is what made every list page unreadable. */}
      <aside className="hidden lg:flex w-60 flex-col bg-os-navy-dark text-white flex-shrink-0">
        <SidebarContent ws={ws} />
      </aside>

      {/* Mobile drawer */}
      {drawerOpen && (
        <div className="lg:hidden fixed inset-0 z-50 flex">
          <button
            className="absolute inset-0 bg-slate-900/60"
            aria-label="Close navigation"
            tabIndex={-1}
            onClick={() => setDrawerOpen(false)}
          />
          <aside
            role="dialog"
            aria-modal="true"
            aria-label="Main navigation"
            className="relative flex w-[17rem] max-w-[85%] flex-col bg-os-navy-dark text-white shadow-xl"
          >
            <button
              ref={closeRef}
              onClick={() => setDrawerOpen(false)}
              className="absolute top-4 right-3 p-2 rounded-md text-slate-400 hover:text-white hover:bg-white/5"
              aria-label="Close navigation"
            >
              <X className="w-5 h-5" />
            </button>
            <SidebarContent ws={ws} onNavigate={() => setDrawerOpen(false)} />
          </aside>
        </div>
      )}

      {/* min-w-0 lets this column shrink below its content width, which is what
          allows inner tables to scroll instead of forcing the whole page wide. */}
      <div className="flex-1 flex flex-col min-w-0">
        <header className="lg:hidden flex items-center gap-3 h-14 px-4 bg-os-navy-dark text-white flex-shrink-0">
          <button
            onClick={() => setDrawerOpen(true)}
            className="p-2 -ml-2 rounded-md hover:bg-white/10"
            aria-label="Open navigation"
            aria-expanded={drawerOpen}
          >
            <Menu className="w-5 h-5" />
          </button>
          <LedgerMark tone="dark" size="sm" />
        </header>

        <main className="flex-1 overflow-y-auto overflow-x-hidden">
          <ConfirmEmailBanner />
          {ws === null
            ? <div className="p-10 flex justify-center"><div className="animate-spin rounded-full h-6 w-6 border-b-2 border-slate-400" /></div>
            : <Outlet />}
        </main>
      </div>
    </div>
  );
}

/** A new self-serve account hasn't confirmed its email yet: a quiet reminder with a resend. */
function ConfirmEmailBanner() {
  const user = useAuthStore((s) => s.user);
  const [sent, setSent] = useState(false);
  if (!user || user.email_verified !== false) return null;
  const resend = () => api.post('/auth/email/verify/resend')
    .then(() => setSent(true))
    .catch((e) => toast.error(apiError(e, 'Couldn’t send it')));
  return (
    <div className="bg-amber-50 border-b border-amber-200 px-4 py-2 text-sm text-amber-900 flex flex-wrap items-center gap-x-3 gap-y-1">
      <span>Confirm your email: we sent a link to <strong>{user.email}</strong>.</span>
      {sent ? <span className="text-amber-700">Sent again.</span>
            : <button className="font-medium underline" onClick={() => void resend()}>Resend</button>}
    </div>
  );
}
