/**
 * Client emails (V025) against the database: funding updates go once, to the
 * right people, batched; summaries go to whoever wants them, for the right
 * period; unsubscribe works without a session. Skips without
 * TEST_DATABASE_URL / TEST_APP_DATABASE_URL, like the other database suites.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';

const APP_URL = process.env['TEST_APP_DATABASE_URL'];
const OWNER_URL = process.env['TEST_DATABASE_URL'];

const CO = 'f2500000-0000-4000-8000-000000000001';
const U = { owner: 'e2500000-0000-4000-8000-000000000001', acct: 'e2500000-0000-4000-8000-000000000002', pm: 'e2500000-0000-4000-8000-000000000003', crew: 'e2500000-0000-4000-8000-000000000004' };
const MAIL = { owner: 'owner@v025.test', acct: 'acct@v025.test', pm: 'pm@v025.test', crew: 'crew@v025.test' };

interface Sent { to: string; subject: string; text: string; headers?: Record<string, string> }
/** A mailbox that only accepts this suite's addresses (other suites' companies share the database). */
function mailbox() {
  const sent: Sent[] = [];
  const send = async (m: Sent) => {
    if (!m.to.endsWith('@v025.test')) throw new Error('not this suite');
    sent.push(m);
  };
  return { sent, send };
}

