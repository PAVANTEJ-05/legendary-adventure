-- Sound effects (sfx) and Music (bgm) through OpenRouter Seed Audio 1.5
-- (docs/plans/phase-8-sfx-music.md). Reuses the per-item job engine of 0023
-- (billing_details.schema_version = '3') for the PER_OUTPUT_MINUTE audio
-- services, so dispatch, calls, reconciliation and dead-letter are unchanged.
--
-- 1. provider_budgets: a monthly cap per provider, separate from the shared
--    platform_budgets cap (operator, 2026-12-12). OpenRouter spend is held and
--    committed here; every other provider keeps using platform_budgets.
-- 2. lock_generation_provider accepts 'openrouter'.
-- 3. lock_item_job also reaches PER_OUTPUT_MINUTE services that produce audio
--    (sfx, bgm); tts keeps its own schema 1/2 functions.
-- 4. release_item_call_hold and begin_item_job choose the budget by provider.
--    begin_item_job checks a per-minute reservation: one call, and
--    reserved_credits = ceil(held x credits_per_unit / 60 000), where held is
--    billing_details.max_output_ms: the ledger policy's default hold (sfx 30 s,
--    bgm 45 s) when no length was asked, else the asked
--    normalized_input.duration_seconds plus 5 s (sfx, 1-40 s) or 10 s (bgm,
--    20-360 s), at most the provider's maximum.
-- 5. record_item_call_cost: a call's outcome with the provider-reported cost in
--    micro-USD (Seed Audio is metered in seconds, not tokens).
-- 6. record_item_asset: the WAV clip of a SUCCEEDED call of an audio service,
--    at org/{org}/jobs/{job}/attempts/{attempt}/original.wav (the speech clip
--    key, so the library, signed URLs and purge are unchanged), and its
--    job_outputs row. Its measured length may not exceed max_output_ms.
-- 7. close_item_job charges PER_OUTPUT_MINUTE jobs by measured length:
--    min(reserved, ceil(sum duration_ms x credits_per_unit / 60 000)), as TTS
--    (BILLING_PROTOCOL §3); PER_ITEM jobs are charged as before.
-- 8. pricing_rule_ledger_multiplier_guard: a per-minute sfx or bgm price may
--    use a fixed hold (estimation_policy.max_output_ms) instead of a per-token
--    estimate. TTS still needs output_ms_per_input_token; per-item prices still
--    may not have one.
-- 9. job_attempts.budget_month: its foreign key to platform_budgets becomes a
--    trigger that checks the budget table the job's provider draws on.
-- 10. Longer clips (operator, 2026-12-13): an sfx or bgm clip is no longer cut
--    to its hold. close_item_job charges its measured length, up to the
--    job's max_authorized_credits (the provider's 6-minute maximum), and takes
--    what exceeds the hold from the balance in an OVERAGE ledger entry, even
--    below zero. A negative balance blocks new reservations until a grant.
--    credit_accounts.available may go below zero only inside that settlement
--    (credit_accounts_available_guard); jobs may charge past the hold only for
--    sfx and bgm.
-- 11. A sfx or bgm job refused or failed because OpenRouter is paused (or its
--    key failed) gets safe_error_code PROVIDER_UNAVAILABLE, so the UI can say
--    to try again later or contact an admin.
-- Grants live in scripts/runtime-grants.sql.
CREATE TABLE "provider_budgets" (
	"provider" text NOT NULL,
	"month" date NOT NULL,
	"limit_micro_usd" bigint NOT NULL,
	"committed_micro_usd" bigint DEFAULT 0 NOT NULL,
	"reserved_micro_usd" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "provider_budgets_provider_month_pk" PRIMARY KEY("provider","month"),
	CONSTRAINT "provider_budgets_provider_check" CHECK (provider IN ('openrouter')),
	CONSTRAINT "provider_budgets_month_check" CHECK (EXTRACT(day FROM month) = 1),
	CONSTRAINT "provider_budgets_limit_check" CHECK (limit_micro_usd >= 0),
	CONSTRAINT "provider_budgets_committed_check" CHECK (committed_micro_usd >= 0),
	CONSTRAINT "provider_budgets_reserved_check" CHECK (reserved_micro_usd >= 0)
);
--> statement-breakpoint
CREATE TRIGGER provider_budgets_set_updated_at BEFORE UPDATE ON provider_budgets
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION lock_generation_provider(p_provider text) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT COALESCE((SELECT enabled FROM public.provider_controls
                   WHERE provider = p_provider AND p_provider IN ('mock','gemini','openrouter') FOR SHARE), false);
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION lock_item_job(p_job uuid) RETURNS public.jobs
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  job public.jobs%ROWTYPE;
BEGIN
  SELECT j.* INTO job FROM public.jobs j JOIN public.services s ON s.service = j.service
    WHERE j.id = p_job AND j.billing_details->>'schema_version' = '3'
      AND (s.billing_unit = 'PER_ITEM'
        OR (s.billing_unit = 'PER_OUTPUT_MINUTE' AND s.output_kind = 'audio' AND s.service <> 'tts'));
  IF NOT FOUND THEN RETURN NULL; END IF;
  PERFORM 1 FROM public.organizations WHERE id = job.org_id FOR UPDATE;
  IF job.project_id IS NOT NULL THEN
    PERFORM 1 FROM public.projects WHERE org_id = job.org_id AND id = job.project_id FOR SHARE;
  END IF;
  SELECT * INTO job FROM public.jobs WHERE id = p_job FOR UPDATE;
  RETURN job;
