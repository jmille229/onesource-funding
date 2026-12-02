/**
 * POST /api/auth/refresh, and the grace window for a just-rotated token (V025).
 *
 * Reloading while the page's refresh was in flight used to sign the user out:
 * the server rotated the token, the browser discarded the response with the
 * new cookie, and the reloaded page's old token looked like theft. This runs
 * the real auth router over HTTP, as the API's database role, against the
 * migrated database. It skips without TEST_DATABASE_URL / TEST_APP_DATABASE_URL.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import cookieParser from 'cookie-parser';
import pg from 'pg';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import { createHash, randomUUID } from 'crypto';
import { authRouter } from './auth.router.js';
import { readPool, writePool } from '../../lib/db.js';

const APP_URL = process.env['TEST_APP_DATABASE_URL'];
const OWNER_URL = process.env['TEST_DATABASE_URL'];
const enabled = Boolean(APP_URL && OWNER_URL);

// Real ids (logout checks the company id is a v4 UUID).
const CO = 'f2500000-0000-4000-8000-000000000001';
const USER = 'e2500000-0000-4000-8000-000000000001';
const LEAVER = 'e2500000-0000-4000-8000-000000000002';
const sha = (t: string) => createHash('sha256').update(t).digest('hex');

let owner: pg.Pool;
let app: pg.Pool;
let server: Server;
let base: string;

/** A signed-in session, as issueSession leaves it. */
async function signIn(user = USER) {
  const raw = randomUUID() + randomUUID();
  const r = await owner.query<{ family_id: string }>(
    `INSERT INTO refresh_tokens (company_id, user_id, token_hash, family_id, absolute_expiry)
     VALUES ($1, $2, $3, gen_random_uuid(), NOW() + interval '90 days') RETURNING family_id`,
    [CO, user, sha(raw)]);
  return { raw, family: r.rows[0]!.family_id };
}

/** What the browser sees from one refresh. */
async function refresh(token: string) {
  const res = await fetch(`${base}/api/auth/refresh`, {
    method: 'POST', headers: { cookie: `refresh_token=${token}` },
  });
  const set = res.headers.getSetCookie().find((c) => c.startsWith('refresh_token='));
  const value = set === undefined ? undefined : decodeURIComponent(set.slice('refresh_token='.length).split(';')[0]!);
  const body = (await res.json()) as { data?: { access_token?: string } };
  return { status: res.status, token: value || undefined, cleared: value === '', access: body.data?.access_token };
}

async function family(id: string) {
  const r = await owner.query<{ total: number; revoked: number }>(
    `SELECT count(*)::int AS total, count(*) FILTER (WHERE is_revoked)::int AS revoked
       FROM refresh_tokens WHERE family_id = $1`, [id]);
  return r.rows[0]!;
}

/** Pretend the token was rotated `seconds` ago. */
const rotatedAgo = (raw: string, seconds: number) => owner.query(
  `UPDATE refresh_tokens SET rotated_at = NOW() - make_interval(secs => $2) WHERE token_hash = $1`,
  [sha(raw), seconds]);

