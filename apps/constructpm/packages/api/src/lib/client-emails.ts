/**
 * Sending clients their emails: funding updates as they happen (funded, the
 * agency paid, the rest released, a request received or declined) and each
 * person's summary (monthly by default; weekly or off in Settings).
 *
 * Runs in the API on a timer. A Postgres advisory lock keeps it to one
 * instance at a time, and email_log's unique key keeps any message from going
 * twice; a message is logged only once it's sent, so one that fails (or mail
 * that isn't set up yet) goes out on a later run. Funding updates look back
 * three days, and never before the feature was turned on (V025).
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import type pg from 'pg';
import { env } from './env.js';
import { writePool, withTransaction } from './db.js';
import { logger } from '../middleware/index.js';
import { sendEmail, OPS_INBOX } from './mailer.js';
import { businessToday } from './dates.js';
import { fundingUpdateEmail, summaryEmail, type Notice, type SummaryData, type Footer } from './client-email-content.js';

const LOCK_KEY = 7_041_925;
const LOOKBACK_MS = 3 * 86_400_000;
const FINANCE_ROLES = ['owner', 'admin', 'accountant'];
const SUMMARY_ROLES = ['owner', 'admin', 'accountant', 'project_manager'];
type Send = (m: { to: string; subject: string; text: string; replyTo?: string; headers?: Record<string, string> }) => Promise<void>;

// ─── Unsubscribe links ──────────────────────────────────────────────────────
export type EmailKind = 'summary' | 'funding';
export function unsubscribeToken(userId: string, kind: EmailKind): string {
  return createHmac('sha256', env.JWT_SECRET).update(`email-unsubscribe:${userId}:${kind}`).digest('base64url').slice(0, 32);
}
export function checkUnsubscribeToken(userId: string, kind: string, token: string): boolean {
  if (kind !== 'summary' && kind !== 'funding') return false;
  const want = Buffer.from(unsubscribeToken(userId, kind));
  const got = Buffer.from(String(token));
  return want.length === got.length && timingSafeEqual(want, got);
}
export const unsubscribeUrl = (userId: string, kind: EmailKind) =>
  `${env.APP_URL}/api/email/unsubscribe?u=${userId}&k=${kind}&t=${unsubscribeToken(userId, kind)}`;

const listHeaders = (url: string) => ({ 'List-Unsubscribe': `<${url}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' });

// ─── One Source's contact card ──────────────────────────────────────────────
interface Contact { contact_name: string | null; contact_title: string | null; contact_phone: string | null; contact_email: string | null; mailing_address: string | null }
async function platformContact(): Promise<Contact | null> {
  const r = await writePool.query<Contact>('SELECT * FROM platform_contact()').catch(() => null);
  return r?.rows[0] ?? null;
}

function footerFor(userId: string, kind: EmailKind, contact: Contact | null, why: string): Footer & { replyTo?: string } {
  const replyTo = contact?.contact_email || OPS_INBOX || undefined;
  return {
    appUrl: env.APP_URL, unsubscribeUrl: unsubscribeUrl(userId, kind), why, replyable: Boolean(replyTo), replyTo,
    contact: contact ? { name: contact.contact_name, title: contact.contact_title, phone: contact.contact_phone, email: contact.contact_email } : null,
    mailingAddress: contact?.mailing_address,
  };
}

interface Recipient { id: string; email: string; first_name: string | null; role: string; summary_emails: string }
async function recipients(c: pg.PoolClient, where: string): Promise<Recipient[]> {
  const r = await c.query<Recipient>(
    `SELECT id, email, first_name, role::text AS role, summary_emails FROM users
      WHERE is_active AND deleted_at IS NULL AND email IS NOT NULL AND ${where}`);
  return r.rows;
}

async function logSent(companyId: string, userId: string, items: { kind: string; ref: string }[]) {
  await withTransaction(companyId, async (c) => {
    for (const i of items) {
      await c.query(`INSERT INTO email_log (company_id, user_id, kind, ref) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
        [companyId, userId, i.kind, i.ref]);
    }
  });
}

/** True when mail isn't set up: stop for this run rather than failing every message. */
const notSetUp = (err: unknown) => (err as { status?: number }).status === 409;

