-- ═══════════════════════════════════════════════════════════════════════════
-- V024 — Applying for funding from inside One Source Ledger
-- ═══════════════════════════════════════════════════════════════════════════
-- A company already using One Source Ledger that wants funding now fills in
-- the same application as a prospect on apply.os-funding.com, inside the app,
-- signed in. It lands in the same Applications queue. (It used to send a short
-- enquiry, factoring_onboarding_requests, that the console never showed.)
--
--   source_company_id  the Ledger company that started the application
--   source_user_id     who started it
--
-- Approval turns funding on for that company — not whichever company the
-- contact email happens to match — so the applicant may change the email on
-- the form without the advance book ending up under someone else.
--
-- Who may set them: only a signed-in tenant session, and only to its own
-- company and its own users (the insert policy below). The public start
-- (no app.company_id) can only leave them empty. Neither is updatable by the
-- app role: V013's column grants for UPDATE don't include them.
--
-- How the app finds its application: ledger_application(), which reads the
-- session's own company and returns its latest application — no token. The
-- API then scopes the session to that application id exactly as a resume
-- token would (app.application_id), so every applicant rule from V013 holds.

ALTER TABLE funding_applications
  ADD COLUMN IF NOT EXISTS source_company_id UUID REFERENCES companies(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS source_user_id    UUID REFERENCES users(id) ON DELETE SET NULL;

-- One open application per company: a second "Start" continues the first.
CREATE UNIQUE INDEX IF NOT EXISTS idx_funding_apps_open_per_company
  ON funding_applications(source_company_id)
  WHERE source_company_id IS NOT NULL
    AND status IN ('draft', 'submitted', 'in_review', 'docs_requested');

DROP POLICY IF EXISTS funding_apps_applicant_insert ON funding_applications;
CREATE POLICY funding_apps_applicant_insert ON funding_applications
  FOR INSERT TO constructpm_app
  WITH CHECK (
    id = current_application_id() AND status = 'draft'
    AND company_id IS NULL AND approved_user_id IS NULL
    -- Only the signed-in company itself, and only one of its own users
    -- (users' own policy already limits this lookup to that company).
    AND (source_company_id IS NULL OR source_company_id = current_company_id())
    AND (source_user_id IS NULL OR (
          source_company_id IS NOT NULL
          AND EXISTS (SELECT 1 FROM users u
                       WHERE u.id = source_user_id AND u.company_id = current_company_id())))
  );

-- The signed-in company's latest application, if any. No review notes or
-- decline reasons: those are One Source's.
CREATE OR REPLACE FUNCTION ledger_application()
RETURNS TABLE(id uuid, status application_status, created_at timestamptz,
              submitted_at timestamptz, reviewed_at timestamptz, request_message text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp AS $$
  SELECT a.id, a.status, a.created_at, a.submitted_at, a.reviewed_at, a.request_message
    FROM funding_applications a
   WHERE a.source_company_id = current_company_id()
   ORDER BY a.created_at DESC
   LIMIT 1;
$$;
REVOKE ALL ON FUNCTION ledger_application() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ledger_application() TO constructpm_app;

-- Approval (V013), now preferring the company that applied from the app.
CREATE OR REPLACE FUNCTION application_provision_client(
  p_application_id uuid, p_fee_schedule_id uuid, p_credit_limit numeric
) RETURNS TABLE(company_id uuid, user_id uuid, created_user boolean)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp AS $$
#variable_conflict use_column
DECLARE
  a         funding_applications%ROWTYPE;
  v_company uuid;
  v_user    uuid;
  v_created boolean := false;
  v_slug    text;
BEGIN
  SELECT * INTO a FROM funding_applications WHERE id = p_application_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'application not found' USING ERRCODE = 'no_data_found';
  END IF;
  IF a.status NOT IN ('submitted', 'in_review', 'docs_requested') THEN
    RAISE EXCEPTION 'only a submitted application can be approved (it is %)', a.status
      USING ERRCODE = 'check_violation';
  END IF;

  IF a.source_company_id IS NOT NULL THEN
    -- Applied from inside One Source Ledger: funding goes on for that company.
    -- The login on record is whoever started it, if they're still there; else
    -- the login with the application's email, else the owner.
    v_company := a.source_company_id;
    SELECT u.id INTO v_user
      FROM users u
     WHERE u.company_id = v_company AND u.deleted_at IS NULL
     ORDER BY (u.id = a.source_user_id) DESC,
              (LOWER(u.email) = LOWER(a.contact_email)) DESC,
              (u.role = 'owner') DESC, u.created_at
     LIMIT 1;
    IF v_user IS NULL THEN
      RAISE EXCEPTION 'the company that applied has no active login'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSE
    SELECT u.id, u.company_id INTO v_user, v_company
      FROM users u
     WHERE LOWER(u.email) = LOWER(a.contact_email) AND u.deleted_at IS NULL
     LIMIT 1;
  END IF;

  IF v_user IS NULL THEN
    v_slug := trim(both '-' from lower(regexp_replace(a.legal_name, '[^a-zA-Z0-9]+', '-', 'g')));
    v_slug := left(NULLIF(v_slug, ''), 48);
    v_slug := COALESCE(v_slug, 'client') || '-' || substr(md5(random()::text), 1, 6);
    INSERT INTO companies (name, slug, address_line1, city, state_code, zip, phone)
    VALUES (a.legal_name, v_slug, a.address_line1, a.city, a.state_code, a.zip,
            left(a.contact_phone, 20))
    RETURNING id INTO v_company;
    UPDATE companies SET settings = settings || '{"portal_mode":"funding"}'::jsonb
     WHERE id = v_company;
    INSERT INTO users (company_id, email, password_hash, first_name, last_name, role, phone)
    VALUES (v_company, LOWER(a.contact_email), '!invite-pending', a.contact_first_name,
            a.contact_last_name, 'owner', left(a.contact_phone, 20))
    RETURNING id INTO v_user;
    v_created := true;
  END IF;

  INSERT INTO factoring_clients (company_id, status, default_fee_schedule_id, credit_limit, onboarded_on)
  VALUES (v_company, 'active', p_fee_schedule_id, p_credit_limit, CURRENT_DATE)
  ON CONFLICT (company_id) DO UPDATE SET
    status = 'active',
    default_fee_schedule_id = COALESCE(EXCLUDED.default_fee_schedule_id, factoring_clients.default_fee_schedule_id),
    credit_limit = COALESCE(EXCLUDED.credit_limit, factoring_clients.credit_limit),
    onboarded_on = COALESCE(factoring_clients.onboarded_on, EXCLUDED.onboarded_on),
    updated_at = NOW();

  INSERT INTO file_attachments
    (company_id, entity_type, entity_id, original_name, storage_key, content_type,
     size_bytes, scan_status, uploaded_by)
  SELECT v_company, 'onboarding', a.id, i.original_name, i.storage_key, i.content_type,
         i.size_bytes, 'clean', v_user
    FROM funding_application_items i
   WHERE i.application_id = a.id AND i.kind = 'document' AND i.storage_key IS NOT NULL;

  UPDATE funding_applications
     SET status = 'approved', reviewed_at = NOW(), company_id = v_company,
         approved_user_id = v_user, token_hash = NULL, token_expires_at = NULL
   WHERE id = a.id;

  RETURN QUERY SELECT v_company, v_user, v_created;
END;
$$;
REVOKE ALL ON FUNCTION application_provision_client(uuid, uuid, numeric) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION application_provision_client(uuid, uuid, numeric) TO constructpm_factoring_admin;
