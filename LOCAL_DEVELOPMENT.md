# Local development

Use this guide from the repository root. Phase 1B provides a local development and integration environment for the API and Worker Lambda bundles, with real PostgreSQL, the official AWS Emulator, and a synthetic JWT issuer. The frontend is a separate Next.js starter. Phase 2 adds the local Drizzle migration history, verified onboarding, private library and project APIs, and recycle-bin state.

## Start here

Use Linux x86-64, Docker Engine with Compose v2, Node 26.14.0, and pnpm 11.25.0. The launcher needs Bash, curl, `dpkg-deb`, and `sha256sum`. The integration suite also needs FFmpeg with `libmp3lame` and `ffprobe`. Allow approximately 2 GB of disk for the emulator and additional space for container images. The initial setup downloads packages and images from public distribution endpoints.

```bash
nvm use
pnpm --dir backend install --frozen-lockfile
scripts/local up
docker --context default ps --filter label=com.docker.compose.project=filmassets1b
curl -fsS http://127.0.0.1:5001/health
```

Expect four containers and `{"status":"ok"}`. The last verification ended with `scripts/local down`, which removes the containers from the running list. The launcher uses the Docker `default` context. If Docker Desktop shows a different engine, use the CLI command above to see the same project the script started.

## What runs in Docker

| Compose service | Image | Process and purpose | Host endpoint |
|---|---|---|---|
| `postgres` | `postgres:17.7` | PostgreSQL server with a dedicated named volume | `127.0.0.1:55433` |
| `emulator` | `postgres:17.7` | Official AWS Emulator executable mounted at `/opt/emulator` and run directly as the container entrypoint | `https://127.0.0.1:9297` |
| `api` | `node:26.14.0-bookworm-slim` | Local HTTP and JWT gateway that invokes the built API Lambda handler | `http://127.0.0.1:5001` |
| `loopback` | `haproxy:3.2.6-alpine` | TCP proxy that publishes those three endpoints on loopback | Ports 55433, 9297 and 5001 |

An image provides a filesystem and a default startup command. Compose overrides the emulator container’s entrypoint with `/opt/emulator`, so the executable, its mounted configuration and its generated state determine what the container does. The Postgres image serves as a Linux base for that executable. **Only the `postgres` service launches a database.** The root Compose file also defines a separate Phase 0 PostgreSQL service. If both projects are running, that extra database can account for a third container displaying `postgres:17.7`.

Check the configured process as well as the image when inspecting the containers.

```bash
docker --context default ps --filter label=com.docker.compose.project=filmassets1b \
  --format 'table {{.Names}}\t{{.Image}}\t{{.Command}}'
docker --context default inspect filmassets1b-emulator-1 \
  --format '{{json .Config.Entrypoint}}'
```

## How the pieces work together

```mermaid
flowchart LR
  Browser["Browser or curl"] --> Proxy["Loopback proxy"]
  SQL["psql or database client"] --> Proxy
  Proxy --> Gateway["Local HTTP and JWT gateway"]
  Proxy --> DB["PostgreSQL 17.7"]
  Gateway --> API["Bundled API handler / Express"]
  Harness["Local seed, poll and integration tests"] --> Proxy
  Proxy --> Emulator["Official AWS Emulator"]
  Harness --> Worker["Bundled Worker handler"]
```

1. **Startup.** `scripts/local up` verifies the pinned emulator package checksum, extracts it into ignored `.phase1b/`, builds both Lambda bundles, starts Compose project `filmassets1b`, waits for services and seeds local AWS resources. The API, emulator and database share an internal network. The proxy exposes their endpoints only on the host loopback address.
2. **HTTP requests.** The local gateway validates protected requests with an ephemeral signing key and wraps them in HTTP API v2 events. It invokes the same bundled API handler used for deployment, which calls Express. `GET /health` works out of the box. A valid local token reaches `/v1/me` and bootstraps the four Phase 2 records. The gateway forwards request headers, query strings and bounded JSON bodies alongside the verified claims.
3. **AWS requests.** The test harness uses AWS SDK clients with explicit emulator credentials, the pinned loopback HTTPS endpoint and the emulator's local CA. It starts with an isolated environment and home, with AWS config and credential file lookup disabled. The emulator implements the S3, SQS, SNS, SSM and Secrets Manager APIs used by the tests. Seed creates queues, a bucket, a dummy parameter and secret, and a topic. This stack uses synthetic local credentials.
4. **Worker requests.** `scripts/local poll` reads at most one message from each seeded queue and invokes the bundled Worker with an SQS event. It deletes a message only after a successful invocation. Main queue consumption and DLQ resolution are opt-in. With the flag off, both branches exercise the wiring-only retry behavior. The test profile shortens visibility to one second and routes to the DLQ after two receives. `scripts/local tick` directly invokes the scheduled maintenance event. Both commands run once and exit.
5. **Storage and audio checks.** The integration suite uses an original half-second 440 Hz mono WAV fixture, encodes it locally with FFmpeg to 128 kbps MP3, and checks its metadata with `ffprobe`. It separately exercises conditional S3 writes, checksums, signed ranged reads, listing and deletion. The two checks run through the local harness. The Phase 3 integration tests also run mock publication and credit settlement with isolated database and storage fixtures.

