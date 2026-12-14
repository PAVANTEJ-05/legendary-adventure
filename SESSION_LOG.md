# SESSION_LOG.md — implementation evidence (append only)

Canonical checklist: PROJECT_CONTEXT.md §18–19. Its §20 is a concise session index; this file provides detailed evidence. Preserve existing historical entries; append corrections rather than rewriting history. Do not paste secrets, raw creative input, tokens, signed URLs or private account IDs. Record only observed outcomes.

## Current handoff — 2026-12-07

- Status: planning/setup documentation only, no application code or cloud deployment verified. Source PROJECT_CONTEXT.md copied unchanged with approved project/artifact contract, two-function architecture and 136 unchecked implementation/acceptance items.
- Current focus: inspect actual repository, Phase 0 local foundation, then Phase 1 after gate/review. No active implementation plan yet.
- Unresolved: actual repository state, account quota/config, model IDs/rates/limits, credit denomination and approved budgets, ARM64 encoder measurements, retention/deletion policies, domains/OAuth setup and launch readiness. See specification for full list.
- Approvals: no live paid calls, deployments, production modifications or Git commits/pushes authorized by this setup pack.
- Evidence: document creation only; no tests, build, DB migration, Codex CLI execution or provider calls run.
- Next: use PROMPT.md initial implementation prompt.

---

## Session template (copy for each work session)

### YYYY-MM-DD HH:mm UTC — [phase/task]
- Operator request / approved scope:
- Starting branch/commit and existing changes (if observed):
- Specification checklist items addressed:
- Active plan / ADR links:
- Files changed and purpose:
- Implementation summary / invariants preserved:
- Commands and evidence:

| Command / working directory | Exit code | Result / test count / evidence |
|---|---|---|
| [actual command] | [actual code] | [actual result; not run if unavailable] |

- Verified completed tasks (also update §18–19):
- Incomplete tasks / skipped tests and why:
- New findings, assumptions, risks or conflicts:
- External actions/approval status (record exact scope, no secrets):
- Next smallest actionable step:
- Ending Git state / commit if authorized and actually created:

Add a brief summary row to PROJECT_CONTEXT.md §20. Keep the plan consistent with reality; do not turn this template into a claimed test result.

### 2026-12-08 — Phase 0 repository and local foundations

- Started on main at b864d99, one commit ahead of the locally recorded upstream, with no pre-existing tracked edits. Operator authorized Phase 0 only. Preserved private backend/.env without reading or changing it.
- Changed root developer config, README and Compose; backend app/server/config/logging/errors, health schema/generator, tests and tooling; frontend system-font layout, generated contract types and tooling; infra TypeScript package; two path-filtered CI workflows, OpenAPI document, active plan and canonical progress. Replaced both npm lockfiles after verifying pnpm replacements. No deployment, remote database access, live provider call or Git history change.
- Used Node 24.14.0 and pnpm 11.25.0. Explicit per-package native build approvals cover esbuild in backend and the frontend native dependencies. ESLint 9.39.1 satisfies the frontend plugins' peer ranges; registry marks that major unsupported. Revisit when plugins support a maintained common version. No approved provider budget. Production access, deployment, commercial pricing, region/account limits and retention decisions remain open.
- Verification from fresh temporary package directories excluded node_modules, build output and environment files. For each of backend, frontend and infra: pnpm install --frozen-lockfile, pnpm format:check, pnpm lint, pnpm typecheck and pnpm build all exited 0. Both backend and frontend pnpm openapi exited 0; cmp of docs/openapi.yaml and frontend/src/api/generated/schema.ts against the regenerated outputs each exited 0. Frontend pnpm peers check exited 0.
- docker compose config --quiet exited 0. docker --context default compose --env-file /dev/null up -d --wait postgres exited 0, local service healthy on loopback port 55432. Backend pnpm test exited 0 (3 tests); pnpm test:integration exited 0 (1 real PostgreSQL query). Compiled node backend/build/server.js plus curl --retry 8 --retry-connrefused --retry-delay 1 -fsS http://127.0.0.1:5000/health exited 0 and returned {"status":"ok"}. Smoke listener stopped; local development database left running.
- Initial default Docker Desktop socket unavailable; system engine worked. Initial pnpm install required registry/store access and explicit esbuild build permission. Supertest and Turbopack socket binding were restricted in sandbox and passed on the authorized retry. Corrected initial format and frontend ESLint peer mismatch before clean verification.
- Both workflow files parsed with the yaml package and their push/PR filters include the shared contract. git diff --check exited 0. Hosted GitHub Actions not run locally. Phase 0 §18 complete; §19 business and cloud acceptance remains unchecked. Next action is operator review. Phase 1 requires a separate assignment.

### 2026-12-08 — Neon development connection

Operator requested development connectivity using backend/.env. Added backend db:check and dev:neon scripts and documented setup. The pooled URL is preferred. TLS verifies the server; the probe issues only SELECT 1 and closes. Initial sandbox DNS restriction and dual-stack timeout were resolved with authorized network access and IPv4-first resolution. pnpm --dir backend dev:neon verified Neon, started Express, and returned HTTP 200 from /health before intentional smoke-test shutdown. Backend format:check, lint, typecheck, build and git diff --check exited 0. The isolated integration test still targets Compose. No migrations or Phase 1 resources.

### 2026-12-08 — Node.js 26 LTS runtime

Operator approved upgrading the project from Node.js 24 to 26. Updated .nvmrc, package engines, Node type pins and pnpm locks for backend, frontend and infra, plus AGENTS.md, README.md, PROJECT_CONTEXT.md and the Phase 0 plan. Existing CI workflows read the new .nvmrc pin. ADR 0001 records the choice of managed nodejs26.x for both planned ARM64 Lambdas.

Under Node.js 26.14.0 and pnpm 11.25.0, install and install --frozen-lockfile, format:check, lint, typecheck and build passed in all three packages. Backend unit tests passed 3/3 and isolated PostgreSQL integration passed 1/1. Both OpenAPI generators passed and cmp confirmed identical output. Node emitted DEP0205 from the tsx loader during backend OpenAPI generation. Existing frontend/infra ESLint and Drizzle Kit transitive install deprecations also remain. Hosted CI and Lambda execution remain unverified. No cloud changes.

### 2026-12-08 — Phase 1 local AWS foundation

- Operator assigned Phase 1 only with AWS deployments and mutations reserved for the operator and explicit approval required before agent read-only AWS calls. Started at `b909da6` with Phase 0 documentation and package changes already in the working tree; preserved that work and the private environment files. No AWS access, remote provisioning, secret reads or changes, paid AI, commits or pushes.
- Added the [Phase 1 plan](docs/plans/phase-1-aws-foundation.md), pinned CDK and Lambda bundling dependencies, two backend entry points with bundle tests, Sydney CDK constructs and assertions, local-only CI steps, and the [operator handoff](infra/README.md). Updated the root README and canonical status.
- Synthesized the Express API and fail-closed Worker on ARM64 Node 26, private retained S3, SQS and DLQ, Scheduler, scoped IAM/SSM and CloudWatch/SNS. Queue mappings and Scheduler are paused by default. The dev Scheduler smoke logs a wiring event. The actual maintenance heartbeat and custom job/accounting metrics need later worker code. Version-pinned Google federation uses a Secrets Manager dynamic reference because the Cognito identity provider does not support Parameter Store secure dynamic references. Runtime database/provider/digest secrets use environment-scoped SecureString paths and a scoped KMS key. Optional GitHub role uses environment-bound OIDC.
- Verification used Node 26.14.0 and pnpm 11.25.0.

| Command | Exit | Evidence |
|---|---:|---|
| `pnpm --dir backend install --frozen-lockfile`, `pnpm --dir infra install --frozen-lockfile` | 0 each | Pinned locks install |
| `pnpm --dir backend format:check`, `lint`, `typecheck`, `build` | 0 each | Includes Lambda entry points |
| `pnpm --dir backend test:lambda` | 0 | 2 bundled handler tests |
| `pnpm --dir infra format:check`, `lint`, `typecheck` | 0 each | CDK sources and assertions |
| `pnpm --dir infra test` | 0 | Builds infra with `tsc`; 7 CDK assertion tests |
| `pnpm --dir infra synth` with credentials and metadata disabled | 0 | `cdk synth --no-lookups --strict --quiet`; Sydney dev assembly, two assets, no unresolved lookups; a second synth with a synthetic production account and optional Google/OIDC configuration also passed |
| `docker compose config --quiet`; `docker --context default compose --env-file /dev/null up -d --wait postgres` | 0 each | Existing isolated PostgreSQL healthy |
| `pnpm --dir backend test`, `pnpm --dir backend test:integration` | 0 each | 3 unit and 1 local PostgreSQL integration tests |
| `pnpm --dir backend openapi`, `pnpm --dir frontend openapi` | 0 each | SHA-256 unchanged for both generated outputs |
| Workflow YAML parse and CDK assembly inspection | 0 | Verified new CI steps, region, no missing lookup context and retained S3 TLS policy |
| `git diff --check` | 0 | No whitespace errors |

- Recovered sandbox pnpm store, Docker socket and Supertest listener restrictions with scoped approvals. Corrected the initial OAuth assertion to verify the CloudFormation resource reference and used the adapter's named export for NodeNext type checking. CDK reported unset optional feature flags and the existing backend OpenAPI loader deprecation still appears.
- Left the composite §18 identity/configuration, quotas, Neon, spend and cloud deployment items open and §19 untouched. Live dev quotas, deployment and smoke tests, Google configuration, actual AWS budget/estimate, direct Neon TLS and hosted CI are unverified. The operator can now run the dev preflight documented in the handoff. Phase 2 was not started.

### 2026-12-08 — Phase 1B local-first environment

Owner approved local development before cloud deployment. Existing Phase 1A stack and operator runbook preserved. Added local Compose and CLI, SDK and JWT harnesses, generated WAV fixture, FFmpeg probe, CI steps, ADR 0002, local runbook and revised phase roadmap. No application schema, remote credentials, cloud access or paid inference. Local packages/images were obtained from public distribution endpoints.

Owner-reported AWS evidence: account access available, operator IAM user and permissions configured, access keys generated, local CLI configured, STS identity verified, account ID and IAM ARN obtained. Exact IAM permissions unreviewed. Reported concurrency 400 total and 400 unreserved. FilmAssetsDevToolkit absent. Budgets named Flim-assets-monthly (USD 15) and My Monthly Cost Budget (USD 25) exist. Notification thresholds, recipients and scope unverified. Regional pricing, execution policy, bootstrap, app deployment, SSM provisioning, Cognito/Google and real smoke tests are deferred. No identity values or credential material recorded.

| Command | Exit | Evidence |
|---|---:|---|
| scripts/local up, reset, seed twice, tick, poll, test, down | 0 each | Isolated lifecycle, served health, PostgreSQL 17, signed JWT rejection, CORS, deterministic WAV/real MP3, TLS SDK endpoints, SecureString/secret, SNS to scoped SQS capture, immutable S3 and signed ranged GET, failed Worker retry and DLQ redelivery; scoped project shut down |
| LOCAL_QEMU_AARCH64 pointing at extracted distro binary, scripts/local test-arm64 | 0 | 2/2 actual bundle tests inside the ARM64 AL2023 Lambda Node 26 image with networking disabled |
| pnpm --dir backend install --frozen-lockfile, format:check, lint, typecheck, build, test:lambda, test, test:integration | 0 each | 2 native bundle, 3 unit and 1 real isolated PostgreSQL regression tests passed |
| pnpm --dir infra test, pnpm --dir infra synth | 0 each | 7 CDK assertions passed and strict no-lookup Sydney synth passed |
| git diff --check | 0 | Tracked changes pass whitespace check |

Initial internal bridge did not publish host ports, resolved with a loopback HAProxy service. SNS capture needed the topic-scoped queue resource policy. Native cross-architecture Docker execution initially failed with exec format error; explicit static QEMU worked without host registration. Hosted CI, real IAM/KMS behavior, managed scheduling/auth/notification delivery, actual Neon settings and production encoder benchmarks remain unverified. No commits or pushes. Next is review before a separate Phase 2 assignment.

### 2026-12-09 — Phase 2 input audit

Reviewed the task map text and three embedded diagrams, the SQL baseline, the Drizzle representation and the scenario seed supplied under assets/. Compared against §3.1, the identity and data model, and the Phase 2 and later acceptance gates. The task map and schemas use an earlier optional-project, single-file model. The approved Phase 2 foundation needs required project relationships, deletion lifecycle and tombstones, variant records, storage-account provisioning and quota constraints, and verified local issuer/subject identity. The task map also needs later-phase corrections for storage reservations, versioned HMAC, one active job per org, provider pause, fixed reconciliation deadlines and fenced recovery. The seed includes destructive TRUNCATE, stale scenario assumptions, and imports for an application DB shape the checkout has yet to implement.

| Check | Exit | Evidence |
|---|---:|---|
| psql -X -v ON_ERROR_STOP=1 against fresh PostgreSQL 17.7 with assets/schema_final.sql | 0 | All 14 tables applied in a disposable Docker container without networking |
| Same psql check with synthetic transaction and rollback | 0 | Reproduced four active jobs with no project and one asset whose project differed from its job within the same org |
| Backend TypeScript compiler, strict NodeNext, temporary inputs | 0 for schema.ts, 2 for seed.ts | Seed has extensionless relative imports and unresolved application wiring |
| drizzle-kit generate --dialect=postgresql --schema=./schema.ts --out=./migrations in temporary workspace | 0 | Generated DDL omitted the SQL-only triggers and key FKs and emitted incorrectly typed index operator classes |
| psql -X -v ON_ERROR_STOP=1 against the generated DDL in fresh PostgreSQL 17.7 | 3 | Rounded bigint identity maximum 9223372036854776000 rejected at line 11 |
| git diff --check | 0 | Whitespace validation |

Audit only. Supplied assets were preserved. Scenario seed was never executed. No live AWS or Neon access and no Phase 2 implementation. Next step is to reconcile the Phase 2 schema, API descriptors and local fixture plan with the approved specification before creating migrations.

### 2026-12-09 — Phase 2 and approved 15-day recycle bin

Reconciled the specification, local guide, rules and task map. ADR 0003 records optional projects, current asset placement distinct from original job project, WAV-only storage, four-record onboarding, and the 15-day recycle-bin deadline. The supplied assets remain available as historical references. Phase 2 records trash, independent and parent provenance, restoration and durable irreversible purge requests. Automatic expiration and physical purge execution are Phase 3 Worker work. Browser MP3 feasibility stays in Phase 5.

Changed the backend schema, generated and custom Drizzle migrations, restricted local database tools, adapted scenario seed, identity and organization/private library API, gateway and integration probes. Added the generated API definitions and client types, updated CDK object ARN patterns for immutable WAV keys, and extended backend CI. Local fixtures use synthetic prices and disabled deferred models. Seed preserves wallet/budget reconstruction, open-hold and designed-voice ownership checks. Destructive truncate was removed from the seed, with the separately verified Compose reset providing a clean target.

| Command or probe | Exit | Evidence |
|---|---:|---|
| drizzle-kit generate, generate --custom, check | 0 each on final configuration | Generated 15-table migration and tracked the custom integrity migration. Resolved the generator's bigint-default serialization failure with SQL literal defaults. |
| psql -X -v ON_ERROR_STOP=1 on fresh network-isolated PostgreSQL 17.7 | 0 | Both migrations applied. Counted 15 public tables and 22 non-internal triggers. |
| scripts/local up and scripts/local seed-scenarios | 0 each | Drizzle migration on the verified Phase 1B target, 14 historical mock jobs and preserved scenario self-checks. |
| pnpm --dir backend format:check, lint, typecheck, build | 0 each | Strict TS and normal backend scripts. |
| pnpm --dir backend test, test:lambda, test:integration, test:phase2 | 0 each | 3 unit, 2 bundle, 1 Phase 0 PostgreSQL, 2 Phase 2 PostgreSQL tests. The Phase 0 DB needed to be started after the first integration attempt returned connection refused. |
| scripts/local test | 0 | Emulator checks, authenticated bundled profile and project creation, and query forwarding. |
| scripts/local bootstrap-admin twice and signed original WAV probe | 0 | Bootstrap replay completed after correcting PostgreSQL's UUID/text inference. Local signed Range GET returned RIFF bytes. Synthetic probe object cleaned up. |
| LOCAL_QEMU_AARCH64 with scripts/local test-arm64 | 0 | 2 updated bundle tests passed in the pinned ARM64 Lambda image without networking. |
| pnpm --dir backend openapi, pnpm --dir frontend openapi, pnpm --dir frontend typecheck | 0 each | Generated YAML and frontend types. |
| pnpm --dir infra format:check, lint, typecheck, test, synth | 0 each | 7 assertions and credential-free strict Sydney synth. |

Cloud authentication, Neon and deployed IAM remain unverified. No live AWS calls or deployments. The approved local gate passes. Stop before implementing the revised Phase 3 plan.

Frontend auxiliary checks: lint, format:check and typecheck exited 0. The default frontend build exited 1 with Turbopack's local port permission error, including the elevated retry. The separate webpack probe exited 1 while parsing TypeScript showConfig. No frontend implementation changes were needed, and production frontend build evidence remains open.

