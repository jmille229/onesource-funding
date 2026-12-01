/**
 * Applying for funding from inside One Source Ledger (V024): the database
 * rules that tie an application to the company that started it.
 *
 *   - only a signed-in company can link an application, only to itself, and
 *     only to one of its own users; the public start can't link one at all
 *   - the link can't be changed afterwards by the applicant
 *   - ledger_application() shows a company its own application, nobody else's
 *   - one open application per company
 *   - approval turns funding on for that company, whatever the email says
 *
 * Connects as the API's roles, like the other database suites, and skips
 * without TEST_DATABASE_URL / TEST_APP_DATABASE_URL (approval also needs
 * TEST_ADMIN_DATABASE_URL).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import { randomUUID } from 'crypto';

const APP_URL = process.env['TEST_APP_DATABASE_URL'];
const OWNER_URL = process.env['TEST_DATABASE_URL'];
const ADMIN_URL = process.env['TEST_ADMIN_DATABASE_URL'];

const SCHEDULE = 'f0000000-0000-0000-0000-0000000024aa';
const CO = 'f2400000-0000-0000-0000-000000000001';
const OTHER = 'f2400000-0000-0000-0000-000000000002';
const USER = 'e2400000-0000-0000-0000-000000000001';
const OWNER_USER = 'e2400000-0000-0000-0000-000000000002';
const OTHER_USER = 'e2400000-0000-0000-0000-000000000003';

let owner: pg.Pool;
let app: pg.Pool;
let admin: pg.Pool | null = null;
const created: string[] = [];

/** As the API: app role, with the company and/or the application in scope. */
async function asApp<T extends pg.QueryResultRow = pg.QueryResultRow>(
  scope: { company?: string; application?: string }, sql: string, params: unknown[] = [],
): Promise<T[]> {
  const c = await app.connect();
  try {
    await c.query('BEGIN');
    if (scope.company) await c.query(`SELECT set_config('app.company_id', $1, true)`, [scope.company]);
    if (scope.application) await c.query(`SELECT set_config('app.application_id', $1, true)`, [scope.application]);
    const r = await c.query<T>(sql, params);
    await c.query('COMMIT');
    return r.rows;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

/** Start an application the way POST /api/factoring/application does. */
async function startInApp(opts: { company?: string; sourceCompany?: string | null; sourceUser?: string | null;
                                  email?: string } = {}) {
  const id = randomUUID();
  created.push(id);
  const company = opts.company ?? CO;
  await asApp({ company, application: id },
    `INSERT INTO funding_applications
       (id, contact_first_name, contact_last_name, contact_email, legal_name, source_company_id, source_user_id)
     VALUES ($1,'Lee','Ledger',$2,'Ledger Builders LLC',$3,$4)`,
    [id, opts.email ?? 'lee@ledger-builders.test',
     opts.sourceCompany === undefined ? company : opts.sourceCompany,
     opts.sourceUser === undefined ? USER : opts.sourceUser]);
  return id;
}

async function submit(id: string, company = CO) {
  await asApp({ company, application: id },
    `UPDATE funding_applications SET status = 'submitted', submitted_at = NOW(),
            signature_name = 'Lee Ledger', signed_at = NOW(), consent_version = 'test'`);
}

describe.runIf(Boolean(APP_URL && OWNER_URL))('applying from inside One Source Ledger (V024)', () => {
  beforeAll(async () => {
    owner = new pg.Pool({ connectionString: OWNER_URL });
    app = new pg.Pool({ connectionString: APP_URL });
    if (ADMIN_URL) admin = new pg.Pool({ connectionString: ADMIN_URL });
    await owner.query(`DELETE FROM companies WHERE id = ANY($1)`, [[CO, OTHER]]);
    await owner.query(
      `INSERT INTO fee_schedules (id,name,tier_mode,advance_rate_pct,recourse_days)
       VALUES ($1,'V024 Test','step',80,90) ON CONFLICT (id) DO NOTHING`, [SCHEDULE]);
    await owner.query(`INSERT INTO companies (id,name,slug) VALUES ($1,'Ledger Builders','ledger-builders-v024'),
                                                                   ($2,'Someone Else','someone-else-v024')`, [CO, OTHER]);
    await owner.query(
      `INSERT INTO users (id, company_id, email, password_hash, first_name, last_name, role) VALUES
         ($1,$4,'lee@ledger-builders.test','x','Lee','Ledger','accountant'),
         ($2,$4,'owner@ledger-builders.test','x','Olive','Owner','owner'),
         ($3,$5,'sam@someone-else.test','x','Sam','Else','owner')`,
      [USER, OWNER_USER, OTHER_USER, CO, OTHER]);
  });

  afterAll(async () => {
    await owner?.query(`DELETE FROM file_attachments WHERE company_id = ANY($1)`, [[CO, OTHER]]).catch(() => {});
    await owner?.query(`DELETE FROM funding_applications WHERE id = ANY($1)`, [created]).catch(() => {});
    await owner?.query(`DELETE FROM factoring_clients WHERE company_id = ANY($1)`, [[CO, OTHER]]).catch(() => {});
    await owner?.query(`DELETE FROM companies WHERE id = ANY($1)`, [[CO, OTHER]]).catch(() => {});
    await owner?.query(`DELETE FROM fee_schedules WHERE id = $1`, [SCHEDULE]).catch(() => {});
    await admin?.end().catch(() => {});
    await owner?.end().catch(() => {});
    await app?.end().catch(() => {});
  });

  // ─── Who can link an application to a company ───────────────────────────────

  it('a signed-in company can start one linked to itself and the user starting it', async () => {
    const id = await startInApp();
    const [row] = await owner.query<{ source_company_id: string; source_user_id: string }>(
      `SELECT source_company_id, source_user_id FROM funding_applications WHERE id = $1`, [id]).then((r) => r.rows);
    expect(row).toEqual({ source_company_id: CO, source_user_id: USER });
    await owner.query(`DELETE FROM funding_applications WHERE id = $1`, [id]);
  });

  it('can’t link one to another company', async () => {
    await expect(startInApp({ company: CO, sourceCompany: OTHER, sourceUser: null }))
      .rejects.toThrow(/row-level security/);
  });

  it('can’t name a user from another company as the one who started it', async () => {
    await expect(startInApp({ company: CO, sourceUser: OTHER_USER })).rejects.toThrow(/row-level security/);
  });

  it('the public start (no signed-in company) can’t link one at all', async () => {
    const id = randomUUID();
    await expect(asApp({ application: id },
      `INSERT INTO funding_applications (id, contact_first_name, contact_last_name, contact_email, legal_name, source_company_id)
       VALUES ($1,'Pat','Public','pat@public.test','Public LLC',$2)`, [id, CO])).rejects.toThrow(/row-level security/);
  });

  it('the applicant can’t move it to another company afterwards', async () => {
    const id = await startInApp();
    await expect(asApp({ company: CO, application: id },
      `UPDATE funding_applications SET source_company_id = $1`, [OTHER])).rejects.toThrow(/permission denied/);
    await owner.query(`DELETE FROM funding_applications WHERE id = $1`, [id]);
  });

  // ─── Finding it again ───────────────────────────────────────────────────────

  it('ledger_application() shows a company its own application and nobody else’s', async () => {
    const id = await startInApp();
    const mine = await asApp<{ id: string; status: string }>({ company: CO }, `SELECT id, status FROM ledger_application()`);
    expect(mine).toEqual([{ id, status: 'draft' }]);
    expect(await asApp({ company: OTHER }, `SELECT id FROM ledger_application()`)).toEqual([]);
    expect(await asApp({}, `SELECT id FROM ledger_application()`)).toEqual([]);
    // …and it gives away no review notes.
    const cols = await asApp<Record<string, unknown>>({ company: CO }, `SELECT * FROM ledger_application()`);
    expect(Object.keys(cols[0]!).sort()).toEqual(
      ['created_at', 'id', 'request_message', 'reviewed_at', 'status', 'submitted_at']);
    await owner.query(`DELETE FROM funding_applications WHERE id = $1`, [id]);
  });

  it('one open application per company; a closed one doesn’t block a new one', async () => {
    const first = await startInApp();
    await expect(startInApp()).rejects.toThrow(/idx_funding_apps_open_per_company/);
    await owner.query(`UPDATE funding_applications SET status = 'withdrawn' WHERE id = $1`, [first]);
    const second = await startInApp();
    const latest = await asApp<{ id: string }>({ company: CO }, `SELECT id FROM ledger_application()`);
    expect(latest[0]!.id).toBe(second);
    await owner.query(`DELETE FROM funding_applications WHERE id = ANY($1)`, [[first, second]]);
  });

  // ─── Approval ───────────────────────────────────────────────────────────────

  it.runIf(Boolean(ADMIN_URL))('approval turns funding on for the company that applied — even if the email is someone else’s', async () => {
    // The applicant typed an address that belongs to a login at another company.
    const id = await startInApp({ email: 'sam@someone-else.test' });
    await submit(id);
    const [p] = await admin!.query<{ company_id: string; user_id: string; created_user: boolean }>(
      `SELECT * FROM application_provision_client($1, $2, NULL)`, [id, SCHEDULE]).then((r) => r.rows);
    expect(p).toEqual({ company_id: CO, user_id: USER, created_user: false });
    const fc = await owner.query(`SELECT status FROM factoring_clients WHERE company_id = $1`, [CO]);
    expect(fc.rows[0]?.status).toBe('active');
    expect((await owner.query(`SELECT 1 FROM factoring_clients WHERE company_id = $1`, [OTHER])).rowCount).toBe(0);
    await owner.query(`DELETE FROM factoring_clients WHERE company_id = $1`, [CO]);
  });

  it.runIf(Boolean(ADMIN_URL))('if whoever started it has left, approval records the owner instead', async () => {
    await owner.query(`UPDATE funding_applications SET status = 'withdrawn' WHERE source_company_id = $1
                        AND status IN ('draft','submitted','in_review','docs_requested')`, [CO]);
    const id = await startInApp({ email: 'nobody@nowhere.test' });
    await submit(id);
    await owner.query(`UPDATE users SET deleted_at = NOW() WHERE id = $1`, [USER]);
    try {
      const [p] = await admin!.query<{ company_id: string; user_id: string; created_user: boolean }>(
        `SELECT * FROM application_provision_client($1, $2, NULL)`, [id, SCHEDULE]).then((r) => r.rows);
      expect(p).toEqual({ company_id: CO, user_id: OWNER_USER, created_user: false });
    } finally {
      await owner.query(`UPDATE users SET deleted_at = NULL WHERE id = $1`, [USER]);
    }
  });
});
