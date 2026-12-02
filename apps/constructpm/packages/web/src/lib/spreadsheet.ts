/**
 * Reading a spreadsheet of invoices in the browser — CSV, or the first sheet
 * of an Excel workbook — into a header row and data rows, and guessing which
 * column is which from the header names people actually use (QuickBooks,
 * Excel trackers, agency portal exports).
 */
export type Cell = string | number | null;
export interface Sheet { headers: string[]; rows: Cell[][] }

export const IMPORT_FIELDS = [
  { key: 'agency', label: 'Agency', required: true, hint: 'Who the invoice is billed to' },
  { key: 'amount', label: 'Amount', required: true, hint: 'The invoice total' },
  { key: 'invoice_number', label: 'Invoice #', required: false, hint: 'Used to skip invoices already logged' },
  { key: 'invoice_date', label: 'Invoice date', required: false, hint: '' },
  { key: 'submitted_on', label: 'Date submitted', required: false, hint: 'When the agency got it — defaults to the invoice date' },
  { key: 'approved_on', label: 'Date approved', required: false, hint: '' },
  { key: 'status', label: 'Status', required: false, hint: 'Paid, approved, returned… — otherwise worked out from the dates' },
  { key: 'paid_on', label: 'Date paid', required: false, hint: 'Lets the app learn how long each agency takes' },
  { key: 'amount_paid', label: 'Amount paid', required: false, hint: '' },
  { key: 'balance', label: 'Balance due', required: false, hint: '' },
  { key: 'due_date', label: 'Due date', required: false, hint: '' },
  { key: 'job', label: 'Job', required: false, hint: 'Matched to your jobs by name or number' },
  { key: 'contract_reference', label: 'Contract #', required: false, hint: '' },
  { key: 'notes', label: 'Notes', required: false, hint: '' },
] as const;
export type FieldKey = typeof IMPORT_FIELDS[number]['key'];
export type Mapping = Partial<Record<FieldKey, number>>;

/** Header names, normalised (lower case, letters and digits), most specific first per field. */
const SYNONYMS: Record<FieldKey, string[]> = {
  invoice_number: ['invoice number', 'invoice no', 'invoice num', 'invoice', 'inv number', 'inv no', 'inv', 'num', 'number', 'no', 'doc number', 'document number', 'ref number'],
  agency: ['agency', 'agency name', 'customer', 'customer name', 'client', 'client name', 'bill to', 'billed to', 'payer', 'debtor', 'name', 'owner', 'government agency', 'customer job'],
  amount: ['amount', 'invoice amount', 'invoice total', 'total', 'total amount', 'amount billed', 'billed amount', 'original amount', 'face value', 'value', 'invoice value'],
  invoice_date: ['invoice date', 'date', 'issue date', 'issued', 'date issued', 'billed on', 'date billed', 'bill date', 'txn date', 'transaction date', 'created'],
  submitted_on: ['date submitted', 'submitted', 'submitted on', 'submission date', 'date sent', 'sent', 'sent on', 'sent date'],
  approved_on: ['date approved', 'approved', 'approved on', 'approval date', 'accepted', 'accepted on', 'date accepted'],
  due_date: ['due date', 'due', 'due on', 'payment due', 'date due'],
  status: ['status', 'invoice status', 'payment status', 'state', 'stage'],
  paid_on: ['date paid', 'paid on', 'paid date', 'payment date', 'date received', 'received on', 'deposit date', 'paid'],
  amount_paid: ['amount paid', 'paid amount', 'payment amount', 'payments', 'amount received', 'received amount', 'total paid'],
  balance: ['balance', 'balance due', 'open balance', 'amount due', 'outstanding', 'remaining', 'open amount'],
  job: ['job', 'job name', 'project', 'project name', 'job number', 'job no', 'project number', 'project no'],
  contract_reference: ['contract', 'contract number', 'contract no', 'po', 'po number', 'purchase order', 'task order', 'award', 'award number'],
  notes: ['notes', 'note', 'memo', 'description', 'comments', 'comment', 'remarks'],
};

