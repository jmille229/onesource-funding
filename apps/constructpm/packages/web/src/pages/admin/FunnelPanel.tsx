import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Loader2, CalendarClock, UserRound } from 'lucide-react';
import { toast } from 'sonner';
import { clsx } from 'clsx';
import { adminApi } from '../../lib/admin-api';
import { apiError, formatCurrency, formatDate } from '../../lib/api';

interface Side { viewed: number; estimated: number; started: number; submitted: number; approved: number; booked_call: number }
interface Lead {
  id: string; name: string; last_seen: string; views: number; booked_call: boolean;
  monthly_volume: string | null; days_to_pay: number | null; agencies: string | null;
}
interface Funnel { days: number; app: Side; web: Side; leads: Lead[] }

const STEPS: { key: keyof Side; label: string }[] = [
  { key: 'viewed', label: 'Looked at funding' },
  { key: 'estimated', label: 'Got an estimate' },
  { key: 'started', label: 'Started an application' },
  { key: 'submitted', label: 'Submitted it' },
  { key: 'approved', label: 'Approved' },
];

/**
 * Where people come in, and where they stop: Ledger companies (counted by
 * company) and the public apply site (counted by browser). Then the Ledger
 * companies worth a call — they looked, maybe ran the numbers, haven't
 * applied. And the contact card and "fees from" that prospects see.
 */
