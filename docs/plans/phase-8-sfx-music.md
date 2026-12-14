# Phase 8: Sound effects and Music (OpenRouter Seed Audio 1.5)

Branch `feat/sfx-music-openrouter`, from `v1-main` at `0b4149c`.

## Decisions (operator, 2026-12-12)

- **Scope.** SFX (`sfx`) and Music (`bgm`) go into the production release. Each is off until its own go-live steps are complete.
- **Provider.** OpenRouter, model `bytedance-seed/seed-audio-1-5`, for both services, called through the `@openrouter/sdk` TypeScript SDK. The API key is supplied after the build.
- **Price.** 2200 credits per output minute (1 credit = 1 paisa), the same for SFX and Music.
- **Billing.** The same as TTS: reserve first, then settle on the measured output.
- **Format.** Request PCM and store it as WAV, the same as speech clips.
- **Rights.** Build now. Before go-live, the operator confirms that the BytePlus/Seed terms allow commercial use of the output. This is a runbook step.

## Provider facts (public docs and SDK source, 2026-12-12)

- **Endpoint.** Synchronous `POST /api/v1/audio/speech` with body `{model, input, response_format: "pcm", provider: {allow_fallbacks: false}}`.
  - Success returns raw audio bytes (`audio/pcm`, 16-bit little-endian), not JSON.
  - The generation id is in the `X-Generation-Id` header.
  - Errors are JSON: `{error: {code, message}}`.
  - The SDK call is `openRouter.tts.createSpeech({speechRequest})`, which returns a byte stream.
- **No length parameter.** The prompt describes the clip, and the model makes up to 6 minutes.
- **Billing.** OpenRouter bills only the seconds generated: $0.15 per minute ($0.0025/s). Its pre-flight balance check assumes 360 s.
- **Usage.** Cost and duration come from `GET /api/v1/generation?id=…` (`total_cost`, `billed_duration_ms`). The sync response carries no cost.
- **SDK retries.** By default the SDK retries 5xx and connection errors for up to an hour with no timeout. A retry could repeat a paid generation, so every call sets `retries: {strategy: "none"}` and an explicit `timeoutMs`.
- **No idempotency key.** A timeout or a crash after submission is therefore an UNKNOWN call. It is never re-submitted (PROJECT_CONTEXT §11).
- **Data.** The provider retains prompts (no ZDR), and output rights are unconfirmed (see Rights above).
- **Unconfirmed until the probe call.** PCM sample rate and channel count, minimum length, the `input` character limit, how the SDK exposes the generation-id header, and how soon the generation lookup is ready.

## Billing (TTS-style hold, measured settle)

Constants: `max_ms = 360 000`, `price = 2200`.

- **Hold.** `hold = ceil(max_ms × price / 60 000) = 13 200` credits per job. Seed Audio cannot be asked for a shorter clip, so the hold covers the longest clip it can return.
- **Charge.** `charge = min(max_authorized, ceil(measured_ms × price / 60 000))`, rounded once. Up to the hold it settles as in BILLING_PROTOCOL §3; past the hold the extra is an `OVERAGE` entry (see Implementation notes).
- **No output.** If no clip is produced, the reservation is released in full.
- **Platform budget hold.** `item_exposure_micro_usd = 6 × provider_cost_micro_usd_per_unit`.
  - The ledger's `provider_cost_micro_usd_per_unit` is 160 000 µUSD per minute: $0.15 plus OpenRouter's 5.5% credit-purchase fee, rounded up.
  - Actual cost is `total_cost` from the generation lookup. If that is unavailable, it is `measured seconds × 2500 µUSD × 1.055`, marked estimated.
- **Over-length clips.** A clip longer than 360 s is rejected, the job is refunded, and the provider cost is recorded.

## Database: migration 0025

