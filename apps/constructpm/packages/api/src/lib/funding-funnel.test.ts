/**
 * The funnel into funding (V026) and One Source's contact card (V025):
 * the app records steps only as itself (or anonymously for the public site)
 * and never reads them back; the console reads everything; "fees from" falls
 * back to the Standard schedule. Skips without the test database URLs.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';

const APP_URL = process.env['TEST_APP_DATABASE_URL'];
const OWNER_URL = process.env['TEST_DATABASE_URL'];
const ADMIN_URL = process.env['TEST_ADMIN_DATABASE_URL'];
const CO = 'f2600000-0000-4000-8000-000000000001';
const OTHER = 'f2600000-0000-4000-8000-000000000002';

describe.runIf(Boolean(APP_URL && OWNER_URL))('funding funnel (V026)', () => {
  let owner: pg.Pool;
  let app: pg.Pool;
  const asCompany = async (co: string, sql: string, params: unknown[] = []) => {
    const c = await app.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT set_config('app.company_id', $1, true)`, [co]);
      const r = await c.query(sql, params);
      await c.query('COMMIT');
      return r;
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw e;
    } finally { c.release(); }
  };

  beforeAll(async () => {
    owner = new pg.Pool({ connectionString: OWNER_URL });
    app = new pg.Pool({ connectionString: APP_URL });
    await owner.query('DELETE FROM companies WHERE id = ANY($1)', [[CO, OTHER]]);
    await owner.query(`INSERT INTO companies (id, name, slug) VALUES ($1, 'Funnel Co', 'funnel-v026'), ($2, 'Other Co', 'funnel-v026-other')`, [CO, OTHER]);
  });
  afterAll(async () => {
    await owner?.query('DELETE FROM funnel_events WHERE visitor = $1', ['v026-test-visitor']).catch(() => {});
    await owner?.query('DELETE FROM companies WHERE id = ANY($1)', [[CO, OTHER]]).catch(() => {});
    await owner?.end().catch(() => {});
    await app?.end().catch(() => {});
  });

  it('a company records its own steps, not another company’s', async () => {
    await asCompany(CO, `INSERT INTO funnel_events (source, stage, company_id, monthly_volume, days_to_pay) VALUES ('app','estimated',$1,50000,53)`, [CO]);
    await expect(asCompany(CO, `INSERT INTO funnel_events (source, stage, company_id) VALUES ('app','viewed',$1)`, [OTHER]))
      .rejects.toThrow(/row-level security/);
  });

  it('the public site records anonymously, never as a company', async () => {
    await app.query(`INSERT INTO funnel_events (source, stage, visitor) VALUES ('web','viewed','v026-test-visitor')`);
    await expect(app.query(`INSERT INTO funnel_events (source, stage, company_id, visitor) VALUES ('web','viewed',$1,'x')`, [CO]))
      .rejects.toThrow();
  });

  it('the app can’t read the funnel back', async () => {
    await expect(asCompany(CO, `SELECT * FROM funnel_events`)).rejects.toThrow(/permission denied/);
  });

  it.runIf(Boolean(ADMIN_URL))('the console reads it', async () => {
    const admin = new pg.Pool({ connectionString: ADMIN_URL });
    try {
      const r = await admin.query(`SELECT stage, monthly_volume::float FROM funnel_events WHERE company_id = $1`, [CO]);
      expect(r.rows).toEqual([{ stage: 'estimated', monthly_volume: 50000 }]);
    } finally { await admin.end(); }
  });

  it('contact card: readable by the app only through platform_contact(); "fees from" falls back to the Standard schedule', async () => {
    await expect(app.query(`SELECT * FROM platform_settings`)).rejects.toThrow(/permission denied/);
    const before = (await owner.query(`SELECT fee_from_pct FROM platform_settings`)).rows[0]!.fee_from_pct;
    const sched = (await owner.query<{ id: string }>(
      `INSERT INTO fee_schedules (name, description, is_template, tier_mode, advance_rate_pct, recourse_days)
       SELECT 'Standard', 'test', TRUE, 'step', 80, 90 WHERE NOT EXISTS (SELECT 1 FROM fee_schedules WHERE name = 'Standard' AND retired_at IS NULL)
       RETURNING id`)).rows[0]?.id;
    try {
      if (sched) {
        await owner.query(`INSERT INTO fee_schedule_tiers (fee_schedule_id, from_day, to_day, fee_pct) VALUES ($1,0,0,0), ($1,1,10,1.25), ($1,11,20,2)`, [sched]);
      }
      await owner.query(`UPDATE platform_settings SET fee_from_pct = NULL`);
      const fallback = Number((await app.query(`SELECT fee_from_pct FROM platform_contact()`)).rows[0]!.fee_from_pct);
      expect(fallback).toBeGreaterThan(0);                              // lowest non-zero rate
      if (sched) expect(fallback).toBe(1.25);
      await owner.query(`UPDATE platform_settings SET fee_from_pct = 1.5`);
      expect(Number((await app.query(`SELECT fee_from_pct FROM platform_contact()`)).rows[0]!.fee_from_pct)).toBe(1.5);
    } finally {
      await owner.query(`UPDATE platform_settings SET fee_from_pct = $1`, [before]);
      if (sched) await owner.query(`DELETE FROM fee_schedules WHERE id = $1`, [sched]);
    }
  });
});
