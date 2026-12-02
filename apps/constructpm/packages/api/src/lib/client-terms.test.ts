/**
 * A client's own terms (V027): client_fee_terms() returns the company's
 * schedule and tiers, only for itself, and nothing for a company that isn't a
 * client. Skips without the test database URLs.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';

const APP_URL = process.env['TEST_APP_DATABASE_URL'];
const OWNER_URL = process.env['TEST_DATABASE_URL'];
const CLIENT = 'f2700000-0000-4000-8000-000000000001';
const OTHER = 'f2700000-0000-4000-8000-000000000002';

describe.runIf(Boolean(APP_URL && OWNER_URL))('client terms (V027)', () => {
  let owner: pg.Pool;
  let app: pg.Pool;
  let schedule: string;
  const terms = async (co: string) => {
    const c = await app.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT set_config('app.company_id', $1, true)`, [co]);
      const r = await c.query(`SELECT * FROM client_fee_terms()`);
      await c.query('COMMIT');
      return r.rows;
    } finally { c.release(); }
  };

  beforeAll(async () => {
    owner = new pg.Pool({ connectionString: OWNER_URL });
    app = new pg.Pool({ connectionString: APP_URL });
    await owner.query('DELETE FROM companies WHERE id = ANY($1)', [[CLIENT, OTHER]]);
    await owner.query(`INSERT INTO companies (id, name, slug) VALUES ($1, 'Terms Co', 'terms-v027'), ($2, 'Not A Client', 'terms-v027-other')`, [CLIENT, OTHER]);
    schedule = (await owner.query<{ id: string }>(
      `INSERT INTO fee_schedules (name, is_template, tier_mode, advance_rate_pct, recourse_days) VALUES ('V027 test', FALSE, 'step', 85, 75) RETURNING id`)).rows[0]!.id;
    await owner.query(`INSERT INTO fee_schedule_tiers (fee_schedule_id, from_day, to_day, fee_pct) VALUES ($1,0,15,1.5), ($1,16,NULL,3)`, [schedule]);
    await owner.query(`INSERT INTO factoring_clients (company_id, status, default_fee_schedule_id, credit_limit) VALUES ($1, 'active', $2, 100000)`, [CLIENT, schedule]);
  });
  afterAll(async () => {
    await owner?.query('DELETE FROM companies WHERE id = ANY($1)', [[CLIENT, OTHER]]).catch(() => {});
    await owner?.query('DELETE FROM fee_schedules WHERE id = $1', [schedule]).catch(() => {});
    await owner?.end().catch(() => {});
    await app?.end().catch(() => {});
  });

  it('a client sees its own schedule and tiers', async () => {
    const [t] = await terms(CLIENT);
    expect(Number(t.advance_rate_pct)).toBe(85);
    expect(t.recourse_days).toBe(75);
    expect(t.tier_mode).toBe('step');
    expect(Number(t.credit_limit)).toBe(100000);
    expect(t.tiers).toEqual([{ from_day: 0, to_day: 15, fee_pct: 1.5 }, { from_day: 16, to_day: null, fee_pct: 3 }]);
  });

  it('another company sees nothing — not this client’s terms, and none of its own', async () => {
    expect(await terms(OTHER)).toEqual([]);
  });

  it('the app still can’t read fee schedules directly', async () => {
    await expect(app.query('SELECT * FROM fee_schedules')).rejects.toThrow(/permission denied/);
  });
});
