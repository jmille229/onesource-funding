import { FileText } from 'lucide-react';
import { formatCurrency } from '../../lib/api';
import { feeRows, pctText, type ClientTerms } from '../../lib/fees';

/** A client's own terms, in plain words: the advance, the fee by how fast the agency pays, recourse. */
export function YourTerms({ terms }: { terms: ClientTerms }) {
  const rows = feeRows(terms);
  return (
    <section className="card p-5" aria-labelledby="terms-title">
      <h2 id="terms-title" className="text-base font-semibold text-slate-900 flex items-center gap-2">
        <FileText className="w-4 h-4 text-slate-400" /> Your terms
      </h2>
      <dl className="grid grid-cols-2 sm:grid-cols-3 gap-3 mt-4 text-sm">
        <div className="rounded-lg bg-slate-50 p-3">
          <dt className="text-slate-500">Advance</dt>
          <dd className="font-semibold text-slate-900">{pctText(terms.advance_rate_pct)} of the invoice</dd>
        </div>
        <div className="rounded-lg bg-slate-50 p-3">
          <dt className="text-slate-500">Recourse</dt>
          <dd className="font-semibold text-slate-900">{terms.recourse_days} days after funding</dd>
        </div>
        {terms.credit_limit !== null && (
          <div className="rounded-lg bg-slate-50 p-3">
            <dt className="text-slate-500">Credit limit</dt>
            <dd className="font-semibold text-slate-900 tabular-nums">{formatCurrency(terms.credit_limit, { whole: true })}</dd>
          </div>
        )}
      </dl>
      {rows.length > 0 && (
        <div className="mt-4">
          <p className="text-sm font-medium text-slate-800">The fee, by how soon the agency pays after you’re funded</p>
          <div className="mt-2 overflow-x-auto">
            <table className="text-sm min-w-full">
              <thead>
                <tr className="text-xs text-slate-500">
                  <th className="text-left font-medium pr-4 py-1">Paid within</th>
                  {rows.map((r) => <th key={r.within} className="font-medium px-2 py-1 text-right tabular-nums">{r.within}d</th>)}
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td className="pr-4 py-1 text-slate-600">Fee</td>
                  {rows.map((r) => <td key={r.within} className="px-2 py-1 text-right tabular-nums font-medium text-slate-900">{pctText(r.pct)}</td>)}
                </tr>
              </tbody>
            </table>
          </div>
          <p className="text-xs text-slate-500 mt-2">
            A percentage of the invoice, taken from the reserve when the agency pays — the rest of the reserve comes to you.
            Your agreement has the full schedule.
          </p>
        </div>
      )}
    </section>
  );
}
