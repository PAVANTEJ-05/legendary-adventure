# Phase 6: Voice Design

Branch `feat/voice-design`, from `main` at `17472db`. This doc records the operator's decisions of 2026-12-12 and the build plan. It is the spec for the slices below. Change a decision here only after the operator approves it.

## Decisions (operator, 2026-12-12)

| Topic | Decision |
| --- | --- |
| Price | 1200 credits per voice sample. One Gemini `voices.create` call returns one voice and one sample and costs 1200 credits. Only samples that were actually created are charged. A failed call costs nothing. |
| Variants | The user picks 1, 2 or 3 variants per design job and hears every sample. |
| Choosing | Picking a variant deletes the other variants from Google immediately, after a clear confirmation in the UI. If a design is not picked within 7 days, the lowest-numbered created variant is kept and the rest are deleted. |
| Ownership | Voices are org-owned (scope ORG). The 29 pre-existing provider voices are GLOBAL (Studio) voices that platform admins manage and every org can use. A project is optional and is recorded only as provenance. |
| Caps | 50 stored voices per org. 200 stored voices per Google project across all orgs (provider limit). |
| Concurrency | Up to 3 active jobs per org across all services. This replaces the one-active-job unique index. |
| Modularity | Generic seams: a `services` registry, generic `job_calls` and `job_outputs`, one `settle_item_job` for every per-item service, and a TypeScript `ServiceModule` registry. TTS and dialogue keep their code and can move behind the registry later. |
| Existing DB objects | Approved: `service = 'tts'` guards on the existing TTS and dialogue lock functions; a foreign key to `services` that replaces the two hardcoded `pricing_rules` CHECKs; the 3-job concurrency change. Nothing else that already exists is altered. |
| Base voice | Restored (correction, 2026-12-12). `prompted.base_voice` takes a built-in voice name or a voice the org can use. The description then describes changes to that voice. Same 1200 credits per sample. |
| Delete | A deleted voice goes to Trash for 15 days and can be restored. It is then deleted from Google and its preview WAV is removed from S3. |
| Global voices | The 29 designed voices already in the Google project are imported as admin-owned GLOBAL voices that every org can use in TTS and dialogue. They don't count toward any org's 50. Admins can rename, trash, keep or remove them. |
| Cost variance | Sample size and cost vary by call and the margin is large. Use a fixed per-call budget hold and record the reported usage; don't model variance. |
| Expiry | Only speech synthesis, or use as a `base_voice`, resets Google's clock, to a full year. `get` and `list` do not. About 10 months after the last refresh (60 days before `expire_time`), start a 1-month countdown and ask the user. The notice is in-app only (banner and countdown); no email. Keep runs a hidden 1-second synthesis at platform cost (never charged), which adds a year. Delete trashes the voice. No answer means it expires at Google's date. |
| Orphan voices | A voice that our design job created at Google but never recorded raises an alarm only. Nothing deletes it automatically; an admin deletes it manually. |
| Safety | Rely on Google's own refusals. A refused call fails and is not charged. |
| Limits | Description 20–1000 characters. Name 1–60 characters. |

## Provider facts (public docs, 2026-12-12)