1. **Pricing rules.** Add `sfx` and `bgm` rules: `openrouter`, `bytedance-seed/seed-audio-1-5`, `PER_OUTPUT_MINUTE`, disabled.
   - Each gets ledger version 1: 2200 credits, `provider_cost_micro_usd_per_unit` 160 000, policy `{"max_output_ms": 360000}`.
   - Local and dev seeds enable them only in `seed.ts`. Production uses the operator script `backend/scripts/sfx-music-pricing.sql`.
2. **Reuse the per-item job engine.** Keep `billing_details.schema_version = '3'`: dispatch, calls, reconciliation and dead-letter stay unchanged.
   - Per-minute services plan one call, and their reservation is the hold above. `begin_item_job` checks the reservation per billing unit.
   - `close_item_job` charges `credits_per_unit × created` for PER_ITEM and the measured formula for PER_OUTPUT_MINUTE.
3. **`record_item_call_cost`.** Like `record_item_call`, but takes the provider-reported micro-USD and a usage object instead of token counts. Seed Audio is metered in seconds, not tokens.
4. **`record_item_asset`.** Records the WAV asset and its `job_outputs` row for a SUCCEEDED call of an `output_kind = 'audio'` service.
   - Key: `org/{org}/jobs/{job}/attempts/{attempt}/original.wav`, the same as speech clips, so the library, signed URLs and purge work unchanged.
   - Title is `Sound effect` or `Music`; details are `duration_ms`, `frames`, `sample_rate_hz`, `channels`, `bits_per_sample` and `prompt`.
   - The function is idempotent.
5. **Grants.** EXECUTE on the two new functions. The replaced functions keep their grants.

## Backend

- **`integrations/openrouter/audio.ts`.** SDK client with retries off and an explicit timeout.
  - Result union: `succeeded` (pcm bytes, generation id), `rejected` (4xx; 401 and 403 are credential errors), `unknown` (timeout, 5xx after send, network).
  - Also `lookupGeneration(id)`.
- **`integrations/openrouter/audio-mock.ts`.** Deterministic PCM for local mode. Never presented as a real generation.
- **`services/audio-generation/`.** A shared core for both modules (sfx and bgm differ only in service name, labels and prompt limits).
  - Contract: `prompt` 3–1000 characters for Sound effects and 3–10,000 for Music (operator, 2026-12-13), optional `duration_seconds` and optional `project_id`. `POST /estimates` and `POST /jobs` accept bodies up to 128 KB so a 10,000-character prompt fits in any script and JSON escaping; every other route keeps 16 KB, and the local gateway caps bodies at 128 KB.
  - Estimate, admission and catalog entry; executor and dead-letter.
  - Registered in `services/registry.ts`.
- **Executor.** `begin_item_job` → `begin_item_call` → OpenRouter call.
  - On success: wrap PCM as WAV (header written into one buffer of the final size), measure frames, upload to S3, `record_item_call_cost`, `record_item_asset`, `settle_item_job`.
  - Generation-lookup failure does not block settlement; the cost falls back to the estimated formula.
- **Unknown outcome.** The call is UNKNOWN and the job goes to reconciliation. With a generation id, the lookup confirms cost but cannot recover bytes, so the job is refunded and the cost recorded. Without one, the deadline refunds it.
- **API.** Estimates and jobs route through the registry. Catalog entries for `sfx` and `bgm`. Service gates for each, from SSM flags `sfx-enabled` and `bgm-enabled`. Regenerated OpenAPI.

## Frontend

- **Pages.** Sound effects and Music replace the "Soon" panels:
  - a prompt box, an optional project, and an estimate line ("up to 13 200 credits held; charged 2200/min of the clip");
  - Generate, job progress, a player and download.
- **Library.** Clips appear in the library like speech clips.
- **Hosted catalog.** It already merges backend services, so it passes `sfx` and `bgm` through.

## Infra

- **Secret.** `secrets/openrouter-api-key` in SSM SecureString, read by the Worker only.
- **Worker flags.** `SFX_WORKER_ENABLED` and `BGM_WORKER_ENABLED`, from `FILM_ASSETS_SFX_WORKER_ENABLED` and `FILM_ASSETS_BGM_WORKER_ENABLED`.
- **SSM service flags.** `/film-assets/<stage>/config/sfx-enabled` and `bgm-enabled`.
- **Alarm.** One on failed OpenRouter calls.
- **Verification.** `cdk synth` only. Claude does not deploy.

