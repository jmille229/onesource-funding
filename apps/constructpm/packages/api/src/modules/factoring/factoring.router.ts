import { Router } from 'express';
import { randomUUID } from 'crypto';
import { z } from 'zod';
import { readPool, writePool, createRlsClient, withTransaction } from '../../lib/db.js';
import { parsePagination } from '../../lib/pagination.js';
import { notify, OPS_INBOX } from '../../lib/mailer.js';
import { asyncHandler, requireRole, validate } from '../../middleware/index.js';
import { exposureLimit, type UnderwritingPolicy } from './underwriting.js';
import { scoreRequestInBackground } from './underwriting.service.js';
import { fundingInsights, fundingStatement } from '../../lib/funding-reports.js';
import { APPROVAL_DOC_TYPES, DOC_TYPE_LABELS, type DocType } from '@constructpm/shared';
import type pg from 'pg';
import { businessToday } from '../../lib/dates.js';

export const factoringRouter = Router();

// Financial data: owners, admins and accountants only. Field crew and viewers
// have no business seeing the company's funding position.
const FINANCE_ROLES = ['owner', 'admin', 'accountant'] as const;

// Everything a client sees about an advance, derived rather than stored so the
// numbers are correct on the day they are read:
//
//   days_outstanding  since the money went out (frozen at collection)
//   days_to_recourse  how long until the advance can be charged back — the
//                     number a contractor actually worries about
//   accrued_fee       from the tiered schedule, via the SECURITY DEFINER
//                     function (tier tables are not readable by tenants)
//   net_expected      what lands when the debtor pays: reserve less fees and
//                     any short payment by the agency (V016)
//
// The fee schedule itself is never exposed; the client sees the outcome, not the
// curve.
const INVOICE_SELECT = `
  SELECT fi.id,
         fi.invoice_number,
         fi.debtor_name,
         fi.face_amount,
         fi.advance_amount,
         fi.reserve_amount,
         fi.status,
         fi.advanced_on,
         fi.invoice_due_on,
         fi.collected_on,
         fi.job_id,
         fi.invoice_id,
         j.name        AS job_name,
         j.job_number  AS job_number,
         CASE WHEN fi.advanced_on IS NULL THEN NULL
              ELSE (COALESCE(fi.collected_on, CURRENT_DATE) - fi.advanced_on)
         END AS days_outstanding,
         CASE WHEN fi.advanced_on IS NULL OR fi.status <> 'advanced' THEN NULL
              ELSE (fi.advanced_on + fi.recourse_days) - CURRENT_DATE
         END AS days_to_recourse,
         COALESCE(factoring_accrued_fee(fi.id), 0) AS accrued_fee,
         factoring_net_reserve(fi.id) AS net_expected,
         -- Paid out to the client when it settled (the reserve release).
         (SELECT SUM(fe.amount) FROM factoring_events fe
           WHERE fe.factored_invoice_id = fi.id AND fe.event_type = 'reserve_release') AS reserve_released
    FROM factored_invoices fi
    LEFT JOIN jobs j ON j.id = fi.job_id
`;

/**
 * What proof of approval this invoice's agency requires, and whether it is on
 * file. The rule is set per agency by One Source (factoring_debtors) and read
 * through a SECURITY DEFINER function, since tenants cannot see that table.
 */
interface Queryable {
  query<T extends pg.QueryResultRow>(sql: string, params?: unknown[]): Promise<pg.QueryResult<T>>;
}

async function approvalRequirement(c: Queryable, invoiceId: string) {
  const inv = await c.query<{ customer_name: string | null }>(
    `SELECT ct.name AS customer_name FROM invoices i
       LEFT JOIN contacts ct ON ct.id = i.customer_id
      WHERE i.id = $1 AND i.deleted_at IS NULL`, [invoiceId]);
  if (!inv.rows[0]) throw Object.assign(new Error('Invoice not found'), { status: 404 });
  const agency = inv.rows[0].customer_name ?? '';
  const rule = await c.query<{ accepted: string[]; instructions: string | null }>(
    `SELECT accepted, instructions FROM agency_approval_requirement($1)`, [agency]);
  const accepted = rule.rows[0]?.accepted ?? ['approved_invoice'];
  const docs = await c.query<{ id: string; original_name: string; doc_type: string | null; created_at: string }>(
    `SELECT id, original_name, doc_type, created_at FROM file_attachments
      WHERE entity_type = 'invoice' AND entity_id = $1 ORDER BY created_at`, [invoiceId]);
  const approvalDocs = docs.rows.filter((d) => (APPROVAL_DOC_TYPES as readonly string[]).includes(d.doc_type ?? ''));
  return {
    agency_name: agency,
    accepted,
    instructions: rule.rows[0]?.instructions ?? null,
    documents: docs.rows,
    satisfied: approvalDocs.some((d) => accepted.includes(d.doc_type!)),
  };
}

