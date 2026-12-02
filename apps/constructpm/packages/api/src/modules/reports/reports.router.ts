import { Router } from 'express';
import { readPool, createRlsClient } from '../../lib/db.js';
import { parsePagination } from '../../lib/pagination.js';
import { asyncHandler } from '../../middleware/index.js';

export const reportsRouter = Router();

// GET /api/reports/dashboard — company-wide snapshot
reportsRouter.get('/dashboard', asyncHandler(async (req, res) => {
  const db = createRlsClient(readPool, req.auth.companyId);
  const [jobs, invoices, bills, time] = await Promise.all([
    db.query(`SELECT status,COUNT(*) count,COALESCE(SUM(contract_amount),0) total_value FROM jobs WHERE deleted_at IS NULL GROUP BY status`),
    db.query(`SELECT status,COUNT(*) count,COALESCE(SUM(total),0) total,COALESCE(SUM(balance_due),0) balance_due FROM invoices WHERE deleted_at IS NULL GROUP BY status`),
    db.query(`SELECT status,COUNT(*) count,COALESCE(SUM(total),0) total FROM vendor_bills WHERE deleted_at IS NULL GROUP BY status`),
    db.query(`SELECT COALESCE(SUM(hours),0) hours,COALESCE(SUM(overtime_hours),0) ot_hours FROM time_entries WHERE work_date >= NOW()-INTERVAL '30 days'`),
  ]);
  res.json({
    data: {
      jobs: jobs.rows,
      invoices: invoices.rows,
      bills: bills.rows,
      time_last_30d: time.rows[0],
    },
  });
}));

// GET /api/reports/job-cost/:jobId
reportsRouter.get('/job-cost/:jobId', asyncHandler(async (req, res) => {
  const db = createRlsClient(readPool, req.auth.companyId);
  const r = await db.query(
    `SELECT bg.name group_name,bi.name item_name,bi.cost_type,bi.cost_code,
       bi.ext_cost budgeted,COALESCE(d.committed_amount,0) committed,COALESCE(d.actual_amount,0) actual,
       bi.ext_cost-COALESCE(d.actual_amount,0) cost_to_complete,
       CASE WHEN bi.ext_cost>0 THEN ROUND((COALESCE(d.actual_amount,0)/bi.ext_cost*100)::numeric,1) ELSE 0 END depletion_pct
     FROM budget_items bi LEFT JOIN budget_groups bg ON bg.id=bi.budget_group_id LEFT JOIN budget_item_depletion_summary d ON d.budget_item_id=bi.id
     WHERE bi.job_id=$1 AND bi.deleted_at IS NULL ORDER BY bg.sort_order,bi.sort_order`,
    [req.params['jobId']]
  );
  res.json({ data: r.rows });
}));

// GET /api/reports/financials — used by ReportsPage KPIs
reportsRouter.get('/financials', asyncHandler(async (req, res) => {
  const db = createRlsClient(readPool, req.auth.companyId);
  const [jobs, invoices] = await Promise.all([
    db.query(`SELECT COALESCE(SUM(contract_amount) FILTER (WHERE status NOT IN ('cancelled')),0) total_contract_value FROM jobs WHERE deleted_at IS NULL`),
    db.query(`SELECT COALESCE(SUM(total),0) total_invoiced, COALESCE(SUM(balance_due) FILTER (WHERE status NOT IN ('paid','void')),0) outstanding_ar FROM invoices WHERE deleted_at IS NULL`),
  ]);
  res.json({ data: {
    total_contract_value: parseFloat(jobs.rows[0]?.['total_contract_value'] as string ?? '0'),
    total_invoiced: parseFloat(invoices.rows[0]?.['total_invoiced'] as string ?? '0'),
    outstanding_ar: parseFloat(invoices.rows[0]?.['outstanding_ar'] as string ?? '0'),
  }});
}));

