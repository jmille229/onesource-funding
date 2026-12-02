import { describe, it, expect } from 'vitest';
import { planInvoiceImport, readDate, readStatus, numberKey, type ImportRow } from './invoice-import.js';

const ctx = (over: Partial<Parameters<typeof planInvoiceImport>[1]> = {}) => ({
  today: '2026-12-01',
  existingNumbers: new Set<string>(['INV12']),
  agencies: [{ id: 'a1', name: 'Philadelphia Housing Authority' }],
  jobs: [{ id: 'j1', name: 'Roof replacement', job_number: 'J-104' }],
  ...over,
});

describe('readDate', () => {
  it('reads the shapes spreadsheets write', () => {
    expect(readDate('2026-03-04', 'd')).toBe('2026-03-04');
    expect(readDate('3/4/2026', 'd')).toBe('2026-03-04');
    expect(readDate('3-4-26', 'd')).toBe('2026-03-04');
    expect(readDate('Mar 4, 2026', 'd')).toBe('2026-03-04');
    expect(readDate('4-Mar-2026', 'd')).toBe('2026-03-04');
    expect(readDate('2026/3/4', 'd')).toBe('2026-03-04');
    expect(readDate('', 'd')).toBeNull();
  });
  it('rejects what it cannot read, naming the column', () => {
    expect(() => readDate('soon', 'Date paid')).toThrow(/Date paid/);
  });
});

describe('readStatus', () => {
  it('maps common words', () => {
    expect(readStatus('Paid in full')).toBe('paid');
    expect(readStatus('Partially paid')).toBe('partially_paid');
    expect(readStatus('Approved for payment')).toBe('approved');
    expect(readStatus('Returned for correction')).toBe('returned');
    expect(readStatus('Overdue')).toBe('sent');
    expect(readStatus('Not sent')).toBe('draft');
    expect(readStatus('VOID')).toBe('void');
    expect(readStatus('???')).toBeNull();
  });
});

it('numberKey matches invoice_number_key()', () => {
  expect(numberKey('inv-0012')).toBe('INV12');
  expect(numberKey('0045')).toBe('45');
  expect(numberKey('A-0100-B')).toBe('A100B');
});

describe('planInvoiceImport', () => {
  it('works out status from dates and amounts when there is no Status column', () => {
    const rows: ImportRow[] = [
      { invoice_number: '1001', agency: 'Philadelphia Housing Authority', amount: '$12,500.00', invoice_date: '9/1/2026' },
      { invoice_number: '1002', agency: 'Philadelphia Housing Authority', amount: 8000, invoice_date: '9/1/2026', paid_on: '10/15/2026' },
      { invoice_number: '1003', agency: 'Philadelphia Housing Authority', amount: 8000, invoice_date: '9/1/2026', balance: '3,000' , paid_on: '10/2/2026'},
      { invoice_number: '1004', agency: 'Philadelphia Housing Authority', amount: 8000, invoice_date: '9/1/2026', approved_on: '9/20/2026' },
    ];
    const p = planInvoiceImport(rows, ctx());
    expect(p.invoices.map((i) => i.status)).toEqual(['sent', 'paid', 'partially_paid', 'approved']);
    expect(p.invoices[0]).toMatchObject({ amount: 12500, submitted_on: '2026-09-01', due_date: '2026-10-01', paid_amount: 0, agency_id: 'a1' });
    expect(p.invoices[1]).toMatchObject({ paid_amount: 8000, paid_on: '2026-10-15' });
    expect(p.invoices[2]).toMatchObject({ paid_amount: 5000, paid_on: '2026-10-02' });
    expect(p.counts).toEqual({ create: 4, skip: 0, error: 0 });
  });

  it('skips duplicates already logged and within the file, and voids', () => {
    const p = planInvoiceImport([
      { invoice_number: 'INV-0012', agency: 'X', amount: 1 },
      { invoice_number: 'A-7', agency: 'X', amount: 1 },
      { invoice_number: 'a7', agency: 'X', amount: 1 },
      { invoice_number: 'A-8', agency: 'X', amount: 1, status: 'Void' },
    ], ctx());
    expect(p.lines.map((l) => l.action)).toEqual(['skip', 'create', 'skip', 'skip']);
    expect(p.lines[2]!.message).toMatch(/row 3/);
  });

  it('reports bad rows with the reason and keeps the good ones', () => {
    const p = planInvoiceImport([
      { invoice_number: '1', agency: '', amount: 5 },
      { invoice_number: '2', agency: 'X', amount: 'n/a' },
      { invoice_number: '3', agency: 'X', amount: 5, paid_on: '12/25/2026' },
      { invoice_number: '4', agency: 'X', amount: 5, amount_paid: 9 },
      { invoice_number: '5', agency: 'X', amount: 5 },
      { invoice_number: null, agency: null, amount: null },   // blank row — ignored
    ], ctx());
    expect(p.lines.map((l) => [l.row, l.action])).toEqual([[2, 'error'], [3, 'error'], [4, 'error'], [5, 'error'], [6, 'create']]);
    expect(p.lines[0]!.message).toMatch(/Agency/);
    expect(p.lines[2]!.message).toMatch(/future/);
  });

  it('collects new agencies once and matches jobs by name or number', () => {
    const p = planInvoiceImport([
      { agency: 'U.S. Army Corps of Engineers', amount: 10, job: 'j-104' },
      { agency: 'US Army Corps of Engineers', amount: 10, job: 'Roof Replacement' },
      { agency: 'PHILADELPHIA HOUSING AUTHORITY', amount: 10, job: 'Unknown job' },
    ], ctx());
    expect(p.invoices.map((i) => i.job_id)).toEqual(['j1', 'j1', null]);
    expect(p.invoices[2]!.agency_id).toBe('a1');
    expect(p.new_agencies.length).toBe(1);
    expect(p.lines[2]!.warnings[0]).toMatch(/Unknown job/);
  });

  it('marks paid without a date but warns it will not count toward days to pay', () => {
    const p = planInvoiceImport([{ agency: 'X', amount: 100, status: 'Paid' }], ctx());
    expect(p.invoices[0]).toMatchObject({ status: 'paid', paid_amount: 100, paid_on: null });
    expect(p.lines[0]!.warnings.join()).toMatch(/payment date/);
  });
});