END;
$$;
--> statement-breakpoint
-- The budget a provider's spend is held in: provider_budgets for a provider
-- with its own cap, platform_budgets otherwise.
CREATE FUNCTION item_budget_is_provider(p_provider text) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT p_provider = 'openrouter';
$$;
--> statement-breakpoint
-- An attempt's budget_month names a month of the budget its spend is held in:
-- provider_budgets for an OpenRouter job, platform_budgets otherwise. This
-- replaces the foreign key to platform_budgets, which made an OpenRouter job
-- fail in a month without a platform budget row it never draws on.
ALTER TABLE "job_attempts" DROP CONSTRAINT "job_attempts_budget_month_fkey";
--> statement-breakpoint
CREATE FUNCTION job_attempt_budget_month_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_provider text;
BEGIN
  IF NEW.budget_month IS NULL THEN RETURN NULL; END IF;
  SELECT j.billing_details->>'provider' INTO v_provider FROM public.jobs j WHERE j.id = NEW.job_id;
  IF public.item_budget_is_provider(v_provider) THEN
    PERFORM 1 FROM public.provider_budgets b WHERE b.provider = v_provider AND b.month = NEW.budget_month;
  ELSE
    PERFORM 1 FROM public.platform_budgets b WHERE b.month = NEW.budget_month;
  END IF;
  IF NOT FOUND THEN RAISE EXCEPTION 'job attempt budget month has no budget row'
    USING ERRCODE = 'foreign_key_violation'; END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
-- A constraint trigger runs at the end of the statement, as the foreign key's
-- checks did, so one statement may move a month and add its budget row.
CREATE CONSTRAINT TRIGGER job_attempts_budget_month_guard AFTER INSERT OR UPDATE OF budget_month ON job_attempts
  FOR EACH ROW EXECUTE FUNCTION job_attempt_budget_month_guard();
--> statement-breakpoint
-- Returns one call's budget hold and commits its actual cost (NULL: none).
CREATE OR REPLACE FUNCTION release_item_call_hold(p_attempt uuid, p_month date, p_hold bigint, p_actual bigint)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_provider text;
BEGIN
  SELECT j.billing_details->>'provider' INTO STRICT v_provider
    FROM public.job_attempts a JOIN public.jobs j ON j.id = a.job_id WHERE a.id = p_attempt;
  IF public.item_budget_is_provider(v_provider) THEN
    UPDATE public.provider_budgets SET reserved_micro_usd = reserved_micro_usd - p_hold,
      committed_micro_usd = committed_micro_usd + coalesce(p_actual, 0)
      WHERE provider_budgets.provider = v_provider AND month = p_month
        AND reserved_micro_usd >= p_hold;
  ELSE
    UPDATE public.platform_budgets SET reserved_micro_usd = reserved_micro_usd - p_hold,
      committed_micro_usd = committed_micro_usd + coalesce(p_actual, 0)
      WHERE month = p_month AND reserved_micro_usd >= p_hold;
  END IF;
  IF NOT FOUND THEN RAISE EXCEPTION 'invalid item exposure'; END IF;
  UPDATE public.job_attempts SET exposure_micro_usd = exposure_micro_usd - p_hold,
    actual_cost_micro_usd = CASE WHEN p_actual IS NULL THEN actual_cost_micro_usd
      ELSE coalesce(actual_cost_micro_usd, 0) + p_actual END
    WHERE id = p_attempt AND exposure_micro_usd >= p_hold;
  IF NOT FOUND THEN RAISE EXCEPTION 'invalid item attempt exposure'; END IF;
