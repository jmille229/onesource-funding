import { useState } from 'react';
import { ArrowRight, Calculator } from 'lucide-react';
import { clsx } from 'clsx';
import { formatCurrency } from '../../lib/api';
import { FUNDING_TERMS } from '../../lib/funding';
import { DAY_OPTIONS, estimate, agencyPhrase, dayLabel, feeFromText, type EstimateAnswers } from '../../lib/estimate';

const money = (n: number) => formatCurrency(Math.round(n / 100) * 100, { whole: true });

/**
 * Three questions, then what funding would mean for them — in their own
 * numbers. Inside the app the answers come prefilled from their invoices.
 */
export function QuickEstimate({ initial, hints, feeFrom, tone = 'app', onEstimate, children }: {
  initial?: Partial<EstimateAnswers>;
  /** Where a prefilled answer came from, e.g. "your average over the last 6 months". */
  hints?: Partial<Record<keyof EstimateAnswers, string>>;
  feeFrom: number | null | undefined;
  tone?: 'app' | 'web';
  onEstimate?: (a: EstimateAnswers) => void;
  /** What to do next, shown under the result. */
  children?: (a: EstimateAnswers) => React.ReactNode;
}) {
  const [volume, setVolume] = useState(initial?.monthly_volume ? String(Math.round(initial.monthly_volume)) : '');
  const [agencies, setAgencies] = useState(initial?.agencies ?? '');
  const [days, setDays] = useState<number | null>(initial?.days_to_pay ?? null);
  const [shown, setShown] = useState<EstimateAnswers | null>(null);
  const num = Number(volume.replace(/[^0-9.]/g, ''));
  const ready = num > 0 && days !== null;
  const answers: EstimateAnswers = { monthly_volume: ready ? num : null, agencies: agencies.trim(), days_to_pay: days };
  const btn = tone === 'web' ? 'btn-os' : 'btn-primary';

  const show = (e: React.FormEvent) => {
    e.preventDefault();
    if (!ready) return;
    setShown(answers);
    onEstimate?.(answers);
  };
  const r = shown ? estimate(shown) : null;
  const who = shown ? agencyPhrase(shown.agencies) : null;

  return (
    <div>
      <form onSubmit={show} className="space-y-4" aria-label="Quick estimate">
        <div>
          <label htmlFor="est-volume" className="label">About how much do you bill agencies in a typical month?</label>
          <div className="relative">
            <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400">$</span>
            <input id="est-volume" inputMode="numeric" className="input pl-7" placeholder="50,000"
                   value={volume ? Number(volume.replace(/[^0-9]/g, '') || 0).toLocaleString('en-US') : ''}
                   onChange={(e) => { setVolume(e.target.value.replace(/[^0-9]/g, '')); setShown(null); }} />
          </div>
          {hints?.monthly_volume && <p className="text-xs text-slate-500 mt-1">{hints.monthly_volume}</p>}
        </div>
        <div>
          <label htmlFor="est-agencies" className="label">Which agencies do you bill? <span className="font-normal text-slate-500">(optional)</span></label>
          <input id="est-agencies" className="input" placeholder="e.g. Philadelphia Housing Authority, US Army Corps" maxLength={500}
                 value={agencies} onChange={(e) => { setAgencies(e.target.value); setShown(null); }} />
          {hints?.agencies && <p className="text-xs text-slate-500 mt-1">{hints.agencies}</p>}
        </div>
        <fieldset>
          <legend className="label">How long do they usually take to pay you?</legend>
          <div className="flex flex-wrap gap-2">
            {DAY_OPTIONS.map((o) => (
              <button key={o.value} type="button" aria-pressed={days === o.value}
                      onClick={() => { setDays(o.value); setShown(null); }}
                      className={clsx('px-3 py-1.5 rounded-full border text-sm transition-colors',
                        days === o.value
                          ? (tone === 'web' ? 'bg-os-navy border-os-navy text-white' : 'bg-brand-600 border-brand-600 text-white')
                          : 'border-slate-300 text-slate-700 hover:border-slate-400 bg-white')}>
                {o.label}
              </button>
            ))}
          </div>
          {hints?.days_to_pay && <p className="text-xs text-slate-500 mt-1">{hints.days_to_pay}</p>}
        </fieldset>
        {!shown && (
          <button className={`${btn} w-full sm:w-auto`} disabled={!ready}>
            <Calculator className="w-4 h-4" /> See my estimate
          </button>
        )}
      </form>

      {shown && r && (
        <div className="mt-5 rounded-xl border border-emerald-200 bg-emerald-50/70 p-5" role="status" aria-live="polite">
          <p className="text-sm font-medium text-emerald-900">Your estimate{who ? ` · billing ${who}` : ''}</p>
          <p className="mt-1 text-2xl sm:text-3xl font-bold text-slate-900 tabular-nums">
            {money(r.perMonthLow)}–{money(r.perMonthHigh)}<span className="text-base font-medium text-slate-600"> a month</span>
          </p>
          <p className="text-sm text-slate-700 mt-1">
            of your approved invoices could be in your account within 24 hours of approval — instead of waiting {dayLabel(shown.days_to_pay)} for the agency.
          </p>
          <dl className="mt-4 grid sm:grid-cols-2 gap-3 text-sm">
            <div className="rounded-lg bg-white/80 border border-emerald-100 p-3">
              <dt className="text-slate-500">Tied up waiting on agencies today</dt>
              <dd className="font-semibold text-slate-900 tabular-nums">about {money(r.tiedUp)}</dd>
            </div>
            <div className="rounded-lg bg-white/80 border border-emerald-100 p-3">
              <dt className="text-slate-500">{feeFromText(feeFrom)}</dt>
              <dd className="font-semibold text-slate-900">tied to how fast the agency pays</dd>
            </div>
          </dl>
          <p className="text-xs text-slate-600 mt-3">{FUNDING_TERMS}. An estimate from your answers — your terms are set when you’re approved.</p>
          {children && <div className="mt-4">{children(shown)}</div>}
          <button type="button" className="text-xs text-slate-500 hover:text-slate-700 mt-3 inline-flex items-center gap-1"
                  onClick={() => setShown(null)}>
            Change my answers <ArrowRight className="w-3 h-3" />
          </button>
        </div>
      )}
    </div>
  );
}
