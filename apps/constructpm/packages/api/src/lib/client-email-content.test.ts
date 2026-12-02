import { describe, it, expect } from 'vitest';
import { fundingUpdateEmail, summaryEmail, type Footer, type SummaryData } from './client-email-content.js';
import { duePeriod, checkUnsubscribeToken, unsubscribeToken } from './client-emails.js';

const f: Footer = {
  appUrl: 'https://ledger.example', unsubscribeUrl: 'https://ledger.example/api/email/unsubscribe?x', why: 'You get these because …',
  contact: { name: 'Pat Doe', title: 'CEO', phone: '215-555-0100', email: 'pat@example.com' }, mailingAddress: '1 Main St\nPhiladelphia, PA 19103', replyable: true,
};

describe('funding update emails', () => {
  it('one update: its own subject and sentence', () => {
    const m = fundingUpdateEmail('Nina', [{ kind: 'advance', ref: 'e1', at: '2026-12-01T15:00:00Z', invoice: '1044', agency: 'PHA', amount: 34200, face: 42750, on: '2026-12-01' }], f);
    expect(m.subject).toBe('Funded: $34,200.00 for invoice 1044');
    expect(m.text).toContain('Invoice 1044 (PHA, $42,750.00) is funded: $34,200.00 was sent to your account on Dec 1.');
    expect(m.text).toContain('Reply to this email or reach Pat Doe, CEO — 215-555-0100 · pat@example.com.');
    expect(m.text).toContain('One Source Funding · 1 Main St, Philadelphia, PA 19103');
    expect(m.text).toContain('Unsubscribe: https://ledger.example/api/email/unsubscribe?x');
  });
  it('several: one email, counted in the subject, in time order', () => {
    const m = fundingUpdateEmail(null, [
      { kind: 'reserve_release', ref: 'e3', at: '2026-12-01T17:00:00Z', invoice: '1040', agency: 'PIDC', amount: 900, on: '2026-12-01' },
      { kind: 'advance', ref: 'e1', at: '2026-12-01T15:00:00Z', invoice: '1044', agency: 'PHA', amount: 100, face: 125, on: '2026-12-01' },
      { kind: 'advance', ref: 'e2', at: '2026-12-01T16:00:00Z', invoice: '1045', agency: 'PHA', amount: 100, face: 125, on: '2026-12-01' },
      { kind: 'request_declined', ref: 'r1', at: '2026-12-01T18:00:00Z', invoice: '1046', agency: 'Chester County', amount: 9800, reason: 'The agency has not approved it yet' },
    ], f);
    expect(m.subject).toBe('Funding update: 2 invoices funded, 1 release to you, 1 request declined');
    expect(m.text.startsWith('Hi there,')).toBe(true);
    expect(m.text.indexOf('1044')).toBeLessThan(m.text.indexOf('1045'));
    expect(m.text).toContain('We couldn’t fund invoice 1046 (Chester County). The agency has not approved it yet.');
  });
  it('doesn’t invite replies nobody will read', () => {
    const m = fundingUpdateEmail('A', [{ kind: 'payment_received', ref: 'e', at: 'x', invoice: '1', agency: 'PHA', amount: 5, on: '2026-12-01' }],
      { ...f, contact: null, replyable: false });
    expect(m.text).not.toMatch(/reply/i);
  });
});

describe('summary email', () => {
  const d: SummaryData = {
    company: 'Ridge Line Builders', periodLabel: 'November', periodNoun: 'month',
    billed: { count: 7, amount: 99100 }, collected: 42750, outstanding: { count: 4, amount: 64350 },
    slow: { count: 2, amount: 21800, oldest: { invoice: '1046', agency: 'Chester County', days: 47 } },
    returned: 1, pastDue: { count: 1, amount: 42750 }, drafts: 0,
    agencies: [{ name: 'PIDC', days: 41 }, { name: 'PHA', days: 33 }],
    funding: null, approvedWaiting: { amount: 42750, low: 34200, high: 38475 },
  };
  it('figures, nudges, agency pay times and the one funding line', () => {
    const m = summaryEmail('Nina', d, f);
    expect(m.subject).toBe('November at Ridge Line Builders: $99,100 billed, $42,750 collected');
    expect(m.text).toContain('Billed       $99,100  (7 invoices)');
    expect(m.text).toContain('2 invoices waiting over 30 days for approval ($21,800) — the oldest is 1046 with Chester County, 47 days');
    expect(m.text).toContain('1 invoice returned by the agency');
    expect(m.text).toContain('PIDC — 41 days on average');
    expect(m.text).toContain('One Source could advance $34,200–$38,475 of it now');
  });
  it('clients see their funding instead of the pitch', () => {
    const m = summaryEmail('Nina', { ...d, approvedWaiting: null, funding: { funded: { count: 2, amount: 60000 }, open: { count: 3, face: 90000 } } }, f);
    expect(m.text).toContain('Funded       $60,000 advanced on 2 invoices');
    expect(m.text).toContain('Open         3 advances on $90,000 of invoices');
    expect(m.text).not.toContain('could advance');
  });
});

describe('when summaries go out (Eastern time)', () => {
  it('monthly: the 1st from 8am through the 3rd, covering last month', () => {
    expect(duePeriod(new Date('2026-12-01T12:00:00Z'), 'monthly')).toBeNull();            // 7am
    expect(duePeriod(new Date('2026-12-01T14:00:00Z'), 'monthly')).toMatchObject({ ref: '2026-11', start: '2026-11-01', end: '2026-12-01', label: 'November' });
    expect(duePeriod(new Date('2026-12-03T22:00:00Z'), 'monthly')?.ref).toBe('2026-11');
    expect(duePeriod(new Date('2026-12-04T14:00:00Z'), 'monthly')).toBeNull();
    expect(duePeriod(new Date('2027-01-01T15:00:00Z'), 'monthly')?.ref).toBe('2026-12');
  });
  it('weekly: Monday from 8am through Wednesday, covering last week', () => {
    expect(duePeriod(new Date('2026-11-30T15:00:00Z'), 'weekly')).toMatchObject({ ref: 'week-2026-11-23', start: '2026-11-23', end: '2026-11-30', label: 'Nov 23' });
    expect(duePeriod(new Date('2026-12-03T04:00:00Z'), 'weekly')?.ref).toBe('week-2026-11-23');  // Wed 11pm
    expect(duePeriod(new Date('2026-12-03T15:00:00Z'), 'weekly')).toBeNull();                       // Thursday
  });
});

it('unsubscribe links are signed per person and kind', () => {
  const u = '11111111-1111-1111-1111-111111111111';
  const t = unsubscribeToken(u, 'summary');
  expect(checkUnsubscribeToken(u, 'summary', t)).toBe(true);
  expect(checkUnsubscribeToken(u, 'funding', t)).toBe(false);
  expect(checkUnsubscribeToken('22222222-2222-2222-2222-222222222222', 'summary', t)).toBe(false);
  expect(checkUnsubscribeToken(u, 'summary', 'x')).toBe(false);
});
