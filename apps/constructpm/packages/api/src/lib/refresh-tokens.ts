/**
 * Refresh-token rotation, with a short grace for lost responses.
 *
 * Every refresh swaps the token for a new one; presenting an old one again
 * means it was copied, so the whole family (session) is revoked. Except: a
 * browser that reloads or drops the connection while a refresh is in flight
 * never stores the new cookie and presents the old token again moments later.
 * Within REUSE_GRACE_MS of the rotation that is treated as exactly that — the
 * session continues with a fresh token, and every other live token in the
 * family is retired so only the newest works. After the window, reuse revokes
 * the family as before.
 */
import { createHash, randomUUID } from 'node:crypto';
import { writePool, withTransaction } from './db.js';

export const REUSE_GRACE_MS = 30_000;

export interface FoundToken {
  id: string; company_id: string; user_id: string; family_id: string;
  is_revoked: boolean; replaced_by: string | null; replaced_at: Date | string | null;
  absolute_expiry: Date | string; role: string;
}

export type Verdict = 'rotate' | 'grace' | 'reject';

/** What to do with a presented token. Pure, so the rules are tested on their own. */
export function refreshVerdict(t: FoundToken | undefined, now = new Date()): Verdict {
  if (!t || t.is_revoked || new Date(t.absolute_expiry) < now) return 'reject';
  if (!t.replaced_by) return 'rotate';
  if (t.replaced_at && now.getTime() - new Date(t.replaced_at).getTime() <= REUSE_GRACE_MS) return 'grace';
  return 'reject';
}

export const hashToken = (raw: string) => createHash('sha256').update(raw).digest('hex');

export type RotateResult =
  | { status: 'ok'; verdict: 'rotate' | 'grace'; token: FoundToken; raw: string }
  | { status: 'rejected' };

export async function rotateRefreshToken(raw: string, now = new Date()): Promise<RotateResult> {
  // The primary, not a reader: whether a token was just rotated can't wait on replica lag.
  const found = await writePool.query<FoundToken>(`SELECT * FROM auth_find_refresh_token($1)`, [hashToken(raw)]);
  const token = found.rows[0];
  const verdict = refreshVerdict(token, now);

  if (verdict === 'reject') {
    if (token?.family_id) {
      await withTransaction(token.company_id, (c) =>
        c.query(`UPDATE refresh_tokens SET is_revoked = true WHERE family_id = $1`, [token.family_id]));
    }
    return { status: 'rejected' };
  }

  const newRaw = randomUUID() + randomUUID();
  await withTransaction(token!.company_id, async (c) => {
    const ins = await c.query<{ id: string }>(
      `INSERT INTO refresh_tokens (company_id, user_id, token_hash, family_id, absolute_expiry)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [token!.company_id, token!.user_id, hashToken(newRaw), token!.family_id, token!.absolute_expiry]);
    // The new token replaces whatever was live in the family: the presented
    // one on a normal refresh, or (in the grace case, or two refreshes racing)
    // the token whose response never arrived. One live token per session.
    await c.query(
      `UPDATE refresh_tokens SET replaced_by = $1, replaced_at = NOW()
        WHERE family_id = $2 AND replaced_by IS NULL AND NOT is_revoked AND id <> $1`,
      [ins.rows[0]!.id, token!.family_id]);
  });
  return { status: 'ok', verdict, token: token!, raw: newRaw };
}
