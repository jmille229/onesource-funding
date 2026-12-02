import { Router } from 'express';
import { z } from 'zod';
import { writePool, readPool, createRlsClient, withTransaction } from '../../lib/db.js';
import { parsePagination, escapeLike } from '../../lib/pagination.js';
import { enumParam, uuidParam } from '../../lib/query-params.js';
import { asyncHandler, validate, requireRole } from '../../middleware/index.js';
import { SUBMISSION_METHODS } from '@constructpm/shared';
import { notify, OPS_INBOX } from '../../lib/mailer.js';
import { businessToday } from '../../lib/dates.js';
import { IMPORT_FIELDS, MAX_IMPORT_ROWS, planInvoiceImport, numberKey, type ImportRow } from './invoice-import.js';

export const invoicesRouter = Router();

/**
 * Invoices are tracked here, not sent from here.
 *
 * A contractor bills the agency through whatever channel the agency uses — its
 * portal, email, mail. This module records each step of that process
 * (submitted → approved or returned → paid) so the contractor can see where
 * every invoice stands, and so One Source can see that an invoice is approved
 * before it is funded. Nothing in here contacts the agency.
 */

const INVOICE_STATUSES = [
  'draft','sent','viewed','approved','returned','partially_paid','paid','overdue','void',
] as const;

/** With the agency, awaiting a decision. 'viewed'/'overdue' are legacy states. */
const AWAITING = `('sent','viewed','overdue')`;

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const today = () => businessToday();

const lineSchema = z.object({
  id: z.string().uuid().optional(),
  budget_item_id: z.string().uuid().optional().nullable(),
  description: z.string().min(1),
  quantity: z.number().min(0).default(1),
  unit_price: z.number().min(0),
});

const createSchema = z.object({
  /** Optional: file it under a job, or just note the contract/PO it bills. */
  job_id: z.string().uuid().optional().nullable(),
  contract_reference: z.string().trim().max(100).optional().nullable(),
  customer_id: z.string().uuid(),
  /** The contractor's own invoice number. Blank → one is assigned. */
  invoice_number: z.string().trim().max(50).optional().nullable(),
  /**
   * Where it is with the agency: not submitted ('draft'), submitted ('sent',
   * the default), or already approved ('approved' — e.g. logged in order to
   * fund it).
   */
  status: z.enum(['draft', 'sent', 'approved']).default('sent'),
  issue_date: isoDate.optional(),
  submitted_on: isoDate.optional().nullable(),
  approved_on: isoDate.optional().nullable(),
  submission_method: z.enum(SUBMISSION_METHODS).optional().nullable(),
  agency_reference: z.string().trim().max(100).optional().nullable(),
  due_date: isoDate.optional().nullable(),
  /** Invoice total, for invoices logged without line items. */
  amount: z.number().positive().optional(),
  tax_rate: z.number().min(0).max(100).default(0),
  notes: z.string().max(2000).optional().nullable(),
  items: z.array(lineSchema).optional(),
}).refine((b) => (b.items && b.items.length > 0) || b.amount !== undefined, {
  message: 'Enter the invoice amount or at least one line item',
  path: ['amount'],
});

const submitSchema = z.object({
  submitted_on: isoDate.optional(),
  submission_method: z.enum(SUBMISSION_METHODS).optional().nullable(),
  agency_reference: z.string().trim().max(100).optional().nullable(),
});

const approveSchema = z.object({ approved_on: isoDate.optional() });

const returnSchema = z.object({
  returned_on: isoDate.optional(),
  note: z.string().trim().max(2000).optional().nullable(),
});

const paymentSchema = z.object({
  amount: z.number().positive(),
  paid_on: isoDate.optional(),
  reference: z.string().trim().max(100).optional().nullable(),
  /** Required on a funded invoice: "yes, the agency paid me directly". */
  confirm_direct_payment: z.boolean().optional(),
});