## Slices and gates

1. Scope docs and this plan.
2. Migration 0025, schema.ts, grants, seed and pricing script, with Phase 3 SQL tests.
3. OpenRouter adapter and mock, with loopback tests.
4. Service modules (contract, estimate, admission), with unit tests.
5. Worker executor and reconciliation, with unit tests.
6. API, catalog and OpenAPI, with unit tests.
7. Frontend pages, with tests.
8. Infra flags, secret and alarm, with infra tests and synth; the go-live runbook.
9. Provider probe: one paid call, run by the operator once the key is in `backend/.env`. Then fix the adapter to the measured facts.
10. Full checks; commit and PR when the operator asks.

## Decisions added in round 2 (operator, 2026-12-12)

- **Holds.** With no length asked (Auto, the default), SFX holds 30 s (1100 credits) and Music 45 s (1650 credits). With a length t asked through `duration_seconds` (SFX 1–40 s, Music 20–180 s, whole seconds), SFX holds t + 5 s and Music t + 10 s, at most the provider's 6 minutes (operator, 2026-12-13). Music stops at 3 minutes (operator, 2026-12-13): one call may take 180 s and a minute took 35–86 s to generate, so longer lengths would mostly time out. `begin_item_job` (0025) still accepts up to 360 s; the API's limit is the stricter one. `begin_item_job` refuses a job whose held length or reserve does not match this rule. Charge = measured length at 2200 credits/min: a shorter clip refunds the difference; a longer clip is kept whole and the extra is taken from the balance in an `OVERAGE` ledger entry, even below zero, up to the 6-minute maximum (13,200 credits) the user authorizes at submit (operator, 2026-12-13). A negative balance blocks new jobs until a grant; the UI explains the extra charge on the clip and on the credits badge.
- **OpenRouter budget.** A separate monthly cap ($30 at launch). Each job holds the expected cost of its held length ($0.08 SFX, $0.12 Music at $0.16/min), so the number of jobs in flight is not capped in practice; a longer clip commits its real cost, which can take a month slightly past the cap (operator, 2026-12-13).
- **Provider paused.** On 401/402/403 OpenRouter is paused until an operator unpauses it; new SFX and Music requests get 503 `PROVIDER_UNAVAILABLE`: "Sound effects and Music are temporarily unavailable. Try again in 15 minutes or contact your admin." No automatic retries (operator, 2026-12-13).
- **What the UI is told.** A sfx or bgm job failed or refused because OpenRouter is paused has `safe_error_code` `PROVIDER_UNAVAILABLE`. Jobs carry `held_output_ms` (sfx, bgm); assets carry `overage_credits` and `held_output_ms`, so the job and the clip can both explain an extra charge. The balance carries `last_overage`.
- **Active jobs.** The 3 active jobs per account are shared by every service; `ACTIVE_JOB_LIMIT` says "You can run up to 3 generations at a time. Wait for one to finish, then try again." A balance below zero refuses new jobs of every service with `INSUFFICIENT_CREDITS` until a grant pays the debt.
- **Budget.** A separate monthly OpenRouter cap (`provider_budgets`), not the shared platform cap.
- **Inputs.** Text prompts only: no reference audio, image or video, and no track separation.
- **Keys.** Separate OpenRouter keys for dev and prod, each with a credit limit set in the OpenRouter dashboard.
- **Length in the prompt (operator, 2026-12-13).** Seed Audio has no length parameter. With Auto the user's prompt is sent alone; with a length t the Worker appends "Length: t seconds." The earlier "about N seconds at most" hint made every clip come back near the hold, so it was removed.

## API contract (shared by the backend, frontend and infra slices)

The existing `/v1` routes, Cognito JWT, org membership middleware and error envelope apply.