const norm = (s: string) => s.toLowerCase().replace(/#/g, ' number ').replace(/[^a-z0-9]+/g, ' ').trim().replace(/\s+/g, ' ');

/** Which column each field is in: exact header names first, then headers that contain one. */
export function guessMapping(headers: string[]): Mapping {
  const h = headers.map(norm);
  const used = new Set<number>();
  const out: Mapping = {};
  const fields = Object.keys(SYNONYMS) as FieldKey[];
  for (const pass of ['exact', 'contains'] as const) {
    // Longest synonyms first, so "amount paid" claims its column before "amount" or "paid".
    const pairs = fields.flatMap((f) => SYNONYMS[f].map((syn, rank) => ({ f, syn, rank })))
      .sort((a, b) => b.syn.length - a.syn.length || a.rank - b.rank);
    for (const { f, syn } of pairs) {
      if (out[f] !== undefined) continue;
      const i = h.findIndex((name, idx) => !used.has(idx) && name !== ''
        && (pass === 'exact' ? name === syn : syn.length >= 4 && ` ${name} `.includes(` ${syn} `)));
      if (i >= 0) { out[f] = i; used.add(i); }
    }
  }
  return out;
}

const blank = (c: Cell) => c === null || String(c).trim() === '';

/** The header row: the first of the top rows that names two known columns; else the first with two filled cells. */
function headerIndex(grid: Cell[][]): number {
  const top = grid.slice(0, 15);
  const known = new Set(Object.values(SYNONYMS).flat());
  const byNames = top.findIndex((r) => r.filter((c) => !blank(c) && known.has(norm(String(c)))).length >= 2);
  if (byNames >= 0) return byNames;
  const filled = top.findIndex((r) => r.filter((c) => !blank(c)).length >= 2);
  return Math.max(0, filled);
}

function toSheet(grid: Cell[][]): Sheet {
  const hi = headerIndex(grid);
  const width = Math.max(0, ...grid.map((r) => r.length));
  const headers = Array.from({ length: width }, (_, i) => String(grid[hi]?.[i] ?? '').trim());
  const rows = grid.slice(hi + 1)
    .map((r) => Array.from({ length: width }, (_, i) => r[i] ?? null))
    .filter((r) => r.some((c) => !blank(c)))
    // QuickBooks-style footer rows ("TOTAL", "Total for …") aren't invoices.
    .filter((r) => !r.some((c) => typeof c === 'string' && /^total\b/i.test(c.trim())) || r.filter((c) => !blank(c)).length > 3);
  return { headers, rows };
}

/** RFC 4180 CSV: quoted fields, doubled quotes, commas and newlines inside quotes. */
export function parseCsv(text: string): Cell[][] {
  const out: Cell[][] = [];
  let row: Cell[] = [];
  let cell = '';
  let quoted = false;
  const s = text.replace(/^﻿/, '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (quoted) {
      if (ch === '"' && s[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"' && cell === '') quoted = true;
    else if (ch === ',' || ch === '\t') { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && s[i + 1] === '\n') i++;
      row.push(cell); out.push(row); row = []; cell = '';
    } else cell += ch;
  }
  if (cell !== '' || row.length) { row.push(cell); out.push(row); }
  return out.map((r) => r.map((c) => (typeof c === 'string' && c.trim() === '' ? null : c)));
}

const isoDate = (d: Date) => d.toISOString().slice(0, 10);

export async function readSpreadsheet(file: File): Promise<Sheet> {
  const name = file.name.toLowerCase();
  if (name.endsWith('.csv') || name.endsWith('.txt') || file.type === 'text/csv') {
    return toSheet(parseCsv(await file.text()));
  }
  if (name.endsWith('.xlsx')) {
    const { readSheet } = await import('read-excel-file/browser');
    const data = await readSheet(file);
    return toSheet(data.map((r) => r.map((c): Cell => {
      if (c === null || c === undefined) return null;
      if (c instanceof Date) return isoDate(c);
      if (typeof c === 'boolean') return c ? 'Yes' : 'No';
      return c as string | number;
    })));
  }
  if (name.endsWith('.xls')) throw new Error('That’s an older Excel file (.xls). Open it in Excel and “Save As” .xlsx or .csv, then try again.');
  throw new Error('Choose a .csv or .xlsx file.');
}

export const TEMPLATE_HEADER = ['Invoice #', 'Agency', 'Amount', 'Invoice date', 'Date submitted', 'Date approved', 'Status', 'Date paid', 'Amount paid', 'Job', 'Contract #', 'Notes'];
export const TEMPLATE_ROWS: (string | number)[][] = [
  ['1042', 'Philadelphia Housing Authority', 18500, '2026-08-04', '2026-08-04', '2026-08-29', 'Paid', '2026-09-30', 18500, 'Roof replacement', 'PHA-24-117', ''],
  ['1043', 'U.S. Army Corps of Engineers', 42750, '2026-09-02', '2026-09-03', '2026-09-24', 'Approved', '', '', '', 'W912DR-26-C-0031', 'Pay app #3'],
  ['1044', 'Chester County', 9800, '2026-10-15', '2026-10-16', '', 'Submitted', '', '', '', '', ''],
];