/**
 * Funding state of the invoice: the latest advance against it, if any.
 * 'pending' / 'advanced' mean the agency now pays One Source, not the client.
 */
const FUNDED_STATUS = `(SELECT fi.status::text FROM factored_invoices fi
                         WHERE fi.invoice_id = i.id ORDER BY fi.created_at DESC LIMIT 1) AS funded_status,
                       (SELECT fi.id FROM factored_invoices fi
                         WHERE fi.invoice_id = i.id ORDER BY fi.created_at DESC LIMIT 1) AS funded_id,
                       (SELECT fi.advanced_on FROM factored_invoices fi
                         WHERE fi.invoice_id = i.id ORDER BY fi.created_at DESC LIMIT 1) AS funded_on`;

/** Funded invoices are locked: the advance was made on these details. */
const LOCKED = 'This invoice is funded by One Source, so its amount, agency and invoice number are locked.';

const conflict = (message: string) => Object.assign(new Error(message), { status: 409 });

/**
 * Which invoices a funding view means. Eligible: approved by the agency, money
 * still owed, never funded, and no funding request in flight (a declined one
 * can be asked again).
 */
const FUNDING_VIEW = {
  funded: `EXISTS (SELECT 1 FROM factored_invoices fi WHERE fi.invoice_id = i.id)`,
  not_funded: `NOT EXISTS (SELECT 1 FROM factored_invoices fi WHERE fi.invoice_id = i.id)`,
  eligible: `i.status = 'approved' AND i.balance_due > 0
             AND NOT EXISTS (SELECT 1 FROM factored_invoices fi WHERE fi.invoice_id = i.id)
             AND NOT EXISTS (SELECT 1 FROM funding_requests fr WHERE fr.invoice_id = i.id
                              AND fr.status IN ('submitted','under_review','approved'))`,
} as const;

/**
 * GET /invoices — a page of the list. Filters: status, job_id, funding
 * (funded | not_funded | eligible), q (number, agency, job, contract, agency
 * ref). sort=created for most recently logged first. The response's `meta`
 * carries the total, so the client pages instead of loading everything.
 */
invoicesRouter.get('/', asyncHandler(async (req, res) => {
  const job_id = uuidParam(req.query['job_id'], 'job_id');
  const status = enumParam(req.query['status'], INVOICE_STATUSES, 'status');
  const funding = enumParam(req.query['funding'], ['funded', 'not_funded', 'eligible'] as const, 'funding');
  const q = typeof req.query['q'] === 'string' ? req.query['q'].trim() : '';
  const { limit, offset, page, per_page } = parsePagination(req.query, { defaultPerPage: 100, maxPerPage: 500 });
  const db = createRlsClient(readPool, req.auth.companyId);
  const params: unknown[] = [];
  const conds = ['i.deleted_at IS NULL'];
  if (job_id) { params.push(job_id); conds.push(`i.job_id=$${params.length}`); }
  if (status) { params.push(status); conds.push(`i.status=$${params.length}`); }
  if (funding) conds.push(FUNDING_VIEW[funding]);
  if (q) {
    params.push(`%${escapeLike(q)}%`);
    const p = `$${params.length}`;
    conds.push(`(i.invoice_number ILIKE ${p} OR c.name ILIKE ${p} OR j.name ILIKE ${p}
                 OR i.agency_reference ILIKE ${p} OR i.contract_reference ILIKE ${p})`);
  }
  const order = req.query['sort'] === 'created'
    ? 'i.created_at DESC'
    : 'COALESCE(i.submitted_on, i.issue_date) DESC, i.created_at DESC';
  params.push(limit, offset);
  const r = await db.query(
    `SELECT i.*, c.name customer_name, j.name job_name, j.job_number, ${FUNDED_STATUS},
            -- How many documents are on file, and whether any is proof of approval.
            (SELECT COUNT(*) FROM file_attachments fa
              WHERE fa.entity_type='invoice' AND fa.entity_id=i.id)::int AS document_count,
            EXISTS (SELECT 1 FROM file_attachments fa
              WHERE fa.entity_type='invoice' AND fa.entity_id=i.id
                AND fa.doc_type IN ('approved_invoice','approval_email','portal_screenshot','certified_pay_app'))
              AS has_approval_doc,
            COUNT(*) OVER() AS _total
       FROM invoices i
       LEFT JOIN contacts c ON c.id=i.customer_id
       LEFT JOIN jobs j ON j.id=i.job_id
      WHERE ${conds.join(' AND ')}
      ORDER BY ${order}
      LIMIT $${params.length - 1} OFFSET $${params.length}`, params);
  const total = r.rows[0] ? Number(r.rows[0]['_total']) : 0;
  res.json({ data: r.rows.map(({ _total, ...row }) => row), meta: { total, page, per_page } });
}));