// ─── Funding updates ────────────────────────────────────────────────────────
async function companyNotices(c: pg.PoolClient, since: Date): Promise<Notice[]> {
  const ev = await c.query<{ id: string; event_type: Notice['kind']; amount: string | null; occurred_on: string; created_at: Date;
                             invoice_number: string; debtor_name: string; face_amount: string; advance_amount: string }>(
    `SELECT e.id, e.event_type::text AS event_type, e.amount, e.occurred_on::text, e.created_at,
            f.invoice_number, f.debtor_name, f.face_amount, f.advance_amount
       FROM factoring_events e JOIN factored_invoices f ON f.id = e.factored_invoice_id
      WHERE e.created_at >= GREATEST($1::timestamptz, (SELECT started_at FROM email_outbox_state))
        AND e.event_type IN ('advance', 'payment_received', 'reserve_release')`, [since]);
  const rq = await c.query<{ id: string; status: string; requested_at: Date; reviewed_at: Date | null; invoice_number: string | null;
                             customer_name: string | null; requested_amount: string; decline_reason: string | null; is_new: boolean }>(
    `SELECT r.id, r.status::text AS status, r.requested_at, r.reviewed_at, r.invoice_number, r.customer_name, r.requested_amount,
            r.decline_reason, r.requested_at >= s.t AS is_new
       FROM funding_requests r, (SELECT GREATEST($1::timestamptz, (SELECT started_at FROM email_outbox_state)) AS t) s
      WHERE r.requested_at >= s.t OR (r.status = 'declined' AND r.reviewed_at >= s.t)`, [since]);
  const out: Notice[] = [];
  for (const e of ev.rows) {
    const base = { ref: e.id, at: e.created_at.toISOString(), invoice: e.invoice_number, agency: e.debtor_name, on: e.occurred_on };
    if (e.event_type === 'advance') out.push({ ...base, kind: 'advance', amount: Number(e.amount ?? e.advance_amount), face: Number(e.face_amount) });
    else if (e.event_type === 'payment_received') out.push({ ...base, kind: 'payment_received', amount: Number(e.amount ?? 0) });
    else if (e.event_type === 'reserve_release' && Number(e.amount ?? 0) > 0) out.push({ ...base, kind: 'reserve_release', amount: Number(e.amount) });
  }
  for (const r of rq.rows) {
    const base = { invoice: r.invoice_number ?? 'without a number', agency: r.customer_name, amount: Number(r.requested_amount) };
    // A request funded or declined within the same run needs no "received" note.
    if (r.is_new && r.status !== 'declined' && r.status !== 'withdrawn') {
      out.push({ ...base, kind: 'request_received', ref: r.id, at: r.requested_at.toISOString() });
    }
    if (r.status === 'declined' && r.reviewed_at) {
      out.push({ ...base, kind: 'request_declined', ref: r.id, at: r.reviewed_at.toISOString(), reason: r.decline_reason });
    }
  }
  // "Received" is moot once the same invoice is funded in this batch.
  const funded = new Set(out.filter((n) => n.kind === 'advance').map((n) => n.invoice));
  return out.filter((n) => !(n.kind === 'request_received' && funded.has(n.invoice)));
}

export async function sendFundingUpdates(now: Date, send: Send, contact: Contact | null): Promise<number> {
  const since = new Date(now.getTime() - LOOKBACK_MS);
  const companies = await writePool.query<{ company_id: string }>('SELECT company_id FROM email_activity_companies($1)', [since]);
  let sent = 0;
  for (const { company_id: co } of companies.rows) {
    // One company's trouble mustn't hold up everyone else's email.
    const plan = await withTransaction(co, async (c) => {
      const notices = await companyNotices(c, since);
      if (!notices.length) return [];
      const people = await recipients(c, `funding_emails AND role::text = ANY('{${FINANCE_ROLES.join(',')}}')`);
      const logged = await c.query<{ user_id: string; kind: string; ref: string }>(
        `SELECT user_id, kind, ref FROM email_log WHERE kind <> 'summary' AND sent_at >= $1`, [new Date(since.getTime() - LOOKBACK_MS)]);
      const done = new Set(logged.rows.map((l) => `${l.user_id}|${l.kind}|${l.ref}`));
      return people.map((p) => ({ p, notices: notices.filter((n) => !done.has(`${p.id}|${n.kind}|${n.ref}`)) })).filter((x) => x.notices.length);
    }).catch((err: unknown) => { logger.error({ err, company: co }, 'funding updates: could not read this company'); return []; });
    for (const { p, notices } of plan) {
      const f = footerFor(p.id, 'funding', contact, 'You get these because your company funds invoices with One Source.');
      const m = fundingUpdateEmail(p.first_name, notices, f);
      try {
        await send({ to: p.email, subject: m.subject, text: m.text, replyTo: f.replyTo, headers: listHeaders(f.unsubscribeUrl) });
      } catch (err) {
        if (notSetUp(err)) return sent;
        logger.error({ err, company: co }, 'funding update email failed');
        continue;
      }
      await logSent(co, p.id, notices.map((n) => ({ kind: n.kind, ref: n.ref })))
        .catch((err: unknown) => logger.error({ err, company: co }, 'funding update sent but not logged'));
      sent++;
    }
  }
  return sent;
}