Checklist correction after Phase 2 review. Marked the authentication implementation complete based on the recorded local signed JWT, adapter, authorization, request ID and CDK assertion evidence. Added a separate open acceptance item for live Cognito and API Gateway claim propagation. Aligned the authentication section with the approved Phase 1B gateway and its use of `jose`. Documentation only.

### 2026-12-09 — Phase 3 admission review

Started with the Phase 2 implementation and supplied references already modified or untracked. Preserved them and the existing local volumes. The [Phase 3 plan](docs/plans/phase-3.md) covers admission and the later dispatch, fenced execution and provider expense, WAV settlement and DLQ, and purge gates. Corrected three stale specification references to storage reservations, charged storage release and a mandatory stored MP3 to match §3.1 and ADR 0003.

Added the price policy, reservation table, compatible backfill, and immutable job admission guard in Drizzle migrations 0002–0003. The SQL functions commit the wallet, ledger and dependent rows together while keeping raw wallet updates out of the local runtime role. The routes reuse verified identity and the organization lock. The mock fixture estimates with UTF-8 input units and integer rounding. The job snapshot retains the chosen pricing version, all rates, units and the authorized hold. The local HMAC keyring records key versions across restarts. The historical scenario seed preserves existing fixture behavior and supplies matching reservation rows. Updated backend CI, the OpenAPI contract and generated client types.

| Command or probe | Exit | Evidence |
|---|---:|---|
| `scripts/local up` and `scripts/local test` | 0 each | Upgraded marked Phase 1B DB, started the mock fixture, tested the signed estimate and ineligible-job routes and passed the existing emulator, Worker wiring and audio probes |
| Isolated PostgreSQL 17.7 with `local-migrate.ts`, `local-pricing.ts` and `seed.ts` | 0 | Four tracked migrations applied to an empty DB and the scenario seed produced 14 jobs and 14 reservations |
| `pnpm --dir backend test` | 0 | 6 unit tests including integer rounding above JS safe-number range, normalized HMAC, and validation |
| `pnpm --dir backend test:phase3` | 0 | 6 real PostgreSQL 17.7 API/transaction tests, including grant and job rollback, concurrent replay, project and tenant checks, active and reconciliation caps, and key rotation after simulated erasure |
| `pnpm --dir backend test:phase2`, `test:integration`, `test:lambda` | 0 each | 2 Phase 2 and 1 baseline PostgreSQL tests, plus 2 native Lambda bundle smoke tests |
| `pnpm --dir backend format:check`, `lint`, `typecheck`, `build`, `exec drizzle-kit check` | 0 each | Backend source, tests and migration metadata checked |
| `pnpm --dir backend openapi`, `pnpm --dir frontend openapi`, `pnpm --dir frontend typecheck` | 0 each | Versioned API and generated client types verified |
| `pnpm --dir infra test`, `pnpm --dir infra synth` with a clean environment and AWS credential sources disabled | 0 each | 7 CDK assertions including exactly two Lambdas and strict no-lookup synthesis |
| `git diff --check` | 0 | Tracked diff whitespace check |

Initial local socket and listener attempts required scoped sandbox approval. Corrected the OpenAPI generator's header schema creation order and a missing import in the grant rollback test before rerunning. The existing tsx loader deprecation and CDK feature flag advisory still appear. The separate ARM64 execution probe and hosted CI were not rerun. The signed gateway smoke covered estimation and rejection, and successful financial writes were verified through Express using trusted claims and the separate runtime database role.

The local fixture is the only admission configuration used. Production financial role grants, SSM digest retrieval and deployment acceptance remain open. No cloud access, Neon mutations, paid inference, commits or pushes. The local DB and emulator remain running. Stop at admission for review before implementing post-commit dispatch.

### 2026-12-09 — Developer API guide

Added [the developer API guide](docs/api-developer-guide.md) and linked it from README.md, LOCAL_DEVELOPMENT.md, and the Phase 3 plan. The guide documents the implemented methods, authentication and pagination, request bodies and status codes, curl verification, and read-only SQL evidence. The scratch gateway uses a fresh local issuer so an existing accepted job in the seeded account cannot block the walkthrough.

- Extracted the Bash walkthrough from the guide, checked it with `bash -n`, and ran it on a fresh scratch issuer at port 5021 against the running local stack. Exit 0. Verified the zero-credit wallet, project archive and restore, stale authorization and insufficient credits, admin denial and grant replay, admission and job replay, cross-tenant denial, and the one-active-job limit. PostgreSQL showed one grant audit, one reserve ledger entry, one reservation, and the expected immutable evidence fields.
- Ran the guide's WAV probe with the existing historical fixture and local emulator. Exit 0. The signed range returned `RIFF`. The probe conditionally uploads the synthetic WAV and cleans up objects it creates.
- Checked the guide's relative links and ran `git diff --check`. Exit 0. The existing stack already supplied the documented prerequisites, so dependency installation and a fresh stack startup were not repeated. Source code, generated contract, and acceptance gates remain as recorded in the prior entry.

### 2026-12-09 — Phase 3 post-commit dispatch and repair

Started at `dd1fc0e` with a clean checkout. Before editing, reran backend format, lint, typecheck, build, 6 unit tests, 6 Phase 3 admission tests, 2 Phase 2 tests, 1 baseline PostgreSQL test, 2 Lambda bundle tests, the local emulator harness and OpenAPI drift verification. All exited 0.

Added Drizzle migrations 0004–0005 for the job-row cooldown and scoped database functions, post-commit API dispatch, the local SQS adapter, bounded accepted-job repair and overdue refunds through the scheduled Worker, and dispatch tests. Preserved the two Lambda entry points and existing queue. Local delivery is opt-in with a 60-second cooldown and five jobs per sweep group by default. A paused sweep still expires valid overdue admissions. Delivery and acknowledgment failures are recoverable from PostgreSQL. A late queue message may refer to an expired job. The pending claim milestone owns that state check. Updated the local runbook, API guide, plan, and checklist.

| Command or probe | Exit | Evidence |
|---|---:|---|
| `scripts/local up` | 0 | Applied the dispatch migrations and runtime grants to the marked Phase 1B database |
| `pnpm --dir backend test` | 0 | 7 unit tests |
| `pnpm --dir backend test:phase3` | 0 | 10 tests, including 4 new PostgreSQL 17.7 and emulator tests on an isolated database and queue. Verified post-commit visibility, early delivery, pause, overlap, safe redispatch and exact refund rollback |
| `pnpm --dir backend test:phase2`, `test:integration`, `test:lambda` | 0 each | 2 Phase 2, 1 baseline PostgreSQL and 2 Lambda bundle tests |
| `scripts/local test` | 0 | Signed gateway and existing AWS Emulator suite |
| Signed API on scratch gateway with dispatch enabled | 0 | One mock grant and job through the built API with the restricted runtime role. PostgreSQL recorded a confirmed emulator send |
| Fresh network-isolated PostgreSQL 17.7 and twice-invoked Worker bundle | 0 | Applied tracked migrations and local role grants. The first scheduled invocation released the hold and the second had no effect. Balance returned to 10 available and 0 reserved |
| `pnpm --dir backend format:check`, `lint`, `typecheck`, `build`, `exec drizzle-kit check` | 0 each | Code and migration checks |
| `pnpm --dir backend openapi`, `pnpm --dir frontend openapi`, `pnpm --dir frontend typecheck` | 0 each | Generated output matched the existing contract and client types |
| `pnpm --dir infra test`, `pnpm --dir infra synth` in a clean credential-free environment | 0 each | 7 CDK assertions and strict no-lookup synthesis with two Lambdas |
| `bash -n scripts/local` and `git diff --check` | 0 each | Shell syntax and tracked whitespace |

A unit check caught a mismatched sweep batch default during implementation. Aligned configuration and documentation, then reran the suite. Closed the scratch gateway after the send probe. Its synthetic job and emulator message are available for local review. The regular gateway retains paused sends by default. Live AWS, Neon, paid AI, hosted CI and ARM64 execution were outside this run. Next is fenced Worker claims and provider expense.

### 2026-12-09 — Phase 3 fenced Worker claims and provider expense

Started at `627d0d7` with a clean checkout. Reverified the baseline before editing. Backend format, lint, typecheck and build, 7 unit tests, 10 Phase 3 tests, 3 earlier PostgreSQL tests, 2 Lambda bundles, the local emulator harness, and OpenAPI drift checks exited 0.

Added Drizzle migration 0006, narrowly scoped Worker grants, the deterministic mock execution service, scheduled lease and reconciliation recovery, and the opt-in generation branch on the existing Worker. PostgreSQL commits PREPARED, then SUBMITTING with budget exposure, before any mock invocation. Current ownership requires matching job, attempt and token and an unexpired lease. The budget guard includes earlier UTC-month reservations. Confirmed or non-billable outcomes reconcile platform expense against the original attempt month. Credential failure and observed cost above exposure pause mock submission with an audit row. Unknown exposure and confirmed expense survive customer refunds. Synthetic mock success waits in RECONCILING pending verified output. The local seed now provisions the current mock budget without overwriting an existing budget. Historical fixtures remain outside the new Worker paths.

| Command or probe | Exit | Evidence |
|---|---:|---|
| `scripts/local up`, `pnpm --dir backend exec drizzle-kit check` | 0 each | Additive upgrade on the marked local database and correct migration metadata |
| `pnpm --dir backend test` | 0 | 8 unit tests |
| `pnpm --dir backend test:phase3` | 0 | 16 tests. Six new integration cases checked early and duplicate delivery, PREPARED replacement, ownership and deadline fencing, lost outcome recording, prior-month budget contention, and provider pause and overage |
| `pnpm --dir backend test:phase2`, `test:integration`, `test:lambda` | 0 each | 3 earlier real PostgreSQL tests and 2 Lambda bundle tests |
| `scripts/local test` | 0 | Signed API and AWS Emulator regression suite |
| Bundled Worker and fresh network-isolated PostgreSQL 17.7 | 0 | Full migration, fixture seed, safe malformed-message rejection, initial claim, duplicate no-op and one refund across two scheduler invocations. Confirmed provider expense survived refund |
| `pnpm --dir backend format:check`, `lint`, `typecheck`, `build` | 0 each | Backend checks |
| Backend and frontend OpenAPI generators and frontend typecheck | 0 each | Reviewed contract and generated client drift check passed |
| `pnpm --dir infra test` and `synth` with AWS credentials and metadata disabled | 0 each | 7 CDK assertions and strict no-lookup synthesis, exactly two Lambdas |
| `bash -n scripts/local` and `git diff --check` | 0 each | Shell syntax and tracked whitespace |

Replaced a test barrier using an API outside the configured TypeScript lib with a bounded ES2022-compatible Promise. Live AWS, Neon, paid inference, ARM64 execution and hosted CI were outside this run. The next gate implements verified WAV recovery and settlement with DLQ resolution.

### 2026-12-09 — Independent milestone review workflow and first gate

Added the operator's standing workflow to AGENTS.md, RULES.md R7, and PLANS.md. Applied it to the current fenced Worker milestone. A separate-context, read-only reviewer worked at medium reasoning against the code and assertions from `627d0d7`. It found no CRITICAL or HIGH issue and identified two MEDIUM gate blockers. The existing emulator test bypassed the bundled Worker and runtime role, and a second in-flight provider incident could lose its audit and signal after an initial pause. It also found insufficient confirmed-usage validation, a PREPARED recovery deadline race, and a later test setup dependency. The finding dispositions are in the [Phase 3 plan](docs/plans/phase-3.md).

Added migration 0007 for per-attempt incident evidence, bounded confirmed usage and the post-lock deadline check. The TypeScript mock adapter validates the same usage envelope. The local harness and tests now share the receive, invoke, and acknowledge path. The new test uses the actual CJS Worker bundle with the same runtime-role grants as the local launcher. It proves success is acknowledged, a database failure retains the message, and redelivery does not repeat payment authorization. Added regression coverage for invalid usage, cost incidents, lease-lock contention, archived projects, and revoked memberships. Independent re-review confirmed both blockers and the secondary findings resolved.

| Command or probe | Exit | Evidence |
|---|---:|---|
| Pre-fix `pnpm --dir backend test` and `test:phase3` | 0 each | 8 unit and 16 Phase 3 tests passed alongside the first static review |
| `scripts/local up` | 0 | Applied 0007 to the marked local database |
| Post-fix `pnpm --dir backend test`, `test:phase3` | 0 each | 8 unit and 21 final Phase 3 tests passed |
| `pnpm --dir backend exec vitest run tests/phase3/dispatch.test.ts -t 'polls the real queue'` | 0 | Focused bundled Worker test passed independently of the other cases |
| `pnpm --dir backend test:phase2`, `test:integration`, `test:lambda`, `scripts/local test` | 0 each | 3 earlier PostgreSQL tests, 2 Lambda smoke tests, and the local gateway/emulator checks |
| `pnpm --dir backend format:check`, `lint`, `typecheck`, `build`, `exec drizzle-kit check` and `git diff --check` | 0 each | Source, migration journal, and whitespace checks |

The final review found no blocker. Operator approval is pending. WAV settlement and DLQ recovery did not begin. The paused accepted-job expiry path remains bounded by the existing deadline. Cloud verification and late provider cost review remain future gates.

### 2026-12-09 — Phase 3 WAV settlement, DLQ recovery and phase review cadence

The operator approved milestone 4 and changed the standing review cadence from each milestone to each completed phase. Updated AGENTS.md, RULES.md R7 and PLANS.md without replacing the prior acceptance or authorization rules. Kept the completed milestone 3 review as historical evidence. No review subagent was spawned at this milestone boundary.

Rechecked the prior Worker with 8 unit tests, 21 Phase 3 tests, two Phase 2 cases, two bundle tests and the emulator harness. All exited 0 before implementation. Added migration 0008, a bounded original PCM WAV generator, private emulator S3 checkpoint storage, output-lease recovery, atomic asset publication and capped credit settlement, and durable DLQ disposition on the existing Worker. Updated the API developer guide and local runbook. Manifest and byte verification stay outside the database transaction. Confirmed and unknown provider costs remain independent of customer refunds. Partially written or unreferenced objects remain private pending cleanup in milestone 5.

| Command or probe | Exit | Evidence |
|---|---:|---|
| `scripts/local up` | 0 | Applied migration 0008 to the marked local database |
| `pnpm --dir backend test` | 0 | 9 unit tests including PCM WAV validation |
| `pnpm --dir backend test:phase3` | 0 | 26 tests on real PostgreSQL 17.7 and the emulator. Added publication and excess release, stale-token and corrupt-byte rejection, checkpoint recovery after settlement rollback, missing-manifest refund, charge cap, and durable DLQ redelivery and refund |
| `pnpm --dir backend test:phase2`, `test:integration`, `test:lambda`, `scripts/local test` | 0 each | 3 earlier PostgreSQL tests, 2 bundle tests, and the signed gateway and emulator regression harness |
| Backend format, lint, typecheck, build and Drizzle check | 0 each | Checked source, types and migration metadata |
| Backend and frontend OpenAPI generation, frontend typecheck and drift comparison | 0 each | Contract and generated client checks passed |
| `pnpm --dir infra test` and `synth`, with AWS credentials and metadata disabled | 0 each | 7 CDK assertions and strict no-lookup synthesis |
| `git diff --check` | 0 | Tracked whitespace check |

The mock audio is a local tone with an 8 kHz, 16-bit, mono format and a 120-second bound. No live provider calls, cloud deployment, automatic physical purge, external IAM checks or native ARM64 execution were performed. The next implementation milestone is automatic expiration and verified physical cleanup. Full Phase 3 review follows that milestone.

### 2026-12-09 — Phase 3 verified purge, inventory and independent phase review

Continued from the green milestone 4 suite. Added migrations 0009–0012, expiry fencing for projects and assets, the parent-purge restoration guard, verified job-prefix removal, credit and budget diagnostics, and an observational S3 inventory cursor. The existing Worker advances stored 15-day deadlines and bolts physical verification to existing pending states. It erases metadata only after confirming the unversioned prefix is empty. The tests protect moved and independently trashed assets, verify a retained replay after erasure, keep pending state on partial failure, and preserve confirmed or unknown expense.

The independent reviewer inspected the full local phase read-only with separate context and medium reasoning. No CRITICAL or HIGH findings. Three MEDIUM findings blocked the initial gate: incomplete storage inventory, shared cleanup capacity and missing time bound, and a provider-pause signal suppressed by failed publication. Addressed those issues, aligned the pricing admission cap to the WAV format, and added exact generated-file download assertions. The final independent re-review found no blocker. Detailed findings and dispositions are in the [Phase 3 plan](docs/plans/phase-3.md).