## Inspect and experiment with PostgreSQL

```bash
docker --context default exec -it filmassets1b-postgres-1 \
  psql -U film_local -d film_local
```

```sql
SELECT current_database(), version();
\dt
BEGIN;
CREATE TEMP TABLE scratch (name text);
INSERT INTO scratch VALUES ('local experiment');
SELECT * FROM scratch;
ROLLBACK;
\q
```

If you use a GUI or host `psql`, connect to `127.0.0.1:55433`. Database, username and password are all `film_local`. The Phase 0 database uses port `55432` and a different volume. The Phase 2 tables appear after `scripts/local up` applies migrations. The scratch example rolls back its changes. Any persistent tables you create in the Phase 1B database survive `down` and are erased by `reset`.

## Pick a development loop

| Work | Start or run | Where to edit |
|---|---|---|
| Express routes and response handling | `pnpm --dir backend dev`, then call `http://127.0.0.1:5000` | `backend/src/app.ts` and the relevant backend source |
| Local JWT or bundled Lambda integration | `scripts/local up`, then call `http://127.0.0.1:5001` | `backend/src/handlers/` for Lambda entrypoints and `backend/local/` for the local harness |
| SQL experiments | Start the Compose stack and connect to port `55433` | Use a scratch transaction in PostgreSQL |
| Frontend experiments | `pnpm --dir frontend install --frozen-lockfile`, then `pnpm --dir frontend dev` at `http://localhost:3000` | `frontend/app/` |
| CDK assertions and synthesis | `pnpm --dir infra install --frozen-lockfile`, then `pnpm --dir infra test` and `pnpm --dir infra synth` | `infra/src/` |

For a first edit, change the health handler or temporarily add a GET route before the fallback handler in `backend/src/app.ts`. Try the route on port 5000 using the watch server. The direct Express server opens a loopback listener and does not connect to PostgreSQL by itself. Use that loop for rapid request and response experiments.

The bundled gateway process caches its imported modules. To check an edit on port 5001 while Compose is already running, rebuild the bundles and explicitly restart the API container.

```bash
pnpm --dir backend bundle:lambda
docker --context default restart filmassets1b-api-1
curl -fsS --retry 5 --retry-all-errors http://127.0.0.1:5001/health
```

Use the exact frontend origin `http://localhost:3000` for the gateway's current CORS rules. The frontend is a starter, so opening it does not automatically show health, account or project data.

### Try the local authentication boundary

```bash
curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:5001/v1/me
(
  token=$(curl -fsS -X POST -H 'X-Local-Test: 1' http://127.0.0.1:5001/local/token)
  curl -sS -o /dev/null -w '%{http_code}\n' \
    -H "Authorization: Bearer $token" http://127.0.0.1:5001/v1/me
)
```

Expect `401` first and `200` with the valid token. The local gateway serves its public key at `/.well-known/jwks.json` and issues a five-minute access token for the synthetic owner. The issuer is `http://127.0.0.1:5001`, client ID is `film-local`, and required scope is `film-assets/access`. Restarting the API rotates its signing key.

## Commands and state

