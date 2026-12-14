# AI Film Assets Platform — PROJECT_CONTEXT.md

**Status:** Implementation specification and living project checklist  
**Revision:** 2026-12-09 — optional projects, WAV-only storage and 15-day recycle bin
**Audience:** Codex / coding agents and project developers  
**Repository starting point:** Empty repository (per team confirmation)  
**Current assignment:** Sydney dev email persistence, the one-job Gemini smoke and signed-in WAV playback and download are verified. Deployed Phase 4 review and hosted Vercel read-only acceptance remain open. See the [production handoff](PRODUCTION_HANDOFF.md).
**AWS region:** `ap-southeast-2` — Asia Pacific (Sydney), Australia.

## 0. Instructions for Codex

Read this entire file before implementing. It supersedes earlier architecture, pricing and handoff documents wherever they conflict. Section 3.1 is the approved project/artifact contract and governs all project, storage, output and deletion behavior. Treat user-confirmed decisions as requirements, proposed defaults as configurable, and open decisions as unresolved. Do not silently introduce new infrastructure or invent provider API capabilities or pricing.

- Inspect the actual repository and Git status before making changes. Preserve existing work and check off only verifiably completed tasks in §18.
- Work in small phases, with functional code, migrations, tests and documentation. Implement only the MVP now; later functionality is explicitly deferred. Start with Phase 0/1; do not build the full frontend or later AI services prematurely.
- At the end of each implementation session, update this file's checklist and progress log with files changed, commands run, actual test outcomes, blockers and next tasks. An unchecked item remains unchecked when tests cannot be run or when cloud resources are not provisioned.
- During phase development, the operator personally executes all live AWS changes and deployments. The agent needs explicit approval for any live read-only AWS access. Prepare and verify changes locally and provide the operator with the exact steps, target environment, purpose, expected impact, verification and rollback where applicable. See RULES.md R5.
- Deployments outside AWS, live paid AI calls, destructive migrations and chargeable resource creation require operator authorization. Synthesize IaC without live lookups and use mock providers for automated tests.
- Pin compatible dependencies and commit lockfiles. Use strict TypeScript, explicit types, short transactions, predictable errors and minimal abstractions. Never hardcode secrets, live model rates or account IDs.
- Keep the solution a modular monolith with multiple Lambda entry points. No Kubernetes, Redis, Kafka, dedicated EC2, NAT Gateway, Step Functions or separate microservices unless a measured requirement justifies a documented change.
- If an unresolved decision is needed to continue, use safe disabled/configurable defaults and record the blocker; ask the team before enabling real spending or public production access.

## 1. Product vision, platform features and scope

### 1.1 What are we building?

We are building a **business-oriented AI film asset generation platform**: a web application that brings multiple AI media-generation services into one interface for businesses creating AI films and other film-production workflows. The first version is an **AI audio asset platform**, not an AI video generator, film editor, chatbot, or model-training platform. The final product name is not decided; “AI Film Assets Platform” is the working name.

The platform acts as the application layer between customers and external AI generation providers. Instead of switching between provider dashboards, managing separate API keys, tracking multiple pricing models, or manually organizing downloads, a customer can create, estimate, generate, preview, download and manage audio assets from one workspace using a common credit balance. We operate the provider integrations and account for their actual usage costs. Customers do not need to supply provider API keys in the MVP.

**Core value proposition:** a unified audio generation workspace for film production, with service-level cost estimation before generation, credit-based access, durable asset storage and transparent usage history. This is a generation and asset-management product; the audio can be downloaded for use in the customer's own production workflow. Full timeline editing, mixing and film rendering are outside current scope.

### 1.2 Intended users and account types

| Actor | What they need to accomplish |
|---|---|
| Individual creator | Register, use a personal workspace, generate audio, track credits and download assets. |
| Film-production team / business (later team features) | Work in a team organization with shared credits, assets, voices and generation history; manage membership. |
| Organization owner (team management later) | Manage team membership and see organization usage; switch between personal and team workspaces. |
| Organization member (later) | Generate and access audio within authorized organizations, subject to role and spending limits. |
| Platform administrator | Grant credits manually, manage accounts, configure available services/pricing, inspect provider spending and resolve failures. |

Film creators and production teams are illustrative target personas consistent with the business-oriented product; no narrower customer segment or UI branding has been finalized. Public signup is a confirmed requirement; the first controlled beta is expected to involve 1–2 users. A public account does not automatically receive permission or credits to incur paid provider costs.

### 1.3 Generation services — product catalog

| Service | What the user provides | What the user receives | Provider | Release |
|---|---|---|---|---|
| Text-to-Speech (TTS) | Script/dialogue, compatible voice, optional model-supported speaking instructions | Generated speech audio, e.g. narration, voice-over or character dialogue | Gemini Developer API / Google AI Studio | First mandatory vertical slice |
| Voice Design | Textual description of a desired voice and any provider-required inputs | A reusable custom voice identity, with a preview if supported, that can be selected for compatible TTS | Gemini Developer API | Tentative initial release after TTS; feature-gated |
| Sound Effects (SFX) | Description of an effect, e.g. footsteps or a door closing | Generated sound-effect audio for use in a film scene | OpenRouter (Seed Audio 1.5) | Production release, off until the operator's go-live steps |
| Background Music (BGM) | Description of mood, genre or scene | Generated music clip or track for background scoring | OpenRouter (Seed Audio 1.5) | Production release, off until the operator's go-live steps |

**TTS:** the primary initial feature. Users should be able to enter a script, select an enabled prebuilt voice and model, optionally provide supported delivery/style instructions, obtain a credit estimate, submit the generation, listen to the output and download it. Multi-speaker dialogue is a relevant film use case but must only be exposed where the selected model supports it and integration tests verify the request/output behavior. Languages, output formats, duration limits and controls come from the verified model catalog, not invented frontend options.

**Voice Design:** a distinct service for describing and creating a custom voice, rather than merely selecting a built-in voice. The desired user experience is create, audition if supported, save, select for speech, and delete a voice. Provider voice IDs, ownership, compatible models and expiry must be tracked. Do not promise voice cloning, permanent provider-side voice storage, or unsupported preview features. Voice Design is tentative after the TTS MVP and must not block TTS if provider testing fails.

**SFX and BGM:** part of the production release (operator, 2026-12-12), built on OpenRouter Seed Audio 1.5 at 2200 credits per output minute. [Plan](docs/plans/phase-8-sfx-music.md) SFX serves scene-specific effects and ambience, while BGM serves musical scoring. Both should reuse the same estimator, credit system, job engine, provider abstraction, audio library and admin tooling. Do not display unsupported model controls or enable generation until exact endpoints, pricing, output rights and quality are validated.

Examples above describe intended workflows, not claims that every provider/model currently supports those options. Section 12 defines the provider validation gates.

### 1.4 User-facing features and screens

| Feature / screen | Expected behavior |
|---|---|
| Registration and login | Public email/password and Google sign-in, verification and password recovery via Cognito. |
| Dashboard / service catalog | Show available audio tools, selected organization, credit balance and recent generation activity. Disabled or future services must not submit live jobs. |
| Workspace management | Personal workspace created on first authenticated access. Team workspaces, invitations and workspace switching are deferred; retain team-ready schema. |
| TTS generation | Script editor/input, model/voice selection, supported options, estimate in credits, Generate, status and result player. |
| Voice Design | Feature-gated description input, estimate and creation flow, reusable voice library and voice audition if supported. |
| SFX and BGM pages | Prompt-driven forms with provider-supported options and the shared estimate/result workflow. |
| Generation history | Show submitted jobs, processing state, failures, estimates and final charges; recover status after reload/navigation. |
| Projects and artifact library | Optional private projects and an organization-wide cursor-paginated audio library. One original WAV per successful TTS job with editable title and retained generation settings. Archive projects and recycle projects or assets. No default project, folders, moves or version chains. |
| Credits and usage | Display available/reserved balance, grants, generation reservations, actual charges and releases. No checkout or subscription screen in MVP. |
| Account/settings | Identity/profile and organization-related settings; membership and permissions must be enforced by backend. |
| Administration | Users, organizations, credit grants, pricing/model catalog, generation jobs/failures, provider usage/costs and operational controls; restricted platform-admin access. |

The exact visual design, branding, layout and advanced editor functionality are not confirmed. Use this as a feature inventory and behavioral specification, not a pixel-level UI mandate. The current Codex assignment is infrastructure and backend foundation; build contracts and a mock generation flow before completing the frontend.

### 1.5 Customer journey and platform behavior

1. Customer signs up or logs in using email/password or Google. The application creates or loads their personal organization. Team creation/joining is deferred.
2. Administrator grants credits to the selected organization. Zero initial credits is the proposed safe default; no payment gateway is required at this stage.
3. Customer opens their personal workspace, optionally selects an ACTIVE project and selects an enabled service, initially TTS, enters the required input and chooses supported generation options.
4. The backend calculates a service/model-specific credit estimate using versioned pricing. The UI shows the estimate and available credits before submission.
5. Customer authorizes generation; backend atomically reserves credits, creates a durable organization-scoped job with an optional project with ACCEPTED status, then attempts SQS dispatch after commit. The customer receives a job ID, not the audio immediately.
6. The generation worker calls the external AI provider asynchronously, records attempt and usage data and saves original WAV and verified manifests in private S3 storage.
7. On success the backend settles the actual charge subject to the authorized reservation and returns excess credits. On terminal failure (including an eligible DLQ job), release all reserved credits and show an error. Unknown provider outcomes resolve by the configured deadline; platform expense is tracked separately. See Sections 8–11.
8. The customer sees the final status, previews/downloads the audio, and can return to it in the asset library until explicitly deleting it. Their organization history and credit ledger remain auditable.
9. The administrator monitors provider expenditure, failures, unsettled jobs and pricing, and performs only authorized audited operations.

Illustrative use case: a filmmaker needs dialogue for a scene. The creator opens their personal workspace, enters a line of dialogue, chooses a supported voice, views a quote in credits and generates speech. The resulting audio is available for download into the creator's external film-production workflow. The same process will later serve sound effects and musical cues. A saved custom voice may support consistent character dialogue across scenes if the verified provider capabilities permit it.

### 1.6 Business model and release boundaries

- Generation is credit-based, not an unlimited free service. Each organization's available credits are distinct from platform provider balances and actual monetary costs.
- Administrators manually grant credits for now. No customer payment integration, top-up checkout or subscriptions in MVP. Commercial pricing/credit denomination and margin remain open decisions.
- Initial implementation target: infrastructure and backend foundation, including a tested mock end-to-end generation pipeline. Next: Gemini TTS vertical slice and its frontend/admin experience. Voice Design follows a working TTS MVP. SFX and BGM join the production release (operator, 2026-12-12); each service is enabled separately.
- No self-hosted models, training, image/video generation, full film editor, timeline/mixing/rendering, marketplace or unrelated AI tools in current scope. Extend the architecture to other media types later only when explicitly required.
- The platform must remain a single coherent user experience regardless of underlying providers; all enabled services share the same authentication, organizations, credits, estimation, asynchronous jobs, assets and administration.
- Provider features, data handling and commercial output rights must be validated before public production generation. Do not market unverified capabilities or claim that Sydney infrastructure guarantees provider data residency.

## 2. Decision register

| Area | Decision |
|---|---|
| Product | Business-oriented AI film audio asset generation platform; future media extensibility |
| Launch | Public registration; manual administrator credit grants gate generation; initial 1–2 users |
| Release order | TTS first; Voice Design after TTS; SFX/BGM in the production release behind per-service flags |
| Ownership | Personal organizations only in MVP; team-ready users/organizations/memberships schema; no team UI/invites |
| Repository | One Git repo; independent `frontend/`, `backend/`, root `infra/` and `docs/` |
| Frontend | Next.js + TypeScript, Vercel (commercial Pro) |
| Backend | Express.js + TypeScript; two Lambda functions; API Gateway HTTP API |
| AWS | Sydney `ap-southeast-2`; no customer-managed VPC/NAT |
| Database | Neon PostgreSQL, preferably Sydney; Drizzle + pg + explicit transactional SQL |
| Auth | Cognito, Google OAuth preferred; public email/password supported using default sender initially; SES deferred |
| Credits | Implement full credit system; reserve estimated credits, settle actual within authorization, release excess; admin grants only |
| Storage | Private S3; one original WAV per TTS asset, bounded output and operational usage monitoring |
| Projects | optional ACTIVE project; unified organization library; archive and 15-day recycle bin |
| Dispatch | Job row is durable dispatch intent; direct SQS send after commit; periodic repair; no separate outbox or publisher |
| Reliability | Atomic claim, simple execution lease and ownership token, durable provider attempt; no blind paid retries |
| DLQ | Terminal failure for eligible nonterminal jobs, release credits exactly once, preserve failure history; acknowledge after durable resolution; no redrive |
| Scheduled work | Same Worker Lambda handles DLQ and EventBridge maintenance; no third Lambda |
| Ambiguous provider outcomes | No automatic regeneration; refund by resolution deadline, absorb uncertain provider cost; no late recharge |
| Admin | Basic dashboard: users, grants, pricing, jobs, failures, actual/unknown spend, kill switch |
| IaC | AWS CDK v2 TypeScript |
| Current implementation | Empty repository; infrastructure and backend foundation first |

### Configurable initial defaults (recommendations, not measured settings)

Node.js 26 ARM64, Express 5, independent pnpm packages, Zod, Vitest, 1 active generation (ACCEPTED/PROCESSING) per personal org, at most 2 RECONCILING jobs per org, generation event-source maximum concurrency 2, 150-second worker timeout, 180-second lease, 15-minute maintenance scan, 30-minute initial acceptance/dispatch deadline and 15-minute ambiguous TTS reconciliation window, conservative pricing buffer and zero signup credits. Cap customer charge at authorized reservation. For MVP, do not automatically repeat an external generation call after submission, even for transient failures; user may start a fresh job. SQS may retry infrastructure failures before submission. A more nuanced safe provider retry policy can be added later if evidence justifies it.

### Open decisions / launch blockers

- Product name, domains, accounts, Cognito Google OAuth settings, Vercel seats, bootstrap admin identity.
- Credit denomination, multiplier, rounding, pricing buffer, approved monthly AI budget and verified model limits. No live generation until configured and approved.
- Exact provider endpoints/models, usage fields, rate limits, data processing/output rights, output recovery, voice quotas and expiry. Unknown provider expense is not assumed zero.
- Confirm configurable dispatch and reconciliation deadlines (30/15 minutes proposed), financial retention, privacy/deletion and backup policies before external launch.
- Team roles, invitation UX, payments, cancellation, automatic provider retry/fallback, general-purpose outbox and additional media types are later decisions, not MVP blockers.

## 3. Architecture

```mermaid
flowchart TD
  U[Browser] --> F[Next.js on Vercel]
  U <-->|OAuth code + PKCE| C[Cognito / Google]
  U -->|Access token| G[API Gateway HTTP API]
  subgraph AWS["AWS Sydney ap-southeast-2"]
    C
    G --> A[API Lambda / Express]
    A -->|After DB commit| Q[SQS Standard generation queue]
    Q -->|Generation event| W[Worker Lambda]
    Q -. exhausted delivery attempts .-> D[Generation DLQ]
    D -->|Failure event| W
    E[EventBridge Scheduler] -->|Maintenance event| W
    W -->|Repair lost dispatch only| Q
    W --> S[Private S3 audio and manifests]
    A -.->|IAM GetObject permission for local URL signing| S
    O[CloudWatch + SNS]
    K[SSM SecureString]
    A -. logs .-> O
    W -. logs and metrics .-> O
    K -. secrets .-> W
  end
  A <--> DB[(Neon PostgreSQL)]
  W <--> DB
  W <-->|TTS inference only in MVP| AI[Gemini API]
  U -->|Presigned GET of original WAV| S
  S -->|Audio bytes / range response| U
```

Vercel delivers UI; browser calls API Gateway. Cognito authenticates; Express authorizes tenant operations. PostgreSQL is authoritative for job, credits and expenses; SQS delivers at least once. S3 stores bytes. Lambda outside customer-managed VPC reaches public Neon and provider endpoints with TLS, avoiding NAT. No provider credentials in browser. Sydney does not guarantee all provider data stays in Australia.