| Command or probe | Exit | Evidence |
|---|---:|---|
| `scripts/local up` | 0 | Upgrade through migrations 0012 on the marked local DB |
| `pnpm --dir backend test`, `test:phase3` | 0 each | 9 unit and 32 Phase 3 tests on real PostgreSQL 17.7 and the AWS Emulator |
| `pnpm --dir backend test:phase2`, `test:integration`, `test:lambda`, `scripts/local test` | 0 each | 3 earlier PostgreSQL tests, 2 Lambda bundle smoke tests, and the local gateway/emulator suite |
| Backend format, lint, typecheck, build and Drizzle metadata check | 0 each | Source, types and migrations validated |
| Backend and frontend OpenAPI generation, frontend typecheck and contract drift check | 0 each | Contract and generated types stayed in sync |
| `pnpm --dir infra test` and `synth`, with credentials and metadata disabled | 0 each | 7 CDK assertions and strict no-lookup synthesis |
| `git diff --check` | 0 | Whitespace check |

The local inventory report is a rolling observation, with a completion timestamp and an exact sum of object sizes observed across its pages. Unknown paths and extras under retained jobs are reported for investigation. Known terminal orphan prefixes remain subject to the safety grace and deadline. Physical verification fails closed on a versioned bucket. No live AWS, Neon, paid generation, hosted CI or native ARM64 runtime test was performed. Stop at the Phase 3 approval gate before Phase 4.

### 2026-12-09 — Phase 3 checklist and API documentation reconciliation

Reconciled the Phase 3 implementation rows against the completed local phase evidence. Checked off local settlement and release, the five-state mock lifecycle, the bounded mock reconciliation policy, and the local concurrence and failure suite. Mapped separate live provider, deployment, and production checks to their existing Phase 4 or Phase 7 gates and retained unverified acceptance evidence in §19. Updated the API developer guide with scratch dispatch setup, the status and wallet fields clients should read, completed WAV download, irreversible purge and replay, and a focused DLQ command. No endpoint or runtime behavior changed.

The filtered `pnpm --dir backend test:phase3` run passed the three selected cases for signed generated WAV and settlement, DLQ retry and refund, and purge and replay. The remaining 29 cases were filtered out. All 15 Bash blocks passed `bash -n`, the guide's local links resolved, and `git diff --check` exited 0. The manual curl walkthrough itself was not rerun. Phase 4 remains pending operator approval.

### 2026-12-09 — Phase 4 Gemini TTS initialization

The operator approved Phase 4 initialization. Inspected `git status --short` and preserved the existing tracked and untracked Phase 3 work. Added the [Phase 4 plan](docs/plans/phase-4-gemini-tts.md) and [provider spike record](docs/provider-spikes.md). Recorded the candidate Google model and unary API, documented native WAV and usage, the dated Standard rate change, and the account-specific evidence needed for a bounded dev spike. Updated PROJECT_CONTEXT.md and the API developer guide. Application code, API contracts, runtime dependencies, pricing and migrations received no changes in this session.

| Command or check | Exit | Evidence |
| --- | ---: | --- |
| `pnpm --dir backend test` | 0 on rerun | All 9 unit tests passed. The first sandboxed run failed to bind Supertest sockets with `EPERM`. |
| `pnpm --dir backend test:phase3` | 0 on rerun | Rebuilt API and Worker bundles. All 32 cases passed on local PostgreSQL and the AWS Emulator with local socket access. |
| `git diff --check` and local link and whitespace check | 0 | Verified 22 repository links in the two new docs, the API guide and project context. Checked whitespace in both new docs. |

The developer API remains mock-only. No credentialed Gemini requests, live AWS access, or Neon mutations occurred. Phase 4 implementation and live acceptance items remain open. The next gate is explicit authorization and scope for the controlled spike. Independent review is scheduled at full phase completion.

### 2026-12-09 — Phase 4 controlled spike preparation

Added an isolated Gemini REST probe and documented its authorized invocation. It sends one unary request with a 20-second deadline, stops at a 1 MiB response, and writes native WAV bytes to a private file. The transport does not follow redirects or retry. The spike record includes the December and January conservative token-rate estimates using documented model limits. A 250-token output request limit remains unverified on the live model. The Worker, API contract, wallet policy and runtime dependencies received no changes.

`pnpm --dir backend test` passed all 14 cases, including 5 loopback scenarios for success, redirect, rate limit, stalled body and oversized body. Backend lint, typecheck and format checks passed. The documented `ffprobe` fields were checked against the synthetic fixture. The live project, execution owner and call and spending limits remain pending. No credentialed Gemini request or live AWS or Neon access occurred.

The operator then supplied the dev project and authorized Codex to run one request for up to USD 0.05. The project's billing tier remains unverified. Public billing documentation confirms that project caps can lag and allow overage, and the candidate's conservative Standard paid estimate exceeds the ceiling. Recorded the constraint in the spike notes. No credential was read and no request was sent.

### 2026-12-09 — One authorized Gemini TTS sample

The operator authorized one paid dev request with a USD 0.16 ceiling. Rechecked the published Standard prices and model limits before using the configured key. The REST probe exited 0 after one HTTP 200 response in 3,014 ms. It saved a 98,960-byte original with mode 0600. `ffprobe`, `ffmpeg -xerror`, chunk inspection and SHA-256 verification all passed. Audio was 1.900 seconds of mono 24 kHz signed 16-bit PCM. The file includes a 7,708-byte `C2PA` chunk. Reported usage was 7 input and 48 output tokens. Estimated expense at published rates is USD 0.0004355. The billing dashboard charge and account limits remain unverified. No further request or live AWS or Neon access occurred.

Before submission, restricted probe failure logging to known safe diagnostics. Syntax, targeted lint and formatting, and all 14 backend unit tests passed. Updated the spike notes, Phase 4 plan and project context. The Phase 4 checklist remains open for actual billing reconciliation, account quota, the SDK and recovery checks, and the Worker implementation.

The operator later reported 7 input tokens, 31 output tokens and USD 0.08 spent. Kept that observation separate from the probe's raw response totals of 7 input and 48 output. At published December Standard rates, the two token counts imply USD 0.0002825 and USD 0.0004355 respectively. Billing reconciliation remains open pending the reporting window and SKU. No further provider call occurred.

### 2026-12-09 — Phase 4 Gemini integration and signed emulator run

The operator asked to proceed with local defaults and defer invoice reconciliation, and authorized one additional paid call at a USD 0.16 ceiling. Added migration 0013 and extended the existing admission, dispatch, fences and publication path. Added a direct Gemini adapter and native RIFF validator and preserved the provider's exact bytes, including ancillary chunks. The local fixture uses the established integer credit estimation, buffer, refund and capped settlement policy. It keeps provider budget exposure separate from credit holds and meters reported tokens with a versioned rate card. The paid poll takes an isolated queue, job ID and explicit micro-USD ceiling. No live AWS deployment or Neon mutation occurred.

Notified the operator before the signed scratch submission and again before the paid poll. The API granted ten fixture credits, quoted two with a three-credit maximum, and returned HTTP 202 for `d5ad1352-1123-4d4b-8f01-00159f0a399b`. PostgreSQL showed the hold and acknowledged SQS dispatch. The Worker made one Gemini submission under the 151,552 micro-USD exposure bound. Its 8 input and 55 output tokens gave 499 micro-USD of rate-card expense. The native WAV was 112,400 bytes and 2.180 seconds. One RESERVE and one SETTLE capped the charge at three, leaving seven available and zero reserved. An initial readback expected two charged credits and stopped on that assumption. A second readback matched the duration-based formula, the authorized cap, and the unchanged paid-call count.

The signed download returned HTTP 200 and passed full decode and SHA-256 matching against PostgreSQL and the S3 manifest. The unsigned request returned HTTP 403. The emulator job prefix contained exactly one original and one manifest, replay returned the same settled job and both scratch queues were empty. Confirmed the Gemini control was disabled after the run.

| Check | Result |
| --- | --- |
| `pnpm --dir backend test` | 17 passed |
| `pnpm --dir backend test:phase3` | 35 passed on local PostgreSQL 17.7 and AWS Emulator. Initial mock admission compatibility failure fixed by retaining the existing mock SQL entry point. |
| `pnpm --dir backend test:phase2` and `test:integration` | 2 and 1 passed respectively |
| `pnpm --dir backend test:lambda` and `scripts/local test` | 2 bundle checks and signed local emulator harness passed |
| `scripts/local migrate` | Successfully applied 0013 to the marked local database |
| Backend lint, typecheck, format, build and Drizzle check | All exited 0 |
| `git diff --check`, `bash -n`, documentation link checks | Passed. All 19 Bash examples in the API guide parsed. |

Updated the API developer guide and Phase 4 plan with the verified flow. Deployed Worker settings, dev/cloud performance and account quotas, commercial pricing and phase-level independent review remain open. Automated tests used mock AI.

### 2026-12-10 — Phase 4 dev preparation and independent re-review

Prepared the dev-only opt-in on the existing two Lambda bundles, including Worker-only SSM selection of one approved paid job, real queue and S3 clients, and the paused-redispatch recovery path. Added the operator handoff for the designated Sydney dev account. No live AWS access, Neon change or additional paid provider request occurred. The operator confirmed the Google console cap and put the separate PostgreSQL monthly cap on hold.

