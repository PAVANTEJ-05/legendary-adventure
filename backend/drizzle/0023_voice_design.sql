-- 0023 Voice design (docs/plans/phase-6-voice-design.md, slice 1).
--
-- 1. services registry. One row per billable service with its billing unit and
--    output kind. pricing_rules (service, billing_unit) now references it, which
--    replaces pricing_rules_service_check and pricing_rules_unit_matches_service_ck:
--    a new service is one INSERT here. The registry is append-only.
-- 2. Concurrency. jobs_active_per_org_idx (one ACCEPTED/PROCESSING job per org)
--    is replaced by a BEFORE INSERT trigger that locks the organization row and
--    refuses a fourth ACCEPTED or PROCESSING job with SQLSTATE 23505 and the
--    constraint name jobs_active_per_org_limit (the API maps it to the existing
--    409 ACTIVE_JOB_LIMIT). No existing UPDATE moves a job into ACCEPTED or
--    PROCESSING from RECONCILING/COMPLETED/FAILED (only ACCEPTED<->PROCESSING),
--    and no function here does either, so counting at INSERT is sufficient.
--    jobs_active_org_idx (not unique) keeps the count indexed.
-- 3. Service guards. The newest bodies of claim_mock_dispatch (0013),
--    lock_mock_execution_job (0013), expire_mock_admission (0020) and
--    lock_dialogue_job (0018) are repeated verbatim with AND service = 'tts'
--    added, so a voice_design or schema_version 3 job is never claimed by the
--    TTS or dialogue paths. Every other TTS/dialogue entry point reaches jobs
--    through one of these four.
-- 4. job_calls. One row per provider call of a per-item job, PK
--    (attempt_id, ordinal): PLANNED -> SUBMITTED -> SUCCEEDED | FAILED | UNKNOWN,
--    UNKNOWN -> SUCCEEDED | FAILED, PLANNED -> FAILED (CALL_NOT_SUBMITTED). Each
--    call holds a fixed platform-budget amount (hold_micro_usd) until its outcome
--    is recorded; the reported usage and actual cost are kept as evidence.
-- 5. job_outputs. One append-only row per output of a job: exactly one of
--    asset_id or voice_id. N outputs per job without touching assets_one_per_job_uq.
-- 6. voices. Designed voices, separate from audio assets. scope 'ORG': owned by
--    one organization, with provenance (job, attempt, ordinal, optional project,
--    created_by = the requester). scope 'GLOBAL': imported by a platform admin
--    (created_by), org_id and job provenance empty, usable by every organization,
--    never a CANDIDATE. Both: provider identity, optional base_voice (a prebuilt
--    voice name or a voice_... id), an all-or-none preview, selection (picked_at,
--    candidate_until) and lifecycle CANDIDATE -> ACTIVE | PURGE_PENDING,
--    ACTIVE -> TRASHED | EXPIRED, TRASHED -> ACTIVE | PURGE_PENDING,
--    PURGE_PENDING -> DELETED, guarded like assets. purged_at records that the
--    provider voice and the preview are gone. An ORG voice has a 20-1000
--    character description and a language; a GLOBAL voice (imported as Google
--    holds it) may have neither, and its description may be 1-4000 characters.
-- 7. Per-item job functions (billing_details.schema_version = '3', a PER_ITEM
--    service). billing_details: {schema_version: 3, provider, model, items,
--    item_exposure_micro_usd, rates: {input_micro_usd_per_million,
--    output_micro_usd_per_million}}; reserved_credits = credits_per_unit x items.
--      claim_item_dispatch / record_item_dispatch   queue delivery tickets
--      begin_item_job        ACCEPTED -> PROCESSING; one attempt, N PLANNED calls,
--                            N budget holds under the shared budget lock
--      begin_item_call       PLANNED -> SUBMITTED (or stops the remaining calls)
--      record_item_call      outcome, usage and actual cost of one call
--      record_item_voice     the voice and its job_outputs row for a SUCCEEDED call
--      settle_item_job       one SETTLE of credits_per_unit x created outputs, or a
--                            RELEASE when none was created
--      claim_item_reconciliation, recover_item_job, resolve_item_dead_letter
--    Internal: lock_item_job, item_owns_job, release_item_call_hold,
--    cancel_item_calls, close_item_job.
-- 8. Voice functions (an organization's take the organization lock first):
--    pick_voice (the other candidates go to PURGE_PENDING), resolve_voice_candidates
--    (7-day rule: the lowest ordinal is kept), trash_voice, restore_voice,
--    rename_voice, find_usable_voice (TTS/dialogue/base lookup: the org's own or a
--    GLOBAL ACTIVE voice), record_voice_use and record_voice_expiry (own or GLOBAL),
--    check_voice_capacity (50 per org, GLOBAL voices excluded; 200 per provider,
--    GLOBAL included; counting stored voices, in-flight calls and accepted jobs,
--    under an advisory lock), claim_voice_purge, finish_voice_purge.
--    Expiry: notify_voice_expiry (60 days before the provider's expire_time, i.e.
--    about 10 months after the last refresh; the user then has a 1-month
--    countdown to answer), keep_voice (records a pending keep-alive),
--    claim_voice_keepalive (a leased claim; the Worker runs a 1-second hidden
--    synthesis at platform cost, never charged to the user, then reports Google's
--    new expire_time through record_voice_expiry, which clears the notice and the
--    request), expire_voice (no answer: EXPIRED at the provider's date).
--    The maintenance functions (record_voice_expiry, notify_voice_expiry,
--    claim_voice_keepalive, expire_voice, claim_voice_purge, finish_voice_purge)
--    take p_org NULL for a GLOBAL voice.
--    GLOBAL voices, platform admins only (checked as record_manual_credit_grant
--    does, audited): import_global_voice (idempotent on the provider voice id),
--    trash_global_voice, restore_global_voice, rename_global_voice,
--    purge_global_voice and keep_global_voice.
--    claim_voice_orphan_scan: a per-provider lease (voice_orphan_scans) so the
--    Worker lists the provider's voices for untracked " #<callRef>" voices at
--    most once per lease. The scan only reports; it never deletes.
-- 9. Grants live in scripts/runtime-grants.sql: EXECUTE on the runtime entry
--    points only, column-level SELECT on voices and job_calls. Every new function
--    is revoked from PUBLIC here.
CREATE TABLE "services" (
	"service" text PRIMARY KEY NOT NULL,
	"billing_unit" text NOT NULL,
	"output_kind" text NOT NULL,
	CONSTRAINT "services_service_unit_uq" UNIQUE("service","billing_unit"),
	CONSTRAINT "services_service_check" CHECK (service ~ '^[a-z][a-z0-9_]{1,63}$'),
	CONSTRAINT "services_billing_unit_check" CHECK (billing_unit IN ('PER_OUTPUT_MINUTE','PER_ITEM')),
	CONSTRAINT "services_output_kind_check" CHECK (output_kind IN ('audio','voice'))
);
--> statement-breakpoint
INSERT INTO "services" ("service","billing_unit","output_kind") VALUES
  ('tts','PER_OUTPUT_MINUTE','audio'),
  ('sfx','PER_OUTPUT_MINUTE','audio'),
  ('bgm','PER_OUTPUT_MINUTE','audio'),
  ('voice_design','PER_ITEM','voice');
--> statement-breakpoint
CREATE TRIGGER services_append_only BEFORE UPDATE OR DELETE ON services
  FOR EACH ROW EXECUTE FUNCTION forbid_update_delete();
--> statement-breakpoint
ALTER TABLE "pricing_rules" DROP CONSTRAINT "pricing_rules_service_check";
--> statement-breakpoint
ALTER TABLE "pricing_rules" DROP CONSTRAINT "pricing_rules_unit_matches_service_ck";
--> statement-breakpoint
ALTER TABLE "pricing_rules" ADD CONSTRAINT "pricing_rules_service_unit_fk" FOREIGN KEY ("service","billing_unit") REFERENCES "public"."services"("service","billing_unit") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
DROP INDEX "jobs_active_per_org_idx";
--> statement-breakpoint
CREATE INDEX "jobs_active_org_idx" ON "jobs" USING btree ("org_id") WHERE (status = ANY (ARRAY['ACCEPTED'::text, 'PROCESSING'::text]));
--> statement-breakpoint
CREATE FUNCTION guard_active_jobs_per_org() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.status NOT IN ('ACCEPTED','PROCESSING') THEN RETURN NEW; END IF;
  PERFORM 1 FROM public.organizations WHERE id = NEW.org_id FOR UPDATE;
  IF (SELECT count(*) FROM (SELECT 1 FROM public.jobs WHERE org_id = NEW.org_id
        AND status IN ('ACCEPTED','PROCESSING') LIMIT 3) active) >= 3 THEN
    RAISE EXCEPTION 'an organization may have at most 3 active jobs'
      USING ERRCODE = 'unique_violation', CONSTRAINT = 'jobs_active_per_org_limit';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER jobs_active_per_org_limit BEFORE INSERT ON jobs
  FOR EACH ROW EXECUTE FUNCTION guard_active_jobs_per_org();
--> statement-breakpoint
REVOKE ALL ON FUNCTION guard_active_jobs_per_org() FROM PUBLIC;
--> statement-breakpoint
-- Service guards: newest bodies, verbatim, plus AND service = 'tts'.
CREATE OR REPLACE FUNCTION claim_mock_dispatch(p_org uuid, p_job uuid, p_cooldown integer)
RETURNS timestamptz LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  candidate public.jobs%ROWTYPE;
  ticket timestamptz;
BEGIN
  IF p_cooldown IS NULL OR p_cooldown NOT BETWEEN 5 AND 900 THEN
    RAISE EXCEPTION 'invalid dispatch cooldown';
  END IF;
  PERFORM 1 FROM public.organizations WHERE id = p_org AND is_active FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO candidate FROM public.jobs WHERE id = p_job AND org_id = p_org;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF candidate.project_id IS NOT NULL THEN
    PERFORM 1 FROM public.projects
      WHERE org_id = p_org AND id = candidate.project_id AND status = 'ACTIVE' FOR SHARE;
    IF NOT FOUND THEN RETURN NULL; END IF;
  END IF;

  PERFORM 1 FROM public.jobs
    WHERE id = p_job AND org_id = p_org AND status = 'ACCEPTED'
      AND current_attempt_id IS NULL AND execution_token IS NULL
      AND dispatch_deadline > clock_timestamp()
      AND (dispatch_retry_after IS NULL OR dispatch_retry_after <= clock_timestamp())
      AND billing_details->>'provider' IN ('mock','gemini') AND billing_details->>'schema_version' = '1'
      AND service = 'tts'
      AND EXISTS (SELECT 1 FROM public.credit_reservations c WHERE c.job_id = p_job
        AND c.org_id = p_org AND c.status = 'RESERVED')
    FOR UPDATE;
  IF NOT FOUND OR NOT public.lock_generation_provider(candidate.billing_details->>'provider') THEN RETURN NULL; END IF;

  UPDATE public.jobs SET dispatch_retry_after = clock_timestamp() + make_interval(secs => p_cooldown)
    WHERE id = p_job AND org_id = p_org AND dispatch_deadline > clock_timestamp()
    RETURNING dispatch_retry_after INTO ticket;
  RETURN ticket;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION lock_mock_execution_job(p_job uuid) RETURNS public.jobs
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  job public.jobs%ROWTYPE;
BEGIN
  SELECT org_id, project_id INTO job.org_id, job.project_id FROM public.jobs
    WHERE id = p_job AND billing_details->>'provider' IN ('mock','gemini')
      AND billing_details->>'schema_version' = '1' AND service = 'tts';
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
CREATE OR REPLACE FUNCTION expire_mock_admission(p_org uuid, p_job uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  job public.jobs%ROWTYPE;
BEGIN
  SELECT org_id, project_id INTO job.org_id, job.project_id FROM public.jobs
    WHERE id = p_job AND billing_details->>'provider' IN ('mock','gemini')
      AND billing_details->>'schema_version' = '1' AND service = 'tts';
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM 1 FROM public.organizations WHERE id = job.org_id FOR UPDATE;
  IF job.project_id IS NOT NULL THEN
    PERFORM 1 FROM public.projects WHERE org_id = job.org_id AND id = job.project_id FOR SHARE;
  END IF;
  SELECT * INTO job FROM public.jobs WHERE id = p_job FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN RETURN false; END IF;

  IF job.org_id IS DISTINCT FROM p_org OR job.status <> 'ACCEPTED'
    OR job.current_attempt_id IS NOT NULL OR job.execution_token IS NOT NULL
    OR job.dispatch_deadline > clock_timestamp()
  THEN RETURN false; END IF;

  PERFORM public.release_mock_job_hold(job, 'DISPATCH_DEADLINE_EXCEEDED');
  RETURN true;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION lock_dialogue_job(p_job uuid) RETURNS public.jobs
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  job public.jobs%ROWTYPE;
BEGIN
  SELECT * INTO job FROM public.jobs WHERE id=p_job
    AND billing_details->>'provider'='gemini' AND billing_details->>'schema_version'='2' AND service='tts';
  IF NOT FOUND THEN RETURN NULL; END IF;
  PERFORM 1 FROM public.organizations WHERE id=job.org_id FOR UPDATE;
  IF job.project_id IS NOT NULL THEN
    PERFORM 1 FROM public.projects WHERE org_id=job.org_id AND id=job.project_id FOR SHARE;
  END IF;
  SELECT * INTO job FROM public.jobs WHERE id=p_job FOR UPDATE;
  RETURN job;
END;
$$;
--> statement-breakpoint
CREATE TABLE "job_calls" (
	"attempt_id" uuid NOT NULL,
	"job_id" uuid NOT NULL,
	"ordinal" integer NOT NULL,
	"state" text DEFAULT 'PLANNED' NOT NULL,
	"hold_micro_usd" bigint NOT NULL,
	"actual_micro_usd" bigint,
	"provider_ref" text,
	"usage" jsonb,
	"error_code" text,
	"submitted_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "job_calls_attempt_id_ordinal_pk" PRIMARY KEY("attempt_id","ordinal"),
	CONSTRAINT "job_calls_ordinal_check" CHECK (ordinal BETWEEN 0 AND 99),
	CONSTRAINT "job_calls_hold_check" CHECK (hold_micro_usd > 0),
	CONSTRAINT "job_calls_actual_check" CHECK (actual_micro_usd >= 0),
	CONSTRAINT "job_calls_state_check" CHECK (state IN ('PLANNED','SUBMITTED','SUCCEEDED','FAILED','UNKNOWN')),
	CONSTRAINT "job_calls_provider_ref_check" CHECK (provider_ref IS NULL OR length(provider_ref) BETWEEN 1 AND 200),
	CONSTRAINT "job_calls_usage_check" CHECK (usage IS NULL OR jsonb_typeof(usage) = 'object'),
	CONSTRAINT "job_calls_error_code_check" CHECK (error_code ~ '^[A-Z][A-Z0-9_]{1,63}$'),
	CONSTRAINT "job_calls_lifecycle_ck" CHECK (
      ((state = 'PLANNED') <= (submitted_at IS NULL))
      AND ((state IN ('SUBMITTED','SUCCEEDED','UNKNOWN')) <= (submitted_at IS NOT NULL))
      AND ((state IN ('SUCCEEDED','FAILED')) = (finished_at IS NOT NULL))
      AND ((state IN ('SUCCEEDED','FAILED')) = (actual_micro_usd IS NOT NULL))
      AND ((state = 'SUCCEEDED') = (provider_ref IS NOT NULL))
      AND ((state = 'FAILED') = (error_code IS NOT NULL)))
);
--> statement-breakpoint
ALTER TABLE "job_calls" ADD CONSTRAINT "job_calls_attempt_id_job_id_job_attempts_id_job_id_fk" FOREIGN KEY ("attempt_id","job_id") REFERENCES "public"."job_attempts"("id","job_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "job_calls_job_idx" ON "job_calls" USING btree ("job_id");
--> statement-breakpoint
CREATE INDEX "job_calls_open_idx" ON "job_calls" USING btree ("job_id") WHERE (state IN ('PLANNED','SUBMITTED','UNKNOWN','SUCCEEDED'));
--> statement-breakpoint
CREATE TABLE "voices" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"scope" text DEFAULT 'ORG' NOT NULL,
	"org_id" uuid,
	"created_by" uuid,
	"job_id" uuid,
	"attempt_id" uuid,
	"ordinal" integer,
	"project_id" uuid,
	"provider" text NOT NULL,
	"provider_voice_id" text NOT NULL,
	"model" text NOT NULL,
	"name" text,
	"description" text,
	"gender" text,
	"language_code" text,
	"base_voice" text,
	"preview_key" text,
	"preview_bytes" bigint,
	"preview_sha256" text,
	"preview_duration_ms" integer,
	"picked_at" timestamp with time zone,
	"candidate_until" timestamp with time zone,
	"status" text DEFAULT 'CANDIDATE' NOT NULL,
	"trashed_at" timestamp with time zone,
	"purge_after" timestamp with time zone,
	"purge_requested_at" timestamp with time zone,
	"expired_at" timestamp with time zone,
	"purged_at" timestamp with time zone,
	"last_used_at" timestamp with time zone,
	"provider_expires_at" timestamp with time zone NOT NULL,
	"expiry_notified_at" timestamp with time zone,
	"keepalive_requested_at" timestamp with time zone,
	"keepalive_lease_until" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "voices_id_org_uq" UNIQUE("id","org_id"),
	CONSTRAINT "voices_call_uq" UNIQUE("attempt_id","ordinal"),
	CONSTRAINT "voices_provider_voice_uq" UNIQUE("provider","provider_voice_id"),
	CONSTRAINT "voices_preview_key_uq" UNIQUE("preview_key"),
	CONSTRAINT "voices_scope_check" CHECK (scope IN ('ORG','GLOBAL')),
	CONSTRAINT "voices_scope_ck" CHECK (
      (scope = 'ORG' AND org_id IS NOT NULL AND job_id IS NOT NULL AND attempt_id IS NOT NULL
        AND ordinal IS NOT NULL AND candidate_until IS NOT NULL
        AND (preview_key IS NULL OR preview_key LIKE 'org/%'))
      OR (scope = 'GLOBAL' AND org_id IS NULL AND created_by IS NOT NULL AND job_id IS NULL
        AND attempt_id IS NULL AND ordinal IS NULL AND project_id IS NULL AND candidate_until IS NULL
        AND status <> 'CANDIDATE' AND (preview_key IS NULL OR preview_key LIKE 'global/%'))),
	CONSTRAINT "voices_base_voice_check" CHECK (base_voice ~ '^([A-Z][a-z]{1,31}|voice_[A-Za-z0-9_-]{1,190})$'),
	CONSTRAINT "voices_keepalive_ck" CHECK (
      (keepalive_requested_at IS NULL OR (status = 'ACTIVE' AND expiry_notified_at IS NOT NULL))
      AND (keepalive_lease_until IS NULL OR keepalive_requested_at IS NOT NULL)),
	CONSTRAINT "voices_status_check" CHECK (status IN ('CANDIDATE','ACTIVE','TRASHED','PURGE_PENDING','DELETED','EXPIRED')),
	CONSTRAINT "voices_ordinal_check" CHECK (ordinal BETWEEN 0 AND 99),
	CONSTRAINT "voices_provider_check" CHECK (provider IN ('mock','gemini')),
	CONSTRAINT "voices_provider_voice_id_check" CHECK (length(provider_voice_id) BETWEEN 1 AND 200),
	CONSTRAINT "voices_model_check" CHECK (model ~ '^[a-z0-9][a-z0-9.-]{0,99}$'),
	CONSTRAINT "voices_text_ck" CHECK (
      (status = 'DELETED' AND name IS NULL AND description IS NULL)
      OR (status <> 'DELETED' AND name IS NOT NULL AND length(name) BETWEEN 1 AND 60
          AND ((scope = 'ORG' AND description IS NOT NULL AND length(description) BETWEEN 20 AND 1000)
            OR (scope = 'GLOBAL' AND (description IS NULL OR length(description) BETWEEN 1 AND 4000))))),
	CONSTRAINT "voices_gender_check" CHECK (gender IS NULL OR length(gender) BETWEEN 1 AND 32),
	CONSTRAINT "voices_language_code_check" CHECK (
      (scope = 'GLOBAL' OR language_code IS NOT NULL)
      AND (language_code IS NULL OR language_code ~ '^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$')),
	CONSTRAINT "voices_preview_ck" CHECK (
      (preview_key IS NULL AND preview_bytes IS NULL AND preview_sha256 IS NULL AND preview_duration_ms IS NULL)
      OR (preview_key IS NOT NULL AND preview_bytes BETWEEN 45 AND 8388608
          AND preview_sha256 ~ '^[0-9a-f]{64}$' AND preview_duration_ms BETWEEN 1 AND 600000)),
	CONSTRAINT "voices_candidate_ck" CHECK (status <> 'CANDIDATE' OR picked_at IS NULL),
	CONSTRAINT "voices_trash_ck" CHECK (
      (status <> 'TRASHED' OR (trashed_at IS NOT NULL AND purge_after IS NOT NULL))
      AND (status NOT IN ('CANDIDATE','ACTIVE') OR (trashed_at IS NULL AND purge_after IS NULL))),
	CONSTRAINT "voices_purge_requested_ck" CHECK ((status IN ('PURGE_PENDING','DELETED')) = (purge_requested_at IS NOT NULL)),
	CONSTRAINT "voices_expired_ck" CHECK ((status = 'EXPIRED') = (expired_at IS NOT NULL)),
	CONSTRAINT "voices_purged_ck" CHECK (
      (status = 'EXPIRED' OR (status = 'DELETED') = (purged_at IS NOT NULL))
      AND (purged_at IS NULL OR preview_key IS NULL))
);
--> statement-breakpoint
ALTER TABLE "voices" ADD CONSTRAINT "voices_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "voices" ADD CONSTRAINT "voices_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "voices" ADD CONSTRAINT "voices_job_fk" FOREIGN KEY ("job_id","org_id") REFERENCES "public"."jobs"("id","org_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "voices" ADD CONSTRAINT "voices_attempt_fk" FOREIGN KEY ("attempt_id","job_id") REFERENCES "public"."job_attempts"("id","job_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "voices" ADD CONSTRAINT "voices_call_fk" FOREIGN KEY ("attempt_id","ordinal") REFERENCES "public"."job_calls"("attempt_id","ordinal") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "voices" ADD CONSTRAINT "voices_project_fk" FOREIGN KEY ("project_id","org_id") REFERENCES "public"."projects"("id","org_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "voices_library_idx" ON "voices" USING btree ("org_id","created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST) WHERE (status IN ('CANDIDATE','ACTIVE'));
--> statement-breakpoint
CREATE INDEX "voices_trash_idx" ON "voices" USING btree ("org_id","trashed_at" DESC NULLS FIRST,"id" DESC NULLS FIRST) WHERE (status = 'TRASHED');
--> statement-breakpoint
CREATE INDEX "voices_job_idx" ON "voices" USING btree ("job_id");
--> statement-breakpoint
CREATE INDEX "voices_candidate_due_idx" ON "voices" USING btree ("candidate_until") WHERE (status = 'CANDIDATE');
--> statement-breakpoint
CREATE INDEX "voices_purge_due_idx" ON "voices" USING btree ("purge_after") WHERE (status = 'TRASHED');
--> statement-breakpoint
CREATE INDEX "voices_purge_pending_idx" ON "voices" USING btree ("updated_at") WHERE (status = 'PURGE_PENDING' OR (status = 'EXPIRED' AND purged_at IS NULL));
--> statement-breakpoint
CREATE INDEX "voices_expiry_idx" ON "voices" USING btree ("provider_expires_at") WHERE (status = 'ACTIVE');
--> statement-breakpoint
CREATE INDEX "voices_global_idx" ON "voices" USING btree ("created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST) WHERE (scope = 'GLOBAL' AND status = 'ACTIVE');
--> statement-breakpoint
CREATE INDEX "voices_keepalive_idx" ON "voices" USING btree ("keepalive_requested_at") WHERE (keepalive_requested_at IS NOT NULL);
--> statement-breakpoint
CREATE INDEX "voices_stored_idx" ON "voices" USING btree ("provider","org_id") WHERE (status IN ('CANDIDATE','ACTIVE','TRASHED','PURGE_PENDING') OR (status = 'EXPIRED' AND purged_at IS NULL));
--> statement-breakpoint
CREATE TABLE "job_outputs" (
	"job_id" uuid NOT NULL,
	"attempt_id" uuid NOT NULL,
	"ordinal" integer NOT NULL,
	"kind" text NOT NULL,
	"asset_id" uuid,
	"voice_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "job_outputs_attempt_id_ordinal_pk" PRIMARY KEY("attempt_id","ordinal"),
	CONSTRAINT "job_outputs_asset_uq" UNIQUE("asset_id"),
	CONSTRAINT "job_outputs_voice_uq" UNIQUE("voice_id"),
	CONSTRAINT "job_outputs_ordinal_check" CHECK (ordinal BETWEEN 0 AND 99),
	CONSTRAINT "job_outputs_kind_check" CHECK (kind IN ('audio','voice')),
	CONSTRAINT "job_outputs_target_ck" CHECK (num_nonnulls(asset_id, voice_id) = 1
      AND (kind = 'voice') = (voice_id IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "job_outputs" ADD CONSTRAINT "job_outputs_attempt_id_job_id_job_attempts_id_job_id_fk" FOREIGN KEY ("attempt_id","job_id") REFERENCES "public"."job_attempts"("id","job_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "job_outputs" ADD CONSTRAINT "job_outputs_asset_id_assets_id_fk" FOREIGN KEY ("asset_id") REFERENCES "public"."assets"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "job_outputs" ADD CONSTRAINT "job_outputs_voice_id_voices_id_fk" FOREIGN KEY ("voice_id") REFERENCES "public"."voices"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "job_outputs_job_idx" ON "job_outputs" USING btree ("job_id");
--> statement-breakpoint
CREATE TRIGGER job_outputs_append_only BEFORE UPDATE OR DELETE ON job_outputs
  FOR EACH ROW EXECUTE FUNCTION forbid_update_delete();
--> statement-breakpoint
CREATE FUNCTION guard_job_calls() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'job_calls rows cannot be deleted'; END IF;
  IF (NEW.attempt_id, NEW.job_id, NEW.ordinal, NEW.hold_micro_usd, NEW.created_at)
     IS DISTINCT FROM (OLD.attempt_id, OLD.job_id, OLD.ordinal, OLD.hold_micro_usd, OLD.created_at) THEN
    RAISE EXCEPTION 'immutable job call identity';
  END IF;
  IF OLD.state IN ('SUCCEEDED','FAILED')
     AND (to_jsonb(NEW) - 'updated_at') IS DISTINCT FROM (to_jsonb(OLD) - 'updated_at') THEN
    RAISE EXCEPTION 'a finished job call is immutable';
  END IF;
  IF NEW.state <> OLD.state AND NOT (
    (OLD.state = 'PLANNED' AND NEW.state IN ('SUBMITTED','FAILED')) OR
    (OLD.state = 'SUBMITTED' AND NEW.state IN ('SUCCEEDED','FAILED','UNKNOWN')) OR
    (OLD.state = 'UNKNOWN' AND NEW.state IN ('SUCCEEDED','FAILED'))
  ) THEN RAISE EXCEPTION 'invalid job call transition'; END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER job_calls_integrity BEFORE UPDATE OR DELETE ON job_calls
  FOR EACH ROW EXECUTE FUNCTION guard_job_calls();
--> statement-breakpoint
CREATE FUNCTION guard_voices() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'voices rows cannot be deleted; purge them instead'; END IF;
  IF (NEW.id, NEW.scope, NEW.org_id, NEW.created_by, NEW.job_id, NEW.attempt_id, NEW.ordinal, NEW.project_id,
      NEW.provider, NEW.provider_voice_id, NEW.model, NEW.gender, NEW.language_code, NEW.base_voice,
      NEW.candidate_until, NEW.created_at)
     IS DISTINCT FROM
     (OLD.id, OLD.scope, OLD.org_id, OLD.created_by, OLD.job_id, OLD.attempt_id, OLD.ordinal, OLD.project_id,
      OLD.provider, OLD.provider_voice_id, OLD.model, OLD.gender, OLD.language_code, OLD.base_voice,
      OLD.candidate_until, OLD.created_at) THEN
    RAISE EXCEPTION 'immutable voice identity';
  END IF;
  IF NEW.status <> OLD.status AND NOT (
    (OLD.status = 'CANDIDATE' AND NEW.status IN ('ACTIVE','PURGE_PENDING')) OR
    (OLD.status = 'ACTIVE' AND NEW.status IN ('TRASHED','EXPIRED')) OR
    (OLD.status = 'TRASHED' AND NEW.status IN ('ACTIVE','PURGE_PENDING')) OR
    (OLD.status = 'PURGE_PENDING' AND NEW.status = 'DELETED')
  ) THEN RAISE EXCEPTION 'invalid voice transition'; END IF;
  IF OLD.purged_at IS NOT NULL AND NEW.purged_at IS DISTINCT FROM OLD.purged_at THEN
    RAISE EXCEPTION 'immutable voice purge';
  END IF;
  IF (NEW.preview_key, NEW.preview_bytes, NEW.preview_sha256, NEW.preview_duration_ms)
     IS DISTINCT FROM (OLD.preview_key, OLD.preview_bytes, OLD.preview_sha256, OLD.preview_duration_ms)
     AND NOT (OLD.purged_at IS NULL AND NEW.purged_at IS NOT NULL AND NEW.preview_key IS NULL
              AND NEW.preview_bytes IS NULL AND NEW.preview_sha256 IS NULL AND NEW.preview_duration_ms IS NULL) THEN
    RAISE EXCEPTION 'immutable voice preview';
  END IF;
  IF NEW.description IS DISTINCT FROM OLD.description AND NEW.status <> 'DELETED' THEN
    RAISE EXCEPTION 'immutable voice description';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER voices_integrity BEFORE UPDATE OR DELETE ON voices
  FOR EACH ROW EXECUTE FUNCTION guard_voices();
--> statement-breakpoint
CREATE TRIGGER job_calls_set_updated_at BEFORE UPDATE ON job_calls
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
--> statement-breakpoint
CREATE TRIGGER voices_set_updated_at BEFORE UPDATE ON voices
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
--> statement-breakpoint
-- Per-item jobs. Lock order: organization, optional project, job, attempt,
-- call, provider, budget, wallet (as for TTS and dialogue).
CREATE FUNCTION lock_item_job(p_job uuid) RETURNS public.jobs
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  job public.jobs%ROWTYPE;
BEGIN
  SELECT j.* INTO job FROM public.jobs j JOIN public.services s ON s.service = j.service
    WHERE j.id = p_job AND s.billing_unit = 'PER_ITEM'
      AND j.billing_details->>'schema_version' = '3';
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
-- A live lease on the current attempt. RECONCILING owners may only resolve,
-- record and settle; new calls need PROCESSING.
CREATE FUNCTION item_owns_job(p_job public.jobs, p_attempt uuid, p_token uuid)
RETURNS boolean LANGUAGE sql SET search_path = pg_catalog, pg_temp AS $$
  SELECT COALESCE(p_job.status IN ('PROCESSING','RECONCILING') AND p_job.current_attempt_id = p_attempt
    AND p_job.execution_token = p_token AND p_job.lease_expires_at > clock_timestamp(), false);
$$;
--> statement-breakpoint
-- Returns one call's budget hold and commits its actual cost (NULL: none).
CREATE FUNCTION release_item_call_hold(p_attempt uuid, p_month date, p_hold bigint, p_actual bigint)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  UPDATE public.platform_budgets SET reserved_micro_usd = reserved_micro_usd - p_hold,
    committed_micro_usd = committed_micro_usd + coalesce(p_actual, 0)
    WHERE month = p_month AND reserved_micro_usd >= p_hold;
  IF NOT FOUND THEN RAISE EXCEPTION 'invalid item exposure'; END IF;
  UPDATE public.job_attempts SET exposure_micro_usd = exposure_micro_usd - p_hold,
    actual_cost_micro_usd = CASE WHEN p_actual IS NULL THEN actual_cost_micro_usd
      ELSE coalesce(actual_cost_micro_usd, 0) + p_actual END
    WHERE id = p_attempt AND exposure_micro_usd >= p_hold;
  IF NOT FOUND THEN RAISE EXCEPTION 'invalid item attempt exposure'; END IF;
END;
$$;
--> statement-breakpoint
-- PLANNED calls that will not be made fail as CALL_NOT_SUBMITTED and free their holds.
CREATE FUNCTION cancel_item_calls(p_attempt public.job_attempts) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  unused bigint;
BEGIN
  WITH cancelled AS (
    UPDATE public.job_calls SET state = 'FAILED', actual_micro_usd = 0,
      error_code = 'CALL_NOT_SUBMITTED', finished_at = clock_timestamp()
      WHERE attempt_id = p_attempt.id AND state = 'PLANNED' RETURNING hold_micro_usd
  ) SELECT coalesce(sum(hold_micro_usd), 0) INTO unused FROM cancelled;
  IF unused > 0 THEN
    PERFORM public.release_item_call_hold(p_attempt.id, p_attempt.budget_month, unused, NULL);
  END IF;
END;
$$;
--> statement-breakpoint
-- Ends a per-item job. A created item is a SUCCEEDED call with its output
-- recorded. Charge = credits_per_unit x created, capped at the hold, in one
-- SETTLE; with nothing created the whole hold is released. Calls still in
-- doubt stay UNKNOWN and keep their budget exposure for cost review.
CREATE FUNCTION close_item_job(p_job public.jobs, p_attempt public.job_attempts, p_reason text)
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
    cost_status = CASE WHEN in_doubt THEN 'UNKNOWN'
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
--> statement-breakpoint
CREATE FUNCTION claim_item_dispatch(p_job uuid, p_cooldown integer)
RETURNS timestamptz LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  job public.jobs%ROWTYPE;
  ticket timestamptz;
BEGIN
  IF p_cooldown IS NULL OR p_cooldown NOT BETWEEN 5 AND 900 THEN
    RAISE EXCEPTION 'invalid item dispatch cooldown';
  END IF;
  job := public.lock_item_job(p_job);
  IF job.id IS NULL OR job.lease_expires_at > clock_timestamp()
    OR job.dispatch_retry_after > clock_timestamp()
    OR NOT ((job.status = 'ACCEPTED' AND job.dispatch_deadline > clock_timestamp()
             AND EXISTS (SELECT 1 FROM public.provider_controls
               WHERE provider = job.billing_details->>'provider' AND enabled))
         OR (job.status = 'RECONCILING' AND job.resolution_deadline > clock_timestamp()))
  THEN RETURN NULL; END IF;
  UPDATE public.jobs SET dispatch_retry_after = clock_timestamp() + make_interval(secs => p_cooldown)
    WHERE id = p_job RETURNING dispatch_retry_after INTO ticket;
  RETURN ticket;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION record_item_dispatch(p_job uuid, p_ticket timestamptz) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  job public.jobs%ROWTYPE;
BEGIN
  job := public.lock_item_job(p_job);
  IF job.id IS NULL OR p_ticket IS NULL OR job.dispatch_retry_after IS DISTINCT FROM p_ticket
    OR job.status NOT IN ('ACCEPTED','RECONCILING') THEN RETURN false; END IF;
  UPDATE public.jobs SET last_dispatch_at = clock_timestamp() WHERE id = p_job;
  RETURN true;
END;
$$;
--> statement-breakpoint
-- ACCEPTED -> PROCESSING. Holds item_exposure_micro_usd per planned call on the
-- platform budget. A refusal releases the customer hold and returns NULL.
CREATE FUNCTION begin_item_job(p_job uuid, p_lease_seconds integer, p_ceiling bigint)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  job public.jobs%ROWTYPE;
  attempt public.job_attempts%ROWTYPE;
  items integer;
  hold bigint;
  exposure bigint;
  price bigint;
  max_items integer;
  chosen_month date;
  old_exposure numeric;
  token uuid;
  reason text;
BEGIN
  IF p_lease_seconds IS NULL OR p_lease_seconds NOT BETWEEN 151 AND 900
    OR p_ceiling IS NULL OR p_ceiling < 1 THEN RAISE EXCEPTION 'invalid item job authorization'; END IF;
  job := public.lock_item_job(p_job);
  IF job.id IS NULL OR job.status <> 'ACCEPTED' OR job.current_attempt_id IS NOT NULL
    OR job.execution_token IS NOT NULL THEN RETURN NULL; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.credit_reservations WHERE job_id = p_job AND org_id = job.org_id
      AND status = 'RESERVED' AND authorized_amount = job.reserved_credits) THEN RETURN NULL; END IF;

  SELECT credits_per_unit, coalesce((estimation_policy->>'max_items')::integer, 1)
    INTO STRICT price, max_items FROM public.pricing_rule_ledger
    WHERE pricing_rule_id = job.pricing_rule_id AND version = job.pricing_version;
  items := (job.billing_details->>'items')::integer;
  hold := (job.billing_details->>'item_exposure_micro_usd')::bigint;
  exposure := hold * items;
  IF items IS NULL OR items NOT BETWEEN 1 AND least(max_items, 100) OR hold IS NULL OR hold < 1
    OR job.reserved_credits <> price * items
    OR (job.billing_details #>> '{rates,input_micro_usd_per_million}')::numeric IS NULL
    OR (job.billing_details #>> '{rates,output_micro_usd_per_million}')::numeric IS NULL THEN
    reason := 'INVALID_ITEM_PLAN';
  ELSIF job.normalized_input->>'base_voice' IS NOT NULL AND (
    job.normalized_input->>'base_voice' !~ '^([A-Z][a-z]{1,31}|voice_[A-Za-z0-9_-]{1,190})$'
    OR (job.normalized_input->>'base_voice' LIKE 'voice\_%' AND public.find_usable_voice(job.org_id,
        job.billing_details->>'provider', job.normalized_input->>'base_voice') IS NULL)) THEN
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
      AND provider = job.billing_details->>'provider' FOR SHARE) THEN
    reason := 'MODEL_DISABLED';
  ELSIF NOT public.lock_generation_provider(job.billing_details->>'provider') THEN
    reason := 'PROVIDER_PAUSED';
  END IF;

  IF reason IS NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('film-assets:platform-budget-submission', 0));
    chosen_month := date_trunc('month', clock_timestamp() AT TIME ZONE 'UTC')::date;
    SELECT coalesce(sum(reserved_micro_usd), 0) INTO old_exposure
      FROM public.platform_budgets WHERE month < chosen_month;
    UPDATE public.platform_budgets SET reserved_micro_usd = reserved_micro_usd + exposure
      WHERE month = chosen_month
        AND committed_micro_usd::numeric + reserved_micro_usd + old_exposure + exposure <= limit_micro_usd;
    IF NOT FOUND THEN reason := 'PROVIDER_BUDGET_UNAVAILABLE'; END IF;
  END IF;
  IF reason IS NOT NULL THEN
    PERFORM public.release_mock_job_hold(job, reason);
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
-- PLANNED -> SUBMITTED. The calls of one attempt may be in flight together; none
-- begins while another is in doubt (UNKNOWN). Access, model or provider
-- loss stops the job's remaining calls ('stopped'); the owner then settles.
CREATE FUNCTION begin_item_call(p_job uuid, p_attempt uuid, p_token uuid, p_ordinal integer, p_lease_seconds integer)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  job public.jobs%ROWTYPE;
  attempt public.job_attempts%ROWTYPE;
  call public.job_calls%ROWTYPE;
BEGIN
  IF p_lease_seconds IS NULL OR p_lease_seconds NOT BETWEEN 151 AND 900 THEN
    RAISE EXCEPTION 'invalid item call lease';
  END IF;
  job := public.lock_item_job(p_job);
  IF public.item_owns_job(job, p_attempt, p_token) IS DISTINCT FROM TRUE OR job.status <> 'PROCESSING' THEN
    RETURN 'stale';
  END IF;
  SELECT * INTO STRICT attempt FROM public.job_attempts WHERE id = p_attempt AND job_id = p_job FOR UPDATE;
  SELECT * INTO call FROM public.job_calls WHERE attempt_id = p_attempt AND ordinal = p_ordinal FOR UPDATE;
  IF NOT FOUND OR call.state <> 'PLANNED' OR EXISTS (SELECT 1 FROM public.job_calls
      WHERE attempt_id = p_attempt AND state = 'UNKNOWN') THEN RETURN 'stale'; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.organizations o JOIN public.memberships m ON m.org_id = o.id
    JOIN public.users u ON u.id = m.user_id
    WHERE o.id = job.org_id AND o.is_active AND m.user_id = job.requested_by
      AND m.is_active AND m.role = 'OWNER' AND u.is_active FOR SHARE OF u
  ) OR NOT EXISTS (SELECT 1 FROM public.pricing_rules WHERE id = job.pricing_rule_id AND enabled FOR SHARE)
    OR NOT public.lock_generation_provider(job.billing_details->>'provider') THEN
    PERFORM public.cancel_item_calls(attempt);
    RETURN 'stopped';
  END IF;
  UPDATE public.job_calls SET state = 'SUBMITTED', submitted_at = clock_timestamp()
    WHERE attempt_id = p_attempt AND ordinal = p_ordinal;
  UPDATE public.jobs SET lease_expires_at = clock_timestamp() + make_interval(secs => p_lease_seconds)
    WHERE id = p_job;
  RETURN 'submit';
END;
$$;
--> statement-breakpoint
-- One call's outcome: succeeded (provider_ref and usage), failed (error code,
-- optional usage), unknown (SUBMITTED only), credential_error (pauses the
-- provider). Actual cost = input x input rate + (output + thought) x output
-- rate, recorded as evidence and committed to the budget in place of the hold.
-- SUBMITTED or UNKNOWN calls can be resolved, so a timed-out call found later
-- by the provider's list is recorded once.
CREATE FUNCTION record_item_call(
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
        OR p_input_tokens IS NULL OR p_output_tokens IS NULL))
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
    ELSE 0 END;
  IF actual IS NULL THEN RAISE EXCEPTION 'invalid item call rates'; END IF;
  PERFORM 1 FROM public.provider_controls WHERE provider = job.billing_details->>'provider' FOR UPDATE;
  PERFORM public.release_item_call_hold(p_attempt, attempt.budget_month, call.hold_micro_usd, actual);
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
-- The voice made by a SUCCEEDED call, as a CANDIDATE for 7 days, and its
-- job_outputs row. Name, description, gender, language and the optional
-- base_voice come from the job's normalized_input; created_by is the requester;
-- the provider id is the call's provider_ref; the expiry is the provider's
-- expire_time. A stored base voice's own expiry moves too: the caller reports it
-- through record_voice_expiry. The preview is optional (all four or none) and
-- lives at org/{org}/jobs/{job}/attempts/{attempt}/variants/{ordinal+1}/sample.wav.
-- Idempotent: a recorded call returns its voice.
CREATE FUNCTION record_item_voice(
  p_job uuid, p_attempt uuid, p_token uuid, p_ordinal integer, p_model text,
  p_provider_expires_at timestamptz, p_preview_key text, p_preview_bytes bigint,
  p_preview_sha256 text, p_preview_duration_ms integer
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  job public.jobs%ROWTYPE;
  call public.job_calls%ROWTYPE;
  voice uuid;
BEGIN
  IF p_model IS NULL OR p_provider_expires_at IS NULL OR p_provider_expires_at <= clock_timestamp() THEN
    RAISE EXCEPTION 'invalid provider voice';
  END IF;
  job := public.lock_item_job(p_job);
  IF public.item_owns_job(job, p_attempt, p_token) IS DISTINCT FROM TRUE THEN RETURN NULL; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.services WHERE service = job.service AND output_kind = 'voice') THEN
    RAISE EXCEPTION 'service does not produce voices';
  END IF;
  SELECT * INTO call FROM public.job_calls WHERE attempt_id = p_attempt AND ordinal = p_ordinal FOR UPDATE;
  IF NOT FOUND OR call.state <> 'SUCCEEDED' THEN RETURN NULL; END IF;
  SELECT voice_id INTO voice FROM public.job_outputs WHERE attempt_id = p_attempt AND ordinal = p_ordinal;
  IF FOUND THEN RETURN voice; END IF;
  IF p_preview_key IS DISTINCT FROM 'org/' || job.org_id || '/jobs/' || p_job || '/attempts/' || p_attempt
      || '/variants/' || (p_ordinal + 1) || '/sample.wav' AND p_preview_key IS NOT NULL THEN
    RAISE EXCEPTION 'invalid voice preview key';
  END IF;
  INSERT INTO public.voices (org_id, created_by, job_id, attempt_id, ordinal, project_id, provider,
      provider_voice_id, model, name, description, gender, language_code, base_voice, preview_key,
      preview_bytes, preview_sha256, preview_duration_ms, candidate_until, provider_expires_at)
    VALUES (job.org_id, job.requested_by, p_job, p_attempt, p_ordinal, job.project_id,
      job.billing_details->>'provider', call.provider_ref, regexp_replace(p_model, '^models/', ''),
      job.normalized_input->>'name', job.normalized_input->>'description', job.normalized_input->>'gender',
      job.normalized_input->>'language_code', job.normalized_input->>'base_voice', p_preview_key,
      p_preview_bytes, p_preview_sha256, p_preview_duration_ms, clock_timestamp() + interval '7 days',
      p_provider_expires_at)
    RETURNING id INTO voice;
  INSERT INTO public.job_outputs (job_id, attempt_id, ordinal, kind, voice_id)
    VALUES (p_job, p_attempt, p_ordinal, 'voice', voice);
  RETURN voice;
END;
$$;
--> statement-breakpoint
-- The one settlement for every per-item service. 'pending' while a call is in
-- flight, in doubt, or created without its output recorded.
CREATE FUNCTION settle_item_job(p_job uuid, p_attempt uuid, p_token uuid)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  job public.jobs%ROWTYPE;
  attempt public.job_attempts%ROWTYPE;
BEGIN
  job := public.lock_item_job(p_job);
  IF public.item_owns_job(job, p_attempt, p_token) IS DISTINCT FROM TRUE THEN RETURN 'stale'; END IF;
  SELECT * INTO STRICT attempt FROM public.job_attempts WHERE id = p_attempt AND job_id = p_job FOR UPDATE;
  IF EXISTS (SELECT 1 FROM public.job_calls c WHERE c.attempt_id = p_attempt AND (
      c.state IN ('SUBMITTED','UNKNOWN') OR (c.state = 'SUCCEEDED' AND NOT EXISTS (
        SELECT 1 FROM public.job_outputs o WHERE o.attempt_id = c.attempt_id AND o.ordinal = c.ordinal))))
  THEN RETURN 'pending'; END IF;
  RETURN public.close_item_job(job, attempt, NULL);
END;
$$;
--> statement-breakpoint
-- A fresh lease for a RECONCILING job, to resolve calls in doubt, record
-- created voices and settle. No new calls are made while RECONCILING.
CREATE FUNCTION claim_item_reconciliation(p_job uuid, p_lease_seconds integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  job public.jobs%ROWTYPE;
  token uuid;
BEGIN
  IF p_lease_seconds IS NULL OR p_lease_seconds NOT BETWEEN 151 AND 900 THEN
    RAISE EXCEPTION 'invalid item reconciliation lease';
  END IF;
  job := public.lock_item_job(p_job);
  IF job.id IS NULL OR job.status <> 'RECONCILING' OR job.current_attempt_id IS NULL
    OR job.resolution_deadline <= clock_timestamp() OR job.lease_expires_at > clock_timestamp()
  THEN RETURN NULL; END IF;
  token := gen_random_uuid();
  UPDATE public.jobs SET execution_token = token, dispatch_retry_after = NULL,
    lease_expires_at = least(resolution_deadline, clock_timestamp() + make_interval(secs => p_lease_seconds))
    WHERE id = p_job;
  RETURN jsonb_build_object('attempt_id', job.current_attempt_id, 'token', token, 'org_id', job.org_id,
    'service', job.service, 'input', job.normalized_input, 'billing', job.billing_details,
    'calls', (SELECT jsonb_agg(jsonb_build_object('ordinal', c.ordinal, 'state', c.state,
        'provider_ref', c.provider_ref, 'has_output', EXISTS (SELECT 1 FROM public.job_outputs o
          WHERE o.attempt_id = c.attempt_id AND o.ordinal = c.ordinal)) ORDER BY c.ordinal)
      FROM public.job_calls c WHERE c.attempt_id = job.current_attempt_id));
END;
$$;
--> statement-breakpoint
-- Maintenance after a lost lease. ACCEPTED past its deadline: refund.
-- PROCESSING: a SUBMITTED call becomes UNKNOWN; with nothing in doubt the job
-- closes now, otherwise remaining calls are cancelled and the job reconciles
-- for p_reconcile_minutes from the end of the lost lease. RECONCILING past its
-- deadline: closes with what was recorded.
CREATE FUNCTION recover_item_job(p_job uuid, p_reconcile_minutes integer)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  job public.jobs%ROWTYPE;
  attempt public.job_attempts%ROWTYPE;
  until_at timestamptz;
BEGIN
  IF p_reconcile_minutes IS NULL OR p_reconcile_minutes NOT BETWEEN 1 AND 60 THEN
    RAISE EXCEPTION 'invalid item recovery deadline';
  END IF;
  job := public.lock_item_job(p_job);
  IF job.id IS NULL OR job.status NOT IN ('ACCEPTED','PROCESSING','RECONCILING')
    OR job.lease_expires_at > clock_timestamp() THEN RETURN 'skipped'; END IF;
  IF job.status = 'ACCEPTED' THEN
    IF job.dispatch_deadline > clock_timestamp() THEN RETURN 'skipped'; END IF;
    PERFORM public.release_mock_job_hold(job, 'DISPATCH_DEADLINE_EXCEEDED');
    RETURN 'refunded';
  END IF;
  SELECT * INTO STRICT attempt FROM public.job_attempts
    WHERE id = job.current_attempt_id AND job_id = p_job FOR UPDATE;
  IF job.status = 'RECONCILING' THEN
    IF job.resolution_deadline > clock_timestamp() THEN RETURN 'skipped'; END IF;
    RETURN public.close_item_job(job, attempt, 'RECONCILIATION_DEADLINE_EXCEEDED');
  END IF;
  UPDATE public.job_calls SET state = 'UNKNOWN' WHERE attempt_id = attempt.id AND state = 'SUBMITTED';
  IF NOT EXISTS (SELECT 1 FROM public.job_calls c WHERE c.attempt_id = attempt.id AND (
      c.state = 'UNKNOWN' OR (c.state = 'SUCCEEDED' AND NOT EXISTS (SELECT 1 FROM public.job_outputs o
        WHERE o.attempt_id = c.attempt_id AND o.ordinal = c.ordinal)))) THEN
    RETURN public.close_item_job(job, attempt, 'EXECUTION_LEASE_EXPIRED');
  END IF;
  PERFORM public.cancel_item_calls(attempt);
  until_at := coalesce(job.lease_expires_at, clock_timestamp()) + make_interval(mins => p_reconcile_minutes);
  IF until_at <= clock_timestamp() THEN
    RETURN public.close_item_job(job, attempt, 'RECONCILIATION_DEADLINE_EXCEEDED');
  END IF;
  UPDATE public.jobs SET status = 'RECONCILING', resolution_deadline = until_at,
    execution_token = NULL, lease_expires_at = NULL WHERE id = p_job;
  RETURN 'reconciling';
END;
$$;
--> statement-breakpoint
CREATE FUNCTION resolve_item_dead_letter(p_job uuid) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  job public.jobs%ROWTYPE;
  attempt public.job_attempts%ROWTYPE;
  disposition text;
BEGIN
  job := public.lock_item_job(p_job);
  IF job.id IS NULL THEN
    disposition := 'MISSING';
  ELSIF job.status IN ('COMPLETED','FAILED') THEN
    disposition := 'TERMINAL';
  ELSIF job.lease_expires_at > clock_timestamp() THEN
    disposition := 'ACTIVE_LEASE';
  ELSIF job.current_attempt_id IS NULL THEN
    PERFORM public.release_mock_job_hold(job, 'DLQ_EXHAUSTED');
    disposition := 'REFUNDED';
  ELSE
    SELECT * INTO STRICT attempt FROM public.job_attempts
      WHERE job_id = p_job AND id = job.current_attempt_id FOR UPDATE;
    disposition := CASE public.close_item_job(job, attempt, 'DLQ_EXHAUSTED')
      WHEN 'settled' THEN 'SETTLED' ELSE 'REFUNDED' END;
  END IF;
  INSERT INTO public.admin_audit(action, target_type, target_id, reason)
    VALUES ('JOB_DEAD_LETTER', 'job', p_job::text, disposition);
  RETURN disposition;
END;
$$;
--> statement-breakpoint
-- Voices. An organization's functions lock the organization row, then the
-- voice; GLOBAL voices are locked alone. lock_org_voice reaches only the org's
-- own voices (never a GLOBAL one, and nothing for p_org NULL).
CREATE FUNCTION lock_org_voice(p_org uuid, p_voice uuid) RETURNS public.voices
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  voice public.voices%ROWTYPE;
BEGIN
  PERFORM 1 FROM public.organizations WHERE id = p_org FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO voice FROM public.voices WHERE id = p_voice AND org_id = p_org FOR UPDATE;
  RETURN voice;
END;
$$;
--> statement-breakpoint
-- p_org NULL: a GLOBAL voice (maintenance and admin paths). Otherwise the org's
-- own voice, or with p_shared also a GLOBAL voice the org may use.
CREATE FUNCTION lock_voice(p_org uuid, p_voice uuid, p_shared boolean) RETURNS public.voices
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  voice public.voices%ROWTYPE;
BEGIN
  IF p_org IS NULL THEN
    SELECT * INTO voice FROM public.voices WHERE id = p_voice AND scope = 'GLOBAL' FOR UPDATE;
    RETURN voice;
  END IF;
  PERFORM 1 FROM public.organizations WHERE id = p_org FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO voice FROM public.voices
    WHERE id = p_voice AND (org_id = p_org OR (p_shared AND scope = 'GLOBAL')) FOR UPDATE;
  RETURN voice;
END;
$$;
--> statement-breakpoint
-- As record_manual_credit_grant (0003) and reconcile_dialogue_cost (0019) check it.
CREATE FUNCTION require_platform_admin(p_actor uuid) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF p_actor IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.platform_admins a JOIN public.users u ON u.id = a.user_id
    WHERE a.user_id = p_actor AND a.is_active AND u.is_active FOR SHARE OF a, u
  ) THEN RAISE EXCEPTION 'active platform administrator required'; END IF;
END;
$$;
--> statement-breakpoint
-- The voice lookup for TTS, dialogue and a design's base_voice: an ACTIVE voice
-- of an active organization, its own or GLOBAL. NULL when it may not be used.
CREATE FUNCTION find_usable_voice(p_org uuid, p_provider text, p_provider_voice_id text) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT jsonb_build_object('voice_id', v.id, 'scope', v.scope, 'provider', v.provider,
      'provider_voice_id', v.provider_voice_id, 'model', v.model, 'language_code', v.language_code)
    FROM public.voices v JOIN public.organizations o ON o.id = p_org AND o.is_active
    WHERE v.provider = p_provider AND v.provider_voice_id = p_provider_voice_id AND v.status = 'ACTIVE'
      AND (v.org_id = p_org OR v.scope = 'GLOBAL');
$$;
--> statement-breakpoint
-- Keeps one candidate of a finished job; its siblings go to PURGE_PENDING at once.
CREATE FUNCTION pick_voice(p_org uuid, p_voice uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  voice public.voices%ROWTYPE;
BEGIN
  voice := public.lock_org_voice(p_org, p_voice);
  IF voice.id IS NULL OR voice.status <> 'CANDIDATE' OR NOT EXISTS (
    SELECT 1 FROM public.jobs WHERE id = voice.job_id AND org_id = p_org AND status = 'COMPLETED'
  ) THEN RETURN false; END IF;
  UPDATE public.voices SET status = 'ACTIVE', picked_at = clock_timestamp() WHERE id = p_voice;
  UPDATE public.voices SET status = 'PURGE_PENDING', purge_requested_at = clock_timestamp()
    WHERE org_id = p_org AND job_id = voice.job_id AND status = 'CANDIDATE';
  RETURN true;
END;
$$;
--> statement-breakpoint
-- The 7-day rule: once a candidate of a finished job is past candidate_until,
-- the lowest-numbered candidate is kept (picked_at stays empty) and the rest
-- go to PURGE_PENDING. Returns the kept voice.
CREATE FUNCTION resolve_voice_candidates(p_org uuid, p_job uuid) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  kept uuid;
BEGIN
  PERFORM 1 FROM public.organizations WHERE id = p_org FOR UPDATE;
  IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM public.jobs WHERE id = p_job AND org_id = p_org AND status = 'COMPLETED')
    OR NOT EXISTS (SELECT 1 FROM public.voices WHERE org_id = p_org AND job_id = p_job
      AND status = 'CANDIDATE' AND candidate_until <= clock_timestamp()) THEN RETURN NULL; END IF;
  PERFORM 1 FROM public.voices WHERE org_id = p_org AND job_id = p_job AND status = 'CANDIDATE' FOR UPDATE;
  SELECT id INTO kept FROM public.voices WHERE org_id = p_org AND job_id = p_job AND status = 'CANDIDATE'
    ORDER BY ordinal LIMIT 1;
  UPDATE public.voices SET status = 'ACTIVE' WHERE id = kept;
  UPDATE public.voices SET status = 'PURGE_PENDING', purge_requested_at = clock_timestamp()
    WHERE org_id = p_org AND job_id = p_job AND status = 'CANDIDATE';
  RETURN kept;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION trash_voice(p_org uuid, p_voice uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  voice public.voices%ROWTYPE;
BEGIN
  voice := public.lock_org_voice(p_org, p_voice);
  IF voice.id IS NULL OR voice.status <> 'ACTIVE' THEN RETURN false; END IF;
  UPDATE public.voices SET status = 'TRASHED', trashed_at = clock_timestamp(),
    purge_after = clock_timestamp() + interval '15 days',
    keepalive_requested_at = NULL, keepalive_lease_until = NULL WHERE id = p_voice;
  RETURN true;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION restore_voice(p_org uuid, p_voice uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  voice public.voices%ROWTYPE;
BEGIN
  voice := public.lock_org_voice(p_org, p_voice);
  IF voice.id IS NULL OR voice.status <> 'TRASHED' OR voice.purge_after <= clock_timestamp() THEN
    RETURN false;
  END IF;
  UPDATE public.voices SET status = 'ACTIVE', trashed_at = NULL, purge_after = NULL WHERE id = p_voice;
  RETURN true;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION rename_voice(p_org uuid, p_voice uuid, p_name text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  voice public.voices%ROWTYPE;
BEGIN
  IF p_name IS NULL OR length(p_name) NOT BETWEEN 1 AND 60 THEN RAISE EXCEPTION 'invalid voice name'; END IF;
  voice := public.lock_org_voice(p_org, p_voice);
  IF voice.id IS NULL OR voice.status NOT IN ('CANDIDATE','ACTIVE') THEN RETURN false; END IF;
  UPDATE public.voices SET name = p_name WHERE id = p_voice;
  RETURN true;
END;
$$;
--> statement-breakpoint
-- A TTS or dialogue job of the org used the voice: its own or a GLOBAL one.
-- Google's expire_time is recorded separately (record_voice_expiry): only the
-- provider's value is authoritative.
CREATE FUNCTION record_voice_use(p_org uuid, p_voice uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  voice public.voices%ROWTYPE;
BEGIN
  IF p_org IS NULL THEN RETURN false; END IF;
  voice := public.lock_voice(p_org, p_voice, true);
  IF voice.id IS NULL OR voice.status <> 'ACTIVE' THEN RETURN false; END IF;
  UPDATE public.voices SET last_used_at = clock_timestamp() WHERE id = p_voice;
  RETURN true;
END;
$$;
--> statement-breakpoint
-- The latest expire_time the provider reported: after a TTS or dialogue use,
-- after use as a design's base_voice, after a keep-alive, or after a sync. The
-- org's own or a GLOBAL voice (p_org NULL: GLOBAL only). A later expiry clears
-- a pending notice and keep-alive.
CREATE FUNCTION record_voice_expiry(p_org uuid, p_voice uuid, p_expires_at timestamptz) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  voice public.voices%ROWTYPE;
  later boolean;
BEGIN
  IF p_expires_at IS NULL THEN RAISE EXCEPTION 'invalid provider voice expiry'; END IF;
  voice := public.lock_voice(p_org, p_voice, true);
  IF voice.id IS NULL OR voice.status NOT IN ('CANDIDATE','ACTIVE','TRASHED') THEN RETURN false; END IF;
  later := p_expires_at > voice.provider_expires_at;
  UPDATE public.voices SET provider_expires_at = p_expires_at,
    expiry_notified_at = CASE WHEN later THEN NULL ELSE expiry_notified_at END,
    keepalive_requested_at = CASE WHEN later THEN NULL ELSE keepalive_requested_at END,
    keepalive_lease_until = CASE WHEN later THEN NULL ELSE keepalive_lease_until END
    WHERE id = p_voice;
  RETURN true;
END;
$$;
--> statement-breakpoint
-- Stored at the provider: every voice not yet confirmed deleted, every call that
-- may have made one (PLANNED, SUBMITTED, UNKNOWN, or SUCCEEDED without its
-- voice row), and the items of accepted jobs not yet begun. Limits: 50 per
-- organization; per provider, voice_provider_slots from the latest
-- voice_design price of that provider (default 200). GLOBAL voices (org_id NULL)
-- count toward the provider's slots only. Returns NULL when there is
-- room, else ORG_VOICE_LIMIT or PROVIDER_VOICE_LIMIT. The advisory lock is held
-- to the end of the caller's transaction, which then admits its job.
CREATE FUNCTION check_voice_capacity(p_org uuid, p_provider text, p_items integer) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  org_count bigint;
  provider_count bigint;
  slots integer;
BEGIN
  IF p_org IS NULL OR p_items IS NULL OR p_items NOT BETWEEN 1 AND 100
    OR p_provider IS NULL OR p_provider NOT IN ('mock','gemini') THEN
    RAISE EXCEPTION 'invalid voice capacity request';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('film-assets:voice-capacity', 0));
  SELECT coalesce(min(slots_of), 200) INTO slots FROM (
    SELECT DISTINCT ON (r.id) (l.estimation_policy->>'voice_provider_slots')::integer AS slots_of
    FROM public.pricing_rules r JOIN public.pricing_rule_ledger l ON l.pricing_rule_id = r.id
    WHERE r.service = 'voice_design' AND r.provider = p_provider AND l.created_at <= statement_timestamp()
    ORDER BY r.id, l.version DESC) latest;
  WITH stored AS (
    SELECT org_id, provider, 1 AS n FROM public.voices
      WHERE status IN ('CANDIDATE','ACTIVE','TRASHED','PURGE_PENDING') OR (status = 'EXPIRED' AND purged_at IS NULL)
    UNION ALL
    SELECT j.org_id, j.billing_details->>'provider', 1 FROM public.job_calls c
      JOIN public.jobs j ON j.id = c.job_id
      JOIN public.services s ON s.service = j.service AND s.output_kind = 'voice'
      WHERE c.state IN ('PLANNED','SUBMITTED','UNKNOWN') OR (c.state = 'SUCCEEDED' AND NOT EXISTS (
        SELECT 1 FROM public.job_outputs o WHERE o.attempt_id = c.attempt_id AND o.ordinal = c.ordinal))
    UNION ALL
    SELECT j.org_id, j.billing_details->>'provider', (j.billing_details->>'items')::integer FROM public.jobs j
      JOIN public.services s ON s.service = j.service AND s.output_kind = 'voice'
      WHERE j.status = 'ACCEPTED' AND j.current_attempt_id IS NULL
        AND j.billing_details->>'schema_version' = '3'
  ) SELECT coalesce(sum(n) FILTER (WHERE org_id = p_org), 0), coalesce(sum(n) FILTER (WHERE provider = p_provider), 0)
    INTO org_count, provider_count FROM stored;
  IF org_count + p_items > 50 THEN RETURN 'ORG_VOICE_LIMIT'; END IF;
  IF provider_count + p_items > slots THEN RETURN 'PROVIDER_VOICE_LIMIT'; END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
-- Moves a trashed voice past purge_after to PURGE_PENDING, then returns what to
-- delete for a PURGE_PENDING voice or an EXPIRED one not yet purged. A provider
-- 404 counts as deleted. Touching updated_at rotates failed purges. p_org NULL:
-- a GLOBAL voice (as for finish_voice_purge).
CREATE FUNCTION claim_voice_purge(p_org uuid, p_voice uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  voice public.voices%ROWTYPE;
BEGIN
  voice := public.lock_voice(p_org, p_voice, false);
  IF voice.id IS NULL THEN RETURN NULL; END IF;
  IF voice.status = 'TRASHED' AND voice.purge_after <= clock_timestamp() THEN
    UPDATE public.voices SET status = 'PURGE_PENDING', purge_requested_at = clock_timestamp()
      WHERE id = p_voice RETURNING * INTO voice;
  END IF;
  IF NOT (voice.status = 'PURGE_PENDING' OR (voice.status = 'EXPIRED' AND voice.purged_at IS NULL)) THEN
    RETURN NULL;
  END IF;
  UPDATE public.voices SET updated_at = clock_timestamp() WHERE id = p_voice;
  RETURN jsonb_build_object('voice_id', voice.id, 'org_id', voice.org_id, 'provider', voice.provider,
    'provider_voice_id', voice.provider_voice_id, 'preview_key', voice.preview_key);
END;
$$;
--> statement-breakpoint
-- Records a confirmed purge: PURGE_PENDING -> DELETED (name, description and
-- preview erased); an EXPIRED voice keeps its name and loses its preview.
CREATE FUNCTION finish_voice_purge(p_org uuid, p_voice uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  voice public.voices%ROWTYPE;
BEGIN
  voice := public.lock_voice(p_org, p_voice, false);
  IF voice.id IS NULL THEN RETURN false; END IF;
  IF voice.status = 'PURGE_PENDING' THEN
    UPDATE public.voices SET status = 'DELETED', purged_at = clock_timestamp(), name = NULL, description = NULL,
      preview_key = NULL, preview_bytes = NULL, preview_sha256 = NULL, preview_duration_ms = NULL
      WHERE id = p_voice;
  ELSIF voice.status = 'EXPIRED' AND voice.purged_at IS NULL THEN
    UPDATE public.voices SET purged_at = clock_timestamp(),
      preview_key = NULL, preview_bytes = NULL, preview_sha256 = NULL, preview_duration_ms = NULL
      WHERE id = p_voice;
  ELSE
    RETURN false;
  END IF;
  RETURN true;
END;
$$;
--> statement-breakpoint
-- Expiry: provider_expires_at is the provider's own expire_time, refreshed by
-- Google to 1 year after each use. A notice is due once 60 days or less remain
-- (about 10 months after the last refresh); the user then has a 1-month
-- countdown to answer, and without an answer the voice runs out at the
-- provider's date (expire_voice). p_org NULL: a GLOBAL voice (for the admins).
CREATE FUNCTION notify_voice_expiry(p_org uuid, p_voice uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  voice public.voices%ROWTYPE;
BEGIN
  voice := public.lock_voice(p_org, p_voice, false);
  IF voice.id IS NULL OR voice.status <> 'ACTIVE' OR voice.expiry_notified_at IS NOT NULL
    OR voice.provider_expires_at - clock_timestamp() > interval '60 days'
    OR voice.provider_expires_at <= clock_timestamp() THEN RETURN false; END IF;
  UPDATE public.voices SET expiry_notified_at = clock_timestamp() WHERE id = p_voice;
  RETURN true;
END;
$$;
--> statement-breakpoint
-- Keep after a notice: records a pending keep-alive (idempotent). The Worker
-- claims it (claim_voice_keepalive), runs a 1-second hidden synthesis at
-- platform cost (the user is never charged) and reports Google's new
-- expire_time through record_voice_expiry, which clears the notice and the
-- request. It does not move provider_expires_at itself.
CREATE FUNCTION keep_voice(p_org uuid, p_voice uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  voice public.voices%ROWTYPE;
BEGIN
  voice := public.lock_org_voice(p_org, p_voice);
  IF voice.id IS NULL OR voice.status <> 'ACTIVE' OR voice.expiry_notified_at IS NULL
    OR voice.provider_expires_at <= clock_timestamp() THEN RETURN false; END IF;
  UPDATE public.voices SET keepalive_requested_at = coalesce(keepalive_requested_at, clock_timestamp())
    WHERE id = p_voice;
  RETURN true;
END;
$$;
--> statement-breakpoint
-- A leased claim on a pending keep-alive (p_org NULL: a GLOBAL voice). NULL
-- while another lease is live, or when nothing is pending. A failed keep-alive
-- is retried once its lease lapses; record_voice_expiry ends it.
CREATE FUNCTION claim_voice_keepalive(p_org uuid, p_voice uuid, p_lease_seconds integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  voice public.voices%ROWTYPE;
BEGIN
  IF p_lease_seconds IS NULL OR p_lease_seconds NOT BETWEEN 30 AND 900 THEN
    RAISE EXCEPTION 'invalid voice keep-alive lease';
  END IF;
  voice := public.lock_voice(p_org, p_voice, false);
  IF voice.id IS NULL OR voice.status <> 'ACTIVE' OR voice.keepalive_requested_at IS NULL
    OR voice.provider_expires_at <= clock_timestamp()
    OR voice.keepalive_lease_until > clock_timestamp() THEN RETURN NULL; END IF;
  UPDATE public.voices SET keepalive_lease_until = clock_timestamp() + make_interval(secs => p_lease_seconds)
    WHERE id = p_voice RETURNING * INTO voice;
  RETURN jsonb_build_object('voice_id', voice.id, 'org_id', voice.org_id, 'scope', voice.scope,
    'provider', voice.provider, 'provider_voice_id', voice.provider_voice_id, 'model', voice.model,
    'language_code', voice.language_code, 'provider_expires_at', voice.provider_expires_at,
    'lease_until', voice.keepalive_lease_until);
END;
$$;
--> statement-breakpoint
-- The provider's expiry has passed: ACTIVE -> EXPIRED, then purged like a
-- delete. p_org NULL: a GLOBAL voice.
CREATE FUNCTION expire_voice(p_org uuid, p_voice uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  voice public.voices%ROWTYPE;
BEGIN
  voice := public.lock_voice(p_org, p_voice, false);
  IF voice.id IS NULL OR voice.status <> 'ACTIVE' OR voice.provider_expires_at > clock_timestamp() THEN
    RETURN false;
  END IF;
  UPDATE public.voices SET status = 'EXPIRED', expired_at = clock_timestamp(),
    keepalive_requested_at = NULL, keepalive_lease_until = NULL WHERE id = p_voice;
  RETURN true;
END;
$$;
--> statement-breakpoint
-- GLOBAL voices: the designed voices already in the Google project, imported by
-- a platform admin and usable by every organization. Idempotent on the provider
-- voice id: a repeat returns the same voice and only records a later
-- expire_time. The preview, when given, lives at
-- global/voices/{provider_voice_id}/sample.wav. Google may hold a voice without
-- a description, gender or language: a blank one is stored as NULL.
CREATE FUNCTION import_global_voice(
  p_actor uuid, p_provider text, p_provider_voice_id text, p_model text, p_name text,
  p_description text, p_gender text, p_language_code text, p_provider_expires_at timestamptz,
  p_preview_key text, p_preview_bytes bigint, p_preview_sha256 text, p_preview_duration_ms integer
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  voice public.voices%ROWTYPE;
  created uuid;
BEGIN
  PERFORM public.require_platform_admin(p_actor);
  IF p_provider IS NULL OR p_provider_voice_id IS NULL OR p_model IS NULL
    OR p_provider_expires_at IS NULL OR p_provider_expires_at <= clock_timestamp() THEN
    RAISE EXCEPTION 'invalid provider voice';
  END IF;
  IF p_preview_key IS DISTINCT FROM 'global/voices/' || p_provider_voice_id || '/sample.wav'
    AND p_preview_key IS NOT NULL THEN
    RAISE EXCEPTION 'invalid voice preview key';
  END IF;
  INSERT INTO public.voices (scope, created_by, provider, provider_voice_id, model, name, description,
      gender, language_code, preview_key, preview_bytes, preview_sha256, preview_duration_ms,
      status, provider_expires_at)
    VALUES ('GLOBAL', p_actor, p_provider, p_provider_voice_id, regexp_replace(p_model, '^models/', ''),
      p_name, nullif(btrim(p_description), ''), nullif(btrim(p_gender), ''),
      nullif(btrim(p_language_code), ''), p_preview_key, p_preview_bytes, p_preview_sha256,
      p_preview_duration_ms, 'ACTIVE', p_provider_expires_at)
    ON CONFLICT ON CONSTRAINT voices_provider_voice_uq DO NOTHING
    RETURNING id INTO created;
  IF created IS NOT NULL THEN
    INSERT INTO public.admin_audit (actor_user_id, action, target_type, target_id, details)
      VALUES (p_actor, 'GLOBAL_VOICE_IMPORT', 'voice', created::text,
        jsonb_build_object('provider', p_provider, 'provider_voice_id', p_provider_voice_id));
    RETURN created;
  END IF;
  SELECT * INTO STRICT voice FROM public.voices
    WHERE provider = p_provider AND provider_voice_id = p_provider_voice_id FOR UPDATE;
  IF voice.scope <> 'GLOBAL' OR voice.status IN ('DELETED','EXPIRED') THEN
    RAISE EXCEPTION 'provider voice cannot be imported';
  END IF;
  PERFORM public.record_voice_expiry(NULL, voice.id, greatest(voice.provider_expires_at, p_provider_expires_at));
  RETURN voice.id;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION trash_global_voice(p_actor uuid, p_voice uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  voice public.voices%ROWTYPE;
BEGIN
  PERFORM public.require_platform_admin(p_actor);
  voice := public.lock_voice(NULL, p_voice, false);
  IF voice.id IS NULL OR voice.status <> 'ACTIVE' THEN RETURN false; END IF;
  UPDATE public.voices SET status = 'TRASHED', trashed_at = clock_timestamp(),
    purge_after = clock_timestamp() + interval '15 days',
    keepalive_requested_at = NULL, keepalive_lease_until = NULL WHERE id = p_voice;
  INSERT INTO public.admin_audit (actor_user_id, action, target_type, target_id)
    VALUES (p_actor, 'GLOBAL_VOICE_TRASH', 'voice', p_voice::text);
  RETURN true;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION restore_global_voice(p_actor uuid, p_voice uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  voice public.voices%ROWTYPE;
BEGIN
  PERFORM public.require_platform_admin(p_actor);
  voice := public.lock_voice(NULL, p_voice, false);
  IF voice.id IS NULL OR voice.status <> 'TRASHED' OR voice.purge_after <= clock_timestamp() THEN
    RETURN false;
  END IF;
  UPDATE public.voices SET status = 'ACTIVE', trashed_at = NULL, purge_after = NULL WHERE id = p_voice;
  INSERT INTO public.admin_audit (actor_user_id, action, target_type, target_id)
    VALUES (p_actor, 'GLOBAL_VOICE_RESTORE', 'voice', p_voice::text);
  RETURN true;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION rename_global_voice(p_actor uuid, p_voice uuid, p_name text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  voice public.voices%ROWTYPE;
BEGIN
  PERFORM public.require_platform_admin(p_actor);
  IF p_name IS NULL OR length(p_name) NOT BETWEEN 1 AND 60 THEN RAISE EXCEPTION 'invalid voice name'; END IF;
  voice := public.lock_voice(NULL, p_voice, false);
  IF voice.id IS NULL OR voice.status <> 'ACTIVE' THEN RETURN false; END IF;
  UPDATE public.voices SET name = p_name WHERE id = p_voice;
  INSERT INTO public.admin_audit (actor_user_id, action, target_type, target_id, details)
    VALUES (p_actor, 'GLOBAL_VOICE_RENAME', 'voice', p_voice::text,
      jsonb_build_object('from', voice.name, 'to', p_name));
  RETURN true;
END;
$$;
--> statement-breakpoint
-- A trashed GLOBAL voice goes to PURGE_PENDING at once; the Worker then deletes
-- it through claim_voice_purge(NULL, ...) and finish_voice_purge(NULL, ...).
CREATE FUNCTION purge_global_voice(p_actor uuid, p_voice uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  voice public.voices%ROWTYPE;
BEGIN
  PERFORM public.require_platform_admin(p_actor);
  voice := public.lock_voice(NULL, p_voice, false);
  IF voice.id IS NULL OR voice.status <> 'TRASHED' THEN RETURN false; END IF;
  UPDATE public.voices SET status = 'PURGE_PENDING', purge_requested_at = clock_timestamp() WHERE id = p_voice;
  INSERT INTO public.admin_audit (actor_user_id, action, target_type, target_id)
    VALUES (p_actor, 'GLOBAL_VOICE_PURGE', 'voice', p_voice::text);
  RETURN true;
END;
$$;
--> statement-breakpoint
-- keep_voice for a GLOBAL voice with a pending notice.
CREATE FUNCTION keep_global_voice(p_actor uuid, p_voice uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  voice public.voices%ROWTYPE;
BEGIN
  PERFORM public.require_platform_admin(p_actor);
  voice := public.lock_voice(NULL, p_voice, false);
  IF voice.id IS NULL OR voice.status <> 'ACTIVE' OR voice.expiry_notified_at IS NULL
    OR voice.provider_expires_at <= clock_timestamp() THEN RETURN false; END IF;
  IF voice.keepalive_requested_at IS NULL THEN
    UPDATE public.voices SET keepalive_requested_at = clock_timestamp() WHERE id = p_voice;
    INSERT INTO public.admin_audit (actor_user_id, action, target_type, target_id)
      VALUES (p_actor, 'GLOBAL_VOICE_KEEP', 'voice', p_voice::text);
  END IF;
  RETURN true;
END;
$$;
--> statement-breakpoint
-- One lease per provider for the Worker's orphan-voice scan. A claim succeeds
-- when the previous lease has run out and holds the next one for
-- p_lease_seconds (60..86400): the scan runs at most once per lease.
CREATE TABLE "voice_orphan_scans" (
	"provider" text PRIMARY KEY NOT NULL,
	"lease_until" timestamp with time zone NOT NULL,
	CONSTRAINT "voice_orphan_scans_provider_check" CHECK (provider IN ('mock','gemini'))
);
--> statement-breakpoint
CREATE FUNCTION claim_voice_orphan_scan(p_provider text, p_lease_seconds integer) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  claimed text;
BEGIN
  IF p_provider IS NULL OR p_provider NOT IN ('mock','gemini')
    OR p_lease_seconds IS NULL OR p_lease_seconds NOT BETWEEN 60 AND 86400 THEN
    RAISE EXCEPTION 'invalid orphan scan lease';
  END IF;
  INSERT INTO public.voice_orphan_scans (provider, lease_until)
    VALUES (p_provider, clock_timestamp() + make_interval(secs => p_lease_seconds))
    ON CONFLICT (provider) DO UPDATE SET lease_until = EXCLUDED.lease_until
      WHERE public.voice_orphan_scans.lease_until <= clock_timestamp()
    RETURNING provider INTO claimed;
  RETURN claimed IS NOT NULL;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION guard_job_calls(), guard_voices(), lock_item_job(uuid),
  item_owns_job(public.jobs, uuid, uuid), release_item_call_hold(uuid, date, bigint, bigint),
  cancel_item_calls(public.job_attempts), close_item_job(public.jobs, public.job_attempts, text),
  claim_item_dispatch(uuid, integer), record_item_dispatch(uuid, timestamptz),
  begin_item_job(uuid, integer, bigint), begin_item_call(uuid, uuid, uuid, integer, integer),
  record_item_call(uuid, uuid, uuid, integer, text, text, integer, integer, integer, text),
  record_item_voice(uuid, uuid, uuid, integer, text, timestamptz, text, bigint, text, integer),
  settle_item_job(uuid, uuid, uuid), claim_item_reconciliation(uuid, integer),
  recover_item_job(uuid, integer), resolve_item_dead_letter(uuid), lock_org_voice(uuid, uuid),
  lock_voice(uuid, uuid, boolean), require_platform_admin(uuid), find_usable_voice(uuid, text, text),
  pick_voice(uuid, uuid), resolve_voice_candidates(uuid, uuid), trash_voice(uuid, uuid),
  restore_voice(uuid, uuid), rename_voice(uuid, uuid, text), record_voice_use(uuid, uuid),
  record_voice_expiry(uuid, uuid, timestamptz), check_voice_capacity(uuid, text, integer),
  claim_voice_purge(uuid, uuid), finish_voice_purge(uuid, uuid), notify_voice_expiry(uuid, uuid),
  keep_voice(uuid, uuid), claim_voice_keepalive(uuid, uuid, integer), expire_voice(uuid, uuid),
  import_global_voice(uuid, text, text, text, text, text, text, text, timestamptz, text, bigint, text, integer),
  trash_global_voice(uuid, uuid), restore_global_voice(uuid, uuid), rename_global_voice(uuid, uuid, text),
  purge_global_voice(uuid, uuid), keep_global_voice(uuid, uuid),
  claim_voice_orphan_scan(text, integer) FROM PUBLIC;