| Command | What it does |
|---|---|
| `scripts/local up` | Builds the bundles, starts Docker services and runs the local seed. |
| `scripts/local migrate` | Check the Compose volume and database marker, then apply the tracked Drizzle history. |
| `scripts/local seed-scenarios` | Populate an empty, marked Phase 1B application database with historical mock scenarios. |
| `scripts/local bootstrap-admin USER_ID` | Bootstrap an active local user through the database operator role. |
| `scripts/local seed-pricing` | Initializes the local mock TTS pricing fixture on the marked database. Startup also runs it. |
| `scripts/local seed` | Repeats emulator resource setup without adding application database records. |
| `scripts/local test` | Checks a running stack, including health, JWTs and CORS, PostgreSQL, S3, retries and DLQ, SNS, dummy secrets and real local audio encoding. |
| `scripts/local poll` | Invokes the Worker for up to one message per local queue, then exits. |
| `scripts/local tick` | Runs one scheduled Worker pass for recovery, expiry, verified purge, and storage and finance observations, then exits. |
| `scripts/local down` | Removes the Compose containers and network. PostgreSQL data persists. Emulator resources are in memory and are recreated by the next startup. |
| `scripts/local reset` | **Deletes the Phase 1B database volume** after checking its labels, then brings up a fresh stack and reseeds it. The downloaded emulator package stays cached. |
| `scripts/local test-arm64` | Runs both built handler tests in the pinned Linux ARM64 Lambda Node 26 runtime image with networking disabled during execution. |

If health fails, look at the relevant process logs.

```bash
docker --context default ps -a --filter label=com.docker.compose.project=filmassets1b
docker --context default logs --tail 60 filmassets1b-api-1
docker --context default logs --tail 60 filmassets1b-emulator-1
```

If startup reports a port conflict, check which process owns port 5001, 55433 or 9297. If a source edit appears on 5000 and not on 5001, rebuild and restart the API. If a previously valid token returns 401 after a restart, request a fresh token. If `\dt` shows unexpected data, confirm the port and volume before using `reset`.

## Phase 2 database and API checks

```bash
scripts/local up
pnpm --dir backend test:phase2
```

The migration process uses the disposable-volume owner. The gateway connects with a separate runtime role. Drizzle generates migrations from `backend/src/database/schema.ts`. SQL-only protections live in the custom migration. For a new change, run `pnpm --dir backend exec drizzle-kit generate --name <description>`, inspect the SQL and run `scripts/local migrate`. The runtime never migrates during startup. Roll forward with a new reviewed migration. For a disposable local rebuild, reset only after saving any scratch data you need.

Run `scripts/local seed-scenarios` before making API calls if you want the sample histories. On occupied databases it stops before inserting. The historical scenarios include mock reference metadata. They do not upload those seeded WAVs. The signed local token corresponds to the sample Ravi account once seeded. The separate `scripts/local seed` initializes emulator resources only.

The API uses organization-scoped project, asset and job reads, with separate archive, restore and purge-request routes. Test calls and types follow [the generated API contract](docs/openapi.yaml). Assets in the recycle bin cannot receive a new ordinary WAV URL.

## Phase 3 admission, dispatch and Worker checks

Follow the [API developer guide](docs/api-developer-guide.md) for the signed curl walkthrough, expected responses, and PostgreSQL verification.

```bash
scripts/local up
pnpm --dir backend test:phase3
scripts/local test
```

The fixture model is `mock-tts-v1` with voice `mock-narrator`. Send estimates and jobs to `/v1/orgs/{orgId}/estimates` and `/v1/orgs/{orgId}/jobs`. Omit `project_id` for an unfiled job. Job requests include a decimal-string `max_authorized_credits` and an `Idempotency-Key`. The admin grant route takes decimal-string `credits`, a reason and its own idempotency key. The local operator bootstrap command enables the platform-admin role for the selected local user.

The estimator uses one synthetic input unit per normalized UTF-8 byte of text and style. The versioned fixture supplies the output duration multiplier, both rate schedules, fixed fees, bounds, voice IDs and the credit buffer. Each meter and the buffer round up with integer arithmetic. The resulting provider estimate is in micro-USD. Admission persists the exact pricing snapshot alongside the credit hold. An accepted job occupies its organization's active slot until a later Worker milestone transitions it. The defaults are a 30-minute dispatch deadline and at most two separately counted reconciling jobs. Override the local Compose environment using `JOB_DISPATCH_DEADLINE_MINUTES` and `MAX_RECONCILING_JOBS_PER_ORG` if needed.

