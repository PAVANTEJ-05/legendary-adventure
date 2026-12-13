# Production deployment checklist

**Release goal**  
Every eligible user can sign in, use the workspace and generate Gemini speech automatically when their organization can cover the credit hold. The operator approved a shared Sydney AWS account and Gemini project, with separate application stacks, Cognito pools, Neon branches and provider budget rows. The first release covers the implemented audio MVP, including single-speaker and multi-speaker speech, library lifecycle, WAV playback/download, browser MP3 export, job and balance views, and operator credit grants.

**Current release blocker**  
The production audio release adds its own API admission and dispatch, Worker execution and recovery, lifecycle scheduling, IAM and frontend feature wiring. It uses the approved 512 MB Worker configuration. The Sydney dev preview continues to use its own stack and configuration. Vercel must deploy the production-enabled frontend revision with the production API and Cognito outputs for the hosted workspace to reach the new stack.

Voice Design is part of this release: org-owned Gemini designed voices at 1200 credits per created sample. It stays off until the [Voice Design go-live steps](../infra/README.md#turn-on-voice-design) are complete. Sound effects and Music (OpenRouter Seed Audio 1.5) are part of this release too, off until their go-live steps. Voice replication, payments and team features are deferred under the current MVP scope. [Project specification](../PROJECT_CONTEXT.md)

## 1. Confirm production inputs

Read-only preflight verified the inputs below. Keep credential-bearing database URLs, API keys and tokens out of the release record.

| Area | Verified or supplied | Still open |
| --- | --- | --- |
| AWS Sydney | Account `371861911846`, profile `film-assets-prod`, console-based `aws login`, effective role `AccountFullAccessRole`. `FilmAssetsProdToolkit` uses qualifier `filmprod`, version 34. Dev retains `FilmAssetsDevToolkit` and qualifier `filmdev`. | Confirm the hosted smoke and SNS delivery after the 512 MB production deployment. |
| AWS alerts | Operator supplied the recipient. The offline production template includes the subscription. | Confirm subscription receipt after deployment and designate the alarm and rollback operator. |
| Neon | Project `rapid-violet-03171066`, branch `production` / `br-sweet-river-bkwsq52d`, PostgreSQL 18, Sydney, `neondb`, owner `neondb_owner`. Direct and pooled TLS connection succeeded. No app tables, journal or runtime role. Project history retention reports six hours. | Record a restore point, provision restricted `film_runtime`, run the reviewed migration and verify the pooled runtime login. The exact hosts are in the [Neon runbook](../infra/README.md#prepare-production-neon). |
| Frontend | `https://legendary-adventure-vercel-xuoj.vercel.app` serves dev today and is the requested production origin. The target-specific template uses that origin and its `/auth/callback` path. | Confirm the planned cutover of the existing URL, or provide a separate dev alias to keep a public dev frontend after cutover. Save the current Vercel build and environment for rollback. |
| Cognito | The production template creates a new pool and domain with email/password sign-in. The operator confirmed no users or balances require migration. | Confirm Google sign-in scope. If required, provision the production OAuth callback and secret version. Establish the first production platform admin and grant test credits. |
| Gemini | The operator chose to share the dev Gemini project and credentials. Both generation and CountTokens entries are present and distinct in the local backend environment. | Provision production KMS-backed secret entries, verify the project's billing tier and RPM/TPM/RPD, and monitor shared provider quotas and spend. [Gemini project limits](https://aistudio.google.com/docs/rate-limits) |
| Billing and rollout | The operator requested dev billing parity. Current dev policy is 500 credits per measured minute and a USD 25 UTC monthly application cap. | Seed production's own rate card and budget during the approved rollout. Confirm the canary ceiling and initial grant policy. Separate application caps accrue against the same Gemini project. |

The target-specific offline assembly is `/tmp/la-sydney-prod-371861911846`. Its production Lambda, API, queues, Cognito, KMS alias, SSM and Scheduler names are disjoint from dev. The template uses `filmprod` bootstrap resources, contains no dev stack imports and owns its own generated S3 bucket and log groups. `AccountFullAccessRole` has permissions across the shared account, so enforce the stack and toolkit targets in the command and review the change set. [CDK bootstrap isolation](https://docs.aws.amazon.com/cdk/v2/guide/bootstrapping-customizing.html)

## 2. Prepare and review production feature wiring

- [ ] Pin the reviewed release revision and preserve the currently working dev diff. Create the production CDK assembly and Vercel build from that revision. Record the previous accepted stack assembly and frontend revision where one exists.
- [ ] Add production-scoped quote, admission and SQS dispatch. Authorize scoped Cognito access tokens and active ownership in the requested organization. Admission must require enough available credits for the server-calculated hold. After rollout, qualifying users need no per-user, per-organization or per-job selection.
- [ ] Add production-scoped Worker generation, DLQ handling, continuation, checkpoint recovery and scheduled maintenance using the existing two Lambdas, queues and private S3 bucket. Support pausing new paid requests while already-submitted work remains recoverable.
- [ ] Wire the production Cognito frontend to speech and dialogue, library writes and browser MP3 export at the approved origin. Verify a server-owned model and voice catalog. Confirm the current Speak UI can generate with one speaker or multiple speakers. Keep v1 compatibility for existing clients, jobs and stored assets according to their existing contract.
- [ ] Keep provider and wallet accounting independent. Reserve whole-plan exposure before the first provider call, enforce the shared UTC monthly provider cap under concurrency, settle measured WAV duration at the approved **500 credits per minute**, and release unused holds exactly once. Keep uncertain provider expense reserved until reconciliation. Use the conservative full-window Gemini exposure until the deployed request cap is verified. [Billing protocol](BILLING_PROTOCOL.md)
- [ ] Re-run relevant checks for the promoted revision. Include real PostgreSQL tests for concurrent credit and provider reservations, expiry, duplicate delivery, provider failures and late cost reconciliation. Verify missing S3 checkpoints, maximum supported WAV resource use, and resumed recovery. Run native/ARM64 bundle tests, CDK assertions and strict synthesis, OpenAPI parity, frontend build, and browser smoke. Complete the independent phase review and re-review for any fixes.

## 3. Migrate production Neon and deploy the AWS baseline

- [ ] Match the confirmed Neon host, branch, database and migration owner. Capture a restore point and rehearse the promoted SQL on an isolated schema-only copy or an equivalent production-shaped database. Verify the installed journal is an exact prefix, then apply the pending Drizzle chain through `0024` and the reviewed runtime grants. Expect **25 matching hashes** for the current chain (`0023` adds Voice Design; `0024` adds Sound effects, Music and the OpenRouter budget). Use the direct TLS owner connection for migration and the separate pooled TLS runtime connection for verification. [Neon runbook](../infra/README.md#prepare-production-neon)
- [ ] Verify the runtime role can use the required app tables and functions, can update the verified email column, and cannot update identity columns or administer the database. For an existing environment, reconcile job, asset, credit and provider totals against the pre-migration snapshot. Any real identity migration needs an approved mapping that preserves ownership and balances.
- [ ] Verify the production AWS profile resolves to the intended account. Bootstrap or verify `FilmAssetsProdToolkit` with qualifier `filmprod` and the approved execution role. Synthesize for the actual account and HTTPS origin. Review the CloudFormation change set for IAM and stateful replacements, then deploy `FilmAssets-prod` with paid generation off. [AWS runbook](../infra/README.md#deploy-the-production-baseline)
- [ ] Verify termination protection, API health, private S3 public-access blocks, exact-origin CORS and Cognito callback/logout settings. Confirm alarms and SNS delivery. Keep production runtime secrets in KMS-backed SSM, with separate access for the API tokenizer and Worker generation key. Use only server-side secrets. Point Vercel at the production API and Cognito outputs.
- [ ] Promote Vercel at the shared URL only during the approved cutover. A single build uses one API URL and Cognito client. Have test users sign in to the new production pool after cutover and verify that existing dev AWS resources retain their deployment and data.

For the production frontend, set `NEXT_PUBLIC_AUTH_MODE=cognito`, `NEXT_PUBLIC_AWS_REGION=ap-southeast-2`, `NEXT_PUBLIC_PRODUCTION_WORKSPACE=true`, and `NEXT_PUBLIC_PRODUCTION_ORIGIN` to the approved origin. Set the public API URL and Cognito pool, client and domain from `FilmAssets-prod` outputs, then build the production-enabled frontend revision. Remove the `NEXT_PUBLIC_DEV_*PREVIEW*` variables from that Vercel environment. Leave backend secrets in production SSM.
- [ ] With spending off, verify production Worker recovery and scheduled maintenance before exposing recoverable trash and automatic purge. Verify one healthy maintenance pass, role-scoped S3 access and zero unexplained wallet or provider-budget mismatches.

## 4. Verify the hosted workspace and open paid generation

| Check | Required result |
| --- | --- |
| Account and authorization | Hosted sign-up and verification where enabled, sign-in, reload/refresh, logout and password recovery. Verify Google sign-in if configured. Tokenless, wrong-scope and foreign-organization requests are denied. |
| Workspace and credits | Account, balance and job history load. An operator grant appears once in the correct credit ledger. An inactive account or user with insufficient credits cannot admit a job. |
| Speech | Run the approved production canary under the specified bound. Confirm automatic queue execution without a job selector, one terminal credit settlement or release, metered provider cost and one verified WAV plus its recovery manifest. Once customer rollout is authorized, use a second funded organization to verify it can quote and generate without special configuration. Test single-speaker and ordered multi-speaker input across the hosted and integration checks. |
| Private audio | Signed playback and WAV download work from the stable origin. MP3 export works in the supported browsers. An unrelated organization cannot get a signed URL or access the private object. |
| Library | Create and rename a project, archive and unarchive it, rename and move clips, then trash and restore both project and clip through the workspace. Verify scheduled purge after the approved retention window on eligible test fixtures. |
| Operations | Check API and Worker errors, throttles, SQS/DLQ, maintenance, S3 inventory, provider spend, unknown attempts and wallet invariants. Confirm the operator receives alerts and can pause admission and paid submission. |

- [ ] Install the approved current production rate card and UTC provider budget. Confirm the production Gemini billing tier and quotas and the higher rates that take effect on January 1, 2027 if deploying after the December card expires.
- [ ] Record acceptance and operator approval to open funded production accounts. Enable the production controls, verify their readback, then repeat hosted smoke without using a dev flag, dev organization ID or dev credentials.

## 4a. Turn on Voice Design

- [ ] Apply `0023` and the updated runtime grants. Deploy with `FILM_ASSETS_VOICE_DESIGN_WORKER_ENABLED=true`, and verify that `config/voice-design-enabled` reads `false` and that the generation key is present.
- [ ] Install the launch price with `backend/scripts/voice-design-pricing.sql`, and read back one enabled Gemini rule at 1200 credits with up to 3 variants.
- [ ] Import the Studio (GLOBAL) voices with `import-global-voices.ts`, dry run first. Redeploy the Vercel production frontend from the same revision.
- [ ] Set `/film-assets/prod/config/voice-design-enabled` to `true` and read it back. With a funded test account, run a one-variant design: expect one 1200-credit charge, a playable preview, Keep, and the voice usable in Speak. Confirm that the voice design alarms are quiet.
- [ ] To pause, set the flag to `false`. Existing voices, keep-alive and purge continue. Dev and prod share the Gemini project's voice limit.

[Voice Design go-live](../infra/README.md#turn-on-voice-design)

## 4b. Turn on Sound effects and Music

- [ ] Go or no-go: confirm that the [BytePlus terms](https://docs.byteplus.com/en/docs/legal/docs-terms-of-service) allow commercial use of Seed Audio outputs, and accept that the provider keeps prompts (no zero data retention).
- [ ] Create a prod-only OpenRouter key with a credit limit, separate from dev. Store it as the SecureString `/film-assets/prod/secrets/openrouter-api-key` without echoing it.
- [ ] Apply `0024` and the updated runtime grants. Expect 25 journal rows.
- [ ] Deploy with `FILM_ASSETS_SFX_WORKER_ENABLED=true` and `FILM_ASSETS_BGM_WORKER_ENABLED=true`. Verify that `config/sfx-enabled` and `config/bgm-enabled` read `false`.
- [ ] Run `backend/scripts/sfx-music-pricing.sql` with `-v openrouter_budget_usd=<cap>`. Read back two enabled rules at 2200 credits, holds of 30000 and 45000 ms, the `openrouter` control enabled, and 12 budget months.
- [ ] Redeploy the Vercel production frontend from the same revision.
- [ ] Set `config/sfx-enabled` and `config/bgm-enabled` to `true` and read them back.
- [ ] With a funded test account, run one Sound effects job (at most 1100 credits) and one Music job (at most 1650). Confirm playback, that each charge equals `ceil(measured ms × 2200 / 60000)`, and the cost in the OpenRouter dashboard. Confirm that the `AudioGenerationCallFailed` alarm is quiet.
- [ ] The operator, not Claude, runs the first paid OpenRouter call.
- [ ] To pause, set a flag to `false` (`SERVICE_DISABLED`). Rerun the pricing script yearly so next month's budget row always exists.

[Sound effects and Music go-live](../infra/README.md#turn-on-sound-effects-and-music)

## 5. Roll back if acceptance fails

- [ ] Pause new admission and provider submission. Keep healthy maintenance and recovery available for already-submitted work. If the Worker is unhealthy, pause the affected event source and preserve SQS, DLQ, private objects and financial evidence.
- [ ] Restore the previous accepted CDK assembly and Vercel revision where available. Keep compatible additive migrations and retained data in place. A Neon restore or branch cutover requires reconciliation of newer jobs, wallet entries and S3 objects before resuming writes.
- [ ] Record the source revision, deployed assembly, migration hashes, acceptance evidence and remaining issues. Resume only after the failed check is resolved.

[Production handoff](../PRODUCTION_HANDOFF.md) · [Hosted browser checks](frontend-auth-handoff.md#browser-smoke-after-your-github-push) · [Library and export checks](plans/frontend-asset-lifecycle.md#production-handoff)
