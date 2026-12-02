-- V026: the way into funding, measured. Before someone applies they look at
-- what funding would mean for them, answer three questions for an estimate,
-- and maybe book a call. Those steps are recorded here (applications already
-- record the rest), so the console can show where people drop off — and
-- which Ledger companies are warm.
--
--   funnel_events   source 'app' (a Ledger company, by company) or 'web'
--                   (the public apply site, by an anonymous browser id)
--   platform_contact()  now also says "fees from" when the console hasn't
--                   set one: the lowest rate on the Standard schedule.

CREATE TABLE IF NOT EXISTS funnel_events (
  id              bigserial PRIMARY KEY,
  created_at      timestamptz NOT NULL DEFAULT NOW(),
  source          text NOT NULL CHECK (source IN ('app', 'web')),
  stage           text NOT NULL CHECK (stage IN ('viewed', 'estimated', 'booked_call')),
  company_id      uuid REFERENCES companies(id) ON DELETE CASCADE,
  visitor         text CHECK (visitor IS NULL OR length(visitor) <= 64),
  -- The estimate's answers (stage 'estimated').
  monthly_volume  numeric(15,2) CHECK (monthly_volume IS NULL OR monthly_volume >= 0),
  agencies        text CHECK (agencies IS NULL OR length(agencies) <= 500),
  days_to_pay     int CHECK (days_to_pay IS NULL OR days_to_pay BETWEEN 0 AND 720),
  CONSTRAINT funnel_who CHECK ((source = 'app' AND company_id IS NOT NULL) OR (source = 'web' AND company_id IS NULL AND visitor IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS idx_funnel_events_time ON funnel_events(created_at);
CREATE INDEX IF NOT EXISTS idx_funnel_events_company ON funnel_events(company_id, created_at) WHERE company_id IS NOT NULL;

ALTER TABLE funnel_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE funnel_events FORCE ROW LEVEL SECURITY;
-- The app writes, and only as itself (or anonymously, for the public site);
-- it never reads these back.
DROP POLICY IF EXISTS funnel_events_app_insert ON funnel_events;
CREATE POLICY funnel_events_app_insert ON funnel_events FOR INSERT TO constructpm_app
  WITH CHECK ((source = 'app' AND company_id = current_company_id()) OR (source = 'web' AND company_id IS NULL));
DROP POLICY IF EXISTS funnel_events_admin_read ON funnel_events;
CREATE POLICY funnel_events_admin_read ON funnel_events FOR SELECT TO constructpm_factoring_admin USING (true);
REVOKE ALL ON funnel_events FROM constructpm_app;
GRANT INSERT ON funnel_events TO constructpm_app;
GRANT USAGE ON SEQUENCE funnel_events_id_seq TO constructpm_app;
GRANT SELECT ON funnel_events TO constructpm_factoring_admin;

-- "Fees from": the console's figure, else the lowest rate on the Standard schedule.
DROP FUNCTION IF EXISTS platform_contact();
CREATE FUNCTION platform_contact()
RETURNS TABLE(contact_name text, contact_title text, contact_phone text, contact_email text,
              booking_url text, mailing_address text, fee_from_pct numeric)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp AS $$
  SELECT p.contact_name, p.contact_title, p.contact_phone, p.contact_email, p.booking_url, p.mailing_address,
         COALESCE(p.fee_from_pct, (
           SELECT MIN(t.fee_pct) FROM fee_schedule_tiers t JOIN fee_schedules fs ON fs.id = t.fee_schedule_id
            WHERE fs.name = 'Standard' AND fs.is_template AND fs.retired_at IS NULL AND t.fee_pct > 0))
    FROM platform_settings p WHERE p.id;
$$;
REVOKE ALL ON FUNCTION platform_contact() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION platform_contact() TO constructpm_app, constructpm_factoring_admin;
