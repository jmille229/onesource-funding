import { Quote } from 'lucide-react';

/** The same facts and words as os-funding.com, so the app and the site agree. */
const STATS = [
  { value: '15+', label: 'government contractors served' },
  { value: '46', label: 'states' },
  { value: '24hr', label: 'funding turnaround' },
  { value: '100%', label: 'government-focused' },
];
const QUOTES = [
  { name: 'Nancy D.', text: 'As a small, new business, their funding has helped me grow and stay on track. The team is knowledgeable, responsive, and incredibly patient.' },
  { name: 'Keven J.', text: 'They have allowed my business to operate seamlessly. Always responsive and have literally been a life saver for my business.' },
  { name: 'Jesus M.', text: 'Their financing services have been instrumental in our company’s growth. The account managers consistently respond promptly to all our requests.' },
];

export function Proof({ quotes = 2 }: { quotes?: number }) {
  return (
    <div className="space-y-4">
      <dl className="grid grid-cols-2 sm:grid-cols-4 gap-2">
        {STATS.map((s) => (
          <div key={s.label} className="rounded-lg bg-white border border-slate-200 px-3 py-2.5 text-center">
            <dt className="sr-only">{s.label}</dt>
            <dd>
              <span className="block text-lg font-bold text-slate-900">{s.value}</span>
              <span className="block text-xs text-slate-500 leading-tight">{s.label}</span>
            </dd>
          </div>
        ))}
      </dl>
      <div className="grid gap-3">
        {QUOTES.slice(0, quotes).map((q) => (
          <figure key={q.name} className="rounded-lg bg-white border border-slate-200 p-4">
            <Quote className="w-4 h-4 text-slate-300" aria-hidden />
            <blockquote className="text-sm text-slate-700 mt-1">{q.text}</blockquote>
            <figcaption className="text-xs text-slate-500 mt-2">— {q.name}, One Source client</figcaption>
          </figure>
        ))}
      </div>
    </div>
  );
}