/**
 * GET /api/factoring/approval-requirement?invoice_id=
 *
 * For factoring clients: the agency's accepted proof of approval and what's on
 * file. For everyone else there is no funding requirement, so accepted is null.
 */
factoringRouter.get('/approval-requirement',
  requireRole('owner', 'admin', 'project_manager', 'accountant'),
  asyncHandler(async (req, res) => {
    const invoiceId = String(req.query['invoice_id'] ?? '');
    if (!/^[0-9a-f-]{36}$/i.test(invoiceId)) {
      res.status(422).json({ error: 'validation_error', message: 'invoice_id must be a UUID' });
      return;
    }
    const db = createRlsClient(readPool, req.auth.companyId);
    const client = await db.query(`SELECT 1 FROM factoring_clients WHERE status = 'active'`);
    const r = await approvalRequirement(db, invoiceId);
    res.json({ data: client.rows[0] ? r : { ...r, accepted: null, instructions: null, satisfied: true } });
  }));

// ─── Clients onboarded through apply.os-funding.com ──────────────────────────

/** GET /api/factoring/onboarding-documents — what the client provided when they applied. */
factoringRouter.get('/onboarding-documents', requireRole(...FINANCE_ROLES), asyncHandler(async (req, res) => {
  const db = createRlsClient(readPool, req.auth.companyId);
  const r = await db.query(
    `SELECT id, original_name, content_type, size_bytes, created_at FROM file_attachments
      WHERE entity_type = 'onboarding' ORDER BY created_at`);
  res.json({ data: r.rows });
}));

/** GET /api/factoring/summary — is factoring enabled, and the headline numbers. */
factoringRouter.get('/summary', requireRole(...FINANCE_ROLES), asyncHandler(async (req, res) => {
  const db = createRlsClient(readPool, req.auth.companyId);

  const client = await db.query<{ status: string; credit_limit: string | null }>(
    `SELECT status, credit_limit FROM factoring_clients LIMIT 1`);

  if (!client.rows[0]) {
    // Not a factoring client — the UI hides the section entirely.
    res.json({ data: { enabled: false } });
    return;
  }

  const totals = await db.query<Record<string, string>>(`
    SELECT
      COUNT(*) FILTER (WHERE status = 'advanced')                      AS outstanding_count,
      COALESCE(SUM(advance_amount) FILTER (WHERE status = 'advanced'), 0) AS advanced_outstanding,
      COALESCE(SUM(reserve_amount) FILTER (WHERE status IN ('advanced','collected')), 0) AS reserve_held,
      COALESCE(SUM(factoring_accrued_fee(id)) FILTER (WHERE status = 'advanced'), 0) AS fees_accrued,
      COALESCE(SUM(factoring_net_reserve(id))
               FILTER (WHERE status IN ('advanced','collected')), 0)   AS net_expected,
      COUNT(*) FILTER (
        WHERE status = 'advanced'
          AND (advanced_on + recourse_days) - CURRENT_DATE <= 14
      ) AS approaching_recourse
    FROM factored_invoices`);

  // The graduated funding limit, computed live from the tenant's own settled
  // history. The four policy numbers this needs are granted to the tenant role
  // on purpose (V006): showing a contractor that repaying on time raises their
  // ceiling is the mechanism that earns repeat funding. The scoring thresholds
  // stay hidden — the client sees the number, never the reasoning.
  const policy = await db.query<{ starting_limit: string; limit_step: string; max_limit: string; on_time_days: string }>(
    `SELECT starting_limit, limit_step, max_limit, on_time_days
       FROM underwriting_policy ORDER BY version DESC LIMIT 1`);

  let exposure: { limit: number; current: number; headroom: number } | null = null;
  if (policy.rows[0]) {
    const p = policy.rows[0];
    const settled = await db.query<{ on_time: string; late: string; open_exposure: string }>(
      `SELECT
         COUNT(*) FILTER (
           WHERE status IN ('collected','closed')
             AND COALESCE(collected_on, closed_on) - advanced_on <= $1) AS on_time,
         COUNT(*) FILTER (
           WHERE status IN ('collected','closed')
             AND COALESCE(collected_on, closed_on) - advanced_on > $1) AS late,
         COALESCE(SUM(advance_amount) FILTER (WHERE status IN ('pending','advanced')), 0) AS open_exposure
       FROM factored_invoices WHERE status <> 'charged_back'`, [Number(p.on_time_days)]);
    const s = settled.rows[0]!;
    const limit = exposureLimit({
      credit_limit_override: client.rows[0].credit_limit === null ? null : Number(client.rows[0].credit_limit),
      settled_on_time: Number(s.on_time),
      settled_late: Number(s.late),
    }, {
      starting_limit: Number(p.starting_limit),
      limit_step: Number(p.limit_step),
      max_limit: Number(p.max_limit),
    } as UnderwritingPolicy);
    const current = Number(s.open_exposure);
    exposure = { limit, current, headroom: Math.max(0, limit - current) };
  }

  res.json({
    data: {
      enabled: true,
      status: client.rows[0].status,
      credit_limit: client.rows[0].credit_limit,
      funding_limit: exposure?.limit ?? null,
      funding_used: exposure?.current ?? null,
      funding_available: exposure?.headroom ?? null,
      ...totals.rows[0],
    },
  });
}));