/**
 * GET /invoices/summary — the totals the dashboard, the Invoices page and the
 * Funding page show, computed over every invoice (not one page of them).
 */
invoicesRouter.get('/summary', asyncHandler(async (req, res) => {
  const db = createRlsClient(readPool, req.auth.companyId);
  const r = await db.query(`
    WITH inv AS (
      SELECT i.*,
             EXISTS (SELECT 1 FROM factored_invoices fi WHERE fi.invoice_id = i.id) AS funded,
             EXISTS (SELECT 1 FROM factored_invoices fi WHERE fi.invoice_id = i.id
                      AND fi.status IN ('pending','advanced')) AS funded_open,
             (${FUNDING_VIEW.eligible}) AS eligible
        FROM invoices i WHERE i.deleted_at IS NULL),
    pay AS (SELECT invoice_id, MAX(paid_on) AS last_paid FROM invoice_payments GROUP BY invoice_id)
    SELECT
      COUNT(*)::int AS total_count,
      COUNT(*) FILTER (WHERE status NOT IN ('draft','paid','void'))::int AS outstanding_count,
      COALESCE(SUM(balance_due) FILTER (WHERE status NOT IN ('draft','paid','void')), 0)::float AS outstanding_amount,
      COUNT(*) FILTER (WHERE status IN ${AWAITING})::int AS awaiting_count,
      COALESCE(SUM(balance_due) FILTER (WHERE status IN ${AWAITING}), 0)::float AS awaiting_amount,
      COUNT(*) FILTER (WHERE status IN ${AWAITING} AND submitted_on < CURRENT_DATE - 30)::int AS slow_count,
      COUNT(*) FILTER (WHERE status = 'approved')::int AS approved_count,
      COUNT(*) FILTER (WHERE status IN ('approved','partially_paid') AND balance_due > 0)::int AS payable_count,
      COALESCE(SUM(balance_due) FILTER (WHERE status IN ('approved','partially_paid') AND balance_due > 0), 0)::float AS payable_amount,
      COUNT(*) FILTER (WHERE status = 'approved' AND balance_due > 0 AND NOT funded)::int AS approved_unfunded_count,
      COALESCE(SUM(balance_due) FILTER (WHERE status = 'approved' AND balance_due > 0 AND NOT funded), 0)::float AS approved_unfunded_amount,
      COUNT(*) FILTER (WHERE eligible)::int AS eligible_count,
      COALESCE(SUM(balance_due) FILTER (WHERE eligible), 0)::float AS eligible_amount,
      COUNT(*) FILTER (WHERE funded)::int AS funded_count,
      COUNT(*) FILTER (WHERE funded_open AND status NOT IN ('paid','void'))::int AS funded_open_count,
      COALESCE(SUM(balance_due) FILTER (WHERE funded_open AND status NOT IN ('paid','void')), 0)::float AS funded_open_amount,
      COUNT(*) FILTER (WHERE status IN ('approved','partially_paid') AND balance_due > 0
                        AND due_date < CURRENT_DATE AND NOT funded)::int AS past_due_count,
      COALESCE(SUM(balance_due) FILTER (WHERE status IN ('approved','partially_paid') AND balance_due > 0
                        AND due_date < CURRENT_DATE AND NOT funded), 0)::float AS past_due_amount,
      COUNT(*) FILTER (WHERE status = 'returned')::int AS returned_count,
      COUNT(*) FILTER (WHERE status = 'draft')::int AS draft_count,
      COALESCE(SUM(total) FILTER (WHERE status NOT IN ('draft','void')
                        AND date_trunc('month', issue_date) = date_trunc('month', CURRENT_DATE)), 0)::float AS billed_this_month,
      -- How long agencies have actually taken to pay this company: submitted (or
      -- issued) to the last payment, over invoices paid in full in the last year.
      -- The funding pitch quotes it back to them; shown only with a few behind it.
      (SELECT ROUND(AVG(p.last_paid - COALESCE(i.submitted_on, i.issue_date)))::int
         FROM inv i JOIN pay p ON p.invoice_id = i.id
        WHERE i.status = 'paid' AND p.last_paid >= CURRENT_DATE - 365
          AND p.last_paid >= COALESCE(i.submitted_on, i.issue_date)) AS avg_days_to_pay,
      (SELECT COUNT(*)::int
         FROM inv i JOIN pay p ON p.invoice_id = i.id
        WHERE i.status = 'paid' AND p.last_paid >= CURRENT_DATE - 365
          AND p.last_paid >= COALESCE(i.submitted_on, i.issue_date)) AS paid_sample
    FROM inv`);
  res.json({ data: r.rows[0] });
}));

