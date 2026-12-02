-- ═══════════════════════════════════════════════════════════════════════════
-- V025 — Reloading mid-refresh no longer signs the user out
-- ═══════════════════════════════════════════════════════════════════════════
-- Refresh tokens rotate on every use, and a token presented after it has been
-- rotated is treated as stolen: the whole family is revoked. But a browser can
-- lose a rotated token without anyone stealing it. Reload while the page's
-- POST /api/auth/refresh is in flight, and the server may already have
-- rotated the token while the response carrying the new cookie is discarded.
-- The reloaded page then presents the old token and lands on /login. Two tabs
-- restoring at once (a browser reopening its tabs) race in the same way.
--
-- auth_rotate_refresh_token() now does the whole refresh, one request per
-- family at a time:
--
--   * A live token is rotated. Its successor is inserted, and the token is
--     marked replaced, with rotated_at (new) recording when.
--   * A token rotated less than 60 seconds ago gets the family's CURRENT token
--     back, not a new one. Nothing is minted, so every request that raced or
--     lost its response ends up holding the same cookie, and the session
--     carries on.
--   * Any other rotated token, and any revoked or expired token or deactivated
--     user, revokes the family, as before.
--
-- The window runs from the presented token's own rotation, and a grace hit
-- never extends it. So a stolen token is usable for at most a minute after its
-- owner used it, and the first time the two holders diverge after that, the
-- family is revoked.
--
-- How the current token is handed back without being stored: a successor is
-- not random but HMAC(server key, previous token), computed by the API. The
-- API passes the hashes of the next few successors of the token it was given
-- (p_successors). The function follows replaced_by from the presented token,
-- and returns the current one only if every step matches; `step` tells the API
-- which of its derived tokens that is. The database still sees only SHA-256
-- hashes, and without the server key a token says nothing about the next one.
--
-- Compatible with the previous API build after a rollback (deploy.sh
-- --rollback keeps the database): auth_find_refresh_token stays, and a token
-- rotated by that build has a NULL rotated_at, so it gets no grace.
-- ═══════════════════════════════════════════════════════════════════════════

ALTER TABLE refresh_tokens ADD COLUMN IF NOT EXISTS rotated_at TIMESTAMPTZ;

-- Tokens rotated before now were rotated when their successor was created.
UPDATE refresh_tokens p
   SET rotated_at = s.created_at
  FROM refresh_tokens s
 WHERE s.id = p.replaced_by AND p.rotated_at IS NULL;

CREATE OR REPLACE FUNCTION auth_rotate_refresh_token(p_hash text, p_successors text[])
RETURNS TABLE(outcome text, step int, user_id uuid, company_id uuid, role user_role)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp AS $$
#variable_conflict use_column
DECLARE
  t         refresh_tokens%ROWTYPE;
  cur       refresh_tokens%ROWTYPE;
  v_role    user_role;
  v_live    boolean;
  v_next    uuid;
  v_outcome text := 'invalid';
BEGIN
  IF coalesce(array_length(p_successors, 1), 0) < 1 THEN
    RAISE EXCEPTION 'p_successors must hold at least the next token''s hash';
  END IF;

  SELECT * INTO t FROM refresh_tokens rt WHERE rt.token_hash = p_hash;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'invalid'::text, NULL::int, NULL::uuid, NULL::uuid, NULL::user_role;
    RETURN;
  END IF;

  -- One refresh per family at a time. Then read the token again: a request
  -- racing this one may have rotated it while this one waited.
  PERFORM pg_advisory_xact_lock(hashtextextended('refresh_tokens.family:' || t.family_id::text, 0));
  SELECT * INTO t FROM refresh_tokens rt WHERE rt.id = t.id;

  -- Deactivation ends the session, inside the window as anywhere else (V009).
  SELECT u.role, (u.is_active AND u.deleted_at IS NULL) INTO v_role, v_live
    FROM users u WHERE u.id = t.user_id;

  IF v_live AND NOT t.is_revoked AND t.absolute_expiry > now() THEN
    IF t.replaced_by IS NULL THEN
      INSERT INTO refresh_tokens (company_id, user_id, token_hash, family_id, absolute_expiry)
      VALUES (t.company_id, t.user_id, p_successors[1], t.family_id, t.absolute_expiry)
      RETURNING id INTO v_next;
      UPDATE refresh_tokens rt SET replaced_by = v_next, rotated_at = now() WHERE rt.id = t.id;
      RETURN QUERY SELECT 'rotated'::text, 1, t.user_id, t.company_id, v_role;
      RETURN;
    END IF;

    -- Already rotated: forgiven only inside the window, and only if the chain
    -- from it to the current token is the one the API derived.
    IF t.rotated_at > now() - interval '60 seconds' THEN
      cur := t;
      FOR i IN 1 .. array_length(p_successors, 1) LOOP
        SELECT * INTO cur FROM refresh_tokens rt WHERE rt.id = cur.replaced_by;
        EXIT WHEN cur.token_hash IS DISTINCT FROM p_successors[i] OR cur.is_revoked;
        IF cur.replaced_by IS NULL THEN
          RETURN QUERY SELECT 'grace'::text, i, t.user_id, t.company_id, v_role;
          RETURN;
        END IF;
      END LOOP;
    END IF;
    v_outcome := 'reused';
  END IF;

  -- Reuse, or a revoked, expired or deactivated session: end the whole family.
  UPDATE refresh_tokens rt SET is_revoked = true WHERE rt.family_id = t.family_id AND NOT rt.is_revoked;
  RETURN QUERY SELECT v_outcome, NULL::int, t.user_id, t.company_id, v_role;
END;
$$;

REVOKE ALL ON FUNCTION auth_rotate_refresh_token(text, text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth_rotate_refresh_token(text, text[]) TO constructpm_app;