The independent reviewer reported no critical or high findings. Addressed the medium findings for no-call provider exposure, immediate throttling refund, global budget rollover serialization, missing adapter and native recovery tests, and maintenance metrics. Fixed the operator handoff for first deployment, account checks and admin bootstrap. Independent re-review found the repository blockers resolved. The [Phase 4 review record](docs/plans/phase-4-gemini-tts.md#independent-review-and-disposition) records the full disposition.

`pnpm --dir backend test` passed 22 cases. `test:phase3` passed 39, `test:phase2` passed 2, `test:integration` passed 1, and `test:lambda` passed both bundle smoke tests. `scripts/local migrate` applied 0014 to marked PostgreSQL and `scripts/local test` passed. The 8 CDK assertions and default and dev-preview no-lookup synth passed with credentials disabled. Lint, typecheck, formatting, build, Drizzle, OpenAPI generation and diff checks passed. Live quota, hosted Cognito/SQS/S3 and Worker metrics and alerts remain open.

The operator later approved USD 10 per UTC month as the default deployed dev PostgreSQL cap. Added the default and limit-only update steps to the operator handoff. Verified the SQL in a temporary PostgreSQL table. The initial USD 10 row was created, and an update to USD 12 preserved 499 committed and 151,552 reserved micro-USD. `git diff --check` passed. Activation and paid acceptance remain pending. No deployed database or AWS setting was changed.

### 2026-12-10 — Immutable original generation inputs

Added nullable `jobs.original_input` and its erase-together constraint in Drizzle and migration 0015. Admission saves the first validated script and style before normalization, the selected voice and model, and the effective generation options. For Gemini the token bound comes from the admitted rate card. For mock it is the generated duration. The Worker and HMAC continue to use canonical input. The admission guard rejects rewrites or restoration of original input. Verified purge clears both input columns, preserving financial and digest evidence and respecting retained assets.

`scripts/local migrate` applied 0015 on the marked PostgreSQL 17.7 database. The pre-existing completed Gemini emulator job still has a null original snapshot. `pnpm --dir backend test` passed 22 tests and `test:phase3` passed 40. Phase 2, PostgreSQL baseline and Lambda smoke checks passed 2, 1 and 2 cases, respectively. The signed gateway and emulator harness, backend lint, typecheck, format, build, Drizzle check, OpenAPI drift and 19 Bash documentation syntax checks passed. No paid Gemini request or deployed service change occurred.

### 2026-12-10 — Phase 4 repository closeout

The independent reviewer inspected the approved original-input change and USD 10 cap handoff and found no new repository blocker. The final run passed 22 unit, 40 PostgreSQL/emulator, 2 Lambda bundle and 8 CDK tests. The signed emulator harness and strict no-lookup synthesis of the default and explicit Sydney preview templates passed. Added exact admission and readback steps to the operator handoff. All six handoff Bash blocks parsed. Rehearsed the read-only API, PostgreSQL and signed WAV checks on the existing emulator job. The checkout has no remaining local Phase 4 blocker. Live quotas, deployed smoke and monitoring evidence remain open. No AWS or hosted database access and no new Gemini call occurred.

### 2026-12-10 — Phase 4 Sydney read-only preflight

The operator authorized read-only Sydney inventory. STS verified account `371861911846`. Scoped CloudFormation, Lambda, SQS, Scheduler, SSM and tag checks established that the expected dev footprint and bootstrap are absent. Neon metadata mapped the repository endpoint to the sole branch, the default branch named `production`. No database SQL, cloud mutation, or provider request ran. Added the findings and the isolated dev branch prerequisite to the operator handoff. The first deployment step stays pending while the operator creates or designates the dev branch.

The operator created `phase4-sydney-dev` (`br-dawn-moon-bkbq8opn`). Read-only Neon branch and compute metadata verified the non-default schema-only branch and its Sydney endpoint. A catalog SELECT on that branch's `neondb` confirmed PostgreSQL 18.7 with an empty public catalog, no Drizzle journal and no runtime role. Recorded the expiry and the pending pooled connection check. Inspected the pinned CDK bootstrap template offline with credentials disabled. No mutation ran. The next operator step is the Sydney toolkit bootstrap.

The operator's first toolkit creation failed because an STS session ARN was supplied as the CloudFormation execution policy. Read-only checks in the Sydney dev account confirmed `ROLLBACK_COMPLETE` with termination protection, no bootstrap version or app stack, and an empty retained staging bucket. IAM confirmed that the operator role has the attachable AWS-managed AdministratorAccess policy and listed no customer-managed policies. Updated the bootstrap policy guard and documented recovery for the failed toolkit and its exact retained bucket. Verified the recovery script's read-only guards and Bash syntax. No agent-side AWS changes or Gemini calls occurred.

The operator recovered the toolkit and bootstrapped with the explicit AWS-managed AdministratorAccess policy. Read-only AWS checks confirmed `CREATE_COMPLETE`, termination protection and bootstrap version 34. The application stack remained absent. Synthesized the baseline offline for the verified account and checked two Lambdas, two disabled mappings, the disabled schedule and the false SSM flag. Recorded the exact baseline deployment and verification steps, including one customer-managed KMS key and 18 alarms in the template. No agent-side deployment, database change or provider call occurred.

The first baseline deployment failed in Sydney because Lambda rejected Worker memory above 512 MB. Readback confirmed the application stack rolled back, both Functions were removed, and an empty private asset bucket and policy were retained. The toolkit remains healthy. The account reported 400 concurrent executions, which does not alter the per-function memory error. Added a CDK memory override for an explicit 512 MB dev baseline only. It rejects preview, scheduled smoke and production. The 1,024 MB default stays in place. All 9 CDK tests, typecheck, lint and strict offline synthesis of the 512 MB Sydney baseline passed. Documented the guarded failed-stack cleanup and retry for the operator. No live changes or paid requests ran in this session.

### 2026-12-10 — Phase 4 Sydney baseline deployed and verified

The operator explicitly authorized Codex to deploy the Sydney baseline and separately approved removal of the exact failed application stack record. Verified account `371861911846`, region `ap-southeast-2`, toolkit `CREATE_COMPLETE` with termination protection and bootstrap version 34. Guarded deletion of the failed `ROLLBACK_COMPLETE` stack reached `DELETE_COMPLETE`. Readback confirmed the retained bucket `filmassets-dev-assets9a31d427-xycy9buomnvy` and its private policy survived.

Strict offline `pnpm --dir infra synth --output /tmp/film-assets-dev-baseline.wIxlPQOh` and all 9 compiled CDK assertions passed. Verified the assembly's account, region and disabled controls. Reviewed the live CDK template diff, retained the broadening prompt, and deployed only `FilmAssets-dev` from that assembly. The CDK deployment exited 0 and the new stack reached `CREATE_COMPLETE`.

Live readback exited 0. It confirmed the 256 MB API and 512 MB Worker are active, both generation flags are false, both SQS mappings are disabled, the maintenance schedule is disabled, and SSM contains only the false generation control for dev. The runtime KMS key is enabled and both the old and new bucket policies are private. All four public-access blocks are set on the new bucket. The [handoff](docs/phase-4-dev-handoff.md#verified-sydney-baseline) records the live API and active bucket. Health returned HTTP 200 with `{"status":"ok"}`, and a tokenless request to `/v1/me` returned HTTP 401. No paid Gemini request or Neon mutation occurred. Dev DB setup and preview eligibility remain open.

### 2026-12-10 — Phase 4 Sydney database and runtime configuration verified

The operator explicitly approved Neon migrations and Sydney dev parameter setup. Preflight confirmed the isolated schema-only branch `br-dawn-moon-bkbq8opn` and its Sydney read-write compute, empty public tables, PostgreSQL 18.7, the existing healthy AWS stack, and disabled generation, event mappings and schedule. Used the official Neon CLI to obtain the direct dev owner URL privately, then ran the repository's Drizzle migrator. The 16 journal hashes and timestamps matched the local files through 0015. The current UTC budget row shows 10,000,000 micro-USD limit, zero committed and zero reserved.

An initial attempt to create the runtime login with a SCRAM verifier failed and rolled back. Created the role through a direct SQL session with only the repository grants, and set its active password through Neon's managed reset. Verified pooled login, scoped admission grants, and absence of admin membership, schema creation and cap update privileges. An initial CLI write of SecureString input through stdin failed before any parameter was created. The installed AWS SDK then wrote all three SecureStrings from memory and verified each decrypted value and key metadata. No secret values were printed.

The application pool connected from the stored URL and returned the approved cap, zero jobs and a disabled Gemini provider. The digest keyring matched version 1 format. Hosted health returned HTTP 200. The two SQS mappings, Scheduler and AWS paid flag remained disabled. No paid provider request occurred. The [handoff](docs/phase-4-dev-handoff.md#verified-dev-database-and-runtime-configuration) records evidence and a safe metadata check. The 1,024 MB Worker deployment, Lambda principal access, Cognito, hosted smoke and final review remain open.

### 2026-12-10 — Sydney preview memory probe blocked

The operator approved the memory-only probe and preview deployment conditional on acceptance of 1,024 MB. Rechecked the Sydney account, active 512 MB Worker, disabled triggers and paid flag. The revision-guarded `aws lambda update-function-configuration --function-name film-assets-dev-worker --memory-size 1024` exited 254 with `ValidationException` and a maximum of 512 MB. The account reported 400 concurrent Lambda executions. Post-probe checks exited 0 and confirmed the original Worker revision remains active at 512 MB, the stack is `CREATE_COMPLETE`, both mappings and the schedule are disabled, the SSM paid flag is false, and `/health` returns HTTP 200.

The preview was gated on the failed memory check. No hosted call, new deployment, or database mutation occurred. Inspected the background terminals, stopped the stalled offline mock AWS CLI skeleton test and verified its session exited. The local API log stream and existing API, loopback, AWS Emulator and PostgreSQL containers stayed running.

### 2026-12-10 — 512 MB Sydney preview validated locally

The operator approved validating a 512 MB Sydney dev preview. Allowed the explicit 512 MB override with the existing dev preview flag, preserving the 1,024 MB default and rejecting 512 MB for production or the maintenance-only wiring smoke. Strict offline synthesis confirmed the intended account and region, two Lambdas, preview mappings and schedule, and both paid controls disabled. A local template comparison confirmed no resource removals and identical S3, Cognito user pool, SQS and KMS definitions.

The bundled Worker processed a mocked Gemini response under the 12-second preview policy at the native WAV byte limit of 6,022,144. Local PostgreSQL and the AWS Emulator verified the three-credit settlement and byte-identical original. The isolated Vitest run reported 241,140 KiB maximum RSS and 2.82 seconds elapsed with the test harness. The measured host RSS includes fixture generation and is separate from a hosted Lambda REPORT. All 10 CDK assertions, 22 backend unit tests, 41 Phase 3 integration tests, two bundle checks, type checks, and targeted lint passed. Updated the spec and the [preview handoff](docs/phase-4-dev-handoff.md#deploy-the-preview-with-the-paid-flag-off). The live baseline received no changes and no paid request was made.

### 2026-12-10 — Sydney 512 MB preview deployed with paid generation off

The operator approved the Sydney dev preview deployment. Verified the account, existing 512 MB baseline, empty queues, 16 Neon migrations, 10,000,000 micro-USD cap, disabled Gemini provider, and paid SSM flag false. Reviewed the live CDK diff, kept the broadening confirmation, and deployed only `FilmAssets-dev` from the previously validated preview assembly. CDK exited 0 and CloudFormation reached `UPDATE_COMPLETE`. The API and private bucket retained their existing names.

Live readback confirmed exactly two active Lambdas, the Worker at 512 MB, both SQS mappings enabled at batch size one with max concurrency two, and the enabled 15-minute schedule. Both Lambda paid flags and the global SSM flag are false, the selected job is disabled, and the three SecureStrings remain at version 1. API health returned HTTP 200 and a tokenless `/v1/me` returned HTTP 401. Cognito issuer metadata and the app client authorization-code flow and scope passed. No SNS alert subscription exists yet.

The scheduled Worker completed Neon PostgreSQL maintenance and the S3 inventory, with zero wallet and budget mismatches and zero jobs sent. CloudWatch REPORT recorded 515.38 ms and 129 MB used out of 512 MB. Neon confirmed inventory completion at 09:26:52 UTC, zero jobs and zero committed Gemini expense. No hosted Gemini request was made. Authenticated API, paid generation memory, alert delivery and final independent review remain open. See [hosted preview evidence](docs/phase-4-dev-handoff.md#verified-hosted-512-mb-preview).

### 2026-12-10 — Sydney browser and alert checks and frontend handoff

The operator authorized a single synthetic Cognito user and SNS confirmation and test alert. Signed in through the real managed login with code flow and PKCE. The scoped access token read the profile and workspace data successfully. The ID token and a foreign organization request returned HTTP 403. A preflight returned HTTP 401 on the JWT-protected ANY route. The first CloudWatch test action failed because the SNS topic denied the alarm publisher.

Added a separate OPTIONS route returning an empty response and scoped the SNS CloudWatch grant to the account and exact stack alarm ARNs. All 10 CDK assertions, 3 bundle tests, strict Sydney synth, lint, formatting and backend typecheck passed. The operator approved the AWS-only deploy. The reviewed update completed successfully. Hosted preflight returned HTTP 204. A real browser used the existing synthetic account's scoped token to fetch the profile with HTTP 200. Unregistered origins received no allow-origin header, and tokenless GET and POST were rejected. CloudWatch logged successful publication to the topic with one confirmed email subscription. Mailbox receipt is pending. Paid generation remained disabled. The final local API regression run passed 22 unit and 2 PostgreSQL integration tests.

Inspected GitHub `main` at `ff0f3c2` in a temporary checkout and preserved all current work. The existing frontend has Cognito mode, and needs the API scope, aligned OAuth callbacks and exact Vercel origin in Cognito and CORS. Read-only integration can start before hosted generation. The frontend model catalog gate keeps Generate off in Cognito mode. The operator will push to GitHub for Vercel deployment. No Git push or Vercel deployment occurred. The [handoff](docs/phase-4-dev-handoff.md#frontend-integration-handoff) records configuration. Gemini project quotas and the hosted paid request remain pending.

### 2026-12-10 — Phase 5 email sign-in and read-only workspace

The operator approved staged frontend integration and confirmed mailbox receipt of the Sydney SNS test alert. The checkout already contained the frontend from `ff0f3c2`. Reused its OIDC client and API adapter. The browser requests the API scope, returns through `/auth/callback`, restores or refreshes the tab session, handles bare API 401s and uses Cognito managed sign-out. Hosted controls disable project creation and mutation, clip deletion and Generate. The hosted API client rejects write methods before sending a request. Existing API and OpenAPI contracts stayed aligned.

Node 26.14.0 and pnpm 11.25.0 ran `pnpm install --frozen-lockfile`, `pnpm lint`, `pnpm format:check`, `pnpm typecheck`, `pnpm openapi` with a clean generated schema diff, and `pnpm build` in Cognito fixture and mock mode. Final commands exited 0. Next’s CLI type-checking mode had a local `--showConfig` parsing failure. Using the existing TypeScript 5 compiler API resolved it with build-time type checking enabled.

`node scripts/auth-smoke.mjs` exited 0 using local Chromium, intercepted Cognito endpoints and a separate loopback API. It checked the signed-out gate, callback state rejection, PKCE code exchange, six scoped workspace reads, reload, refresh and failed refresh, a bare 401, logout, disabled writes, and accepted and denied browser CORS. A separate Chromium mock-build smoke exited 0 after checking the default session, logout, seeded-user picker and no workspace network traffic.

The [operator handoff](docs/frontend-auth-handoff.md) records public Vercel variables, the generated URL classification, exact callback/logout/CORS values relative to the stable domain, rollback, and hosted acceptance. The assigned stable alias, real Vercel sign-in and API/S3 CORS still need live acceptance. No live AWS API access, AWS mutation, paid Gemini request, commit, push or Vercel deployment occurred in this milestone. Full Phase 5 work and review remain open.

### 2026-12-10 — Frontend API coverage follow-up

Audited all 28 OpenAPI operations against Express, the UI adapter and reachable call sites. Documented hosted reads, existing gated mappings, API routes without a UI caller and unsupported mock-only features. Made two narrow fixes. Project loading now follows the API until its last cursor. The balance badge and credit formatting preserve full integer precision. The hosted write guard and disabled Generate stay in place.

`pnpm lint`, `pnpm format:check`, the smoke script format check, `pnpm typecheck`, and both Cognito fixture and mock `pnpm build` runs exited 0. The expanded `node scripts/auth-smoke.mjs` exited 0 and verified page eleven of projects, job and asset cursors, job detail, the unfiled asset filter, a byte-identical WAV download without an API bearer header on the file request, exact large credit display, and the earlier auth and CORS scenarios. Hosted AWS/Vercel and real S3 remained outside this audit.

### 2026-12-10 — Sydney deployment closeout and paid Gemini handoff

Consolidated the deployed AWS, Neon, Cognito and SNS evidence with the frontend auth and API audit. Recorded the existing independent repository re-review and the evidence needed for the final deployed review. The operator requested paid Gemini enablement. The supported next step is one selected Sydney dev job. Project-specific tier and quotas and the hosted call ceiling remain pending. The recorded December full-model exposure is 151,552 micro-USD at published Standard rates. USD 0.16 is proposed for the single hosted smoke, separate from the approved USD 10 UTC monthly cap.

Corrected the operator runbook to enable an existing disabled Gemini provider row without clearing a pause reason. Documented account, API and disabled-flag preflight, one selected job, the activation order, required settlement and WAV evidence, and rollback of both SSM controls and the database provider control. Local verification passed `git diff --check`, Bash syntax on 20 fenced examples and a stubbed AWS activation exercise that rejects the wrong account and selects the job before enabling and dispatching. The revised SQL was reviewed against the existing local fixture and was not executed on a database. No live calls, mutations or deployments ran. Paid enablement and final deployed review remain open.

### 2026-12-10 — Production paid request at USD 0.015

The operator supplied a 15,000 micro-USD per-call ceiling, described the provider project as free tier with credits, and requested AWS production. CDK rejects the dev preview for production, the runtime permits paid selection only in dev, and the December Standard full-model bound of 151,552 micro-USD exceeds the requested ceiling. The handoff records the decision and supersedes the earlier proposed ceiling for the current request. No AWS, Neon or Gemini calls or runtime changes occurred.

The combined local Vitest run passed 41 of 43 tests. CP-02 and CP-03 failed on the existing Gemini payload assertions for the `response_format` object and `speech_metadata` annotation. The focused rerun of three ceiling cases and the separate three-case dev-preview suite both exited 0. The payload assertions remain open for review before production acceptance. `git diff --check` passed.

### 2026-12-10 — Accepted dev Gemini ceiling and production deployment guide

Interpreted the operator's acceptance as the exact December Standard-rate bound of 151,552 micro-USD for one selected Sydney dev job. Updated the activation command with that ceiling and recorded the rate-card expiry. The operator reported a free-tier project with credits. The actual project tier and model quotas still need confirmation in AI Studio before live dispatch. The selected-job activation remains an operator AWS and Neon action. No live changes or paid calls ran.

Compared the two failing Gemini assertions with Google's REST speech-generation contract. The adapter already sent a structured audio WAV response format and a typed style annotation on the text input. Corrected those assertions and verified all 43 cases in the targeted provider and preview suites. Targeted ESLint and Prettier checks and `pnpm --dir backend typecheck` exited 0.

Added the production baseline guide in `infra/README.md`. It uses a separate explicit Sydney target, the `filmprod` qualifier, reviewed assembly deployment, production database and SSM setup, Vercel/Cognito acceptance, and rollback. Ten CDK assertions and strict offline production synth passed. Direct template inspection confirmed 256 MB API and 1,024 MB Worker, two disabled mappings, disabled Scheduler and paid flag, no preview selector, exact HTTPS callback and termination protection. Bash syntax passed for 23 fenced examples. Production paid activation still needs a reviewed production runtime path after deployed dev acceptance.

### 2026-12-10 — Read-only production handoff

Created [PRODUCTION_HANDOFF.md](PRODUCTION_HANDOFF.md) and updated the existing checklist and next action. Local source showed that onboarding omits the existing nullable email column and never enriches existing identities. Recorded server-side verified UserInfo, issuer/subject backfill and runtime grant considerations, production Neon isolation and rollback, and dev-only production blockers. Reconciled the two corrected Gemini assertions with the prior 43-test passing rerun. The working tree at `e2cfc41` is a local checkpoint candidate after diff review. No commit, cloud readback, deployment, live mutation, provider submission, test suite or subagent ran.

### 2026-12-10 — Verified email and production baseline rehearsal

Starting from clean `3a0b20c`, implemented best-effort server-side Cognito UserInfo on authenticated profile reads, with scope, subject and verified email checks, bounded network time, and a parameterized NULL-only write using the restricted role. Existing non-NULL values are retained. The grant, compatible OpenAPI response, generated type and Account display were updated. Documented operator grant order, production migration/rollback and staged activation in the production handoff and infra README.

Backend lint, typecheck, build, six focused UserInfo tests, three Phase 2 PostgreSQL cases and three Lambda bundle tests exited 0. Frontend lint, typecheck, formatting, Cognito fixture build and browser smoke exited 0. Backend and frontend OpenAPI generation exited 0. Infra lint, typecheck, format, ten CDK assertions and strict no-lookup production synth exited 0. Fresh PostgreSQL 17.7 rehearsal applied and rechecked all 16 migration hashes, no synthetic customer data and the least-privilege column grant. No cloud access, deployment, paid calls or release activation occurred. The hosted email proof and paid dev acceptance remain pending.

### 2026-12-10 — Profile contract recheck

Regenerated OpenAPI and the frontend types. The manual commented email line disappeared and the optional nullable email field matched the source contract. Reviewed the Cognito resolver, guarded write, column grants, frontend fallback and API-only CDK wiring. Backend lint/typecheck, six UserInfo tests, three local PostgreSQL integration cases, ten CDK assertions, and frontend lint/typecheck/format/build passed. Hosted verification remains pending.

### 2026-12-10 — Sydney dev email rollout prepared

After operator approval of the email milestone, synthesized the 512 MB Sydney dev preview offline to `/tmp/film-assets-dev-profile-email`. Compared the template to the last recorded browser/alert deployment assembly. Only the API Lambda code asset, corresponding asset metadata and the managed Cognito domain environment variable changed. Both operator shell blocks passed Bash syntax checks. The milestone plan records the Neon grant, AWS target, live diff and drift check, browser/DB acceptance and rollback. Hosted grant, deploy and acceptance remain operator steps under R5. No remote changes ran.

### 2026-12-10 — Sydney dev email rollout accepted

Under the operator's explicit R5 exception, verified the non-default Neon dev branch and localhost AWS allowlists. Granted only `UPDATE(email)` on its users table, checked column privileges, and deployed the reviewed API-only CDK diff to `FilmAssets-dev`. CDK and health passed. With separate approval, reset only the existing synthetic Cognito account's password and ran managed email/password PKCE, browser CORS and authenticated workspace reads. Profile 200 returned the verified address, the repeat response kept stable identity IDs, and Neon readback confirmed NULL became populated for that same user. ID token and cross-tenant access returned 403. Paid flag false and job selector disabled. Vercel acceptance and paid smoke remain open.

### 2026-12-10 — Localhost dev Gemini browser admission

The operator reported bootstrapping their dev admin and granting 50 credits. Frontend inspection found Cognito mode blocked all writes and Speak had no real catalog model. Added a localhost-only, opt-in Gemini/Kore preset that uses server quotes, an explicit maximum credit reservation confirmation, idempotent admission, and the existing job watcher. The UI surfaces the job UUID for the approved Worker selector flow. Other mutations remain blocked. The selected-job gate and paid controls were left in place. No live settings changed or provider call ran.

Frontend lint, typecheck, formatting and both Cognito preview-enabled and default builds passed. The preview Chromium fixture on localhost:4102 passed a server quote, confirmed admission with the expected request and idempotency key, and the existing workspace checks. The walkthrough is in the frontend handoff.

### 2026-12-10 — Live diagnosis of dev model unavailability

Verified the running localhost:3000 application serves the opt-in preview and displays Gemini/Kore in a fresh Chromium session. With operator approval, a read-only query on the isolated Sydney dev Neon branch found zero enabled Gemini TTS pricing rules, no active rate card, no Gemini provider-control row, and a December budget limit of 10,000,000 micro-USD. The frontend now reports unavailable pricing and disabled or paused provider separately. Frontend lint and typecheck passed. The local browser fixture exercised unavailable pricing and a subsequent quote. No live writes or provider calls ran.

### 2026-12-10 — Sydney Gemini dev pricing and browser quote

The operator approved the reviewed Gemini pricing policy and authorized installation on the isolated Sydney Neon dev branch. Installed one v1 rule and enabled Gemini admission with no pause reason in one transaction. December Standard rates and preview limits matched the handoff. Readback confirmed the USD 10 budget, zero committed and reserved provider expense, zero unknown attempts, zero wallet and budget mismatches, and the existing 50-credit grant with zero credits reserved. The operator saw “About 2 credits” on the signed-in localhost browser. The estimates preflight returned 204. AWS global paid flag and selected job remained false and disabled. The runbook separates already-completed setup from the operator's one-job activation, verified readback and rollback. No Gemini request, production change or commercial pricing decision occurred.

### 2026-12-10 UTC — One hosted Sydney dev Gemini job

The operator supplied job `73d8651c-3641-443f-ab6d-e1ba0c4374b9`, approved the one-job R5 exception at 151,552 micro-USD and confirmed quota for one request. Verified ACCEPTED with zero attempts, three reserved credits, budget headroom, and eligibility before deadline. The first AWS guard stopped at a stale selector with the global flag off. Confirmed the stale UUID was absent from Neon. Replaced only that selector and sent one SQS message under the approved activation. The job completed with one attempt and a single three-credit settlement. Wallet readback was 47 available, zero held. Provider usage metered 553 micro-USD, with expenditure headroom released and zero reserved.

Downloaded the private WAV and manifest for the exact attempt. Size and SHA-256 matched PostgreSQL and the WAV decoded as 2.420 seconds of 24 kHz mono PCM16. The Worker REPORT correlated by completion time recorded 3,832.49 ms and 132 of 512 MB. The displayed queue counts were zero and the Scheduler remained enabled. Paid SSM readback was false/disabled. Dev admission was left enabled. Billing reconciliation, operator browser playback and independent deployed review remain pending. No production or Vercel change occurred.

### 2026-12-11 — Hosted smoke documentation reconciliation

Reconciled the production checkpoint, Sydney deployment runbook, frontend handoff, Phase 4 and Phase 5 plans and canonical checklist with the verified one-job execution. Preserved the authorization limit, job evidence, guard restoration and rollback workflow. Documented the confirmation styling and differentiated quote errors. The checklist distinguishes verified private WAV integrity from pending operator playback. The phase remains open for deployed review and hosted Vercel acceptance remains separate. No live access, application changes, commit or deployment occurred in this documentation pass.

### 2026-12-11 — Signed-in WAV download confirmed

The operator confirmed that the generated Sydney dev WAV downloaded successfully from the frontend. Recorded the result in the handoffs and marked the download check complete. In-browser playback and hosted Vercel acceptance remain separate. No live calls or application changes ran for this update.

### 2026-12-11 — Signed-in WAV playback and local handoff baseline

`git status --short` and `git log -1 --oneline` exited 0. Local HEAD was `bd074b9 phase 5 checkpoint-1 local frontend testing done tts generated` with existing edits in the production, project and session handoffs and four Sydney/frontend docs. Preserved those edits. The operator confirmed audible playback and successful download of asset `e0737a8f-df16-4f60-b5b1-1dfae83952d6` from signed-in localhost for completed job `73d8651c-3641-443f-ab6d-e1ba0c4374b9`.

Checked frontend origin-derived callback and logout against the hosted allowlist instructions. The assigned stable Vercel origin and its served revision still need confirmation. Inspected the retained synthetic production CDK assembly and the local 16-entry Drizzle journal. The prior migration rehearsal stands. Live target, quota, grants, Cognito and release artifact verification remain open. The R7 review remains pending provider tier, quota and late-cost evidence. The operator deferred finalized Gemini pricing and billing. No live service calls, application changes, deployment, commit or push ran.

### 2026-12-11 — Frontend asset lifecycle and MP3

From local HEAD `bd074b9`, added archive/unarchive, project trash, clip rename and trash, and paginated project and clip recycle-bin listing/restoration using existing API contracts. Archived projects retain readable clips and stay out of the generation picker. The recycle bin shows the server's cleanup deadline. Local and mock modes expose the write actions and a lazy browser-worker MP3 download. No storage, credit, provider, contract, migration or deployment changes ran.

Node 26 `next build`, `eslint`, `next typegen`, `tsc --noEmit` and `git diff --check` exited 0. Brave headless passed the mock lifecycle and WAV/MP3 downloads and exercised project actions against the real local API. FFprobe and FFmpeg verified decodable 128 kbps output at 16 and 24 kHz. `vitest run --no-file-parallelism tests/phase2/foundation.test.ts tests/integration/worker/verified-purge.int.test.ts` passed 10 tests. `vitest run tests/phase3/dispatch.test.ts -t 'automatic project purge'` passed the selected scheduled Worker and S3 emulator case. `vitest run tests/unit/api/recycle-bin.test.ts` exited 1 with 30 passing and five failures in the existing SQL mock (RB-01, RB-02, RB-17, RB-45, RB-60). Backend files were unchanged. Hosted acceptance, physical mobile and cross-browser MP3 checks, and encoder distribution review remain open. See [milestone evidence](docs/plans/frontend-asset-lifecycle.md#local-evidence).

### 2026-12-11 — Second authorized Sydney dev job

On 2026-12-11 the operator approved a separate one-time R5 exception and confirmed quota for one request. Sydney dev job `63053e01-9cbb-4cdc-b91b-0eadf06f7acc` completed after one SQS wake-up and one attempt, with a ceiling of 151,552 micro-USD. It settled 3 credits, leaving 44 available and zero held. The application metered 589 micro-USD. PostgreSQL recorded asset `9ccb3b8e-5dbe-4e85-9cb4-00e5ed9172bf` at 2.590 seconds and 132,080 bytes. SSM readback verified that the global paid flag was false and the selector disabled. Google billing and playback for this second clip remain unverified. The read-only Neon preflight confirmed the job, reservation, pricing, provider control and budget headroom. AWS STS, stack and SSM readback matched the dev target. No deployment or database configuration change ran.

### 2026-12-11 — Second Sydney dev clip playback and download

The operator confirmed successful playback and WAV download for asset `9ccb3b8e-5dbe-4e85-9cb4-00e5ed9172bf` from completed job `63053e01-9cbb-4cdc-b91b-0eadf06f7acc`. Recorded the result in the handoffs and project checklist. No live checks or changes ran for this update.

### 2026-12-11 — Sydney localhost library and MP3 preview

The operator approved separate local opt-ins for project and clip actions and browser MP3 export. Added exact-origin and Sydney dev API gates, a method/path allowlist for library writes, and matching controls in Audio clips and Speak. Removed the disabled New project placeholder from read-only views. Set both flags in the ignored frontend environment and started the app on localhost:3000.

Frontend ESLint and TypeScript checks exited 0. Headless Chromium with Sydney requests intercepted passed project creation, clip rename and MP3 download. The existing Cognito fixture passed OAuth, reads, WAV download and read-only method assertions on a non-preview origin with both flags set. `git diff --check` passed. Live project and clip changes are pending operator browser acceptance. No live AWS calls or deployment ran.

### 2026-12-11 — Speak MP3 and production library handoff

The operator verified the Sydney localhost library in the frontend and database. Added MP3 beside WAV for completed takes in Speak and reused the same download button in Audio clips, including progress, one in-flight conversion per tab and a WAV fallback message. The localhost dev preview continues to use the existing two independent opt-ins.

Frontend ESLint, Next production build, TypeScript and whitespace checks exited 0. The headless Chromium mock smoke passed MP3 downloads from both screens and reran the clip and project lifecycle checks. FFprobe reported MP3 at 128,000 bit/s for the Speak export. Updated the frontend and production handoffs and the lifecycle plan. The production rollout checklist covers stable-origin auth and CORS, owner and tenant checks, scheduled purge ahead of enabling trash, MP3 release checks, and rollback. This update ran locally with synthetic data. No production deployment, cloud mutation, commit or push occurred.

### 2026-12-11 — Speak clip rename and recycle-bin actions

Completed takes in Speak and active assets in Audio clips now share the same Clip actions menu and confirmation dialog. Rename refreshes the title and trash removes the take from the active list. The Audio clips recycle bin can restore it. The existing library preview and organization authorization apply. Frontend ESLint, Next production build, TypeScript and `git diff --check` passed. The headless mock smoke passed renaming and trashing from Speak, restoration through Audio clips, and display of the restored title in Speak. It also reran the existing MP3 and project lifecycle checks. No cloud access or deployment ran.

### 2026-12-11 — Oldest Speak take menu

The oldest take's downward-opening menu extended past the scrolling Takes list. The last card now opens its menu upward. The local Next build, `git diff --check` and headless Chromium smoke passed, including the newest and oldest take menus and rename, trash and restore of the oldest take. No deployment ran.

### 2026-12-11 — Duration-based dialogue plan approval

Recorded the operator's billing clarifications in BILLING_PROTOCOL.md, the duration-based implementation plan, PROJECT_CONTEXT.md and ADR 0004. Chose the Gemini model-specific countTokens path for spoken text, subject to exact-model support, credential isolation, quota and latency evidence. Proposed configurable defaults of 24 turns, 12 calls and a 60-minute continuation deadline. Kept a separate 540-second measured final WAV bound and no universal 120-second provider WAV limit. Recorded required independent read-only review and re-review after each milestone. Public provider and AWS docs reviewed. No code, migration, AWS configuration, provider call, or deployment ran. `git diff --check` passed.

### 2026-12-11 — Gemini TTS non-inference token probe

The operator approved configurable defaults of 24 turns, 12 provider calls and a 60-minute continuation deadline. Used the configured local credential for exact-model metadata and synthetic countTokens calls. Metadata advertised counting and the 8,192/16,384 model limits. Seventeen successful token-count requests took 144–332 ms. English repeat, punctuation, Hindi, Telugu, Japanese and French normalization results are recorded in the plan. Native Interactions envelopes returned 400, and supported GenerateContent speech metadata variants all returned the text-only total of 12. Full-payload token verification is incomplete. Documented cache reuse, rate limits and admission failure paths. No generation, AWS access, configuration mutation, deployment or implementation ran.

### 2026-12-11 — Duration-based dialogue local implementation checkpoint

Baseline `4ae577c` verified with `git status --short` and `git log -1 --oneline`. Preserved the worktree. Updated the billing protocol, ADR and plan with the approved 8,192-token input exposure model and removal of the 6,963-token full-payload guard. Independent reviews cleared the ordered planner, quote and admission, organization-scoped token counts, and fenced provider accounting.

Migration `0019` and the Worker injection cover continuation wakes, DLQ and audited late provider costs. The focused dialogue file passed 19 PostgreSQL tests. The Phase 3 directory and selected dialogue and Gemini units passed 76 tests after Lambda bundling. Backend typecheck and targeted ESLint passed. Independent 2B review was requested. Worker execution, verified WAV assembly and local end-to-end acceptance remain open. No live configuration, paid audio, deployment, commit or push ran.

The 2B reviewer flagged DLQ refunds and audit, recovery starvation, paused dispatch, runtime actor impersonation and gaps in the tests. Fixed these locally and requested independent re-review. The bundled regression rerun passed 79 tests including 22 dialogue PostgreSQL cases. Typecheck, targeted lint and whitespace checks passed. The runtime role cannot execute late-cost reconciliation.

Independent re-review cleared 2B after one-row recovery fairness and owner-only audit receipt insertion fixes. The final local regression again passed 79 tests. Started the adapter and WAV slice with mocked Gemini transport, ordered capped calls, preserved metering for unusable output, and exact native PCM bounds. The 38 focused unit and loopback tests passed, plus typecheck, targeted lint and whitespace checks. Adapter review is pending. No deployed handler is wired to it.

The adapter reviewer found loss of valid usage on malformed output and a missing per-call remaining-frame bound. Fixed both. All 39 targeted tests passed on rerun, alongside typecheck, lint and whitespace checks. Independent re-review cleared both findings. Resume with fenced Worker checkpoints, WAV assembly, and final credit settlement.

### 2026-12-11 — Dialogue Worker storage, recovery and settlement

Worked on branch `feat/dialogue-worker-finalize` from `origin/main` `0ce8635`. The operator confirmed several decisions:

- Speech uses multiple calls of at most two speakers each, joined into one WAV. The two-speaker limit was checked against the Gemini speech generation documentation.
- No corrupt-output handling.
- After a crash, storage is checked first: a missing segment is refunded at once, a present segment resumes the job.
- The executor is wired locally only.

Added migration `0021` with fenced output claim, missing-segment refund and verified settlement. Added the Worker executor, a deterministic mock provider, a local-only handler flag, and segment-aware purge and inventory.

Independent review flagged a window measured from the continuation deadline and a cap that a long lease could overrun. Fixed both: the window is now anchored to the lease, and the configuration requires the lease to fit inside one window.

Final local runs passed:

- 780 unit tests
- 73 Phase 2 and Phase 3 PostgreSQL tests, including 29 dialogue cases
- Lambda bundling, typecheck, lint, Prettier and Drizzle checks

Run one file at a time, the integration suite passed 191 of 192. The one failure needs the root-compose PostgreSQL on port 55432. A parallel run interferes through shared provider and budget rows.

Release gates before Sydney dev-preview:

- DLQ refund without a storage check
- S3 timeout and assembly memory
- IAM 403 for missing keys
- Inventory SQL on real PostgreSQL

These are recorded in the plan. No AWS access, paid provider call, deployment or push ran.

### 2026-12-11 — Local dialogue completion for frontend testing

Operator decisions:
- Real Gemini TTS runs only for jobs started with Generate in the local frontend. Tests use the mock provider.
- Token counting uses countTokens with a conservative fallback.
- The final WAV is streamed on the server.
- The local database was reset.

Implemented, using parallel sub-agents with tests written alongside each function:
- Streamed, checksummed final WAV upload with streamed readback.
- Migration `0022`, which defers DLQ refunds while stored output can still be checked.
- Local API dialogue wiring with fallback counting and a first wake from admission.
- `seed-dialogue` and `worker [--gemini]` commands.
- Frontend local dialogue support.

Voice names and descriptions were checked against Google's speech-generation page. An independent review found no blockers. Its three minor fixes were applied with new tests.

Final checks passed:
- Backend unit 922, PostgreSQL 77, integration 191 of 192 (the port-55432 prerequisite).
- Frontend 43 tests, lint, typecheck and both builds. Infra 10 of 10 and offline synth. No OpenAPI drift.
- End-to-end local jobs settled 101 and 120 credits from measured frames with zero invariant mismatches.

The local database was reset afterwards, and the local user has 20,000 granted credits. No AWS access, paid Gemini call, deployment or push ran.

### 2026-12-11 — Dialogue billing hardening (critical jobs)

Operator scope: critical jobs only. Alerts (§5) and the load test (§2) were deferred and autoplay dropped. Nothing is deployed; Claude never deploys.

Implemented by three parallel sub-agents, with tests written alongside the code:
- Job admission refuses approximate counts with 503 before any hold, and holds use real counts only (BILLING_PROTOCOL.md §6).
- Three settlement crash-point tests on PostgreSQL.
- A migration rehearsal from 0020 with v1 data, through 0022 and the grants.

The independent re-review found no blocker. Its minor fixes were applied, with a new test for the rehearsal database sweep.

Checks passed:
- Backend unit 929, phase 2 and 3 PostgreSQL 85, integration 191 of 192 (port 55432 prerequisite).
- Lambda 3 of 3, plus typecheck, lint, Prettier and Drizzle.

PR #4 had already been merged by the repository owner, so this work is on the new branch `feat/dialogue-billing-hardening` off the updated `main`. Committed locally; no push, AWS access or paid Gemini call ran.

### 2026-12-11 — Sydney dev-preview readiness audit

Reviewed the root and `docs/` project guidance, release contracts and prior test evidence against `d058fb7`. The initial working tree was clean. `git ls-remote origin refs/heads/main` returned `b06fe64`, and `git diff --exit-code origin/main HEAD` passed. Local `main` is three commits ahead with an identical file tree. Reviewed the current API, Worker, storage, migrations, frontend feature gates and CDK configuration. Changed only the progress records and dialogue plan in this session.

- Node 26.14.0 and pnpm 11.25.0. `pnpm --dir <package> format:check`, `lint` and `typecheck` exited 0 for backend, frontend and infra. Backend and infra `build` and frontend builds with the configured, explicit local and synthetic Cognito environments exited 0.
- `pnpm --dir backend test` passed 939/939 and `test:lambda` passed 4/4 after permitting loopback sockets and suppressing the host Bash startup banner. `test:phase2` passed 3/3 and `test:phase3 --no-file-parallelism` passed 82/82, including the populated `0020` to `0022` rehearsal.
- `test:integration --no-file-parallelism` against the shared local database initially passed 179/192. Its journal stopped at `0017` and earlier fixtures remained. In a scratch checkout pointed at a fresh throwaway PostgreSQL database, applied `0000` to `0015`, then advanced the journal from 16 to 23 entries and applied the runtime grants. Direct `node node_modules/vitest/vitest.mjs run tests/integration --no-file-parallelism` passed 192/192. The scratch database was removed. `scripts/local test` exited 0 against the existing emulator stack and bundled fixtures.
- `pnpm --dir frontend test` passed all five test files. `pnpm --dir infra test` passed 10/10. Strict `pnpm --dir infra synth` passed for explicit 512 MB dev-preview and for the read-only production baseline using synthetic accounts. Backend and frontend `openapi` regeneration produced no tracked diff. `pnpm --dir backend exec drizzle-kit check` exited 0.
- `scripts/local test-arm64` exited 1 with `ERR_MODULE_NOT_FOUND` for `/backend/local/gateway.mjs`. The same cached image and QEMU invocation passed 4/4 with the gateway and `jose` mounted. The standard entry point still needs a fix.

The current AWS API and Worker wire dialogue for local execution only. Dev-preview v1 maintenance relies on `dialogue_calls` and `tts_token_counts` even with paid generation off. The Sydney handoff last recorded migration `0015` and branch expiry 2026-12-17 07:08 UTC. Before publishing the Worker, verify the actual branch and journal, rehearse with representative dev data and apply the reviewed additive migrations and runtime grants. Deployed dialogue wiring, bounded S3 recovery and resource measurements, provider quota and output-cap evidence, and the authorized canary and independent deployed review remain open. Hosted Vercel OAuth, API and direct-WAV acceptance remains a separate milestone. No live AWS or Neon access, paid Gemini calls, deployments, commits or pushes ran.


### 2026-12-11 — Sydney dev-preview implementation and independent review

- Scope from `d058fb7`: prepare the Sydney dev upgrade and paid dialogue canary. Split the local gateway CORS test from the ARM64 Lambda suite. The local socket test still runs in the native suite.
- Phase 4 runtime: the API opens v2 quote/admission for a selected Sydney development organization using a separate encrypted CountTokens credential. The Worker uses the existing exact-job selector, 300,000 micro-USD per-canary ceiling and global switch. The conservative preview price floors each planned call at the full model output window. Paused processing can still recover stored output. The Worker rechecks the immutable rate expiry, UTC budget window, job deadlines and execution token after SSM reads, leaving one provider timeout of headroom.
- Frontend: a Sydney-only opt-in enables the v2 editor, voice picker and adapter. The explicit HTTPS development origin can use library and MP3 opt-ins. A signed-in Chromium fixture selected Puck for a second speaker and sent ordered Kore/Puck v2 dialogue, receiving HTTP 202 from the fixture.
- Local evidence: backend unit 946, Phase 2 PostgreSQL 3, Phase 3 PostgreSQL/emulator 84, integration 192 using a temporary seeded database, native Lambda 4, Lambda ARM64 3 and CDK 10. The phase suites exercise the 0015 to 0022 rehearsal with a synthetic held v1 job and the real restricted-role cutoff query. Frontend test runner passed 6 files. TypeScript, lint, Prettier, OpenAPI regeneration, Drizzle journal validation and strict offline dev/production synth passed. The integration harness initially omitted seed pricing and was corrected and rerun.
- R7 review found a hosted voice-picker gate, the pre-HTTP rate rollover gap, and ambiguous cap-reaching success criteria. Re-review found that the cutoff query read a column outside the runtime role grants. Removed that redundant read, exercised the exact query as `film_runtime` on real PostgreSQL and reran verification. Final re-review cleared the code blockers for the paid-off operator handoff.
- No AWS, production, Vercel, remote Neon or Gemini changes or paid requests ran. Verify the live isolated Neon branch and expiry, rehearse and apply the upgrade, then deploy paid-off. Hosted acceptance still needs project quota and credential evidence, target-role S3 recovery and Worker resource measurements, stable-origin authentication, and one specifically authorized paid canary before deployed review. See [operator handoff](docs/phase-4-dev-handoff.md#sydney-dialogue-preview-upgrade).

### 2026-12-11 — Live Sydney dev database upgrade

The operator authorized migrations on Neon project `rapid-violet-03171066`, branch `phase4-sydney-dev` (`br-dawn-moon-bkbq8opn`), database `neondb`. Neon verified an active read-write endpoint for this non-default branch and expiration at 2026-12-17 07:08:40 UTC. The live journal started at 0015.

The first rehearsal rolled back when Neon declined the owner's `SET ROLE film_runtime`. An independent read confirmed that the journal remained at 16 entries and that the runtime login worked. The revised procedure used the direct TLS owner session to rehearse the Drizzle SQL and grants in one rolled-back transaction against actual dev data. It then repeated the same checks and committed 0016–0022 plus the grants atomically. The post-commit journal matched all 23 local hashes.

Both existing jobs, reservations and assets were preserved, along with five ledger entries, 44 available credits, zero reserved credits, 1,142 micro-USD committed provider expense and zero reserved provider expense. A separate TLS connection through the dev pooler as `film_runtime` confirmed dialogue-call reads, a zero-row token-cache DELETE probe, denied identity-column UPDATE privilege, and zero wallet mismatches, budget mismatches or unknown attempts. No AWS deployment, provider call or production operation ran. The operator can proceed with the [paid-off AWS deploy](docs/phase-4-dev-handoff.md#deploy-the-preview-with-spending-off).

### 2026-12-11 — Sydney AWS dialogue preview deployment

The operator explicitly directed Codex to apply the deployment. Deployed the reviewed working tree on `d058fb7` to `FilmAssets-dev`, account `371861911846`, region `ap-southeast-2`. Strict CDK synthesis under Node 26.14.0 and pnpm 11.25.0 succeeded. The template preserved the existing localhost/Cognito configuration and the 512 MB Worker. The change set updated both Lambda bundles and added the disabled dialogue selector, API-scoped SSM/KMS permissions and the provider-limit alarm on the existing SNS topic. CloudFormation listed conditional changes to three API invocation permissions through the existing API Lambda ARN. The Lambda update itself had no replacement.

CloudFormation executed `sydney-dialogue-preview-AKxz2yU9` and the stack reached `UPDATE_COMPLETE` with a last-update timestamp of 17:10:59 UTC. The deployment smoke passed `GET /health` (200, status ok), tokenless `GET /v1/me` (401), and SSM readback (`live-generation-enabled=false`, `gemini-preview-job=disabled`, `gemini-dialogue-org=disabled`). Hosted authenticated, scheduled Worker and S3 acceptance remain pending. No paid provider calls, Vercel deployments or production changes ran.

### 2026-12-11 — Paid dialogue preflight and production handoff

Read-only Sydney AWS checks confirmed the 15-minute schedule was enabled and recorded a successful `dispatch_maintenance` at 17:11:40 UTC. Its summary had zero credit or provider-budget mismatches, unknown attempts and pending assets or projects. SSM confirmed the three runtime controls remained off and the dedicated CountTokens parameter was absent. Sydney Neon readback found Gemini enabled and unpaused, the December $10 cap with 1,142 micro-USD committed and zero reserved, only the v1 pricing ledger entry, and zero eligible v2 jobs. Google's public December Standard rates and documented model limits support the modeled 151,552 micro-USD single-call exposure. Actual Google project tier and quota remain unverified. Paid dialogue, stable-origin OAuth/S3 and deployed independent review remain open. This preflight made no AWS, Neon, provider or production changes.

The operator subsequently provisioned `/film-assets/dev/secrets/gemini-count-api-key`. Read-only SSM and KMS metadata verified SecureString version 1 and confirmed that its KMS alias resolves to the `FilmAssets-dev` runtime key. Credential validity and quota are pending a live CountTokens check.

### 2026-12-11 — Authorized Sydney single-voice smoke

Neon confirmed that job `72a65730-a61c-44d3-8952-7b0d4c2a7c3d` used the v1 single-voice request and had an active dispatch window. The operator approved that exact job and its 151,552 micro-USD modeled ceiling. Codex set the Sydney Worker selector, temporarily enabled paid execution and sent one SQS wake-up. The job reached `COMPLETED` with one provider attempt and a confirmed metered expense of 581 micro-USD. The four-credit hold settled for four credits, with one `RESERVE` and one `SETTLE`. The 129,680-byte original WAV for asset `7d087ae7-ef26-4d66-b823-2fae781bb2ad` matched the PostgreSQL SHA-256, and its recovery manifest existed in private S3. Readback confirmed the paid flag was reset to `false` and the job selector to `disabled`. Hosted dialogue, browser playback for this asset and Google billing-tier verification remain open.

### 2026-12-12 — Routine paid dialogue in Sydney dev

Deployed the Sydney API, Worker and IAM update and enabled routine dialogue for the existing test organization. The Worker checks the dev-only organization and spend flag before claim and before each provider call. Legacy single-voice approvals remain separate. The dedicated CountTokens credential returned six tokens for a synthetic request in 322 ms. Appended pricing ledger version 2 with the Billing Protocol rate of 500 credits per measured minute, 550 ms per spoken token, 12 turns, 12 planned calls and 60 minutes for continuation. The December Standard provider card keeps the full 16,384-token modeled output window and expires at 00:00 UTC on January 1. The existing UTC monthly application budget is USD 10.

Backend typecheck, 11 focused tests, 10 CDK assertions, strict synth and focused independent review passed. Broader unit execution hit local sandbox socket and shell-startup issues. CloudFormation deployment succeeded, health returned 200, and SSM readback confirmed the routine dialogue flag and test organization with legacy paid generation disabled.

The operator independently confirmed CloudFormation, the SSM values and health. They identified the custom CloudWatch log groups, enabled dialogue, library and MP3 preview flags in the localhost frontend, restarted it and generated a voice clip automatically without per-job approval. Job ID, measured WAV duration, provider usage and credit settlement for that clip were not supplied. Stable-origin browser acceptance and production release remain separate.

### 2026-12-12 — Production baseline preparation

- Verified Sydney dialogue job `14142464-ece2-4071-95b3-ee37f1bf04f9` with read-only Neon and AWS access. One attempt and one READY call. The wallet held 152 credits and settled 116 with exactly one `RESERVE` and one `SETTLE`. Metering recorded 31 input tokens, 348 output tokens and 3,148 micro-USD. The attempt had zero remaining exposure. The December budget showed 4,871 micro-USD committed and zero reserved.
- The private S3 original matched the 668,204-byte database record and SHA-256. The 642-byte recovery manifest exists. ffprobe measured 13.920 seconds of mono PCM at 24 kHz. All four S3 public-access blocks were true. Two Worker REPORTs in the completion window showed 6,337.93 ms at 138 MB and 480.72 ms at 140 MB on the 512 MB Worker. The reports were time-correlated rather than tied to the job by request ID.
- Corrected the dev admission fixture to exercise the persistent flag and org together, and made the local credential-scope fixture independent of Bash startup output. Backend typecheck and all 948 backend unit tests passed. The focused Postgres dialogue integration passed 37 cases and migration rehearsal passed six. `drizzle-kit check` passed. The new guarded runbook command passed a rollback rehearsal, commit and repeat rollback check on an isolated loopback database with all 23 journal hashes.
- Strict production CDK synthesis passed with synthetic account `111122223333` and HTTPS origin `https://workspace.example.com`. Verified termination protection, private S3, the 1,024 MB Worker, disabled queue and Scheduler triggers, and paid generation off. The offline template SHA-256 is `c3136bc838d70ce9ee6c4b4706f26efed544955a7d2c094cb95f3a6386d99a6b`. The archive directory is `/tmp/la-prod-baseline-reviewed`.
- Production target metadata, inspection of the actual Neon journal and restore window, target AWS quota and Cognito isolation, stable-origin browser smoke and production paid runtime remain pending. No production resources were accessed or changed. No new inference ran.

### 2026-12-12 — Hosted dev dialogue for funded organizations

The operator reported that only the previously permitted organization could estimate or generate from the Vercel dev frontend. The API and Worker traced the restriction to the single organization UUID in `gemini-dialogue-org`. The operator approved all eligible signed-in Sydney dev organizations under the existing USD 10 shared provider budget, then explicitly authorized the Sydney deployment and activation.

The gate now accepts `all` as an explicit dev-only scope and continues accepting a single organization UUID. The credit hold, tenant checks, provider budget and Worker execution fence still apply. Focused backend tests passed 14/14 and strict CDK synth passed. The deployed change set updated the two Lambda bundles with only dependent references. The Cognito client, API Gateway CORS configuration and S3 bucket were outside the change set. `FilmAssets-dev` reached `UPDATE_COMPLETE`. API health and HTTP preflight for the hosted estimate origin passed. SSM readback confirmed `gemini-dialogue-org=all` with dialogue enabled and legacy paid execution off. Neon readback confirmed a USD 10 cap, 4,871 micro-USD committed, zero reserved and no provider pause. No paid inference ran in this session. A signed-in browser check with a second funded organization remains open.

### 2026-12-12 — Sydney dev monthly provider cap

On the operator's request, raised the current UTC month application cap in `phase4-sydney-dev` from 10,000,000 to 25,000,000 micro-USD. The locked transaction and post-commit readback both showed 6,661 micro-USD committed and zero reserved. No AWS, Google billing, production or per-job limit changes ran.

### 2026-12-12 — Shared-account production target verification

The operator designated AWS account `371861911846`, Sydney, for both stages, with `film-assets-prod` authenticated by console-based `aws login`. STS confirmed `AccountFullAccessRole`. IAM lists `AdministratorAccess` and no inline policies or permission boundary. The simulation allowed all 15 checked bootstrap and deployment actions with Sydney request context. The initial context-free simulation returned denials for regional actions. No production bootstrap roles exist, so their execution policy and assume-role paths still need readback after bootstrap. The role's account access spans both stages.

AWS reported `FilmAssets-dev` in `UPDATE_COMPLETE`, its toolkit complete with `filmdev` bootstrap version 34, and no production stack, toolkit, bootstrap version or app parameters. The default production Cognito domain had no pool. Lambda account concurrency is 400. Read-only results did not establish whether it now accepts a 1,024 MB standard Lambda after the earlier Sydney 512 MB rejection.

Neon confirmed `production` branch `br-sweet-river-bkwsq52d` in project `rapid-violet-03171066`, Sydney and PostgreSQL 18. Read-only owner TLS checks passed on `neondb` through direct and pooled endpoints. There were zero public tables, no Drizzle journal and no `film_runtime` login. The project reported six hours of history retention.

Strict production CDK synth passed for the real account and requested Vercel origin in `/tmp/la-sydney-prod-371861911846`. The production template SHA-256 is `f60cda746b4169bde10b7b15dcbc3b69ee941ee658c1c024ca10717651e482ce`. The dev and prod templates have disjoint named resources and no cross-stack imports. The production stack has its own generated bucket and log groups, `filmprod` assets and roles, and all paid and queue entry points off. Both local Gemini credential variables are present and distinct. No keys or connection strings were emitted or provisioned. No live resources were changed and no inference ran. The operator must approve the shared Vercel origin cutover before the hosted frontend switches to production.

### 2026-12-12 — Sydney production audio deployment

The operator approved the shared-account deployment, production Neon changes and the Sydney 512 MB Worker configuration from dev. Bootstrapped `FilmAssetsProdToolkit` with qualifier `filmprod`, bootstrap version 34 and the same execution policy as dev. The isolated production branch rehearsal rolled back, then the live transaction committed all 23 Drizzle migrations, restricted runtime grants, dialogue pricing at 500 credits per measured minute and the USD 25 December UTC application budget. Post-commit journal and pooled `film_runtime` TLS checks passed.

Added the production-only audio runtime flag, production-scoped API/Worker admission and paid generation, continuation recovery, library and MP3 frontend opt-ins and production provider alarms. The production 512 MB template uses `all` scope with paid dialogue initially disabled and preserves the legacy dev-only selector. Independent focused review cleared the deployment with spend off and noted the production rate must remain v2-only while legacy submission is disabled. Backend typecheck, 952 backend unit tests, seven frontend test files, frontend typecheck, three package lints, 11 CDK assertions and strict synthesis passed.

Applied the add-only `FilmAssets-prod` change set in Sydney. The 512 MB Worker and stack reached `CREATE_COMPLETE`. Provisioned four production KMS-backed SecureStrings without emitting credentials. Two CLI pipe attempts failed before provisioning database credentials. The SDK path succeeded. Verified API health 200, tokenless API 401, exact hosted CORS, Cognito callback and OAuth scope, private S3 and production Worker maintenance with zero wallet or budget mismatches and zero unknown attempts. Enabled automatic production dialogue for the approved funded-user scope after smoke. Legacy paid generation remains disabled. The dev stack timestamp and outputs matched pre-deployment evidence.

The frontend build passed using the real production public variables. Both queue mappings are enabled with batch size one and maximum concurrency two, and the production schedule is enabled. The SNS email subscription is pending confirmation. No production inference or Vercel cutover ran. [Production frontend variables and handoff](PRODUCTION_HANDOFF.md#live-production-release)

### 2026-12-12 — Voice Design provider accounting fixes

From `82ef355`, the Worker passes missing usage as NULL. Migration `0024` records a confirmed voice separately from its unknown provider cost and retains the call's original budget exposure, including across month rollover. Customer settlement and duplicate-delivery behavior passed with the real runtime role. Known costs from other calls remain committed, and the scheduled diagnostic includes those costs for open and unknown per-item attempts. The migration preserves the `0023` hash and previous evidence.

On Node 26, `vitest run tests/unit` passed 1,335 tests. The six Voice Design PostgreSQL files plus dialogue admission and migration rehearsal passed 112 tests on the disposable instance. The rehearsal verified the upgrade from `0023`, fresh versus upgraded grants, and the Sydney-shaped branch upgrade. Backend typecheck, targeted ESLint, Drizzle check and the Lambda bundle exited 0. Production deployment, remote migration, and paid inference remain pending. [Voice Design go-live](infra/README.md#turn-on-voice-design)

### 2026-12-12 — Production Neon Voice Design upgrade and AWS preparation

Neon metadata confirmed Sydney project `rapid-violet-03171066`, branch `production` / `br-sweet-river-bkwsq52d`, and its direct read/write endpoint. The direct TLS owner transaction verified the exact 23-entry installed journal prefix, rehearsed `0023` and `0024` with the updated grants, and rolled back to 23 entries. The approved apply committed both migrations and verified all 25 hashes and timestamps. The pre-apply restore reference is 2026-12-12 03:17:19 UTC at WAL LSN `0/2353250`. Runtime checks confirmed restricted voice and identity writes, no Neon superuser membership, and access to the intended entry points. An independent `film_runtime` session ran the application diagnostics with zero wallet or budget mismatches, unknown attempts, pending assets, and pending projects.

Strict offline CDK synth and 16 CDK assertions passed. The production assembly is at `/tmp/la-prod-voice-design-0024` with template SHA-256 `3186b9e52d79ebe6f53a5b9c9b5d72f59b390acde8727a5db2bf94b80bef9a35`. Compared with the prior saved production assembly, it adds four alarms, four metric filters and one default-off production parameter, and updates Lambda packages and related production policies. The resource comparison found no removals, modified stack outputs, or dev resource references. API memory is 256 MB and Worker memory is 512 MB. The live AWS diff and change set, price setup, Studio voice import, Vercel rollout, and hosted smoke are pending. [Production update instructions](infra/README.md#update-the-existing-sydney-production-stack)

### 2026-12-12 — Production Voice Design AWS update

The operator approved the AWS deployment and necessary tests. Verified account `371861911846`, Sydney profile `film-assets-prod`, effective `AccountFullAccessRole`, and protected `FilmAssetsProdToolkit` at version 34. The live template matched the expected update. Change set `film-assets-prod-voice-design-0024` contained nine additions and eleven modifications. Six modifications were dynamic references to the API Lambda, Worker Lambda, or Scheduler role. Three existing API Lambda invoke permissions showed conditional replacement from the unchanged Lambda ARN reference. `FilmAssets-prod` reached `UPDATE_COMPLETE`. The dev stack status, update timestamp and outputs matched before and after.

API health returned 200, tokenless profile 401, and preflight for the existing Vercel origin and job request headers 204. Both Lambdas are active, the 512 MB Worker is configured for Voice Design, both queue mappings and Scheduler remain enabled, and the four Voice Design alarms and their filters are created. Production Voice Design admission reads `false`, existing dialogue remains enabled for all eligible organizations, and legacy generation reads `false`. The production Gemini parameter exists as a SecureString.

One production Worker invocation with the Scheduler payload returned `dispatch_maintenance` with zero wallet or budget mismatches and zero unknown attempts. Voice job maintenance, candidate resolution, expiry, purge and notices reported zero failures. Its orphan inventory step returned an error. A read-only probe using the same credential reproduced the adapter's `page_limit`. The documented prompted filter and `page_size`/`page_token` request completed with 32 prompted voices and HTTP 200. Separately, the scheduled Voice Design sender and expiry keep-alive depend on `config/live-generation-enabled`, which is off. Fix both before activating. Pricing setup, Studio import, Vercel rollout, and the paid browser smoke remain pending. [Gemini voice listing reference](https://aistudio.google.com/api-reference/voices/list-voices) · [Activation sequence](infra/README.md#activation-sequence)

### 2026-12-12 — Voice Design production activation fixes

The Gemini adapter now sends the prompted-voice filter and REST pagination fields on every page. Both expired-job recovery and orphan inventory use this adapter. The deployed Voice Design scheduler now uses its own queue sender with legacy generation off. The new-design flag controls accepted-job redispatch. With the flag off or unreadable, reconciliation still wakes eligible jobs and the scheduler processes requested expiry keep-alives for existing voices.

The nine focused Vitest files passed all 150 tests with provider mocks and disposable PostgreSQL. The database regression verified that paused maintenance sends the reconciling job and holds the new design for redispatch after resumption. Typecheck, targeted ESLint, Lambda bundling, 16 CDK assertions, and strict offline synthesis passed. The assembly at `/tmp/la-prod-voice-activation-fixes` has template SHA-256 `acdff748cea9e65882b87b96ed13e4867fba928062fb1944b3e694a333ba34a9`. Its comparison to the deployed release assembly changes only the Worker code asset. The live follow-up deployment and activation smoke are pending. [Production change-set commands](infra/README.md#update-the-existing-sydney-production-stack)

### 2026-12-12 — Production Voice Design enabled

The operator approved the follow-up AWS deployment and activation. The live template diff showed only the 512 MB Worker's code asset change. Change set `film-assets-prod-voice-activation-fixes` modified the Worker and evaluated dependent Scheduler references, with no replacements. `FilmAssets-prod` reached `UPDATE_COMPLETE`. The dev stack status, timestamp and outputs matched the pre-deployment readback. Production API health returned 200, tokenless profile 401, and hosted-origin CORS preflight 204.

Installed and verified the launch price in production Neon with the 25-entry migration journal. The restricted runtime role read back 1,200 credits per created variant, three variants per job, and a USD 25 UTC monthly application budget. Reopened only the lease from the failed Gemini inventory scan once the new Worker was active. The deployed Worker successfully listed 32 prompted voices with zero orphans reported and zero failures in the expiry keep-alive step. It reported zero wallet mismatches, budget mismatches and unknown attempts.

Set `/film-assets/prod/config/voice-design-enabled` to `true` and read it back as version 2. Dialogue remained enabled for all eligible organizations and legacy generation remained off. Studio voice import, Vercel build verification and the funded browser smoke remain pending. Activation verification used no paid inference. [Activation sequence](infra/README.md#activation-sequence)

### 2026-12-12 — Hosted Voice Design Keep

The operator confirmed the Vercel build, successful generation, and a one-variant preview charged at 1,200 credits. Keep showed the frontend's `NOT_SUPPORTED` message because its Cognito write guard allowed estimates, jobs and certain asset and project writes while omitting the organization voice routes. The request was blocked before the backend. The frontend now forwards supported organization voice actions on the same hosted origins that can generate Voice Design. The backend continues to validate organization membership, voice permissions and lifecycle.

All nine frontend test files, targeted ESLint, and a Next.js build with production public settings passed. The production regression restored a synthetic Cognito session, picked a candidate and forwarded its saved voice ID in a Speak estimate. It also verified that an unsupported method and an unconfigured origin remain blocked. The corrected build needs the operator's Vercel redeploy. Retry Keep on the existing variant and use the saved voice in Speak for the remaining hosted smoke. Studio voice import remains separate.

### 2026-12-12 — Direct admin dashboard

Added the independent `/admins` page with the existing Cognito session and platform-role checks. The OAuth callback recognizes the admin return path after sign-in. The customer workspace has no admin navigation link. The new admin-only API routes list personal workspaces with exact email and ID lookup and read the provider budget, recent jobs, audit activity, configured prices, and provider state. Existing audited endpoints handle grants and account access. The frontend retains the grant idempotency key through a retry or reload in the same tab. OpenAPI and its generated frontend types were updated.

Node 26 verification passed 44 admin API unit cases, one disposable-runtime PostgreSQL dashboard case, ten frontend test files, backend typecheck, targeted lint, Lambda bundling and a production Next.js build. A local Chromium smoke confirmed direct entry, non-admin denial before data was shown, an admin's mock credit grant and updated balance, and the absence of an admin link on Speak. This work is local. Hosted deployment and the production Cognito flow remain pending. [Admin dashboard plan](docs/plans/phase-5-admin-dashboard.md)

### 2026-12-12 — Sydney production admin API update

The operator approved the production API deployment. Verified account `371861911846`, Sydney, the `film-assets-prod` login as `AccountFullAccessRole`, and the existing protected `FilmAssetsProdToolkit`. Strict CDK synthesis and the live template comparison showed only the API Lambda package and its asset metadata changed. Change set `film-assets-prod-admin-api` also evaluated existing API gateway resources that depend on the API Lambda ARN. CloudFormation reached `UPDATE_COMPLETE` at 10:08:26 UTC. Live template readback matched the reviewed assembly.

Health returned 200. The unauthenticated profile and both new admin reads returned 401. Vercel-origin preflights for credit grants and account updates returned 204 with the required methods and headers. The 256 MB API was active, and the production Worker revision, rollout flags, and dev stack matched their baselines. No migration or live admin mutation was needed for verification. The Vercel release and a signed-in `/admins` smoke remain pending. [Admin dashboard plan](docs/plans/phase-5-admin-dashboard.md)

### 2026-12-12 — Admin credit grant discoverability

The operator confirmed the Vercel dashboard release and reported no visible credit granting functionality. The existing form appeared under the directory after selecting **Manage**. Each workspace row now has a **Grant credits** action and a separate **Manage access** action. The grant dialog identifies the recipient and shows the current balance, then collects credits and an audit reason. Confirmation, receipt, idempotency and balance refresh still use the existing admin API.

All ten frontend test files, targeted lint and a production Next.js build passed. A Chromium smoke clicked the direct action on desktop and mobile, cancelled once, granted 500 mock credits, verified the receipt and refreshed balance, and checked that non-admins do not see the action. This is a frontend update for the next Vercel release.

### 2026-12-12 — Production frontend hostname cutover

The operator authorized AWS configuration for `https://media-gen-store.vercel.app` and retained ownership of the Vercel cutover. CDK accepts the previous frontend origin during transition. All 17 CDK assertions and strict offline synthesis passed. The live template comparison changed only Cognito callback and logout lists and HTTP API and S3 CORS. Change set `film-assets-prod-media-gen-store` evaluated the S3 ARN dependencies without replacements. `FilmAssets-prod` reached `UPDATE_COMPLETE` at 10:43:06 UTC.

Verified both origins in live Cognito, API Gateway and S3. Both Cognito authorization and sign-out redirect probes passed without authenticating. Both request origins returned API preflight 204 and S3 preflight 200. API health stayed 200, and dev stack outputs, timestamp and production rollout flags matched baseline. The operator's Vercel Production environment rebuild and signed-in browser smoke remain pending. [Production frontend inputs](PRODUCTION_HANDOFF.md#live-production-release)

### 2026-12-12 — Production Voice Design create timeouts

Read-only production Neon and approved AWS checks found two completed designs followed by five failed jobs. All five released their credit reservations. The first failure submitted at 10:00:22 UTC, before the admin API update at 10:08:26 UTC and the hostname cutover at 10:43:06 UTC. The live Worker revision dates to 09:25:55 UTC, before the successful designs, and its CloudFormation resource matches the activation assembly. Four calls across three jobs became unknown about 60 seconds after submission. Another call returned `INVALID_ARGUMENT`, and another unknown outcome was recorded after about 15 seconds. CloudWatch recorded only the generic unknown outcome for the older calls.

Raised the Gemini create limit from 60 to 100 seconds and the pre-create reserve from 75 to 125 seconds. An ambiguous result with insufficient time for lookup is recorded for scheduled reconciliation. Failure events now include the adapter's reason or HTTP status and code. The focused Vitest run passed 113 unit tests, and six Voice Design Worker tests passed on disposable PostgreSQL. Typecheck, targeted ESLint, Prettier, Lambda bundling, 17 CDK assertions and strict offline synthesis passed. The assembly at `/tmp/la-prod-voice-design-timeout` changes only `Worker11F36D0F.Properties.Code` relative to the verified live template. Template SHA-256 is `952350d535473f61e9b6447b40d394e2c42c48b1848c51be127720e299b809fc`. Worker deployment and a fresh funded hosted smoke are pending. [Operator rollout](infra/README.md#roll-out-the-voice-design-timeout-fix)

### 2026-12-12 — Production Voice Design timeout fix deployed

At the operator's request, applied change set `film-assets-prod-voice-design-timeout` in account `371861911846`, Sydney. The change set contained one resource modification with no replacement. CloudFormation changed the Worker code S3 key and its asset metadata, and reached `UPDATE_COMPLETE` at 12:04:47 UTC. The live template matches the reviewed assembly. Production Worker revision `d54c891e-dcbc-4aaf-aca6-33becfeac3a9` is active at 512 MB with a 150-second Lambda timeout. The dev stack status, update timestamp and outputs matched before and after. A fresh funded Voice Design job and its credit settlement remain to be verified. [Rollout and rollback](infra/README.md#roll-out-the-voice-design-timeout-fix)

### 2026-12-12 — Production Voice Design after the timeout rollout

Jobs `135155fd-8d8e-4d1f-8803-aaac83fa7afb` and `72ff8c60-e858-4c20-af38-da12f130828c` ran after the update. The new Worker logs report `reason: "server"` on both creates at 12:08:53 and 12:16:22 UTC. The Gemini adapter assigns that reason to HTTP 5xx responses. The latter request matched the normalized input and model of an earlier successful production job. At 12:23:37 UTC, scheduled recovery closed both jobs with `PROVIDER_CALL_LOST`. Neon confirmed zero outputs, zero credits held, and a 1,200-credit release per job. The exact HTTP status and cause of the upstream responses remain unverified.

The operator's direct HTTP/1.1 create request to `gemini-3.8-flash-tts` returned HTTP 200, a stored voice and a preview. Time to first byte was 58.21 seconds and total time was 58.45 seconds. The direct request used a diagnostic prompt. Whether it used the production Google project was unconfirmed. Read-only Neon verification at 12:30:27 UTC found only the two failed production designs since the rollout, with no credits charged or reserved.

### 2026-12-12 — Production Voice Design credential verification

The operator confirmed the direct create used the production Google project. The live `film-assets-prod-worker` is active with SSM prefix `/film-assets/prod` and Voice Design routing enabled. The production Voice Design flag reads `true`, version 2. The Worker adapter reads `/film-assets/prod/secrets/gemini-api-key`, a SecureString at version 1. A read-only Gemini voice list using the stored production key returned HTTP 200 with 36 prompted voices and found the operator's diagnostic voice. The post-rollout recovery outcomes also show the Worker completed its lookups using that credential. This check did not submit a paid create, read the separate CountTokens key, or change configuration.

### 2026-12-12 — Voice Design production request comparison

Another hosted job, `37db759a-c217-451d-acce-47dba0127430`, failed with `PROVIDER_CALL_LOST` and zero credits held at 12:38:37 UTC. Its input differed from the direct diagnostic. The first hosted failures predate the frontend hostname cutover. The affected jobs passed API admission, and the Worker made server-to-server requests without a browser Origin header.

The operator approved one direct paid comparison. The workspace ran the production Node adapter with the stored production key, the same diagnostic prompt and the Worker's tagged display-name format. Gemini returned a voice and a preview in 56.16 seconds. This created one provider-side diagnostic voice outside the app without debiting an app workspace. The new logging patch preserves the upstream 5xx HTTP status in Worker events while keeping response bodies out of those events. It preserves existing recovery and settlement behavior. The four focused suites passed all 99 tests. Typecheck, targeted ESLint, Prettier, Lambda bundling and strict CDK synthesis passed. The assembly at `/tmp/la-prod-voice-design-upstream-status` changes only the Worker code asset relative to the prior production template.

The operator approved the logging deployment. Change set `film-assets-prod-voice-design-upstream-status` modified the Worker code asset and its CloudFormation metadata, with zero replacements. Production reached `UPDATE_COMPLETE` at 12:49:10 UTC, and Worker revision `2172d465-903b-4c00-bfae-6ce315a20d86` was active at 512 MB and 150 seconds. The production template matched the reviewed assembly and the dev stack readback matched its prior state. The operator agreed to submit a single hosted comparison with the same diagnostic prompt.

Production job `7fc4ccfc-3dbb-4fd2-a52e-eb4834857e25` completed at 12:53:10 UTC, 46.60 seconds after admission. Neon verified one published voice output, one preview reference, and exactly one 1,200-credit settlement with the reservation cleared. The job used the same Gemini model with a different description from the direct probe. The probe and the successful hosted job confirm the create path is currently working. The exact status of the earlier upstream errors remains unknown.

### 2026-12-12 — Gemini 503 on a hosted Voice Design request

Production job `66043c65-c68f-4243-97ab-5d2ec17b1892` submitted one `gemini-3.8-flash-tts` create for `hi-IN` at 12:56:36 UTC. The new Worker logs captured Gemini HTTP 503 at 12:57:36 UTC, about 60 seconds after submission. This response arrived within the Worker's 100-second create window. The 13:02 UTC database check showed the call outcome was unknown, the three-minute lease had expired, no output was published, and 1,200 credits remained reserved for scheduled recovery. The locale counts showed two prior `hi-IN` failures and three successes and three failures for `en-US`; they do not establish a locale cause. The operator requested read-only investigation and automatic settlement. [Gemini error reference](https://aistudio.google.com/docs/api-errors)

### 2026-12-12 — Mobile service access

The production workspace and catalog gates use the configured origin, Cognito session and organization eligibility on all browsers. A Chromium mobile emulation loaded the hosted Voice Design page and reached the Cognito login form. Local touch checks reproduced horizontal overflow in Voice Design and account settings at 320 pixels. They also found unnamed links when mobile styles hid the service labels.

The frontend patch keeps narrow grids within the viewport, wraps the design controls, adds labeled mobile navigation, and calls playback within the tap handler when audio is already loaded. It shows a retry instruction if a browser blocks the first playback attempt. Chromium touch emulation passed Speak generation, Voice Design generation, preview playback after a simulated activation block, keeping a voice, and WAV and MP3 downloads with mock generation. Speak, Voice Design, Voices, Audio clips and account settings fit 320-, 390- and 412-pixel viewports. All ten frontend test files, targeted lint and formatting, and the Next.js build with production public configuration passed. The operator's Vercel deployment and signed-in verification on physical mobile browsers remain pending.

### 2026-12-12 — Restore production Speak admission after Gemini pause

The operator reported `PROVIDER_UNAVAILABLE` on `/speak` and requested restoration. Read-only production Neon inspection found Gemini disabled with `PROVIDER_CREDENTIAL_ERROR` at `2026-12-12 13:11:01.177984+00`. TTS job `8694b3bf-d592-4a04-ad44-ab8610a2b669` failed with that internal error while Voice Design jobs completed nearby. The TTS adapter classifies HTTP 401 and 403 as credential errors and the provider pause blocks subsequent admission.

Using the stored production SSM key in memory, a Gemini voice list returned HTTP 200 and an empty, non-generating interactions POST returned HTTP 400 requesting a model or agent. These checks establish current key acceptance but do not verify authorized inference for the selected model or explain the earlier rejection. No paid generation was submitted. The attempted CloudWatch credential filter returned no events.

Restored the production Gemini control with a conditional update matching the observed pause reason and full timestamp. RETURNING verified `enabled=true` with null pause fields. The first conditional update matched no rows because the tool's date serialization truncated timestamp microseconds. Re-read the timestamp as text and matched it exactly. No deployment was required. A funded speech generation remains unverified, and a new 401 or 403 will pause the provider again under the existing policy.

### 2026-12-12 — Production Speak root cause: Google billing restriction

From `eb41fee`, preserved the pre-existing uncommitted admission-restoration entry above. The operator approved scoped read-only AWS/production Neon investigation and then non-generating Gemini metadata checks. The latest Speak job `81142c11-450b-4689-831b-44003232cf25` failed at 13:51:35 UTC with `PROVIDER_CREDENTIAL_ERROR` and released its entire 42-credit hold. Gemini paused again at `2026-12-12 13:51:35.608264+00`. The previous failure used prebuilt Kore; this one used an admission-authorized designed voice. Earlier prebuilt and designed-voice jobs completed. The Worker is active at deployed revision `2172d465-903b-4c00-bfae-6ce315a20d86`, 512 MB / 150 seconds. CloudWatch recorded ProviderAuthError and maintenance reported zero wallet/budget mismatches and unknown attempts. The unchanged production generation key (SSM version 1, installed 05:55 UTC) returned HTTP 200 for the exact model and selected voice metadata; this did not establish inference permission.

The operator separately approved each of two fixed synthetic Kore diagnostic requests at a conservative ceiling of USD 0.151552 each, with a 250-output-token request cap, 20-second timeout and no retries. Both returned HTTP 403, in 308 ms and 275 ms. The first diagnostic parser only recognized Google's RPC error schema and captured status alone. Corrected it for Interactions `error.code` before requesting separate approval for the second attempt. The second returned `permission_denied` with the redacted explanation that the billing account has a payment or verification issue. This establishes the current provider-side inference blocker. The original historical 403 bodies were discarded and cannot be reconstructed. No audio or app job was created and no customer credits were debited by the probes. Google invoice evidence was not checked.

Fixed the local observability defect in `tts.ts`, new `tts-diagnostics.ts` and deployed v2 Worker wiring: read at most 64 KiB of an error body, report fixed allowlisted HTTP status/code/reason with job/attempt/call identity, recognize `BILLING_ACCOUNT_ISSUE` from the observed message, and omit raw provider messages, input, URLs and secrets. Observer failures and error-body timeouts cannot change a received credential rejection into UNKNOWN or cause a retry. Existing refund, persistent provider pause, exposure and settlement behavior are unchanged. The optional reporter is supported by both TTS adapters; legacy v1 paid submission remains disabled and its deployed caller has no reporter.

Final verification used Node 26.14.0: `pnpm --dir backend test` passed 1,349 tests across 104 files, including 20 Gemini adapter tests; backend `typecheck`, `lint`, `build` and `bundle:lambda` exited 0. Initial checks also passed under the shell's Node 22 default before rerunning on Node 26. `pnpm --dir infra test` passed all 17 CDK assertions. Credential-disabled strict offline production synthesis exited 0. Its template differs from the read-only live snapshot only in Worker11F36D0F Code and asset metadata; outputs match. Assembly `/tmp/la-prod-speak-diagnostics`, template SHA-256 `8c13461bb65fcdefd010a356dce37eb12b2e9675aa2bd8eab4b8a2efe97cdc0d`. Financial/schema integration suites were not rerun because no database logic or contracts changed. Independent read-only bugfix review is pending; this is not a full Phase 4 closeout.

Independent read-only review inspected the requirements, source, assertions and handoff and found no blocking defects. The reviewer independently passed all 20 adapter tests on Node 26. Its initial sandboxed loopback tests hit EPERM; the approved escalated rerun exited 0. Final targeted Prettier and `git diff --check` passed.

No production writes, AWS mutations, deployments, commits or pushes ran in this session. Production Gemini remains paused. The operator must resolve the production Google project's private billing/payment/verification alert, then separately authorize one inference check and the app provider resume. The [repair plan and operator handoff](docs/plans/phase-4-prod-speak-repair.md) contains conditional audited resume SQL, optional diagnostic Worker rollout, readback and rollback. Google's [billing troubleshooting](https://aistudio.google.com/docs/troubleshooting#payment-needed) confirms the observed 403 and explains why successful metadata reads do not prove inference access.

### 2026-12-13 02:24 UTC — Production Gemini admission resumed

The operator reported the Google API issue resolved and explicitly authorized clearing the production pause. On Neon project `rapid-violet-03171066`, branch `br-sweet-river-bkwsq52d`, database `neondb`, one atomic statement matched the prior credential incident at `2026-12-12 13:51:35.608264+00`, resumed Gemini and wrote `PROVIDER_RESUMED` audit row `10`. A separate read confirmed `enabled=true`, both pause fields null and zero new Speak jobs at verification time. Hosted verification awaits a fresh operator-submitted job. The existing diagnostic patch remains local.

### 2026-12-13 — Developer handbook

Added `docs/developer-handbook.md` and linked it from README. Cross-checked commands against package scripts, API routes and schemas, Worker and provider settings, Drizzle, and CDK. The handbook covers isolated development, platform admin and Studio voice actions, production checks and release, audited provider resume, and incident diagnosis across authentication, credits, speech, Voice Design, queues, storage, and cleanup. Verified 49 Markdown links and 20 Bash blocks. Applied all 25 journal migrations to disposable PostgreSQL 17.7 with networking off and ran all documented SQL blocks. The first run caught the asset duration field living in JSON rather than in a table column. The corrected run exited 0 and verified that a mismatched pause timestamp changes nothing, resume and bootstrap each record one audit entry, and replay creates no duplicate entry. No AWS or Neon production command ran for the handbook.

### 2026-12-13 — Production VoiceOrphanFound alarm

The operator approved read-only production CloudWatch and Neon correlation and renewed the AWS login. The 07:08:37 UTC scheduled scan flagged `voice_pzhy4ncy4uos`, `voice_9d2cawtse958`, and `voice_kguxl8k8dke9`. Later scans repeated the same IDs and the 13:23:37 UTC scan added `voice_bzmcqlh2boxd`, whose log name indicates a diagnostic. The first two tagged variants share attempt `106f7f4c-2094-447d-919e-565821ffb864`. The other tags reference `5d25d026-140d-429a-9a8a-3df94a819dc8` and `803b6264-6eca-49d3-b82f-0fe70ee9e4c8`. Production Neon had no matching voices, attempts, or calls. The documented dev branch had no matching attempts and its database had no `voices` relation. Production counters showed four completed Voice Design jobs that UTC day and zero calls in state `UNKNOWN` when checked. CloudWatch still showed `ALARM`. Repeated log events are rediscoveries, and ownership outside the checked databases remains unverified. No provider deletion, production write, or change to the alarm was performed.

The operator authorized the four Gemini metadata reads. All four voices were prompted Gemini 3.8 Flash TTS resources. The names were `Upbeat product explainer 1` (`voice_9d2cawtse958`), `Upbeat product explainer 2` (`voice_pzhy4ncy4uos`), `Late-night radio host 2` (`voice_kguxl8k8dke9`), and `Voice Design diagnostic 1` (`voice_bzmcqlh2boxd`), each with its recorded call tag. Gemini returned no creation field. Expiry minus one year put the initial creation or latest use on December 12 at approximately 06:35:21, 06:35:25, 06:18:30, and 12:45:53 UTC respectively. The latter matched the logged direct adapter comparison. The inferred date did not match the operator's reported December 13 morning curl window. The operator identified the three named voices as test assets and approved deleting them, in addition to separately approving deletion of the diagnostic voice.

Immediately before cleanup, all four IDs were absent from the production voice registry and call references, and all tagged attempt IDs were absent. Verified the exact provider names and prompted type, then deleted only the four approved IDs. Gemini returned HTTP 200 for all four deletions and HTTP 404 for all four subsequent GETs. A fresh provider listing returned 40 prompted voices. All five remaining tagged voices that met the Worker’s age filter matched production Neon, giving zero orphans on the read-only reconciliation. The initial post-cleanup alarm read still showed `ALARM`. Scheduled Worker and natural alarm readback were pending at that check. No application code, database records, or alarm settings were changed.

### 2026-12-13 — Production preflight for `e2f7700`

The operator pulled PR #13 and requested a production rollout with focused verification. `main` and `origin/main` matched at `e2f7700`. Approved read-only Neon inspection matched every installed hash and timestamp through `0024`; only `0025_sfx_music` is pending. The approved AWS preflight verified Sydney account `371861911846`, `FilmAssets-prod` at `UPDATE_COMPLETE`, Gemini dialogue and Voice Design enabled, legacy generation off, and both OpenRouter admission switches absent. The candidate creates those two switches as `false`.

Node 26 backend typecheck, four focused PostgreSQL files (52 tests), 20 CDK assertions, Lambda bundling, and the frontend production build exited 0. Offline strict synth produced `/tmp/la-prod-e2f7700` with template SHA-256 `e745cfc35f5ae59a6f4620191aa16fdb52c42de555b2feac11fc664760adc8a5`. The live comparison showed two Lambda updates, scoped policy changes, four added resources, no removals and matching outputs. No live migration, deployment, paid activation or Git push ran. The [release preflight and exact operator sequence](docs/plans/phase-8-sfx-music.md#production-release-preflight-for-e2f7700) record the remaining steps.

### 2026-12-13 14:34 UTC — `e2f7700` deployed to production

The operator gave one-time authorization to perform this release. Used the reviewed CDK assembly and exact Neon migration. The pre-apply Neon restore reference was 2026-12-13 14:30:52.548 UTC at WAL LSN `0/356E420`. Verified the exact 25-entry journal under the migration lock, applied `0025_sfx_music` and runtime grants in one transaction, and independently verified all 26 hashes and timestamps after commit. A separate `film_runtime` read could query `provider_budgets`, which held zero rows.

Reviewed the four additions and direct Lambda and policy changes. CloudFormation's summary also listed conditional API invoke-permission changes from Lambda references. The detailed property view showed no direct changes to the API permissions, integration, or scheduler. Executed the reviewed change set, and the Sydney stack reached `UPDATE_COMPLETE` at 14:34:53.763 UTC. Both queue mappings read `Enabled`, and the Worker reported a 240-second timeout. API `/health` returned 200, the Speak CORS preflight returned 204, and the public Vercel `/speak` page returned 200. GitHub recorded a successful Vercel deployment for `e2f7700`. The dev stack reported `UPDATE_COMPLETE` with the prior December 12 update timestamp. Readback confirmed Gemini dialogue and Voice Design enabled, legacy generation disabled, and the two OpenRouter admission flags disabled. No paid generation or Git push was needed.

The 14:38:39.768 UTC scheduled Worker log recorded a completed Gemini inventory scan of 40 voices with zero orphans. Maintenance reported zero wallet and budget mismatches, unknown attempts, pending assets and pending projects. The production Gemini database control still read enabled with no active pause. CloudWatch still reported `ALARM` on the first read after the clean scan. The last nonzero metric was from the 13:23 UTC scan before cleanup. The alarm and metric filter were untouched.

### 2026-12-13 — Production Sound Effects and Music activation

The operator requested both services and confirmed commercial use rights and acceptance of provider prompt retention. Production initially had neither an OpenRouter key nor pricing, budget, or provider control rows. Applied the release's pricing script with a USD 30 monthly application budget for 12 months. Verified two enabled rules at 2,200 credits per measured minute with the standard 30- and 45-second holds, an enabled OpenRouter provider control, and zero reserved and committed spend. The service flags stay off pending installation of the production-only key. Sent the operator the private SecureString setup command.

Parameter metadata confirmed version 1 of the production OpenRouter SecureString under the stack's runtime KMS key. Set both production admission flags to `true` and read back version 2 for both. Public `/sfx` and `/music` returned 200. The `AudioGenerationCallFailed` alarm read `OK`. No application code changed and no paid smoke jobs were submitted.

### 2026-12-14 — Settings Activity and Credit history

The operator approved a frontend-only update. Settings links to `/settings/activity` for generation activity and accepts the previous `/settings/jobs` path. The Credits page keeps balance and credit history, with a link to Activity when transactions are unavailable. Demo transactions linked to a job open its existing details dialog. The Settings and Speak tours use the Activity label, and the Settings tour keeps its saved step IDs. Changed `frontend/components/Studio.tsx`, `frontend/components/pages/SettingsPage.tsx`, the Settings and Speak tour content, and the Settings tour test. The ledger feature flag, API, and settlement logic were preserved.

Node 26.14.0 frontend `npm run lint`, `npm run test` (16 files) and `npm run build` with mock auth exited 0. Local Chromium verified the old and new Activity URLs, navigation to Credits, and the job details dialog from both lists. The welcome tour was dismissed to exercise the underlying controls. Hosted verification and live transaction history remain open. No deployment or paid request ran.

### 2026-12-14 — Speak tour for Paste a script

The existing Speak tour opened the import box but skipped the clipboard button. Added a Paste a script chapter in Help that highlights the button first. The next step opens the existing box and explains how to format a script and Replace blocks or Cancel. The tour only previews the form. Updated the Speak tour and its content regression test.

On Node 26.14.0, frontend lint, mock-mode build and all 16 test files passed. Chromium at 1440 and 390 pixels verified the Help chapter, spotlight alignment, import box preview, closing the tour and preserving the draft. Hosted verification remains pending.

### 2026-12-14 — Speak tour steps 13–15

The price step targeted the estimate badge, which is hidden on a blank draft. Retargeted it to Generate speech and revised all three steps to match the button's progress, the estimate and credit hold, and the conditions that pause new submissions. The Generate illustration and its accessible description now identify the coin badge as an estimate. No generation or billing logic changed.

Frontend lint, mock-mode build and all 16 test files passed under Node 26.14.0. The first test run caught the price step exceeding the tour's copy length limit. The shorter copy passed on rerun. Chromium verified steps 13–15 and their spotlights on a blank draft at 1440 pixels and with a mock estimate at 390 pixels. No generation was submitted. Hosted verification remains pending.

### 2026-12-14 — First-visit page tours

The tour overlay previously auto-started the welcome tour only. Studio now passes the current available page's guide to the overlay after sign-in. Welcome still runs first. Unseen page guides open on entry, and completion or dismissal continues to use the existing per-user browser progress. A dismissed tour remains replayable through Help. Settings uses one guide across its tabs and opens at the tab visited. Tour route matching recognizes the home, Settings, and legacy Jobs paths. Automatic startup defers while a tour, Help menu, or native dialog is open.

Node 26.14.0 frontend lint, mock-mode build and all 16 test files passed. Local Chromium confirmed welcome priority, first-visit startup for Speak, Voice Design, Sound Effects, Music, Voices, Audio Clips and Settings, and entry to Settings at Credits. It also verified that navigation between Settings tabs and a reload after dismissal did not restart a guide, and that manual replay still worked. Hosted verification remains pending.

### 2026-12-14 — Guided tour layout and Settings startup

Chromium reproduced unreachable Next buttons on Speak steps 13 and 17 at 740×320, and step 13 at 320×568. The Settings Guides step also highlighted a section entirely below the viewport at 320×568. Moved figures into the scrollable body so the header and navigation stay visible. The overlay measures the current card before positioning its target and clips the spotlight to the visible area. While a target loads, the centered card stays usable. Pending automatic guides retry after Help or a native dialog closes.

Each Settings tab now has independent first-visit progress. Its automatic chapter ends on that tab. The manual Settings tour still spans the tabs and records the chapters shown, so finishing it does not open a second guide. Reset clears saved and in-memory offers. A pre-existing completion of the old shared Settings tour does not suppress the new first-visit chapters.

Node 26.14.0 frontend lint, mock-mode build and all 16 test files passed. Local Chromium clicked through all seven guides, including the four Settings chapters, at 320×568, 740×320 and 1440×900. It confirmed startup after closing Help, the legacy Settings route, replay, reset, and no repeat after a chapter was dismissed or finished. Hosted and physical-device checks remain pending.
