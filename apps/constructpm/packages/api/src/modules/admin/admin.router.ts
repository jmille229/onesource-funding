import { Router } from 'express';
import { z } from 'zod';
import argon2 from 'argon2';
import { adminPool, withAdminTransaction, audit } from '../../lib/admin-db.js';
import { signPlatformToken, signMfaChallenge, verifyMfaChallenge } from '../../lib/jwt.js';
import { decryptSecret, encryptSecret, secretsConfigured } from '../../lib/secrets.js';
import {
  newTotpSecret, otpauthUri, verifyTotp, newRecoveryCodes, hashRecoveryCode, looksLikeRecoveryCode,
} from '../../lib/mfa.js';
import { buildUpdateSet } from '../../lib/sql.js';
import { isPlaceholderInvoiceNumber } from '../factoring/underwriting.js';
import { scoreRequest } from '../factoring/underwriting.service.js';
import { parseDelimited, toAdvancePayload } from './import-map.js';
import { planImport, type PlanItem } from './import-plan.js';
import { parsePagination } from '../../lib/pagination.js';
import { deliverAttachment, uploadEncryption } from '../../lib/storage.js';
import { env } from '../../lib/env.js';
import { sendTestEmail } from '../../lib/mailer.js';
import { emailStatus, googleMailAdminRouter } from './google-mail.js';
import { monitoringEnabled } from '../../lib/monitoring.js';
import { scanningEnabled, clamdPing } from '../../lib/scanner.js';
import { applicationsAdminRouter } from './applications.admin.js';
import { clientsAdminRouter } from './clients.admin.js';
import { funnelAdminRouter } from './funnel.admin.js';
import { APPROVAL_DOC_TYPES } from '@constructpm/shared';
import {
  asyncHandler, validate, authenticatePlatform, authRateLimit, consumeMfaAttempt, operatorRateLimit, logger, refreshRateLimit,
} from '../../middleware/index.js';

export const adminRouter = Router();

// Same parameters as tenant auth (see auth.router.ts) so operator credentials
// are no weaker than a contractor's.
const ARGON2_OPTS: argon2.Options & { raw?: false } = {
  type: argon2.argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1,
};

function pool() {
  if (!adminPool) throw Object.assign(new Error('admin not configured'), { status: 503 });
  return adminPool;
}

// ─── Operator login ───────────────────────────────────────────────────────────
// Rate limited by IP like tenant login. Same timing-safe shape: hash even on a
// miss so a missing account is indistinguishable from a wrong password.
adminRouter.post(
  '/auth/login',
  authRateLimit,
  validate(z.object({ email: z.string().email(), password: z.string().min(1).max(1024) })),
  asyncHandler(async (req, res) => {
    const { email, password } = req.body as { email: string; password: string };

    const r = await pool().query<{ id: string; email: string; password_hash: string; is_active: boolean; mfa_enabled: boolean }>(
      `SELECT id, email, password_hash, is_active, mfa_enabled FROM platform_users WHERE LOWER(email) = LOWER($1)`,
      [email]);
    const user = r.rows[0];

    let valid = false;
    if (user?.password_hash?.startsWith('$argon2')) {
      valid = await argon2.verify(user.password_hash, password, ARGON2_OPTS);
    } else {
      await argon2.hash(password, ARGON2_OPTS).catch(() => {});
    }

    if (!user || !valid || !user.is_active) {
      res.status(401).json({ error: 'invalid_credentials', message: 'Invalid email or password' });
      return;
    }

    // The password alone never opens the console: a code from an authenticator
    // app is always the second step, and the first sign-in sets it up.
    const purpose = user.mfa_enabled ? 'verify' : 'setup';
    res.json({
      data: {
        [user.mfa_enabled ? 'mfa_required' : 'mfa_setup_required']: true,
        challenge: signMfaChallenge({ sub: user.id, kind: 'operator', purpose }),
      },
    });
  })
);

// ─── Operator two-step sign-in ────────────────────────────────────────────────
const opFail = (status: number, message: string, code?: string) => Object.assign(new Error(message), { status, code });
const opChallenge = z.object({ challenge: z.string().min(20).max(2000) });
const opCode = opChallenge.extend({ code: z.string().trim().min(6).max(20) });

function readOpChallenge(token: string, purpose: 'verify' | 'setup') {
  try {
    const c = verifyMfaChallenge(token, 'operator');
    if (c.purpose !== purpose) throw new Error('wrong purpose');
    return c;
  } catch {
    throw opFail(401, 'That sign-in took too long. Sign in again.', 'invalid_challenge');
  }
}

async function operatorSession(userId: string) {
  const r = await pool().query<{ id: string; email: string }>(
    `UPDATE platform_users SET last_login_at = NOW() WHERE id = $1 AND is_active RETURNING id, email`, [userId]);
  const u = r.rows[0];
  if (!u) throw opFail(401, 'Sign in again.', 'invalid_challenge');
  return {
    access_token: signPlatformToken({ userId: u.id, email: u.email }),
    token_type: 'Bearer', expires_in: 3600, user: { id: u.id, email: u.email },
  };
}

adminRouter.post('/auth/mfa/verify', refreshRateLimit, validate(opCode), asyncHandler(async (req, res) => {
  const b = req.body as z.infer<typeof opCode>;
  const c = readOpChallenge(b.challenge, 'verify');
  if (!(await consumeMfaAttempt(`op:${c.sub}`))) throw opFail(429, 'Too many tries. Wait a few minutes and try again.');
  const u = (await pool().query<{ mfa_secret: string | null; mfa_enabled: boolean }>(
    `SELECT mfa_secret, mfa_enabled FROM platform_users WHERE id = $1 AND is_active`, [c.sub])).rows[0];
  if (!u?.mfa_enabled) throw opFail(401, 'Sign in again.', 'invalid_challenge');
  let ok = false;
  if (looksLikeRecoveryCode(b.code)) {
    const r = await pool().query(
      `UPDATE platform_mfa_recovery_codes SET used_at = NOW()
        WHERE id = (SELECT id FROM platform_mfa_recovery_codes
                     WHERE platform_user_id = $1 AND code_hash = $2 AND used_at IS NULL LIMIT 1)`,
      [c.sub, hashRecoveryCode(b.code)]);
    ok = (r.rowCount ?? 0) > 0;
  } else if (u.mfa_secret) {
    const step = verifyTotp(decryptSecret(u.mfa_secret), b.code);
    if (step !== null) {
      const r = await pool().query(
        `UPDATE platform_users SET mfa_last_step = $2 WHERE id = $1 AND mfa_last_step < $2`, [c.sub, step]);
      ok = (r.rowCount ?? 0) > 0;
    }
  }
  if (!ok) throw opFail(401, 'That code didn’t work. Check your authenticator app and try again.', 'invalid_code');
  res.json({ data: await operatorSession(c.sub) });
}));

adminRouter.post('/auth/mfa/setup/start', refreshRateLimit, validate(opChallenge), asyncHandler(async (req, res) => {
  if (!secretsConfigured) throw opFail(503, 'Set APPLICATION_DATA_KEY on the server to enable two-step sign-in.');
  const c = readOpChallenge((req.body as { challenge: string }).challenge, 'setup');
  const secret = newTotpSecret();
  const r = await pool().query<{ email: string }>(
    `UPDATE platform_users SET mfa_secret = $2 WHERE id = $1 AND NOT mfa_enabled AND is_active RETURNING email`,
    [c.sub, encryptSecret(secret)]);
  if (!r.rows[0]) throw opFail(409, 'Two-step sign-in is already set up. Sign in again.', 'already_enabled');
  res.json({ data: { secret, otpauth_uri: otpauthUri(secret, r.rows[0].email, 'One Source console') } });
}));

adminRouter.post('/auth/mfa/setup/finish', refreshRateLimit, validate(opCode), asyncHandler(async (req, res) => {
  const b = req.body as z.infer<typeof opCode>;
  const c = readOpChallenge(b.challenge, 'setup');
  if (!(await consumeMfaAttempt(`op:${c.sub}`))) throw opFail(429, 'Too many tries. Wait a few minutes and try again.');
  const u = (await pool().query<{ mfa_secret: string | null }>(
    `SELECT mfa_secret FROM platform_users WHERE id = $1 AND NOT mfa_enabled AND is_active`, [c.sub])).rows[0];
  if (!u?.mfa_secret) throw opFail(409, 'Start setting up two-step sign-in again.', 'no_pending_setup');
  const step = verifyTotp(decryptSecret(u.mfa_secret), b.code);
  if (step === null) throw opFail(401, 'That code didn’t work. Check the time on your phone and try again.', 'invalid_code');
  const codes = newRecoveryCodes();
  await withAdminTransaction(async (t) => {
    await t.query(`UPDATE platform_users SET mfa_enabled = TRUE, mfa_last_step = $2 WHERE id = $1`, [c.sub, step]);
    await t.query(`DELETE FROM platform_mfa_recovery_codes WHERE platform_user_id = $1`, [c.sub]);
    await t.query(`INSERT INTO platform_mfa_recovery_codes (platform_user_id, code_hash) SELECT $1, unnest($2::text[])`,
      [c.sub, codes.map(hashRecoveryCode)]);
  });
  logger.info({ operator: c.sub }, 'Operator two-step sign-in turned on');
  res.json({ data: { ...(await operatorSession(c.sub)), recovery_codes: codes } });
}));