### Two deployable functions

| Function | Trigger | Responsibility |
|---|---|---|
| `api.handler.ts` | API Gateway HTTP API v2 | Express, auth, estimates, admin, reserve/create job, direct SQS dispatch, asset access |
| `worker.handler.ts` | Main SQS, generation DLQ, EventBridge Scheduler | Route by trusted event source; generation, terminal failure settlement or small bounded maintenance scan |

Worker dispatches to `processGeneration`, `handleDeadLetter`, `runMaintenance` functions in shared modules. Distinguish SQS source by configured queue ARN, not message body; schedule uses an explicit internal event shape and restricted IAM invocation. Unknown event sources fail closed. Only generation branch may submit AI requests. DLQ and maintenance branches never initiate paid generation directly. Use batch size 1 for both queues. Keep capacity headroom for failure and scheduled paths (see §15). This is a modular monolith, not two independent codebases. Separate recovery deployment can be extracted later if concurrency or IAM separation demands it.

**Why keep a schedule?** A DLQ only receives messages that entered SQS and exhausted delivery attempts. It cannot see a job stranded between DB commit and SQS send, an expired lease whose duplicate was acknowledged, or an unknown provider result whose message was acknowledged. A small sweep is required even with terminal DLQ behavior; it runs in the same existing worker, not a separate Lambda. No separate publisher, outbox table, general orchestration framework or automatic DLQ redrive.

### 3.1 Project and artifact contract (revised by operator)

Personal organizations are the tenant boundary. Jobs and the organization-wide asset library independently support nullable project associations. A supplied project must belong to the organization and be ACTIVE for new work. The original job project remains historical. Asset placement can change within an organization or become unfiled. No automatic default project, public sharing, or cross-organization moves. Team management stays deferred.

Each successful TTS job publishes one logical asset with one verified original WAV. Keep title, duration, format, exact bytes, checksum and generation relationships. Use immutable project-independent keys under `org/{org_id}/jobs/{job_id}/attempts/{attempt_id}/`. Retain an immutable manifest with verified WAV, identity, pricing/usage and settlement evidence. Validate PCM and output bounds and wrap PCM without unnecessary resampling. Recovery uses the saved WAV and manifest under a fresh fence and fixed deadline. Never repeat a submitted paid call. Monitor actual storage, orphans and spend. No storage quota or storage accounting subsystem.

Projects support ACTIVE, ARCHIVED, TRASHED, PURGE_PENDING and DELETED. Assets support the same lifecycle apart from ARCHIVED. Archive blocks new generation but permits ordinary authorized WAV access. Trash preserves data and denies ordinary URLs. Reject project trash with 409 PROJECT_HAS_ACTIVE_JOBS while an original associated job is nonterminal. Trash currently assigned active assets with parent provenance and restore only those assets when restoring the parent. Independently trashed assets can restore as unfiled if the parent is unavailable. An archived project's prior state is preserved across trash and restoration. Existing signed links can last until expiry or object deletion.

Recycle-bin retention defaults to **15 days**, after which existing Worker maintenance requests irreversible purge. The owner may request earlier purge. Phase 3 implements physical cleanup and automatic expiration. PURGE_PENDING closes restoration. Delete physical objects and confirm cleanup before erasing creative data and tombstoning. Keep financial and versioned HMAC replay evidence. Preserve creative input needed by a retained asset moved elsewhere. No stale publication or restoration after purge.

At job admission, store the original script and style alongside the selected voice, model, and effective generation parameters in a private, immutable job snapshot. Keep the normalized input for execution and canonical replay. Verified purge erases both input fields together.

Use organization-scoped jobs, estimates, history and assets with optional project IDs or filters. Use cursor pagination, consistent authorization and error contracts. The URL endpoint signs the original WAV. The browser plays and downloads WAV directly. Phase 5 evaluates lazy browser-side 128 kbps MP3 conversion, using a Web Worker where appropriate. Verify browser support, licensing, size, quality, memory, mobile performance and time before choosing an encoder. Conversion failure leaves WAV, job state and credits intact.

See [ADR 0003](docs/adr/0003-optional-projects-wav-retention.md) and the [revised task map](docs/phase-2-task-map.md).

For duration-based dialogue, the operator approved text-only limits of 120 estimated seconds per speaker and 540 estimated seconds per job at 550 ms per token, a 540-second measured final WAV limit, and dynamic provider output bounds using 26 estimated audio tokens per second. The customer hold uses ₹5/min and zero buffer. Reserve the greater of the doubled forecast or modeled maximum for each planned call. The same job, queue, Worker and ledger coordinate ordered calls. Refund unusable jobs in full while retaining incurred provider expense, and stop new calls at rate-card expiry or UTC budget rollover. This supersedes the v1 dev pricing and single-provider-call assumptions for the new version only. [Billing protocol](docs/BILLING_PROTOCOL.md) · [ADR 0004](docs/adr/0004-duration-based-tts-dialogue.md)


## 4. Technology stack

| Layer | Choice |
|---|---|
| Language/runtime | Strict TypeScript, Node.js 26 LTS; Lambda ARM64 / Amazon Linux 2023 |
| Frontend | Next.js App Router, React, Tailwind CSS, shadcn/ui, TanStack Query, React Hook Form, Zod |
| Auth frontend | `aws-amplify/auth` or Amplify Auth; Cognito managed login with authorization code + PKCE |
| Audio processing | bounded native WAV handling in Worker Lambda and feasibility-gated browser MP3 |
| Audio UI | HTML Audio; `wavesurfer.js` if useful; native downloads; Recharts optional |
| Backend | Express 5, `@codegenie/serverless-express`, CORS, Helmet, Zod |
| Contracts | OpenAPI 3.1, `@asteasolutions/zod-to-openapi`, `openapi-typescript`, `openapi-fetch`; Scalar optional |
| SQL | Neon pooled TLS endpoint, `pg`, `drizzle-orm`, `drizzle-kit`; explicit SQL for financial/claim operations |
| Providers | `@google/genai`; OpenRouter REST via native fetch; provider adapters with typed capabilities |
| AWS | SDK v3 S3, SQS, SSM, SNS; S3 presigner; CDK v2; esbuild |
| Observability | Lambda Powertools logger/metrics/parameters, CloudWatch, SNS, AWS Budgets |
| Tests | Vitest, Supertest, Testcontainers PostgreSQL, aws-sdk-client-mock, MSW or fetch mocks, fast-check optional, minimal Playwright smoke tests; k6 later |
| Dev/CI | pnpm, tsx, ESLint, Prettier, GitHub Actions + AWS OIDC, Docker Compose PostgreSQL |

Use browser-side API calls for dashboard data; Vercel may support SSR, but keep authoritative logic on AWS. Do not proxy large audio through Vercel or Lambda HTTP endpoints. No requirement to statically export Next.js now that Vercel is selected. Install optional dependencies only when their feature is implemented.

## 5. Repository layout

One `.git` at root. Independent `package.json` and `pnpm-lock.yaml` in frontend, backend and infra. No workspace manager initially. API contract is shared under `docs/`; generate frontend client/types rather than importing backend internals. Add pnpm workspaces later only if useful.

```text
film-assets-platform/
├── frontend/
│   ├── src/
│   │   ├── app/
│   │   │   ├── (auth)/{login,signup,forgot-password}/
│   │   │   ├── (dashboard)/{dashboard,projects,text-to-speech,history,credits,settings}/
│   │   │   ├── (admin)/admin/
│   │   │   ├── layout.tsx
│   │   │   └── globals.css
│   │   ├── components/{ui,layout,audio,common}/
│   │   ├── features/{auth,organizations,projects,tts,jobs,assets,storage,credits,admin}/
│   │   ├── api/{client.ts,generated/}
│   │   ├── hooks/
│   │   ├── audio/             # WAV handling
│   │   ├── providers/
│   │   ├── config/
│   │   └── lib/
│   ├── public/
│   ├── tests/{unit,e2e}/
│   ├── .env.example
│   ├── next.config.ts
│   ├── tsconfig.json
│   ├── package.json
│   └── pnpm-lock.yaml
├── backend/
│   ├── src/
│   │   ├── app.ts                  # Express setup, no listen()
│   │   ├── server.ts               # Local-only listen()
│   │   ├── handlers/
│   │   │   ├── api.handler.ts
│   │   │   └── worker.handler.ts  # generation / DLQ / scheduled scan
│   │   ├── modules/
│   │   │   ├── auth/
│   │   │   ├── organizations/
│   │   │   ├── projects/
│   │   │   ├── storage/
│   │   │   ├── jobs/
│   │   │   ├── credits/
│   │   │   ├── pricing/
│   │   │   ├── assets/
│   │   │   └── admin/
│   │   ├── audio/             # WAV handling
│   │   ├── providers/
│   │   │   ├── provider.interface.ts
│   │   │   ├── provider.registry.ts
│   │   │   └── gemini/{gemini.client.ts,tts.adapter.ts}  # later add other adapters
│   │   ├── database/{client.ts,transaction.ts,schema/}
│   │   ├── integrations/aws/{s3.ts,sqs.ts,ssm.ts,sns.ts}
│   │   ├── middleware/{auth.ts,authorization.ts,validation.ts,rate-limit.ts,error.ts,request-id.ts}
│   │   ├── routes/index.ts
│   │   ├── common/{errors,types,utils,logger.ts}
│   │   └── config/{env.ts,aws.ts,providers.ts}
│   ├── migrations/
│   ├── scripts/{seed.ts,test-providers.ts,generate-openapi.ts}
│   ├── tests/{unit,integration,concurrency,failure-recovery}/
│   ├── .env.example
│   ├── drizzle.config.ts
│   ├── tsconfig.json
│   ├── vitest.config.ts
│   ├── package.json
│   └── pnpm-lock.yaml
├── infra/
│   ├── bin/app.ts
│   ├── stacks/{auth,storage,queue,compute,monitoring}.stack.ts
│   ├── constructs/
│   ├── test/
│   ├── cdk.json
│   ├── tsconfig.json
│   ├── package.json
│   └── pnpm-lock.yaml
├── docs/{openapi.yaml,architecture.md,decisions.md,job-lifecycle.md,credit-system.md,recovery-runbook.md,provider-spikes.md}
├── .github/workflows/{frontend-ci,frontend-deploy,backend-ci,backend-deploy}.yml
├── docker-compose.yml
├── .gitignore
├── .editorconfig
├── README.md
└── PROJECT_CONTEXT.md
```

This is the target layout, not a mandate to create empty placeholder files. Feature modules typically contain `*.routes.ts`, `*.controller.ts`, `*.service.ts`, `*.repository.ts`, `*.schema.ts`, `*.types.ts` where needed. Credits contain reservation, settlement, ledger, budget and basic audit logic; jobs contain dispatch, state machine, attempts, DLQ and maintenance logic; pricing contains estimator; assets contain storage/deletion. Add voices and OpenRouter adapters only in later phases. Controllers stay thin; services are reusable by non-HTTP handlers. Avoid circular imports; pass the same transaction handle into repositories participating in an atomic operation.

## 6. Authentication, organizations and authorization

1. Public signup via Cognito email/password or federated Google sign-in. Enable email verification, password reset and appropriate abuse controls. Register exact HTTPS redirect/logout URLs and localhost development URLs; public app client has no secret. Google client secret belongs in Cognito setup, never frontend.
2. Use authorization-code flow with PKCE and access tokens. API Gateway JWT authorizer validates issuer, audience/client ID, expiration and configured scopes. The application enforces `token_use=access` and authorization from trusted event claims. Phase 1B verifies signed access tokens with `jose` in the local gateway and passes claims through the same Lambda event shape. The standalone Express watch server serves the development health routes. Verify adapter claim propagation in integration tests.
3. On first authenticated API access, transactionally create the application user and exactly one personal organization, owner membership, zero-balance credit account; no default project. Use unique `(issuer, sub)` identity and unique personal-org owner constraints to handle concurrent first login. Do not merge Google and password accounts by email alone; define secure linking later.
4. Every organization-scoped API requires a membership check and appropriate role. Proposed roles: owner, member; platform administrator is separate from organization roles. MVP exposes only the personal organization; do not implement team creation, invitations or membership mutation endpoints. Preserve membership schema for future team support. Do not trust `org_id`, `user_id`, price or role from request body without authorization.
5. Admin identity is established via controlled bootstrap and protected server-side role checks; no public admin signup or self-escalation. Keep admin grants, pricing changes, job resolutions and account suspension in an append-only audit trail. Require strong admin authentication/MFA before public launch.

### Email delivery (MVP decision)

Google OAuth is the preferred sign-in/signup path. Keep email/password supported for the small beta; use Cognito default email configuration (50 messages/day per AWS account using the default feature, shared by verification, resends and password recovery). Google federation ordinarily does not require a Cognito signup verification email when Google supplies a verified email claim; do not send a redundant verification email. This does not increase the default sender quota or exempt other Cognito email flows. Never skip required verification or disable password recovery to avoid the cap. Handle quota errors with a clear message, cooldown/backoff, and Google sign-in guidance where appropriate; do not link accounts by email automatically. Monitor demand and abuse; defer Amazon SES provisioning, domain verification and production-access request until email demand/reliability warrants it. Before expanding public email/password signup, review capacity and either configure SES or explicitly limit/temporarily disable new email/password registrations while preserving recovery for existing users. No custom email Lambda. Google OAuth configuration and actual account email usage remain to be tested.

## 7. PostgreSQL data model

Use UUIDs, UTC `timestamptz`, explicit units, migrations and constraints. Bytes remain in S3. Create only MVP tables; add voices later.

| Table | Minimum fields / constraints |
|---|---|
| `users` | id, issuer, auth_sub, email, status, created_at; unique issuer+sub |
| `organizations` | id, kind PERSONAL/TEAM, name, personal_owner_id (unique for personal), status; only PERSONAL created in MVP |
| `memberships` | org_id, user_id, role, status; unique pair; owner only initially |
| `platform_admins` | user_id, status; controlled bootstrap |
| `credit_accounts` | org_id PK, available BIGINT, reserved BIGINT, nonnegative |
| `credit_reservations` | job_id PK with same-org FK, org_id, authorized_amount, settled_amount, RESERVED/SETTLED/RELEASED |
| `credit_ledger` | id, org_id, job_id nullable (shared reservation identity), kind GRANT/RESERVE/SETTLE/RELEASE/ADJUST, available_delta, reserved_delta, unique operation_key, actor, reason, timestamp; append-only |
| `projects` | id, org_id, name, lifecycle state and lifecycle timestamps, timestamps; tenant-scoped UUID, tombstone |
| `jobs` | id, org_id, project_id, requested_by, service, media_type, model, original_input (immutable and erasable), normalized_input (erasable), request_digest (HMAC), digest_key_version, idempotency_key, pricing_version/snapshot, estimate, max_authorized_credits, status, current_attempt_id, execution_token, lease_expires_at, last_dispatch_at, dispatch_retry_after, dispatch_deadline, resolution_deadline (nullable until reconciliation), safe_error_code, timestamps |
| `job_attempts` | id, org_id, project_id, job_id, provider, model, phase, provider_request_id nullable, result/manifest key, usage JSON, estimated/actual micro-USD, cost status, exposure amount, budget period, failure reason, timestamps |
| `assets` | id, org_id, project_id, job_id unique, attempt_id, media_type AUDIO, editable title, duration_ms, s3_key, MIME type, bytes, checksum, format metadata, lifecycle state and lifecycle timestamps, timestamps; minimal tombstone |
| `pricing_rules` | immutable version, service/model, meter/unit, unit_price_micro_usd, fees, credit conversion policy, effective date |
| `platform_budgets` | UTC month PK, limit_micro_usd, committed_micro_usd, reserved_micro_usd; nonnegative |
| `provider_controls` | provider PK, enabled, paused_reason, paused_at, updated_by; default disabled until approved, audited updates |
| `admin_audit` | actor, action, target, reason, correlation ID, timestamp, redacted details; append-only |

Later: `voices` for verified Voice Design; invitation table, generalized outbox, dedicated usage accounting and rate-limit tables only when justified. Asset deletion state lives on asset row, not a separate task table. Provider expense evidence and adjustments belong on attempts plus append-only audit records; preserve original cost evidence. Add purpose-built expense ledger later if required.

