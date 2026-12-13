# Execution plans and milestone gates

The canonical task checklist is PROJECT_CONTEXT.md §18–19. Do not maintain a second checkbox backlog here. Use this file to guide planning, not expand scope.

| Phase | Deliverable / gate |
|---|---|
| 0 | Independent packages, local Postgres, strict TS, Express health, mock mode, reproducible scripts and CI foundation |
| 1 | Two-function AWS CDK Sydney synth/assertions, Cognito configuration, SQS/DLQ/S3/Scheduler/IAM/SSM/monitoring; live AWS changes executed manually by the operator |
| 2 | Identity, org membership, personal org provisioning, private project/library APIs and recycle bin and tenant constraints |
| 3 | Credits, 15-day automatic purge, pricing, HMAC idempotency, platform spend, job claim/dispatch/recovery, admin grants and failure paths |
| 4 | Gemini TTS adapter and WAV manifest and asset settlement vertical slice; mocked end-to-end first, live tests only approved |
| 5 | Customer and admin frontend, unified library, WAV and feasibility-gated browser MP3, credit/usage, controlled beta |
| 6 | Tentative Voice Design, separate org-owned voice identity; only after provider validation and TTS gate |
| 7 | Launch hardening, privacy/retention, restore, real AWS verification, email capacity review and operational readiness |
| 8 | SFX and BGM through OpenRouter Seed Audio 1.5, in the production release behind per-service flags (operator, 2026-12-12). [Plan](docs/plans/phase-8-sfx-music.md) |
| 9 | Teams, scale and future business capabilities; not MVP |

## Plan creation and update

For a cross-module task, schema change, finance/authorization/recovery feature, or infrastructure change, create `docs/plans/<phase>-<slug>.md` before editing. Keep one active plan for the requested scope. Small isolated fixes may use a short in-session plan instead. A plan is living, restartable and grounded in observed code, not speculative pseudo-implementation. Include:

- Goal and user-visible outcome; exact §18/19 tasks (quote headings/items, do not invent IDs); non-goals.
- Current repository evidence (paths, existing scripts, Git status), relevant requirements and prerequisites.
- Proposed changes by file/module; transaction boundaries, lock order, state transitions, permissions, schema/API compatibility and failure behavior where relevant.
- Ordered steps, each with observable acceptance criteria, commands, expected outcomes and rollback/repair strategy. Identify local/mock tasks, read-only AWS checks requiring explicit approval, and AWS changes the operator will execute. For each operator step, include the target account, region and environment, exact instructions, why it is needed, expected impact, verification and rollback where applicable.
- Progress with actual timestamps, discoveries, decisions, results, blockers and next step. Preserve incomplete or failed checks; update when facts change.

Stop at genuine approval or decision gates, complete independent local work, then summarize. Do not treat a plan as permission to deploy or an unchecked phase as permission to implement future phases.

## Milestone checks and phase closeout

Record implementation and verification evidence after each milestone. Apply RULES.md R7 when the full phase is ready for review. Record independent findings, fixes, re-review, and phase-level evidence in the active plan. Keep the next phase pending until the operator approves the reviewed outcome.

## First milestone

Inspect actual repository; if documentation-only, implement Phase 0 local foundation first. Establish the independent package scripts and lockfiles, strict TS, Express app/server separation, health test, local isolated Postgres, validated env and mock configuration. Add minimal frontend directory/skeleton only. Do not implement full credits, live AI or frontend screens in this milestone. Phase 1 begins once Phase 0 evidence is recorded; CDK synth/assertions are local by default and must not rely on live secrets or implicit AWS context lookups.

## Approved local-first sequence
Phase 0 initialization → Phase 1A CDK definitions and local assertions → Phase 1B local development and service emulation → Phase 2 schema and migrations, identity, tenant authorization and private APIs → existing accounting, durable worker and audio implementation milestones → local end-to-end acceptance → operator-approved dev deployment → real cloud integration → production readiness and deployment. Isolated earlier cloud tests require explicit approval for the specific gap.