Startup generates an ignored, mode-0600 mock keyring in `.phase1b/job-digests.json` and mounts it read-only. Keep its historical keys while local job replay evidence remains. To rotate a local key, retain existing entries, add a new version with fresh random key material, and set `current` to that version. A missing historical key returns a safe 503 with no new admission. The local keyring survives Compose restarts, including JWT signing-key rotation. Production SSM key setup has its own acceptance gate.

### Dispatch review

Local queue sends and mock consumption are opt-in. Set the flag on startup to enable immediate sends and set it on the tick command to enable redispatch. This uses the existing emulator queue and bundled API and Worker.

```bash
LOCAL_DISPATCH_ENABLED=true scripts/local up
LOCAL_DISPATCH_ENABLED=true scripts/local tick
```

An admitted job remains eligible for recovery if a send fails or if its acknowledgment was never recorded. A confirmed send records `last_dispatch_at`. The default cooldown is 60 seconds and the default sweep group is five jobs. To pause queue sends, run `scripts/local up` without the flag and omit it from `scripts/local tick`. A paused tick still closes overdue, never-claimed admissions and refunds their reservations. Jobs from the historical scenario seed without a Phase 3 pricing snapshot remain fixture records. Enable the mock generation branch for one poll after a job has been enqueued.

```bash
LOCAL_MOCK_WORKER_ENABLED=true scripts/local poll
```

The opt-in Worker records deterministic usage and expense, writes a private mono PCM WAV and manifest, verifies both, and atomically publishes one asset and settles the hold. The fixture uses 8 kHz, 16-bit PCM with a 120-second output bound. An interrupted result can stay `RECONCILING`. A maintenance tick checks existing checkpoints while they are eligible and refunds expired holds. It preserves confirmed spend or unresolved exposure. The opt-in DLQ route records a durable disposition before acknowledgment and leaves active leases alone. Check the job, assets and credit balance through the developer guide before and after polling. [API developer guide](docs/api-developer-guide.md)

The Worker uses a 180-second execution lease and a 15-minute reconciliation window by default. The marked local seed creates a synthetic UTC-month budget with a limit of 5,000,000 micro-USD if the row is absent. Repeat `scripts/local seed-pricing` after a UTC month rollover to provision the new local fixture row. Existing limits and unresolved expense carry forward. Provider calls remain local mocks.

## Local dialogue

Multi-speaker (schema 2) dialogue runs on the local stack only. Generate admits a dialogue job only when a Gemini token counter is configured, so creating dialogue jobs locally needs a Gemini key in `backend/.env` (ignored by git, never commit it). Without one, estimates still show (approximate), but Generate answers "try again":

```bash
GEMINI_API_KEY=<your key>
# Optional: a separate key used only for countTokens.
# GEMINI_COUNT_API_KEY=<counter key>
```

```bash
LOCAL_DISPATCH_ENABLED=true scripts/local restart-api   # rebuild bundles, recreate the API with the counter key
scripts/local seed-dialogue                              # idempotent schema 2 Gemini pricing, voices, Gemini switch on
scripts/local worker                                     # mock provider; Ctrl-C stops it
scripts/local worker --gemini                            # real Gemini TTS from backend/.env, for jobs you start
```

- The API counts spoken tokens with Gemini `countTokens`, which is free and runs no inference. It uses `GEMINI_COUNT_API_KEY`, falling back to `GEMINI_API_KEY` locally. Deployed environments must use a separate counter credential. Without a key, or when Google is unreachable or the call fails or times out, estimates use an approximation: the turn's UTF-8 byte length plus 8. This over-counts, so quotes run high and long dialogues hit the 981-token limit sooner. Approximate counts are cached under their own revision or not at all. They are never stored as real counts. Each failed count is retried three times inside the same request (200, 400 and 800 ms apart, each retry claiming rate-limit quota). If it still fails, Generate holds credits on the approximation, which is never below the real count; settlement charges only the measured audio and refunds the rest. If the approximation exceeds a limit, Generate answers 503 `TOKEN_COUNT_UNAVAILABLE`. Without a key, Generate always answers 503 `TOKEN_COUNT_UNAVAILABLE` before any credit hold, and the same Idempotency-Key can be retried.
- `scripts/local worker` polls the generation queue and DLQ and runs maintenance every 30 seconds until stopped. A dialogue needs one queue message per provider call plus one for its output. It defaults to the network-free mock provider. With `--gemini` (or `LOCAL_DIALOGUE_PROVIDER=gemini`), it calls Gemini TTS for each dialogue job that reaches the queue. Each job is capped at `LOCAL_DIALOGUE_MAX_MICRO_USD`, which defaults to 5,000,000. The key is never logged.
- The voices are Gemini's prebuilt voice names with their official casing, for example `Kore`, `Puck` and `Zephyr`.
- `pnpm --dir backend test:integration` writes test users and jobs into this local database. Run `scripts/local reset` before manual frontend testing afterwards. Then run `seed-dialogue` again, make your local user an admin with `bootstrap-admin <user id>`, and grant credits with `POST /v1/admin/orgs/{orgId}/credits/grants`.
- Start the frontend against the local stack without editing `frontend/.env`: `NEXT_PUBLIC_AUTH_MODE=local NEXT_PUBLIC_API_URL=http://127.0.0.1:5001 NEXT_PUBLIC_DEV_TTS_PREVIEW=false pnpm --dir frontend dev`, then open `http://localhost:3000`.

