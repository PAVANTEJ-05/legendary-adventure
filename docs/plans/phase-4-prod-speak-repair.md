# Production Speak rejection investigation

Scope: restore the existing paid TTS path behind `/speak`; preserve tenant checks,
credit release, provider pause, fences and the prohibition on automatic paid retries.
Relevant acceptance criteria are PROJECT_CONTEXT.md §19 “Provider credential
failure pauses admission and redispatch” and “No secrets, tokens, prompts or signed
URLs in logs/queues/client bundles.” No schema, pricing or API contract changes.

Baseline: `eb41fee`; SESSION_LOG.md already has an operator-owned uncommitted
entry about restoring admission. Preserve it. Read-only AWS/Neon investigation
and non-generating Gemini metadata checks were explicitly approved in this session.
Two single diagnostic inference attempts were subsequently authorized separately,
each at a conservative 151,552 micro-USD ceiling. Production writes, deployment
and any further inference are not authorized.

Evidence: production TTS jobs `8694b3bf-d592-4a04-ad44-ab8610a2b669` and
`81142c11-450b-4689-831b-44003232cf25` failed with
PROVIDER_CREDENTIAL_ERROR in under one second after submission. Both reservations
were RELEASED. The latter paused Gemini at 2026-12-12 13:51:35.608264 UTC.
Both prebuilt Kore and an authorized custom voice were affected. Earlier prebuilt
and custom-voice TTS jobs completed. Worker revision
`2172d465-903b-4c00-bfae-6ce315a20d86` is active, 512 MB / 150 seconds.
Production key version 1 is unchanged since 05:55 UTC. Model metadata and the
latest selected custom voice both returned HTTP 200 with that key. These reads
do not prove inference permission. The adapter discards HTTP errors, preventing
identification of the upstream rejection reason.

Steps and acceptance:

1. Add bounded allowlisted error diagnostics to both TTS adapters and correlate
   deployed dialogue events with job ID. Never emit provider messages or bodies.
   Preserve existing outcome classification and one-request behavior.
2. Verify mocked 401/403/429/5xx, malformed and oversized error bodies, transport
   failures and hostile secret-bearing messages. Run backend tests, typecheck,
   lint, build and Lambda bundling. No real inference in automated checks.
3. If operator approves a separate diagnostic inference, use one fixed synthetic
   utterance through the same adapter, no retries, production key in memory and
   the full 151,552 micro-USD modeled ceiling. No customer job replay or debit.
   Use evidence to fix the actual rejection, then rerun affected checks.
4. Prepare a Worker-only offline assembly and operator handoff if a code rollout
   is required. RULES.md R5 requires the operator to execute AWS mutations.
   Verify candidate versus live template before rollout; rollback to the previous
   accepted assembly and keep admission paused if verification fails.

## Confirmed root cause and completed local work — 2026-12-12

The two synthetic Kore requests returned HTTP 403 in 308 ms and 275 ms. The
second captured Interactions `error.code=permission_denied` and the explanation:
“Your billing account has a payment or verification issue.” The first diagnostic
parser expected Google's RPC `error.status`; this was corrected to also support
Interactions `error.code` before the separately authorized second attempt. No
audio, app jobs, customer debits, automatic retries or production mutations.
The probes returned explicit rejections, not usage evidence or Google invoices.

Google billing is the current inference blocker. The application then correctly
refunds and pauses the provider. The code defect was discarded upstream error
evidence. The local patch now reports allowlisted status/code/reason with job,
attempt and call ordinal for the deployed v2 dialogue path. Exact billing wording
maps to the fixed `BILLING_ACCOUNT_ISSUE` reason; no upstream text is logged.
Both adapter entry points support an optional reporter. Legacy paid v1 remains
disabled and does not have a deployed reporter. A stalled error body cannot
turn an already received 401/403/429 into an ambiguous charged outcome.

Node 26.14.0 verification, all exit 0:

- `pnpm --dir backend test`: 104 files, 1,349 tests (including 20 adapter tests).
- `pnpm --dir backend typecheck`, `lint`, `build`, `bundle:lambda`.
- `pnpm --dir infra test`: 17 CDK assertions.
- Credential-disabled `cdk synth FilmAssets-prod --no-lookups --strict --quiet
  --output /tmp/la-prod-speak-diagnostics`: only Worker11F36D0F Code and asset
  metadata differ from the read-only live production template; outputs match.
  Template SHA-256: `8c13461bb65fcdefd010a356dce37eb12b2e9675aa2bd8eab4b8a2efe97cdc0d`.

Initial checks also passed on the shell's Node 22 default; final evidence above
uses the repository-required Node 26. Financial/schema integration suites were
not rerun because no SQL, locks, reservations, settlement or contracts changed.
Independent read-only review found no blocking defects. The reviewer inspected
requirements, source, assertions and this handoff, and independently passed all
20 adapter tests on Node 26. The first sandboxed loopback run hit EPERM; its
approved escalated rerun exited 0. No full Phase 4 completion claimed.