Unique `(org_id, requested_by, idempotency_key)` for jobs; changed canonical payload with same key conflicts. Keyed digest includes project identity; verify using recorded key version, including after input erasure. Matching replay cannot create a new job/artifact. See §3.1. Use composite foreign keys/equivalent checks for tenant consistency. Enforce one active job per org via partial unique index covering ACCEPTED and PROCESSING only. Serialize admission and transitions affecting these counts using the same org-row lock; reject new jobs if two RECONCILING jobs are already open (configurable). A reconciler never changes an ambiguous job back to ACCEPTED. Unknown expense on terminal jobs remains in the platform budget, not the active-job count. Enforce unique reservation and one terminal settlement via row lock/conditional state transition and operation keys. Restrict ledger updates/deletes with DB privileges. Use bigint/decimal strings for JSON financial integers. Index job status/dispatch/lease/deadline, project status, asset pending deletion and (org_id, project_id, created_at, id). Enforce composite tenant/project/job/attempt relationships; lock org first, then project, job, credit account and related rows in a documented stable order, with consistent provider/budget locking across paths. RLS is deferred for the controlled MVP; repository queries must enforce authorized org and cross-tenant tests. Public registration requires cross-tenant security tests before launch even with personal-only accounts; if centralized scoped repositories cannot consistently enforce isolation, implement RLS before public launch. Revisit RLS before broader business/team expansion. Pooled endpoint for runtime; direct for migrations. Never hold transaction locks across network calls.

## 8. Credit accounting and pricing

Credits are integer customer units; provider expense is integer micro-USD. New users get zero credits. Admin grant must be positive, authorized, idempotent and audited. No payments/subscriptions.

### Estimation and reservation

Use immutable pricing versions and exact integer/rational arithmetic, including model input/output usage, provider fees and configured buffer. Example (not production rates):

```
estimated_direct_cost = sum(ceil(usage_units * unit_price / unit_denominator)) + provider_fee
estimated_credits = ceil(estimated_direct_cost * multiplier / micro_usd_per_credit)
reservation = policy_defined_upper_estimate
```

Estimate endpoint returns expected and maximum credits. No stored/signed quote subsystem. Client submits `max_authorized_credits`; backend recalculates from active pricing, rejects with fresh estimate if required reservation exceeds authorization, and snapshots pricing/inputs on accepted job. No provider inference in estimates. Reject missing pricing or caps.

In one transaction, serialize duplicate idempotency requests and org active-job admission, verify optional project ACTIVE, reserve credits, create job and reservations, update balances, and append ledger. Example balance operation:

```sql
UPDATE credit_accounts
SET available = available - $2, reserved = reserved + $2
WHERE org_id = $1 AND available >= $2
RETURNING available, reserved;
```

Validate positive amount, consistent lock order, same transaction handle across repositories. No returned row means insufficient credits. Same request key/hash returns same job; changed hash returns 409. Reserve and create before external generation; settle in a separate atomic transaction later.

### Settlement and failure

100 available -> reserve 10 -> 90 available / 10 reserved -> actual successful charge 8 -> 92 available / 0 reserved / 8 spent. Successful charge cannot exceed authorization/reservation; platform absorbs overage. Eligible terminal failure (including DLQ) -> 100 available / 0 reserved. Release credit reservations exactly once in same transaction as FAILED status, failure audit and ledger entry. Use conditional reservation transition and unique operation keys. No duplicate charge/refund, no reopening terminal job. Regeneration requires a new request and reservation. Existing output with unknown actual cost: reconcile until deadline; if still unresolved close FAILED and release credits rather than charge unverified cost; quarantine/delete orphan output after safe grace period. Unknown costs are not zero.

### Simple platform budget

One monthly global budget row, not per-provider buckets. Before submission, in transaction with durable SUBMITTING phase, atomically reserve conservative cost exposure for attempt: require committed + reserved + new exposure <= approved limit. Store budget month and exposure on attempt. On confirmed cost move reservation to committed actual; on proven non-billable outcome release; unknown retains conservative exposure until reviewed, even after customer release. Preserve original month across month boundary; include unresolved prior-month exposures in new-spend guard (or conservatively pause live generation until reviewed). Actual overage may exceed configured cap; record, pause generation and alert. Budget is a backend admission guard, not a guarantee against external costs. Limit worker concurrency to 2, ACCEPTED/PROCESSING jobs per org to 1 and bound RECONCILING jobs to 2, bound text/output, API throttle, admin kill switch. Validate provider quotas before live use; if these controls cannot enforce provider RPM/token caps, implement minimal shared limiter or lower rate before enabling. No complex quota subsystem until measured need.

## 9. API contract and user workflow

Maintain `docs/openapi.yaml` as the versioned interface. All routes below are proposed v1 routes; use consistent JSON envelopes, cursor pagination, request IDs and sanitized errors. Protect everything except explicit health/public catalog endpoints. For organization resources use `/v1/orgs/:orgId/...` so tenant selection is explicit.

| Method and route | Purpose |
|---|---|
| GET `/health` | Process liveness; no secrets or DB dependency |
| GET `/v1/me` | Bootstrap/read profile and memberships |
| GET `/v1/orgs` | List own personal organization |
| GET `/v1/catalog` | Enabled services/models, voices and constraints |
| GET/POST `/v1/orgs/:orgId/projects` | Paginated project list / create explicitly |
| GET/PATCH/DELETE `/v1/orgs/:orgId/projects/:projectId` | Project details / name edit / trash |
| POST `/v1/orgs/:orgId/projects/:projectId/{archive,unarchive}` | Archive or reactivate a project |
| GET `/v1/orgs/:orgId/recycle-bin/{projects,assets}` | Cursor-paginated recycle bin |
| POST `/v1/orgs/:orgId/{projects,assets}/:id/restore` | Restore recoverable trash |
| POST `/v1/orgs/:orgId/{projects,assets}/:id/purge` | Durable irreversible purge request |
| POST `/v1/orgs/:orgId/estimates` | Credit estimate with optional project; no quote ID |
| POST `/v1/orgs/:orgId/jobs` | Idempotent submission; 202 with durable job ID |
| GET `/v1/orgs/:orgId/jobs/:jobId` | Job status and settlement; proposed polling route |
| GET `/v1/orgs/:orgId/jobs` | Org-wide paginated history with optional project filter |
| GET `/v1/orgs/:orgId/assets` | Org-wide cursor-paginated WAV library with optional project or unfiled filter |
| GET/PATCH/DELETE `/v1/orgs/:orgId/assets/:assetId` | Authorized artifact details / title edit / trash |
| GET `/v1/orgs/:orgId/assets/:assetId/url` | Authorize and sign the original WAV |
| GET `/v1/orgs/:orgId/credits/balance` | Available and reserved credits |
| GET `/v1/orgs/:orgId/credits/ledger` | Financial history |
| GET `/v1/orgs/:orgId/voices` | List org-owned voice identities (feature-gated); creation via organization-scoped jobs with optional projects |
| DELETE `/v1/orgs/:orgId/voices/:voiceId` | Revoke custom voice; reconcile provider deletion |
| GET `/v1/admin/{users,orgs,jobs,usage,pricing,failures}` | Paginated admin views, separately authorized |
| POST `/v1/admin/orgs/:orgId/credits/grants` | Audited idempotent grant |
| POST `/v1/admin/pricing` | Create immutable pricing version |
| POST `/v1/admin/jobs/:jobId/resolve` | Controlled reconciliation; never direct status/refund override |
| POST `/v1/admin/providers/:provider/control` | Pause/resume provider; enforce budgets |

Use `Authorization: Bearer <access_token>` and `Idempotency-Key` for mutation operations that create jobs/grants or perform financial actions. Consistent error shape: `{ "error": { "code": "INSUFFICIENT_CREDITS", "message": "...", "request_id": "..." } }`. Use HTTP 400/422 invalid inputs, 401 unauthenticated, 403 forbidden, 404 inaccessible resource, 409 conflicting idempotency/quote/state, 429 rate limit, 503 temporary service unavailability. Avoid exposing provider credentials, raw errors or other tenant existence.

Example TTS submission (model and numbers are examples, not live config):

```json
{
  "service": "tts",
  "model": "configured-gemini-tts-model",
  "input": { "text": "Welcome to the film.", "voice_id": "catalog-voice-id", "style": "calm" },
  "max_authorized_credits": "10"
}
```

```json
{
  "job_id": "job-example",
  "status": "ACCEPTED",
  "settlement_status": "RESERVED",
  "reserved_credits": "10"
}
```

Return decimal-string estimates and authorization. Canonical versioned HMAC covers organization, optional project, service, model, normalized input and authorization terms. Matching authorized replay after erasure returns the tombstone. Keep request-size and output bounds.

## 10. Durable generation pipeline

```mermaid
sequenceDiagram
  participant U as Browser
  participant A as Express API
  participant DB as PostgreSQL
  participant Q as SQS
  participant W as Worker Lambda
  participant AI as Gemini
  participant S as S3
  U->>A: POST project job + token + idempotency key + max credits
  A->>DB: Transaction: check project, commit job, credit reservation and ledger
  DB-->>A: Commit
  A->>Q: Best-effort bounded send job ID
  A-->>U: 202 Accepted even if send fails after commit
  Q->>W: At-least-once delivery
  W->>DB: Atomic claim + PREPARED attempt + lease
  W->>DB: Reserve spend and record SUBMITTING
  W->>AI: Submit once
  AI-->>W: Output / usage
  W->>S: Persist original WAV and verified manifest
  W->>DB: Transaction: asset, expense, credits, COMPLETED
  W-->>Q: Success; AWS removes message
  U->>A: Poll and request asset URL
  A-->>U: Authorized presigned URL
  U->>S: Playback/download
```

### 10.1 Durable acceptance and direct dispatch

Validate membership, account status, model, bounded input and credit authorization. Validate the project when supplied. Under the organization lock commit the durable job and credit reservation before SQS dispatch. Enforce active/reconciling limits and repair missed dispatch.

### 10.2 Atomic claim and minimal fencing

In one transaction, lock/conditionally update eligible ACCEPTED job, assign a fresh execution token and expiry, insert PREPARED provider attempt and set current_attempt_id. Only the claimant may execute. All owner-sensitive state transitions, including SUBMITTING and finalization, check job status, current execution token/attempt and unexpired lease; verify affected row count. Recovery acquires a new execution token, even when retaining the same provider attempt. Never reuse a provider attempt ID as a new recovery owner's token. Example:

```sql
UPDATE jobs SET status = 'PROCESSING', execution_token = $2,
  lease_expires_at = NOW() + INTERVAL '180 seconds'
WHERE id = $1 AND status = 'ACCEPTED' AND dispatch_deadline > NOW()
RETURNING id;
```

Insert attempt and current_attempt_id in same transaction. Terminal and actively leased duplicate deliveries may be acknowledged; scheduled sweep handles expired jobs. Expired PREPARED can return to ACCEPTED only before dispatch_deadline, with provider enabled, after fencing old owner and confirming no submission; old worker cannot transition to SUBMITTING. Expired SUBMITTING is unknown, never permission to repeat a paid call. Lease must exceed worker lifetime with margin; provider timeout must leave persistence time. No DB lock across inference. No distributed lock framework.

### 10.3 Provider execution and output

In one short transaction check current ownership, deadline, optional project ACTIVE, provider enabled and budget; reserve spend and commit SUBMITTING before calling provider. Disable SDK auto-retry/fallback for paid requests where possible; verify SDK behavior. Record provider identifiers/usage immediately when available. A crash after SUBMITTING but before call is conservatively ambiguous. Never repeat paid call automatically in MVP. A confirmed provider rejection fails the job and releases customer credits; a timeout/ambiguous response records UNKNOWN and RECONCILING with resolution_deadline = transition time + configurable 15 minutes for TTS. If no recoverable result is conclusively established and ownership safely resolved, fail/refund immediately instead of waiting. On expired SUBMITTING use the lease expiry as the ambiguity start time, not a fresh rolling deadline. Repeated scans never extend this deadline. Retry only infrastructure operations that cannot duplicate a paid request; a new customer submission is a new job.

Validate and persist the original WAV and immutable manifest before finalization. Recover verified WAV under a fresh fence within the original deadline. Finalize one asset and its credit settlement atomically. Preserve known provider cost on persistence failure.

## 11. State machine, DLQ and minimal maintenance

```mermaid
stateDiagram-v2
  [*] --> ACCEPTED
  ACCEPTED --> PROCESSING: atomic claim
  PROCESSING --> ACCEPTED: expired PREPARED only, fenced
  PROCESSING --> COMPLETED: output and settlement committed
  PROCESSING --> RECONCILING: ambiguous submission or persistence
  RECONCILING --> COMPLETED: durable verified result and settlement
  ACCEPTED --> FAILED: eligible DLQ or deadline
  PROCESSING --> FAILED: confirmed failure or eligible DLQ/deadline
  RECONCILING --> FAILED: eligible DLQ or resolution deadline
  FAILED --> [*]
  COMPLETED --> [*]
```

Job states: ACCEPTED, PROCESSING, RECONCILING, COMPLETED, FAILED. Attempt phases: PREPARED, SUBMITTING, SUCCEEDED, REJECTED, UNKNOWN; add async provider states only when a future adapter requires them. Credit settlement: RESERVED -> SETTLED or RELEASED once.

### DLQ: fail, release, acknowledge

Main queue redrive policy moves exhausted messages to DLQ. Attach a second SQS event source mapping to the same worker. Route by trusted queue ARN. No DLQ redrive, no AI calls in DLQ branch. Process one message at a time:

1. Validate envelope, lock referenced job. Missing/malformed message: log sanitized correlation and alert; persist failure diagnostic where possible, then acknowledge only after documented disposition; no credit action without a valid job.
2. COMPLETED or FAILED: stale/duplicate; acknowledge without changing settlement.
3. Active unexpired PROCESSING or RECONCILING recovery lease: do not fail a live execution because a duplicate message reached DLQ. Acknowledge after durable audit/diagnostic; active worker or scheduled sweep owns eventual resolution. Never revoke an active worker merely due to duplicate delivery.
4. Otherwise (ACCEPTED, expired PROCESSING, RECONCILING with no active owner): atomically fence execution, mark FAILED, release credit reservations exactly once, record safe error `GENERATION_FAILED` / internal reason `DLQ_EXHAUSTED`, preserve attempt expense (UNKNOWN if potentially submitted), and commit. Even if output exists, MVP terminal DLQ policy closes the eligible job without reopening; orphan cleanup later. This is an explicit customer-protective choice that may sacrifice recoverable output.
5. Return successful Lambda result only after durable commit/no-op disposition. AWS event source mapping removes message; do not manually purge/delete before refund commit. DB failure -> throw, so message is retried. Alert on the first DLQ visible message and emit low-cardinality JobDeadLettered metric for every observed DLQ delivery (duplicates acceptable for alerting), including stale messages; persist failure disposition. Alarm on JobDeadLettered >= 1 and DLQ handler errors because promptly drained DLQ may stay at zero visible messages. Do not attach DLQ back to main queue.

User sees FAILED and e.g. "Generation failed. Your reserved credits have been returned. Try again." Only show refund amount after DB confirms RELEASED. Keep job/ledger/attempt history; remove SQS message, not database record. If original paid provider call later reports cost, record platform loss without recharging user.

### Minimal maintenance in same Worker Lambda

EventBridge every 15 minutes invokes `runMaintenance` (bounded indexed scan, no inference). Necessary even with DLQ, because messages can never have been enqueued, expire, or be acknowledged while job remains uncertain. Use conditional updates/locks and safe overlap; no network call while holding DB locks. Initial behavior:

- Old ACCEPTED jobs: resend job ID with dispatch cooldown until dispatch_deadline, only when provider enabled and generation consumption not operationally paused. Paused provider jobs that have not submitted a paid call may be failed/refunded immediately; if operator deliberately pauses consumption for deployment recovery, do not redispatch, and close expired accepted jobs. No resend terminal jobs. Conditional update of last_dispatch_at; if send/recording fails, next scan retries. No general-purpose outbox.
- Expired PROCESSING: fence old owner; PREPARED -> ACCEPTED if safe, SUBMITTING/UNKNOWN -> RECONCILING; recover existing verified S3 result where possible without inference. Record expense exposure. Reconciliation claims have their own token/lease.
- RECONCILING: use durable output/usage or documented non-generating provider lookup if available; do not resubmit. At resolution_deadline (15 minutes initially for ambiguous TTS), close FAILED/release if unresolved, retain uncertain spend. With 15-minute scans, healthy-system resolution can take approximately 15–30 minutes after ambiguity starts; not an SLA. Close overdue ACCEPTED jobs at dispatch_deadline; expired PREPARED jobs past dispatch_deadline fail/refund, while expired submitted attempts use ambiguity policy. Never silently release a still-live lease. Provider deadlines and leases must be bounded; alert if deadline missed. Late result cannot reopen/refund/charge twice.
- Reconcile verified WAV and manifest under a fresh recovery token before the original deadline. Finalize only with sufficient settlement evidence.
- Project/asset PURGE_PENDING: bounded child and object cleanup per §3.1 and §13. Retry idempotently, confirm physical removals, then erase creative inputs and retain financial tombstones. Clean unreferenced terminal attempt objects after fencing/grace; never delete retained finalized assets.
- Basic financial invariant check (e.g. daily inside scheduled branch): compare balances, ledger, credit reservations and operational S3 usage, flag unknown expenses and deletion/orphan backlog. Alert mismatches; no silent repairs. Emit successful maintenance heartbeat, detect missing runs and failed schedule/invocations. Scheduler delivery success is not proof handler succeeded.

Known provider rejection, invalid input or credential failure should be closed/refunded directly if DB is available; don't force such jobs through five queue retries. Invalid credentials pause provider persistently and alert (see operational policy below). Ambiguous failures not reaching DLQ wait only until resolution deadline. Scheduled sweep is a backstop, not normal dispatch latency. If same-function capacity/IAM/failure isolation becomes a problem, split maintenance into another Lambda later; not part of MVP.

### Systemic failures and operational pause

- Store one persistent provider_controls row per enabled provider. API admission and worker's pre-SUBMITTING transaction must check it; serialize the pause and submission authorization on the same row. A pause does not cancel already authorized/in-flight requests. Check the global live-generation guard as well. Admin pause/resume is audited; resume only after credential/config checks and an authorized smoke test.
- Invalid credentials or confirmed provider-wide quota exhaustion: pause provider, alert immediately, reject new submissions with 503 before reservation, and fail/refund queued jobs that have not submitted paid requests when processed. Maintenance respects the pause, never redispatches such jobs, and resolves their reservations. A single transient 429 is not necessarily provider-wide exhaustion; fail/refund the individual job per MVP policy. Classify unknown billing conservatively, even if the customer is refunded.
- Broken deployment or widespread infrastructure errors: alert on first unexpected worker error; operator disables main SQS event-source mapping, pauses admission/redispatch where possible, rolls back worker and verifies DB compatibility before resuming. If shared worker code itself is broken, disable DLQ mapping and scheduled invocations as needed to avoid destructive processing; restore them promptly after rollback. Disabling a mapping does not stop already-running invocations. Do not purge/redrive queues or bulk-refund based only on an alarm. Five receives and 900-second visibility are not a guaranteed 75-minute recovery window. Document mapping IDs, CLI/console pause/resume, rollback and verification; no extra Lambda or automated circuit breaker required.

## 12. AI provider integrations

Do not implement later providers until TTS is stable. Define a provider-agnostic interface with typed service input, metadata, error classification and capability flags. Suggested shape:

```ts
interface ProviderAdapter<Input> {
  capabilities: {
    idempotency: boolean;
    statusLookup: boolean;
    outputRecovery: boolean;
    usageLookup: boolean;
  };
  estimate(input: Input, pricing: PricingSnapshot): Promise<CostEstimate>;
  submit(input: Input, context: AttemptContext): Promise<ProviderResult>;
  reconcile?(attempt: ProviderAttempt): Promise<ReconciliationResult>;
}
```

Use discriminated result types for immediate audio, accepted provider job, voice resource + preview, explicit rejection, and unknown outcome. Stable provider idempotency key should represent a logical request, not change on retries of the same idempotent operation. No unsupported capabilities marked true by default. Central registry maps service/model to adapter and feature flag. Keep provider-specific pricing/meter logic versioned. Use mocked deterministic adapters first; never pretend mock results are real provider generations.

### Gemini TTS (mandatory first)

Use Google Gen AI SDK (`@google/genai`) or documented REST API when SDK lacks functionality. Current official documentation describes Gemini 3.8 Flash TTS and Flash-Lite TTS, single/multi-speaker speech, and versioned endpoints; verify account availability, supported SDK version and current model IDs before enabling. Model selection and prices must be config-driven, not hardcoded from this document. Implement single-speaker speech first with prebuilt voice selection, optional style, language/model constraints, preview and download. Multi-speaker can follow if needed. Validate actual output MIME and PCM parameters; preserve the original lossless WAV as specified in §3.1. Browser MP3 conversion remains a Phase 5 evaluation. Validate output hard bounds and encoder runtime before enabling live models. Do not assume sample rate or output duration. Track input/output usage and actual cost source; if usage missing, mark estimated/unknown. Limit output bytes, text length and latency. Measure real p50/p95 and provider quotas in authorized spike.

### Gemini Voice Design (tentative)

Design a reusable custom voice from text description, store org-owned provider voice ID and optional verified preview metadata separately from the TTS artifact library, then select it for compatible TTS. Current Google docs expose a Voices endpoint and describe compatible 3.8 TTS models. Keep feature disabled until verifying creation, preview, TTS reuse, list/delete, usage billing, expiry and quota behavior. Earlier handoff cited 200 stored voices per project and one-year expiry; recheck current exact quota, billing and retention before implementation. Persist org ownership, provider ID, compatible model, expiry and lifecycle; never let one org access another org's voice. Voice creation can be billable and must target an explicit ACTIVE project and follow the same applicable reservation/attempt rules. Future voice-specific file/storage behavior must be validated before enabling; reusable voice identities are not audio artifacts. Recover known created resources without creating duplicate voices; handle resource creation without audio preview. Do not add voice cloning/replication unless explicitly scoped and consent/legal controls established.

### OpenRouter music and SFX

Selected model (operator, 2026-12-12): `bytedance-seed/seed-audio-1-5` through `POST /api/v1/audio/speech` and the `@openrouter/sdk` client, for both SFX and BGM. [Plan](docs/plans/phase-8-sfx-music.md). Before go-live, verify dedicated endpoints, model IDs, account availability, output format/duration, pricing, commercial rights, sound-effect quality and request idempotency. OpenRouter has a generation metadata lookup for known IDs; it does not imply output recovery or idempotent re-submission for every endpoint. Treat as unknown until tested. Include credit purchase fee where applicable in internal provider expense and versioned estimates. Use same job engine, not independent billing logic. No alternate provider unless selected capability fails and team approves.

## 13. Asset storage and deletion

Use private S3 Standard bucket, block public access, encryption at rest (SSE-S3 initially), TLS-only bucket policy, least-privilege IAM, environment-specific bucket. Do not set expiry on retained successful assets. Temporary/uncommitted objects and incomplete multipart uploads may be cleaned with carefully scoped lifecycle rules; never apply lifecycle indiscriminately to successful attempt paths. Use tags/prefixes or database-driven cleanup, allow grace period longer than reconciliation window. Avoid orphan cleanup deleting a recoverable result. Consider versioning/backups based on retention policy; versioned deletion must also address old versions and delete markers if physical deletion is promised.

Apply §3.1. After authorization sign a short-lived GET for the original WAV. The browser fetches it directly, supports range requests and can offer feasibility-gated local MP3 conversion.

```mermaid
sequenceDiagram
  participant B as Browser
  participant A as API Lambda via Gateway
  participant D as PostgreSQL
  participant S as Private S3
  B->>A: GET asset WAV URL + JWT
  A->>D: Authorize membership + available project and active asset; read WAV key
  D-->>A: Key and verified metadata
  A->>A: Sign GET locally
  A-->>B: Short-lived URL + expiry
  B->>S: GET / Range using signed URL
  S-->>B: Original WAV bytes
```

Trash and purge follow §3.1. The Worker handles verified physical cleanup and erasure. Automatic purge is due after 15 days in the Worker milestone.

## 14. Security and operational controls

- Cognito access token validation (issuer, client/audience, scopes, expiry, token_use); strict authorization on every org-scoped resource. Local verification should fail closed. Explicit exact CORS origins (including intended dev environment), no wildcard credentials. Helmet/CSP, input validation and safe errors.
- Public registration: verification, abuse throttling, account suspension, zero initial credits, per-org active-job limit, API throttles, input/output bounds and global budget. Validate provider rate quotas; add minimal shared limiter only if required before enabling live generation. Concurrency alone is not a rate limit; check budget and model enabled immediately before submission. Budget reservations include uncertain calls. Fail closed if pricing/limits missing.
- Use separate IAM roles for API and shared worker; allow only needed queue, bucket prefix and SSM access. Worker role covers generation, DLQ and maintenance combined; this is an explicit MVP tradeoff versus fine-grained separate roles. No IAM admin roles or static access keys in app/CI. API role signs only authorized GETs; worker role writes output and deletes only scoped objects. Use SSM standard SecureString, cached retrieval via Powertools, restricted decrypt permission. No secrets in repo, logs, queue or frontend env.
- TLS connections to Neon; pooled DB connections (initial pool max 1 per environment, tune and handle stale connections); separate migration privileges. Use transaction-scoped auth context if RLS enabled. Restore tests and backups before real public workloads.
- Admin endpoints independently enforce role, audit all grants, corrections, prices, provider pause/resume and manual reconciliation. No direct balance editing. Admin resolution must use state-machine/settlement services.
- Logs must redact prompts/scripts, secrets, tokens and raw audio. Structured logs include request_id, job_id, attempt_id, provider_request_id, safe error code and latency. Keep sensitive material out of telemetry. Metrics use low-cardinality dimensions (service/provider/environment only).

## 15. Infrastructure and deployment configuration

Initial values are proposals to validate against actual provider durations/quotas and regional account quotas. Define via CDK, not console-only changes. All regional AWS components use `ap-southeast-2`.

| Resource | Starting configuration |
|---|---|
| Lambda API | Node.js 26 ARM64 (`nodejs26.x`), 256–512 MB, timeout below HTTP integration limit (e.g. 20 sec); no AI generation inline |
| Generation worker | Node.js 26 ARM64 (`nodejs26.x`), 1,024 MB default, 150 sec timeout, 180 sec lease. The Sydney dev baseline and preview may explicitly use 512 MB. Bounded /tmp and provider timeout leave WAV verification, upload and settlement margin. Verify deployed memory before completing live acceptance. |
| Worker event routing | Same 1 GB worker for main queue, DLQ and schedule; bounded maintenance batches; no other Lambda |
| SQS Standard | batch size 1, window 0, visibility 900 sec, retention 4 days, maxReceiveCount 5 |
| DLQ | retention 14 days, visibility 900 sec (same worker timeout), batch size 1/window 0; same worker consumes; no redrive |
| Worker scaling | Main queue max concurrency 2, DLQ max concurrency 2, reserved concurrency unset by default; optional 6 only if account quota permits (4 queue slots + 2 schedule headroom), verify account quota and overlapping schedule behavior; provider calls capped by main mapping |
| EventBridge Scheduler | invoke same worker every 15 min; daily lightweight audit in branch; bounded retries, duplicate-safe, failure and missing heartbeat alarm |
| S3 | private, Sydney, Standard, safe temporary cleanup, persistent successful assets |
| API Gateway | HTTP API v2, JWT authorizer, route scopes, CORS, throttles; access logs redacted |
| Cognito | Essentials initially; Google OAuth preferred, email/password with default sender and verification, public app client, exact callback URLs; SES deferred per §6 |
| Neon | Sydney project preferred; Free development; Launch/appropriate paid recovery plan before sustained public production |
| CloudWatch | 14-day initial log retention, standard + low-cardinality custom metrics, SNS alerts |
| Secrets | SSM standard SecureString for DB/provider keys and versioned HMAC digest keys; config parameters separate |
| Vercel | Commercial Pro, root `frontend/`; independent build, no provider/DB secrets |

AWS recommends SQS visibility at least 6× function timeout plus batching window, and maxReceiveCount >=5. SQS mapping maximum concurrency is independent of reserved concurrency. Check actual Sydney quota with `aws lambda get-account-settings --region ap-southeast-2 --query AccountLimit`. AWS requires leaving 100 concurrency units unreserved when allocating reservations. Leave reservation unset on low-quota accounts; both mappings and scheduler share account capacity with API and other functions. Request quota increase if capacity testing shows insufficient headroom. If optionally enabling reservation, cover combined SQS mapping caps plus schedule headroom. No provisioned concurrency. A reserved concurrency allocation is not provisioned concurrency or a recurring idle compute charge. Lambda max execution is 15 minutes; if provider jobs exceed limit, use documented async submission/polling; consider another worker compute only if required. Account concurrency and regional availability must be checked before provisioning. Do not create VPC/NAT for these public endpoints. Use CDK cross-stack dependencies carefully (avoid circular references); set explicit environment, names, deletion protection/retention for prod data and scoped policies. Use separate dev/prod configurations, DBs, buckets, pools and provider keys; no production data in tests. Account-level services/budgets may not be region-bound.

### Monitoring and alarms

Minimum: alarm on first unexpected worker error, provider authentication error, first visible DLQ message and JobDeadLettered >= 1; Lambda errors/throttles, SQS age/backlog, DLQ age and terminal failure count, worker DLQ-mode failures, scheduler missing heartbeat/failed target, oldest accepted job, expired leases, unknown attempts, stale reservations, ledger mismatch, provider 429s, spend and cost per successful generation. Custom DB metrics emitted by maintenance/worker; metrics missing vs zero handled deliberately. SNS sends alerts to operator. AWS Budgets alerts are not hard caps. Add a runbook for queue backlog, provider pause, unknown billing, dead-letter investigation, credential rotation, rollback and restoration.

### Cost model (planning, not procurement quote)

Earlier uploaded reports were priced for US East, then Mumbai, and later Cloudflare hosting. Those totals are superseded. **Do not reuse Mumbai rates as Sydney rates or assume Cloudflare Free.** Obtain a Sydney AWS Pricing Calculator estimate before deployment; document current regional SKUs, currency, account allowances and taxes. No fresh complete Sydney SKU quote was requested or completed for this handoff.

Baseline inherited for modelling only: 1–2 users, 500 jobs/month, 10k HTTP calls, 5 GB stored/downloaded, ~15 seconds worker duration; actual durations/storage accumulate and must be measured. At 1 GB worker and 256 MB API/200 ms, base generation/API compute is ~8,000 GB-s monthly before recovery/retries. Typically within recurring Lambda free usage if available. Other small service consumption may also be near zero; verify account-wide free allowance and paid overages. Vercel Pro previously budgeted ~$20 per paid deploying seat per month; recheck current seats, usage credits and commercial terms (end users are not seats). Neon Free previously 100 CU-hours/project and 1 GB storage; paid Launch previous reference $0.106/CU-hour + $0.35/GB-month, verify current plan. Polling every minute may keep DB awake (0.25 CU × 730h = 182.5 CU-h); 15-minute scans with 5-minute suspension consume ~60.8 CU-h even without user activity. Do not sacrifice recovery for a free tier; use paid compute if needed. S3 retains assets until deletion; default sample 5 GB usage assumption is for cost modelling. Measure transient/manifests/orphans/versioning separately; track actual storage, encoder runtime and egress. Log/metrics/alarms, SMTP/SMS if used, domains, taxes, paid CI, data transfer and provider fees separately.

| Cost category | Estimate formula / action |
|---|---|
| Lambda | max(0, total GB-s − available free GB-s) × Sydney architecture rate + paid requests |
| API Gateway | calls by API tier × Sydney rate |
| SQS | send/receive/delete/empty polls/retries × regional rate after allowance |
| S3 | retained GB-month × Sydney Standard rate + requests + paid transfer |
| Cognito | active users and identity category by current plan; messaging extras |
| Neon | active CU-hours × current plan rate + storage/history/transfer |
| Vercel | Pro base/paid seats + usage overage |
| AI | sum of actual per-attempt token, duration or clip usage + provider fees, including failed/unknown exposure |