## Voice Design

Voice design is off everywhere until someone turns it on. The spec is [Phase 6: Voice Design](docs/plans/phase-6-voice-design.md). The local Worker runs it only on request:

```bash
LOCAL_VOICE_DESIGN_WORKER_ENABLED=true scripts/local worker                                     # mock voice provider, free
LOCAL_VOICE_DESIGN_WORKER_ENABLED=true LOCAL_VOICE_DESIGN_PROVIDER=gemini scripts/local worker  # real Gemini, costs money
```

- `LOCAL_VOICE_DESIGN_WORKER_ENABLED` defaults to `false`. When it is off, the local Worker does not handle voice design jobs.
- `LOCAL_VOICE_DESIGN_PROVIDER` defaults to `mock`, a free in-memory provider that never touches the network. `gemini` takes effect only when the Worker flag above is on. It reads `GEMINI_API_KEY` from `backend/.env`. Each variant is one real `voices.create` call, and each call returns one sample. Every call costs real money and stores a voice in the shared Google project, which holds at most 200. If `backend/.env` has no key, the Worker refuses to start.
- `scripts/local seed-scenarios` seeds the `voice_design` pricing rule (1200 credits per sample, up to 3 variants) disabled (`enabled: false` in `backend/scripts/seed.ts`). Locally, the rule's `enabled` flag is the only gate on new jobs.
- Deployed, two switches apply. The Worker routes `voice_design` jobs only when its environment has `VOICE_DESIGN_WORKER_ENABLED=true`. The CDK sets that from `FILM_ASSETS_VOICE_DESIGN_WORKER_ENABLED`, which defaults to `false`. New designs also need the SSM parameter `<prefix>/config/voice-design-enabled` set to `true`. The CDK creates it as `false`. Reconciliation and maintenance need only the Gemini key.
- While that SSM flag is off, or cannot be read, the deployed API refuses new voice design jobs with 503 `SERVICE_DISABLED`. It still answers a replayed Idempotency-Key. The local API never runs this check.
- `backend/scripts/import-global-voices.ts` imports the designed voices already in the Google project as GLOBAL voices. It is an operator script. `--admin <user uuid>` is required and must name an active platform admin. `--dry-run` writes nothing. `--limit N` (1–200) caps imports per run. `--local` targets the local database and emulator bucket; without it, the script writes to whatever `DATABASE_URL` and `S3_BUCKET_NAME` name. Every run needs `GEMINI_API_KEY` and reads the real Google project. Never point it at a deployed environment without the owner's say-so.

  ```bash
  cd backend && GEMINI_API_KEY=<key> node --import tsx scripts/import-global-voices.ts --admin <user id> --local --dry-run
  ```

## Sound effects and Music

Sound effects (`sfx`) and Music (`bgm`) use Seed Audio 1.5 through OpenRouter. The spec is [Phase 8: SFX and Music](docs/plans/phase-8-sfx-music.md). Both are off until priced, and the local Worker runs them only on request:

```bash
scripts/local migrate                    # applies 0024 (provider_budgets) to the local database
scripts/local seed-audio-pricing 30      # prices sfx (30 s hold) and bgm (45 s hold), $30 a month of OpenRouter budget
LOCAL_SFX_WORKER_ENABLED=true LOCAL_BGM_WORKER_ENABLED=true scripts/local worker                                   # mock audio, free
LOCAL_SFX_WORKER_ENABLED=true LOCAL_BGM_WORKER_ENABLED=true LOCAL_AUDIO_PROVIDER=openrouter scripts/local worker  # real OpenRouter, costs money
```