| Method and path | Body | Response |
| --- | --- | --- |
| `GET /orgs/:orgId/catalog` | none | One entry per service. `{service:"sfx", enabled, models:[{id:"bytedance-seed/seed-audio-1-5", label:"Seed Audio 1.5", summary:"Sound effects from a description", billing_unit:"minute", credits_per_unit:"2200", limits:{prompt:{min:3,max:1000}, max_output_ms:30000, duration_seconds:{min:1,max:40}, padding_seconds:5}}]}`. Music: `service:"bgm"`, summary `"Music from a description"`, `prompt:{min:3,max:10000}`, `max_output_ms:45000`, `duration_seconds:{min:20,max:180}`, `padding_seconds:10`. |
| `POST /orgs/:orgId/estimates` | `{service:"sfx"\|"bgm", prompt, project_id?}` | `{estimated_credits, max_credits, pricing_version, credits_per_minute:"2200", max_output_ms}`. Both credit fields equal the hold: "1100" for SFX, "1650" for Music. |
| `POST /orgs/:orgId/jobs` | The estimate body plus `max_authorized_credits`, with an `Idempotency-Key` header | The existing admission response plus `service`. |

- **Job progress and result.** The existing job status route and the existing clip library serve these jobs. A completed job has exactly one WAV asset titled "Sound effect" or "Music", with `details.duration_ms`. It uses the same signed-URL, trash and purge routes as speech clips.
- **Errors.**
  - 503 `SERVICE_DISABLED` when the service's flag is off.
  - The existing 402/409 credit and active-job errors.
  - A failed job is refunded in full: the clip failed, or the call was lost and refunded at the reconciliation deadline.

## Runtime configuration (infra slice; the backend reads these names)

- **SSM flags.**
  - `/film-assets/<stage>/config/sfx-enabled` and `/film-assets/<stage>/config/bgm-enabled`, String `"true"`/`"false"`, created by CDK as `"false"`.
  - The API and Worker can read them, like `config/voice-design-enabled`. The API refuses new jobs and the Worker makes no new calls while a flag is not `"true"`.
- **Secret.** `/film-assets/<stage>/secrets/openrouter-api-key`, a SecureString created by the operator (CDK cannot create SecureStrings). Only the Worker can read it, like `secrets/gemini-api-key`.
- **Worker environment.**
  - `SFX_WORKER_ENABLED` and `BGM_WORKER_ENABLED`, from infra env `FILM_ASSETS_SFX_WORKER_ENABLED` and `FILM_ASSETS_BGM_WORKER_ENABLED` (default false).
  - `OPENROUTER_AUDIO_TIMEOUT_MS`: one Sound effects call (default `110000`).
  - `OPENROUTER_MUSIC_TIMEOUT_MS`: one Music call (default `180000`; infra allows up to `200000`, so a run still has about 15 s to start before the call). A minute of Music took 35–86 s to generate in testing.
  - `AUDIO_LEASE_SECONDS`: the audio job lease (default `300`). The Worker refuses a lease that one whole run (the longest call plus 15 s) could outlast.
  - `OPENROUTER_PCM_SAMPLE_RATE` (default `24000`) and `OPENROUTER_PCM_CHANNELS` (default `1`), used only when the response's Content-Type does not state them. The probe call confirms them.
- **Local mode.** `LOCAL_SFX_WORKER_ENABLED` and `LOCAL_BGM_WORKER_ENABLED`, plus `LOCAL_AUDIO_PROVIDER=mock|openrouter` (key `OPENROUTER_API_KEY` in `backend/.env`).

## Production release preflight for `e2f7700`

The operator authorized the production preflight on 2026-12-13. `main` and `origin/main` already point at `e2f7700`. The 25 production Neon hashes and journal timestamps match `0000` through `0024` exactly. Only `0025_sfx_music` is pending. Live `FilmAssets-prod` was `UPDATE_COMPLETE`. Speak and Voice Design were enabled, legacy generation was off, and the two new OpenRouter admission flags did not exist yet.