Record measured monthly budget after spike. For dev use mock providers; configure AWS/Neon/Vercel alerts plus hard application-level caps before enabling any paid inference. No claim of an exact monthly INR bill in this file.

## 16. Local development, configuration and CI/CD

Root Docker Compose runs local PostgreSQL for development and tests. Keep DB migrations repeatable. Use mock provider and local queue dispatch abstractions for unit tests; real AWS integration requires authorized sandbox. Do not claim local Express server alone exercises worker/recovery. Provide local scripts for running worker/maintenance or a deterministic integration harness. Test AWS-specific events in sandbox before deployment.

Suggested independent commands (implement package scripts before documenting them as runnable):

```bash
# root
 docker compose up -d postgres
# backend
 cd backend
 pnpm install
 pnpm db:migrate
 pnpm dev               # Express localhost:5000
 pnpm test
 pnpm test:integration
 pnpm typecheck
 pnpm build
# frontend (separate terminal)
 cd frontend
 pnpm install
 pnpm dev               # localhost:3000
# infra (separate terminal)
 cd infra
 pnpm install
 pnpm test
 pnpm cdk synth
```

Use separate terminal working directories; root `docker compose` and `cd` paths are examples. Never auto-run `cdk deploy` or paid provider scripts. Add a clear explicit live-spike guard.

Backend `.env.example` (placeholders, not secrets):

```dotenv
NODE_ENV=development
PORT=5000
AWS_REGION=ap-southeast-2
DATABASE_URL=
DATABASE_DIRECT_URL=
COGNITO_USER_POOL_ID=
COGNITO_CLIENT_ID=
COGNITO_ISSUER=
FRONTEND_URL=http://localhost:3000
S3_BUCKET_NAME=
SQS_QUEUE_URL=
SQS_DLQ_ARN=
SQS_GENERATION_ARN=
MAINTENANCE_INTERVAL_MINUTES=15
JOB_DISPATCH_DEADLINE_MINUTES=30
TTS_RECONCILIATION_MINUTES=15
MAX_RECONCILING_JOBS_PER_ORG=2
# HMAC digest key versions and encoder settings supplied securely/configured per environment
SSM_PARAMETER_PREFIX=/film-assets/dev
GEMINI_API_KEY=
OPENROUTER_API_KEY=
PROVIDER_MODE=mock
LIVE_GENERATION_ENABLED=false
LOG_LEVEL=info
```

Production uses SSM values for DB/provider credentials, IAM execution roles for AWS; do not inject plaintext secrets into CDK outputs or frontend. Use Zod env schemas per handler so unrelated credentials are not required/accessible. All numeric business thresholds configurable and validated. Frontend public values:

```dotenv
NEXT_PUBLIC_API_URL=http://localhost:5000
NEXT_PUBLIC_AWS_REGION=ap-southeast-2
NEXT_PUBLIC_COGNITO_USER_POOL_ID=
NEXT_PUBLIC_COGNITO_CLIENT_ID=
NEXT_PUBLIC_COGNITO_DOMAIN=
```

Use Vercel environment configuration for approved origins and production API. Never place provider/DB credentials in NEXT_PUBLIC variables. CI: path filters for `frontend/**` and shared API contract changes; backend changes `backend/**`, `infra/**`, contract and workflow; run lint/typecheck/tests/build, generate/check OpenAPI drift and CDK assertions/synth. Use GitHub OIDC for AWS deployment roles with environment approval and no static AWS keys. During phase development, the operator personally initiates any AWS deployment workflow. Apply backward-compatible DB migrations as controlled release step; don't migrate on Lambda cold start. Vercel Git integration or CI deployment (choose one to avoid double deploy). Configure root directory `frontend`, appropriate build command and independent lockfile. Preview deployments use dev API/auth or approved callback origins, not production credentials. Run smoke tests against a dev/isolated worker before allowing a new version to consume production messages; keep known-good rollback version, mapping pause/resume runbook and compatible migrations. Run smoke tests after deploy. Keep rollback/runbook; don't revert destructive migrations automatically.

## 17. Test strategy and definition of done

Use actual PostgreSQL with Testcontainers for transaction/locking tests; mocks alone cannot prove financial correctness. Unit tests for estimator arithmetic, normalization, request hashes, state transitions and error classification. Integration tests for API auth/tenant scope, idempotent grants/reservation/settlement, direct dispatch, DLQ and recovery. Mock provider and AWS clients for fault injection; authorized real cloud smoke tests validate IAM, event mappings, Cognito/JWT/adapter, S3 CORS and alarms. Browser tests for sign-in, estimate, generation/history, playback/download, credit display/admin. Use targeted concurrency tests and basic smoke tests; extensive k6 load tests and chaos tooling deferred until scaling. Do not load-test paid external APIs without approval.

Definition of done: implemented code (not only files/stubs), migrations, tests passing, typecheck/lint/build passing, updated contract/docs, explicit failure behavior, no secrets and deployment/config validation for cloud tasks. Do not mark a task as complete merely because a plan exists. Pending provider spikes, account provisioning, approvals and unrun tests remain unchecked. Record evidence in progress log.

## 18. Living implementation checklist

The original planning baseline had all boxes unchecked. Current completion evidence is recorded in §20 and SESSION_LOG.md. Check only the specific items completed and verified. Start with Phase 0, then Phase 1 and subsequent backend foundation; stop before implementing full frontend until foundation accepted. A phase is complete only when its gate passes; dependencies and team review may change order. SFX/BGM are in the production release (Phase 8).

### Phase 0 — Repository and local foundations

- [x] Inspect repo, establish root structure and Git ignore/README; preserve actual files.
- [x] Initialize independent backend and infra TypeScript/pnpm packages; minimal frontend directory or skeleton only.
- [x] Pin runtime/package versions; strict TS, lint, format, scripts and lockfiles.
- [x] Configure local PostgreSQL Docker Compose, test env and mock provider mode.
- [x] Add env validation, configuration defaults, structured logging and error model.
- [x] Create Express app/server separation and health endpoint; Supertest verifies it.
- [x] Establish OpenAPI contract generation and CI path filters.
- [x] Record decisions, open questions, approved budgets and deployment authorization requirements.

**Gate:** clean install, local health endpoint, typecheck/lint/tests/build and reproducible local DB setup.

### Phase 1A — AWS infrastructure definitions and local infrastructure tests

- [x] Implement CDK Sydney environment with API Gateway, Lambda entry points, SQS/DLQ, private S3, Scheduler, IAM, SSM references and CloudWatch/SNS.
- [x] Ensure handler entry points/bundles compile; use minimal non-production handlers until business modules ready.
- [ ] Configure Cognito email/password, verification and Google OAuth/PKCE public app client, callbacks and route authorizers.
- [ ] Configure dev/prod isolation, OIDC deployment roles, data retention policies and account quotas; verify Sydney concurrency and synth with reservation omitted by default.
- [x] Add CDK assertions: region, private bucket, no NAT, queue timeout/retention, scoped roles, schedules and alarms.
- [ ] Verify Neon Sydney project/plan, pooled and direct TLS connections, migrate local DB and prepare dev DB credentials.
- [ ] Set actual regional pricing/budget alerts and live-generation disabled by default.
- [ ] Synthesize infrastructure successfully. The operator manually executes the dev AWS deployment and any smoke tests that change live AWS state. Live read-only checks by the agent require explicit approval.

**Gate:** CDK synth/tests, known configuration, secure dev infrastructure verified when deployed. No paid inference.

Local Phase 1 synthesis and assertions are verified. Google and exact hosted frontend settings, the regional cost estimate and budget notifications, the direct Neon path, dev deployment and live smoke tests remain open. The operator reported 400 total and 400 unreserved Lambda concurrency, two existing budgets, and an absent dev toolkit stack. See the Phase 1B session record. Both queue mappings and the schedule default to disabled for the wiring-only worker. See the [operator handoff](infra/README.md).

### Phase 1B — Local development environment and emulation

Use the approved local-first architecture in ADR 0002 and LOCAL_DEVELOPMENT.md. Local acceptance includes isolated startup, repeatable seed/reset, SDK storage/queue probes, signed access tokens, native encoding and bundled handler invocation. The local gate passed on Linux amd64, including the full reset/seed lifecycle and two handler smoke tests in the ARM64 runtime under QEMU. Track service-specific limitations separately. Deferred deployment does not block local milestones. The Phase 1A operator runbook remains the deployment procedure.

### Phase 2 — Database schema and migrations, identity and API

- [x] Create initial Drizzle schemas, constraints, indexes and migrations; migration rollback/forward strategy documented.
- [x] Implement DB transaction abstraction and pooled connection setup; migration role separation.
- [x] Implement signed local JWT verification, trusted API Gateway claims handling, tenant authorization and request ID middleware. Local gateway and Lambda adapter tests passed. CDK assertions cover the deployed JWT authorizer configuration.
- [x] First-login transactional profile + personal org + membership + zero credit account; no default project.
- [x] Personal organization only, team-ready membership schema and tenant isolation tests; team endpoints/UI absent.
- [x] Admin bootstrap/RBAC/audit and account controls; no self-escalation.
- [x] Implement paginated profile/org/project/job/artifact/balance contracts and consistent errors; optional projects, project CRUD, tenant constraints and lifecycle.
- [x] Add OpenAPI schemas and generated contract verification.

**Gate:** local real PostgreSQL, signed authorization and cross-tenant checks passed. The deployed Cognito authorizer and Neon roles keep their separate live acceptance gate. The verified event path uses trusted API Gateway claims in AWS. See the session evidence.

### Phase 3 — Financial foundation and durable job engine

- [x] Implement versioned pricing, deterministic integer estimator and max-authorized-credit checks (no stored quote).
- [x] Implement idempotent audited manual grants, immutable ledger, credit accounts and reservations.
- [x] Implement atomic local credit settlement and exactly-once release on the verified mock Worker paths.
- [x] Add atomic credit reservation, ACTIVE check for supplied projects, one active job and separate reconciliation limit, ledger and idempotent durable job creation.
- [x] Reserve budget exposure at local mock provider submission under the UTC monthly cap.
- [x] Implement direct bounded SQS dispatch after commit, accepted-job redispatch cooldown and recovery in the local stack.
- [x] Implement local atomic claims, attempt records, execution tokens, lease fencing and terminal failure guards.
- [x] Complete the five-state lifecycle for the local mock with fenced WAV publication and terminal settlement.
- [x] Implement local mock budget exposure, expense recording, and persistent provider pause.
- [x] Mock the worker, persist WAV and verified manifest, publish one asset and settle credits atomically in the local stack.
- [x] Implement local 15-day automatic purge, physical removal verification and creative-data erasure.
- [x] Implement local same-worker DLQ terminal refund and scheduled recovery for dispatch, expired leases and WAV checkpoints.
- [x] Add local scheduled financial and storage invariant checks.
- [x] Apply the fixed local mock reconciliation deadline, separate the active and unresolved job limits, and preserve unknown expense after customer refund. Duplicate, expired and stale deliveries cannot resubmit or recharge. The synthesized DLQ has no redrive back to the main queue.
- [x] Run the Phase 3 local concurrency, failure-injection and accounting checks against PostgreSQL 17.7 and the AWS Emulator.

**Local gate:** the mock generation path, durable recovery, verified erasure and scoped financial tests passed independent phase re-review. Operator approval is pending. [Phase 3 evidence](docs/plans/phase-3.md)

**Deferred verification:** Phase 4 owns live provider quotas, spend controls, provider-specific deadlines and approved dev Worker execution. Phase 7 covers production recovery, monitoring and retention. The applicable §19 acceptance items remain open.

### Phase 4 — Gemini TTS backend vertical slice

The initialization baseline and candidate contract are recorded in the [Phase 4 plan](docs/plans/phase-4-gemini-tts.md) and [provider spike record](docs/provider-spikes.md).