- `LOCAL_SFX_WORKER_ENABLED` and `LOCAL_BGM_WORKER_ENABLED` default to `false`. A job of a service that is off is skipped and refunds at its dispatch deadline.
- `LOCAL_AUDIO_PROVIDER` defaults to `mock`: a free in-memory provider that returns a synthetic tone and never touches the network. `openrouter` reads `OPENROUTER_API_KEY` from `backend/.env`; without it the Worker refuses to start. Each job is one real Seed Audio call, about $0.15 per generated minute plus OpenRouter's 5.5% fee. The key is never logged.
- `seed-audio-pricing` runs the operator script against the local database. It is idempotent; the USD amount only applies to months that have no budget row yet. Locally, the pricing rule's `enabled` flag is the only gate on new jobs.
- Deployed, two switches apply per service. The Worker runs `sfx` and `bgm` jobs only with `SFX_WORKER_ENABLED` / `BGM_WORKER_ENABLED=true` (CDK: `FILM_ASSETS_SFX_WORKER_ENABLED`, `FILM_ASSETS_BGM_WORKER_ENABLED`, default `false`). A new call also needs `<prefix>/config/sfx-enabled` or `<prefix>/config/bgm-enabled` set to `true` and the `<prefix>/secrets/openrouter-api-key` SecureString. While a flag is off or unreadable, the deployed API answers 503 `SERVICE_DISABLED` for new jobs of that service. The runbook is "Turn on Sound effects and Music" in [infra/README.md](infra/README.md).

## What the tests establish

- Native local verification passed with PostgreSQL 17.7, the pinned AWS Emulator, actual API and Worker bundles, signed JWTs, FFmpeg and the full start, seed, reset and shutdown lifecycle.
- The ARM64 probe passed both handler tests under QEMU using the pinned Lambda image. On x86 without binfmt support, point `LOCAL_QEMU_AARCH64` at an executable statically linked `qemu-aarch64` binary. The script also detects `qemu-aarch64-static` on PATH. On the verified Ubuntu 26.04 host, a distro binary can be extracted in a temporary directory.

  ```bash
  qemu_dir=$(mktemp -d)
  (cd "$qemu_dir" && apt-get download qemu-user && dpkg-deb --fsys-tarfile qemu-user*.deb | tar -x ./usr/bin/qemu-aarch64)
  LOCAL_QEMU_AARCH64="$qemu_dir/usr/bin/qemu-aarch64" scripts/local test-arm64
  ```

- CDK assertions and strict synth cover the AWS definitions independently. Managed Cognito and Google sign-in, production IAM and KMS enforcement, Lambda event-source scaling and timing, Scheduler delivery, CloudWatch alerts, Neon TLS and pooling, and production encoder timing still require their own verification under the approved deployment workflow.

## Recycle-bin expiration and storage checks

`scripts/local tick` advances projects and assets whose stored 15-day trash deadline has passed. It also processes explicit purge requests. Restoration is closed while physical cleanup is pending. The Worker verifies that the local bucket is unversioned and confirms the job prefix is empty before erasing creative input or asset metadata. Ledger, reservation, cost and replay evidence remain. Moved assets stay available, and independently trashed assets remain restorable on their own schedule.

Scheduled maintenance has 115 seconds to begin work and uses bounded database and storage batches. Each tick advances a persistent storage inventory cursor. A completed report gives the observed bucket bytes, object and orphan counts, retained WAV or manifest mismatches, and a completion timestamp. This is an observation across the scan interval. Unsupported objects and extras under retained job prefixes are reported for investigation. Eligible terminal orphan prefixes get a one-hour grace period. The wallet and budget diagnostics report inconsistencies without changing balances. Phase 5 will evaluate browser MP3. Native FFmpeg in the local probe is a developer tool and plays no role in deployed WAV handling.

Repository references for deeper work include [project specification](PROJECT_CONTEXT.md), [roadmap](PLANS.md), [verification record](SESSION_LOG.md), [local-first decision](docs/adr/0002-local-first.md), [Compose configuration](local/compose.yml), [local command runner](scripts/local) and [AWS operator handoff](infra/README.md).