/** GET /api/factoring/invoices?status=outstanding|all */
factoringRouter.get('/invoices', requireRole(...FINANCE_ROLES), asyncHandler(async (req, res) => {
  const { status } = req.query as Record<string, string>;
  const db = createRlsClient(readPool, req.auth.companyId);

  // Whitelisted, never interpolated from the query string.
  const filter = status === 'all'
    ? ''
    : status === 'closed'
      ? `WHERE fi.status IN ('collected','closed','charged_back')`
      : `WHERE fi.status IN ('pending','advanced')`;

  const r = await db.query(
    `${INVOICE_SELECT} ${filter} ORDER BY fi.advanced_on DESC NULLS FIRST, fi.created_at DESC LIMIT $1`,
    [parsePagination(req.query, { defaultPerPage: 500, maxPerPage: 1000 }).limit]);
  res.json({ data: r.rows });
}));

const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const todayISO = () => businessToday();

/**
 * GET /api/factoring/statement?from=YYYY-MM-DD&to=YYYY-MM-DD — everything that
 * happened on the client's funding in a period (default: this month so far),
 * with totals and what was still open at the end of it.
 */
factoringRouter.get('/statement', requireRole(...FINANCE_ROLES), asyncHandler(async (req, res) => {
  const q = z.object({ from: isoDay.optional(), to: isoDay.optional() }).safeParse(req.query);
  if (!q.success) {
    res.status(400).json({ error: 'request_error', message: 'Use dates as YYYY-MM-DD' });
    return;
  }
  const to = q.data.to ?? todayISO();
  const from = q.data.from ?? `${to.slice(0, 7)}-01`;
  if (from > to) {
    res.status(400).json({ error: 'request_error', message: 'The start date is after the end date' });
    return;
  }
  res.json({ data: await fundingStatement(createRlsClient(readPool, req.auth.companyId), from, to) });
}));

/** GET /api/factoring/insights — volume, cost and how each agency pays. */
factoringRouter.get('/insights', requireRole(...FINANCE_ROLES), asyncHandler(async (req, res) => {
  res.json({ data: await fundingInsights(createRlsClient(readPool, req.auth.companyId), todayISO()) });
}));

/** GET /api/factoring/invoices/:id — detail plus its event history. */
factoringRouter.get('/invoices/:id', requireRole(...FINANCE_ROLES), asyncHandler(async (req, res) => {
  const db = createRlsClient(readPool, req.auth.companyId);

  const inv = await db.query(`${INVOICE_SELECT} WHERE fi.id = $1`, [req.params['id']]);
  if (!inv.rows[0]) {
    res.status(404).json({ error: 'not_found', message: 'Advance not found' });
    return;
  }

  const events = await db.query(
    `SELECT id, event_type, amount, occurred_on, memo
       FROM factoring_events
      WHERE factored_invoice_id = $1
      ORDER BY occurred_on DESC, created_at DESC`,
    [req.params['id']]);

  res.json({ data: { ...inv.rows[0], events: events.rows } });
}));