describe.runIf(Boolean(APP_URL && OWNER_URL))('client emails (V025)', () => {
  let owner: pg.Pool;
  let mod: typeof import('./client-emails.js');
  let db: typeof import('./db.js');

  beforeAll(async () => {
    owner = new pg.Pool({ connectionString: OWNER_URL });
    await owner.query('DELETE FROM companies WHERE id = $1', [CO]);
    await owner.query(`INSERT INTO companies (id, name, slug) VALUES ($1, 'Mailtest Builders', 'mailtest-v025')`, [CO]);
    for (const [k, role] of [['owner', 'owner'], ['acct', 'accountant'], ['pm', 'project_manager'], ['crew', 'field_crew']] as const) {
      await owner.query(`INSERT INTO users (id, company_id, email, password_hash, first_name, last_name, role) VALUES ($1,$2,$3,'x',$4,'Test',$5)`,
        [U[k], CO, MAIL[k], k[0]!.toUpperCase() + k.slice(1), role]);
    }
    await owner.query(`UPDATE users SET funding_emails = false WHERE id = $1`, [U.acct]);
    await owner.query(`UPDATE users SET summary_emails = 'weekly' WHERE id = $1`, [U.pm]);
    const ag = (await owner.query<{ id: string }>(`INSERT INTO contacts (company_id, name, type) VALUES ($1, 'Housing Authority', 'customer') RETURNING id`, [CO])).rows[0]!.id;
    const inv = async (num: string, status: string, total: number, submitted: string, extra: { paid?: string; due?: string } = {}) => {
      const r = await owner.query<{ id: string }>(
        `INSERT INTO invoices (company_id, customer_id, invoice_number, status, issue_date, submitted_on, due_date, total, paid_amount, balance_due, created_by)
         VALUES ($1,$2,$3,$4::invoice_status,$5,$5,$6,$7,$8,$9,$10) RETURNING id`,
        [CO, ag, num, status, submitted, extra.due ?? '2027-01-31', total, status === 'paid' ? total : 0, status === 'paid' ? 0 : total, U.owner]);
      if (extra.paid) {
        await owner.query(`INSERT INTO invoice_payments (company_id, invoice_id, amount, paid_on, recorded_by) VALUES ($1,$2,$3,$4,$5)`,
          [CO, r.rows[0]!.id, total, extra.paid, U.owner]);
      }
      return r.rows[0]!.id;
    };
    await inv('M-1', 'paid', 10000, '2026-10-01', { paid: '2026-11-05' });
    await inv('M-2', 'paid', 5000, '2026-10-10', { paid: '2026-11-12' });
    await inv('M-3', 'paid', 4000, '2026-09-20', { paid: '2026-10-20' });
    await inv('M-4', 'sent', 7000, '2026-10-15');                          // slow: 47 days by Dec 1
    await inv('M-5', 'approved', 20000, '2026-11-03', { due: '2026-11-25' }); // past due, not funded
    await inv('M-6', 'returned', 3000, '2026-11-20');
    const funded = await inv('M-7', 'approved', 12000, '2026-11-18');
    const declined = await inv('M-8', 'approved', 9000, '2026-11-19');

    // A funding client with one advance, then the agency paying it.
    const fc = (await owner.query<{ id: string }>(`INSERT INTO factoring_clients (company_id, status) VALUES ($1, 'active') RETURNING id`, [CO])).rows[0]!.id;
    const debtor = (await owner.query<{ id: string }>(`INSERT INTO factoring_debtors (legal_name) VALUES ('Housing Authority V025') RETURNING id`)).rows[0]!.id;
    const fi = (await owner.query<{ id: string }>(
      `INSERT INTO factored_invoices (company_id, factoring_client_id, debtor_id, debtor_name, invoice_id, invoice_number, face_amount,
                                      advance_rate_pct, recourse_days, advance_amount, reserve_amount, status, advanced_on)
       VALUES ($1,$2,$3,'Housing Authority',$4,'M-7',12000,80,90,9600,2400,'advanced','2026-11-20') RETURNING id`, [CO, fc, debtor, funded])).rows[0]!.id;
    await owner.query(`INSERT INTO factoring_events (company_id, factored_invoice_id, event_type, amount, occurred_on) VALUES ($1,$2,'advance',9600,'2026-11-20')`, [CO, fi]);
    await owner.query(`INSERT INTO factoring_events (company_id, factored_invoice_id, event_type, amount, occurred_on) VALUES ($1,$2,'payment_received',12000,'2026-11-30')`, [CO, fi]);
    await owner.query(
      `INSERT INTO funding_requests (company_id, invoice_id, requested_amount, invoice_number, customer_name, status, decline_reason, reviewed_at, requested_by)
       VALUES ($1,$2,9000,'M-8','Housing Authority','declined','The agency’s approval is missing a signature',NOW(),$3)`, [CO, declined, U.owner]);

    mod = await import('./client-emails.js');
    db = await import('./db.js');
  });

  afterAll(async () => {
    await owner?.query('DELETE FROM factoring_debtors WHERE legal_name = $1', ['Housing Authority V025']).catch(() => {});
    await owner?.query('DELETE FROM companies WHERE id = $1', [CO]).catch(() => {});
    await owner?.end().catch(() => {});
    await db?.writePool.end().catch(() => {});
  });

  it('funding updates: one batched email to each finance person who wants them, once', async () => {
    const box = mailbox();
    await mod.sendFundingUpdates(new Date(), box.send, null);
    const mine = box.sent.filter((m) => m.to.endsWith('@v025.test'));
    expect(mine.map((m) => m.to)).toEqual([MAIL.owner]);   // accountant opted out; PM and crew aren't finance
    expect(mine[0]!.subject).toBe('Funding update: 1 invoice funded, 1 agency payment, 1 request declined');
    expect(mine[0]!.text).toContain('Invoice M-7 (Housing Authority, $12,000.00) is funded: $9,600.00');
    expect(mine[0]!.text).toContain('Housing Authority paid invoice M-7 ($12,000.00, received Nov 30)');
    expect(mine[0]!.text).toContain('The agency’s approval is missing a signature.');
    expect(mine[0]!.headers?.['List-Unsubscribe']).toMatch(/\/api\/email\/unsubscribe\?u=e2500000-0000-4000-8000-000000000001&k=funding&t=/);

    const again = mailbox();
    await mod.sendFundingUpdates(new Date(), again.send, null);
    expect(again.sent).toHaveLength(0);
  });

  it('a failed send is retried next time, not logged as sent', async () => {
    await owner.query(`DELETE FROM email_log WHERE user_id = $1`, [U.owner]);
    await mod.sendFundingUpdates(new Date(), async () => { throw new Error('mailbox down'); }, null);
    const box = mailbox();
    await mod.sendFundingUpdates(new Date(), box.send, null);
    expect(box.sent.map((m) => m.to)).toEqual([MAIL.owner]);
  });

  it('monthly summary on the 1st: last month’s figures, nudges, funding', async () => {
    const box = mailbox();
    await mod.sendSummaries(new Date('2026-12-01T14:00:00Z'), box.send, null);
    const mine = box.sent.filter((m) => m.to.endsWith('@v025.test'));
    // Owner and accountant: monthly. The PM chose weekly, and Tuesday is in last week's window too. Crew get none.
    expect(mine.map((m) => m.to).sort()).toEqual([MAIL.acct, MAIL.owner, MAIL.pm]);
    const pm = mine.find((x) => x.to === MAIL.pm)!;
    expect(pm.subject).toMatch(/^The week of Nov 23 at Mailtest Builders/);
    expect(pm.text).not.toMatch(/^Funding$/m);     // project managers don't see the funding section
    const m = mine.find((x) => x.to === MAIL.owner)!;
    // Billed: M-5..M-8. Collected: M-1, M-2, and M-7 (the agency paid One Source; V012 records it on the invoice).
    expect(m.subject).toBe('November at Mailtest Builders: $44,000 billed, $27,000 collected');
    expect(m.text).toContain('1 invoice waiting over 30 days for approval ($7,000) — the oldest is M-4 with Housing Authority, 47 days');
    expect(m.text).toContain('1 invoice approved but past due ($20,000)');
    expect(m.text).toContain('1 invoice returned by the agency');
    expect(m.text).toContain('Housing Authority — 28 days on average');
    expect(m.text).toContain('Funded       $9,600 advanced on 1 invoice');
    expect(m.headers?.['List-Unsubscribe']).toContain('k=summary');

    const again = mailbox();
    await mod.sendSummaries(new Date('2026-12-02T14:00:00Z'), again.send, null);
    expect(again.sent.filter((x) => x.to.endsWith('@v025.test'))).toHaveLength(0);
    const none = mailbox();
    await mod.sendSummaries(new Date('2026-12-10T14:00:00Z'), none.send, null);
    expect(none.sent).toHaveLength(0);
  });

  it('no summary for a period that ended before the feature went live', async () => {
    const box = mailbox();
    await mod.sendSummaries(new Date('2027-01-01T15:00:00Z'), box.send, null, { notBefore: '2027-01-01' });
    expect(box.sent.filter((x) => x.to.endsWith('@v025.test'))).toHaveLength(0);
    await mod.sendSummaries(new Date('2027-01-01T15:00:00Z'), box.send, null, { notBefore: '2026-12-15' });
    expect(box.sent.filter((x) => x.to === MAIL.owner).map((x) => x.subject)).toEqual([expect.stringMatching(/^December at Mailtest Builders/)]);
  });

  it('nothing outside the windows (Thursday the 10th, Friday the 4th)', async () => {
    const box = mailbox();
    await mod.sendSummaries(new Date('2026-12-10T15:00:00Z'), box.send, null);
    await mod.sendSummaries(new Date('2026-12-04T15:00:00Z'), box.send, null);
    expect(box.sent).toHaveLength(0);
  });

  it('the unsubscribe link turns that email off, and nothing else', async () => {
    const app = new pg.Pool({ connectionString: APP_URL });
    try {
      await app.query('SELECT email_unsubscribe($1, $2)', [U.owner, 'summary']);
      const r = await owner.query(`SELECT summary_emails, funding_emails FROM users WHERE id = $1`, [U.owner]);
      expect(r.rows[0]).toEqual({ summary_emails: 'off', funding_emails: true });
      expect((await app.query<{ ok: boolean }>('SELECT email_unsubscribe($1, $2) ok', [U.owner, 'everything'])).rows[0]!.ok).toBe(false);
      // The app role can't read the log across companies.
      expect((await app.query('SELECT * FROM email_log')).rows).toHaveLength(0);
    } finally {
      await app.end();
    }
  });
});
