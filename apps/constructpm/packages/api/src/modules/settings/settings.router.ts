import { Router } from 'express';
import { z } from 'zod';
import { writePool, readPool, createRlsClient, withTransaction } from '../../lib/db.js';
import { asyncHandler, requireRole, validate } from '../../middleware/index.js';

export const settingsRouter = Router();

// Valid roles that can be assigned — owner cannot be assigned via API
const ASSIGNABLE_ROLES = ['admin', 'project_manager', 'field_crew', 'accountant', 'viewer'] as const;
type AssignableRole = typeof ASSIGNABLE_ROLES[number];

// Bounded shape for the company settings blob. This used to be
// z.record(z.unknown()) — any JSON up to the 2 MB body limit, merged straight
// into the JSONB column and echoed back on every GET. Naming the keys keeps a
// wrong client from bloating the row, and keeps the prefixes to a length that
// still fits on an invoice.
const companySettingsSchema = z.object({
  timezone:                z.string().max(64).optional(),
  date_format:             z.string().max(32).optional(),
  currency:                z.string().length(3).optional(),
  default_markup_pct:      z.number().min(0).max(100).optional(),
  default_retainage_pct:   z.number().min(0).max(100).optional(),
  fiscal_year_start_month: z.number().int().min(1).max(12).optional(),
  invoice_prefix:          z.string().max(16).optional(),
  po_prefix:               z.string().max(16).optional(),
  co_prefix:               z.string().max(16).optional(),
  pay_app_prefix:          z.string().max(16).optional(),
  // 'funding': the company came through One Source (set when it is
  // onboarded): One Source branding, and the project tools start off.
  portal_mode:             z.enum(['full', 'funding']).optional(),
  // Jobs, budgets, the project dashboard and reports. Unset = the default
  // for the company (off for One Source clients, on for everyone else).
  project_tools:           z.boolean().optional(),
  // Everyone at the company must use two-step sign-in (set up at next sign-in).
  require_mfa:             z.boolean().optional(),
}).strict();

// GET /api/settings/company
settingsRouter.get(
  '/company',
  asyncHandler(async (req, res) => {
    // Through the RLS client, not the bare pool. companies has FORCE RLS keyed
    // on current_company_id(); without set_config that is NULL, every policy is
    // false, and the query returned zero rows — this endpoint was answering
    // `{ data: undefined }` for every tenant. Fail-closed, so not a leak, but a
    // settings page that cannot load its own company is still broken.
    const db = createRlsClient(readPool, req.auth.companyId);
    const r = await db.query(
      `SELECT id, name, slug, logo_url, address_line1, city, state_code, zip, phone,
              website, license_number, subscription_tier, subscription_status, settings
       FROM companies WHERE id = $1`,
      [req.auth.companyId]
    );
    if (!r.rows[0]) {
      res.status(404).json({ error: 'not_found', message: 'Company not found' });
      return;
    }
    res.json({ data: r.rows[0] });
  })
);

// PATCH /api/settings/company
settingsRouter.patch(
  '/company',
  requireRole('owner', 'admin'),
  validate(
    z.object({
      name: z.string().min(1).max(100).optional(),
      address_line1: z.string().max(200).optional(),
      city: z.string().max(100).optional(),
      state_code: z.string().length(2).optional(),
      zip: z.string().max(10).optional(),
      phone: z.string().max(20).optional(),
      website: z.string().url().max(200).optional().or(z.literal('')),
      license_number: z.string().max(50).optional(),
      settings: companySettingsSchema.optional(),
    })
  ),
  asyncHandler(async (req, res) => {
    const { settings, ...fields } = req.body as Record<string, unknown>;
    const db = createRlsClient(writePool, req.auth.companyId);

    // Requiring two-step sign-in starts with yourself, so turning it on can't
    // lock out the person doing it.
    if ((settings as { require_mfa?: boolean } | undefined)?.require_mfa === true) {
      const me = await readPool.query<{ mfa_enabled: boolean }>(`SELECT mfa_enabled FROM auth_mfa_state($1)`, [req.auth.userId]);
      if (!me.rows[0]?.mfa_enabled) {
        res.status(409).json({ error: 'conflict', code: 'mfa_self_first',
          message: 'Turn on two-step sign-in for yourself first, then require it for everyone.' });
        return;
      }
    }

    const allowed = ['name', 'address_line1', 'city', 'state_code', 'zip', 'phone', 'website', 'license_number'];
    const keys = Object.keys(fields).filter(k => allowed.includes(k));
    const updates: string[] = [];
    const params: unknown[] = [req.auth.companyId];

    for (const k of keys) {
      params.push(fields[k]);
      updates.push(`${k} = $${params.length}`);
    }
    if (settings) {
      params.push(JSON.stringify(settings));
      updates.push(`settings = settings || $${params.length}::jsonb`);
    }
    if (!updates.length) {
      res.status(422).json({ error: 'validation_error', message: 'Nothing to update' });
      return;
    }

    const r = await db.query(
      `UPDATE companies SET ${updates.join(', ')}, updated_at = NOW() WHERE id = $1 RETURNING
       id, name, slug, address_line1, city, state_code, zip, phone, website, license_number, settings`,
      params
    );
    res.json({ data: r.rows[0] });
  })
);

