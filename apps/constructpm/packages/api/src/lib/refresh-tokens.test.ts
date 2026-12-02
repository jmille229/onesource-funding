/**
 * Refresh-token rotation (V028): reuse within a few seconds of a rotation is
 * a lost response, not theft — the session continues and only the newest
 * token stays live. Reuse after that still revokes the whole session.
 * The database part skips without the test database URLs.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import pg from 'pg';
import { refreshVerdict, REUSE_GRACE_MS, type FoundToken } from './refresh-tokens.js';

const now = new Date('2026-12-02T12:00:00Z');
const base: FoundToken = {
  id: 't', company_id: 'c', user_id: 'u', family_id: 'f', is_revoked: false, replaced_by: null, replaced_at: null,
  absolute_expiry: '2027-01-01T00:00:00Z', role: 'owner',
};

describe('refreshVerdict', () => {
  it('rotates a live token', () => expect(refreshVerdict(base, now)).toBe('rotate'));
  it('allows a token rotated moments ago (a lost response)', () => {
    expect(refreshVerdict({ ...base, replaced_by: 'n', replaced_at: new Date(now.getTime() - 2_000) }, now)).toBe('grace');
    expect(refreshVerdict({ ...base, replaced_by: 'n', replaced_at: new Date(now.getTime() - REUSE_GRACE_MS) }, now)).toBe('grace');
  });
  it('rejects reuse after the window, or with no rotation time recorded', () => {
    expect(refreshVerdict({ ...base, replaced_by: 'n', replaced_at: new Date(now.getTime() - REUSE_GRACE_MS - 1) }, now)).toBe('reject');
    expect(refreshVerdict({ ...base, replaced_by: 'n', replaced_at: null }, now)).toBe('reject');
  });
  it('rejects revoked, expired and unknown tokens — grace or not', () => {
    expect(refreshVerdict({ ...base, is_revoked: true }, now)).toBe('reject');
    expect(refreshVerdict({ ...base, is_revoked: true, replaced_by: 'n', replaced_at: now }, now)).toBe('reject');
    expect(refreshVerdict({ ...base, absolute_expiry: '2026-12-01T00:00:00Z' }, now)).toBe('reject');
    expect(refreshVerdict(undefined, now)).toBe('reject');
  });
});

const APP_URL = process.env['TEST_APP_DATABASE_URL'];
const OWNER_URL = process.env['TEST_DATABASE_URL'];
const CO = 'f2800000-0000-4000-8000-000000000001';
const USER = 'e2800000-0000-4000-8000-000000000001';
const FAMILY = 'd2800000-0000-4000-8000-000000000001';

describe.runIf(Boolean(APP_URL && OWNER_URL))('refresh rotation against the database (V028)', () => {
  let owner: pg.Pool;
  let mod: typeof import('./refresh-tokens.js');
  let db: typeof import('./db.js');
  const live = async () => (await owner.query(
    `SELECT COUNT(*)::int n FROM refresh_tokens WHERE family_id = $1 AND replaced_by IS NULL AND NOT is_revoked`, [FAMILY])).rows[0]!.n as number;

  beforeAll(async () => {
    owner = new pg.Pool({ connectionString: OWNER_URL });
    await owner.query('DELETE FROM companies WHERE id = $1', [CO]);
    await owner.query(`INSERT INTO companies (id, name, slug) VALUES ($1, 'Refresh Co', 'refresh-v028')`, [CO]);
    await owner.query(`INSERT INTO users (id, company_id, email, password_hash, first_name, last_name, role) VALUES ($1,$2,'rt@v028.test','x','R','T','owner')`, [USER, CO]);
    mod = await import('./refresh-tokens.js');
    db = await import('./db.js');
    await owner.query(
      `INSERT INTO refresh_tokens (company_id, user_id, token_hash, family_id, absolute_expiry) VALUES ($1,$2,$3,$4, NOW() + interval '7 days')`,
      [CO, USER, mod.hashToken('raw-0'), FAMILY]);
  });
  afterAll(async () => {
    await owner?.query('DELETE FROM companies WHERE id = $1', [CO]).catch(() => {});
    await owner?.end().catch(() => {});
    await db?.writePool.end().catch(() => {});
  });

  let raw1 = '';
  it('a normal refresh rotates: new token live, old one replaced', async () => {
    const r = await mod.rotateRefreshToken('raw-0');
    expect(r.status).toBe('ok');
    if (r.status !== 'ok') return;
    expect(r.verdict).toBe('rotate');
    raw1 = r.raw;
    const old = (await owner.query(`SELECT replaced_by, replaced_at FROM refresh_tokens WHERE token_hash = $1`, [mod.hashToken('raw-0')])).rows[0];
    expect(old.replaced_by).toBeTruthy();
    expect(old.replaced_at).toBeTruthy();
    expect(await live()).toBe(1);
  });

  it('the old token again moments later (the reload case): session continues, still one live token', async () => {
    const r = await mod.rotateRefreshToken('raw-0');
    expect(r.status).toBe('ok');
    if (r.status !== 'ok') return;
    expect(r.verdict).toBe('grace');
    expect(await live()).toBe(1);
    // The token whose response was lost is retired (replaced); only the newest is live.
    const lost = (await owner.query(`SELECT replaced_by FROM refresh_tokens WHERE token_hash = $1`, [mod.hashToken(raw1)])).rows[0];
    expect(lost.replaced_by).toBeTruthy();
  });

  it('reuse after the window revokes the whole session', async () => {
    // Fresh family state: start again from a new token.
    await owner.query(`DELETE FROM refresh_tokens WHERE family_id = $1`, [FAMILY]);
    await owner.query(
      `INSERT INTO refresh_tokens (company_id, user_id, token_hash, family_id, absolute_expiry) VALUES ($1,$2,$3,$4, NOW() + interval '7 days')`,
      [CO, USER, mod.hashToken('raw-a'), FAMILY]);
    const first = await mod.rotateRefreshToken('raw-a');
    expect(first.status).toBe('ok');
    await owner.query(`UPDATE refresh_tokens SET replaced_at = NOW() - interval '5 minutes' WHERE token_hash = $1`, [mod.hashToken('raw-a')]);
    expect((await mod.rotateRefreshToken('raw-a')).status).toBe('rejected');
    expect(await live()).toBe(0);
    if (first.status === 'ok') expect((await mod.rotateRefreshToken(first.raw)).status).toBe('rejected');
  });

  it('a signed-out (revoked) token gets no grace', async () => {
    await owner.query(`DELETE FROM refresh_tokens WHERE family_id = $1`, [FAMILY]);
    await owner.query(
      `INSERT INTO refresh_tokens (company_id, user_id, token_hash, family_id, absolute_expiry, is_revoked) VALUES ($1,$2,$3,$4, NOW() + interval '7 days', true)`,
      [CO, USER, mod.hashToken('raw-x'), FAMILY]);
    expect((await mod.rotateRefreshToken('raw-x')).status).toBe('rejected');
  });
});