describe.runIf(enabled)('POST /api/auth/refresh (V025 grace window)', () => {
  beforeAll(async () => {
    owner = new pg.Pool({ connectionString: OWNER_URL });
    app = new pg.Pool({ connectionString: APP_URL });
    await owner.query(`DELETE FROM companies WHERE id = $1`, [CO]);
    await owner.query(`INSERT INTO companies (id, name, slug) VALUES ($1, 'V025 Co', 'v025-co')`, [CO]);
    await owner.query(
      `INSERT INTO users (id, company_id, email, password_hash, first_name, last_name, role)
       VALUES ($1, $3, 'refresh@v025.test', '$argon2id$x', 'Rae', 'Fresh', 'owner'),
              ($2, $3, 'leaver@v025.test',  '$argon2id$x', 'Lee', 'Ver',   'viewer')`,
      [USER, LEAVER, CO]);

    const web = express();
    web.use(cookieParser());
    web.use('/api/auth', authRouter);
    server = web.listen(0, '127.0.0.1');
    await new Promise((ok) => server.once('listening', ok));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise((ok) => server?.close(ok));
    await owner?.query(`DELETE FROM companies WHERE id = $1`, [CO]).catch(() => {});
    await Promise.all([owner?.end(), app?.end(), writePool.end(), readPool.end()].map((p) => p?.catch(() => {})));
  });

  it('a reload that lost the new cookie gets the same one again, and stays signed in', async () => {
    const s = await signIn();
    const lost = await refresh(s.raw);          // the response the reload threw away
    expect(lost.status).toBe(200);
    expect(lost.token).toBeTruthy();

    const reloaded = await refresh(s.raw);      // the reloaded page, still holding the old cookie
    expect(reloaded.status).toBe(200);
    expect(reloaded.access).toBeTruthy();
    expect(reloaded.token).toBe(lost.token);    // the session's current token; nothing new minted
    expect(await family(s.family)).toEqual({ total: 2, revoked: 0 });

    const later = await refresh(reloaded.token!); // and the session carries on rotating
    expect(later.status).toBe(200);
    expect(later.token).not.toBe(reloaded.token);
    expect(await family(s.family)).toEqual({ total: 3, revoked: 0 });
  });

  it('the old token after the window still revokes the whole session', async () => {
    const s = await signIn();
    const current = await refresh(s.raw);
    await rotatedAgo(s.raw, 61);

    const replayed = await refresh(s.raw);
    expect(replayed.status).toBe(401);
    expect(replayed.cleared).toBe(true);
    expect(await family(s.family)).toEqual({ total: 2, revoked: 2 });
    expect((await refresh(current.token!)).status).toBe(401);  // the current token went with it
  });

  it('the window is a minute from the rotation, and using it does not extend it', async () => {
    const s = await signIn();
    const current = await refresh(s.raw);
    await rotatedAgo(s.raw, 55);
    expect((await refresh(s.raw)).token).toBe(current.token);

    const age = await owner.query<{ s: number }>(
      `SELECT extract(epoch FROM NOW() - rotated_at)::int AS s FROM refresh_tokens WHERE token_hash = $1`, [sha(s.raw)]);
    expect(age.rows[0]!.s).toBeGreaterThanOrEqual(55);

    await rotatedAgo(s.raw, 65);
    expect((await refresh(s.raw)).status).toBe(401);
    expect((await family(s.family)).revoked).toBe(2);
  });

  it('requests racing with one token all come back with the same new token', async () => {
    const s = await signIn();
    const all = await Promise.all(Array.from({ length: 5 }, () => refresh(s.raw)));
    expect(all.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
    expect(new Set(all.map((r) => r.token)).size).toBe(1);
    expect(await family(s.family)).toEqual({ total: 2, revoked: 0 });
  });

  it('a request two rotations behind gets the current token', async () => {
    const s = await signIn();
    const t1 = (await refresh(s.raw)).token!;
    const t2 = (await refresh(t1)).token!;
    const straggler = await refresh(s.raw);
    expect(straggler.status).toBe(200);
    expect(straggler.token).toBe(t2);
    expect((await family(s.family)).revoked).toBe(0);
  });

  it('the window never reopens a session that was signed out', async () => {
    const s = await signIn();
    const current = await refresh(s.raw);
    const out = await fetch(`${base}/api/auth/logout`, {
      method: 'POST',
      headers: { authorization: `Bearer ${current.access}`, cookie: `refresh_token=${current.token}` },
    });
    expect(out.status).toBe(200);

    expect((await refresh(s.raw)).status).toBe(401);
    expect(await family(s.family)).toEqual({ total: 2, revoked: 2 });
  });

  it('the window never reopens a session for a deactivated user', async () => {
    const s = await signIn(LEAVER);
    expect((await refresh(s.raw)).status).toBe(200);
    await owner.query(`UPDATE users SET is_active = false WHERE id = $1`, [LEAVER]);

    expect((await refresh(s.raw)).status).toBe(401);
    expect(await family(s.family)).toEqual({ total: 2, revoked: 2 });
  });

  it('the database gives no grace to a caller that cannot derive the successor', async () => {
    const s = await signIn();
    expect((await refresh(s.raw)).status).toBe(200);

    const r = await app.query<{ outcome: string }>(
      `SELECT outcome FROM auth_rotate_refresh_token($1, $2)`, [sha(s.raw), [sha('a guess')]]);
    expect(r.rows[0]!.outcome).toBe('reused');
    expect(await family(s.family)).toEqual({ total: 2, revoked: 2 });
  });
});