// GET/PATCH /api/settings/email — the signed-in person's own email choices.
settingsRouter.get(
  '/email',
  asyncHandler(async (req, res) => {
    const db = createRlsClient(readPool, req.auth.companyId);
    const r = await db.query(`SELECT summary_emails, funding_emails FROM users WHERE id = $1`, [req.auth.userId]);
    res.json({ data: r.rows[0] });
  })
);
const emailPrefsSchema = z.object({
  summary_emails: z.enum(['monthly', 'weekly', 'off']).optional(),
  funding_emails: z.boolean().optional(),
}).strict();
settingsRouter.patch(
  '/email',
  validate(emailPrefsSchema),
  asyncHandler(async (req, res) => {
    const b = req.body as z.infer<typeof emailPrefsSchema>;
    const db = createRlsClient(writePool, req.auth.companyId);
    const r = await db.query(
      `UPDATE users SET summary_emails = COALESCE($2, summary_emails), funding_emails = COALESCE($3, funding_emails)
        WHERE id = $1 RETURNING summary_emails, funding_emails`,
      [req.auth.userId, b.summary_emails ?? null, b.funding_emails ?? null]);
    res.json({ data: r.rows[0] });
  })
);

// GET /api/settings/setup-status — what the dashboard's getting-started list checks off.
settingsRouter.get(
  '/setup-status',
  asyncHandler(async (req, res) => {
    const db = createRlsClient(readPool, req.auth.companyId);
    const r = await db.query<{ company_details: boolean; invoices: number; paid_with_dates: number; open_invoices: number; agencies: number }>(
      `SELECT (SELECT COALESCE(NULLIF(trim(address_line1), ''), NULLIF(trim(phone), '')) IS NOT NULL
                 FROM companies WHERE id = $1)                                               AS company_details,
              (SELECT COUNT(*)::int FROM invoices WHERE deleted_at IS NULL AND status <> 'void') AS invoices,
              (SELECT COUNT(DISTINCT p.invoice_id)::int FROM invoice_payments p
                 JOIN invoices i ON i.id = p.invoice_id
                WHERE i.deleted_at IS NULL AND i.status = 'paid')                            AS paid_with_dates,
              (SELECT COUNT(*)::int FROM invoices
                WHERE deleted_at IS NULL AND status IN ('sent','viewed','approved','partially_paid','overdue')) AS open_invoices,
              (SELECT COUNT(*)::int FROM contacts WHERE deleted_at IS NULL)                  AS agencies`,
      [req.auth.companyId]);
    res.json({ data: r.rows[0] });
  })
);

// GET /api/settings/users
settingsRouter.get(
  '/users',
  requireRole('owner', 'admin'),
  asyncHandler(async (req, res) => {
    const db = createRlsClient(readPool, req.auth.companyId);
    const r = await db.query(
      `SELECT id, email, first_name, last_name, role, job_title, is_active, last_login_at
       FROM users
       WHERE company_id = $1 AND deleted_at IS NULL
       ORDER BY first_name, last_name`,
      [req.auth.companyId]
    );
    res.json({ data: r.rows });
  })
);

// PATCH /api/settings/users/:id/role
settingsRouter.patch(
  '/users/:id/role',
  requireRole('owner', 'admin'),
  validate(z.object({ role: z.enum(ASSIGNABLE_ROLES) })),
  asyncHandler(async (req, res) => {
    const { role } = req.body as { role: AssignableRole };

    // SECURITY: Only owners can assign the admin role
    if (role === 'admin' && req.auth.role !== 'owner') {
      res.status(403).json({ error: 'forbidden', message: 'Only owners can assign the admin role' });
      return;
    }

    // SECURITY: Cannot modify your own role
    if (req.params['id'] === req.auth.userId) {
      res.status(422).json({ error: 'validation_error', message: 'Cannot change your own role' });
      return;
    }

    const db = createRlsClient(writePool, req.auth.companyId);
    const r = await db.query(
      `UPDATE users
       SET role = $2, updated_at = NOW()
       WHERE id = $1 AND company_id = $3 AND deleted_at IS NULL
       RETURNING id, email, first_name, last_name, role`,
      [req.params['id'], role, req.auth.companyId]
    );
    if (!r.rows[0]) {
      res.status(404).json({ error: 'not_found', message: 'User not found' });
      return;
    }
    res.json({ data: r.rows[0] });
  })
);

// PATCH /api/settings/users/:id/deactivate
settingsRouter.patch(
  '/users/:id/deactivate',
  requireRole('owner', 'admin'),
  asyncHandler(async (req, res) => {
    if (req.params['id'] === req.auth.userId) {
      res.status(422).json({ error: 'validation_error', message: 'Cannot deactivate your own account' });
      return;
    }
    // Deactivation must end the session, not just the next login. The refresh
    // path also refuses inactive users at the database (V009), so this revoke is
    // the belt to that brace: it closes every open session immediately rather
    // than on the user's next refresh, and it does so in the same transaction as
    // the flag flip so the two cannot disagree.
    const r = await withTransaction(req.auth.companyId, async (c) => {
      const u = await c.query(
        `UPDATE users SET is_active = false, updated_at = NOW()
         WHERE id = $1 AND company_id = $2
         RETURNING id, email, is_active`,
        [req.params['id'], req.auth.companyId]
      );
      if (u.rows[0]) {
        await c.query(
          `UPDATE refresh_tokens SET is_revoked = true WHERE user_id = $1 AND is_revoked = false`,
          [req.params['id']]
        );
      }
      return u;
    });
    if (!r.rows[0]) {
      res.status(404).json({ error: 'not_found', message: 'User not found' });
      return;
    }
    res.json({ data: r.rows[0] });
  })
);
