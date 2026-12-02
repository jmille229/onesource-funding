import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { BarChart3, Download, Table2 } from 'lucide-react';
import type { Job } from '@constructpm/shared';
import { api, formatCurrency } from '../../lib/api';
import { downloadCsv } from '../../lib/download';
import { CHART, monthLabel, niceCeil } from '../../lib/charts';
import { leftToBill } from '../../lib/jobs';

/**
 * Reports: where the money is, and how fast each agency pays — for every
 * company, not only those that factor.
 *
 *   AR aging            unpaid invoices by agency and age (days since submitted)
 *   How each agency pays approval time, payment after approval, total, slowest
 *   Billed and collected the last 12 months
 *   Jobs                contract, billed, paid and left to bill, when there are jobs
 */

interface AgingRow {
  customer_id: string; agency: string; invoice_count: number;
  d0_30: number; d31_60: number; d61_90: number; d90_plus: number; total: number; approved: number; oldest_days: number;
}
interface AgencyPay {
  agency: string; paid_count: number; avg_days_to_pay: number | null; avg_days_to_approve: number | null;
  avg_approved_to_paid: number | null; slowest_days: number | null;
}
interface Month { month: string; billed: number; collected: number }
interface Receivables {
  aging: AgingRow[]; agencies: AgencyPay[]; months: Month[];
  totals: { outstanding: number; billed_12m: number; collected_12m: number; avg_days_to_pay: number | null; paid_count: number };
}

const whole = (n: number) => formatCurrency(n, { whole: true });
const days = (n: number | null) => (n === null ? '—' : `${n} day${n === 1 ? '' : 's'}`);

export function ReportsPage() {
  const { data, isLoading } = useQuery<Receivables>({
    queryKey: ['invoices', 'receivables'],
    queryFn: () => api.get('/reports/receivables').then((r) => r.data.data),
  });
  const { data: jobs } = useQuery<Job[]>({
    queryKey: ['jobs', 'reports'],
    queryFn: () => api.get('/jobs', { params: { per_page: 100 } }).then((r) => r.data.data),
  });
  const t = data?.totals;

  return (
    <div className="page max-w-7xl mx-auto space-y-6">
      <div>
        <h1>Reports</h1>
        <p className="text-sm text-slate-500 mt-0.5">Where your money is, and how fast each agency pays.</p>
      </div>

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
        <Kpi label="Outstanding" value={t ? whole(t.outstanding) : '…'} sub="Billed and not yet paid" />
        <Kpi label="Agencies take" value={t?.avg_days_to_pay != null ? days(t.avg_days_to_pay) : '—'}
             sub={t?.paid_count ? `on average to pay you (${t.paid_count} paid invoice${t.paid_count === 1 ? '' : 's'}, last 12 months)` : 'Shows once you record payments'} />
        <Kpi label="Billed" value={t ? whole(t.billed_12m) : '…'} sub="Last 12 months" />
        <Kpi label="Collected" value={t ? whole(t.collected_12m) : '…'} sub="Last 12 months" />
      </div>

      <Aging rows={data?.aging ?? []} loading={isLoading} />
      <AgencyPayTable rows={data?.agencies ?? []} loading={isLoading} />
      {data && <BilledCollected months={data.months} />}
      {(jobs?.length ?? 0) > 0 && <JobsBilling jobs={jobs!} />}
    </div>
  );
}

function Kpi({ label, value, sub }: { label: string; value: string; sub: string }) {
  return (
    <div className="card p-4">
      <p className="text-xs font-medium uppercase tracking-wide text-slate-500">{label}</p>
      <p className="text-xl sm:text-2xl font-bold tabular-nums mt-1">{value}</p>
      <p className="text-xs text-slate-500 mt-0.5">{sub}</p>
    </div>
  );
}