END;
$$;
--> statement-breakpoint
-- 0023's body, with the reservation checked per billing unit and the budget
-- chosen per provider.
CREATE OR REPLACE FUNCTION begin_item_job(p_job uuid, p_lease_seconds integer, p_ceiling bigint)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  job public.jobs%ROWTYPE;
  attempt public.job_attempts%ROWTYPE;
  items integer;
  hold bigint;
  exposure bigint;
  price bigint;
  max_items integer;
  max_output_ms bigint;
  provider_max_ms bigint;
  asked numeric;
  held bigint;
  unit text;
  chosen_month date;
  old_exposure numeric;
  token uuid;
  reason text;
  v_provider text;
BEGIN
  IF p_lease_seconds IS NULL OR p_lease_seconds NOT BETWEEN 151 AND 900
    OR p_ceiling IS NULL OR p_ceiling < 1 THEN RAISE EXCEPTION 'invalid item job authorization'; END IF;
  job := public.lock_item_job(p_job);
  IF job.id IS NULL OR job.status <> 'ACCEPTED' OR job.current_attempt_id IS NOT NULL
    OR job.execution_token IS NOT NULL THEN RETURN NULL; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.credit_reservations WHERE job_id = p_job AND org_id = job.org_id
      AND status = 'RESERVED' AND authorized_amount = job.reserved_credits) THEN RETURN NULL; END IF;

  SELECT l.credits_per_unit, coalesce((l.estimation_policy->>'max_items')::integer, 1),
      (l.estimation_policy->>'max_output_ms')::bigint,
      coalesce((l.estimation_policy->>'provider_max_output_ms')::bigint, 360000), s.billing_unit
    INTO STRICT price, max_items, max_output_ms, provider_max_ms, unit
    FROM public.pricing_rule_ledger l JOIN public.services s ON s.service = job.service
    WHERE l.pricing_rule_id = job.pricing_rule_id AND l.version = job.pricing_version;
  -- The held length: the price's default without an asked length, else the
  -- asked whole seconds (in range) plus the service's padding, at most the
  -- provider's maximum. NULL (refused) for anything else.
  IF NOT (job.normalized_input ? 'duration_seconds') THEN
    held := max_output_ms;
  ELSIF jsonb_typeof(job.normalized_input->'duration_seconds') = 'number' THEN
    asked := (job.normalized_input->>'duration_seconds')::numeric;
    IF asked = trunc(asked) AND ((job.service = 'sfx' AND asked BETWEEN 1 AND 40)
        OR (job.service = 'bgm' AND asked BETWEEN 20 AND 360)) THEN
      held := least((asked + CASE job.service WHEN 'sfx' THEN 5 ELSE 10 END) * 1000, provider_max_ms);
    END IF;
  END IF;
  v_provider := job.billing_details->>'provider';
  items := (job.billing_details->>'items')::integer;
  hold := (job.billing_details->>'item_exposure_micro_usd')::bigint;
  exposure := hold * items;
  IF items IS NULL OR items NOT BETWEEN 1 AND least(max_items, 100) OR hold IS NULL OR hold < 1
    OR (unit = 'PER_ITEM' AND (job.reserved_credits <> price * items
      OR (job.billing_details #>> '{rates,input_micro_usd_per_million}')::numeric IS NULL
      OR (job.billing_details #>> '{rates,output_micro_usd_per_million}')::numeric IS NULL))
    OR (unit = 'PER_OUTPUT_MINUTE' AND (items <> 1 OR held IS NULL OR held < 1
      OR (job.billing_details->>'max_output_ms')::bigint IS DISTINCT FROM held
      OR job.reserved_credits <> ceil(held::numeric * price / 60000)::bigint)) THEN
    reason := 'INVALID_ITEM_PLAN';
  ELSIF job.normalized_input->>'base_voice' IS NOT NULL AND (
    job.normalized_input->>'base_voice' !~ '^([A-Z][a-z]{1,31}|voice_[A-Za-z0-9_-]{1,190})$'
    OR (job.normalized_input->>'base_voice' LIKE 'voice\_%' AND public.find_usable_voice(job.org_id,
        v_provider, job.normalized_input->>'base_voice') IS NULL)) THEN
    -- A stored base voice must still be ACTIVE and usable by the org (own or GLOBAL).
    reason := 'BASE_VOICE_UNAVAILABLE';
  ELSIF exposure > p_ceiling THEN
    reason := 'PROVIDER_EXPOSURE_EXCEEDED';
  ELSIF job.dispatch_deadline <= clock_timestamp() THEN
    reason := 'DISPATCH_DEADLINE_EXCEEDED';
  ELSIF NOT EXISTS (
    SELECT 1 FROM public.organizations o JOIN public.memberships m ON m.org_id = o.id
    JOIN public.users u ON u.id = m.user_id
    WHERE o.id = job.org_id AND o.is_active AND m.user_id = job.requested_by
      AND m.is_active AND m.role = 'OWNER' AND u.is_active FOR SHARE OF u
  ) OR (job.project_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.projects WHERE id = job.project_id AND org_id = job.org_id AND status = 'ACTIVE'
  )) THEN
    reason := 'GENERATION_ACCESS_REVOKED';
  ELSIF NOT EXISTS (SELECT 1 FROM public.pricing_rules WHERE id = job.pricing_rule_id AND enabled
      AND pricing_rules.provider = v_provider FOR SHARE) THEN
    reason := 'MODEL_DISABLED';
  ELSIF NOT public.lock_generation_provider(v_provider) THEN
    reason := 'PROVIDER_PAUSED';
  END IF;

  IF reason IS NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('film-assets:platform-budget-submission', 0));
    chosen_month := date_trunc('month', clock_timestamp() AT TIME ZONE 'UTC')::date;
    IF public.item_budget_is_provider(v_provider) THEN
      SELECT coalesce(sum(reserved_micro_usd), 0) INTO old_exposure
        FROM public.provider_budgets b WHERE b.provider = v_provider AND month < chosen_month;
      UPDATE public.provider_budgets b SET reserved_micro_usd = reserved_micro_usd + exposure
        WHERE b.provider = v_provider AND month = chosen_month
          AND committed_micro_usd::numeric + reserved_micro_usd + old_exposure + exposure <= limit_micro_usd;
    ELSE
      SELECT coalesce(sum(reserved_micro_usd), 0) INTO old_exposure
        FROM public.platform_budgets WHERE month < chosen_month;
      UPDATE public.platform_budgets SET reserved_micro_usd = reserved_micro_usd + exposure
        WHERE month = chosen_month
          AND committed_micro_usd::numeric + reserved_micro_usd + old_exposure + exposure <= limit_micro_usd;
    END IF;
    IF NOT FOUND THEN reason := 'PROVIDER_BUDGET_UNAVAILABLE'; END IF;
  END IF;
  IF reason IS NOT NULL THEN
    PERFORM public.release_mock_job_hold(job, reason);
    -- Users of a paused OpenRouter are told to retry later (the UI's wording).
    IF reason = 'PROVIDER_PAUSED' AND job.service IN ('sfx','bgm') THEN
      UPDATE public.jobs SET safe_error_code = 'PROVIDER_UNAVAILABLE' WHERE id = p_job;
    END IF;
    RETURN NULL;
  END IF;
  -- Recheck after the shared budget write, which can wait on settlement.
  IF job.dispatch_deadline <= clock_timestamp() THEN
    RAISE EXCEPTION 'item job authorization expired before submission';
  END IF;

  INSERT INTO public.job_attempts(job_id, phase, cost_status, budget_month, estimated_cost_micro_usd,
      exposure_micro_usd, submitted_at)
    VALUES (p_job, 'SUBMITTING', 'EXPOSED', chosen_month, exposure, exposure, clock_timestamp())
    RETURNING * INTO attempt;
  INSERT INTO public.job_calls(attempt_id, job_id, ordinal, hold_micro_usd)
    SELECT attempt.id, p_job, n, hold FROM generate_series(0, items - 1) AS n;
  token := gen_random_uuid();
  UPDATE public.jobs SET status = 'PROCESSING', current_attempt_id = attempt.id, execution_token = token,
    lease_expires_at = clock_timestamp() + make_interval(secs => p_lease_seconds), dispatch_retry_after = NULL
    WHERE id = p_job;
  RETURN jsonb_build_object('attempt_id', attempt.id, 'token', token, 'org_id', job.org_id,
    'service', job.service, 'items', items, 'input', job.normalized_input, 'billing', job.billing_details);
END;
$$;
--> statement-breakpoint
-- One call's outcome with its provider-reported cost: succeeded (provider_ref
-- and cost), failed (error code, optional cost: a clip that came back unusable
-- was still billed), unknown (SUBMITTED only, no cost), credential_error
-- (pauses the provider). p_usage is evidence only (e.g. billed duration, the
-- cost source). SUBMITTED or UNKNOWN calls can be resolved.
CREATE FUNCTION record_item_call_cost(
  p_job uuid, p_attempt uuid, p_token uuid, p_ordinal integer, p_result text, p_provider_ref text,
  p_actual_micro_usd bigint, p_usage jsonb, p_error_code text
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  job public.jobs%ROWTYPE;
  attempt public.job_attempts%ROWTYPE;
  call public.job_calls%ROWTYPE;
BEGIN
  IF p_result IS NULL OR p_result NOT IN ('succeeded','failed','unknown','credential_error')
    OR (p_result = 'succeeded' AND (p_provider_ref IS NULL OR length(p_provider_ref) NOT BETWEEN 1 AND 200
        OR p_actual_micro_usd IS NULL))
    OR (p_result <> 'succeeded' AND p_provider_ref IS NOT NULL)
    OR (p_result = 'failed' AND (p_error_code IS NULL OR p_error_code !~ '^[A-Z][A-Z0-9_]{1,63}$'))
    OR (p_result <> 'failed' AND p_error_code IS NOT NULL)
    OR (p_result IN ('unknown','credential_error') AND (p_actual_micro_usd IS NOT NULL OR p_usage IS NOT NULL))
    OR p_actual_micro_usd NOT BETWEEN 0 AND 100000000
    OR (p_usage IS NOT NULL AND jsonb_typeof(p_usage) <> 'object')
  THEN RAISE EXCEPTION 'invalid item call outcome'; END IF;

  job := public.lock_item_job(p_job);
  IF public.item_owns_job(job, p_attempt, p_token) IS DISTINCT FROM TRUE THEN RETURN 'stale'; END IF;
  SELECT * INTO STRICT attempt FROM public.job_attempts WHERE id = p_attempt AND job_id = p_job FOR UPDATE;
  SELECT * INTO call FROM public.job_calls WHERE attempt_id = p_attempt AND ordinal = p_ordinal FOR UPDATE;
  IF NOT FOUND OR call.state NOT IN ('SUBMITTED','UNKNOWN')
    OR (p_result = 'unknown' AND call.state <> 'SUBMITTED') THEN RETURN 'stale'; END IF;
  IF p_result = 'unknown' THEN
    UPDATE public.job_calls SET state = 'UNKNOWN' WHERE attempt_id = p_attempt AND ordinal = p_ordinal;
    RETURN 'recorded';
  END IF;

  PERFORM 1 FROM public.provider_controls WHERE provider = job.billing_details->>'provider' FOR UPDATE;
  PERFORM public.release_item_call_hold(p_attempt, attempt.budget_month, call.hold_micro_usd,
    coalesce(p_actual_micro_usd, 0));
  UPDATE public.job_calls SET
    state = CASE WHEN p_result = 'succeeded' THEN 'SUCCEEDED' ELSE 'FAILED' END,
    actual_micro_usd = coalesce(p_actual_micro_usd, 0), provider_ref = p_provider_ref, usage = p_usage,
    error_code = CASE p_result WHEN 'failed' THEN p_error_code
      WHEN 'credential_error' THEN 'PROVIDER_CREDENTIAL_ERROR' END,
    finished_at = clock_timestamp()
    WHERE attempt_id = p_attempt AND ordinal = p_ordinal;
  IF p_result = 'credential_error' THEN
    PERFORM public.record_generation_provider_incident(job.billing_details->>'provider',
      'PROVIDER_CREDENTIAL_ERROR', p_attempt);
    RETURN 'provider_paused';
  END IF;
  RETURN 'recorded';
END;
$$;
--> statement-breakpoint
-- The WAV clip of a SUCCEEDED call of an audio service, and its job_outputs
-- row. 16-bit PCM; duration_ms = ceil(frames x 1000 / sample rate), at most the
-- provider's maximum (billing_details.provider_max_output_ms, default 6 min).
-- Idempotent: a recorded call returns its asset.
CREATE FUNCTION record_item_asset(
  p_job uuid, p_attempt uuid, p_token uuid, p_ordinal integer, p_key text, p_bytes bigint,
  p_sha256 text, p_frames bigint, p_sample_rate integer, p_channels integer
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  job public.jobs%ROWTYPE;
  call public.job_calls%ROWTYPE;
  asset uuid;
  duration bigint;
BEGIN
  IF p_bytes IS NULL OR p_bytes < 45 OR p_sha256 IS NULL OR p_sha256 !~ '^[0-9a-f]{64}$'
    OR p_frames IS NULL OR p_frames < 1 OR p_sample_rate IS NULL OR p_sample_rate NOT BETWEEN 8000 AND 192000
    OR p_channels IS NULL OR p_channels NOT BETWEEN 1 AND 2
    OR p_bytes < 44 + p_frames * p_channels * 2 THEN
    RAISE EXCEPTION 'invalid item audio';
  END IF;
  job := public.lock_item_job(p_job);
  IF public.item_owns_job(job, p_attempt, p_token) IS DISTINCT FROM TRUE THEN RETURN NULL; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.services WHERE service = job.service AND output_kind = 'audio'
      AND billing_unit = 'PER_OUTPUT_MINUTE') THEN
    RAISE EXCEPTION 'service does not produce audio clips';
  END IF;
  SELECT * INTO call FROM public.job_calls WHERE attempt_id = p_attempt AND ordinal = p_ordinal FOR UPDATE;
  IF NOT FOUND OR call.state <> 'SUCCEEDED' THEN RETURN NULL; END IF;
  SELECT asset_id INTO asset FROM public.job_outputs WHERE attempt_id = p_attempt AND ordinal = p_ordinal;
  IF FOUND THEN RETURN asset; END IF;
  IF p_ordinal <> 0 OR p_key IS DISTINCT FROM 'org/' || job.org_id || '/jobs/' || p_job || '/attempts/'
      || p_attempt || '/original.wav' THEN
    RAISE EXCEPTION 'invalid item audio key';
  END IF;
  duration := ceil(p_frames::numeric * 1000 / p_sample_rate)::bigint;
  IF duration > coalesce((job.billing_details->>'provider_max_output_ms')::bigint, 360000) THEN
    RAISE EXCEPTION 'item audio exceeds the provider maximum';
  END IF;
  INSERT INTO public.assets
    (org_id, job_id, attempt_id, project_id, media_type, s3_key, title, mime_type, bytes, checksum_sha256, details)
    VALUES (job.org_id, p_job, p_attempt, job.project_id, 'audio', p_key,
      CASE job.service WHEN 'sfx' THEN 'Sound effect' WHEN 'bgm' THEN 'Music' ELSE 'Generated audio' END,
      'audio/wav', p_bytes, p_sha256,
      jsonb_build_object('duration_ms', duration, 'frames', p_frames, 'sample_rate_hz', p_sample_rate,
        'channels', p_channels, 'bits_per_sample', 16))
    RETURNING id INTO asset;
  UPDATE public.job_attempts SET result_s3_key = p_key WHERE id = p_attempt;
  INSERT INTO public.job_outputs (job_id, attempt_id, ordinal, kind, asset_id)
    VALUES (p_job, p_attempt, p_ordinal, 'audio', asset);
  RETURN asset;
END;
$$;
--> statement-breakpoint
-- Ends a per-item job. A created item is a SUCCEEDED call with its output
-- recorded. PER_ITEM: charge = credits_per_unit x created, capped at the hold.
-- PER_OUTPUT_MINUTE: charge = ceil(measured ms x credits_per_unit / 60 000),
-- rounded once, capped at max_authorized_credits: up to the hold it is settled
-- in one SETTLE; past it the whole hold is settled and the rest is taken from
-- the balance in one OVERAGE entry, which may leave it below zero. With
-- nothing created the whole hold is released. Calls still in doubt stay
-- UNKNOWN and keep their budget exposure for cost review.
CREATE OR REPLACE FUNCTION close_item_job(p_job public.jobs, p_attempt public.job_attempts, p_reason text)
RETURNS text LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  created integer;
  in_doubt boolean;
  price bigint;
  unit text;
  measured_ms numeric;
  charge bigint;
  released bigint;
  overage bigint := 0;
BEGIN
  PERFORM public.cancel_item_calls(p_attempt);
  UPDATE public.job_calls SET state = 'UNKNOWN' WHERE attempt_id = p_attempt.id AND state = 'SUBMITTED';
  SELECT count(*) INTO created FROM public.job_calls c
    WHERE c.attempt_id = p_attempt.id AND c.state = 'SUCCEEDED'
      AND EXISTS (SELECT 1 FROM public.job_outputs o WHERE o.attempt_id = c.attempt_id AND o.ordinal = c.ordinal);
  SELECT EXISTS (SELECT 1 FROM public.job_calls WHERE attempt_id = p_attempt.id AND state = 'UNKNOWN')
    INTO in_doubt;
  UPDATE public.job_attempts SET
    phase = CASE WHEN created > 0 THEN 'SUCCEEDED' WHEN in_doubt THEN 'UNKNOWN' ELSE 'REJECTED' END,
    -- From 0024: money still held means the provider cost is not known yet.
    cost_status = CASE WHEN exposure_micro_usd > 0 THEN 'UNKNOWN'
      WHEN actual_cost_micro_usd IS NOT NULL THEN 'CONFIRMED' ELSE 'NOT_BILLABLE' END,
    failure_code = CASE WHEN created = 0 THEN coalesce(p_reason, 'PROVIDER_REJECTED') ELSE p_reason END,
    finished_at = clock_timestamp()
    WHERE id = p_attempt.id;

  IF created = 0 THEN
    PERFORM public.release_mock_job_hold(p_job, coalesce(p_reason, 'PROVIDER_REJECTED'));
    IF p_job.service IN ('sfx','bgm') AND EXISTS (SELECT 1 FROM public.job_calls
        WHERE attempt_id = p_attempt.id AND error_code = 'PROVIDER_CREDENTIAL_ERROR') THEN
      UPDATE public.jobs SET safe_error_code = 'PROVIDER_UNAVAILABLE' WHERE id = p_job.id;
    END IF;
    RETURN 'refunded';
  END IF;

  SELECT l.credits_per_unit, s.billing_unit INTO STRICT price, unit
    FROM public.pricing_rule_ledger l JOIN public.services s ON s.service = p_job.service
    WHERE l.pricing_rule_id = p_job.pricing_rule_id AND l.version = p_job.pricing_version;
  IF unit = 'PER_OUTPUT_MINUTE' THEN
    SELECT sum((a.details->>'duration_ms')::numeric) INTO STRICT measured_ms
      FROM public.job_outputs o JOIN public.assets a ON a.id = o.asset_id
      WHERE o.attempt_id = p_attempt.id;
    charge := least(p_job.max_authorized_credits::numeric, ceil(measured_ms * price / 60000))::bigint;
    overage := greatest(charge - p_job.reserved_credits, 0);
  ELSE
    charge := least(p_job.reserved_credits::numeric, price::numeric * created)::bigint;
  END IF;
  released := greatest(p_job.reserved_credits - charge, 0);
  -- The only place a balance may fall below zero (credit_accounts_available_guard).
  IF overage > 0 THEN
    PERFORM set_config('film_assets.credit_overage_org', p_job.org_id::text, true);
  END IF;
  UPDATE public.credit_accounts SET available = available + released - overage,
      reserved = reserved - p_job.reserved_credits
    WHERE org_id = p_job.org_id AND reserved >= p_job.reserved_credits
      AND available <= 9223372036854775807 - released
      AND available >= -9223372036854775807 + overage;
  IF NOT FOUND THEN RAISE EXCEPTION 'invalid settlement wallet'; END IF;
  IF overage > 0 THEN
    PERFORM set_config('film_assets.credit_overage_org', '', true);
  END IF;
  UPDATE public.credit_reservations SET status = 'SETTLED', settled_amount = charge - overage
    WHERE job_id = p_job.id AND org_id = p_job.org_id AND status = 'RESERVED'
      AND authorized_amount = p_job.reserved_credits;
  IF NOT FOUND THEN RAISE EXCEPTION 'invalid settlement reservation'; END IF;
  INSERT INTO public.credit_ledger
    (org_id, job_id, kind, available_delta, reserved_delta, operation_key, actor_type, reason_code)
    VALUES (p_job.org_id, p_job.id, 'SETTLE', released, -p_job.reserved_credits,
      'settle:' || p_job.id::text, 'SYSTEM',
      CASE unit WHEN 'PER_OUTPUT_MINUTE' THEN 'VERIFIED_WAV' ELSE 'VERIFIED_ITEMS' END);
  IF overage > 0 THEN
    INSERT INTO public.credit_ledger
      (org_id, job_id, kind, available_delta, reserved_delta, operation_key, actor_type, reason_code)
      VALUES (p_job.org_id, p_job.id, 'OVERAGE', -overage, 0,
        'overage:' || p_job.id::text, 'SYSTEM', 'LONGER_OUTPUT');
  END IF;
  UPDATE public.jobs SET status = 'COMPLETED', charged_credits = charge, finished_at = clock_timestamp(),
    lease_expires_at = NULL, execution_token = NULL, dispatch_retry_after = NULL,
    internal_error_code = p_reason
    WHERE id = p_job.id;
  RETURN 'settled';
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION pricing_rule_ledger_multiplier_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  rule_unit text;
  rule_service text;
BEGIN
  SELECT billing_unit, service INTO rule_unit, rule_service FROM pricing_rules WHERE id = NEW.pricing_rule_id;
  IF rule_unit = 'PER_OUTPUT_MINUTE' AND NEW.output_ms_per_input_token IS NULL AND rule_service <> 'tts'
    AND jsonb_typeof(NEW.estimation_policy->'max_output_ms') = 'number'
    AND (NEW.estimation_policy->>'max_output_ms')::numeric BETWEEN 1000 AND 360000
    AND (NEW.estimation_policy->>'max_output_ms')::numeric = trunc((NEW.estimation_policy->>'max_output_ms')::numeric)
  THEN RETURN NEW; END IF;
  IF (rule_unit = 'PER_OUTPUT_MINUTE') <> (NEW.output_ms_per_input_token IS NOT NULL) THEN
    RAISE EXCEPTION 'output_ms_per_input_token is required for per-minute prices (tts; sfx and bgm unless they set a fixed estimation_policy.max_output_ms of 1-360 s) and must be empty for per-item prices (voice_design)';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
-- 10. Longer sfx and bgm clips: OVERAGE ledger entries, charges past the hold,
-- and a balance below zero only inside close_item_job.
ALTER TABLE credit_ledger DROP CONSTRAINT credit_ledger_kind_check;
--> statement-breakpoint
ALTER TABLE credit_ledger ADD CONSTRAINT credit_ledger_kind_check
  CHECK (kind = ANY (ARRAY['GRANT'::text, 'RESERVE'::text, 'SETTLE'::text, 'RELEASE'::text, 'ADJUST'::text, 'OVERAGE'::text]));
--> statement-breakpoint
ALTER TABLE credit_ledger DROP CONSTRAINT credit_ledger_shape_ck;
--> statement-breakpoint
ALTER TABLE credit_ledger ADD CONSTRAINT credit_ledger_shape_ck CHECK (((kind = 'GRANT'::text) AND (available_delta > 0) AND (reserved_delta = 0) AND (job_id IS NULL)) OR ((kind = 'RESERVE'::text) AND (available_delta < 0) AND (reserved_delta = (- available_delta)) AND (job_id IS NOT NULL)) OR ((kind = 'SETTLE'::text) AND (reserved_delta < 0) AND (available_delta >= 0) AND (available_delta <= (- reserved_delta)) AND (job_id IS NOT NULL)) OR ((kind = 'RELEASE'::text) AND (reserved_delta < 0) AND (available_delta = (- reserved_delta)) AND (job_id IS NOT NULL)) OR ((kind = 'ADJUST'::text) AND (reserved_delta = 0) AND (job_id IS NULL)) OR ((kind = 'OVERAGE'::text) AND (available_delta < 0) AND (reserved_delta = 0) AND (job_id IS NOT NULL)));
--> statement-breakpoint
ALTER TABLE jobs DROP CONSTRAINT jobs_charge_within_reserved_ck;
--> statement-breakpoint
ALTER TABLE jobs ADD CONSTRAINT jobs_charge_within_reserved_ck CHECK ((charged_credits IS NULL) OR (charged_credits <= reserved_credits) OR ((service = ANY (ARRAY['sfx'::text, 'bgm'::text])) AND (charged_credits <= max_authorized_credits)));
--> statement-breakpoint
CREATE INDEX credit_ledger_org_overage_idx ON credit_ledger USING btree (org_id, id DESC)
  WHERE kind = 'OVERAGE'::text;
--> statement-breakpoint
ALTER TABLE credit_accounts DROP CONSTRAINT credit_accounts_available_check;
--> statement-breakpoint
-- A balance may fall below zero only in close_item_job's overage settlement,
-- which names the org in film_assets.credit_overage_org for that one update.
CREATE FUNCTION credit_accounts_available_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.available < 0 AND (TG_OP = 'INSERT' OR NEW.available < OLD.available)
    AND coalesce(current_setting('film_assets.credit_overage_org', true), '') IS DISTINCT FROM NEW.org_id::text THEN
    RAISE EXCEPTION 'credit balance may not go below zero' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER credit_accounts_available_guard BEFORE INSERT OR UPDATE OF available ON credit_accounts
  FOR EACH ROW EXECUTE FUNCTION credit_accounts_available_guard();
--> statement-breakpoint
REVOKE ALL ON FUNCTION item_budget_is_provider(text), job_attempt_budget_month_guard(), credit_accounts_available_guard(), record_item_call_cost(uuid,uuid,uuid,integer,text,text,bigint,jsonb,text),
  record_item_asset(uuid,uuid,uuid,integer,text,bigint,text,bigint,integer,integer) FROM PUBLIC;