// ═══════════════════════════════════════════════════════════════════════════
// Requests
//
// The only factoring writes a client may make. They create a *request*; the
// funded book (factored_invoices) remains SELECT-only for tenants, and only
// OneSource converts a request into an advance.
// ═══════════════════════════════════════════════════════════════════════════

/** GET /api/factoring/requests — this company's funding requests. */
factoringRouter.get('/requests', requireRole(...FINANCE_ROLES), asyncHandler(async (req, res) => {
  const db = createRlsClient(readPool, req.auth.companyId);
  const r = await db.query(
    `SELECT fr.*, (SELECT COUNT(*) FROM file_attachments fa
                    WHERE fa.entity_type = 'funding_request' AND fa.entity_id = fr.id) AS document_count,
            f.advanced_on AS funded_on, f.advance_amount AS funded_amount,
            (SELECT MIN(e.created_at) FROM factoring_events e
              WHERE e.factored_invoice_id = f.id AND e.event_type = 'advance') AS funded_at
       FROM funding_requests fr
       LEFT JOIN factored_invoices f ON f.id = fr.factored_invoice_id
      ORDER BY fr.requested_at DESC
      LIMIT $1`,
    [parsePagination(req.query, { defaultPerPage: 500, maxPerPage: 1000 }).limit]);
  res.json({ data: r.rows });
}));

/**
 * POST /api/factoring/requests — ask OneSource to fund an invoice.
 *
 * Requires at least one uploaded document: the client attaches a copy of the
 * invoice before requesting, and underwriting has nothing to work from without
 * it. Enforced here rather than only in the UI.
 */