function Section({ title, sub, action, children }: { title: string; sub: string; action?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="card">
      <div className="px-4 sm:px-5 py-4 border-b border-slate-100 flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="text-base font-semibold text-slate-900">{title}</h2>
          <p className="text-xs text-slate-500 mt-0.5">{sub}</p>
        </div>
        {action}
      </div>
      {children}
    </section>
  );
}

const Empty = ({ children }: { children: React.ReactNode }) => <p className="px-5 py-10 text-center text-sm text-slate-500">{children}</p>;

/** Unpaid invoices by agency, in age buckets: the classic AR aging, with the money owed at 90+ days in red. */
function Aging({ rows, loading }: { rows: AgingRow[]; loading: boolean }) {
  const total = (k: keyof AgingRow) => rows.reduce((n, r) => n + Number(r[k]), 0);
  const csv = () => downloadCsv(`ar-aging-${new Date().toISOString().slice(0, 10)}.csv`,
    ['Agency', 'Invoices', '0–30 days', '31–60 days', '61–90 days', 'Over 90 days', 'Total', 'Of which approved', 'Oldest (days)'],
    rows.map((r) => [r.agency, r.invoice_count, r.d0_30.toFixed(2), r.d31_60.toFixed(2), r.d61_90.toFixed(2), r.d90_plus.toFixed(2),
                     r.total.toFixed(2), r.approved.toFixed(2), r.oldest_days]));
  return (
    <Section title="Accounts receivable aging" sub="Unpaid invoices by agency, by days since you submitted them."
      action={rows.length > 0 && <button className="btn-secondary btn-sm" onClick={csv}><Download className="w-4 h-4" /> Download CSV</button>}>
      {loading ? <Empty>Loading…</Empty> : rows.length === 0 ? <Empty>Nothing outstanding — every billed invoice is paid.</Empty> : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[44rem] text-sm">
            <thead className="bg-slate-50">
              <tr>
                <th className="table-header">Agency</th>
                <th className="table-header text-right">0–30 days</th>
                <th className="table-header text-right">31–60</th>
                <th className="table-header text-right">61–90</th>
                <th className="table-header text-right">Over 90</th>
                <th className="table-header text-right">Total</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {rows.map((r) => (
                <tr key={r.customer_id}>
                  <td className="table-cell">
                    <span className="font-medium">{r.agency}</span>
                    <span className="block text-xs text-slate-500">
                      {r.invoice_count} invoice{r.invoice_count === 1 ? '' : 's'} · oldest {r.oldest_days} days
                      {r.approved > 0 && <> · {whole(r.approved)} approved</>}
                    </span>
                  </td>
                  <Cell v={r.d0_30} /><Cell v={r.d31_60} /><Cell v={r.d61_90} />
                  <Cell v={r.d90_plus} tone={r.d90_plus > 0 ? 'text-red-700 font-semibold' : undefined} />
                  <td className="table-cell text-right tabular-nums font-semibold">{whole(r.total)}</td>
                </tr>
              ))}
            </tbody>
            <tfoot className="border-t-2 border-slate-200 bg-slate-50 font-semibold">
              <tr>
                <td className="table-cell">Total</td>
                <Cell v={total('d0_30')} /><Cell v={total('d31_60')} /><Cell v={total('d61_90')} />
                <Cell v={total('d90_plus')} tone={total('d90_plus') > 0 ? 'text-red-700' : undefined} />
                <td className="table-cell text-right tabular-nums">{whole(total('total'))}</td>
              </tr>
            </tfoot>
          </table>
        </div>
      )}
    </Section>
  );
}

const Cell = ({ v, tone }: { v: number; tone?: string }) => (
  <td className={`table-cell text-right tabular-nums ${tone ?? (v > 0 ? '' : 'text-slate-300')}`}>{v > 0 ? whole(v) : '—'}</td>
);