// Everything below requires an operator token, and is rate limited per operator.
adminRouter.use(authenticatePlatform, operatorRateLimit);

// ─── System status ────────────────────────────────────────────────────────────
// What's switched on in this deployment, so a missing setting is visible in
// the console rather than discovered when an email never arrives.
adminRouter.get('/system', asyncHandler(async (_req, res) => {
  let storageHost = env.S3_ENDPOINT;
  try { storageHost = new URL(env.S3_ENDPOINT).host; } catch { /* keep as is */ }
  res.json({
    data: {
      email: await emailStatus(),
      error_tracking: monitoringEnabled,
      malware_scanning: { configured: scanningEnabled, reachable: scanningEnabled ? await clamdPing() : false },
      encryption_key: secretsConfigured,
      storage: { host: storageHost, local_minio: /(^|\/\/)minio(:|$)/.test(env.S3_ENDPOINT) || storageHost.startsWith('minio'),
                 encrypt_at_rest: uploadEncryption() === 'AES256' },
      business_time_zone: env.BUSINESS_TZ,
      release: env.APP_RELEASE ?? null,
    },
  });
}));

adminRouter.post('/system/test-email', asyncHandler(async (req, res) => {
  const via = await sendTestEmail(req.platform.email);
  res.json({ data: { sent_to: req.platform.email, via } });
}));

// Connecting the Google mailbox the app sends from.
adminRouter.use(googleMailAdminRouter);

// Funding applications (apply.os-funding.com) and their requirements.
adminRouter.use(applicationsAdminRouter);
adminRouter.use(clientsAdminRouter);
// Contact card, "fees from", and the funnel into funding.
adminRouter.use(funnelAdminRouter);

adminRouter.get('/me', asyncHandler(async (req, res) => {
  res.json({ data: req.platform });
}));

// ─── Clients ──────────────────────────────────────────────────────────────────
adminRouter.get('/clients', asyncHandler(async (_req, res) => {
  const r = await pool().query(`
    SELECT fc.id, fc.company_id, fc.status, fc.credit_limit, fc.onboarded_on,
           fc.default_fee_schedule_id, c.name AS company_name,
           fc.tax_lien_personal, fc.tax_lien_business, fc.judgement, fc.lawsuit,
           fc.existing_ucc, fc.ucc_is_prior_factor, fc.personal_guarantee,
           fc.uses_subs, fc.does_progress_billing, fc.negative_list, fc.negative_list_reason,
           fc.notes, fs.name AS fee_schedule_name, fs.advance_rate_pct,
           -- The fund form's default for "Name" on a client's first advance.
           (SELECT NULLIF(trim(concat_ws(' ', o.first_name, o.last_name)), '')
              FROM admin_client_logins(fc.company_id) o WHERE o.role = 'owner' LIMIT 1) AS owner_name,
           -- Who can sign in: how many logins, and how many haven't set a password.
           MAX(l.total) AS login_count, MAX(l.pending) AS login_pending,
           COALESCE(SUM(fi.advance_amount) FILTER (WHERE fi.status='advanced'),0) AS advanced_outstanding,
           COUNT(fi.id) FILTER (WHERE fi.status='advanced') AS outstanding_count,
           -- The two counts the graduated limit is built from, so the console can
           -- show why a client's ceiling is what it is.
           COUNT(fi.id) FILTER (
             WHERE fi.status IN ('collected','closed')
               AND COALESCE(fi.collected_on, fi.closed_on) - fi.advanced_on <= p.on_time_days) AS settled_on_time,
           COUNT(fi.id) FILTER (
             WHERE fi.status IN ('collected','closed')
               AND COALESCE(fi.collected_on, fi.closed_on) - fi.advanced_on > p.on_time_days) AS settled_late
      FROM factoring_clients fc
      JOIN companies c ON c.id = fc.company_id
      LEFT JOIN fee_schedules fs ON fs.id = fc.default_fee_schedule_id
      LEFT JOIN LATERAL (
        SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE pending) AS pending
          FROM admin_client_logins(fc.company_id)) l ON true
      CROSS JOIN LATERAL (
        SELECT on_time_days FROM underwriting_policy ORDER BY version DESC LIMIT 1) p
      LEFT JOIN factored_invoices fi ON fi.factoring_client_id = fc.id
     GROUP BY fc.id, c.name, fs.name, fs.advance_rate_pct, p.on_time_days
     ORDER BY c.name`);
  res.json({ data: r.rows });
}));

adminRouter.post(
  '/clients',
  validate(z.object({
    company_id: z.string().uuid(),
    status: z.enum(['prospect', 'active', 'suspended', 'closed']).default('prospect'),
    default_fee_schedule_id: z.string().uuid().nullable().optional(),
    credit_limit: z.number().nonnegative().nullable().optional(),
    onboarded_on: z.string().nullable().optional(),
  })),
  asyncHandler(async (req, res) => {
    const b = req.body as Record<string, unknown>;
    const row = await withAdminTransaction(async (c) => {
      const r = await c.query(
        `INSERT INTO factoring_clients (company_id,status,default_fee_schedule_id,credit_limit,onboarded_on)
         VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (company_id) DO UPDATE SET
           status=EXCLUDED.status,
           default_fee_schedule_id=EXCLUDED.default_fee_schedule_id,
           credit_limit=EXCLUDED.credit_limit,
           onboarded_on=EXCLUDED.onboarded_on,
           updated_at=NOW()
         RETURNING *`,
        [b['company_id'], b['status'], b['default_fee_schedule_id'] ?? null,
         b['credit_limit'] ?? null, b['onboarded_on'] ?? null]);
      await audit(c, {
        platformUserId: req.platform.userId, action: 'upsert', entityType: 'factoring_client',
        entityId: r.rows[0]!['id'], companyId: String(b['company_id']), after: r.rows[0], ip: req.ip ?? null,
      });
      return r.rows[0];
    });
    res.status(201).json({ data: row });
  })
);

// ─── Fee schedules ────────────────────────────────────────────────────────────
adminRouter.get('/fee-schedules', asyncHandler(async (_req, res) => {
  const r = await pool().query(`
    SELECT fs.*,
           COALESCE(json_agg(json_build_object('from_day',t.from_day,'to_day',t.to_day,'fee_pct',t.fee_pct)
                    ORDER BY t.from_day) FILTER (WHERE t.id IS NOT NULL), '[]') AS tiers
      FROM fee_schedules fs
      LEFT JOIN fee_schedule_tiers t ON t.fee_schedule_id = fs.id
     GROUP BY fs.id ORDER BY fs.name`);
  res.json({ data: r.rows });
}));