factoringRouter.post(
  '/requests',
  requireRole(...FINANCE_ROLES),
  validate(z.object({ invoice_id: z.string().uuid(), note: z.string().max(2000).nullable().optional() })),
  asyncHandler(async (req, res) => {
    const { invoice_id, note } = req.body as { invoice_id: string; note?: string | null };

    const created = await withTransaction(req.auth.companyId, async (c) => {
      // Must be a factoring client. Non-clients get the onboarding flow instead.
      const client = await c.query(`SELECT id FROM factoring_clients WHERE status = 'active'`);
      if (!client.rows[0]) {
        throw Object.assign(new Error('This account is not set up for factoring yet'), { status: 409 });
      }

      // RLS scopes this to the caller's company, so an invoice id belonging to
      // another tenant simply isn't found.
      const inv = await c.query<{ id: string; invoice_number: string; total: string; balance_due: string;
                                 customer_id: string; status: string }>(
        `SELECT id, invoice_number, total, balance_due, customer_id, status FROM invoices
          WHERE id = $1 AND deleted_at IS NULL`, [invoice_id]);
      if (!inv.rows[0]) throw Object.assign(new Error('Invoice not found'), { status: 404 });

      // One Source never funds an invoice the agency hasn't approved.
      if (inv.rows[0].status !== 'approved' || Number(inv.rows[0].balance_due) <= 0) {
        throw Object.assign(
          new Error('Funding can be requested once the agency has approved the invoice'), { status: 422 });
      }

      // Check for an existing request before the document check. The partial
      // unique index would catch a duplicate anyway, but only after the document
      // rule had already failed with a misleading "attach a copy" message —
      // misleading because the copy is attached, just to the earlier request.
      const open = await c.query(
        `SELECT id FROM funding_requests
          WHERE invoice_id = $1 AND status IN ('submitted','under_review','approved')`, [invoice_id]);
      if (open.rows[0]) {
        throw Object.assign(
          new Error('A funding request is already open for this invoice'), { status: 409 });
      }

      // Proof of approval, of a kind this agency's rule accepts, must be on file.
      const reqmt = await approvalRequirement(c, invoice_id);
      if (!reqmt.satisfied) {
        throw Object.assign(new Error(
          `Attach proof that the agency approved this invoice: ${reqmt.accepted.map((t) => DOC_TYPE_LABELS[t as DocType] ?? t).join(' or ')}`),
          { status: 422 });
      }

      const customer = await c.query<{ name: string }>(
        `SELECT name FROM contacts WHERE id = $1`, [inv.rows[0].customer_id]);

      const r = await c.query(
        `INSERT INTO funding_requests
           (company_id, invoice_id, requested_amount, customer_name, invoice_number, note, requested_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
        [req.auth.companyId, invoice_id, inv.rows[0].total,
         customer.rows[0]?.name ?? null, inv.rows[0].invoice_number, note ?? null, req.auth.userId]);

      // Give the request its own copy of the invoice's documents. Copies, not
      // moves: the contractor keeps them on the invoice, and underwriting gets
      // a fixed set that later edits to the invoice can't change. The rows
      // share the stored object (see the delete guard in files.router).
      await c.query(
        `INSERT INTO file_attachments
           (company_id, job_id, entity_type, entity_id, original_name, storage_key,
            content_type, size_bytes, scan_status, uploaded_by, doc_type)
         SELECT company_id, job_id, 'funding_request', $1, original_name, storage_key,
                content_type, size_bytes, scan_status, uploaded_by, doc_type
           FROM file_attachments
          WHERE entity_type = 'invoice' AND entity_id = $2`,
        [r.rows[0]!['id'], invoice_id]);
      // Older clients uploaded straight onto a draft keyed by invoice id.
      await c.query(
        `UPDATE file_attachments SET entity_type = 'funding_request', entity_id = $1
          WHERE entity_type = 'funding_request_draft' AND entity_id = $2`,
        [r.rows[0]!['id'], invoice_id]);

      return r.rows[0]!;
    }).catch((err: { code?: string; status?: number }) => {
      // Partial unique index on open requests per invoice.
      if (err.code === '23505') {
        throw Object.assign(new Error('A funding request is already open for this invoice'), { status: 409 });
      }
      throw err;
    });

    // Score it. Best-effort like the mail below: the request is committed, and
    // an unscored request just reaches the operator queue without a
    // recommendation rather than failing the client's submission.
    scoreRequestInBackground(created['id'] as string);

    // Best-effort; the request is already committed.
    void notify({
      to: OPS_INBOX,
      subject: `Funding requested — ${created['invoice_number']}`,
      text: `A client has requested funding.\n\n`
          + `Invoice: ${created['invoice_number']}\n`
          + `Amount:  ${created['requested_amount']}\n`
          + `Customer: ${created['customer_name'] ?? '—'}\n\n`
          + `Review it in the operator console.`,
    });

    res.status(201).json({ data: created });
  })
);

/** PATCH /api/factoring/requests/:id/withdraw — cancel a still-pending request. */
factoringRouter.patch('/requests/:id/withdraw', requireRole(...FINANCE_ROLES), asyncHandler(async (req, res) => {
  // The database permits tenants to update only the `status` column, and only
  // from 'submitted' to 'withdrawn' — see V005.
  const r = await withTransaction(req.auth.companyId, (c) =>
    c.query(`UPDATE funding_requests SET status = 'withdrawn'
              WHERE id = $1 AND status = 'submitted' RETURNING id, status`, [req.params['id']]));
  if (!r.rows[0]) {
    res.status(422).json({ error: 'invalid_state', message: 'Only a pending request can be withdrawn' });
    return;
  }
  res.json({ data: r.rows[0] });
}));

// ─── Applying for funding (non-clients) ───────────────────────────────────────
// The same application as apply.os-funding.com, started from inside the app and
// tied to this company (V024), so it lands in One Source's Applications queue
// and approval turns funding on for this company. The form itself is served by
// the apply router, which accepts this signed-in session in place of a resume
// token. One open application per company: starting again continues it.

const OPEN_APPLICATION = ['draft', 'submitted', 'in_review', 'docs_requested'];

/** GET /api/factoring/application — this company's latest application, or null. */
/**
 * GET /api/factoring/estimate-inputs — the quick estimate's three answers,
 * from the company's own invoices where there's enough to say: what it bills
 * in a typical month (the last six), the agencies it bills most, and how long
 * they take to pay.
 */
factoringRouter.get('/estimate-inputs', requireRole(...FINANCE_ROLES), asyncHandler(async (req, res) => {
  const db = createRlsClient(readPool, req.auth.companyId);
  const [vol, ag, pay] = await Promise.all([
    db.query<{ months: string; total: string }>(
      `SELECT COUNT(DISTINCT date_trunc('month', COALESCE(submitted_on, issue_date)))::int AS months, COALESCE(SUM(total), 0) AS total
         FROM invoices
        WHERE deleted_at IS NULL AND status NOT IN ('draft', 'void')
          AND COALESCE(submitted_on, issue_date) >= date_trunc('month', CURRENT_DATE) - interval '6 months'
          AND COALESCE(submitted_on, issue_date) < date_trunc('month', CURRENT_DATE)`),
    db.query<{ name: string }>(
      `SELECT c.name FROM invoices i JOIN contacts c ON c.id = i.customer_id
        WHERE i.deleted_at IS NULL AND i.status NOT IN ('draft', 'void')
          AND COALESCE(i.submitted_on, i.issue_date) >= CURRENT_DATE - 365
        GROUP BY c.name ORDER BY SUM(i.total) DESC LIMIT 5`),
    db.query<{ n: string; days: string | null }>(
      `WITH paid AS (
         SELECT MAX(p.paid_on) - i.submitted_on AS days FROM invoices i JOIN invoice_payments p ON p.invoice_id = i.id
          WHERE i.status = 'paid' AND i.deleted_at IS NULL AND i.submitted_on IS NOT NULL
          GROUP BY i.id, i.submitted_on HAVING MAX(p.paid_on) >= CURRENT_DATE - 365)
       SELECT COUNT(*) n, ROUND(AVG(days)) days FROM paid`),
  ]);
  const months = Number(vol.rows[0]?.months ?? 0);
  const paid = Number(pay.rows[0]?.n ?? 0);
  res.json({ data: {
    monthly_volume: months > 0 ? Math.round(Number(vol.rows[0]!.total) / months) : null,
    agencies: ag.rows.map((r) => r.name),
    typical_days_to_pay: paid >= 3 && pay.rows[0]?.days !== null ? Number(pay.rows[0]!.days) : null,
  } });
}));

/**
 * GET /api/factoring/terms — a client's own terms (advance rate, recourse
 * days, fee tiers, limit) and, for estimating a fee before requesting, how
 * long each agency has taken from approval to payment (last 12 months).
 */
factoringRouter.get('/terms', requireRole(...FINANCE_ROLES), asyncHandler(async (req, res) => {
  const db = createRlsClient(readPool, req.auth.companyId);
  const [t, pace] = await Promise.all([
    db.query<{ advance_rate_pct: string; recourse_days: number; tier_mode: string; credit_limit: string | null;
               tiers: { from_day: number; to_day: number | null; fee_pct: number }[] }>(`SELECT * FROM client_fee_terms()`),
    db.query<{ customer_id: string | null; days: string; n: string }>(
      `WITH paid AS (
         SELECT i.customer_id, MAX(p.paid_on) - i.approved_on AS days
           FROM invoices i JOIN invoice_payments p ON p.invoice_id = i.id
          WHERE i.status = 'paid' AND i.deleted_at IS NULL AND i.approved_on IS NOT NULL
          GROUP BY i.id, i.customer_id, i.approved_on HAVING MAX(p.paid_on) >= CURRENT_DATE - 365)
       SELECT customer_id, ROUND(AVG(GREATEST(days, 0))) days, COUNT(*) n FROM paid GROUP BY ROLLUP (customer_id)`),
  ]);
  const row = t.rows[0];
  const overall = pace.rows.find((r) => r.customer_id === null && Number(r.n) >= 3);
  res.json({ data: row ? {
    advance_rate_pct: Number(row.advance_rate_pct), recourse_days: row.recourse_days, tier_mode: row.tier_mode,
    credit_limit: row.credit_limit === null ? null : Number(row.credit_limit),
    tiers: row.tiers.map((x) => ({ from_day: x.from_day, to_day: x.to_day, fee_pct: Number(x.fee_pct) })),
    approval_to_paid: {
      overall: overall ? Number(overall.days) : null,
      by_agency: Object.fromEntries(pace.rows.filter((r) => r.customer_id && Number(r.n) >= 2).map((r) => [r.customer_id, Number(r.days)])),
    },
  } : null });
}));

/** POST /api/factoring/funnel — a step on the way into funding (looked, estimated, booked a call). */
const funnelSchema = z.object({
  stage: z.enum(['viewed', 'estimated', 'booked_call']),
  monthly_volume: z.number().min(0).max(1e9).optional().nullable(),
  agencies: z.string().trim().max(500).optional().nullable(),
  days_to_pay: z.number().int().min(0).max(720).optional().nullable(),
});
factoringRouter.post('/funnel', requireRole(...FINANCE_ROLES), validate(funnelSchema), asyncHandler(async (req, res) => {
  const b = req.body as z.infer<typeof funnelSchema>;
  await createRlsClient(writePool, req.auth.companyId).query(
    `INSERT INTO funnel_events (source, stage, company_id, monthly_volume, agencies, days_to_pay)
     VALUES ('app', $1, $2, $3, $4, $5)`,
    [b.stage, req.auth.companyId, b.monthly_volume ?? null, b.agencies || null, b.days_to_pay ?? null]);
  res.status(204).end();
}));

factoringRouter.get('/application', requireRole(...FINANCE_ROLES), asyncHandler(async (req, res) => {
  const r = await createRlsClient(readPool, req.auth.companyId).query(`SELECT * FROM ledger_application()`);
  res.json({ data: r.rows[0] ?? null });
}));

/** POST /api/factoring/application — start one, prefilled from the account (or return the open one). */
const estimateSchema = z.object({
  monthly_volume: z.number().min(0).max(1e9).optional().nullable(),
  agencies: z.string().trim().max(500).optional().nullable(),
  typical_days_to_pay: z.number().int().min(0).max(720).optional().nullable(),
});
factoringRouter.post('/application', requireRole(...FINANCE_ROLES), validate(estimateSchema), asyncHandler(async (req, res) => {
  const est = (req.body ?? {}) as z.infer<typeof estimateSchema>;
  // One Source reaches the applicant at this address, so it has to be real:
  // self-serve accounts confirm their email first.
  const v = await createRlsClient(readPool, req.auth.companyId).query<{ ok: boolean }>(
    `SELECT email_verified_at IS NOT NULL AS ok FROM users WHERE id = $1`, [req.auth.userId]);
  if (!v.rows[0]?.ok) {
    res.status(403).json({ error: 'email_unverified', code: 'email_unverified',
      message: 'Confirm your email address first — check your inbox for the link, or resend it from the banner.' });
    return;
  }

  const start = () => withTransaction(req.auth.companyId, async (c) => {
    const open = await c.query<{ id: string; status: string }>(`SELECT id, status FROM ledger_application()`);
    if (open.rows[0] && OPEN_APPLICATION.includes(open.rows[0].status)) {
      return { id: open.rows[0].id, status: open.rows[0].status, created: false };
    }
    const [u, co] = await Promise.all([
      c.query<{ first_name: string; last_name: string; email: string; phone: string | null }>(
        `SELECT first_name, last_name, email, phone FROM users WHERE id = $1`, [req.auth.userId]),
      c.query<{ name: string; phone: string | null; address_line1: string | null; city: string | null;
                state_code: string | null; zip: string | null }>(
        `SELECT name, phone, address_line1, city, state_code, zip FROM companies WHERE id = $1`, [req.auth.companyId]),
    ]);
    const user = u.rows[0], company = co.rows[0];
    if (!user || !company) throw Object.assign(new Error('Account not found'), { status: 404 });
    const id = randomUUID();
    // Scoped to the new application as well as the company: the insert policy
    // checks both (V024).
    await c.query(`SELECT set_config('app.application_id', $1, true)`, [id]);
    await c.query(
      `INSERT INTO funding_applications
         (id, contact_first_name, contact_last_name, contact_email, contact_phone, legal_name,
          address_line1, city, state_code, zip, how_heard, source_company_id, source_user_id, created_ip,
          monthly_volume, agencies, typical_days_to_pay)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'Already using One Source Ledger',$11,$12,$13,$14,$15,$16)`,
      [id, user.first_name, user.last_name, user.email.toLowerCase(), user.phone ?? company.phone ?? null,
       company.name, company.address_line1, company.city, company.state_code?.trim() || null, company.zip,
       req.auth.companyId, req.auth.userId, req.ip ?? null,
       est.monthly_volume ?? null, est.agencies || null, est.typical_days_to_pay ?? null]);
    return { id, status: 'draft', created: true };
  });

  const out = await start().catch(async (err: { code?: string }) => {
    // Two clicks at once: the second finds the first one's application.
    if (err.code === '23505') return start();
    throw err;
  });
  res.status(out.created ? 201 : 200).json({ data: out });
}));