/** Approval time, payment time after approval, and the total, per agency, from the last year's paid invoices. */
function AgencyPayTable({ rows, loading }: { rows: AgencyPay[]; loading: boolean }) {
  return (
    <Section title="How each agency pays" sub="From invoices paid in the last 12 months: days from submitted to approved, approved to paid, and in total.">
      {loading ? <Empty>Loading…</Empty> : rows.length === 0 ? <Empty>Shows once you’ve recorded payments on submitted invoices.</Empty> : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[44rem] text-sm">
            <thead className="bg-slate-50">
              <tr>
                <th className="table-header">Agency</th>
                <th className="table-header text-right">Paid invoices</th>
                <th className="table-header text-right">Approval takes</th>
                <th className="table-header text-right">Then pays in</th>
                <th className="table-header text-right">Total days to pay</th>
                <th className="table-header text-right">Slowest</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {rows.map((r) => (
                <tr key={r.agency}>
                  <td className="table-cell font-medium">{r.agency}</td>
                  <td className="table-cell text-right tabular-nums">{r.paid_count}</td>
                  <td className="table-cell text-right tabular-nums">{days(r.avg_days_to_approve)}</td>
                  <td className="table-cell text-right tabular-nums">{days(r.avg_approved_to_paid)}</td>
                  <td className="table-cell text-right tabular-nums font-semibold">{days(r.avg_days_to_pay)}</td>
                  <td className="table-cell text-right tabular-nums text-slate-500">{days(r.slowest_days)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Section>
  );
}

/** Two series by month: billed (navy) and collected (green — money in). A table view for exact figures. */
function BilledCollected({ months }: { months: Month[] }) {
  const [asTable, setAsTable] = useState(false);
  const [hover, setHover] = useState<number | null>(null);
  const W = 720, H = 220, L = 52, R = 8, T = 12, B = 26;
  const iw = W - L - R, ih = H - T - B;
  const max = Math.max(...months.flatMap((m) => [m.billed, m.collected]), 0);
  const top = useMemo(() => niceCeil(max), [max]);
  const band = iw / months.length;
  const bw = Math.min(12, band * 0.28);
  const y = (v: number) => T + ih - (top > 0 ? (v / top) * ih : 0);
  const bar = (x: number, v: number, fill: string) => {
    if (v <= 0) return null;
    const yt = y(v), r = Math.min(3, T + ih - yt);
    return <path fill={fill} d={`M${x},${T + ih} V${yt + r} Q${x},${yt} ${x + r},${yt} H${x + bw - r} Q${x + bw},${yt} ${x + bw},${yt + r} V${T + ih} Z`} />;
  };
  const h = hover === null ? null : months[hover]!;
  return (
    <Section title="Billed and collected" sub="The last 12 months: billed by the date you submitted, collected by the date you were paid."
      action={
        <button className="btn-ghost btn-sm" onClick={() => setAsTable((v) => !v)} aria-pressed={asTable}>
          {asTable ? <><BarChart3 className="w-4 h-4" /> Chart</> : <><Table2 className="w-4 h-4" /> Table</>}
        </button>}>
      {asTable ? (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-slate-50"><tr>
              <th className="table-header">Month</th><th className="table-header text-right">Billed</th><th className="table-header text-right">Collected</th>
            </tr></thead>
            <tbody className="divide-y divide-slate-100">
              {months.map((m) => (
                <tr key={m.month}>
                  <td className="table-cell">{monthLabel(m.month, true)}</td>
                  <td className="table-cell text-right tabular-nums">{whole(m.billed)}</td>
                  <td className="table-cell text-right tabular-nums">{whole(m.collected)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="p-4 sm:p-5">
          <div className="flex gap-4 text-xs text-slate-600 mb-2">
            <span className="inline-flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-sm" style={{ background: CHART.navy }} /> Billed</span>
            <span className="inline-flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-sm" style={{ background: CHART.green }} /> Collected</span>
          </div>
          <div className="relative overflow-x-auto">
            <svg viewBox={`0 0 ${W} ${H}`} className="w-full min-w-[34rem] h-auto" role="img"
                 aria-label="Billed and collected each month for the last 12 months" onMouseLeave={() => setHover(null)}>
              {[0, top / 2, top].map((tk) => (
                <g key={tk}>
                  <line x1={L} x2={W - R} y1={y(tk)} y2={y(tk)} stroke={CHART.grid} strokeWidth={1} />
                  <text x={L - 8} y={y(tk) + 4} textAnchor="end" fontSize={11} fill={CHART.axis}>{formatCurrency(tk, { short: true })}</text>
                </g>
              ))}
              {months.map((m, i) => {
                const cx = L + i * band + band / 2;
                const dim = hover !== null && hover !== i;
                return (
                  <g key={m.month}>
                    {bar(cx - bw - 1, m.billed, dim ? CHART.navyDim : CHART.navy)}
                    {bar(cx + 1, m.collected, dim ? CHART.greenDim : CHART.green)}
                    <text x={cx} y={H - 8} textAnchor="middle" fontSize={11} fill={CHART.axis}>{monthLabel(m.month)}</text>
                    <rect x={L + i * band} y={T} width={band} height={ih} fill="transparent"
                          onMouseEnter={() => setHover(i)} onFocus={() => setHover(i)} tabIndex={0}
                          aria-label={`${monthLabel(m.month, true)}: billed ${whole(m.billed)}, collected ${whole(m.collected)}`} />
                  </g>
                );
              })}
            </svg>
            {h && hover !== null && (
              <div className="pointer-events-none absolute top-0 z-10 rounded-md border border-slate-200 bg-white px-3 py-2 text-xs shadow-md"
                   style={hover < months.length / 2
                     ? { left: `calc(${((L + hover * band + band) / W) * 100}% + 6px)`, width: 160 }
                     : { left: `calc(${((L + hover * band) / W) * 100}% - 166px)`, width: 160 }}>
                <p className="font-semibold text-slate-900 mb-1">{monthLabel(h.month, true)}</p>
                <p className="flex justify-between"><span className="text-slate-500">Billed</span><span className="tabular-nums">{whole(h.billed)}</span></p>
                <p className="flex justify-between"><span className="text-slate-500">Collected</span><span className="tabular-nums">{whole(h.collected)}</span></p>
              </div>
            )}
          </div>
        </div>
      )}
    </Section>
  );
}

/** What's been billed against each job's contract — the same figures as the Jobs list. */
function JobsBilling({ jobs }: { jobs: Job[] }) {
  return (
    <Section title="Jobs" sub="Billed against each job’s contract.">
      <div className="overflow-x-auto">
        <table className="w-full min-w-[44rem] text-sm">
          <thead className="bg-slate-50">
            <tr>
              <th className="table-header">Job</th>
              <th className="table-header text-right">Contract</th>
              <th className="table-header text-right">Billed</th>
              <th className="table-header text-right">Paid</th>
              <th className="table-header text-right">Left to bill</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {jobs.map((j) => {
              const left = leftToBill(j.contract_amount, j.billed);
              return (
                <tr key={j.id}>
                  <td className="table-cell">
                    <Link to={`/jobs/${j.id}`} className="font-medium text-link hover:underline">{j.name}</Link>
                    <span className="block text-xs text-slate-500">{j.job_number}</span>
                  </td>
                  <td className="table-cell text-right tabular-nums">{j.contract_amount ? whole(Number(j.contract_amount)) : '—'}</td>
                  <td className="table-cell text-right tabular-nums">{whole(Number(j.billed ?? 0))}</td>
                  <td className="table-cell text-right tabular-nums">{whole(Number(j.paid ?? 0))}</td>
                  <td className={`table-cell text-right tabular-nums ${left !== null && left < 0 ? 'text-amber-700' : ''}`}>
                    {left === null ? '—' : left < 0 ? `${whole(-left)} over` : whole(left)}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </Section>
  );
}
