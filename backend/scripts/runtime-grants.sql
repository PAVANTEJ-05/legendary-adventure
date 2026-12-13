-- Apply as the migration owner after provisioning the film_runtime role.
GRANT SELECT ON users, organizations, memberships, platform_admins, credit_accounts, jobs, projects, assets TO film_runtime;
GRANT INSERT ON users, organizations, memberships, credit_accounts, projects TO film_runtime;
GRANT SELECT, INSERT ON admin_audit TO film_runtime;
GRANT USAGE ON SEQUENCE admin_audit_id_seq TO film_runtime;
GRANT SELECT ON pricing_rules, pricing_rule_ledger, credit_reservations, credit_ledger, provider_controls TO film_runtime;
GRANT INSERT ON jobs TO film_runtime;
GRANT EXECUTE ON FUNCTION lock_mock_provider(), lock_generation_provider(text), reserve_job_credits(uuid, uuid),
  record_manual_credit_grant(uuid, uuid, bigint, text, text, uuid) TO film_runtime;
GRANT EXECUTE ON FUNCTION claim_mock_dispatch(uuid, uuid, integer),
  record_mock_dispatch(uuid, uuid, timestamptz, integer),
  expire_mock_admission(uuid, uuid) TO film_runtime;
GRANT EXECUTE ON FUNCTION claim_mock_execution(uuid, integer), begin_mock_submission(uuid, uuid, uuid),
  record_mock_outcome(uuid, uuid, uuid, text, bigint, jsonb, integer),
  recover_mock_execution(uuid, integer) TO film_runtime;
GRANT EXECUTE ON FUNCTION claim_mock_output(uuid, uuid, integer), release_mock_output_claim(uuid, uuid, uuid),
  settle_mock_output(uuid, uuid, uuid, bigint, text, integer), resolve_mock_dead_letter(uuid) TO film_runtime;
GRANT SELECT (id,job_id,phase,cost_status,usage) ON job_attempts TO film_runtime;
GRANT EXECUTE ON FUNCTION advance_project_purge(uuid, uuid), advance_asset_purge(uuid, uuid),
  begin_storage_cleanup(uuid), finish_storage_cleanup(uuid, text), finish_project_purge(uuid, uuid) TO film_runtime;
GRANT SELECT, INSERT, UPDATE ON storage_inventory TO film_runtime;
GRANT SELECT ON platform_budgets TO film_runtime;
GRANT SELECT (budget_month,actual_cost_micro_usd,exposure_micro_usd) ON job_attempts TO film_runtime;
GRANT UPDATE (is_active, email) ON users TO film_runtime;
GRANT UPDATE ON organizations, projects, assets TO film_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON tts_token_counts TO film_runtime;
GRANT SELECT, INSERT, UPDATE ON tts_token_rate_limits TO film_runtime;
GRANT EXECUTE ON FUNCTION lock_dialogue_pricing_rule(uuid) TO film_runtime;
GRANT EXECUTE ON FUNCTION begin_dialogue_call(uuid,integer,bigint),
  record_dialogue_call(uuid,uuid,uuid,integer,text,integer,integer,integer),
  checkpoint_dialogue_call(uuid,uuid,uuid,integer,integer,text), recover_dialogue_execution(uuid,integer) TO film_runtime;
GRANT SELECT (attempt_id,state,hold_micro_usd,actual_micro_usd) ON dialogue_calls TO film_runtime;
GRANT SELECT (estimated_cost_micro_usd) ON job_attempts TO film_runtime;
GRANT EXECUTE ON FUNCTION claim_dialogue_wake(uuid,integer), record_dialogue_wake(uuid,timestamptz),
  defer_dialogue_recovery(uuid), resolve_dialogue_dead_letter(uuid) TO film_runtime;
GRANT SELECT (ordinal) ON dialogue_calls TO film_runtime;
GRANT EXECUTE ON FUNCTION claim_dialogue_output(uuid,integer), fail_dialogue_output(uuid,uuid,uuid,integer),
  settle_dialogue_output(uuid,uuid,uuid,bigint,text,integer) TO film_runtime;
GRANT SELECT (frames) ON dialogue_calls TO film_runtime;
GRANT SELECT ON services TO film_runtime;
GRANT EXECUTE ON FUNCTION claim_item_dispatch(uuid,integer), record_item_dispatch(uuid,timestamptz),
  begin_item_job(uuid,integer,bigint), begin_item_call(uuid,uuid,uuid,integer,integer),
  record_item_call(uuid,uuid,uuid,integer,text,text,integer,integer,integer,text),
  record_item_voice(uuid,uuid,uuid,integer,text,timestamptz,text,bigint,text,integer),
  settle_item_job(uuid,uuid,uuid), claim_item_reconciliation(uuid,integer),
  recover_item_job(uuid,integer), resolve_item_dead_letter(uuid) TO film_runtime;
GRANT SELECT ON provider_budgets TO film_runtime;
GRANT EXECUTE ON FUNCTION record_item_call_cost(uuid,uuid,uuid,integer,text,text,bigint,jsonb,text),
  record_item_asset(uuid,uuid,uuid,integer,text,bigint,text,bigint,integer,integer) TO film_runtime;
GRANT EXECUTE ON FUNCTION check_voice_capacity(uuid,text,integer), pick_voice(uuid,uuid),
  resolve_voice_candidates(uuid,uuid), trash_voice(uuid,uuid), restore_voice(uuid,uuid),
  rename_voice(uuid,uuid,text), record_voice_use(uuid,uuid), record_voice_expiry(uuid,uuid,timestamptz),
  claim_voice_purge(uuid,uuid), finish_voice_purge(uuid,uuid), notify_voice_expiry(uuid,uuid),
  keep_voice(uuid,uuid), expire_voice(uuid,uuid) TO film_runtime;
GRANT EXECUTE ON FUNCTION find_usable_voice(uuid,text,text), claim_voice_keepalive(uuid,uuid,integer),
  import_global_voice(uuid,text,text,text,text,text,text,text,timestamptz,text,bigint,text,integer),
  trash_global_voice(uuid,uuid), restore_global_voice(uuid,uuid), rename_global_voice(uuid,uuid,text),
  purge_global_voice(uuid,uuid), keep_global_voice(uuid,uuid), claim_voice_orphan_scan(text,integer)
  TO film_runtime;
GRANT SELECT (id,scope,org_id,created_by,job_id,attempt_id,ordinal,project_id,provider,provider_voice_id,model,
  name,description,gender,language_code,base_voice,preview_key,preview_bytes,preview_sha256,preview_duration_ms,
  picked_at,candidate_until,status,trashed_at,purge_after,purge_requested_at,expired_at,purged_at,last_used_at,
  provider_expires_at,expiry_notified_at,keepalive_requested_at,keepalive_lease_until,created_at,updated_at)
  ON voices TO film_runtime;
GRANT SELECT (attempt_id,job_id,ordinal,state,hold_micro_usd,actual_micro_usd,provider_ref,error_code,
  submitted_at,finished_at) ON job_calls TO film_runtime;