- [x] Run the authorized provider spike and record the model, endpoint, direct HTTPS transport, published rate card, native WAV, usage, timeout, idempotency, and recovery evidence.
- [ ] Record the deployed Google project tier and active rate quotas. Verify quota and spending controls for the hosted preview.
- [x] Record the approved dev credit defaults, refund and unknown-cost behavior, and USD 10 monthly PostgreSQL cap.
- [ ] Approve commercial credit denomination and multiplier.
- [x] Implement Gemini TTS adapter and configurable prebuilt voice catalog; validate payload/output, native WAV handling and bounded output.
- [x] Enable only explicitly validated models; test adapter failure/unknown behavior with mocks.
- [x] Preserve the original generation inputs on each new job and erase them through verified purge.
- [x] Persist real provider usage and verify rate-card expense accounting in the authorized emulator run.
- [ ] Verify recording late provider cost evidence after a customer refund. Invoice matching remains deferred at the operator's direction.
- [x] Verify approved hosted dev API admission, queue execution, private S3 WAV/manifest integrity and credit settlement. [Sydney evidence](docs/phase-4-dev-handoff.md#verified-sydney-one-job-execution)
- [x] Verify original WAV download from the operator’s signed-in frontend for the completed Sydney job. [Operator evidence](docs/phase-4-dev-handoff.md#verified-sydney-one-job-execution)
- [x] Verify playback in the browser player for that WAV. [Operator evidence](docs/phase-4-dev-handoff.md#verified-sydney-one-job-execution)

The [local emulator run](docs/plans/phase-4-gemini-tts.md#signed-api-and-emulator-evidence) covers signed admission and replay, queue acknowledgment, PostgreSQL accounting, private WAV and manifest storage, and playback. Operator-approved local credit defaults and published-rate metering were used. Invoice reconciliation is deferred at the operator's direction. Cloud setup, account limits and commercial pricing remain open.

**Gate:** TTS backend works reliably and pricing is backed by real evidence.

### Phase 5 — Frontend, admin dashboard and internal beta

The staged Cognito email/password and read-only workspace milestone passed local browser fixtures. Hosted Vercel sign-in and CORS acceptance are pending. The following items cover the full phase.

- [ ] Implement Next.js shell, Cognito Google/email signup/login/logout, password reset and verified sessions.
- [x] Implement and verify locally the verified Cognito email write by issuer and subject, including existing users with NULL email. See the [production handoff](PRODUCTION_HANDOFF.md#1-persist-verified-cognito-email).
- [ ] Integrate typed API client, TanStack Query, personal organization context (no switching/invitations UI).
- [ ] Build TTS form, live estimate, authorization confirmation, generation status polling/history.
- [ ] Build project creation/selection, flat artifact library, title edits, WAV playback/download, browser MP3 feasibility, recycle bin and credit views.
- [x] Verify local project archive/unarchive and trash/restore, clip rename and trash/restore, and browser MP3 export in Chromium. [Local evidence](docs/plans/frontend-asset-lifecycle.md#local-evidence)
- [ ] Build admin user/org management, manual grants, audit, pricing/model controls, jobs/failures and provider cost dashboards.
- [ ] Deploy Vercel commercial plan with root `frontend/`, correct environment/CORS/callbacks.
- [ ] Minimal Playwright smoke tests, accessibility basics, error/empty/loading states, mobile/desktop layout.
- [ ] Conduct 1–2 user controlled beta, observe provider cost, latency, queue/backlog and database consumption.

**Gate:** complete TTS user experience and admin controls in beta; no public paid inference until release gate.

### Phase 6 — Tentative Voice Design release

- [ ] Verify Gemini voice creation/preview/reuse/delete, supported model, quota/expiry and cost; team explicitly approves scope.
- [ ] Implement org-owned voice schema/lifecycle and voice-design adapter through same project-targeted job engine; keep reusable voice identities separate from audio artifacts.
- [ ] Implement feature-gated voice creation UI, audition, list, selection, deletion and expiry warnings.
- [ ] Test provider resource ambiguity and ownership; enforce quotas and billing.
- [ ] Run end-to-end tests and approve before enabling.

**Gate:** Voice Design either verified and enabled or explicitly deferred; TTS must remain usable independently.

### Phase 7 — Production hardening and public release

- [ ] Complete all required failure scenarios, auth/tenant tests and deployment smoke tests.
- [ ] Validate backups and restore, monitoring alarms, recovery runbook, security review, secrets rotation and admin MFA.
- [ ] Verify commercial output rights, privacy/data retention, user terms and acceptable-use restrictions.
- [ ] Verify budgets, rate limits, signup abuse controls, no default paid credits and real pricing snapshots.
- [ ] Confirm operational owner, first-failure alarms, queue mapping pause/resume, rollback and manual reconciliation procedures.
- [ ] Verify Google OAuth and default email quota/error UX; review email capacity before expanding email/password signup (SES deferred, not MVP provisioning).
- [ ] Run targeted concurrent mock generation and verify provider quota behavior within approved limits; defer full k6 load suite.
- [ ] Obtain public launch approval and enable only validated services.

**Gate:** team approves production readiness; public signup does not imply credits or uncapped generation.

### Phase 8 — SFX and BGM (production release)

- [ ] OpenRouter SFX spike; validate actual dedicated output/quality, rate, rights, endpoints and cost.
- [ ] OpenRouter BGM spike; validate model duration, pricing and availability.
- [ ] Implement adapters and pricing meters; no new credit engine.
- [ ] Add forms, previews, asset categorization and feature flags.
- [ ] Integration, cost/retry and end-to-end tests; approve rollout independently for each service.
- [ ] Measure workloads before introducing separate queues, container workers or other infrastructure.

### Phase 9 — Later team and scale features (not MVP)

- [ ] Add team creation, invitations, workspace switching and roles using existing org/membership schema; review RLS and tenant isolation.
- [ ] Decide payment/top-up/subscription and commercial credit policy; extend existing ledger, not a second accounting system.
- [ ] Add generalized outbox, separate worker modes/functions, dedicated queues, rate-limit store, provider fallback or longer workers only when measured requirements justify them.
- [ ] Add full load testing, advanced analytics and other media types only after product scope approval.

### Approved project/artifact implementation tasks (execute in existing phases, not a new deployment)

- [ ] Phase 2: Implement optional project associations, single-WAV assets, same-org foreign keys and recycle-bin lifecycle.
- [ ] Phase 2: Implement project CRUD, cursor pagination, archive, recycle-bin contracts and tenant authorization.
- [x] Phase 3 admission: Verify versioned HMAC on replay after simulated input erasure and local key rotation.
- [x] Verify local replay after Worker purge using retained HMAC evidence.
- [ ] Validate digest retention and rotation in the deployment environment.
- [x] Phase 3 local: Verify the mock PCM WAV format and hard output cap.
- [ ] Phase 4: Verify native provider WAV format and benchmark Worker resources.
- [x] Phase 3 local: Implement an immutable WAV checkpoint, verified manifest and fenced recovery that preserves expense evidence.
- [x] Phase 3 local: Implement durable project/asset deletion, child/attempt cleanup, creative erasure and orphan monitoring.
- [ ] Phase 5: Unified audio library, optional project selection, recycle bin and feasibility-gated browser MP3.
- [ ] Phase 7: Document digest-key retention, failed-input privacy policy, backup/provider retention and verify cleanup under failure.

## 19. Failure and acceptance test checklist

Keep separate from implementation checklist. Use real PostgreSQL for concurrency/transactions and fault injection for external effects; mark only actual passing tests with evidence.

### API, identity and financial invariants

- [x] Duplicate request with same key returns same job/reservation; different canonical payload returns conflict.
- [ ] Concurrent first-login requests create exactly one personal organization.
- [x] Concurrent admission and grant replays preserve the customer credit balance and ledger.
- [x] Concurrent mock submission authorizations enforce the platform budget and include prior-month open exposure.
- [ ] Verify approved provider quota and budget behavior in the deployed environment.
- [x] Admin grant replay is idempotent; unauthorized grants denied.
- [x] Mid-transaction failure rolls back reservation, job and ledger.
- [ ] Settlement and release race: only one terminal transition; duplicate refund harmless.
- [x] Verified local output below the reservation releases excess credits. Higher usage cannot charge more than the original hold.
- [x] The local ledger observation detects a deliberate wallet mismatch without silent repair.
- [ ] Expired/wrong issuer/wrong client/ID token rejected; forged roles denied.
- [ ] Cross-org jobs, voices, assets and signed URLs denied; revoked member denied.

### Queue / execution / provider failures

- [x] DB commit succeeds but immediate dispatch fails; maintenance dispatches accepted job.
- [x] A missing SQS acknowledgment record permits same-job redispatch after the cooldown.
- [x] Duplicate dispatch causes one fenced claim.
- [x] A message can arrive before the dispatch timestamp update while the job and hold are already committed.
- [x] Early message delivery can claim the ACCEPTED job.
- [x] Two or more local Workers racing for the same job produce one current claim and one mock submission.
- [x] An expired PREPARED attempt is fenced and becomes eligible for a fresh claim before dispatch expiry.
- [x] An expired SUBMITTING attempt becomes unknown and cannot invoke the mock again.
- [ ] Lease expires; stale worker cannot submit/finalize or override newer execution owner.
- [ ] SQS message lost/expired; durable recovery schedules replacement.
- [ ] Provider explicit non-billable 429 -> terminal failure/refund; no automatic provider retry.
- [ ] Provider 5xx/timeout after acceptance -> reconciliation, not assumed free failure.
- [ ] Provider succeeds but worker crashes before persisting output -> recover or unknown, not blind regenerate.
- [x] Recover a complete local checkpoint after database settlement rollback without another mock submission. A missing manifest prevents publication and the deadline releases the hold.
- [ ] DLQ receives eligible current job -> FAILED and release atomically, then message acknowledged; stale DLQ cannot fail completed job or active lease.
- [x] The local DLQ retains a delivery after a failed database transaction. Redelivery releases the hold once.
- [x] Duplicate local DLQ delivery after refund leaves the terminal job and original release intact.
- [ ] Same worker routes main/DLQ/scheduled events correctly; no AI call in DLQ or scheduled branch; capacity headroom tested.
- [ ] Old queue message delivered after refund -> no recharge or reopen; new user job required.
- [ ] Maintenance duplicate/overlap -> consistent state; missed run alarm works.
- [x] Unknown mock exposure survives the customer deadline refund. Stale results cannot change settlement or expense.
- [ ] Verify authorized recording of later provider cost evidence without customer recharge.
- [ ] Ambiguous TTS does not occupy active generation slot; unresolved-job cap enforced under concurrent admission; 15-minute reconciliation deadline is not extended by scans.
- [ ] Provider credential failure pauses admission and redispatch; new requests reserve no credits, queued unsubmitted jobs fail/refund without burning retries; in-flight cost retained.
- [ ] Low-concurrency deployment synthesizes without reservation; test API/DLQ/scheduler capacity and operator pause/rollback.
- [ ] First DLQ delivery alerts even if immediately drained; duplicate alert does not duplicate refund.

### Security, storage and operations

- [x] Verify Cognito access tokens through deployed API Gateway and confirm Lambda claim propagation during approved cloud acceptance.
- [ ] S3 public access blocked, unauthorized signer requests rejected, direct signed downloads work.
- [ ] Asset deletion persists across crash and retries; successful asset is not accidentally expired.
- [ ] Orphan cleanup cannot delete recoverable or finalized output; stale workers cannot resurrect deleted assets.
- [ ] No secrets, tokens, prompts or signed URLs in logs/queues/client bundles.
- [ ] Provider quotas and budget cap hold under concurrent load; disabled provider cannot be called.
- [ ] CloudWatch/SNS alerts and failed maintenance/DLQ alerts verified in sandbox.
- [ ] Backup/restore and backward-compatible deployment tested.
- [ ] Google OAuth verified-email path works without redundant verification email; default sender quota errors handled without bypassing verification or account recovery.
- [ ] Full TTS sign-in -> grant -> estimate -> generation -> playback/download -> ledger workflow passes.

### Project, artifact and storage acceptance tests (approved contract)

- [ ] Concurrent first login creates exactly one set of four records and no default project.
- [ ] Cross-org/project IDs, mismatched asset/job/attempt IDs and unauthorized WAV access denied at API and DB constraints; PATCH cannot move ownership.
- [ ] Concurrent project delete vs admission/claim/finalization cannot publish after pending; project delete with any active/reconciling job returns 409 without hiding project.
- [ ] Oversized output fails and publishes nothing. Terminal failures and duplicate DLQ release credits once.
- [x] Successful local mock TTS creates one logical asset and one original WAV whose metadata matches the bytes.
- [x] Verify this with the approved real TTS provider. The signed emulator run stored one original Gemini WAV and verified the manifest, checksum and download.
- [x] Recover the verified mock WAV after injected finalization rollback under a fresh fence without inference or a deadline extension.
- [ ] Stale worker cannot overwrite immutable WAV, finalize partial assets or resurrect deleted objects; late uploads swept as orphans.
- [x] A presigned local GET returns all original generated WAV bytes.
- [ ] Verify that the deployed API denies new WAV URLs after trash and permanent deletion.
- [x] Partial cleanup in the emulator leaves purge pending. Retrying preserves replay evidence and retained moved assets.
- [x] After local purge, matching replay works without plaintext, changed input conflicts, and a missing historical key fails without creating a new job.
- [ ] WAV processing meets target Worker memory, size and deadline constraints.
- [x] Local inventory reports measured bucket bytes, retained-object mismatches, orphan count and pending deletions without adjusting balances.
- [ ] Verify deployed inventory, alerting and log privacy.

## 20. Progress log (append-only session summaries)

| Date | Phase/task IDs | Evidence / commands | Results / blockers | Next action |
|---|---|---|---|---|
| 2026-12-07 | Planning | PROJECT_CONTEXT.md generated from prior handoff and final user decisions | No implementation or deployment performed; all checklist items unchecked | Begin Phase 0 and Phase 1; verify real repo |
| 2026-12-07 | Product context revision | Expanded Section 1 with product vision, service catalog, personas, feature inventory, user journey and release boundaries | Documentation only; no code, tests or deployment; checklist unchanged | Begin Phase 0 and Phase 1 |

| 2026-12-07 | Simplified MVP revision | User confirmed personal-only MVP, public signup/manual credits, TTS first, unknown outcome refund; revised to two Lambda deployments and terminal DLQ handling | Documentation only; all implementation and test tasks unchecked; proposed scheduling/capacity defaults need sandbox validation | Begin Phase 0/1 with mock generation and verify failure paths |

| 2026-12-07 | Operational safeguards revision | Short ambiguity window, active-job exclusion, optional concurrency reservation, provider pause/rollback and first-DLQ alert; Google-first with SES deferred | Documentation only; no account quota or provider integration tested; all new tasks unchecked | Begin Phase 0/1 |

| 2026-12-07 | Approved project/artifact contract | Integrated supplied §3.1 and aligned model, API, storage/encoding, deletion, workflow and checklist | Documentation only; no code, migrations, provider tests or deployment performed | Implement in existing phases; validate encoder and retention policies |

| 2026-12-08 | Phase 0 local foundations | Three clean frozen installs, format/lint/typecheck/build, OpenAPI drift, 3 unit + 1 local PostgreSQL integration tests and compiled health smoke passed | Phase 0 local gate passed; CI workflows validated locally, hosted run pending | Operator review; stop before Phase 1 |

| 2026-12-08 | Phase 0 development connection | Authorized Neon SELECT 1 and dev:neon startup smoke passed | Existing backend environment used; local CI isolation retained | Operator review |

| 2026-12-08 | Phase 0 runtime update | Node 26.14.0 frozen installs and checks passed across all packages; 3 unit + 1 integration test and contract reproduction passed | Node 26 LTS chosen for both planned Lambdas in ADR 0001; hosted CI and Lambda checks pending | Review runtime upgrade |

| 2026-12-08 | Phase 1 local AWS foundation | Sydney CDK and Lambda bundles, local CI wiring, 7 CDK assertion tests, 2 bundle tests, 3 unit tests and 1 local PostgreSQL test passed | Credential-free strict synth passed. Account quotas, costs, Google/Neon settings, dev deployment and smoke tests remain open | Operator preflight and dev deployment per infra/README.md |

| 2026-12-08 | Phase 1B local-first environment | Compose lifecycle, local SDK/JWT/audio/queue suite, ARM64 bundle smoke, previous CDK assertions and strict synth passed | Deployment deferred. Owner-reported AWS setup is in SESSION_LOG.md | Review before separate Phase 2 assignment |

| 2026-12-09 | Phase 2 input audit | Reviewed four supplied assets. PostgreSQL 17.7 loaded the reference SQL and confirmed projectless admission and same-org cross-project artifact placement. The generated Drizzle migration failed on bigint identity DDL | Supplied designs require reconciliation with §3.1 before implementation | Align Phase 2 contracts and fixtures against the approved spec |

| 2026-12-09 | Phase 2 local foundation and 15-day retention | Fresh PostgreSQL 17.7 migrations, guarded seed, signed API, installed schema and bigint/lifecycle tests passed | Physical and automatic purge belong to Phase 3. Live integration remains deferred | Review Phase 3 proposal |

| 2026-12-09 | Phase 3 admission | 6 unit, 6 Phase 3 PostgreSQL, 2 Phase 2 PostgreSQL, 1 baseline PostgreSQL, 2 Lambda bundle and 7 CDK tests passed. Signed local gateway/emulator, fresh migrations and seed, OpenAPI generation and strict synth passed | Pricing, audited grants and durable reservation verified with mock fixtures. Dispatch, Worker recovery, settlement, purge and cloud gates remain open | Review admission before post-commit dispatch and repair |
| 2026-12-09 | API developer documentation | Ran the signed curl walkthrough, checked committed PostgreSQL records and verified the emulator WAV header | Developer guide linked from README and local runbook. Documentation only | Review admission before post-commit dispatch and repair |
| 2026-12-09 | Phase 3 dispatch and repair | Baseline passed before edits. Final 7 unit, 10 Phase 3, 2 Phase 2, 1 baseline PostgreSQL, 2 Lambda and 7 CDK tests passed. Signed API, emulator, and isolated bundled Worker probes passed | Initial dispatch is post-commit, failed sends are recoverable, and overdue unclaimed admissions refund once. Local queue sends are opt-in. Cloud verification and Worker claims remain open | Review dispatch before fenced claims and provider expense |
| 2026-12-09 | Phase 3 fenced execution and provider expense | Dispatch baseline passed before edits. Final 8 unit, 16 Phase 3, 3 earlier PostgreSQL, 2 Lambda and 7 CDK tests passed. Fresh fixture and bundled Worker probe passed | Local provider expense and fencing verified. WAV settlement, DLQ resolution and cloud acceptance remain open | Review fenced execution before WAV settlement and DLQ recovery |
| 2026-12-09 | Independent review gate for Phase 3 fenced execution | Read-only medium review found two blockers. Migration 0007, the runtime-role queue test and related fixes passed 21 Phase 3 tests and independent re-review | No remaining review blockers. Operator approval is pending | Stop before WAV settlement and DLQ recovery |
| 2026-12-09 | Phase 3 WAV settlement and DLQ recovery | Prior 21 Phase 3 checks passed. Final 9 unit, 26 Phase 3, 3 earlier PostgreSQL, 2 bundle and 7 CDK checks passed | Local immutable checkpoint recovery, atomic WAV settlement and DLQ refund verified. Independent review now occurs per complete phase | Automatic expiration and verified physical cleanup |
| 2026-12-09 | Phase 3 verified purge and independent phase review | Final 9 unit, 32 Phase 3, 3 earlier PostgreSQL, 2 Lambda bundle and 7 CDK tests passed. Independent re-review cleared the storage, cleanup and incident findings | Local phase ready for operator approval. Live verification remains deferred | Await approval before Phase 4 |
| 2026-12-09 | Phase 3 checklist and API documentation | Reviewed implementation evidence and reran 3 selected settlement, DLQ and purge tests. Checked Bash examples and links | Local implementation checklist reconciled. Unverified deployment and additional acceptance checks remain open | Await operator approval before Phase 4 |
| 2026-12-09 | Phase 4 initialization | 9 unit and 32 Phase 3 integration tests passed. Reviewed the public Gemini TTS contract and published rates | Operator approved initialization. Provider capability and billing remain unverified | Authorize and scope the dev provider spike |
| 2026-12-09 | Phase 4 spike preparation | 14 unit tests passed, including 5 loopback probe cases. Backend lint, typecheck and format passed | Prepared one-request REST probe and documented WAV and billing checks. Live evidence remains open | Confirm dev Gemini project, operator and call and spending limits |
| 2026-12-09 | Phase 4 authorized Gemini sample | One HTTP 200 response, 1.900-second native PCM WAV and reported token totals. Digest and audio decode verified. 14 unit tests passed | Native format confirmed for one sample. Actual charge, account quotas, SDK and recovery remain open | Reconcile billing and document the pricing policy |
| 2026-12-09 | Phase 4 billing observation | Operator reported 7 input, 31 output and USD 0.08 spent. Probe response recorded 7 input and 48 output | Recorded both sources. Neither token count reconciles to USD 0.08 at the published Standard rates | Match the project, Gemini SKU and reporting window before setting the pricing policy |
| 2026-12-09 | Phase 4 Gemini emulator integration | 17 unit, 35 Phase 3, 2 Phase 2, 1 PostgreSQL baseline and 2 bundle tests passed. Signed API and emulator checks verified one live Gemini job and capped settlement | Local Gemini flow verified and switched off after the paid call. Published-rate metering uses local credit defaults. Invoice matching is deferred | Prepare approved dev infrastructure and acceptance |
| 2026-12-10 | Phase 4 deployed-dev preparation and independent review | 22 unit, 39 local Phase 3, 2 Phase 2, 1 PostgreSQL baseline, 2 Lambda bundle and 8 CDK checks passed. Independent re-review cleared repository findings | Operator placed the PostgreSQL monthly cap on hold. Deployed acceptance, quotas and metrics remain unverified | Resume the Sydney handoff when the operator lifts the hold |
| 2026-12-10 | Phase 4 dev budget default | Verified the USD 10 setup and limit-only update in a temporary PostgreSQL table | USD 10 per UTC month approved for deployed dev. Live setup and acceptance remain pending | Apply the cap during the operator's dev setup |
| 2026-12-10 | Immutable original generation inputs | Migration 0015 applied on PostgreSQL 17.7. 22 unit and 40 Phase 3 tests passed, along with prior backend and emulator checks | New jobs retain exact input and effective parameters. Verified purge clears both input fields and preserves replay | Resume deployed acceptance when separately authorized |
| 2026-12-10 | Phase 4 repository closeout | Final independent re-review of 0015 and the dev cap found no new blocker. 22 unit, 40 PostgreSQL/emulator, 2 bundle and 8 CDK tests passed. Both templates synthesized offline and the readback commands passed on the existing emulator job | Repository verification complete for current scope. The hosted acceptance gate remains open | Operator deploys Sydney dev and supplies quota, hosted smoke and monitoring evidence |
| 2026-12-10 | Phase 4 Sydney baseline | 9 CDK assertions, strict synth and live readback passed. `FilmAssets-dev` reached `CREATE_COMPLETE` with a 512 MB Worker. API health returned 200 and tokenless `/v1/me` returned 401 | Queue mappings, maintenance and paid generation disabled. Private bucket verified. Hosted acceptance remains open | Configure the isolated Neon dev branch and runtime settings. Verify 1,024 MB preview eligibility |
| 2026-12-10 | Phase 4 Sydney database and runtime configuration | Drizzle verified all 16 migration hashes, the USD 10 UTC monthly cap, the restricted pooled login and three KMS-encrypted parameters | No jobs or provider spend. Paid controls and triggers disabled. Lambda-role access and preview eligibility remain open | Verify the approved 1,024 MB Worker preview and hosted configuration |
| 2026-12-10 | Phase 4 Sydney Worker memory probe | Lambda rejected the authorized 1,024 MB update with a 512 MB ceiling. Readback matched the original Worker revision and returned HTTP 200 from health | Preview deployment remains blocked. Queue mappings, schedule and paid generation disabled | Resume the approved preview when the account accepts 1,024 MB, or review a separately approved memory change |
| 2026-12-10 | Phase 4 512 MB Sydney preview validation | 10 CDK assertions, strict synth, 22 backend unit, 41 PostgreSQL/emulator integration and 2 bundle tests passed. The largest native WAV fixture settled at 241,140 KiB peak test-process RSS | 512 MB dev preview validated locally. Hosted deployment, Lambda memory and runtime access remain open | Obtain live preview approval and verify the Sydney runtime with paid generation off |
| 2026-12-10 | Phase 4 hosted 512 MB Sydney preview | CloudFormation `UPDATE_COMPLETE`, health 200, tokenless route 401. Scheduled Worker completed Neon maintenance and S3 inventory at 129 MB and 515.38 ms | Paid controls off, zero jobs and provider expense. Authenticated API and alert delivery remain open | Verify Cognito test users, alerts and quotas before one separately authorized hosted job |
| 2026-12-10 | Phase 4 hosted browser auth and alert fixes | 10 CDK and 3 bundle checks, strict synth and live AWS update passed. Browser profile 200, preflight 204, ID token and foreign organization 403. CloudWatch published one test alert successfully | Paid controls off. Mailbox receipt and project-specific Gemini quotas pending. Inspected Vercel frontend source from GitHub | Begin staged frontend read-only integration after review. Verify quotas before requesting the hosted paid smoke |
| 2026-12-10 | Phase 5 staged workspace auth | Frontend lint, formatting, typecheck, OpenAPI drift, production builds and local Cognito/browser CORS fixture passed. Operator confirmed Sydney SNS alert receipt | Stable Vercel alias and hosted OAuth/API/S3 CORS acceptance pending. Paid Gemini disabled | Review the milestone and confirm the stable Vercel origin before applying the operator handoff |
| 2026-12-10 | Frontend API coverage follow-up | Compared all 28 OpenAPI operations. Fixed project pagination and exact credit display. Chromium covered detail reads, cursors, WAV download and auth/CORS | Hosted acceptance pending. Existing write and admin gaps documented | Review the audit and use the hosted smoke checklist after the approved operator changes |
| 2026-12-10 | Sydney closeout and paid Gemini handoff | Consolidated AWS and frontend evidence. Checked 20 shell examples and stubbed one-job activation ordering | Active Gemini project quotas, hosted ceiling, paid smoke and final deployed review remain open | Confirm the project limits and one-call ceiling, then execute the selected-job operator runbook |
| 2026-12-10 | Production Gemini request at USD 0.015 | Six focused ceiling/preview tests passed. Broader provider file exposed two payload assertion failures | Production preview is disabled. The priced 151,552 micro-USD exposure exceeds the requested 15,000 ceiling | Review request assertions and validate a production path and enforceable exposure bound before activation |
| 2026-12-10 | Accepted dev Gemini ceiling and production baseline guide | Corrected Gemini payload assertions. 43 targeted tests, 10 CDK assertions, strict offline production synth and 23 shell syntax checks passed | One dev job authorized at 151,552 micro-USD. Project quota and operator dispatch pending. Production paid activation requires a reviewed runtime path | Execute the one-job dev runbook and record evidence for deployed review |
| 2026-12-10 | Read-only production handoff | Traced Cognito email omission and production rollout gates. Reconciled prior test and cloud evidence | Email fix, production migration rehearsal, and hosted acceptance are pending | Start with the verified email path in [PRODUCTION_HANDOFF.md](PRODUCTION_HANDOFF.md) |
| 2026-12-10 | Profile email and offline production rehearsal | Six UserInfo tests, three PostgreSQL integration cases, browser smoke, 16 migration hashes and strict production synth passed | Hosted grant, email proof, dev paid smoke and production activation remain open | Apply the grant in the verified dev environment and perform operator browser acceptance |
| 2026-12-10 | Sydney dev email rollout | Scoped grant, API-only CDK deploy, hosted browser profile and Neon NULL-to-email readback passed. ID token and other org returned 403 | Paid controls off. Vercel-origin acceptance remains pending | Continue hosted frontend acceptance and the separately approved paid smoke |
| 2026-12-10 | Localhost dev Gemini browser admission | Opt-in estimate and confirmed job staging passed a browser fixture, with a returned UUID and idempotency key | Live pricing, selected-job execution and paid settlement remain pending. Hosted read-only rollout stays gated | Follow the [localhost smoke](docs/frontend-auth-handoff.md#stage-one-gemini-tts-smoke-from-localhost) |
| 2026-12-10 | Sydney dev Gemini pricing enabled | Installed v1 on isolated Neon. Localhost operator quote displayed 2 credits, preflight 204, wallet/budget mismatches zero | Paid controls off. Hosted execution and settlement remain open | Use the guarded one-job runbook |
| 2026-12-10 | Sydney dev Gemini selected-job smoke | One completed attempt, 3 credits settled, private WAV and manifest checksum verified, 553 micro-USD metered | Paid flags reset. Operator playback, Vercel acceptance and independent deployed review pending | Verify playback and close Phase 4 review |

| 2026-12-11 | Sydney signed-in WAV playback | At local HEAD `bd074b9`, the operator confirmed audible playback and successful download of the existing clip from localhost. Retained offline production template and 16-entry migration journal inspected | Provider tier and quotas, late-cost verification, deployed R7 review, stable Vercel domain and production targets remain open. Commercial Gemini pricing and billing deferred by the operator | Continue local frontend work when edits are specified |

| 2026-12-11 | Frontend asset lifecycle and MP3 | Chromium mock and local API smoke, frontend build/lint/typecheck, 10 PostgreSQL lifecycle and purge checks, and one scheduled Worker/emulator check passed | Five SQL-mock assertions failed against the unchanged backend. Hosted writes and MP3 rollout remain gated | Review browser compatibility and encoder distribution before hosted rollout |

| 2026-12-11 | Second authorized Sydney dev job | One SQS wake-up and one completed attempt. Three credits settled, 44 available and zero held, and 589 micro-USD metered. Both AWS paid controls reset and verified | Operator confirmed playback and WAV download of the second clip. Google billing remains unverified | Continue the open deployed review and hosted acceptance gates |

| 2026-12-11 | Sydney localhost library and MP3 preview | Signed-in browser fixture passed project creation, clip rename and MP3 export with intercepted API calls | Preview requires the registered localhost origin and Sydney dev API. Live browser acceptance and hosted rollout remain open | Verify under the authorized Sydney dev session |

| 2026-12-11 | Speak MP3 download and production library handoff | Operator verified the Sydney localhost library in the frontend and database. Build, lint, typecheck and browser downloads from Speak and Audio clips passed. ffprobe confirmed 128 kbps | Hosted library release needs production route controls and verified scheduled purge with paid generation off. Hosted MP3 needs browser and encoder distribution checks | Review the [production release checks](docs/plans/frontend-asset-lifecycle.md#production-handoff) |

| 2026-12-11 | Speak clip lifecycle | Browser smoke passed rename and trash in Speak, restoration in Audio clips and readback in Speak. Build, lint and typecheck passed | Same Sydney localhost opt-in and production lifecycle release gates apply | Verify during hosted library acceptance |

| 2026-12-11 | Duration-based dialogue planning approval | Recorded the approved billing and measured-output rules, chosen tokenizer path, operational defaults and per-milestone review gate | Exact-model count support, full-payload counting and cap enforcement still need separately scoped evidence | Complete tokenizer feasibility before implementation. Paid canaries require separate approval |

| 2026-12-11 | Non-inference TTS token verification | Approved the 24-turn, 12-call and 60-minute defaults. Exact-model spoken-text counts passed. Native Interactions envelopes were rejected and translated style annotations did not affect the count | Full-payload counting and the 6,963-token admission guard remain unresolved. No inference or AWS access ran | Resolve the input-accounting gate before implementation |

| 2026-12-11 | Duration-based dialogue local checkpoint | Approved full 8,192-input-token exposure model. Independent reviews cleared planning, quote/admission and fenced accounting. Queue recovery and late-cost tests ran in a 76-test local regression | Queue and late-cost review open. Gemini execution and verified final WAV delivery still pending | Clear review, implement Worker media path and verify locally before Sydney dev-preview |

| 2026-12-11 | Dialogue continuation and media adapter | Independent re-review cleared continuation, DLQ and late-cost reconciliation after 79 local tests. Adapter and native WAV primitives passed 38 focused tests | Adapter review pending. Worker storage, assembly, settlement and live gates open | Complete and verify the Worker media path before Sydney dev-preview |

| 2026-12-11 | Dialogue adapter re-review | 39 targeted tests passed after independent metering validation and remaining-frame transport and PCM limits. Re-review cleared both findings | No deployed Worker binding. Storage and final settlement open | Implement fenced checkpoint recovery and verified WAV assembly before local end-to-end acceptance |

| 2026-12-11 | Dialogue Worker storage, recovery and settlement | Migration 0021, local-only executor and segment purge. 780 unit and 73 PostgreSQL tests passed (29 dialogue), plus typecheck, lint, format and Drizzle checks. Independent review and re-review findings fixed | Deployed Worker unwired. Gates: DLQ refund without storage check, S3 timeout and assembly memory, IAM 403 on missing segments, inventory SQL on real PostgreSQL | Clear release gates, then prepare Sydney dev-preview under separate approval |

| 2026-12-11 | Local dialogue completion | Streamed final WAV, DLQ storage deferral (0022), local API, Worker and frontend dialogue. Backend unit 922, PostgreSQL 77, integration 191/192, frontend 43, infra 10. Two local end-to-end jobs settled from measured frames. Review found no blockers | Paid Gemini runs only via `scripts/local worker --gemini` for frontend-started jobs. Migration rehearsal on a v1 clone, deployed metrics and the paid canary remain | Operator tests dialogue in the local frontend |
| 2026-12-11 | Dialogue billing hardening | Real counts only for holds (503 before any hold), settlement crash tests at three points, migration rehearsal 0020→0022 on v1 data. Unit 929, PostgreSQL 85, integration 191/192. Re-review found no blockers | Credit denomination (§1), deployed wiring, alerts (§5), load test (§2), operator-run deploy and canary | Operator tests dialogue locally (Generate needs a key in backend/.env), then opens the PR |
| 2026-12-11 | Sydney dev-preview readiness audit | `d058fb7` and remote `main` at `b06fe64` have identical trees. Backend unit 939, PostgreSQL phase suites 85, scratch integration 192, native Lambda 4, frontend package test runner 5, and CDK 10 passed. Strict offline synth passed for dev-preview and production baseline | Dialogue remains local-only. The stock ARM64 harness fails on a missing gateway mount. The current deployed schema and Neon branch lifetime are unverified | Fix the ARM64 harness. For a v1 refresh, verify the Sydney dev target, rehearse its upgrade and apply migrations and runtime grants ahead of the Worker update |
| 2026-12-11 | Sydney dialogue preview implementation | 946 backend unit, 87 PostgreSQL phase tests, 192 scratch integration, 4 native and 3 ARM64 bundle checks, 6 frontend test files and 10 CDK assertions passed. The signed-in Chromium fixture selected two voices and received 202. Independent re-review cleared the local paid-off artifact | Actual branch upgrade, AWS deployment, live quota, S3/Worker bounds, paid canary and deployed review remain open | Operator verifies and migrates the isolated Sydney branch, then deploys with paid controls off using the [runbook](docs/phase-4-dev-handoff.md#sydney-dialogue-preview-upgrade) |
| 2026-12-11 | Live Sydney dev database upgrade | Applied 0016–0022 and runtime grants to the isolated branch after a rolled-back rehearsal. All 23 hashes matched. Both jobs and assets, credits and provider spend were preserved. Pooled runtime checks found zero wallet or budget mismatches | Sydney AWS deployment, hosted acceptance and separate paid canary pending | Operator deploys `FilmAssets-dev` with spending off |
| 2026-12-11 | Sydney AWS dialogue preview deployed | `FilmAssets-dev` reached `UPDATE_COMPLETE` in Sydney. Health returned 200 and tokenless profile returned 401. SSM confirmed paid generation, job selection and dialogue admission were off | Authenticated preview, scheduled Worker and hosted S3 acceptance remain open. Paid Gemini requires separate canary approval | Follow the [deployed acceptance steps](docs/phase-4-dev-handoff.md#deploy-the-preview-with-spending-off) |
| 2026-12-11 | Sydney paid dialogue preflight | Scheduled maintenance completed with zero wallet or budget mismatches or unknown attempts. The Gemini database control is enabled and unpaused. The December budget has 1,142 micro-USD committed and zero reserved | CountTokens secret and v2 pricing absent. No eligible dialogue job. Project tier and quota, hosted authentication and S3 remain open | Resolve the credential and pricing prerequisites before enabling hosted paid dialogue. [Production handoff](PRODUCTION_HANDOFF.md#current-checkpoint) |
| 2026-12-12 | Routine paid dialogue in Sydney dev | Focused review, 11 targeted tests, 10 CDK assertions and strict synth passed. API and Worker deployed, CountTokens validated, v2 billing installed and dialogue enabled for the test organization. The operator confirmed automatic clip generation without a selected UUID | Capture provider usage, settlement and measured WAV for the generated clip. Stable-origin acceptance and production release remain open | Use the [production handoff](PRODUCTION_HANDOFF.md#current-checkpoint) |
| 2026-12-12 | Production baseline preparation | Verified the live 13.92-second dev dialogue WAV, one attempt, 116-credit settlement and 3,148 micro-USD provider cost. All 948 backend unit, 37 dialogue integration and six migration rehearsal cases passed. Verified 23 hashes, runtime grants and strict offline production CDK | Confirm actual production Neon and AWS targets and HTTPS origin. Hosted browser and paid production activation remain open | Use the [production handoff](PRODUCTION_HANDOFF.md) |
| 2026-12-12 | Sydney production audio deployment | Production Neon committed all 23 hashes, v2 pricing and USD 25 UTC cap. `FilmAssets-prod` deployed with 512 MB Worker and automatic funded dialogue. API, private S3, Cognito and maintenance checks passed. Backend unit 952, frontend seven files and production build, CDK 11. Dev stack outputs and timestamp matched | Vercel cutover, first production account and credit grant, paid browser smoke and SNS email confirmation | Use the [live production handoff](PRODUCTION_HANDOFF.md#live-production-release) |
| 2026-12-12 | Voice Design accounting fixes | Migration `0024` preserves provider exposure with missing usage. The maintenance diagnostic includes known per-item cost for open and unknown attempts. 1,335 unit and 112 PostgreSQL tests passed, including the upgrade from `0023` | Live migration, Worker and hosted activation pending | Follow the [Voice Design release steps](infra/README.md#turn-on-voice-design) |
| 2026-12-12 | Production Voice Design schema and AWS preparation | Applied `0023`–`0024` and grants on production Neon after a rolled-back rehearsal. Verified all 25 hashes and zero wallet or budget mismatches as `film_runtime`. Strict offline CDK synth and 16 assertions passed | Live AWS diff and deployment, pricing, Studio import, and hosted activation pending | Review the [production AWS update](infra/README.md#update-the-existing-sydney-production-stack) |
| 2026-12-12 | Production Voice Design AWS update | CloudFormation reached `UPDATE_COMPLETE`. API health 200, unauthenticated profile 401, Vercel preflight 204, Worker invariants zero, new alarms installed, and dev stack unchanged | Inventory scan pagination and legacy-flag coupling block Voice Design activation | Fix both issues before [activation](infra/README.md#activation-sequence) |
| 2026-12-12 | Voice Design activation fixes | Prompted voice listing uses REST pagination. Scheduled redispatch and expiry keep-alive run with legacy generation off. 150 focused backend tests and 16 CDK assertions passed. Only the Worker code asset changes | Live Worker update, inventory readback and hosted activation pending | Use the [Worker update assembly](infra/README.md#update-the-existing-sydney-production-stack) |
| 2026-12-12 | Production Voice Design enabled | Worker update reached `UPDATE_COMPLETE`. Inventory listed 32 prompted voices. Accounting checks were zero. Runtime verified 1,200 credits per variant, three variants max, and USD 25 monthly budget. Production admission reads `true` | Studio voice import, Vercel build verification, funded browser smoke | Follow the [activation and smoke steps](infra/README.md#activation-sequence) |
| 2026-12-12 | Hosted Voice Design Keep fix | Operator confirmed production design, billed variant and preview. Fixed the hosted frontend gate for organization voice actions. Nine frontend test files and the production build passed | Vercel rebuild and hosted Keep and Speak retest. Studio import pending separately | Retry Keep on the existing candidate after the frontend rebuild |
| 2026-12-12 | Direct admin dashboard | Added `/admins` with role verification, workspace lookup, audited credit and account actions, and read-only operations. Verified local Chromium navigation and grants, 45 backend tests and 10 frontend test files | Backend and frontend deployment, hosted Cognito check, and separately scoped pricing and provider mutations | See the [admin dashboard plan](docs/plans/phase-5-admin-dashboard.md) |
| 2026-12-12 | Admin API deployed in Sydney production | API-only update reached `UPDATE_COMPLETE`. Health returned 200, both unauthenticated admin reads returned 401, and Vercel grant and account preflights returned 204. Worker, rollout flags, and dev stack matched their baselines | Vercel page deployment and signed-in administrator smoke | Open `/admins` directly after the frontend release |
| 2026-12-12 | Admin credit grant discoverability | Operator confirmed hosted dashboard and reported difficulty finding grants. Added a per-workspace grant button and recipient dialog. Desktop and mobile browser smoke, ten frontend test files, and production build passed | Vercel rebuild for the updated grant control | In `/admins` open Workspaces and select Grant credits on the recipient's row |
| 2026-12-12 | Production frontend hostname cutover | Added `https://media-gen-store.vercel.app` to production Cognito, API Gateway and S3 through CloudFormation. Both hostnames passed authorization, sign-out and CORS probes. Dev stack and rollout flags matched baseline | Operator Vercel cutover and signed-in smoke | Set the [Production environment](PRODUCTION_HANDOFF.md#live-production-release) to the new origin and rebuild |
| 2026-12-12 | Production Voice Design create timeouts | Read-only checks verified failures before the recent AWS updates and credit releases for all five failed jobs. The Worker patch raises the create cutoff to 100 seconds and logs sanitized failure reasons. 113 unit tests, six disposable PostgreSQL tests, 17 CDK assertions and strict synth passed | Worker code deployment and funded hosted smoke | Apply the [Worker rollout](infra/README.md#roll-out-the-voice-design-timeout-fix) |
| 2026-12-12 | Voice Design timeout fix deployed | Sydney production reached `UPDATE_COMPLETE`. The new Worker revision is active at 512 MB with a 150-second Lambda timeout. Production template readback matched and the dev stack baseline matched | Funded hosted smoke | Create one new variant and verify the preview and 1,200-credit settlement |
| 2026-12-12 | Voice Design upstream investigation and hosted verification | The production key and real Node adapter created a diagnostic voice. The Worker now logs exact upstream 5xx statuses. A new hosted job published one preview and settled 1,200 credits | Root cause of earlier Gemini 5xx responses remains unconfirmed | Use the recorded HTTP status to investigate any recurrence |
| 2026-12-12 | Mobile service access | The hosted frontend reached Cognito in mobile emulation. The frontend patch fixed small-screen overflow, mobile navigation names and recovery from blocked playback. Touch smoke, ten test files and a production build passed | Vercel release and a signed-in physical phone smoke | Deploy the frontend patch and check Speak, Voice Design and downloads on a phone |

| 2026-12-12 | Production Speak billing rejection | Two separately authorized synthetic requests reproduced HTTP 403; Gemini identified a billing payment/verification issue. Fixed discarded TTS error diagnostics locally. Node 26: 1,349 backend unit tests, typecheck/lint/build/bundle, 17 CDK assertions and strict offline Worker-only synth passed. Independent bugfix review found no blockers and reran all 20 adapter tests | Google billing recovery, inference verification and provider resume pending; no production mutation or deployment | Follow the [Speak recovery handoff](docs/plans/phase-4-prod-speak-repair.md) |

| 2026-12-13 | Production Speak admission resumed | Operator reported Google API recovery and authorized the guarded, audited Neon update. Readback confirmed Gemini enabled and audit row `10` | Hosted inference and credit settlement await a fresh job | Operator submits one Speak job for verification |
| 2026-12-13 | Developer handbook | Added and linked the [handbook](docs/developer-handbook.md). Validated 49 links, 20 Bash blocks and the SQL against all 25 migrations on disposable PostgreSQL | Documentation only. Live release and incident commands are operator procedures | Use the handbook for admin onboarding and incident diagnosis |

| 2026-12-13 | PR #13 production release preflight | `e2f7700`, approved production journal matched through `0024`. 52 PostgreSQL tests, 20 CDK assertions, backend typecheck, production frontend build and offline synth passed | Operator migration and `FilmAssets-prod` deployment pending. New paid services default off | Follow the [production release preflight](docs/plans/phase-8-sfx-music.md#production-release-preflight-for-e2f7700) |
| 2026-12-13 | PR #13 deployed to production | Applied `0025_sfx_music` and verified all 26 migration hashes. `FilmAssets-prod` reached `UPDATE_COMPLETE` at 14:34:53 UTC. API health and public `/speak` returned 200. Both queue mappings were enabled | Paid Sound Effects and Music admissions are off | Follow the [OpenRouter activation procedure](infra/README.md#turn-on-sound-effects-and-music) for a separately authorized launch |
| 2026-12-13 | Production Sound Effects and Music enabled | Verified the production OpenRouter SecureString metadata, launch pricing and the USD 30 monthly app budget. Both admission flags read `true`, public `/sfx` and `/music` returned 200, and the provider failure alarm read `OK` | Paid generation and settlement smoke pending | Run the funded smoke under separate authorization |

| 2026-12-14 | Settings Activity and Credit history | Renamed the Jobs tab to Activity, kept existing Jobs links working, and updated the guided tours. Credit history stays under Credits and links demo transactions to job details. Frontend build, lint, 16 test files and local browser smoke passed | Live transaction history requires the customer ledger API and remains unavailable | Check the new tabs on the next frontend release |

| 2026-12-14 | Speak tour for Paste a script | Added a Help chapter that highlights the clipboard button before showing script formatting. Build, lint, 16 test files and desktop and mobile Chromium smoke passed | Hosted verification pending | Check Help → Paste a script on the next frontend release |

| 2026-12-14 | Speak tour steps 13–15 | Fixed the estimate step's target for blank drafts and revised Generate, pricing and waiting copy. Build, lint, 16 test files and Chromium checks passed | Hosted verification pending | Review the three steps on the next frontend release |

| 2026-12-14 | First-visit page tours | The welcome tour runs first. Each available Studio page then opens its guide once per user on this browser. Settings starts on the tab visited. Frontend build, lint, 16 test files and local checks of all seven guides passed | Hosted verification pending | Verify page tours after the next frontend release |

| 2026-12-14 | Guided tour layout and Settings startup | Kept navigation visible on compact screens, bounded the spotlight to the visible area, retried startup after Help or a dialog closes, and gave each Settings tab its own first-visit chapter. Lint, build, 16 test files and local Chromium checks passed | Hosted and physical-device checks pending | Verify the guides after the next frontend release |

After each session, add a row with commit/files, actual command outputs or test counts, incomplete items and next step. Do not claim deployment or test success without evidence. Keep this document aligned with actual repository as decisions evolve; use ADRs for major changes.

## 21. Reference material and verification

Long-term decisions retained: organization/project ownership, logical assets with verified WAV objects and recoverable trash, append-only ledger, immutable pricing snapshots, separate job/attempt and customer/platform expense records, provider adapter boundary, media-type metadata, explicit API contracts and IaC. These avoid expensive migrations when adding teams, paid credits, other providers and media. Deferred components can be introduced independently: general outbox for multiple event types, publisher/maintenance functions for isolation, rate limiting as measured, RLS before broader tenant rollout, advanced load tests, provider fallback only with safe outcome evidence. The two-function choice shares worker IAM and concurrency/failure domain; it reduces deployments, not necessarily AWS invocation spend. Prior cost estimates remain planning only; no new Sydney SKU quote or code audit performed.


Original context: `film-assets-platform-handoff.md` and `AI Film Assets Platform — Infra Cost Analysis and Stack Recommendation.md`, plus subsequent architecture review, Express choice, monorepo layout and final user answers. The latest MVP decisions take precedence over prior five-Lambda, generalized outbox, team-management, retry and quote subsystem designs, as well as US/Mumbai prices, Cloudflare, Hono, external credit-code integration and invite-only access. Approved project/artifact contract supplied 2026-12-07 is reproduced in §3.1 and supersedes older org-only generation, previous storage and deletion designs. Existing onboarding, engineering reference and workflow PDFs predate this revision; regenerate those diagrams before relying on them for project/variant/quota details. This is a specification, not an implementation or code audit.

Authoritative references for implementers (selected checks performed 2026-12-07; recheck versions, prices and account-specific behavior before deployment):

- [AWS transactional outbox pattern](https://docs.aws.amazon.com/prescriptive-guidance/latest/cloud-design-patterns/transactional-outbox.html)
- [Lambda SQS event source mapping and automatic acknowledgement](https://docs.aws.amazon.com/lambda/latest/dg/with-sqs.html), [SQS DLQ retention](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/setting-up-dead-letter-queue-retention.html), [EventBridge Scheduler Lambda targets](https://docs.aws.amazon.com/lambda/latest/dg/with-eventbridge-scheduler.html) — checked for this revision.
- [Lambda SQS configuration and retries](https://docs.aws.amazon.com/lambda/latest/dg/services-sqs-configure.html) and [scaling configuration](https://docs.aws.amazon.com/lambda/latest/dg/services-sqs-scaling.html)
- [Lambda Node.js runtimes](https://docs.aws.amazon.com/lambda/latest/dg/lambda-nodejs.html)
- [API Gateway JWT authorizers](https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-jwt-authorizer.html)
- [Cognito email quotas](https://docs.aws.amazon.com/cognito/latest/developerguide/quotas.html), [email settings](https://docs.aws.amazon.com/cognito/latest/developerguide/user-pool-email.html), [reserved concurrency](https://docs.aws.amazon.com/lambda/latest/dg/configuration-concurrency.html), [mapping pause/resume](https://docs.aws.amazon.com/lambda/latest/api/API_UpdateEventSourceMapping.html) — operational safeguards revision.
- [Cognito developer guide](https://docs.aws.amazon.com/cognito/latest/developerguide/what-is-amazon-cognito.html)
- [S3 presigned URLs](https://docs.aws.amazon.com/AmazonS3/latest/userguide/using-presigned-url.html) and [conditional writes](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html)
- [Neon regions](https://neon.com/docs/introduction/regions), [connection pooling](https://neon.com/docs/connect/connection-pooling), [pricing](https://neon.com/pricing)
- [PostgreSQL locking and SKIP LOCKED](https://www.postgresql.org/docs/current/sql-select.html)
- [Gemini speech generation](https://ai.google.dev/gemini-api/docs/speech-generation), [Voice Design](https://ai.google.dev/gemini-api/docs/voice-design), [pricing](https://ai.google.dev/gemini-api/docs/pricing)
- [OpenRouter generation metadata](https://openrouter.ai/docs/api/api-reference/generations/get-generation), [pricing](https://openrouter.ai/pricing)
- [Vercel pricing](https://vercel.com/pricing) and [commercial-use guidelines](https://vercel.com/docs/limits/fair-use-guidelines)
- [AWS Pricing Calculator](https://calculator.aws/) — choose Sydney; no old Mumbai quote substitution.
- [Serverless Express](https://github.com/CodeGenieApp/serverless-express), [Drizzle docs](https://orm.drizzle.team/docs/overview), [AWS CDK](https://docs.aws.amazon.com/cdk/v2/guide/home.html)

**Immediate next action:** Use the [Sydney operator runbook](docs/phase-4-dev-handoff.md#sydney-dialogue-preview-upgrade) to deploy with spending off after the verified Neon dev upgrade, then record hosted acceptance ahead of the exact paid canary. Use the [production handoff](PRODUCTION_HANDOFF.md) for the separate baseline and paid activation.