Node 26 backend typecheck, 52 targeted PostgreSQL migration and SFX/Music tests, the production frontend build, Lambda bundling, and 20 CDK assertions passed. Strict offline synthesis wrote `/tmp/la-prod-e2f7700`. Template SHA-256 is `e745cfc35f5ae59a6f4620191aa16fdb52c42de555b2feac11fc664760adc8a5`. Relative to the live template, the candidate updates both Lambda bundles, the Worker timeout and environment, and scoped IAM and alarm permissions. It adds two default-off SSM parameters, one metric filter and one alarm. No template resources were removed and the stack outputs matched. The OpenRouter Worker routes ship with the release. New paid submissions stay off through the SSM admission flags.

The operator applies the [production Neon procedure](../../infra/README.md#prepare-production-neon) in account `371861911846`'s production environment, targeting Neon branch `br-sweet-river-bkwsq52d` and database `neondb`. Record a restore point and confirm the only pending migration is `0025`. Apply it and the reviewed runtime grants before updating the Lambda code. Expect 26 hashes after commit. Then prepare the production Sydney change set from repository root:

```bash
export AWS_PROFILE=film-assets-prod AWS_REGION=ap-southeast-2 AWS_DEFAULT_REGION=ap-southeast-2
test "$(aws sts get-caller-identity --query Account --output text)" = 371861911846 || exit 1
pnpm --dir infra exec cdk --app /tmp/la-prod-e2f7700 deploy FilmAssets-prod \
  --exclusively --toolkit-stack-name FilmAssetsProdToolkit \
  --method prepare-change-set --change-set-name film-assets-prod-e2f7700
aws cloudformation describe-change-set --stack-name FilmAssets-prod \
  --change-set-name film-assets-prod-e2f7700 \
  --query 'Changes[].ResourceChange.{Action:Action,Id:LogicalResourceId,Replacement:Replacement}'
```

Review for the prepared Lambda and IAM changes and the four new resources. Stop on an unexpected replacement, removal or environment change. After review, the operator executes `aws cloudformation execute-change-set --stack-name FilmAssets-prod --change-set-name film-assets-prod-e2f7700` and `aws cloudformation wait stack-update-complete --stack-name FilmAssets-prod`. Verify `/health`, one scheduled maintenance pass, both existing Gemini flags, both OpenRouter admission flags still `false`, and the original dev stack. Check that Vercel Production points at the matching frontend revision via the existing Git integration. The [OpenRouter activation procedure](../../infra/README.md#turn-on-sound-effects-and-music) is separate and includes the production credential, pricing and budget, commercial rights and paid smoke gates. If the release is unhealthy, stop new admissions for the affected service, keep recovery running if healthy, and use a reviewed change set from the last accepted assembly. Preserve migration and financial history.

The operator made a one-time exception for this release on December 13. `0025_sfx_music` and the runtime grants committed together. An independent read verified the exact 26-entry journal, and `film_runtime` could query the new budget table. The production stack reached `UPDATE_COMPLETE` at 14:34:53 UTC. `/health` returned 200, the Speak API preflight returned 204, and the public `/speak` page returned 200. GitHub reported a successful Vercel deployment for `e2f7700`. The Worker reported a 240-second timeout and two enabled queue mappings. Its 14:38 UTC maintenance pass reported zero accounting mismatches and zero orphan voices. Gemini dialogue and Voice Design remained enabled. Both OpenRouter admission flags read `false`.

Later on December 13 the operator requested activation and confirmed commercial use rights and acceptance of prompt retention. The production key was installed in Parameter Store. Readback confirmed the launch prices, USD 30 monthly app budget, enabled provider control and both production admission flags at `true`. Public `/sfx` and `/music` returned 200, and the provider failure alarm read `OK`. The paid generation and settlement smoke is pending.

No live migration, deployment, provider activation, paid request, or Git push was made during this preflight.

## Implementation notes (2026-12-12)

What was built, and the small technical decisions taken while building it.

- **Service modules** (`backend/src/services/audio-generation/`): `sfx` and `bgm` are two instances of one module registered in `services/registry.ts`. Admission follows Voice Design: replay, project, active-job room, price, `lock_generation_provider('openrouter')`, credit authorization, then the schema 3 job and its reservation. The digest canonical form is `film-assets.job-admission.v3` with the service, normalized prompt and authorization. `billing_details` also carries `rates.provider_micro_usd_per_minute`, the fallback cost rate.
- **Worker** (`execute.ts`, `worker.ts`, `services/item-worker.ts`): schema 3 jobs are routed by service, so Voice Design never runs an audio job and the reverse. Item-job repair runs once per maintenance pass. One call per job: `begin_item_job`, `begin_item_call`, then the provider. The PCM is cut to the hold at a frame boundary and wrapped as WAV in one buffer, then stored at `original.wav` and read back. Only after that is the call recorded as succeeded (`record_item_call_cost`), then the asset (`record_item_asset`), then the settlement.
- **Cost**: OpenRouter's `GET /generation` cost, looked up 3 s and 6 s after the clip arrives (on 2026-12-13 it was not yet recorded 1.5 s after the response); a wait that would leave under 15 s of the run is skipped. OpenRouter returns `billed_duration_ms: null` for this model. Otherwise the clip's seconds at the snapshot rate (160 000 micro-USD/min), with `usage.cost_source = "estimated"`. A clip without `X-Generation-Id` is referenced as `attempt:<attempt id>`.
- **Outcomes**:
  - Rejected or throttled: recorded as failed with no cost, then refunded.
  - Credential (401/402/403): pauses OpenRouter for every job.
  - A started response that broke off (it has a generation id) and has a known cost: recorded as failed with that cost (`PROVIDER_OUTPUT_INVALID` / `PROVIDER_TIMEOUT`).
  - A clip that could not be stored: recorded as failed with its cost (`OUTPUT_STORE_FAILED`).
  - Anything else ambiguous stays UNKNOWN, keeps its exposure, and refunds at the resolution deadline.
  - The Worker logs `audio_generation_call_failed` (the infra alarm's event) for every failed call and `audio_generation_clip_longer` when a clip runs past its hold.
- **Reconciliation** makes no provider call. A call left SUBMITTED becomes UNKNOWN. A succeeded call whose WAV is stored but not recorded is recorded from the stored object.
- **Time budget**: no call starts unless the service's timeout plus 15 s remains in the Lambda run: 125 s for Sound effects and 195 s for Music by default. Otherwise the job stays ACCEPTED for redelivery, and its dispatch deadline refunds it if it never runs.
- **No job is lost to a long call.** The Worker Lambda runs for up to 240 s. The 300 s audio lease outlasts it, so recovery never takes a job whose call is still running. SQS visibility (900 s) is longer than the Worker timeout. Voice design keeps its old 140 s window inside its 180 s lease (`maxRunMs`). A Music clip longer than the call allows times out. When the response had a generation id, the run asks OpenRouter for its cost at once, then after 3 s and 6 s; found, the call is recorded FAILED (`PROVIDER_TIMEOUT`) with that cost and the job is refunded at once. Otherwise the call stays UNKNOWN and the customer is refunded at the resolution deadline (about 20-35 min later). Reconciliation does not look up its cost: its hold stays in the OpenRouter budget's reserved amount until reviewed by hand.
- **`job_attempts.budget_month`** (0025): its foreign key to `platform_budgets` became a constraint trigger. It checks the budget table the job's provider draws on, at the end of the statement as the key did. Without this, an OpenRouter job failed in any month that had no platform budget row.
- **Library**: clips carry `service` (the job's service) in `GET /assets` and `GET /assets/{id}`. `GET /assets` and `GET /jobs` accept `service=sfx,bgm`, comma-separated, up to 10. The hosted frontend adapter passes both through, so speech takes no longer list SFX or Music clips.
- **Local**: `scripts/local seed-audio-pricing [USD]` prices the services locally. The Worker flags and provider choice are in LOCAL_DEVELOPMENT.md "Sound effects and Music".