## Operator recovery handoff

On 2026-12-13 at 02:24 UTC, the operator reported the API issue resolved and approved resuming production Gemini. The guarded update succeeded and wrote audit row `10`. A separate read confirmed Gemini enabled with both pause fields cleared. A fresh hosted Speak job remains to be verified.

1. In the production Google project's [AI Studio Billing](https://aistudio.google.com/billing)
   or [Cloud Billing console](https://console.cloud.google.com/billing), resolve
   the payment/verification alert. The exact payment problem requires the account
   owner's private billing-console view. A new key or app deployment does not
   resolve this account restriction. Google documents the matching error and
   automatic restoration of provider access in its
   [payment troubleshooting guidance](https://aistudio.google.com/docs/troubleshooting#payment-needed).
2. After billing is healthy, approve one fresh bounded inference smoke. Metadata
   reads alone do not verify inference access. Keep failed historical jobs terminal.
   No further inference is authorized by this handoff.
3. Resume the application provider only after the billing check and operator
   authorization. Target Neon project `rapid-violet-03171066`, branch
   `br-sweet-river-bkwsq52d` / production, database `neondb`. The operator can run
   the following atomic conditional update plus audit as the owner. The recorded resume above used this guard and included the previous pause in the audit details:

   ```sql
   WITH resumed AS (
     UPDATE provider_controls
     SET enabled=true, paused_reason=NULL, paused_at=NULL
     WHERE provider='gemini' AND NOT enabled
       AND paused_reason='PROVIDER_CREDENTIAL_ERROR'
       AND paused_at='2026-12-12 13:51:35.608264+00'::timestamptz
     RETURNING provider
   )
   INSERT INTO admin_audit(action,target_type,target_id,reason)
   SELECT 'PROVIDER_RESUMED','provider_controls',provider,
          'Operator verified Google billing recovery and authorized resume'
   FROM resumed RETURNING target_id;
   ```

   Expect one returned `gemini` row. Zero rows means the pause changed: reread
   its reason and full timestamp and investigate instead of weakening the match.
   Check `SELECT provider,enabled,paused_reason,paused_at::text FROM provider_controls`.
   One fresh hosted `/speak` job must publish one WAV and settle once with no
   remaining credit hold. A renewed 401/403 pauses automatically. For a manual
   rollback, pause admission again through an operator-approved audited update;
   preserve jobs, ledger and provider costs.

## Optional diagnostic patch deployment

This patch improves future diagnosis; billing recovery itself needs no deployment.
The AWS operator, account `371861911846`, Sydney `ap-southeast-2`, production
`FilmAssets-prod`, can deploy the reviewed offline artifact after code approval.
From `infra/`, use Node 26 and the `film-assets-prod` profile:

```bash
aws sts get-caller-identity --profile film-assets-prod
node node_modules/aws-cdk/bin/cdk --app /tmp/la-prod-speak-diagnostics \
  deploy FilmAssets-prod --profile film-assets-prod --exclusively \
  --toolkit-stack-name FilmAssetsProdToolkit --method prepare-change-set \
  --change-set-name film-assets-prod-speak-diagnostics
aws cloudformation describe-change-set --profile film-assets-prod \
  --region ap-southeast-2 --stack-name FilmAssets-prod \
  --change-set-name film-assets-prod-speak-diagnostics \
  --query 'Changes[].ResourceChange.{action:Action,id:LogicalResourceId,replacement:Replacement}'
```

Expect only a Worker code modification plus dependent reference evaluation, zero
removals/replacements, no settings, IAM, API, S3 or Cognito changes. Stop on drift.
After reviewing the concrete change set, the operator executes:

```bash
aws cloudformation execute-change-set --profile film-assets-prod \
  --region ap-southeast-2 --stack-name FilmAssets-prod \
  --change-set-name film-assets-prod-speak-diagnostics
aws cloudformation wait stack-update-complete --profile film-assets-prod \
  --region ap-southeast-2 --stack-name FilmAssets-prod
aws lambda get-function-configuration --profile film-assets-prod \
  --region ap-southeast-2 --function-name film-assets-prod-worker \
  --query '{State:State,RevisionId:RevisionId,Timeout:Timeout,MemorySize:MemorySize}'
```

Verify Active / 150 seconds / 512 MB, and for a separately authorized failed
smoke check `tts_provider_http_error` for safe status/code/reason and matching
job ID. For rollback, prepare and review the same commands with the last accepted
assembly `/tmp/la-prod-voice-design-upstream-status` and a distinct change-set
name, then execute and verify it. No dev stack changes or migration are needed.

Production Gemini admission is enabled. Hosted inference and credit settlement
verification await a fresh Speak job from the operator.
