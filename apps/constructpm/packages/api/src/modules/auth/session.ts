import type { Response } from 'express';
import { randomUUID, createHash, createHmac, hkdfSync } from 'crypto';
import { readPool, writePool, withTransaction } from '../../lib/db.js';
import { env } from '../../lib/env.js';
import { signAccessToken, signMfaChallenge } from '../../lib/jwt.js';
import type { UserRole } from '@constructpm/shared';

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

/** Sessions for client logins: shared by sign-in, invites, resets and two-step sign-in. */
export const COOKIE_OPTS = {
  httpOnly: true,
  secure: process.env['NODE_ENV'] === 'production',
  sameSite: 'strict' as const,
  maxAge: 90 * 86400 * 1000,
  path: '/api/auth',
};

/**
 * Issues a complete session: a 15-minute access token in the body and a
 * 90-day rotating refresh token in an httpOnly cookie.
 *
 * Login and register both go through here. Register used to return only the
 * access token — no cookie — so a brand-new tenant was silently logged out
 * fifteen minutes after signing up, with nothing for the SPA's silent refresh
 * to fall back on. One code path means one set of session semantics.
 */
export async function issueSession(
  res: Response,
  user: { id: string; company_id: string; role: UserRole }
): Promise<string> {
  const accessToken = signAccessToken({ userId: user.id, companyId: user.company_id, role: user.role });

  const rawRefresh = randomUUID() + randomUUID();
  const tokenHash = sha256(rawRefresh);
  const familyId = randomUUID();
  const expiry = new Date(Date.now() + 90 * 86400 * 1000);

  // Writes are scoped to the user's own company so the RLS WITH CHECK passes.
  await withTransaction(user.company_id, async (client) => {
    await client.query(
      `INSERT INTO refresh_tokens (company_id, user_id, token_hash, family_id, absolute_expiry)
       VALUES ($1, $2, $3, $4, $5)`,
      [user.company_id, user.id, tokenHash, familyId, expiry]
    );
    await client.query(`UPDATE users SET last_login_at = NOW() WHERE id = $1`, [user.id]);
  });

  res.cookie('refresh_token', rawRefresh, COOKIE_OPTS);
  return accessToken;
}

/**
 * The key successor refresh tokens are derived with. Taken from JWT_SECRET
 * (required in every environment) under a label of its own, so it is never the
 * same key as anything else. Changing JWT_SECRET only costs the grace window
 * for tokens rotated in the minute before.
 */
const SUCCESSOR_KEY = Buffer.from(
  hkdfSync('sha256', env.JWT_SECRET, '', 'constructpm/refresh-token-successor/v1', 32));

/** How many rotations behind the current token a request can be and still get it back. */
const GRACE_STEPS = 4;

/**
 * The token that replaces `raw` when it rotates. Deterministic, so a request
 * repeating a just-rotated token can be handed the same successor again
 * instead of being treated as theft (V025). Only the server can compute it.
 */
export function successorToken(raw: string): string {
  return createHmac('sha256', SUCCESSOR_KEY).update(raw).digest('base64url');
}

export type RefreshResult =
  | { ok: true; refreshToken: string; grace: boolean; userId: string; companyId: string; role: UserRole }
  | { ok: false; reused: boolean; userId: string | null };

/**
 * Rotate a refresh token. All of the decision is made in the database, one
 * request per session at a time, on the primary (auth_rotate_refresh_token):
 *
 *   - a live token is rotated to its successor;
 *   - a token rotated in the last 60 seconds (a reload that lost the response,
 *     or two tabs racing) gets the session's current token back, and
 *     `grace` is true;
 *   - anything else ends the session, and `reused` says whether that was an
 *     old token presented after the window.
 */
export async function refreshSession(raw: string): Promise<RefreshResult> {
  const next: string[] = [];
  for (let t = raw; next.length < GRACE_STEPS; ) next.push((t = successorToken(t)));

  const r = await writePool.query<{
    outcome: 'rotated' | 'grace' | 'reused' | 'invalid';
    step: number | null; user_id: string | null; company_id: string | null; role: UserRole | null;
  }>(`SELECT * FROM auth_rotate_refresh_token($1, $2)`, [sha256(raw), next.map(sha256)]);
  const row = r.rows[0]!;

  if ((row.outcome === 'rotated' || row.outcome === 'grace') && row.step) {
    return {
      ok: true, refreshToken: next[row.step - 1]!, grace: row.outcome === 'grace',
      userId: row.user_id!, companyId: row.company_id!, role: row.role!,
    };
  }
  return { ok: false, reused: row.outcome === 'reused', userId: row.user_id };
}

export interface SignInUser {
  id: string; company_id: string; role: UserRole; email: string; first_name: string; last_name: string;
}

/** A full session: the cookie is set, and this is the response body's data. */
export async function sessionResponse(res: Response, user: SignInUser) {
  const accessToken = await issueSession(res, user);
  return {
    access_token: accessToken,
    token_type: 'Bearer',
    expires_in: 900,
    user: {
      id: user.id, email: user.email, first_name: user.first_name, last_name: user.last_name,
      role: user.role, company_id: user.company_id,
    },
  };
}

/**
 * The password (or an emailed link) checked out: finish signing in, or — if
 * the person uses two-step sign-in, or their company requires it — hand back a
 * short-lived challenge instead of a session. Every way into an account goes
 * through here, so none of them skips the second step.
 */
export async function completeSignIn(res: Response, user: SignInUser) {
  const st = (await readPool.query<{ mfa_enabled: boolean; required: boolean }>(
    `SELECT mfa_enabled, required FROM auth_mfa_state($1)`, [user.id])).rows[0];
  if (st?.mfa_enabled) {
    return { mfa_required: true, challenge: signMfaChallenge({ sub: user.id, kind: 'tenant', purpose: 'verify' }) };
  }
  if (st?.required) {
    return { mfa_setup_required: true, challenge: signMfaChallenge({ sub: user.id, kind: 'tenant', purpose: 'setup' }) };
  }
  return sessionResponse(res, user);
}