// GET /api/reports/receivables — the Reports page: where the money is and how
// fast each agency pays. For every company, not only those that factor.
//
//   aging     unpaid invoices by agency, bucketed by days since submitted
//             (issued, if never marked submitted)
//   agencies  over the last year's paid invoices: how long approval takes,
//             how long payment takes after approval, and in total
//   months    billed (by submitted date) and collected (by payment date),
//             the last 12 months including this one
reportsRouter.get('/receivables', asyncHandler(async (req, res) => {
  const db = createRlsClient(readPool, req.auth.companyId);
  const [aging, agencies, months] = await Promise.all([
    db.query(`
      WITH open AS (
        SELECT i.customer_id, c.name AS agency, i.balance_due, i.status,
               CURRENT_DATE - COALESCE(i.submitted_on, i.issue_date) AS age
          FROM invoices i JOIN contacts c ON c.id = i.customer_id
         WHERE i.deleted_at IS NULL AND i.status NOT IN ('draft','void','paid') AND i.balance_due > 0)
      SELECT customer_id, agency, COUNT(*)::int AS invoice_count,
             COALESCE(SUM(balance_due) FILTER (WHERE age <= 30), 0)::float AS d0_30,
             COALESCE(SUM(balance_due) FILTER (WHERE age BETWEEN 31 AND 60), 0)::float AS d31_60,
             COALESCE(SUM(balance_due) FILTER (WHERE age BETWEEN 61 AND 90), 0)::float AS d61_90,
             COALESCE(SUM(balance_due) FILTER (WHERE age > 90), 0)::float AS d90_plus,
             COALESCE(SUM(balance_due), 0)::float AS total,
             COALESCE(SUM(balance_due) FILTER (WHERE status IN ('approved','partially_paid')), 0)::float AS approved,
             MAX(age)::int AS oldest_days
        FROM open GROUP BY customer_id, agency ORDER BY total DESC`),
    db.query(`
      WITH pay AS (SELECT invoice_id, MAX(paid_on) AS last_paid FROM invoice_payments GROUP BY invoice_id)
      SELECT c.name AS agency, COUNT(*)::int AS paid_count,
             ROUND(AVG(p.last_paid - COALESCE(i.submitted_on, i.issue_date)))::int AS avg_days_to_pay,
             ROUND(AVG(i.approved_on - i.submitted_on)
                   FILTER (WHERE i.approved_on IS NOT NULL AND i.submitted_on IS NOT NULL AND i.approved_on >= i.submitted_on))::int AS avg_days_to_approve,
             ROUND(AVG(p.last_paid - i.approved_on)
                   FILTER (WHERE i.approved_on IS NOT NULL AND p.last_paid >= i.approved_on))::int AS avg_approved_to_paid,
             MAX(p.last_paid - COALESCE(i.submitted_on, i.issue_date))::int AS slowest_days
        FROM invoices i
        JOIN contacts c ON c.id = i.customer_id
        JOIN pay p ON p.invoice_id = i.id
       WHERE i.deleted_at IS NULL AND i.status = 'paid'
         AND p.last_paid >= CURRENT_DATE - 365
         AND p.last_paid >= COALESCE(i.submitted_on, i.issue_date)
       GROUP BY c.name ORDER BY paid_count DESC, agency`),
    db.query(`
      WITH m AS (
        SELECT generate_series(date_trunc('month', CURRENT_DATE) - interval '11 months',
                               date_trunc('month', CURRENT_DATE), interval '1 month')::date AS month)
      SELECT to_char(m.month, 'YYYY-MM') AS month,
             COALESCE((SELECT SUM(i.total) FROM invoices i
                        WHERE i.deleted_at IS NULL AND i.status NOT IN ('draft','void')
                          AND date_trunc('month', COALESCE(i.submitted_on, i.issue_date)) = m.month), 0)::float AS billed,
             COALESCE((SELECT SUM(p.amount) FROM invoice_payments p
                        JOIN invoices i ON i.id = p.invoice_id AND i.deleted_at IS NULL
                        WHERE date_trunc('month', p.paid_on) = m.month), 0)::float AS collected
        FROM m ORDER BY m.month`),
  ]);
  const paidCount = agencies.rows.reduce((n, a) => n + Number(a['paid_count']), 0);
  const weighted = agencies.rows.reduce((n, a) => n + Number(a['avg_days_to_pay'] ?? 0) * Number(a['paid_count']), 0);
  res.json({ data: {
    aging: aging.rows,
    agencies: agencies.rows,
    months: months.rows,
    totals: {
      outstanding: aging.rows.reduce((n, a) => n + Number(a['total']), 0),
      billed_12m: months.rows.reduce((n, m) => n + Number(m['billed']), 0),
      collected_12m: months.rows.reduce((n, m) => n + Number(m['collected']), 0),
      avg_days_to_pay: paidCount ? Math.round(weighted / paidCount) : null,
      paid_count: paidCount,
    },
  }});
}));

// GET /api/reports/ar-aging
reportsRouter.get('/ar-aging', asyncHandler(async (req, res) => {
  const db = createRlsClient(readPool, req.auth.companyId);
  const r = await db.query(
    `SELECT c.name customer,i.invoice_number,i.issue_date,i.due_date,i.total,i.balance_due,
       CASE
         WHEN i.balance_due<=0 THEN 'paid'
         WHEN i.due_date>=CURRENT_DATE THEN 'current'
         WHEN CURRENT_DATE-i.due_date<=30 THEN '1-30'
         WHEN CURRENT_DATE-i.due_date<=60 THEN '31-60'
         WHEN CURRENT_DATE-i.due_date<=90 THEN '61-90'
         ELSE '90+'
       END aging_bucket
     FROM invoices i JOIN contacts c ON c.id=i.customer_id
     WHERE i.deleted_at IS NULL AND i.status NOT IN ('void','draft')
     ORDER BY i.due_date ASC
     LIMIT $1`,
    [parsePagination(req.query, { defaultPerPage: 1000, maxPerPage: 2000 }).limit]
  );
  res.json({ data: r.rows });
}));
