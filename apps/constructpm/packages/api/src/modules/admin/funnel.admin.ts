import { Router } from 'express';
import type pg from 'pg';
import { z } from 'zod';
import { adminPool, withAdminTransaction, audit } from '../../lib/admin-db.js';
import { asyncHandler, validate } from '../../middleware/index.js';

/**
 * The console's side of the way into funding: One Source's contact card and
 * "fees from" (what prospects and clients see, and the foot of client
 * emails), and the funnel — how many looked, got an estimate, applied, were
 * approved — with the Ledger companies that looked but haven't applied.
 */
export const funnelAdminRouter = Router();

function pool(): pg.Pool {
  if (!adminPool) throw new Error('admin database is not configured');
  return adminPool;
}

funnelAdminRouter.get('/platform-settings', asyncHandler(async (_req, res) => {
  const [row, eff] = await Promise.all([
    pool().query(`SELECT contact_name, contact_title, contact_phone, contact_email, booking_url, mailing_address,
                            fee_from_pct, updated_at FROM platform_settings WHERE id`),
    pool().query<{ fee_from_pct: string | null }>(`SELECT fee_from_pct FROM platform_contact()`),
  ]);
  const e = eff.rows[0]?.fee_from_pct;
  res.json({ data: { ...row.rows[0], fee_from_effective: e === null || e === undefined ? null : Number(e) } });
}));

const blankToNull = (v: unknown) => (typeof v === 'string' && v.trim() === '' ? null : v);
const text = (max: number) => z.preprocess(blankToNull, z.string().trim().max(max).nullable().optional());
const settingsSchema = z.object({
  contact_name: text(120),
  contact_title: text(120),
  contact_phone: text(40),
  contact_email: z.preprocess(blankToNull, z.string().trim().email().max(254).nullable().optional()),
  booking_url: z.preprocess(blankToNull, z.string().trim().url().max(500).refine((u) => /^https:\/\//i.test(u), 'Use an https:// link').nullable().optional()),
  mailing_address: text(300),
  fee_from_pct: z.preprocess(blankToNull, z.coerce.number().gt(0).lt(100).nullable().optional()),
}).strict();

funnelAdminRouter.put('/platform-settings', validate(settingsSchema), asyncHandler(async (req, res) => {
  const b = req.body as z.infer<typeof settingsSchema>;
  const row = await withAdminTransaction(async (c) => {
    const before = await c.query(`SELECT * FROM platform_settings WHERE id`);
    const r = await c.query(
      `UPDATE platform_settings SET contact_name = $1, contact_title = $2, contact_phone = $3, contact_email = $4,
              booking_url = $5, mailing_address = $6, fee_from_pct = $7, updated_at = NOW(), updated_by = $8
        WHERE id RETURNING contact_name, contact_title, contact_phone, contact_email, booking_url, mailing_address, fee_from_pct, updated_at`,
      [b.contact_name ?? null, b.contact_title ?? null, b.contact_phone ?? null, b.contact_email ?? null,
       b.booking_url ?? null, b.mailing_address ?? null, b.fee_from_pct ?? null, req.platform.userId]);
    await audit(c, { platformUserId: req.platform.userId, action: 'update', entityType: 'platform_settings',
                     before: before.rows[0], after: r.rows[0], ip: req.ip ?? null });
    return r.rows[0];
  });
  res.json({ data: row });
}));

funnelAdminRouter.get('/funnel', asyncHandler(async (req, res) => {
  const days = [30, 90, 365].includes(Number(req.query['days'])) ? Number(req.query['days']) : 90;
  const [steps, leads] = await Promise.all([
    pool().query<Record<string, string>>(
      `WITH w AS (SELECT NOW() - make_interval(days => $1) AS t),
            ev AS (SELECT e.* FROM funnel_events e, w WHERE e.created_at >= w.t),
            apps AS (SELECT a.status, a.submitted_at, a.source_company_id IS NOT NULL AS in_app
                       FROM funding_applications a, w WHERE a.created_at >= w.t)
       SELECT
         (SELECT COUNT(DISTINCT company_id) FROM ev WHERE source = 'app' AND stage = 'viewed')      app_viewed,
         (SELECT COUNT(DISTINCT company_id) FROM ev WHERE source = 'app' AND stage = 'estimated')   app_estimated,
         (SELECT COUNT(*) FROM apps WHERE in_app)                                                   app_started,
         (SELECT COUNT(*) FROM apps WHERE in_app AND submitted_at IS NOT NULL)                      app_submitted,
         (SELECT COUNT(*) FROM apps WHERE in_app AND status = 'approved')                           app_approved,
         (SELECT COUNT(DISTINCT company_id) FROM ev WHERE source = 'app' AND stage = 'booked_call') app_booked,
         (SELECT COUNT(DISTINCT visitor) FROM ev WHERE source = 'web' AND stage = 'viewed')         web_viewed,
         (SELECT COUNT(DISTINCT visitor) FROM ev WHERE source = 'web' AND stage = 'estimated')      web_estimated,
         (SELECT COUNT(*) FROM apps WHERE NOT in_app)                                               web_started,
         (SELECT COUNT(*) FROM apps WHERE NOT in_app AND submitted_at IS NOT NULL)                  web_submitted,
         (SELECT COUNT(*) FROM apps WHERE NOT in_app AND status = 'approved')                       web_approved,
         (SELECT COUNT(DISTINCT visitor) FROM ev WHERE source = 'web' AND stage = 'booked_call')    web_booked`, [days]),
    // Ledger companies that looked at funding but haven't applied or become clients.
    pool().query(
      `SELECT c.id, c.name, MAX(e.created_at) AS last_seen,
              COUNT(*) FILTER (WHERE e.stage = 'viewed')::int AS views,
              bool_or(e.stage = 'booked_call') AS booked_call,
              (array_agg(e.monthly_volume ORDER BY e.created_at DESC) FILTER (WHERE e.stage = 'estimated'))[1] AS monthly_volume,
              (array_agg(e.days_to_pay ORDER BY e.created_at DESC) FILTER (WHERE e.stage = 'estimated'))[1] AS days_to_pay,
              (array_agg(e.agencies ORDER BY e.created_at DESC) FILTER (WHERE e.stage = 'estimated'))[1] AS agencies
         FROM funnel_events e JOIN companies c ON c.id = e.company_id
        WHERE e.source = 'app' AND e.created_at >= NOW() - make_interval(days => $1)
          AND NOT EXISTS (SELECT 1 FROM funding_applications a WHERE a.source_company_id = e.company_id AND a.status <> 'withdrawn')
          AND NOT EXISTS (SELECT 1 FROM factoring_clients fc WHERE fc.company_id = e.company_id)
        GROUP BY c.id, c.name
        ORDER BY bool_or(e.stage = 'estimated') DESC, MAX(e.created_at) DESC
        LIMIT 50`, [days]),
  ]);
  const s = steps.rows[0] ?? {};
  const n = (k: string) => Number(s[k] ?? 0);
  const side = (p: 'app' | 'web') => ({
    viewed: n(`${p}_viewed`), estimated: n(`${p}_estimated`), started: n(`${p}_started`),
    submitted: n(`${p}_submitted`), approved: n(`${p}_approved`), booked_call: n(`${p}_booked`),
  });
  res.json({ data: { days, app: side('app'), web: side('web'), leads: leads.rows } });
}));
