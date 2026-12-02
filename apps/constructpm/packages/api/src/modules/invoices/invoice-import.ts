/**
 * Importing a company's existing invoices from a spreadsheet (CSV or Excel,
 * read in the browser): the rows arrive already mapped to these fields, as
 * the text or numbers in the cells. Planning is pure — the router loads what
 * it needs to match against and applies the plan in one transaction.
 *
 * One row per invoice. What each row becomes:
 *   - an invoice with a status worked out from what the sheet says (a Status
 *     column if there is one, otherwise the paid/approved/submitted dates and
 *     amounts), and a payment when it says when it was paid;
 *   - skipped, if its invoice # is already logged (or appears twice);
 *   - an error with the reason, if a required cell is missing or unreadable.
 * Agencies are matched by name ("Phila. Housing Auth." isn't guessed at: new
 * names become new agencies, listed in the preview); jobs by name or number.
 */
import { parseDate, parseMoney } from '../admin/import-map.js';
import { normalizeName } from '../admin/import-match.js';

export const IMPORT_FIELDS = [
  'invoice_number', 'agency', 'amount', 'invoice_date', 'submitted_on', 'approved_on', 'due_date',
  'status', 'paid_on', 'amount_paid', 'balance', 'job', 'contract_reference', 'notes',
] as const;
export type ImportField = typeof IMPORT_FIELDS[number];
export type ImportRow = Partial<Record<ImportField, string | number | null>>;

export const MAX_IMPORT_ROWS = 2000;

type Status = 'draft' | 'sent' | 'approved' | 'partially_paid' | 'paid' | 'returned';

export interface PlannedInvoice {
  row: number;
  invoice_number: string | null;     // null: assign the next INV-#### on apply
  agency: string;
  agency_key: string;
  agency_id: string | null;          // null: a new agency, created on apply
  job_id: string | null;
  amount: number;
  status: Status;
  invoice_date: string;
  submitted_on: string | null;
  approved_on: string | null;
  due_date: string;
  paid_amount: number;
  paid_on: string | null;            // a payment row only when the sheet says when
  contract_reference: string | null;
  notes: string | null;
}

export interface PlanLine {
  row: number; action: 'create' | 'skip' | 'error';
  invoice_number: string | null; agency: string | null; amount: number | null; status: Status | null;
  message: string | null; warnings: string[];
}

export interface ImportContext {
  today: string;
  /** invoice_number_key() of every invoice already logged (not void). */
  existingNumbers: Set<string>;
  agencies: { id: string; name: string }[];
  jobs: { id: string; name: string; job_number: string | null }[];
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** Dates as spreadsheets write them: 2026-12-01, 12/1/2026, 12-1-26, Dec 1, 2026, 1-Dec-2026. */
export function readDate(raw: string | number | null | undefined, field: string): string | null {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  if (!s || s === '-' || s === '—') return null;
  const dashUS = /^(\d{1,2})-(\d{1,2})-(\d{2}|\d{4})$/.exec(s);
  if (dashUS) return parseDate(`${dashUS[1]}/${dashUS[2]}/${dashUS[3]}`, field);
  const named = /^([a-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(\d{4})$/i.exec(s) ?? null;
  const dayFirst = /^(\d{1,2})[-\s]([a-z]{3})[a-z]*[-\s,]+(\d{2}|\d{4})$/i.exec(s) ?? null;
  const parts = named ? { m: named[1]!, d: named[2]!, y: named[3]! } : dayFirst ? { m: dayFirst[2]!, d: dayFirst[1]!, y: dayFirst[3]! } : null;
  if (parts) {
    const mi = MONTHS.indexOf(parts.m.toLowerCase());
    if (mi < 0) throw new Error(`${field}: could not read "${s}" as a date`);
    const y = parts.y.length === 2 ? `20${parts.y}` : parts.y;
    return `${y}-${String(mi + 1).padStart(2, '0')}-${parts.d.padStart(2, '0')}`;
  }
  const slashISO = /^(\d{4})\/(\d{1,2})\/(\d{1,2})$/.exec(s);
  if (slashISO) return `${slashISO[1]}-${slashISO[2]!.padStart(2, '0')}-${slashISO[3]!.padStart(2, '0')}`;
  const d = parseDate(s, field);
  if (d && Number.isNaN(Date.parse(`${d}T00:00:00Z`))) throw new Error(`${field}: "${s}" isn't a real date`);
  return d;
}

export function readMoney(raw: string | number | null | undefined, field: string): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'number') return Number.isFinite(raw) ? Math.round(raw * 100) / 100 : null;
  const v = parseMoney(raw, field);
  return v === null ? null : Math.round(v * 100) / 100;
}

const text = (raw: string | number | null | undefined, max: number) => {
  const s = raw === null || raw === undefined ? '' : String(raw).trim();
  return s ? s.slice(0, max) : null;
};

/** What a Status cell says, in this app's terms; null when it doesn't say. */
export function readStatus(raw: string | number | null | undefined): Status | 'void' | null {
  const s = String(raw ?? '').trim().toLowerCase();
  if (!s) return null;
  if (/void|cancel|deleted/.test(s)) return 'void';
  if (/partial/.test(s)) return 'partially_paid';
  if (/\bpaid\b|closed|complete|deposited|received/.test(s)) return 'paid';
  if (/approv/.test(s)) return 'approved';
  if (/return|reject|denied|correction/.test(s)) return 'returned';
  if (/draft|not sent|unsent|not submitted|pending submission/.test(s)) return 'draft';
  if (/open|sent|submit|pending|overdue|due|outstanding|unpaid|awaiting/.test(s)) return 'sent';
  return null;
}

/** The invoice-number comparison key, as the database's invoice_number_key() computes it. */
export const numberKey = (n: string) => n.toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/(^|[A-Z])0+(?=\d)/g, '$1');