invoicesRouter.get('/:id', asyncHandler(async (req, res) => {
  const db = createRlsClient(readPool, req.auth.companyId);
  const [inv, items, payments] = await Promise.all([
    db.query(
      `SELECT i.*, c.name customer_name, c.email customer_email, c.address_line1 customer_address,
              j.name job_name, j.job_number, ${FUNDED_STATUS}
         FROM invoices i
         LEFT JOIN contacts c ON c.id=i.customer_id
         LEFT JOIN jobs j ON j.id=i.job_id
        WHERE i.id=$1 AND i.deleted_at IS NULL`, [req.params['id']]),
    db.query(`SELECT * FROM invoice_items WHERE invoice_id=$1 ORDER BY sort_order`, [req.params['id']]),
    db.query(
      `SELECT p.id, p.amount, p.paid_on, p.reference, p.created_at, p.source, p.paid_direct_on_funded,
              u.first_name || ' ' || u.last_name AS recorded_by_name
         FROM invoice_payments p LEFT JOIN users u ON u.id = p.recorded_by
        WHERE p.invoice_id=$1 ORDER BY p.paid_on, p.created_at`, [req.params['id']]),
  ]);
  if (!inv.rows[0]) { res.status(404).json({ error: 'not_found', message: 'Invoice not found' }); return; }
  res.json({ data: { ...inv.rows[0], items: items.rows, payments: payments.rows } });
}));