- `POST /v1beta/voices` with `{store: true, voice: {model, type: "prompted", display_name, gender, language_code, prompted: {input}}}` returns `{id: "voice_…", sample_audio: {mime_type: "audio/wav", data}}`. There is one voice and one sample per call, and no candidate count. `get`, `list` (no `sample_audio`, filters on `type` and `language_code`) and `delete` exist.
- Prompted voices are stored only (`store: true`). The limit is 200 per Google project, with a TTL of 1 year from last use.
- `gemini-3.8-flash-tts` and `gemini-3.8-flash-lite-tts` accept a designed voice through `/v1beta/interactions` with `speech_config: [{voice: "voice_…"}]`. That is the endpoint the TTS adapter already uses.
- No price is published for creation or for the sample. The one live call (2026-12-12, [spike record](../provider-spikes.md#gemini-voice-design--live-sample-2026-12-12)) took 16.4 s and returned `expire_time` (+1 year), a 25.000 s 24 kHz mono WAV (1.2 MB, with a C2PA chunk) and `usage`: 191 input, 625 output and 79 thought tokens. That is about USD 0.0129 per sample at the January 2027 rates, against the 1200-credit (₹12) price.

## Database: migration 0023

1. **`services` registry.** Columns: `service` PK, `billing_unit` (`PER_OUTPUT_MINUTE` or `PER_ITEM`), `output_kind` (`audio` or `voice`), and `UNIQUE (service, billing_unit)`. Seed rows: `tts`, `sfx` and `bgm` per minute with audio output; `voice_design` per item with voice output. Drop `pricing_rules_service_check` and `pricing_rules_unit_matches_service_ck`, and add an FK from `pricing_rules (service, billing_unit)`. A new service then becomes one row instead of a CHECK rewrite.
2. **Concurrency.** Drop `jobs_active_per_org_idx`. A `BEFORE INSERT` trigger on `jobs` locks the organization row and refuses a fourth ACCEPTED or PROCESSING job with a named error that the API maps to the existing 409.
3. **Service guards.** Add `AND service = 'tts'` to the existing TTS and dialogue lock and claim functions. The bodies are otherwise unchanged.
4. **`job_calls`.** One row per provider call of a per-item job. PK `(attempt_id, ordinal)`. Columns: state (`PLANNED`, `SUBMITTED`, `SUCCEEDED`, `FAILED`, `UNKNOWN`), budget hold and actual micro-USD, `provider_ref`, `usage` jsonb, error code and timestamps.
5. **`job_outputs`.** One row per output: `(job_id, attempt_id, ordinal, kind, asset_id NULL, voice_id NULL)`, with exactly one of the two set. This gives N outputs per job without touching `assets_one_per_job_uq`.
6. **`voices`.** Reusable identities, kept separate from audio assets. `scope` is `ORG` (owned by one org) or `GLOBAL` (imported by a platform admin, usable by every org, never a candidate):
   - **Provenance:** job, attempt and ordinal, plus an optional project (ORG only). A GLOBAL voice records `created_by` instead.
   - **Provider identity:** provider, `provider_voice_id`, compatible model, name, description, gender, language and an optional `base_voice`.
   - **Preview:** key, bytes, sha256 and duration, all set or all empty.
   - **Selection:** `picked_at` and `candidate_until`.
   - **Lifecycle:** status (`CANDIDATE`, `ACTIVE`, `TRASHED`, `PURGE_PENDING`, `DELETED`, `EXPIRED`) with timestamp guards like `assets`; `last_used_at`, `provider_expires_at`, `expiry_notified_at`, `keepalive_requested_at` and `keepalive_lease_until`.
7. **Per-item job functions** for `billing_details.schema_version = '3'`: claim and record dispatch, begin the job (plan N calls with budget holds), begin a call, record a call outcome, record a designed voice, `settle_item_job` (charge `credits_per_unit × succeeded calls` in one SETTLE, or release when none succeeded), recover and dead-letter.
8. **Voice functions:**
   - pick a variant (others go to `PURGE_PENDING`);
   - trash, restore and rename;
   - record use;
   - capacity check, covering 50 per org (GLOBAL voices excluded) and 200 per Google project (GLOBAL voices included), under an advisory lock and counting in-flight calls;
   - claim and finish purge;
   - the 7-day candidate rule;
   - expiry notice, keep (a keep-alive claimed by the Worker at platform cost, +1 year) and expire;
   - GLOBAL voice admin functions (import, rename, trash, restore, keep, purge);
   - an orphan-scan lease (`claim_voice_orphan_scan`). The scan only reports and never deletes.
9. **Grants.** EXECUTE on the new functions only. Column-level SELECT on `voices` and `job_calls` for `film_runtime`. No table-wide UPDATE.
10. **Seed.** The `voice_design` rule becomes `gemini-3.8-flash-tts`, `PER_ITEM`, 1200 credits, with `max_items: 3`, disabled until the operator enables it.

## Backend

- **`backend/src/services/registry.ts`.** A `ServiceModule` has a request schema, estimate, admit, executor, dead-letter and catalog entry. The API and Worker route registered modules first and fall through to the existing TTS and dialogue code unchanged.
- **`services/voice-design/`.** Contracts (`variants` 1–3, name, description, gender, language, optional `base_voice`), estimate (`1200 × variants`), admission (capacity check), and an executor that makes one call per variant and is recoverable. The variant calls run in parallel. The job settles after the last call ends, and only created voices are charged. The Worker checks for 125 seconds before starting the calls. Each create has a 100-second HTTP timeout. Reconciliation resolves calls one at a time with a 75-second reserve. Samples go to `org/{org}/jobs/{job}/attempts/{attempt}/variants/{n}/sample.wav`.
- **Recovery.** `display_name` carries a call reference. After a timeout or crash, `voices.list` finds the created voice, so no duplicate is made and the user is charged once.
- **API.**
  - `GET /v1/catalog`.
  - Voice-design estimates and jobs.
  - Voices: `GET /v1/voices`, `GET /v1/voices/:id/preview-url`, `PATCH` (rename), and actions pick, trash, restore and keep.
  - Regenerated OpenAPI.
- **TTS and dialogue.** A `resolveVoice` helper accepts a built-in voice, an ACTIVE voice that the org owns, or an ACTIVE GLOBAL voice. It replaces the Kore locks in `estimate.ts`, `tts.ts` and `dialogue-estimate.ts`, and records the voice's last use.
- **Maintenance (Worker schedule).** Voice purge, the 7-day candidate rule, expiry notices and expiry, keep-alive synthesis at platform cost, and an orphan scan that only logs untracked provider voices for the alarm and never deletes them.

## Frontend

- **Design page.** Wire it to the real API. Variants 1–3, an estimate line ("1200 credits × N"), and sample players. A "Keep this one" action with a confirmation that the other variants will be deleted permanently. An optional base voice: a built-in voice or a voice the org can use. The description then describes changes to that voice.
- **Your voices.** A real list feeding the picker, with the org's own voices and the GLOBAL voices. Rename, trash and restore. An in-app expiry warning (banner and countdown, no email) with Keep or Delete. A quota line (n of 50, GLOBAL voices not counted).

## Infra

- No new Lambda. A runtime flag for voice design, and alarms on failed calls, failed purges, failed keep-alives and orphan provider voices. Verified with `cdk synth` only. Claude does not deploy.

## Slices and gates

1. Migration 0023, schema.ts, grants, seed, SQL tests (Postgres container, run with the operator's go-ahead).
2. Registry seam and the voice-design module: contracts, estimate, admission, with unit tests.
3. Gemini voices adapter and mock, recovery by list, with loopback tests.
4. Worker executor, maintenance and S3 preview, with unit tests.
5. API routes and OpenAPI, with unit tests.
6. TTS and dialogue designed-voice resolution, with unit tests.
7. Frontend.
8. Infra flag and alarms, with `cdk synth`.
9. Full typecheck, lint and unit suite, run one file at a time.

Each new function gets its tests in the same slice.

### Production accounting follow-up

Migration `0024` lets a successful Gemini call retain its original provider budget hold when usage is absent. The Worker records the voice and settles customer credits once. The attempt records unknown provider cost and retains any metered cost from sibling calls. The scheduled diagnostic includes committed per-item costs while the attempt is open or has unresolved cost.

Local tests passed for a recovered create and duplicate delivery, mixed metered and unresolved calls, the upgrade from `0023`, and a fresh installation. The migration preserves the `0023` hash, prior usage records, and runtime grants. Retained holds are pending evidence for cost review, including across month boundaries. Production activation follows the [operator runbook](../../infra/README.md#turn-on-voice-design).

### Production activation fixes

Use Gemini's prompted-voice filter and REST pagination for both recovery and the inventory scan. The scheduler should use the deployed Voice Design Worker to resume reconciliation and process existing voice expiry requests, with its new-design flag governing redispatch of accepted designs. Verify the production handler with the legacy flag off, the approved pause behavior, and the dispatch selection against local PostgreSQL. Prepare a code-only production update after the focused checks.

The fixes passed the focused handler, Gemini adapter, and PostgreSQL regressions. The strictly synthesized production update changes the Worker code asset. Deployment verification will include a completed production orphan inventory scan. [Session evidence](../../SESSION_LOG.md#2026-12-12--voice-design-production-activation-fixes)

### Production create timeouts

Recent production requests crossed the old 60-second create cutoff. Give Gemini 100 seconds and reserve another 25 seconds in the executor for preview and database work. If an ambiguous create leaves less than 75 seconds, record its unknown outcome and let scheduled reconciliation look up the existing call. Log the adapter's failure reason or HTTP status and code. Existing customer reservations and provider cost accounting use the same recovery and settlement paths.

The deadline, deferred lookup and settlement tests passed with mocked Gemini and disposable PostgreSQL. The Sydney production Worker update completed and its new revision is active. A fresh funded single-variant check remains pending. [Deployment evidence](../../SESSION_LOG.md#2026-12-12--production-voice-design-timeout-fix-deployed)

## API contract (shared by the backend and frontend slices)

All routes sit under `/v1`, use the existing Cognito JWT and the `/orgs/:orgId` membership middleware, and return the existing error envelope. Ids are uuids unless noted. `voice_id` is the provider id (`voice_…`). It is what TTS and dialogue requests send as `voice_id`, and `find_usable_voice` authorizes it for the org: the org's own ACTIVE voices plus GLOBAL ACTIVE voices.

| Method and path | Body or query | Response |
| --- | --- | --- |
| `GET /orgs/:orgId/catalog` | none | `{services:[{service, enabled, models:[{id, label, summary, billing_unit:"minute"\|"voice", credits_per_unit, limits}]}]}`. For voice_design: `billing_unit:"voice"`, `credits_per_unit:"1200"`, `limits:{max_variants:3, description:{min:20,max:1000}, name:{min:1,max:60}, org_voice_cap:50}` |
| `POST /orgs/:orgId/estimates` | `{service:"voice_design", name, description, gender?, language_code, base_voice?, variants:1-3, project_id?}` | existing estimate shape plus `per_item_credits`, `variants` (slice 2) |
| `POST /orgs/:orgId/jobs` | the same plus `max_authorized_credits`, with an `Idempotency-Key` header | the existing job response; `service:"voice_design"` (slice 2) |
| `GET /orgs/:orgId/voices` | `?scope=org\|global\|all` (default all), `?status=candidate\|active\|trashed`, `?job_id=` | `{voices:[Voice], org_voice_count, org_voice_cap}` |
| `GET /orgs/:orgId/voices/:id` | none | `Voice` |
| `GET /orgs/:orgId/voices/:id/preview-url` | none | `{url, expires_at}` (short-lived signed GET for the sample WAV) |
| `PATCH /orgs/:orgId/voices/:id` | `{name}` | `Voice` |
| `POST /orgs/:orgId/voices/:id/pick` | none | `{kept: Voice, deleted_ids: [uuid]}`. The other candidates of that design job go to deletion |
| `POST /orgs/:orgId/voices/:id/trash` and `/restore` | none | `Voice` |
| `POST /orgs/:orgId/voices/:id/keep` | none | `Voice` (keep-alive requested) |
| `GET /admin/voices`, `POST /admin/voices/:id/{rename,trash,restore,keep,purge}` | as above | admin management of GLOBAL voices |

`Voice` = `{id, voice_id, scope:"org"|"global", status:"candidate"|"active"|"trashed"|"purge_pending", name, description, gender, language_code, base_voice, job_id, ordinal, created_at, picked_at, candidate_until, last_used_at, expires_at, expiry_notified_at, keepalive_requested_at, purge_after, has_preview}`. Fields that don't apply are null.

Importing the 29 existing Google voices as GLOBAL voices: an operator script, `backend/scripts/import-global-voices.ts`. It runs `listPrompted`, then `get` for each sample, uploads to `global/voices/{voice_id}/sample.wav`, then calls `import_global_voice`. It is idempotent, requires `--admin <user uuid>` and supports `--dry-run`, `--limit` and `--local`. The operator runs it per environment; Claude never runs it against a deployed environment.