/** Agency names compared loosely: "U.S. Army Corps" = "US Army Corps", "The Phila. Housing Auth" as normalizeName reads it. */
export const agencyKey = (name: string) =>
  normalizeName(name, 'agency').replace(/\b([a-z])((?: [a-z]\b)+)/g, (_m, a: string, rest: string) => a + rest.replace(/ /g, ''));

const addDays = (iso: string, n: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

export function planInvoiceImport(rows: ImportRow[], ctx: ImportContext) {
  const lines: PlanLine[] = [];
  const invoices: PlannedInvoice[] = [];
  const seen = new Map<string, number>();
  const agencyByKey = new Map(ctx.agencies.map((a) => [agencyKey(a.name), a]));
  const newAgencies = new Map<string, string>();      // key → name as first written
  const jobKey = (s: string) => s.trim().toLowerCase();
  const jobByKey = new Map<string, string>();
  for (const j of ctx.jobs) {
    jobByKey.set(jobKey(j.name), j.id);
    if (j.job_number) jobByKey.set(jobKey(j.job_number), j.id);
  }

  rows.forEach((r, i) => {
    const row = i + 2;    // 1-based, after the header row
    const warnings: string[] = [];
    const base = { row, invoice_number: text(r.invoice_number, 50), agency: text(r.agency, 200), amount: null as number | null,
                   status: null as Status | null, warnings };
    if (!Object.values(r).some((v) => v !== null && v !== undefined && String(v).trim() !== '')) return;   // a blank row
    try {
      if (!base.agency) throw new Error('Agency: missing');
      const amount = readMoney(r.amount, 'Amount');
      if (amount === null || amount <= 0) throw new Error('Amount: missing or not more than zero');
      base.amount = amount;

      const invoiceDate = readDate(r.invoice_date, 'Invoice date');
      let submittedOn = readDate(r.submitted_on, 'Date submitted');
      let approvedOn = readDate(r.approved_on, 'Date approved');
      const due = readDate(r.due_date, 'Due date');
      const paidOn = readDate(r.paid_on, 'Date paid');
      const amountPaid = readMoney(r.amount_paid, 'Amount paid');
      const balance = readMoney(r.balance, 'Balance');
      for (const [d, label] of [[invoiceDate, 'Invoice date'], [submittedOn, 'Date submitted'], [approvedOn, 'Date approved'], [paidOn, 'Date paid']] as const) {
        if (d && d > ctx.today) throw new Error(`${label}: ${d} is in the future`);
      }

      // How much has been paid: the Amount paid column, else what the balance implies.
      let paid = amountPaid ?? (balance !== null ? Math.round((amount - balance) * 100) / 100 : null);
      if (paid !== null && (paid < 0 || paid > amount + 0.005)) {
        throw new Error(`Amount paid: ${paid} doesn't fit an invoice of ${amount}`);
      }

      const said = readStatus(r.status);
      if (said === 'void') {
        lines.push({ ...base, action: 'skip', message: 'Void in the sheet — not imported' });
        return;
      }
      if (r.status !== null && r.status !== undefined && String(r.status).trim() && said === null) {
        warnings.push(`Status "${String(r.status).trim()}" not recognised — worked out from the dates instead`);
      }
      let status: Status = said
        ?? (paid !== null && paid >= amount - 0.005 ? 'paid'
          : paid !== null && paid > 0 ? 'partially_paid'
          : paidOn ? 'paid'
          : approvedOn ? 'approved'
          : 'sent');
      if (status === 'paid' && (paid === null || paid < amount - 0.005)) paid = amount;
      if (status !== 'paid' && status !== 'partially_paid') paid = paid && paid > 0 ? paid : 0;
      if (status === 'partially_paid' && !(paid && paid > 0)) { status = 'sent'; paid = 0; }
      if (paid && paid > 0 && status !== 'paid' && status !== 'partially_paid') {
        status = paid >= amount - 0.005 ? 'paid' : 'partially_paid';
      }

      // Dates: issued, then submitted (an invoice in the sheet was sent unless it says otherwise).
      const issued = invoiceDate ?? submittedOn ?? approvedOn ?? ctx.today;
      if (status !== 'draft') submittedOn = submittedOn ?? invoiceDate ?? approvedOn ?? issued;
      else { submittedOn = null; approvedOn = null; }
      if (approvedOn && submittedOn && approvedOn < submittedOn) {
        warnings.push('Approved before it was submitted — using the approval date for both');
        submittedOn = approvedOn;
      }
      if (paidOn && submittedOn && paidOn < submittedOn) throw new Error('Date paid: before the invoice was submitted');
      if (['paid', 'partially_paid'].includes(status) && !paidOn) {
        warnings.push('No payment date — marked paid, but it won’t count toward how long agencies take');
      }

      const number = base.invoice_number;
      if (number) {
        const key = numberKey(number);
        if (ctx.existingNumbers.has(key)) {
          lines.push({ ...base, status, action: 'skip', message: `${number} is already logged` });
          return;
        }
        const first = seen.get(key);
        if (first) {
          lines.push({ ...base, status, action: 'skip', message: `Same invoice # as row ${first}` });
          return;
        }
        seen.set(key, row);
      }

      const key = agencyKey(base.agency);
      const match = agencyByKey.get(key);
      if (!match && !newAgencies.has(key)) newAgencies.set(key, base.agency);

      let jobId: string | null = null;
      const job = text(r.job, 200);
      if (job) {
        jobId = jobByKey.get(jobKey(job)) ?? null;
        if (!jobId) warnings.push(`Job "${job}" not found — imported without a job`);
      }

      invoices.push({
        row, invoice_number: number, agency: match?.name ?? newAgencies.get(key)!, agency_key: key,
        agency_id: match?.id ?? null, job_id: jobId, amount, status,
        invoice_date: issued, submitted_on: submittedOn,
        approved_on: ['approved', 'partially_paid', 'paid'].includes(status) ? approvedOn : null,
        due_date: due ?? addDays(submittedOn ?? issued, 30),
        paid_amount: paid ?? 0, paid_on: paid && paid > 0 ? paidOn : null,
        contract_reference: text(r.contract_reference, 100), notes: text(r.notes, 2000),
      });
      lines.push({ ...base, status, action: 'create', message: null });
    } catch (e) {
      lines.push({ ...base, action: 'error', message: (e as Error).message });
    }
  });

  return {
    invoices, lines,
    new_agencies: [...newAgencies.values()].sort((a, b) => a.localeCompare(b)),
    counts: {
      create: lines.filter((l) => l.action === 'create').length,
      skip: lines.filter((l) => l.action === 'skip').length,
      error: lines.filter((l) => l.action === 'error').length,
    },
  };
}