adminRouter.post(
  '/fee-schedules',
  validate(z.object({
    name: z.string().min(1).max(120),
    description: z.string().nullable().optional(),
    tier_mode: z.enum(['step', 'cumulative']).default('step'),
    advance_rate_pct: z.number().positive().max(100),
    recourse_days: z.number().int().positive(),
    is_template: z.boolean().default(true),
    tiers: z.array(z.object({
      from_day: z.number().int().nonnegative(),
      to_day: z.number().int().nonnegative().nullable(),
      fee_pct: z.number().nonnegative(),
    })).min(1),
  })),
  asyncHandler(async (req, res) => {
    const b = req.body as Record<string, unknown>;
    const tiers = b['tiers'] as { from_day: number; to_day: number | null; fee_pct: number }[];
    const row = await withAdminTransaction(async (c) => {
      const r = await c.query(
        `INSERT INTO fee_schedules (name,description,tier_mode,advance_rate_pct,recourse_days,is_template)
         VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
        [b['name'], b['description'] ?? null, b['tier_mode'], b['advance_rate_pct'],
         b['recourse_days'], b['is_template']]);
      for (const t of tiers) {
        await c.query(
          `INSERT INTO fee_schedule_tiers (fee_schedule_id,from_day,to_day,fee_pct) VALUES ($1,$2,$3,$4)`,
          [r.rows[0]!['id'], t.from_day, t.to_day, t.fee_pct]);
      }
      await audit(c, {
        platformUserId: req.platform.userId, action: 'create', entityType: 'fee_schedule',
        entityId: r.rows[0]!['id'], after: { ...r.rows[0], tiers }, ip: req.ip ?? null,
      });
      return r.rows[0];
    });
    res.status(201).json({ data: row });
  })
);

// ─── Debtors and concentration ────────────────────────────────────────────────
adminRouter.get('/debtors', asyncHandler(async (_req, res) => {
  const r = await pool().query(`
    SELECT d.id, d.legal_name, d.credit_limit, d.risk_grade,
           d.portal_visibility, d.invoice_confirmation, d.ach_change,
           d.staff_communication, d.verification_notes,
           d.approval_evidence, d.approval_instructions,
           COALESCE(SUM(fi.advance_amount) FILTER (WHERE fi.status='advanced'),0) AS exposure,
           COUNT(DISTINCT fi.company_id) FILTER (WHERE fi.status='advanced')      AS client_count,
           COUNT(fi.id) FILTER (WHERE fi.status='advanced')                       AS invoice_count,
           -- How this agency actually pays, which is what duration is priced on.
           COUNT(fi.id) FILTER (WHERE fi.status IN ('collected','closed'))         AS settled_count,
           PERCENTILE_CONT(0.5) WITHIN GROUP (
             ORDER BY COALESCE(fi.collected_on, fi.closed_on) - fi.advanced_on)
             FILTER (WHERE fi.status IN ('collected','closed'))                    AS median_dso,
           -- How old the open book against this agency is right now. Read next to
           -- median_dso, this is the slowdown: an agency that normally settles in
           -- 32 days carrying 130-day-old paper is the signal worth acting on.
           PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY CURRENT_DATE - fi.advanced_on)
             FILTER (WHERE fi.status IN ('pending','advanced') AND fi.advanced_on IS NOT NULL)
                                                                                   AS median_open_age,
           (
             COUNT(*) FILTER (WHERE fi.status IN ('pending','advanced')) >= 3
             AND COUNT(DISTINCT fi.company_id) FILTER (WHERE fi.status IN ('pending','advanced')) >= 2
             AND PERCENTILE_CONT(0.5) WITHIN GROUP (
                   ORDER BY COALESCE(fi.collected_on, fi.closed_on) - fi.advanced_on)
                   FILTER (WHERE fi.status IN ('collected','closed')) IS NOT NULL
             AND PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY CURRENT_DATE - fi.advanced_on)
                   FILTER (WHERE fi.status IN ('pending','advanced') AND fi.advanced_on IS NOT NULL)
                 > GREATEST(
                     PERCENTILE_CONT(0.5) WITHIN GROUP (
                       ORDER BY COALESCE(fi.collected_on, fi.closed_on) - fi.advanced_on)
                       FILTER (WHERE fi.status IN ('collected','closed')) * 1.5,
                     PERCENTILE_CONT(0.5) WITHIN GROUP (
                       ORDER BY COALESCE(fi.collected_on, fi.closed_on) - fi.advanced_on)
                       FILTER (WHERE fi.status IN ('collected','closed')) + 15)
           )                                                                       AS in_slowdown
      FROM factoring_debtors d
      LEFT JOIN factored_invoices fi ON fi.debtor_id = d.id
     GROUP BY d.id ORDER BY exposure DESC`);
  res.json({ data: r.rows });
}));

adminRouter.post(
  '/debtors',
  validate(z.object({
    legal_name: z.string().min(1).max(200),
    dba: z.string().nullable().optional(),
    credit_limit: z.number().nonnegative().nullable().optional(),
    risk_grade: z.string().max(20).nullable().optional(),
  })),
  asyncHandler(async (req, res) => {
    const b = req.body as Record<string, unknown>;
    const row = await withAdminTransaction(async (c) => {
      const r = await c.query(
        `INSERT INTO factoring_debtors (legal_name,dba,credit_limit,risk_grade)
         VALUES ($1,$2,$3,$4) RETURNING *`,
        [b['legal_name'], b['dba'] ?? null, b['credit_limit'] ?? null, b['risk_grade'] ?? null]);
      await audit(c, {
        platformUserId: req.platform.userId, action: 'create', entityType: 'factoring_debtor',
        entityId: r.rows[0]!['id'], after: r.rows[0], ip: req.ip ?? null,
      });
      return r.rows[0];
    });
    res.status(201).json({ data: row });
  })
);

/**
 * What proof of approval One Source accepts for this agency, and what the
 * client is told to upload. The client app reads this (and nothing else about
 * the debtor) when an invoice to this agency is marked approved or funded.
 */
adminRouter.patch(
  '/debtors/:id/approval-requirement',
  validate(z.object({
    approval_evidence: z.array(z.enum(APPROVAL_DOC_TYPES)).min(1),
    approval_instructions: z.string().trim().max(1000).nullable().optional(),
  })),
  asyncHandler(async (req, res) => {
    const b = req.body as { approval_evidence: string[]; approval_instructions?: string | null };
    const row = await withAdminTransaction(async (c) => {
      const before = await c.query(
        `SELECT approval_evidence, approval_instructions FROM factoring_debtors WHERE id = $1`,
        [req.params['id']]);
      if (!before.rows[0]) throw Object.assign(new Error('Debtor not found'), { status: 404 });
      const r = await c.query(
        `UPDATE factoring_debtors
            SET approval_evidence = $2, approval_instructions = $3, updated_at = NOW()
          WHERE id = $1
          RETURNING id, legal_name, approval_evidence, approval_instructions`,
        [req.params['id'], [...new Set(b.approval_evidence)], b.approval_instructions || null]);
      await audit(c, {
        platformUserId: req.platform.userId, action: 'update_approval_requirement',
        entityType: 'factoring_debtor', entityId: String(req.params['id']),
        before: before.rows[0], after: r.rows[0], ip: req.ip ?? null,
      });
      return r.rows[0];
    });
    res.json({ data: row });
  })
);

// ─── Advances ─────────────────────────────────────────────────────────────────
const FACTORED_STATUSES = ['pending', 'advanced', 'collected', 'closed', 'charged_back'] as const;

adminRouter.get('/invoices', asyncHandler(async (req, res) => {
  const { company_id, status } = req.query as Record<string, string>;
  const params: unknown[] = [];
  const conds: string[] = [];
  if (company_id) { params.push(company_id); conds.push(`fi.company_id = $${params.length}`); }
  if (status) {
    // Validate before the enum cast: an unknown value used to fail inside
    // Postgres and come back as a 500 rather than a 422.
    if (!(FACTORED_STATUSES as readonly string[]).includes(status)) {
      res.status(422).json({ error: 'validation_error', message: 'Unknown advance status' });
      return;
    }
    params.push(status); conds.push(`fi.status = $${params.length}::factored_invoice_status`);
  }
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  // The operator's whole-book view is the feature, so the default is large
  // (the imported portfolio is ~370 rows today); the cap is a safety net.
  params.push(parsePagination(req.query, { defaultPerPage: 1000, maxPerPage: 5000 }).limit);
  const r = await pool().query(`
    SELECT fi.*, c.name AS company_name,
           -- The job or contract it was funded against (V015: number and name only).
           j.job_number, j.name AS job_name,
           -- What the agency actually paid, and the check number or reference
           -- recorded with it (imports store "Check #1234").
           pay.amount AS amount_received, pay.memo AS payment_memo,
           -- The reserve paid back to the client, net of fees, when it closed.
           rel.amount AS reserve_released,
           -- The client said the agency paid them directly (V012). Money owed to
           -- One Source sitting in the client's account — worth seeing at once.
           EXISTS (SELECT 1 FROM factoring_events fe
                    WHERE fe.factored_invoice_id = fi.id
                      AND fe.event_type = 'direct_payment_reported') AS direct_payment_reported,
           (COALESCE(fi.collected_on, CURRENT_DATE) - fi.advanced_on) AS days_outstanding,
           (fi.advanced_on + fi.recourse_days) AS recourse_on,
           COALESCE(factoring_accrued_fee(fi.id),0) AS accrued_fee,
           -- V016: what the reserve release will be (or would be today), and
           -- what the client owes if fees and a short payment exceed the reserve.
           factoring_shortfall(fi.id) AS shortfall,
           factoring_net_reserve(fi.id) AS net_reserve,
           factoring_client_owes(fi.id) AS client_owes
      FROM factored_invoices fi
      JOIN companies c ON c.id = fi.company_id
      LEFT JOIN jobs j ON j.id = fi.job_id
      LEFT JOIN LATERAL (
        SELECT SUM(fe.amount) AS amount, string_agg(fe.memo, '; ' ORDER BY fe.occurred_on) AS memo
          FROM factoring_events fe
         WHERE fe.factored_invoice_id = fi.id AND fe.event_type = 'payment_received') pay ON true
      LEFT JOIN LATERAL (
        SELECT SUM(fe.amount) AS amount
          FROM factoring_events fe
         WHERE fe.factored_invoice_id = fi.id AND fe.event_type = 'reserve_release') rel ON true
      ${where}
     ORDER BY fi.advanced_on DESC NULLS FIRST
     LIMIT $${params.length}`, params);
  res.json({ data: r.rows });
}));

/**
 * A free-text detail from the Advance Book (V023): trimmed, and blank means
 * none. Left out entirely (undefined) is different from blank (null) — see
 * fundInvoice.
 */
const advanceDetail = (max: number) => z.string().trim().max(max).nullable().optional()
  .transform((v) => (v === undefined ? undefined : v || null));

const fundSchema = z.object({
  company_id: z.string().uuid(),
  debtor_id: z.string().uuid(),
  // Optional. When absent the factored_invoices UUID id identifies the row
  // in every UI and receipt (see shared.factoredInvoiceRef). A supplied
  // placeholder like "-" or "N/A" is still refused by the underwriting engine
  // — the two cases are treated differently on purpose.
  invoice_number: z.string().trim().max(60).nullable().optional(),
  face_amount: z.number().positive(),
  // What was actually advanced ("Total Advanced"). Optional: without it the
  // schedule's advance rate sets it, as before.
  advance_amount: z.number().positive().nullable().optional(),
  advanced_on: z.string(),
  invoice_due_on: z.string().nullable().optional(),
  contact_name: advanceDetail(200),
  sales_person: advanceDetail(100),
  project: advanceDetail(300),
  // Optional override; otherwise the client's default schedule applies.
  fee_schedule_id: z.string().uuid().nullable().optional(),
  invoice_id: z.string().uuid().nullable().optional(),
  job_id: z.string().uuid().nullable().optional(),
  notes: z.string().nullable().optional(),
});

/**
 * Funds an invoice. The advance/reserve split comes from the schedule's
 * advance rate unless the operator says what was actually advanced, and the
 * rate (the effective one, when overridden) and recourse period are
 * snapshotted onto the row — editing a schedule later must not rewrite the
 * economics of money already advanced. Fees are on the invoice amount, so an
 * overridden advance changes the split, not the fees.
 *
 * Name and Sales person left out (undefined) carry over from the client's
 * most recent advance that has them — a request approved from the queue gets
 * the client's usual contact and salesperson. Blank (null) means none.
 */
async function fundInvoice(
  c: import('pg').PoolClient,
  b: z.infer<typeof fundSchema>,
  platformUserId: string,
  ip: string | null
) {
  const client = await c.query<{ id: string; default_fee_schedule_id: string | null }>(
    `SELECT id, default_fee_schedule_id FROM factoring_clients WHERE company_id = $1`,
    [b.company_id]);
  if (!client.rows[0]) {
    throw Object.assign(new Error('company is not a factoring client'), { status: 422 });
  }

  const scheduleId = b.fee_schedule_id ?? client.rows[0].default_fee_schedule_id;
  if (!scheduleId) {
    throw Object.assign(new Error('no fee schedule for this client'), { status: 422 });
  }

  const sched = await c.query<{ advance_rate_pct: string; recourse_days: number; retired_at: string | null }>(
    `SELECT advance_rate_pct, recourse_days, retired_at FROM fee_schedules WHERE id = $1`, [scheduleId]);
  if (!sched.rows[0]) throw Object.assign(new Error('fee schedule not found'), { status: 422 });
  if (sched.rows[0].retired_at) {
    throw Object.assign(new Error('fee schedule is retired'), { status: 422 });
  }

  const debtor = await c.query<{ legal_name: string }>(
    `SELECT legal_name FROM factoring_debtors WHERE id = $1`, [b.debtor_id]);
  if (!debtor.rows[0]) throw Object.assign(new Error('debtor not found'), { status: 422 });

  let rate = Number(sched.rows[0].advance_rate_pct);
  let advance = Math.round(b.face_amount * rate) / 100;
  if (b.advance_amount !== null && b.advance_amount !== undefined) {
    advance = Math.round(b.advance_amount * 100) / 100;
    if (advance > b.face_amount) {
      throw Object.assign(new Error('The amount advanced can’t be more than the invoice'), { status: 422 });
    }
    rate = Math.round((advance / b.face_amount) * 1_000_000) / 10_000;   // NUMERIC(7,4)
  }
  const reserve = Math.round((b.face_amount - advance) * 100) / 100;

  let contactName = b.contact_name;
  let salesPerson = b.sales_person;
  if (contactName === undefined || salesPerson === undefined) {
    const last = await c.query<{ contact_name: string | null; sales_person: string | null }>(
      `SELECT (SELECT contact_name FROM factored_invoices WHERE company_id = $1 AND contact_name IS NOT NULL
                ORDER BY advanced_on DESC NULLS LAST, created_at DESC LIMIT 1) AS contact_name,
              (SELECT sales_person FROM factored_invoices WHERE company_id = $1 AND sales_person IS NOT NULL
                ORDER BY advanced_on DESC NULLS LAST, created_at DESC LIMIT 1) AS sales_person`,
      [b.company_id]);
    if (contactName === undefined) contactName = last.rows[0]?.contact_name ?? null;
    if (salesPerson === undefined) salesPerson = last.rows[0]?.sales_person ?? null;
  }

  const r = await c.query(
    `INSERT INTO factored_invoices
       (company_id,factoring_client_id,debtor_id,debtor_name,invoice_id,job_id,invoice_number,
        face_amount,fee_schedule_id,advance_rate_pct,recourse_days,advance_amount,reserve_amount,
        status,advanced_on,invoice_due_on,notes,contact_name,sales_person,project)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'advanced',$14,$15,$16,$17,$18,$19)
     RETURNING *`,
    [b.company_id, client.rows[0].id, b.debtor_id, debtor.rows[0].legal_name,
     b.invoice_id ?? null, b.job_id ?? null, b.invoice_number ?? null, b.face_amount, scheduleId,
     rate, sched.rows[0].recourse_days, advance, reserve, b.advanced_on, b.invoice_due_on ?? null,
     b.notes ?? null, contactName ?? null, salesPerson ?? null, b.project ?? null]);

  await c.query(
    `INSERT INTO factoring_events (company_id,factored_invoice_id,event_type,amount,occurred_on,memo)
     VALUES ($1,$2,'advance',$3,$4,'Advance funded')`,
    [b.company_id, r.rows[0]!['id'], advance, b.advanced_on]);

  await audit(c, {
    platformUserId, action: 'fund', entityType: 'factored_invoice',
    entityId: r.rows[0]!['id'], companyId: b.company_id, after: r.rows[0], ip,
  });

  return r.rows[0];
}

adminRouter.post('/invoices', validate(fundSchema), asyncHandler(async (req, res) => {
  const row = await withAdminTransaction((c) =>
    fundInvoice(c, req.body as z.infer<typeof fundSchema>, req.platform.userId, req.ip ?? null));
  res.status(201).json({ data: row });
}));

/** Name, Sales person and Project on an advance (V023): descriptive, so editable at any status. */
adminRouter.patch(
  '/invoices/:id/details',
  validate(z.object({
    contact_name: advanceDetail(200),
    sales_person: advanceDetail(100),
    project: advanceDetail(300),
  })),
  asyncHandler(async (req, res) => {
    const set = buildUpdateSet(req.body as Record<string, unknown>, ['contact_name', 'sales_person', 'project']);
    if (!set.clause) { res.status(400).json({ error: 'no_fields', message: 'Nothing to update' }); return; }
    const out = await withAdminTransaction(async (c) => {
      const before = await c.query(`SELECT * FROM factored_invoices WHERE id = $1 FOR UPDATE`, [req.params['id']]);
      if (!before.rows[0]) throw Object.assign(new Error('advance not found'), { status: 404 });
      const r = await c.query(
        `UPDATE factored_invoices SET ${set.clause}, updated_at = NOW() WHERE id = $1 RETURNING *`,
        [req.params['id'], ...set.values]);
      await audit(c, {
        platformUserId: req.platform.userId, action: 'edit_advance_details',
        entityType: 'factored_invoice', entityId: String(req.params['id']),
        companyId: String(before.rows[0]['company_id']),
        before: before.rows[0], after: r.rows[0], ip: req.ip ?? null,
      });
      return r.rows[0];
    });
    res.json({ data: out });
  })
);

/** Records a debtor payment and moves the advance to collected. */
adminRouter.post(
  '/invoices/:id/collect',
  validate(z.object({
    collected_on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date'),
    amount: z.number().positive().nullable().optional(),
    memo: z.string().trim().max(500).nullable().optional(),
  })),
  asyncHandler(async (req, res) => {
    const b = req.body as Record<string, unknown>;
    const row = await withAdminTransaction(async (c) => {
      const before = await c.query(`SELECT * FROM factored_invoices WHERE id=$1`, [req.params['id']]);
      if (!before.rows[0]) throw Object.assign(new Error('not found'), { status: 404 });
      // Compared in SQL: pg hands DATE back as a local-midnight Date, and
      // comparing that in JS shifts a day in any zone west of UTC.
      const early = await c.query<{ early: boolean }>(
        `SELECT $2::date < advanced_on AS early FROM factored_invoices WHERE id = $1`,
        [req.params['id'], b['collected_on']]);
      if (early.rows[0]?.early) {
        throw Object.assign(new Error('The payment date is before the advance date'), { status: 422 });
      }

      const r = await c.query(
        `UPDATE factored_invoices
            SET status='collected', collected_on=$2, updated_at=NOW()
          WHERE id=$1 AND status='advanced' RETURNING *`,
        [req.params['id'], b['collected_on']]);
      if (!r.rows[0]) throw Object.assign(new Error('advance is not outstanding'), { status: 422 });

      await c.query(
        `INSERT INTO factoring_events (company_id,factored_invoice_id,event_type,amount,occurred_on,memo)
         VALUES ($1,$2,'payment_received',$3,$4,$5)`,
        [r.rows[0]['company_id'], r.rows[0]['id'],
         b['amount'] ?? r.rows[0]['face_amount'], b['collected_on'], b['memo'] ?? null]);

      await audit(c, {
        platformUserId: req.platform.userId, action: 'collect', entityType: 'factored_invoice',
        entityId: String(req.params['id']), companyId: String(r.rows[0]['company_id']),
        before: before.rows[0], after: r.rows[0], ip: req.ip ?? null,
      });
      return r.rows[0];
    });
    res.json({ data: row });
  })
);

/**
 * Releases the reserve and closes the advance. What goes back to the client
 * is the reserve less fees and less any short payment by the agency (V016).
 * The operator may release a different amount — e.g. the agency withheld for
 * something that wasn't the client's doing — but only with a reason, which is
 * recorded on the ledger and in the audit log.
 */
adminRouter.post(
  '/invoices/:id/close',
  validate(z.object({
    closed_on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date'),
    memo: z.string().trim().max(500).nullable().optional(),
    release_amount: z.number().nonnegative().nullable().optional(),
    override_reason: z.string().trim().max(500).nullable().optional(),
  })),
  asyncHandler(async (req, res) => {
    const b = req.body as {
      closed_on: string; memo?: string | null; release_amount?: number | null; override_reason?: string | null;
    };
    const row = await withAdminTransaction(async (c) => {
      const before = await c.query(`SELECT * FROM factored_invoices WHERE id=$1 FOR UPDATE`, [req.params['id']]);
      if (!before.rows[0]) throw Object.assign(new Error('not found'), { status: 404 });

      const calc = await c.query<{ fee: string; shortfall: string; net: string; owes: string; early: boolean }>(
        `SELECT COALESCE(factoring_accrued_fee($1),0) AS fee, factoring_shortfall($1) AS shortfall,
                factoring_net_reserve($1) AS net, factoring_client_owes($1) AS owes,
                $2::date < collected_on AS early
           FROM factored_invoices WHERE id = $1`, [req.params['id'], b.closed_on]);
      const k = calc.rows[0]!;
      if (k.early) throw Object.assign(new Error('The release date is before the payment date'), { status: 422 });
      const computed = Number(k.net);
      const overriding = b.release_amount !== null && b.release_amount !== undefined
        && Math.abs(b.release_amount - computed) >= 0.005;
      if (overriding && !b.override_reason) {
        throw Object.assign(new Error('Say why you are releasing a different amount'), { status: 422 });
      }
      if (overriding && b.release_amount! > Number(before.rows[0]['reserve_amount'])) {
        throw Object.assign(new Error('You can’t release more than the reserve'), { status: 422 });
      }
      const amount = overriding ? b.release_amount! : computed;

      const r = await c.query(
        `UPDATE factored_invoices SET status='closed', closed_on=$2, updated_at=NOW()
          WHERE id=$1 AND status='collected' RETURNING *`,
        [req.params['id'], b.closed_on]);
      if (!r.rows[0]) throw Object.assign(new Error('advance is not collected'), { status: 422 });

      const money = (v: number | string) => `$${Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
      const breakdown = `Reserve ${money(before.rows[0]['reserve_amount'])} less fees ${money(k.fee)}`
        + (Number(k.shortfall) > 0 ? ` less short payment ${money(k.shortfall)}` : '')
        + ` = ${money(computed)}`
        + (Number(k.owes) > 0 ? `; client owes ${money(k.owes)}` : '');
      const memo = b.memo
        ?? (overriding ? `Released ${money(amount)} instead of ${money(computed)}: ${b.override_reason}. (${breakdown})` : breakdown);

      await c.query(
        `INSERT INTO factoring_events (company_id,factored_invoice_id,event_type,amount,occurred_on,memo)
         VALUES ($1,$2,'reserve_release',$3,$4,$5)`,
        [r.rows[0]['company_id'], r.rows[0]['id'], amount, b.closed_on, memo]);

      await audit(c, {
        platformUserId: req.platform.userId, action: overriding ? 'close_override' : 'close',
        entityType: 'factored_invoice', entityId: String(req.params['id']), companyId: String(r.rows[0]['company_id']),
        before: before.rows[0],
        after: { ...r.rows[0], released: amount, computed, fee: k.fee, shortfall: k.shortfall, client_owes: k.owes,
                 override_reason: overriding ? b.override_reason : null },
        ip: req.ip ?? null,
      });
      return { ...r.rows[0], released: amount, client_owes: k.owes };
    });
    res.json({ data: row });
  })
);

