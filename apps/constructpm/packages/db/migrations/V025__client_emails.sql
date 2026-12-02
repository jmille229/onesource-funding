-- V025: emails to clients — funding updates as they happen, and a monthly
-- (or weekly) summary of where their invoices stand. Plus One Source's own
-- contact card, set from the console, which the emails and the app show.
--
--   users.summary_emails / funding_emails   each person's choice
--   email_log                               what was sent to whom (never twice)
--   email_outbox_state                      when funding updates started, so
--                                           the first run doesn't email history
--   platform_settings                       One Source's contact card
--
-- The sender runs inside the API on a timer. It finds the companies with
-- something to send through two narrow SECURITY DEFINER functions (company
-- ids only), then reads and writes each company under its own RLS context.

-- ─── Preferences ────────────────────────────────────────────────────────────
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS summary_emails text NOT NULL DEFAULT 'monthly',
  ADD COLUMN IF NOT EXISTS funding_emails boolean NOT NULL DEFAULT true;
DO $$ BEGIN
  ALTER TABLE users ADD CONSTRAINT users_summary_emails_ck CHECK (summary_emails IN ('monthly', 'weekly', 'off'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ─── What was sent ──────────────────────────────────────────────────────────
-- kind: 'summary' (ref = the period, e.g. 2026-11 or 2026-W48) or a funding
-- update (ref = the event or request it was about). The unique key is what
-- makes a resend impossible, even with two API instances racing.
CREATE TABLE IF NOT EXISTS email_log (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id  uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind        text NOT NULL,
  ref         text NOT NULL,
  sent_at     timestamptz NOT NULL DEFAULT NOW(),
  CONSTRAINT email_log_once UNIQUE (user_id, kind, ref)
);
CREATE INDEX IF NOT EXISTS idx_email_log_company ON email_log(company_id, sent_at);
ALTER TABLE email_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE email_log FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS email_log_isolation ON email_log;
CREATE POLICY email_log_isolation ON email_log
  USING (company_id = current_company_id()) WITH CHECK (company_id = current_company_id());
REVOKE ALL ON email_log FROM constructpm_app;
GRANT SELECT, INSERT ON email_log TO constructpm_app;

CREATE TABLE IF NOT EXISTS email_outbox_state (
  id          boolean PRIMARY KEY DEFAULT true CHECK (id),
  started_at  timestamptz NOT NULL DEFAULT NOW()
);
INSERT INTO email_outbox_state (id) VALUES (true) ON CONFLICT DO NOTHING;
REVOKE ALL ON email_outbox_state FROM constructpm_app;
GRANT SELECT ON email_outbox_state TO constructpm_app;

-- Companies with funding activity since p_since (and since updates began).
CREATE OR REPLACE FUNCTION email_activity_companies(p_since timestamptz)
RETURNS TABLE(company_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp AS $$
  WITH s AS (SELECT GREATEST(p_since, (SELECT started_at FROM email_outbox_state)) AS t)
  SELECT e.company_id FROM factoring_events e, s
   WHERE e.created_at >= s.t AND e.event_type IN ('advance', 'payment_received', 'reserve_release')
  UNION
  SELECT r.company_id FROM funding_requests r, s
   WHERE r.requested_at >= s.t OR (r.status = 'declined' AND r.reviewed_at >= s.t);
$$;
REVOKE ALL ON FUNCTION email_activity_companies(timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION email_activity_companies(timestamptz) TO constructpm_app;

-- Companies where someone gets a summary and there are invoices to summarise.
CREATE OR REPLACE FUNCTION email_summary_companies()
RETURNS TABLE(company_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp AS $$
  SELECT DISTINCT u.company_id FROM users u
   WHERE u.summary_emails <> 'off' AND u.is_active AND u.deleted_at IS NULL
     AND EXISTS (SELECT 1 FROM invoices i WHERE i.company_id = u.company_id AND i.deleted_at IS NULL);
$$;
REVOKE ALL ON FUNCTION email_summary_companies() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION email_summary_companies() TO constructpm_app;

-- The unsubscribe link: no session, so the API checks the link's signature
-- and this does the one thing the link allows.
CREATE OR REPLACE FUNCTION email_unsubscribe(p_user uuid, p_kind text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp AS $$
BEGIN
  IF p_kind = 'summary' THEN
    UPDATE users SET summary_emails = 'off' WHERE id = p_user;
  ELSIF p_kind = 'funding' THEN
    UPDATE users SET funding_emails = false WHERE id = p_user;
  ELSE
    RETURN false;
  END IF;
  RETURN FOUND;
END $$;
REVOKE ALL ON FUNCTION email_unsubscribe(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION email_unsubscribe(uuid, text) TO constructpm_app;

-- ─── One Source's contact card ─────────────────────────────────────────────
-- One row, edited in the console. Shown to prospects and clients in the app
-- ("Talk to Justin — book a call") and at the foot of client emails.
CREATE TABLE IF NOT EXISTS platform_settings (
  id               boolean PRIMARY KEY DEFAULT true CHECK (id),
  contact_name     text,
  contact_title    text,
  contact_phone    text,
  contact_email    text,
  booking_url      text,
  mailing_address  text,
  -- "Fees from X%": the lowest rate a client can expect, as quoted to prospects.
  fee_from_pct     numeric(5,2) CHECK (fee_from_pct IS NULL OR (fee_from_pct > 0 AND fee_from_pct < 100)),
  updated_at       timestamptz NOT NULL DEFAULT NOW(),
  updated_by       uuid
);
INSERT INTO platform_settings (id) VALUES (true) ON CONFLICT DO NOTHING;
REVOKE ALL ON platform_settings FROM constructpm_app;
GRANT SELECT, UPDATE ON platform_settings TO constructpm_factoring_admin;

CREATE OR REPLACE FUNCTION platform_contact()
RETURNS TABLE(contact_name text, contact_title text, contact_phone text, contact_email text,
              booking_url text, mailing_address text, fee_from_pct numeric)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp AS $$
  SELECT contact_name, contact_title, contact_phone, contact_email, booking_url, mailing_address, fee_from_pct
    FROM platform_settings WHERE id;
$$;
REVOKE ALL ON FUNCTION platform_contact() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION platform_contact() TO constructpm_app, constructpm_factoring_admin;