// ─── Summaries ──────────────────────────────────────────────────────────────
interface Period { ref: string; start: string; end: string; label: string; noun: 'month' | 'week' }

const localParts = (now: Date) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: env.BUSINESS_TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hour12: false, weekday: 'short',
  }).formatToParts(now).map((x) => [x.type, x.value]));
  return { y: Number(p['year']), m: Number(p['month']), d: Number(p['day']), hour: Number(p['hour']) % 24, weekday: String(p['weekday']) };
};
const iso = (y: number, m: number, d: number) => new Date(Date.UTC(y, m - 1, d)).toISOString().slice(0, 10);
const addDays = (s: string, n: number) => new Date(Date.parse(`${s}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** The period a summary sent now would cover: last month on the 1st–3rd (from 8am), last week Monday–Wednesday. */
export function duePeriod(now: Date, frequency: 'monthly' | 'weekly'): Period | null {
  const l = localParts(now);
  if (frequency === 'monthly') {
    if (l.d > 3 || (l.d === 1 && l.hour < 8)) return null;
    const start = iso(l.m === 1 ? l.y - 1 : l.y, l.m === 1 ? 12 : l.m - 1, 1);
    const label = new Date(`${start}T12:00:00Z`).toLocaleDateString('en-US', { month: 'long', timeZone: 'UTC' });
    return { ref: start.slice(0, 7), start, end: iso(l.y, l.m, 1), label, noun: 'month' };
  }
  const dow = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(l.weekday);
  if (dow < 0 || dow > 2 || (dow === 0 && l.hour < 8)) return null;
  const thisMonday = addDays(iso(l.y, l.m, l.d), -dow);
  const start = addDays(thisMonday, -7);
  const label = new Date(`${start}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  return { ref: `week-${start}`, start, end: thisMonday, label, noun: 'week' };
}

async function summaryData(c: pg.PoolClient, company: string, p: Period, today: string, withFunding: boolean): Promise<SummaryData> {
  const OPEN = `('sent','viewed','approved','partially_paid','overdue')`;
  const [inv, coll, slowOldest, agencies, client] = await Promise.all([
    c.query<Record<string, string>>(
      `SELECT COUNT(*) FILTER (WHERE COALESCE(submitted_on, issue_date) >= $1 AND COALESCE(submitted_on, issue_date) < $2 AND status NOT IN ('draft','void')) billed_n,
              COALESCE(SUM(total) FILTER (WHERE COALESCE(submitted_on, issue_date) >= $1 AND COALESCE(submitted_on, issue_date) < $2 AND status NOT IN ('draft','void')), 0) billed,
              COUNT(*) FILTER (WHERE status IN ${OPEN}) open_n,
              COALESCE(SUM(balance_due) FILTER (WHERE status IN ${OPEN}), 0) open_amt,
              COUNT(*) FILTER (WHERE status IN ('sent','viewed','overdue') AND submitted_on < $3::date - 30) slow_n,
              COALESCE(SUM(balance_due) FILTER (WHERE status IN ('sent','viewed','overdue') AND submitted_on < $3::date - 30), 0) slow_amt,
              COUNT(*) FILTER (WHERE status = 'returned') returned_n,
              COUNT(*) FILTER (WHERE status = 'draft') draft_n,
              COUNT(*) FILTER (WHERE status IN ('approved','partially_paid') AND due_date < $3 AND NOT funded) past_n,
              COALESCE(SUM(balance_due) FILTER (WHERE status IN ('approved','partially_paid') AND due_date < $3 AND NOT funded), 0) past_amt,
              COALESCE(SUM(balance_due) FILTER (WHERE status IN ('approved','partially_paid') AND NOT funded), 0) waiting_amt
         FROM (SELECT i.*, EXISTS (SELECT 1 FROM factored_invoices f WHERE f.invoice_id = i.id AND f.status IN ('pending','advanced')) funded
                 FROM invoices i WHERE i.deleted_at IS NULL) i`, [p.start, p.end, today]),
    c.query<{ amt: string }>(
      `SELECT COALESCE(SUM(p.amount), 0) amt FROM invoice_payments p JOIN invoices i ON i.id = p.invoice_id
        WHERE i.deleted_at IS NULL AND p.paid_on >= $1 AND p.paid_on < $2`, [p.start, p.end]),
    c.query<{ invoice_number: string; name: string; days: number }>(
      `SELECT i.invoice_number, COALESCE(ct.name, 'the agency') name, ($1::date - i.submitted_on)::int days
         FROM invoices i LEFT JOIN contacts ct ON ct.id = i.customer_id
        WHERE i.deleted_at IS NULL AND i.status IN ('sent','viewed','overdue') AND i.submitted_on < $1::date - 30
        ORDER BY i.submitted_on LIMIT 1`, [today]),
    c.query<{ name: string; days: number }>(
      `WITH paid AS (
         SELECT i.customer_id, MAX(p.paid_on) - i.submitted_on AS days
           FROM invoices i JOIN invoice_payments p ON p.invoice_id = i.id
          WHERE i.status = 'paid' AND i.deleted_at IS NULL AND i.submitted_on IS NOT NULL
          GROUP BY i.id, i.customer_id, i.submitted_on HAVING MAX(p.paid_on) >= $1::date - 365)
       SELECT ct.name, ROUND(AVG(paid.days))::int days FROM paid JOIN contacts ct ON ct.id = paid.customer_id
        GROUP BY ct.name HAVING COUNT(*) >= 3 ORDER BY days DESC LIMIT 4`, [today]),
    withFunding
      ? c.query<{ status: string; funded_n: string; funded_amt: string; open_n: string; open_face: string }>(
          `SELECT fc.status::text status,
                  (SELECT COUNT(*) FROM factored_invoices f WHERE f.advanced_on >= $1 AND f.advanced_on < $2) funded_n,
                  (SELECT COALESCE(SUM(advance_amount), 0) FROM factored_invoices f WHERE f.advanced_on >= $1 AND f.advanced_on < $2) funded_amt,
                  (SELECT COUNT(*) FROM factored_invoices f WHERE f.status = 'advanced') open_n,
                  (SELECT COALESCE(SUM(face_amount), 0) FROM factored_invoices f WHERE f.status = 'advanced') open_face
             FROM factoring_clients fc LIMIT 1`, [p.start, p.end])
      : Promise.resolve(null),
  ]);
  const r = inv.rows[0]!;
  const n = (k: string) => Number(r[k] ?? 0);
  const fc = client?.rows[0];
  const isClient = Boolean(fc && fc.status !== 'closed');
  const o = slowOldest.rows[0];
  return {
    company, periodLabel: p.label, periodNoun: p.noun,
    billed: { count: n('billed_n'), amount: n('billed') },
    collected: Number(coll.rows[0]?.amt ?? 0),
    outstanding: { count: n('open_n'), amount: n('open_amt') },
    slow: { count: n('slow_n'), amount: n('slow_amt'), oldest: o ? { invoice: o.invoice_number, agency: o.name, days: o.days } : null },
    returned: n('returned_n'), drafts: n('draft_n'),
    pastDue: { count: n('past_n'), amount: n('past_amt') },
    agencies: agencies.rows,
    funding: isClient && fc ? {
      funded: { count: Number(fc.funded_n), amount: Number(fc.funded_amt) },
      open: { count: Number(fc.open_n), face: Number(fc.open_face) },
    } : null,
    approvedWaiting: withFunding && !isClient && n('waiting_amt') > 0
      ? { amount: n('waiting_amt'), low: n('waiting_amt') * 0.8, high: n('waiting_amt') * 0.9 } : null,
  };
}

export async function sendSummaries(now: Date, send: Send, contact: Contact | null,
                                    opts: { notBefore?: string } = {}): Promise<number> {
  // No summaries for periods that ended before the feature went live: nobody
  // should get one the day it's deployed. (notBefore is that date.)
  const live = (p: Period | null) => (p && (!opts.notBefore || p.end > opts.notBefore) ? p : null);
  const periods = { monthly: live(duePeriod(now, 'monthly')), weekly: live(duePeriod(now, 'weekly')) };
  if (!periods.monthly && !periods.weekly) return 0;
  const today = businessToday(now);
  const companies = await writePool.query<{ company_id: string }>('SELECT company_id FROM email_summary_companies()');
  let sent = 0;
  for (const { company_id: co } of companies.rows) {
    // One company's trouble mustn't hold up everyone else's email.
    const plan = await withTransaction(co, async (c) => {
      const people = await recipients(c, `summary_emails <> 'off' AND role::text = ANY('{${SUMMARY_ROLES.join(',')}}')`);
      const logged = await c.query<{ user_id: string; ref: string }>(`SELECT user_id, ref FROM email_log WHERE kind = 'summary'`);
      const done = new Set(logged.rows.map((l) => `${l.user_id}|${l.ref}`));
      const due = people.flatMap((p) => {
        const period = periods[p.summary_emails as 'monthly' | 'weekly'];
        return period && !done.has(`${p.id}|${period.ref}`) ? [{ p, period }] : [];
      });
      if (!due.length) return [];
      const name = (await c.query<{ name: string }>('SELECT name FROM companies LIMIT 1')).rows[0]?.name ?? 'your company';
      const cache = new Map<string, SummaryData>();
      const out: { p: Recipient; period: Period; data: SummaryData }[] = [];
      for (const { p, period } of due) {
        const finance = FINANCE_ROLES.includes(p.role);
        const key = `${period.ref}|${finance}`;
        if (!cache.has(key)) cache.set(key, await summaryData(c, name, period, today, finance));
        const data = cache.get(key)!;
        // Nothing billed, collected or owed: nothing worth an email.
        if (!data.billed.amount && !data.collected && !data.outstanding.amount && !data.funding?.open.count) continue;
        out.push({ p, period, data });
      }
      return out;
    }).catch((err: unknown) => { logger.error({ err, company: co }, 'summaries: could not read this company'); return []; });
    for (const { p, period, data } of plan) {
      const f = footerFor(p.id, 'summary', contact,
        `You get this ${p.summary_emails === 'weekly' ? 'weekly' : 'monthly'} summary because you use One Source Ledger.`);
      const m = summaryEmail(p.first_name, data, f);
      try {
        await send({ to: p.email, subject: m.subject, text: m.text, replyTo: f.replyTo, headers: listHeaders(f.unsubscribeUrl) });
      } catch (err) {
        if (notSetUp(err)) return sent;
        logger.error({ err, company: co }, 'summary email failed');
        continue;
      }
      await logSent(co, p.id, [{ kind: 'summary', ref: period.ref }])
        .catch((err: unknown) => logger.error({ err, company: co }, 'summary sent but not logged'));
      sent++;
    }
  }
  return sent;
}

/** One run: everything due, on one instance at a time. */
export async function runClientEmails(now = new Date(), send: Send = sendEmail): Promise<{ funding: number; summaries: number } | null> {
  const lock = await writePool.connect();
  try {
    const got = await lock.query<{ ok: boolean }>('SELECT pg_try_advisory_lock($1) ok', [LOCK_KEY]);
    if (!got.rows[0]?.ok) return null;
    try {
      const contact = await platformContact();
      const started = await writePool.query<{ d: string }>(
        `SELECT (started_at AT TIME ZONE $1)::date::text AS d FROM email_outbox_state`, [env.BUSINESS_TZ]);
      const funding = await sendFundingUpdates(now, send, contact);
      const summaries = await sendSummaries(now, send, contact, { notBefore: started.rows[0]?.d });
      if (funding || summaries) logger.info({ funding, summaries }, 'client emails sent');
      return { funding, summaries };
    } finally {
      await lock.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]);
    }
  } finally {
    lock.release();
  }
}

/** Every five minutes, from a minute after start. Off in tests, or with CLIENT_EMAILS=off. */
export function startClientEmails(): void {
  if (env.NODE_ENV === 'test' || process.env['CLIENT_EMAILS'] === 'off') return;
  const tick = () => { runClientEmails().catch((err: unknown) => logger.error({ err }, 'client email run failed')); };
  setTimeout(tick, 60_000).unref();
  setInterval(tick, 5 * 60_000).unref();
}