// ─── CSV import ───────────────────────────────────────────────────────────────
// The importer speaks the OneSource workbook's Advance Book columns directly,
// so the sheet the operator already maintains can be pasted in unchanged. The
// column-to-payload mapping and every parser live in ./import-map; matching
// rows to the book in ./import-match (pure, tested) and ./import-plan.
//
// It's an upsert: a row that matches an advance already in the book (same
// client, same invoice # and advance date, small typos allowed) updates that
// advance instead of adding a duplicate, so re-importing an updated workbook
// is safe. A value in the sheet overwrites; a blank cell never erases.
//
// Nothing is written unless every row parses and matches unambiguously.
// Importing financial data blind is how you end up reconciling a half-applied
// batch by hand.

interface ParsedRow { row: number; payload: import('./import-map.js').AdvanceRowPayload; }

/** One row of the import, as the console shows it. */
function previewItem(i: PlanItem) {
  return {
    row: i.row,
    action: i.action,
    client_name: i.client.name,
    borrower: i.payload.borrower,
    creditor: i.debtor.name,
    new_agency: i.debtor.id === null,
    invoice_number: i.payload.invoice_number,
    face_amount: i.payload.face_amount,
    advanced_on: i.payload.advanced_on,
    will_settle: i.payload.collection !== null,
    matches: i.existing ? { id: i.existing.id, invoice_number: i.existing.invoice_number, advanced_on: i.existing.advanced_on } : null,
    changes: i.changes.map((ch) => ({ label: ch.label, from: ch.from, to: ch.to })),
    warnings: i.warnings,
  };
}