export function FunnelPanel() {
  const [days, setDays] = useState(90);
  const { data, isLoading } = useQuery<Funnel>({
    queryKey: ['admin-funnel', days],
    queryFn: () => adminApi.get('/funnel', { params: { days } }).then((r) => r.data.data),
    // Always current when the tab is opened.
    staleTime: 0, refetchOnMount: 'always',
  });
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-slate-900">The way into funding</h2>
          <p className="text-sm text-slate-500">From first look to approval. Applications count when started in the period.</p>
        </div>
        <div className="inline-flex rounded-lg border border-slate-200 p-0.5 bg-slate-50" role="radiogroup" aria-label="Period">
          {[30, 90, 365].map((d) => (
            <button key={d} role="radio" aria-checked={days === d} onClick={() => setDays(d)}
                    className={clsx('px-3 py-1.5 text-sm rounded-md', days === d ? 'bg-white shadow-sm font-medium' : 'text-slate-600')}>
              {d === 365 ? '12 months' : `${d} days`}
            </button>
          ))}
        </div>
      </div>
      {isLoading || !data ? <Loader2 className="w-5 h-5 animate-spin text-slate-400" /> : (
        <>
          <div className="grid lg:grid-cols-2 gap-4">
            <FunnelCard title="One Source Ledger users" unit="companies" side={data.app} />
            <FunnelCard title="Public apply site" unit="visitors" side={data.web} />
          </div>
          <section className="card overflow-x-auto">
            <div className="px-5 pt-5 pb-3">
              <h3 className="font-semibold text-slate-900">Worth a call</h3>
              <p className="text-sm text-slate-500">Ledger companies that looked at funding in this period but haven’t applied. Ran the numbers first.</p>
            </div>
            {data.leads.length === 0 ? (
              <p className="px-5 pb-5 text-sm text-slate-500">Nobody yet.</p>
            ) : (
              <table className="w-full min-w-[44rem]">
                <thead><tr>
                  <th className="table-header">Company</th><th className="table-header text-right">Bills a month</th>
                  <th className="table-header">Agencies pay in</th><th className="table-header">Agencies</th>
                  <th className="table-header">Last looked</th>
                </tr></thead>
                <tbody className="divide-y divide-slate-100">
                  {data.leads.map((l) => (
                    <tr key={l.id}>
                      <td className="table-cell font-medium text-slate-900">
                        {l.name}
                        {l.booked_call && <span className="ml-2 badge badge-green inline-flex items-center gap-1"><CalendarClock className="w-3 h-3" />Booked a call</span>}
                      </td>
                      <td className="table-cell text-right tabular-nums">{l.monthly_volume ? formatCurrency(Number(l.monthly_volume), { whole: true }) : '—'}</td>
                      <td className="table-cell">{l.days_to_pay ? `~${l.days_to_pay} days` : '—'}</td>
                      <td className="table-cell text-sm text-slate-600 max-w-[16rem] truncate" title={l.agencies ?? ''}>{l.agencies ?? '—'}</td>
                      <td className="table-cell text-sm text-slate-600">{formatDate(l.last_seen)}{l.views > 1 ? ` · ${l.views} visits` : ''}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>
        </>
      )}
      <ContactSettings />
    </div>
  );
}

function FunnelCard({ title, unit, side }: { title: string; unit: string; side: Side }) {
  const top = Math.max(1, side.viewed, side.estimated, side.started);
  return (
    <section className="card p-5">
      <h3 className="font-semibold text-slate-900">{title}</h3>
      <ol className="mt-4 space-y-2.5">
        {STEPS.map((st, i) => {
          const v = side[st.key];
          const prev = i > 0 ? side[STEPS[i - 1]!.key] : null;
          const rate = prev ? Math.round((v / prev) * 100) : null;
          return (
            <li key={st.key}>
              <div className="flex items-baseline justify-between text-sm">
                <span className="text-slate-700">{st.label}</span>
                <span className="tabular-nums">
                  <strong className="text-slate-900">{v}</strong>
                  {/* Over 100% just means some skipped the step before (applied without an estimate). */}
                  {rate !== null && prev && rate <= 100 ? <span className="text-xs text-slate-500 ml-2">{rate}%</span> : null}
                </span>
              </div>
              <div className="h-2 mt-1 rounded-full bg-slate-100 overflow-hidden" aria-hidden>
                <div className="h-full rounded-full bg-brand-500" style={{ width: `${(v / top) * 100}%` }} />
              </div>
            </li>
          );
        })}
      </ol>
      <p className="text-xs text-slate-500 mt-3">Counted in {unit}. {side.booked_call} booked a call.</p>
    </section>
  );
}

interface Settings {
  contact_name: string | null; contact_title: string | null; contact_phone: string | null; contact_email: string | null;
  booking_url: string | null; mailing_address: string | null; fee_from_pct: string | null; fee_from_effective: number | null;
}
const FIELDS: { key: keyof Omit<Settings, 'fee_from_effective'>; label: string; hint?: string; type?: string; wide?: boolean }[] = [
  { key: 'contact_name', label: 'Name', hint: 'Shown as “Talk to …” and “Book a call with …”' },
  { key: 'contact_title', label: 'Title', hint: 'e.g. CEO' },
  { key: 'contact_phone', label: 'Phone', type: 'tel' },
  { key: 'contact_email', label: 'Email', type: 'email', hint: 'Also where clients’ replies to emails go' },
  { key: 'booking_url', label: 'Booking link', type: 'url', hint: 'https:// — a Calendly, Google or HubSpot booking page', wide: true },
  { key: 'mailing_address', label: 'Mailing address', hint: 'At the foot of emails to clients', wide: true },
  { key: 'fee_from_pct', label: '“Fees from” %', hint: 'Shown to prospects. Leave blank to use the lowest rate on the Standard schedule.' },
];

function ContactSettings() {
  const qc = useQueryClient();
  const { data } = useQuery<Settings>({ queryKey: ['admin-platform-settings'], queryFn: () => adminApi.get('/platform-settings').then((r) => r.data.data) });
  const [form, setForm] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (data) setForm(Object.fromEntries(FIELDS.map((f) => [f.key, data[f.key] === null ? '' : String(data[f.key])])));
  }, [data]);
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      await adminApi.put('/platform-settings', form);
      await qc.invalidateQueries({ queryKey: ['admin-platform-settings'] });
      toast.success('Saved — prospects and clients see it now');
    } catch (err) {
      toast.error(apiError(err, 'Couldn’t save'));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="card p-5">
      <h3 className="font-semibold text-slate-900 flex items-center gap-2"><UserRound className="w-4 h-4 text-slate-400" /> Contact card and pricing</h3>
      <p className="text-sm text-slate-500 mt-0.5">
        Who prospects and clients can talk to — on “Get paid early”, the apply site, and the foot of client emails.
      </p>
      {!data ? <Loader2 className="w-5 h-5 animate-spin text-slate-400 mt-4" /> : (
        <form onSubmit={(e) => void save(e)} className="grid sm:grid-cols-2 gap-4 mt-4">
          {FIELDS.map((f) => (
            <div key={f.key} className={f.wide ? 'sm:col-span-2' : ''}>
              <label htmlFor={`ps-${f.key}`} className="label">{f.label}</label>
              {f.key === 'mailing_address' ? (
                <textarea id={`ps-${f.key}`} className="input" rows={2} value={form[f.key] ?? ''}
                          onChange={(e) => setForm((v) => ({ ...v, [f.key]: e.target.value }))} />
              ) : (
                <input id={`ps-${f.key}`} className="input" type={f.type ?? 'text'} value={form[f.key] ?? ''}
                       inputMode={f.key === 'fee_from_pct' ? 'decimal' : undefined}
                       onChange={(e) => setForm((v) => ({ ...v, [f.key]: e.target.value }))} />
              )}
              {f.hint && <p className="text-xs text-slate-500 mt-1">{f.hint}</p>}
              {f.key === 'fee_from_pct' && !form['fee_from_pct'] && (
                <p className="text-xs text-slate-600 mt-1">
                  {data.fee_from_effective ? `Showing “Fees from ${data.fee_from_effective}%” from the Standard schedule.` : 'No Standard schedule found — prospects see no figure.'}
                </p>
              )}
            </div>
          ))}
          <div className="sm:col-span-2">
            <button className="btn-primary" disabled={busy}>{busy && <Loader2 className="w-4 h-4 animate-spin" />} Save</button>
          </div>
        </form>
      )}
    </section>
  );
}
