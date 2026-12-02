import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { Check, X, ArrowRight } from 'lucide-react';
import { clsx } from 'clsx';
import { api } from '../lib/api';
import { useAuthStore } from '../stores/auth.store';
import { canEditInvoices, canRecordPayments } from '../lib/invoices';
import { useFundingAccount, dismiss, dismissedRecently, MIN_PAID_FOR_AVERAGE } from '../lib/funding';
import { fundingApplicationKey } from './FundingApplicationCard';

interface SetupStatus { company_details: boolean; invoices: number; paid_with_dates: number; open_invoices: number; agencies: number }
interface Step { key: string; done: boolean; title: string; sub: string; actions: { label: string; to: string; primary?: boolean }[]; optional?: boolean }

export const setupStatusKey = ['setup-status'] as const;

/**
 * Getting started, on the dashboard: the few things that make the app worth
 * opening — their invoices in it, paid dates so the agency figures mean
 * something, the company's details — and, for a company that doesn't factor,
 * a look at funding. Checks itself off from the data; goes away when done
 * or when put away.
 */
export function SetupChecklist({ fundingPromptShown }: { fundingPromptShown: boolean }) {
  const role = useAuthStore((s) => s.user?.role);
  const funding = useFundingAccount();
  const [hidden, setHidden] = useState(() => dismissedRecently('setup-checklist', 3650));
  const { data: st } = useQuery<SetupStatus>({
    queryKey: setupStatusKey,
    queryFn: () => api.get('/settings/setup-status').then((r) => r.data.data),
    enabled: !hidden,
  });
  const { data: app } = useQuery<{ status: string } | null>({
    queryKey: fundingApplicationKey,
    queryFn: () => api.get('/factoring/application').then((r) => r.data.data),
    enabled: !hidden && funding.isProspect,
  });
  if (hidden || !st) return null;

  const steps: Step[] = [];
  if (canEditInvoices(role)) steps.push({
    key: 'invoices', done: st.invoices > 0,
    title: 'Bring in your invoices',
    sub: 'Import the spreadsheet you track them in today, or log them one at a time.',
    actions: [{ label: 'Import a spreadsheet', to: '/invoices?import=1', primary: true }, { label: 'Log one', to: '/invoices?new=1' }],
  });
  if (canRecordPayments(role)) steps.push({
    key: 'paid', done: st.paid_with_dates >= MIN_PAID_FOR_AVERAGE,
    title: 'Record when agencies paid you',
    sub: `With ${MIN_PAID_FOR_AVERAGE} paid invoices and their dates, you’ll see how long each agency really takes to pay.`,
    actions: [{ label: 'See open invoices', to: '/invoices?status=approved' }],
  });
  if (role === 'owner' || role === 'admin') steps.push({
    key: 'company', done: st.company_details,
    title: 'Add your company’s address and phone',
    sub: 'So they’re on hand for agency paperwork.',
    actions: [{ label: 'Company settings', to: '/settings' }],
  });
  if (funding.isProspect && !fundingPromptShown) steps.push({
    key: 'funding', done: Boolean(app), optional: true,
    title: 'See what early payment could do for you',
    sub: 'Get approved invoices paid now instead of waiting on the agency. No cost to set up.',
    actions: [{ label: 'Get paid early', to: '/funding' }],
  });

  const required = steps.filter((s) => !s.optional);
  const doneCount = required.filter((s) => s.done).length;
  if (steps.length === 0 || (doneCount === required.length && steps.every((s) => s.done || s.optional))) return null;
  const next = steps.find((s) => !s.done)?.key;

  return (
    <section className="card p-5 relative" aria-labelledby="setup-title">
      <button className="absolute right-2 top-2 p-2 rounded-md text-slate-400 hover:bg-slate-100" aria-label="Hide the getting-started list"
              onClick={() => { dismiss('setup-checklist'); setHidden(true); }}>
        <X className="w-4 h-4" />
      </button>
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 pr-8">
        <h2 id="setup-title" className="text-base font-semibold text-slate-900">Getting started</h2>
        <p className="text-sm text-slate-500">{doneCount} of {required.length} done</p>
      </div>
      <div className="mt-2 h-1.5 rounded-full bg-slate-100 overflow-hidden" aria-hidden>
        <div className="h-full bg-brand-500 rounded-full transition-all" style={{ width: `${(doneCount / Math.max(1, required.length)) * 100}%` }} />
      </div>
      <ol className="mt-4 space-y-3">
        {steps.map((s) => (
          <li key={s.key} className="flex gap-3">
            <span className={clsx('mt-0.5 w-6 h-6 rounded-full flex items-center justify-center flex-shrink-0 border',
              s.done ? 'bg-emerald-600 border-emerald-600 text-white' : 'border-slate-300 text-transparent')}>
              <Check className="w-3.5 h-3.5" />
            </span>
            <div className="min-w-0 flex-1">
              <p className={clsx('font-medium', s.done ? 'text-slate-500 line-through decoration-slate-300' : 'text-slate-900')}>
                {s.title}{s.optional && !s.done && <span className="ml-2 text-xs font-normal text-slate-500 no-underline">optional</span>}
              </p>
              {!s.done && <p className="text-sm text-slate-600 mt-0.5">{s.sub}</p>}
              {!s.done && s.key === next && (
                <div className="mt-2 flex flex-wrap gap-2">
                  {s.actions.map((a) => (
                    <Link key={a.label} to={a.to} className={a.primary ? 'btn-primary btn-sm' : 'btn-secondary btn-sm'}>
                      {a.label}{a.primary && <ArrowRight className="w-4 h-4" />}
                    </Link>
                  ))}
                </div>
              )}
              {!s.done && s.key !== next && (
                <Link to={s.actions[0]!.to} className="text-sm text-link hover:text-link-hover mt-1 inline-block">{s.actions[0]!.label}</Link>
              )}
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}