/** Bring an existing advance in line with its row in the sheet. */
async function applyImportUpdate(c: import('pg').PoolClient, i: PlanItem, debtorId: string, platformUserId: string, ip: string | null) {
  const e = i.existing!;
  const p = i.payload;
  const before = await c.query(`SELECT * FROM factored_invoices WHERE id = $1 FOR UPDATE`, [e.id]);
  const fields = new Set(i.changes.map((ch) => ch.field));

  // The sheet's Total Advanced when it has one; otherwise amounts follow the
  // advance rate this advance was funded at, never today's schedule: the
  // funded terms are a snapshot.
  const face = fields.has('face_amount') ? p.face_amount : e.face_amount;
  const advance = p.advance_amount !== null
    ? Math.round(p.advance_amount * 100) / 100
    : Math.round(face * e.advance_rate_pct) / 100;
  const rate = p.advance_amount !== null ? Math.round((advance / face) * 1_000_000) / 10_000 : e.advance_rate_pct;
  const reserve = Math.round((face - advance) * 100) / 100;
  const pick = <K extends 'contact_name' | 'sales_person' | 'project'>(k: K) => (fields.has(k) ? p[k] : e[k]);
  await c.query(
    `UPDATE factored_invoices
        SET invoice_number = $2, debtor_id = $3, debtor_name = $4, face_amount = $5, advance_amount = $6,
            reserve_amount = $7, advanced_on = $8, notes = $9, advance_rate_pct = $10,
            contact_name = $11, sales_person = $12, project = $13, updated_at = NOW()
      WHERE id = $1`,
    [e.id, fields.has('invoice_number') ? p.invoice_number : e.invoice_number,
     debtorId, i.debtor.name, face, advance, reserve,
     fields.has('advanced_on') ? p.advanced_on : e.advanced_on,
     fields.has('notes') ? p.notes : e.notes, rate,
     pick('contact_name'), pick('sales_person'), pick('project')]);
  if (fields.has('face_amount') || fields.has('advance_amount') || fields.has('advanced_on')) {
    await c.query(
      `UPDATE factoring_events SET amount = $2, occurred_on = $3
        WHERE factored_invoice_id = $1 AND event_type = 'advance'`,
      [e.id, advance, fields.has('advanced_on') ? p.advanced_on : e.advanced_on]);
  }

  const col = p.collection;
  if (col && (fields.has('collected_on') || fields.has('amount_received') || fields.has('check'))) {
    // The payment is replaced, not added to: the sheet is the record of it.
    await c.query(
      `UPDATE factored_invoices
          SET collected_on = $2, status = CASE WHEN status = 'advanced' THEN 'collected'::factored_invoice_status ELSE status END,
              updated_at = NOW()
        WHERE id = $1`, [e.id, col.collected_on]);
    await c.query(`DELETE FROM factoring_events WHERE factored_invoice_id = $1 AND event_type = 'payment_received'`, [e.id]);
    await c.query(
      `INSERT INTO factoring_events (company_id, factored_invoice_id, event_type, amount, occurred_on, memo)
       VALUES ($1,$2,'payment_received',$3,$4,$5)`,
      [e.company_id, e.id, col.amount_received, col.collected_on,
       col.check_number ? `Check #${col.check_number}` : (e.payment_memo ?? null)]);
  }

  const after = await c.query(`SELECT * FROM factored_invoices WHERE id = $1`, [e.id]);
  await audit(c, {
    platformUserId, action: 'import_update', entityType: 'factored_invoice', entityId: e.id,
    companyId: e.company_id, before: before.rows[0], ip,
    after: { ...after.rows[0], import_row: i.row, changes: i.changes },
  });
}

