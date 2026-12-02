-- V027: a funding client sees its own terms, and where each request stands.
--
--   client_fee_terms()               the company's advance rate, recourse days
--                                    and fee tiers (its default schedule), for
--                                    "Your terms" and the fee estimate when it
--                                    requests funding. Fee schedules are
--                                    otherwise operator-only.
--   funding_requests.review_started_at   set when an operator first opens the
--                                    request, so the client's timeline reads
--                                    Requested → In review → Funded with times.

ALTER TABLE funding_requests ADD COLUMN IF NOT EXISTS review_started_at timestamptz;

CREATE OR REPLACE FUNCTION client_fee_terms()
RETURNS TABLE(advance_rate_pct numeric, recourse_days int, tier_mode text, credit_limit numeric, tiers jsonb)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp AS $$
  SELECT fs.advance_rate_pct, fs.recourse_days, fs.tier_mode::text, fc.credit_limit,
         COALESCE((SELECT jsonb_agg(jsonb_build_object('from_day', t.from_day, 'to_day', t.to_day, 'fee_pct', t.fee_pct) ORDER BY t.from_day)
                     FROM fee_schedule_tiers t WHERE t.fee_schedule_id = fs.id), '[]'::jsonb)
    FROM factoring_clients fc
    JOIN fee_schedules fs ON fs.id = fc.default_fee_schedule_id
   WHERE fc.company_id = current_company_id();
$$;
REVOKE ALL ON FUNCTION client_fee_terms() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION client_fee_terms() TO constructpm_app;
