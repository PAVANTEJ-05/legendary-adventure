-- A provider call can succeed even when no usage evidence is available.
ALTER TABLE "job_calls" DROP CONSTRAINT "job_calls_lifecycle_ck";
--> statement-breakpoint
ALTER TABLE "job_calls" ADD CONSTRAINT "job_calls_lifecycle_ck" CHECK (
      ((state = 'PLANNED') <= (submitted_at IS NULL))
      AND ((state IN ('SUBMITTED','SUCCEEDED','UNKNOWN')) <= (submitted_at IS NOT NULL))
      AND ((state IN ('SUCCEEDED','FAILED')) = (finished_at IS NOT NULL))
      AND ((actual_micro_usd IS NOT NULL) <= (state IN ('SUCCEEDED','FAILED')))
      AND ((state = 'FAILED') <= (actual_micro_usd IS NOT NULL))
      AND ((state = 'SUCCEEDED' AND usage IS NOT NULL) <= (actual_micro_usd IS NOT NULL))
      AND ((state = 'SUCCEEDED') = (provider_ref IS NOT NULL))
      AND ((state = 'FAILED') = (error_code IS NOT NULL)));
--> statement-breakpoint
CREATE OR REPLACE FUNCTION record_item_call(
  p_job uuid, p_attempt uuid, p_token uuid, p_ordinal integer, p_result text, p_provider_ref text,
  p_input_tokens integer, p_output_tokens integer, p_thought_tokens integer, p_error_code text
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  job public.jobs%ROWTYPE;
  attempt public.job_attempts%ROWTYPE;
  call public.job_calls%ROWTYPE;
  metered boolean := num_nonnulls(p_input_tokens, p_output_tokens, p_thought_tokens) > 0;
  actual bigint;
BEGIN
  IF p_result IS NULL OR p_result NOT IN ('succeeded','failed','unknown','credential_error')
    OR (p_result = 'succeeded' AND (p_provider_ref IS NULL OR length(p_provider_ref) NOT BETWEEN 1 AND 200
        OR (metered AND (p_input_tokens IS NULL OR p_output_tokens IS NULL))))
    OR (p_result <> 'succeeded' AND p_provider_ref IS NOT NULL)
    OR (p_result = 'failed' AND (p_error_code IS NULL OR p_error_code !~ '^[A-Z][A-Z0-9_]{1,63}$'))
    OR (p_result <> 'failed' AND p_error_code IS NOT NULL)
    OR (p_result IN ('unknown','credential_error') AND metered)
    OR p_input_tokens NOT BETWEEN 0 AND 100000000 OR p_output_tokens NOT BETWEEN 0 AND 100000000
    OR p_thought_tokens NOT BETWEEN 0 AND 100000000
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

  actual := CASE WHEN metered THEN ceil((
      coalesce(p_input_tokens, 0)::numeric * (job.billing_details #>> '{rates,input_micro_usd_per_million}')::numeric
      + (coalesce(p_output_tokens, 0) + coalesce(p_thought_tokens, 0))::numeric
        * (job.billing_details #>> '{rates,output_micro_usd_per_million}')::numeric) / 1000000)::bigint
    WHEN p_result = 'succeeded' AND job.billing_details->>'provider' = 'gemini' THEN NULL
    ELSE 0 END;
  IF metered AND actual IS NULL THEN RAISE EXCEPTION 'invalid item call rates'; END IF;
  PERFORM 1 FROM public.provider_controls WHERE provider = job.billing_details->>'provider' FOR UPDATE;
  -- A recovered voice can be delivered without usage evidence. Retain the
  -- original exposure until its cost can be reviewed.
  IF actual IS NOT NULL THEN
    PERFORM public.release_item_call_hold(p_attempt, attempt.budget_month, call.hold_micro_usd, actual);
  END IF;
  UPDATE public.job_calls SET
    state = CASE WHEN p_result = 'succeeded' THEN 'SUCCEEDED' ELSE 'FAILED' END,
    actual_micro_usd = actual, provider_ref = p_provider_ref,
    usage = CASE WHEN metered THEN jsonb_strip_nulls(jsonb_build_object('input_tokens', p_input_tokens,
      'output_tokens', p_output_tokens, 'thought_tokens', p_thought_tokens)) END,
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
CREATE OR REPLACE FUNCTION close_item_job(p_job public.jobs, p_attempt public.job_attempts, p_reason text)
RETURNS text LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  created integer;
  in_doubt boolean;
  price bigint;
  charge bigint;
  released bigint;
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
    cost_status = CASE WHEN exposure_micro_usd > 0 THEN 'UNKNOWN'
      WHEN actual_cost_micro_usd IS NOT NULL THEN 'CONFIRMED' ELSE 'NOT_BILLABLE' END,
    failure_code = CASE WHEN created = 0 THEN coalesce(p_reason, 'PROVIDER_REJECTED') ELSE p_reason END,
    finished_at = clock_timestamp()
    WHERE id = p_attempt.id;

  IF created = 0 THEN
    PERFORM public.release_mock_job_hold(p_job, coalesce(p_reason, 'PROVIDER_REJECTED'));
    RETURN 'refunded';
  END IF;

  SELECT credits_per_unit INTO STRICT price FROM public.pricing_rule_ledger
    WHERE pricing_rule_id = p_job.pricing_rule_id AND version = p_job.pricing_version;
  charge := least(p_job.reserved_credits::numeric, price::numeric * created)::bigint;
  released := p_job.reserved_credits - charge;
  UPDATE public.credit_accounts SET available = available + released, reserved = reserved - p_job.reserved_credits
    WHERE org_id = p_job.org_id AND reserved >= p_job.reserved_credits
      AND available <= 9223372036854775807 - released;
  IF NOT FOUND THEN RAISE EXCEPTION 'invalid settlement wallet'; END IF;
  UPDATE public.credit_reservations SET status = 'SETTLED', settled_amount = charge
    WHERE job_id = p_job.id AND org_id = p_job.org_id AND status = 'RESERVED'
      AND authorized_amount = p_job.reserved_credits;
  IF NOT FOUND THEN RAISE EXCEPTION 'invalid settlement reservation'; END IF;
  INSERT INTO public.credit_ledger
    (org_id, job_id, kind, available_delta, reserved_delta, operation_key, actor_type, reason_code)
    VALUES (p_job.org_id, p_job.id, 'SETTLE', released, -p_job.reserved_credits,
      'settle:' || p_job.id::text, 'SYSTEM', 'VERIFIED_ITEMS');
  UPDATE public.jobs SET status = 'COMPLETED', charged_credits = charge, finished_at = clock_timestamp(),
    lease_expires_at = NULL, execution_token = NULL, dispatch_retry_after = NULL,
    internal_error_code = p_reason
    WHERE id = p_job.id;
  RETURN 'settled';
END;
$$;