adminRouter.post(
  '/invoices/import',
  validate(z.object({ csv: z.string().min(1).max(2_000_000), dry_run: z.boolean().default(true) })),
  asyncHandler(async (req, res) => {
    const { csv, dry_run } = req.body as { csv: string; dry_run: boolean };
    const raw = parseDelimited(csv);

    const errors: { row: number; message: string }[] = [];
    const valid: ParsedRow[] = [];

    raw.forEach((r, i) => {
      // +2: 1-indexed, plus the header line.
      const rowNum = i + 2;
      // Skip rows that are entirely blank — operator sheets often carry
      // trailing empty rows and yelling about them adds noise, not signal.
      if (!Object.values(r).some((v) => v.trim() !== '')) return;
      try {
        valid.push({ row: rowNum, payload: toAdvancePayload(r) });
      } catch (err) {
        errors.push({ row: rowNum, message: (err as Error).message });
      }
    });

    const summarize = (items: PlanItem[], planErrors: { row: number; message: string }[]) => {
      const all = [...errors, ...planErrors].sort((a, b) => a.row - b.row);
      const count = (a: PlanItem['action']) => items.filter((i) => i.action === a).length;
      return {
        errors: all,
        counts: { create: count('create'), update: count('update'), unchanged: count('unchanged') },
        would_apply: count('create') + count('update'),
        preview: items.map(previewItem),
      };
    };

    if (dry_run || errors.length) {
      // Reads only: the plan resolves names and matches without writing.
      const plan = await withAdminTransaction((c) => planImport(c, valid));
      res.json({ data: { dry_run: true, applied: 0, ...summarize(plan.items, plan.errors) } });
      return;
    }

    // One transaction — either the whole batch lands or none does. The plan is
    // made again here, against the book as it is now.
    const out = await withAdminTransaction(async (c) => {
      const plan = await planImport(c, valid);
      if (plan.errors.length) {
        throw Object.assign(new Error(`Row ${plan.errors[0]!.row}: ${plan.errors[0]!.message}`), { status: 422 });
      }
      const newDebtors = new Map<string, string>();
      const debtorFor = async (i: PlanItem) => {
        if (i.debtor.id) return i.debtor.id;
        const k = i.debtor.name.toLowerCase();
        const hit = newDebtors.get(k);
        if (hit) return hit;
        // New agencies start verification-unknown, so the underwriting engine
        // treats them as unproven until someone fills in their attributes.
        const made = await c.query<{ id: string }>(`INSERT INTO factoring_debtors (legal_name) VALUES ($1) RETURNING id`, [i.debtor.name]);
        newDebtors.set(k, made.rows[0]!.id);
        return made.rows[0]!.id;
      };

      let created = 0, updated = 0;
      for (const i of plan.items) {
        try {
          if (i.action === 'unchanged') continue;
          const debtor_id = await debtorFor(i);
          if (i.action === 'update') {
            await applyImportUpdate(c, i, debtor_id, req.platform.userId, req.ip ?? null);
            updated++;
            continue;
          }
          const p = i.payload;
          const funded = await fundInvoice(c, {
            company_id: i.client.company_id, debtor_id,
            invoice_number: p.invoice_number,
            face_amount: p.face_amount,
            advance_amount: p.advance_amount,
            advanced_on: p.advanced_on,
            invoice_due_on: null,
            // Exactly what the sheet says: blank stays blank.
            contact_name: p.contact_name,
            sales_person: p.sales_person,
            project: p.project,
            fee_schedule_id: null,          // the client's default schedule applies
            invoice_id: null, job_id: null,
            notes: p.notes,
          }, req.platform.userId, req.ip ?? null);

          // Chain the collection when the workbook says the money came back.
          if (p.collection) {
            await c.query(
              `UPDATE factored_invoices SET status='collected', collected_on=$2, updated_at=NOW()
                WHERE id=$1 AND status='advanced'`,
              [funded!['id'], p.collection.collected_on]);
            await c.query(
              `INSERT INTO factoring_events (company_id,factored_invoice_id,event_type,amount,occurred_on,memo)
               VALUES ($1,$2,'payment_received',$3,$4,$5)`,
              [i.client.company_id, funded!['id'], p.collection.amount_received, p.collection.collected_on,
               p.collection.check_number ? `Check #${p.collection.check_number}` : null]);
          }
          created++;
        } catch (err) {
          // A failure inside the transaction aborts the whole batch, so the
          // operator sees which row broke rather than a partial application.
          throw Object.assign(new Error(`Row ${i.row}: ${(err as Error).message}`), { status: 422 });
        }
      }
      return { created, updated, unchanged: plan.items.filter((i) => i.action === 'unchanged').length };
    });

    res.status(201).json({ data: { dry_run: false, applied: out.created + out.updated, ...out, errors: [] } });
  })
);

// ─── Audit trail ──────────────────────────────────────────────────────────────
adminRouter.get('/audit', asyncHandler(async (_req, res) => {
  const r = await pool().query(`
    SELECT a.id, a.action, a.entity_type, a.entity_id, a.company_id, a.occurred_at,
           p.email AS actor
      FROM factoring_audit_log a
      LEFT JOIN platform_users p ON p.id = a.platform_user_id
     ORDER BY a.occurred_at DESC LIMIT 200`);
  res.json({ data: r.rows });
}));

// ─── Requests ─────────────────────────────────────────────────────────────────
/** Pending counts, for the console badge. (New clients are counted under Applications.) */
adminRouter.get('/requests/counts', asyncHandler(async (_req, res) => {
  const r = await pool().query<{ funding: string }>(`
    SELECT (SELECT COUNT(*) FROM funding_requests WHERE status IN ('submitted','under_review')) AS funding`);
  res.json({ data: r.rows[0] });
}));

adminRouter.get('/requests', asyncHandler(async (_req, res) => {
  // Each request carries its latest underwriting decision so the queue can be
  // triaged without opening every row — the whole point of scoring at intake.
  const r = await pool().query(`
    SELECT fr.*, c.name AS company_name,
           (SELECT COUNT(*) FROM file_attachments fa
             WHERE fa.entity_type = 'funding_request' AND fa.entity_id = fr.id) AS document_count,
           EXISTS (SELECT 1 FROM file_attachments fa
             WHERE fa.entity_type = 'funding_request' AND fa.entity_id = fr.id
               AND fa.doc_type IN ('approved_invoice','approval_email','portal_screenshot','certified_pay_app'))
             AS has_approval_doc,
           d.score        AS uw_score,
           d.action       AS uw_action,
           d.auto_applied AS uw_auto_applied,
           d.override_action AS uw_override_action,
           jsonb_array_length(d.hard_stops) AS uw_hard_stop_count,
           jsonb_array_length(d.referrals)  AS uw_referral_count,
           d.exposure_limit, d.exposure_current, d.exposure_headroom,
           d.recommended_advance_rate_pct
      FROM funding_requests fr
      JOIN companies c ON c.id = fr.company_id
      LEFT JOIN LATERAL (
        SELECT * FROM underwriting_decisions ud
         WHERE ud.funding_request_id = fr.id
         ORDER BY ud.created_at DESC LIMIT 1
      ) d ON TRUE
     ORDER BY CASE WHEN fr.status IN ('submitted','under_review') THEN 0 ELSE 1 END,
              fr.requested_at DESC`);
  res.json({ data: r.rows });
}));

/**
 * Documents submitted with a request: the client's invoice copies and proof of
 * agency approval, labelled by type. The operator role can read only
 * funding-request attachments (row policy in V005), never the rest of a
 * client's document store.
 */
adminRouter.get('/requests/:id/documents', asyncHandler(async (req, res) => {
  const r = await pool().query(
    `SELECT id, original_name, doc_type, content_type, size_bytes, created_at
       FROM file_attachments
      WHERE entity_type = 'funding_request' AND entity_id = $1
      ORDER BY created_at`, [req.params['id']]);
  res.json({ data: r.rows });
}));

adminRouter.get('/requests/:id/documents/:fileId/download', asyncHandler(async (req, res) => {
  const r = await pool().query(
    `SELECT id, original_name, storage_key, content_type
       FROM file_attachments
      WHERE id = $1 AND entity_type = 'funding_request' AND entity_id = $2`,
    [req.params['fileId'], req.params['id']]);
  if (!r.rows[0]) { res.status(404).json({ error: 'not_found', message: 'Document not found' }); return; }
  await withAdminTransaction((c) => audit(c, {
    platformUserId: req.platform.userId, action: 'download_document',
    entityType: 'funding_request', entityId: String(req.params['id']),
    after: { file_id: r.rows[0]!['id'], name: r.rows[0]!['original_name'] }, ip: req.ip ?? null,
  }));
  await deliverAttachment(res, r.rows[0]!);
}));