invoicesRouter.post('/', requireRole('owner','admin','project_manager','accountant'), validate(createSchema), asyncHandler(async (req, res) => {
  const body = req.body as z.infer<typeof createSchema>;
  const approvedOn = body.status === 'approved' ? (body.approved_on ?? today()) : null;
  const issueDate = body.issue_date ?? body.submitted_on ?? approvedOn ?? today();
  // Approved means it was submitted, no later than the approval.
  const submittedOn = body.status === 'draft' ? null : (body.submitted_on ?? approvedOn ?? issueDate);
  if (approvedOn && submittedOn && submittedOn > approvedOn) {
    throw Object.assign(new Error('The approval date is before the date it was submitted'), { status: 422 });
  }
  // Due date isn't something the contractor always knows; default to 30 days
  // after submission so aging still has an anchor.
  const dueDate = body.due_date
    ?? new Date(Date.parse(`${submittedOn ?? issueDate}T00:00:00Z`) + 30 * 86400_000).toISOString().split('T')[0]!;

  const id = await withTransaction(req.auth.companyId, async (client) => {
    let num = body.invoice_number?.trim() || null;
    if (num) {
      // The same invoice twice would track (and could fund) it twice.
      const dup = await client.query(
        `SELECT invoice_number FROM invoices
          WHERE invoice_number_key(invoice_number) = invoice_number_key($1) AND deleted_at IS NULL AND status <> 'void'
          LIMIT 1`, [num]);
      if (dup.rows[0]) throw conflict(`Invoice ${dup.rows[0]['invoice_number']} is already logged`);
    }
    if (!num) {
      const cnt = await client.query<{ count: string }>(`SELECT COUNT(*)+1 count FROM invoices WHERE company_id=$1`, [req.auth.companyId]);
      num = `INV-${String(parseInt(cnt.rows[0]?.count ?? '1')).padStart(4, '0')}`;
    }
    const items = body.items ?? [];
    const subtotal = items.length > 0
      ? items.reduce((s, i) => s + i.quantity * i.unit_price, 0)
      : body.amount!;
    const taxAmt = subtotal * (body.tax_rate / 100);
    const total = subtotal + taxAmt;
    const r = await client.query<{ id: string }>(
      `INSERT INTO invoices
         (company_id,job_id,customer_id,invoice_number,status,issue_date,due_date,
          subtotal,tax_rate,tax_amount,total,paid_amount,balance_due,notes,created_by,
          submitted_on,submission_method,agency_reference,sent_at,contract_reference,approved_on)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,0,$11,$12,$13,$14,$15,$16,
               CASE WHEN $5::invoice_status<>'draft' THEN NOW() END,$17,$18)
       RETURNING id`,
      [req.auth.companyId, body.job_id ?? null, body.customer_id, num, body.status, issueDate, dueDate,
       subtotal.toFixed(2), body.tax_rate, taxAmt.toFixed(2), total.toFixed(2), body.notes ?? null,
       req.auth.userId, submittedOn, body.submission_method ?? null, body.agency_reference ?? null,
       body.contract_reference || null, approvedOn]);
    const invId = r.rows[0]!.id;
    for (let i = 0; i < items.length; i++) {
      const item = items[i]!;
      await client.query(
        `INSERT INTO invoice_items (company_id,invoice_id,budget_item_id,description,quantity,unit_price,amount,sort_order)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [req.auth.companyId, invId, item.budget_item_id ?? null, item.description, item.quantity,
         item.unit_price, (item.quantity * item.unit_price).toFixed(2), i]);
    }
    return invId;
  });
  const inv = await createRlsClient(readPool, req.auth.companyId).query(`SELECT * FROM invoices WHERE id=$1`, [id]);
  res.status(201).json({ data: inv.rows[0] });
}));

/**
 * Record that the invoice was submitted to the agency (first time, or again
 * after it was returned for correction). Does not send anything.
 *
 * Also mounted at /send, the old name, so an older browser tab still works.
 */
const submitHandler = asyncHandler(async (req, res) => {
  const b = req.body as z.infer<typeof submitSchema>;
  const db = createRlsClient(writePool, req.auth.companyId);
  const r = await db.query(
    `UPDATE invoices SET status='sent', sent_at=NOW(),
            submitted_on=$2,
            submission_method=COALESCE($3, submission_method),
            agency_reference=COALESCE($4, agency_reference),
            updated_at=NOW()
      WHERE id=$1 AND deleted_at IS NULL AND status IN ('draft','returned') RETURNING *`,
    [req.params['id'], b.submitted_on ?? today(), b.submission_method ?? null, b.agency_reference ?? null]);
  if (!r.rows[0]) throw conflict('Only invoices that are not submitted yet, or were returned, can be marked submitted');
  res.json({ data: r.rows[0] });
});
invoicesRouter.patch('/:id/submit', requireRole('owner','admin','project_manager','accountant'), validate(submitSchema), submitHandler);
invoicesRouter.patch('/:id/send', requireRole('owner','admin','project_manager','accountant'), validate(submitSchema), submitHandler);

/** The agency approved the invoice for payment. Funding opens up from here. */
invoicesRouter.patch('/:id/approve', requireRole('owner','admin','project_manager','accountant'), validate(approveSchema), asyncHandler(async (req, res) => {
  const b = req.body as z.infer<typeof approveSchema>;
  const db = createRlsClient(writePool, req.auth.companyId);
  const r = await db.query(
    `UPDATE invoices SET status='approved', approved_on=$2, updated_at=NOW()
      WHERE id=$1 AND deleted_at IS NULL AND status IN ${AWAITING} RETURNING *`,
    [req.params['id'], b.approved_on ?? today()]);
  if (!r.rows[0]) throw conflict('Only invoices submitted to the agency can be marked approved');
  res.json({ data: r.rows[0] });
}));

/** The agency sent it back. The contractor fixes it and marks it submitted again. */
invoicesRouter.patch('/:id/return', requireRole('owner','admin','project_manager','accountant'), validate(returnSchema), asyncHandler(async (req, res) => {
  const b = req.body as z.infer<typeof returnSchema>;
  const db = createRlsClient(writePool, req.auth.companyId);
  const r = await db.query(
    `UPDATE invoices SET status='returned', returned_on=$2, return_note=$3, updated_at=NOW()
      WHERE id=$1 AND deleted_at IS NULL AND status IN ${AWAITING} RETURNING *`,
    [req.params['id'], b.returned_on ?? today(), b.note || null]);
  if (!r.rows[0]) throw conflict('Only invoices submitted to the agency can be marked returned');
  res.json({ data: r.rows[0] });
}));

/**
 * A payment received from the agency. One row per payment, so partials keep
 * their own record.
 *
 * On a funded invoice the agency should pay One Source, and One Source's
 * collection marks the invoice paid automatically (V012). So a client
 * recording a payment there most likely means the agency paid them directly:
 * they must confirm it, and the report goes on One Source's ledger and to the
 * ops inbox at once.
 */
/**
 * Import invoices from a spreadsheet the browser has read and mapped (see
 * invoice-import.ts). dry_run returns the plan — what each row becomes —
 * without writing; otherwise the rows that can be imported are, in one
 * transaction, and the rest are reported back.
 */
const importSchema = z.object({
  rows: z.array(z.record(z.enum(IMPORT_FIELDS), z.union([z.string().max(2000), z.number(), z.null()]))).min(1).max(MAX_IMPORT_ROWS),
  dry_run: z.boolean().default(true),
});
invoicesRouter.post('/import', requireRole('owner','admin','project_manager','accountant'), validate(importSchema), asyncHandler(async (req, res) => {
  const body = req.body as z.infer<typeof importSchema>;
  const companyId = req.auth.companyId;
  const result = await withTransaction(companyId, async (c) => {
    const [nums, agencies, jobs] = await Promise.all([
      c.query<{ k: string }>(`SELECT DISTINCT invoice_number_key(invoice_number) k FROM invoices
                               WHERE deleted_at IS NULL AND status <> 'void' AND invoice_number IS NOT NULL`),
      c.query<{ id: string; name: string }>(`SELECT id, name FROM contacts WHERE deleted_at IS NULL ORDER BY created_at`),
      c.query<{ id: string; name: string; job_number: string | null }>(`SELECT id, name, job_number FROM jobs WHERE deleted_at IS NULL`),
    ]);
    const plan = planInvoiceImport(body.rows as ImportRow[], {
      today: today(),
      existingNumbers: new Set(nums.rows.map((r) => r.k).filter(Boolean)),
      agencies: agencies.rows, jobs: jobs.rows,
    });
    if (body.dry_run || plan.invoices.length === 0) return { plan, created: 0 };

    const agencyIds = new Map<string, string>();
    for (const inv of plan.invoices) {
      if (inv.agency_id || agencyIds.has(inv.agency_key)) continue;
      const r = await c.query<{ id: string }>(
        `INSERT INTO contacts (company_id, name, type) VALUES ($1, $2, 'customer') RETURNING id`, [companyId, inv.agency]);
      agencyIds.set(inv.agency_key, r.rows[0]!.id);
    }
    const cnt = await c.query<{ count: string }>(`SELECT COUNT(*) count FROM invoices WHERE company_id=$1`, [companyId]);
    let next = parseInt(cnt.rows[0]?.count ?? '0');
    const taken = new Set([...nums.rows.map((r) => r.k), ...plan.invoices.flatMap((i) => i.invoice_number ? [numberKey(i.invoice_number)] : [])]);
    for (const inv of plan.invoices) {
      let num = inv.invoice_number;
      while (!num) {
        const candidate = `INV-${String(++next).padStart(4, '0')}`;
        if (!taken.has(numberKey(candidate))) { num = candidate; taken.add(numberKey(candidate)); }
      }
      const balance = Math.round((inv.amount - inv.paid_amount) * 100) / 100;
      const r = await c.query<{ id: string }>(
        `INSERT INTO invoices
           (company_id, job_id, customer_id, invoice_number, status, issue_date, due_date,
            subtotal, tax_rate, tax_amount, total, paid_amount, balance_due, notes, created_by,
            submitted_on, sent_at, contract_reference, approved_on, returned_on)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,0,0,$8,$9,$10,$11,$12,$13,
                 CASE WHEN $13::date IS NOT NULL THEN $13::date::timestamptz END,$14,$15,
                 CASE WHEN $5::invoice_status = 'returned' THEN $16::date END)
         RETURNING id`,
        [companyId, inv.job_id, inv.agency_id ?? agencyIds.get(inv.agency_key), num, inv.status, inv.invoice_date, inv.due_date,
         inv.amount.toFixed(2), inv.paid_amount.toFixed(2), balance.toFixed(2), inv.notes, req.auth.userId,
         inv.submitted_on, inv.contract_reference, inv.approved_on, today()]);
      if (inv.paid_on && inv.paid_amount > 0) {
        await c.query(
          `INSERT INTO invoice_payments (company_id, invoice_id, amount, paid_on, reference, recorded_by)
           VALUES ($1,$2,$3,$4,'Imported',$5)`,
          [companyId, r.rows[0]!.id, inv.paid_amount.toFixed(2), inv.paid_on, req.auth.userId]);
      }
    }
    return { plan, created: plan.invoices.length };
  });
  const { plan, created } = result;
  res.json({ data: { dry_run: body.dry_run, created, counts: plan.counts, new_agencies: plan.new_agencies, lines: plan.lines } });
}));

invoicesRouter.patch('/:id/record-payment', requireRole('owner','admin','accountant'), validate(paymentSchema), asyncHandler(async (req, res) => {
  const b = req.body as z.infer<typeof paymentSchema>;
  const paidOn = b.paid_on ?? today();
  let reportedDirect = false;
  const row = await withTransaction(req.auth.companyId, async (c) => {
    const cur = await c.query<{ status: string; balance_due: string; invoice_number: string; customer_name: string | null; company_name: string | null }>(
      `SELECT i.status, i.balance_due, i.invoice_number, ct.name AS customer_name, co.name AS company_name
         FROM invoices i
         LEFT JOIN contacts ct ON ct.id = i.customer_id
         LEFT JOIN companies co ON co.id = i.company_id
        WHERE i.id=$1 AND i.deleted_at IS NULL FOR UPDATE OF i`, [req.params['id']]);
    const inv = cur.rows[0];
    if (!inv) throw Object.assign(new Error('Invoice not found'), { status: 404 });
    if (['draft', 'returned', 'paid', 'void'].includes(inv.status)) {
      throw conflict('Payments can only be recorded on invoices submitted to the agency');
    }
    if (b.amount > Number(inv.balance_due) + 0.005) {
      throw Object.assign(new Error(`That is more than the balance due (${inv.balance_due})`), { status: 422 });
    }

    const funded = await c.query(
      `SELECT 1 FROM factored_invoices WHERE invoice_id=$1 AND status IN ('pending','advanced') LIMIT 1`,
      [req.params['id']]);
    const isFunded = Boolean(funded.rows[0]);
    if (isFunded && !b.confirm_direct_payment) {
      throw Object.assign(
        new Error('This invoice is funded by One Source, so the agency should pay One Source. Confirm that the agency paid you directly to record it.'),
        { status: 409, code: 'funded_invoice' });
    }

    await c.query(
      `INSERT INTO invoice_payments (company_id, invoice_id, amount, paid_on, reference, recorded_by, paid_direct_on_funded)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [req.auth.companyId, req.params['id'], b.amount.toFixed(2), paidOn, b.reference || null, req.auth.userId, isFunded]);
    if (isFunded) {
      await c.query(`SELECT report_direct_payment($1, $2, $3, $4)`,
        [req.params['id'], b.amount.toFixed(2), paidOn, b.reference || null]);
      reportedDirect = true;
    }
    const r = await c.query(
      `UPDATE invoices SET
         paid_amount = paid_amount + $2,
         balance_due = total - (paid_amount + $2),
         status = CASE WHEN (paid_amount + $2) >= total - 0.005 THEN 'paid'::invoice_status
                       ELSE 'partially_paid'::invoice_status END,
         updated_at = NOW()
       WHERE id=$1 RETURNING *`,
      [req.params['id'], b.amount.toFixed(2)]);
    return { ...r.rows[0], _meta: inv };
  });

  const { _meta, ...invoice } = row as Record<string, unknown> & { _meta: { invoice_number: string; customer_name: string | null; company_name: string | null } };
  if (reportedDirect) {
    // Best-effort; the report is already on the ledger.
    void notify({
      to: OPS_INBOX,
      subject: `Direct payment reported — ${_meta.company_name ?? 'client'} · ${_meta.invoice_number}`,
      text: `A client reports the agency paid them directly on a funded invoice.\n\n`
          + `Client:   ${_meta.company_name ?? '—'}\n`
          + `Invoice:  ${_meta.invoice_number}\n`
          + `Agency:   ${_meta.customer_name ?? '—'}\n`
          + `Amount:   ${b.amount.toFixed(2)}\n`
          + `Paid on:  ${paidOn}\n`
          + `Ref:      ${b.reference || '—'}\n\n`
          + `Review the advance in the operator console.`,
    });
  }
  res.json({ data: invoice });
}));

invoicesRouter.patch('/:id/void', requireRole('owner','admin'), asyncHandler(async (req, res) => {
  const row = await withTransaction(req.auth.companyId, async (c) => {
    // A voided invoice with live funding against it would leave One Source
    // underwriting something the client has cancelled.
    const open = await c.query(
      `SELECT 1 FROM funding_requests WHERE invoice_id=$1 AND status IN ('submitted','under_review','approved')`,
      [req.params['id']]);
    if (open.rows[0]) throw conflict('This invoice has an open funding request. Withdraw the request before voiding it.');
    const funded = await c.query(`SELECT 1 FROM factored_invoices WHERE invoice_id=$1 LIMIT 1`, [req.params['id']]);
    if (funded.rows[0]) throw Object.assign(new Error(`${LOCKED} It can't be voided.`), { status: 409, code: 'funded_invoice' });
    const r = await c.query(
      `UPDATE invoices SET status='void',updated_at=NOW()
        WHERE id=$1 AND deleted_at IS NULL AND status NOT IN ('paid','void') RETURNING *`, [req.params['id']]);
    if (!r.rows[0]) throw conflict('Invoice cannot be voided');
    return r.rows[0];
  });
  res.json({ data: row });
}));
