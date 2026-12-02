-- V028: don't sign people out for reloading quickly.
--
-- Refresh tokens rotate, and presenting a rotated token again revokes the
-- whole session (reuse = theft). But a browser that reloads, or loses its
-- connection, while a refresh is in flight never stores the new cookie, and
-- presents the old token again a moment later — signing an ordinary person
-- out. The API now allows that within a few seconds of the rotation (see
-- lib/refresh-tokens.ts); after that, reuse still revokes everything.
--
--   refresh_tokens.replaced_at   when the token was rotated
--   auth_find_refresh_token()    also returns replaced_at

ALTER TABLE refresh_tokens ADD COLUMN IF NOT EXISTS replaced_at timestamptz;

DROP FUNCTION IF EXISTS auth_find_refresh_token(text);
CREATE FUNCTION auth_find_refresh_token(p_hash text)
RETURNS TABLE(id uuid, company_id uuid, user_id uuid, family_id uuid, is_revoked boolean, replaced_by uuid,
              replaced_at timestamptz, absolute_expiry timestamptz, role user_role)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp AS $$
  SELECT rt.id, rt.company_id, rt.user_id, rt.family_id, rt.is_revoked, rt.replaced_by, rt.replaced_at,
         rt.absolute_expiry, u.role
    FROM refresh_tokens rt
    JOIN users u ON u.id = rt.user_id
   WHERE rt.token_hash = p_hash
     AND u.is_active = true
     AND u.deleted_at IS NULL
   LIMIT 1;
$$;
REVOKE ALL ON FUNCTION auth_find_refresh_token(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth_find_refresh_token(text) TO constructpm_app;