// ─── Underwriting ─────────────────────────────────────────────────────────────

/** The full decision: every hard stop, every scored factor, and the inputs behind them. */
/**
 * An operator opened the request: the client's timeline moves to "In review"
 * (with the time), once. Later opens change nothing.
 */
adminRouter.post('/requests/:id/review-started', asyncHandler(async (req, res) => {
  await pool().query(
    `UPDATE funding_requests
        SET status = CASE WHEN status = 'submitted' THEN 'under_review'::funding_request_status ELSE status END,
            review_started_at = COALESCE(review_started_at, NOW())
      WHERE id = $1 AND status IN ('submitted', 'under_review') AND review_started_at IS NULL`, [req.params['id']]);
  res.status(204).end();
}));

adminRouter.get('/requests/:id/decision', asyncHandler(async (req, res) => {
  const r = await pool().query(
    `SELECT d.*, p.email AS overridden_by_email
       FROM underwriting_decisions d
       LEFT JOIN platform_users p ON p.id = d.overridden_by
      WHERE d.funding_request_id = $1
      ORDER BY d.created_at DESC LIMIT 1`, [req.params['id']]);
  if (!r.rows[0]) { res.status(404).json({ error: 'not_found', message: 'No decision recorded yet' }); return; }
  res.json({ data: r.rows[0] });
}));

/**
 * Re-run the engine.
 *
 * Scoring is a snapshot, so a request scored before an agency's verification
 * attributes were filled in keeps the old numbers until someone asks for a
 * fresh look. Each run appends a new decision rather than replacing the last —
 * the history of what was known when is part of the audit trail.
 */
adminRouter.post('/requests/:id/rescore', asyncHandler(async (req, res) => {
  const decision = await scoreRequest(String(req.params['id']));
  if (!decision) { res.status(404).json({ error: 'not_found', message: 'Request not found' }); return; }
  await withAdminTransaction((c) => audit(c, {
    platformUserId: req.platform.userId, action: 'rescore_request',
    entityType: 'funding_request', entityId: String(req.params['id']),
    after: { score: decision.score, action: decision.action }, ip: req.ip ?? null,
  }));
  res.json({ data: decision });
}));

/**
 * Record a departure from the engine.
 *
 * The database requires an author, an action and a non-empty reason together
 * (uw_override_ck). Overrides are the training data for the next policy
 * version — an override with no stated reason teaches nothing, and a model
 * nobody explains their disagreement with stops being trusted.
 */
