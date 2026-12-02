import { Check, X } from 'lucide-react';
import { clsx } from 'clsx';

export interface TimelineRequest {
  status: string; requested_at: string; review_started_at?: string | null; reviewed_at: string | null;
  funded_at?: string | null; funded_on?: string | null; decline_reason?: string | null;
}

const when = (iso: string | null | undefined) => iso
  ? new Date(iso.length === 10 ? `${iso}T12:00:00` : iso).toLocaleString('en-US', iso.length === 10
      ? { month: 'short', day: 'numeric' } : { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
  : null;

/** Requested → In review → Funded (or Declined), each with when it happened. */
export function RequestTimeline({ r }: { r: TimelineRequest }) {
  const declined = r.status === 'declined';
  const funded = r.status === 'approved';
  const steps = [
    { label: 'Requested', at: when(r.requested_at), done: true },
    { label: 'In review', at: when(r.review_started_at), done: Boolean(r.review_started_at) || r.status === 'under_review' || funded || declined },
    declined
      ? { label: 'Declined', at: when(r.reviewed_at), done: true, bad: true }
      : { label: 'Funded', at: when(r.funded_at ?? r.funded_on), done: funded },
  ];
  const current = steps.findIndex((s) => !s.done);
  return (
    <ol className="flex items-start gap-0 min-w-[15rem]" aria-label="Request progress">
      {steps.map((s, i) => (
        <li key={s.label} className="flex-1 min-w-0">
          <div className="flex items-center">
            <span className={clsx('w-5 h-5 rounded-full flex items-center justify-center flex-shrink-0 border',
              'bad' in s && s.bad ? 'bg-red-600 border-red-600 text-white'
                : s.done ? 'bg-emerald-600 border-emerald-600 text-white'
                : i === current ? 'border-brand-500 bg-white' : 'border-slate-300 bg-white')}>
              {'bad' in s && s.bad ? <X className="w-3 h-3" /> : s.done ? <Check className="w-3 h-3" /> : i === current ? <span className="w-2 h-2 rounded-full bg-brand-500 animate-pulse" /> : null}
            </span>
            {i < steps.length - 1 && <span className={clsx('h-0.5 flex-1 mx-1', steps[i + 1]!.done ? 'bg-emerald-600' : 'bg-slate-200')} />}
          </div>
          <p className={clsx('text-xs mt-1 font-medium', s.done ? 'text-slate-800' : i === current ? 'text-brand-700' : 'text-slate-400')}>{s.label}</p>
          <p className="text-[11px] text-slate-500 leading-tight">{s.at ?? (i === current ? 'Next' : '')}</p>
        </li>
      ))}
    </ol>
  );
}