adminRouter.post(
  '/requests/:id/override',
  validate(z.object({
    action: z.enum(['approve', 'refer', 'decline']),
    reason: z.string().trim().min(10, 'Give a reason of at least 10 characters'),
  })),
  asyncHandler(async (req, res) => {
    const b = req.body as { action: string; reason: string };
    const out = await withAdminTransaction(async (c) => {
      const d = await c.query(
        `SELECT * FROM underwriting_decisions
          WHERE funding_request_id = $1 ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
        [req.params['id']]);
      if (!d.rows[0]) throw Object.assign(new Error('no decision to override'), { status: 404 });

      const updated = await c.query(
        `UPDATE underwriting_decisions
            SET override_action = $2, override_reason = $3,
                overridden_by = $4, overridden_at = NOW()
          WHERE id = $1 RETURNING *`,
        [d.rows[0]['id'], b.action, b.reason, req.platform.userId]);

      await audit(c, {
        platformUserId: req.platform.userId, action: 'override_decision',
        entityType: 'funding_request', entityId: String(req.params['id']),
        companyId: d.rows[0]['company_id'],
        before: { action: d.rows[0]['action'], score: d.rows[0]['score'] },
        after: { action: b.action, reason: b.reason }, ip: req.ip ?? null,
      });
      return updated.rows[0];
    });
    res.json({ data: out });
  })
);

/**
 * Key in a request that arrived by email or text.
 *
 * Clients still send invoices outside the app, and those need to reach the same
 * engine as in-app requests rather than being decided by eye off-system. The
 * request is created with source='operator' and no app invoice behind
 * it, then scored identically.
 */
adminRouter.post(
  '/requests',
  validate(z.object({
    company_id: z.string().uuid(),
    debtor_id: z.string().uuid().nullable().optional(),
    // Optional. Blank means "not entered yet" — the funding_requests UUID id
    // identifies the row. A placeholder like "-" or "N/A" is still refused.
    invoice_number: z.string().trim().max(60).nullable().optional(),
    requested_amount: z.number().positive(),
    customer_name: z.string().trim().min(1).nullable().optional(),
    note: z.string().max(2000).nullable().optional(),
  })),
  asyncHandler(async (req, res) => {
    const b = req.body as Record<string, unknown>;

    // Only guard against placeholders that are actively lying. A blank field
    // is now allowed and passes through as NULL — the engine treats blank as
    // "not entered yet" rather than as a made-up value.
    const rawInv = b['invoice_number'];
    const inv = typeof rawInv === 'string' ? rawInv.trim() : '';
    if (inv !== '' && isPlaceholderInvoiceNumber(inv)) {
      res.status(422).json({
        error: 'invalid_invoice_number',
        message: 'A placeholder like "-" or "N/A" is not a real invoice number. Leave it blank if the agency has not issued one yet.',
      });
      return;
    }

    const created = await withAdminTransaction(async (c) => {
      const r = await c.query(
        `INSERT INTO funding_requests
           (company_id, invoice_id, debtor_id, requested_amount, customer_name,
            invoice_number, note, source, entered_by)
         VALUES ($1, NULL, $2, $3, $4, $5, $6, 'operator', $7)
         RETURNING *`,
        [b['company_id'], b['debtor_id'] ?? null, b['requested_amount'],
         b['customer_name'] ?? null, inv === '' ? null : inv,
         b['note'] ?? null, req.platform.userId]);

      await audit(c, {
        platformUserId: req.platform.userId, action: 'create_request',
        entityType: 'funding_request', entityId: r.rows[0]!['id'] as string,
        companyId: String(b['company_id']), after: r.rows[0], ip: req.ip ?? null,
      });
      return r.rows[0]!;
    }).catch((err: { code?: string; constraint?: string }) => {
      // 23503 = foreign key violation: an unknown company_id or debtor_id.
      if (err.code === '23503') {
        throw Object.assign(
          new Error('That client or agency is not set up in the system yet'), { status: 422 });
      }
      // 23514 = check violation. The anchor constraint is the only one this
      // insert can trip; give a straight answer rather than a generic 500.
      if (err.code === '23514') {
        throw Object.assign(
          new Error('This request could not be recorded — check the client and amount and try again'),
          { status: 422 });
      }
      throw err;
    });

    const decision = await scoreRequest(created['id'] as string);
    res.status(201).json({ data: { request: created, decision } });
  })
);

/** Agency verification attributes — the strongest predictor in the historical book. */
adminRouter.patch(
  '/debtors/:id',
  validate(z.object({
    portal_visibility: z.boolean().optional(),
    invoice_confirmation: z.enum(['none', 'confirmed', 'purchase_order']).optional(),
    ach_change: z.boolean().optional(),
    staff_communication: z.boolean().optional(),
    verification_notes: z.string().max(2000).nullable().optional(),
    credit_limit: z.number().nonnegative().nullable().optional(),
    risk_grade: z.string().max(16).nullable().optional(),
  })),
  asyncHandler(async (req, res) => {
    const allowed = ['portal_visibility', 'invoice_confirmation', 'ach_change',
                     'staff_communication', 'verification_notes', 'credit_limit', 'risk_grade'];
    const set = buildUpdateSet(req.body as Record<string, unknown>, allowed);
    if (!set.clause) { res.status(400).json({ error: 'no_fields', message: 'Nothing to update' }); return; }

    const out = await withAdminTransaction(async (c) => {
      const before = await c.query(`SELECT * FROM factoring_debtors WHERE id = $1`, [req.params['id']]);
      if (!before.rows[0]) throw Object.assign(new Error('debtor not found'), { status: 404 });
      const r = await c.query(
        `UPDATE factoring_debtors SET ${set.clause}, updated_at = NOW() WHERE id = $1 RETURNING *`,
        [req.params['id'], ...set.values]);
      await audit(c, {
        platformUserId: req.platform.userId, action: 'update_debtor',
        entityType: 'factoring_debtor', entityId: String(req.params['id']),
        before: before.rows[0], after: r.rows[0], ip: req.ip ?? null,
      });
      return r.rows[0];
    });
    res.json({ data: out });
  })
);

/** Client screening attributes, including the two questions asked at onboarding. */
adminRouter.patch(
  '/clients/:id/underwriting',
  validate(z.object({
    tax_lien_personal: z.enum(['unknown', 'clean', 'present']).optional(),
    tax_lien_business: z.enum(['unknown', 'clean', 'present']).optional(),
    judgement: z.enum(['unknown', 'clean', 'present']).optional(),
    lawsuit: z.enum(['unknown', 'clean', 'present']).optional(),
    existing_ucc: z.enum(['unknown', 'clean', 'present']).optional(),
    ucc_is_prior_factor: z.boolean().optional(),
    personal_guarantee: z.boolean().optional(),
    uses_subs: z.boolean().nullable().optional(),
    does_progress_billing: z.boolean().nullable().optional(),
    negative_list: z.boolean().optional(),
    negative_list_reason: z.string().max(1000).nullable().optional(),
    credit_limit: z.number().nonnegative().nullable().optional(),
  })),
  asyncHandler(async (req, res) => {
    const allowed = ['tax_lien_personal', 'tax_lien_business', 'judgement', 'lawsuit',
                     'existing_ucc', 'ucc_is_prior_factor', 'personal_guarantee', 'uses_subs',
                     'does_progress_billing', 'negative_list', 'negative_list_reason', 'credit_limit'];
    const set = buildUpdateSet(req.body as Record<string, unknown>, allowed);
    if (!set.clause) { res.status(400).json({ error: 'no_fields', message: 'Nothing to update' }); return; }

    const out = await withAdminTransaction(async (c) => {
      const before = await c.query(`SELECT * FROM factoring_clients WHERE id = $1`, [req.params['id']]);
      if (!before.rows[0]) throw Object.assign(new Error('client not found'), { status: 404 });
      const r = await c.query(
        `UPDATE factoring_clients SET ${set.clause}, updated_at = NOW() WHERE id = $1 RETURNING *`,
        [req.params['id'], ...set.values]);
      await audit(c, {
        platformUserId: req.platform.userId, action: 'update_client_underwriting',
        entityType: 'factoring_client', entityId: String(req.params['id']),
        companyId: before.rows[0]['company_id'] as string,
        before: before.rows[0], after: r.rows[0], ip: req.ip ?? null,
      });
      return r.rows[0];
    });
    res.json({ data: out });
  })
);

/** The policy in force. */
adminRouter.get('/policy', asyncHandler(async (_req, res) => {
  const r = await pool().query(`SELECT * FROM underwriting_policy ORDER BY version DESC LIMIT 1`);
  res.json({ data: r.rows[0] ?? null });
}));

/**
 * Publish a new policy version.
 *
 * Append-only: superseding a policy inserts a successor rather than editing the
 * row in place, so a decision made last month can always be re-explained against
 * the thresholds that were actually in force when it was made.
 */
adminRouter.post(
  '/policy',
  validate(z.object({
    auto_approve_enabled: z.boolean().optional(),
    auto_approve_ceiling: z.number().positive().optional(),
    clean_score: z.number().int().min(0).max(100).optional(),
    decline_score: z.number().int().min(0).max(100).optional(),
    starting_limit: z.number().nonnegative().optional(),
    limit_step: z.number().nonnegative().optional(),
    max_limit: z.number().positive().optional(),
    on_time_days: z.number().int().positive().optional(),
    impairment_days: z.number().int().positive().optional(),
    default_advance_rate_pct: z.number().positive().max(100).optional(),
    min_advance_rate_pct: z.number().positive().max(100).optional(),
    max_advance_rate_pct: z.number().positive().max(100).optional(),
    large_invoice_threshold: z.number().positive().optional(),
    step_up_multiple: z.number().positive().optional(),
    debtor_concentration_pct: z.number().positive().max(100).optional(),
    notes: z.string().max(2000).optional(),
  }).refine(
    (v) => v.clean_score === undefined || v.decline_score === undefined || v.clean_score > v.decline_score,
    { message: 'clean_score must be above decline_score' },
  )),
  asyncHandler(async (req, res) => {
    const out = await withAdminTransaction(async (c) => {
      const cur = await c.query(`SELECT * FROM underwriting_policy ORDER BY version DESC LIMIT 1`);
      const base = cur.rows[0];
      if (!base) throw Object.assign(new Error('no policy to supersede'), { status: 500 });

      const next = { ...base, ...(req.body as Record<string, unknown>) };
      const version = Number(base['version']) + 1;
      const r = await c.query(
        `INSERT INTO underwriting_policy
           (version, auto_approve_enabled, auto_approve_ceiling, clean_score, decline_score,
            starting_limit, limit_step, max_limit, on_time_days, impairment_days,
            default_advance_rate_pct, min_advance_rate_pct, max_advance_rate_pct,
            large_invoice_threshold, step_up_multiple, debtor_concentration_pct, notes)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING *`,
        [version, next['auto_approve_enabled'], next['auto_approve_ceiling'], next['clean_score'],
         next['decline_score'], next['starting_limit'], next['limit_step'], next['max_limit'],
         next['on_time_days'], next['impairment_days'], next['default_advance_rate_pct'],
         next['min_advance_rate_pct'], next['max_advance_rate_pct'], next['large_invoice_threshold'],
         next['step_up_multiple'], next['debtor_concentration_pct'], next['notes'] ?? null]);

      await audit(c, {
        platformUserId: req.platform.userId, action: 'publish_policy',
        entityType: 'underwriting_policy', entityId: String(version),
        before: base, after: r.rows[0], ip: req.ip ?? null,
      });
      return r.rows[0];
    });
    res.status(201).json({ data: out });
  })
);

/**
 * Approve a request by funding it. Terms are chosen here — the debtor in
 * particular, because the client's "customer" is a tenant-scoped contact while
 * exposure is tracked against a platform-level debtor, and only an operator can
 * make that mapping.
 */
adminRouter.post(
  '/requests/:id/approve',
  validate(z.object({
    debtor_id: z.string().uuid(),
    advanced_on: z.string(),
    invoice_due_on: z.string().nullable().optional(),
    fee_schedule_id: z.string().uuid().nullable().optional(),
    face_amount: z.number().positive().nullable().optional(),
  })),
  asyncHandler(async (req, res) => {
    const b = req.body as Record<string, unknown>;
    const out = await withAdminTransaction(async (c) => {
      const fr = await c.query<Record<string, string>>(
        `SELECT * FROM funding_requests WHERE id = $1 FOR UPDATE`, [req.params['id']]);
      if (!fr.rows[0]) throw Object.assign(new Error('request not found'), { status: 404 });
      if (!['submitted', 'under_review'].includes(fr.rows[0]['status']!)) {
        throw Object.assign(new Error('request is not pending'), { status: 422 });
      }

      const funded = await fundInvoice(c, {
        company_id: fr.rows[0]['company_id']!,
        debtor_id: String(b['debtor_id']),
        // Blank on the request stays blank on the invoice — the UUID id is
        // its identifier via factoredInvoiceRef.
        invoice_number: fr.rows[0]['invoice_number'] ?? null,
        face_amount: Number(b['face_amount'] ?? fr.rows[0]['requested_amount']),
        advanced_on: String(b['advanced_on']),
        invoice_due_on: (b['invoice_due_on'] as string | null) ?? null,
        fee_schedule_id: (b['fee_schedule_id'] as string | null) ?? null,
        invoice_id: fr.rows[0]['invoice_id'] ?? null,
        // The invoice's job, so the client's Funding page links the advance to it.
        job_id: fr.rows[0]['invoice_id']
          ? ((await c.query<{ job_id: string }>(`SELECT job_id FROM invoices WHERE id = $1`,
              [fr.rows[0]['invoice_id']])).rows[0]?.job_id ?? null)
          : null,
        notes: `Funded from request ${req.params['id']}`,
      }, req.platform.userId, req.ip ?? null);

      const updated = await c.query(
        `UPDATE funding_requests
            SET status = 'approved', reviewed_at = NOW(), factored_invoice_id = $2, updated_at = NOW()
          WHERE id = $1 RETURNING *`,
        [req.params['id'], funded!['id']]);

      await audit(c, {
        platformUserId: req.platform.userId, action: 'approve_request',
        entityType: 'funding_request', entityId: String(req.params['id']),
        companyId: fr.rows[0]['company_id'], before: fr.rows[0], after: updated.rows[0],
        ip: req.ip ?? null,
      });
      return { request: updated.rows[0], advance: funded };
    });
    res.json({ data: out });
  })
);

adminRouter.post(
  '/requests/:id/decline',
  validate(z.object({ reason: z.string().min(1).max(500) })),
  asyncHandler(async (req, res) => {
    const reason = (req.body as { reason: string }).reason;
    const row = await withAdminTransaction(async (c) => {
      const before = await c.query(`SELECT * FROM funding_requests WHERE id=$1`, [req.params['id']]);
      if (!before.rows[0]) throw Object.assign(new Error('not found'), { status: 404 });
      const r = await c.query(
        `UPDATE funding_requests
            SET status='declined', decline_reason=$2, reviewed_at=NOW(), updated_at=NOW()
          WHERE id=$1 AND status IN ('submitted','under_review') RETURNING *`,
        [req.params['id'], reason]);
      if (!r.rows[0]) throw Object.assign(new Error('request is not pending'), { status: 422 });
      await audit(c, {
        platformUserId: req.platform.userId, action: 'decline_request',
        entityType: 'funding_request', entityId: String(req.params['id']),
        companyId: String(before.rows[0]['company_id']), before: before.rows[0], after: r.rows[0],
        ip: req.ip ?? null,
      });
      return r.rows[0];
    });
    res.json({ data: row });
  })
);
