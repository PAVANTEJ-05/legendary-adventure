# AI Film Assets developer handbook

This handbook covers local development, platform administration, production operations, and incident recovery for Speak, Voice Design, and the audio library. Run commands from the repository root in Bash unless a section says otherwise. The [product specification](../PROJECT_CONTEXT.md) and [engineering rules](../RULES.md) govern changes. The [API contract](openapi.yaml) defines request and response shapes. Use the [session log](../SESSION_LOG.md) for deployment and incident history.

- [Develop locally](#develop-locally)
- [Use platform admin](#use-platform-admin)
- [Operate production](#operate-production)
- [Troubleshoot](#troubleshoot)

## Develop locally

### Start the application

Use Node 26.14.0, pnpm 11.25.0, Docker Engine with Compose v2, Bash, curl, jq, `dpkg-deb`, and `sha256sum`. The emulator setup targets Linux x86-64. The integration smoke also uses FFmpeg and ffprobe. A first run downloads dependencies and the pinned emulator. See the [local requirements and ports](../LOCAL_DEVELOPMENT.md#start-here).

```bash
nvm install
nvm use
node --version
pnpm --version
for package in backend frontend infra; do
  pnpm --dir "$package" install --frozen-lockfile || exit 1
done
LOCAL_DISPATCH_ENABLED=true scripts/local up
curl -fsS http://127.0.0.1:5001/health
```

In a second terminal, start the frontend and open `http://localhost:3000`. Use this exact hostname for local CORS. In a third terminal, start the mock Worker. Leave both processes running while testing generation.

```bash
NEXT_PUBLIC_AUTH_MODE=local NEXT_PUBLIC_API_URL=http://127.0.0.1:5001 \
  pnpm --dir frontend dev
```

```bash
scripts/local worker
```

| Address or command | Purpose |
| --- | --- |
| `http://localhost:3000` | Next.js workspace and `/admins`. `NEXT_PUBLIC_AUTH_MODE=mock` runs the frontend against its own fixtures. |
| `http://127.0.0.1:5001` | Bundled API with the local JWT gateway. Its token endpoint issues short-lived synthetic access tokens. |
| `pnpm --dir backend dev` | Plain Express loop on `127.0.0.1:5000` for route development and process health. Use the gateway on 5001 for authenticated workspace calls. |
| `127.0.0.1:55433` | Phase 1B PostgreSQL. The Phase 0 database uses 55432. |
| `https://127.0.0.1:9297` | AWS Emulator. Use the harness so its TLS CA, endpoint, and synthetic AWS credentials stay isolated. |

`scripts/local up` applies the tracked migrations, seeds mock TTS pricing, and creates local AWS resources. `scripts/local restart-api` rebuilds the Lambda bundles and recreates the API container. Set `LOCAL_DISPATCH_ENABLED=true` again if needed. Restarting the API rotates its local signing key, so sign in again. `scripts/local poll` handles one poll and `scripts/local tick` runs one maintenance pass. `scripts/local down` keeps the database volume. `scripts/local reset` **deletes local database data** and starts a fresh stack. See the [local command reference](../LOCAL_DEVELOPMENT.md#commands-and-state).

For a complete mock job using curl, follow the [local job walkthrough](api-developer-guide.md#verify-a-completed-mock-job). The local dialogue path uses a configured CountTokens credential for admission even when the Worker uses mock audio. Keep keys in ignored `backend/.env` using the documented development configuration. Use the [local dialogue and Voice Design steps](../LOCAL_DEVELOPMENT.md#local-dialogue) for the pricing fixtures and service switches. `scripts/local worker --gemini` and `LOCAL_VOICE_DESIGN_PROVIDER=gemini` make real provider calls when configured, so use them only for an approved paid test.

### Find the code and run checks

| Task | Start here |
| --- | --- |
| UI, admin screens, API adapters | [Frontend app](../frontend/app/), [components](../frontend/components/), and [client adapters](../frontend/lib/) |
| Authentication, organization routes, admission, and admin routes | [API handler](../backend/src/handlers/api.handler.ts), [workspace routes](../backend/src/phase2/api.ts), and [admission](../backend/src/modules/jobs/admission.ts) |
| Job dispatch, provider calls, and recovery | [Worker handler](../backend/src/handlers/worker.handler.ts), [job modules](../backend/src/modules/jobs/), [Gemini adapters](../backend/src/integrations/gemini/), and [Voice Design](../backend/src/services/voice-design/) |
| Schema, database permissions, and infrastructure | [Drizzle migrations](../backend/drizzle/), [runtime grants](../backend/scripts/runtime-grants.sql), and [CDK stack](../infra/src/platform-stack.ts) |

The API commits the job and credit hold before sending the job ID to SQS. PostgreSQL owns job state. The Worker checks ownership before each paid call, stores the output, and settles credits. Scheduled maintenance handles lost dispatch, ambiguous calls, and cleanup. Customer credits and Gemini costs are separate. [Billing protocol](BILLING_PROTOCOL.md)

```bash
pnpm --dir backend typecheck
pnpm --dir backend lint
pnpm --dir backend test
pnpm --dir backend test:lambda
pnpm --dir frontend test
pnpm --dir frontend build
pnpm --dir infra test
pnpm --dir infra synth
```

For database tests, start the isolated stack and use serial execution where tests share state. The optional Phase 0 connectivity test also needs `docker compose up -d --wait postgres`. These tests write fixtures into local databases. Use the [test troubleshooting guide](../TESTING_GUIDE.md) for Docker and emulator setup. Historic test counts in that guide describe earlier revisions.

```bash
scripts/local up
pnpm --dir backend test:phase2
pnpm --dir backend test:phase3 --no-file-parallelism
pnpm --dir backend test:integration --no-file-parallelism
scripts/local test
```

After changing an API contract, update the generator and run both commands. Review the generated diff with the code change.

```bash
pnpm --dir backend openapi
pnpm --dir frontend openapi
git diff -- docs/openapi.yaml frontend/src/api/generated/schema.ts
```

## Use platform admin

Open `/admins` directly on the intended frontend and sign in with an active **platform admin**. An owner of a personal workspace is a separate role. `/v1/me` returns the application user `id`, personal `org_id`, and `is_admin`. Use that application user UUID for admin bootstrap. The Cognito subject serves a different purpose. [Admin dashboard implementation](plans/phase-5-admin-dashboard.md)

| Task | Where and how |
| --- | --- |
| Find a workspace | **Workspaces** accepts an exact owner email, user UUID, or organization UUID. Confirm the recipient and the available and reserved credits. |
| Grant credits | Select **Grant credits** on the workspace row. Enter a positive whole number and an audit reason. Review the recipient, submit, and keep the receipt. |
| Suspend or reactivate | Select **Manage access**. Choose **User** or **Workspace**, enter the reason, and confirm. A platform admin cannot change their own user’s status through this API. |
| Review spending or failed jobs | **Operations** shows current UTC budget and exposure, pricing and provider state, recent jobs, and audit entries. Use the job ID for deeper investigation. |
| Resume Gemini, change pricing, or change the monthly cap | These are operator actions. The dashboard displays provider and pricing state and has no API to change them. Use the runbooks below. |
| Manage Studio voices | The platform admin API lists, renames, trashes, restores, requests keep-alive, and requests purge for GLOBAL voices. Organization-owned voices use the separate workspace routes. |

### Bootstrap a local admin

Use a synthetic token from the running gateway. Repeat the token request if it expires or after an API restart. For production, use the [operator bootstrap](#check-production-prices-bootstrap-and-maintenance). The following helper targets the marked local database.

```bash
set +x
api_url=http://127.0.0.1:5001
access_token=$(curl -fsS -X POST -H 'X-Local-Test: 1' "$api_url/local/token")

api() {
  [[ "$access_token" =~ ^[A-Za-z0-9._-]+$ ]] || return 2
  printf 'header = "Authorization: Bearer %s"\n' "$access_token" |
    curl --config - --fail-with-body --silent --show-error "$@"
}

actor_id=$(api "$api_url/v1/me" | jq -er .id)
scripts/local bootstrap-admin "$actor_id"
api "$api_url/v1/me" | jq '{id, org_id, is_admin}'
api "$api_url/v1/admin/overview" | jq '{spending, providers}'
```

For production API commands, use the same `api` function in a private Bash shell, set `api_url` from the verified stack `ApiUrl` and load a short-lived Cognito **access token** from an approved signed-in admin session into `access_token`. Use `read -rs access_token` to load it without terminal echo. The access token must have `film-assets/access`. Keep shell tracing off and clear the variable afterward with `unset access_token`. A `GET /v1/me` can provision a first-time account. Use an existing test account for a production check unless onboarding is in scope.

### Call the admin API

Read workspace and provider data first. The directory returns `next_cursor` for the next page. When looking up one recipient, use exact `q` with URL encoding.

```bash
read -r -p 'Exact owner email or workspace UUID: ' workspace_query
api --get "$api_url/v1/admin/orgs" \
  --data-urlencode "q=$workspace_query" --data-urlencode 'limit=20' | jq .
api "$api_url/v1/admin/overview" | jq '{providers, spending, prices, jobs, audit}'
api "$api_url/v1/admin/voices?status=active" | jq '.voices[] | {id, name, status}'
```

The next examples **write state**. Use the verified organization or account UUID. Choose a fresh grant key for each new grant and preserve it with the receipt. If the first request times out, repeat the same key and same body. An exact replay returns the existing receipt. Changing the amount or reason under that key returns `IDEMPOTENCY_CONFLICT`.

```bash
read -r -p 'Verified workspace UUID: ' org_id
read -r -p 'Unique grant key for this operation: ' grant_key
api -X POST "$api_url/v1/admin/orgs/$org_id/credits/grants" \
  -H 'Content-Type: application/json' -H "Idempotency-Key: $grant_key" \
  --data '{"credits":"100","reason":"Approved test credit grant"}' | jq .
```

```bash
read -r -p 'Verified workspace UUID to suspend: ' org_id
api -X PATCH "$api_url/v1/admin/accounts/organizations/$org_id" \
  -H 'Content-Type: application/json' \
  --data '{"active":false,"reason":"Approved temporary workspace suspension"}'
```

Use `users/<user UUID>` to change a user instead of an organization, or `"active":true` to reactivate. Verify the directory state and recent audit afterward. A successful account change returns HTTP `204`. For Studio voices, rename with `POST /v1/admin/voices/{id}/rename` and `{"name":"New name"}`. Use `POST /v1/admin/voices/{id}/{trash|restore|keep|purge}` for lifecycle actions. `keep` requests a provider keep-alive for an eligible **Studio** voice. Saving a newly designed **workspace** candidate uses `POST /v1/orgs/{orgId}/voices/{voiceId}/pick`. A purge can permanently remove the voice and preview. Check the target and lifecycle before requesting it. [Admin and voice request schemas](openapi.yaml)

## Operate production

### Confirm the target

| Area | Production | Development |
| --- | --- | --- |
| AWS | Account `371861911846`, Sydney `ap-southeast-2`, `FilmAssets-prod`, `FilmAssetsProdToolkit` and qualifier `filmprod` | Same account and region, `FilmAssets-dev`, `FilmAssetsDevToolkit` and qualifier `filmdev` |
| Neon | Project `rapid-violet-03171066`, branch `production` (`br-sweet-river-bkwsq52d`), `neondb` | Same project, separate `phase4-sydney-dev` (`br-dawn-moon-bkbq8opn`), `neondb`. Verify the branch still exists before connecting. |
| Frontend | `https://media-gen-store.vercel.app`, Vercel root `frontend/`, distinct production Cognito pool and API | Use the approved dev origin and dev stack outputs. |
| Runtime configuration | `/film-assets/prod` | `/film-assets/dev` |

Verify the account, stack, region, branch, and service before every live change. The operator executes AWS mutations and deployments. Production writes, paid tests, and releases need explicit authorization. Production and dev have separate databases and app budgets. Historically they shared a Google provider project, so verify the selected project's quota and billing when planning a test. [Release rules](../RULES.md#r5--boundaries-and-delivery) · [Production release checklist](production-deployment-checklist.md)

### Read AWS health, queues, logs, and switches

Use the read-only commands in an approved live inspection. Renew the profile with `aws login --profile film-assets-prod` if its session expires. Avoid `--debug` for secret and authenticated calls.

```bash
export AWS_PROFILE=film-assets-prod AWS_REGION=ap-southeast-2 AWS_DEFAULT_REGION=ap-southeast-2
aws sts get-caller-identity --query '{Account:Account,Role:Arn}'
test "$(aws sts get-caller-identity --query Account --output text)" = 371861911846 || exit 1
aws cloudformation describe-stacks --stack-name FilmAssets-prod \
  --query 'Stacks[0].{Status:StackStatus,Outputs:Outputs}'

api_url=$(aws cloudformation describe-stacks --stack-name FilmAssets-prod \
  --query "Stacks[0].Outputs[?OutputKey=='ApiUrl'].OutputValue | [0]" --output text)
api_url=${api_url%/}
curl -fsS "$api_url/health"
curl -sS -o /dev/null -w 'Unauthenticated profile HTTP %{http_code}\n' "$api_url/v1/me"

worker=film-assets-prod-worker
aws lambda get-function-configuration --function-name "$worker" \
  --query '{State:State,Revision:RevisionId,Timeout:Timeout,Memory:MemorySize,LogGroup:LoggingConfig.LogGroup}'
aws lambda list-event-source-mappings --function-name "$worker" \
  --query 'EventSourceMappings[].{UUID:UUID,Queue:EventSourceArn,State:State,Reason:StateTransitionReason}'
aws scheduler get-schedule --group-name film-assets-prod --name film-assets-prod-maintenance \
  --query '{State:State,Expression:ScheduleExpression,Target:Target.Arn}'

for queue_name in film-assets-prod-generation film-assets-prod-generation-dlq; do
  queue_url=$(aws sqs get-queue-url --queue-name "$queue_name" --query QueueUrl --output text) || break
  aws sqs get-queue-attributes --queue-url "$queue_url" --attribute-names \
    ApproximateNumberOfMessages ApproximateNumberOfMessagesNotVisible ApproximateNumberOfMessagesDelayed
done

worker_logs=$(aws lambda get-function-configuration --function-name "$worker" \
  --query LoggingConfig.LogGroup --output text)
api_logs=$(aws lambda get-function-configuration --function-name film-assets-prod-api \
  --query LoggingConfig.LogGroup --output text)
aws logs tail "$api_logs" --since 15m
aws logs tail "$worker_logs" --since 1h --filter-pattern '"dispatch_maintenance"'
aws logs tail "$worker_logs" --since 1h --filter-pattern '"ProviderAuthError"'
aws logs tail "$worker_logs" --since 1h --filter-pattern '"voice_design_call_failed"'
mapfile -t alarm_names < <(aws cloudformation list-stack-resources --stack-name FilmAssets-prod \
  --query "StackResourceSummaries[?ResourceType=='AWS::CloudWatch::Alarm'].PhysicalResourceId" \
  --output json | jq -r '.[]')
if ((${#alarm_names[@]} > 0)); then
  aws cloudwatch describe-alarms --alarm-names "${alarm_names[@]}" --state-value ALARM \
    --query 'MetricAlarms[].{Name:AlarmName,Reason:StateReason}'
fi
```

Expect `/health` to return `{"status":"ok"}` and tokenless `/v1/me` to return `401`. Health checks the process. A signed-in profile request and successful Worker maintenance establish database access more directly. Check maintenance logs for `wallet_mismatches`, `budget_mismatches`, `unknown_attempts`, and stale cleanup work. A generated Worker log group may differ from `/aws/lambda/<name>`, so discover it from the function configuration. [Deployment verification](../infra/README.md#connect-and-verify)

```bash
for flag in live-generation-enabled gemini-dialogue-enabled gemini-dialogue-org voice-design-enabled; do
  aws ssm get-parameter --name "/film-assets/prod/config/$flag" \
    --query 'Parameter.{Name:Name,Value:Value,Version:Version}' --output table
done
aws ssm describe-parameters \
  --parameter-filters 'Key=Path,Option=Recursive,Values=/film-assets/prod/secrets' \
  --query 'Parameters[].{Name:Name,Type:Type,Version:Version,Modified:LastModifiedDate}'
```

| Control | What it gates |
| --- | --- |
| Neon `provider_controls` row for `gemini` | Shared provider gate. A credential incident or certain cost guard failures can persistently pause Gemini. |
| SSM `gemini-dialogue-enabled` and `gemini-dialogue-org` | Hosted Speak job admission and paid execution. The scope is `all` or the approved organization UUID. |
| SSM `voice-design-enabled` and Worker `VOICE_DESIGN_WORKER_ENABLED` | New Voice Design admission and Worker routing respectively. Turning off admission keeps healthy recovery and maintenance available. |
| SSM `live-generation-enabled` | Legacy selected-job path for dev. Leave off in production. |
| Neon pricing and `platform_budgets` | Enabled model, valid rates, and UTC monthly provider exposure. The wallet credit balance is independent. |

The API reads the separate `secrets/gemini-count-api-key` for token counting. The Worker reads `secrets/gemini-api-key` for generation. Check names and versions with `describe-parameters`. Keep decrypted values out of command output, shell tracing, and frontend configuration.

### Migrate, deploy, and verify

1. **Review the release.** Record the revision, existing live settings and SSM versions, last accepted CDK assembly, Vercel deployment, and database restore point. Run the relevant local checks. Follow the reviewed [Neon owner migration procedure](../infra/README.md#prepare-production-neon) to verify the exact installed journal prefix, rehearse pending migrations, apply the approved suffix and grants, and verify runtime access. Use a direct TLS owner connection for migrations and the restricted pooled runtime login for Lambda. The repository chain at this handbook revision ends at `0024` with 25 entries. Compare with the release revision before running it.
2. **Prepare the AWS change.** Load the approved production synthesis inputs, including the production and transition origins where still applicable, using the [AWS production runbook](../infra/README.md#prepare-the-production-target). Use the operator-owned profile and Node 26. The following commands prepare a change set for review. Preparation can publish bundle assets and write CloudFormation state.
3. **Verify the release.** Review the changes and apply only the reviewed change set. Deploy the frontend through its existing Vercel Git integration with the production public API and Cognito settings from stack outputs. Verify signed-in profile, exact origin CORS, Worker maintenance, private audio, and admin access. For paid acceptance, use an approved funded workspace and one fresh short Speak job. Verify the original WAV, successful playback/download, and exactly one terminal credit settlement. For Voice Design, use one variant and check the preview, Keep, and use in Speak. [Frontend settings](../PRODUCTION_HANDOFF.md#live-production-release) · [Voice Design rollout](../infra/README.md#turn-on-voice-design)

```bash
prod_assembly=$(mktemp -d /tmp/film-assets-prod.XXXXXXXX)
pnpm --dir infra synth FilmAssets-prod --output "$prod_assembly"
pnpm --dir infra exec cdk --app "$prod_assembly" diff FilmAssets-prod \
  --toolkit-stack-name FilmAssetsProdToolkit --method template
read -r -p 'Unique reviewed production change-set name: ' change_set
pnpm --dir infra exec cdk --app "$prod_assembly" deploy FilmAssets-prod --exclusively \
  --toolkit-stack-name FilmAssetsProdToolkit --require-approval broadening \
  --method prepare-change-set --change-set-name "$change_set"
aws cloudformation describe-change-set --stack-name FilmAssets-prod --change-set-name "$change_set" \
  --query 'Changes[].ResourceChange.{Action:Action,Resource:LogicalResourceId,Replacement:Replacement}'
```

**Operator only, after change-set approval.** Examine IAM and asset changes, replacements, and removals. Stop if the diff differs from the reviewed plan. After deploying, read back the flags and confirm dev is unaffected.

```bash
aws cloudformation execute-change-set --stack-name FilmAssets-prod --change-set-name "$change_set"
aws cloudformation wait stack-update-complete --stack-name FilmAssets-prod
```

For Studio imports, use the private environment inputs in the [import runbook](../infra/README.md#activation-sequence). First run the bounded dry run from `backend/`, then review the proposed imports before dropping `--dry-run`. The write run stores previews in the selected private bucket and imports the provider voices into Neon.

```bash
read -r -p 'Verified active platform admin user UUID: ' admin_user_id
(cd backend && node --import tsx scripts/import-global-voices.ts \
  --admin "$admin_user_id" --dry-run --limit 5)
```

### Pause, resume, or roll back

For a provider or rollout incident, close the affected service’s SSM admission switch first. Record the existing value and retrieve it again after the change. Keep the Worker, DLQ, and maintenance running while they are healthy so in-flight work can settle. These are **operator mutations**. Select the relevant switch.

```bash
aws ssm put-parameter --name /film-assets/prod/config/gemini-dialogue-enabled \
  --type String --value false --overwrite
aws ssm get-parameter --name /film-assets/prod/config/gemini-dialogue-enabled \
  --query 'Parameter.Value' --output text
```

Use `/film-assets/prod/config/voice-design-enabled` for new Voice Design work. When recovering, restore the previously approved value and confirm billing, price, quota, and cohort before reopening. If the Worker deployment itself is failing, identify the **main generation queue** mapping UUID from the read-only mapping list. Disable only that mapping unless the DLQ or maintenance handlers are also unsafe. The mapping update affects both services on the shared queue and allows an active invocation to finish.

```bash
read -r -p 'Verified production main generation mapping UUID: ' mapping_id
mapping_queue=$(aws lambda get-event-source-mapping --uuid "$mapping_id" \
  --query EventSourceArn --output text)
test "$mapping_queue" = arn:aws:sqs:ap-southeast-2:371861911846:film-assets-prod-generation || exit 1
aws lambda update-event-source-mapping --uuid "$mapping_id" --no-enabled
aws lambda get-event-source-mapping --uuid "$mapping_id" --query '{State:State,Queue:EventSourceArn}'
```

Prepare and review a rollback change set from the last accepted CDK assembly. Restore the previous accepted Vercel revision if the frontend regressed. Preserve database history, retained S3 objects, SQS, and DLQ. Confirm the main mapping target and use `--enabled` on the same UUID only when the Worker is healthy. Recheck the queue, scheduler, and feature switches after rollout. Use the [production rollback checklist](production-deployment-checklist.md#5-roll-back-if-acceptance-fails) before considering a database restore or branch cutover.

#### Resume the database provider after a credential incident

Check the production Google account and verify the provider recovery with the operator. For the December incident, Gemini reported a billing payment or verification issue. Successful metadata reads could not establish inference access. No production deploy was needed to clear the app pause. Get the exact current pause reason and timestamp from the [SQL checks below](#check-a-job-wallet-and-provider-in-neon). Use the following in the verified production direct owner `psql` session with explicit authorization. Enter the values exactly, including timestamp microseconds.

```sql
\prompt 'Observed pause reason: ' expected_reason
\prompt 'Observed paused_at including microseconds and zone: ' expected_paused_at
\prompt 'Approved resume reason: ' resume_reason
WITH resumed AS (
  UPDATE public.provider_controls
     SET enabled = true, paused_reason = NULL, paused_at = NULL
   WHERE provider = 'gemini' AND NOT enabled
     AND paused_reason = :'expected_reason'
     AND paused_at = :'expected_paused_at'::timestamptz
     AND length(btrim(:'resume_reason')) > 0
  RETURNING provider
)
INSERT INTO public.admin_audit(action, target_type, target_id, reason, details)
SELECT 'PROVIDER_RESUMED', 'provider_controls', provider, :'resume_reason',
       jsonb_build_object('previous_pause_reason', :'expected_reason',
                          'previous_paused_at', :'expected_paused_at')
FROM resumed RETURNING id, target_id, created_at;
```

Expect one audit row. If zero rows match, recheck the pause and authorization. Then run `SELECT provider, enabled, paused_reason, paused_at FROM public.provider_controls WHERE provider='gemini';` and expect `true` plus two `NULL` pause fields. Run the approved hosted smoke and verify settlement. A new credential incident can pause the provider again. [December incident and evidence](plans/phase-4-prod-speak-repair.md)

## Troubleshoot

Capture the environment, UTC time, route, HTTP status, safe error code, request ID if present, and job ID if one was returned. For browser failures, capture the method and failing origin from the Network panel. For jobs, report the terminal status, reservation status, and output count. Leave scripts, voice descriptions, tokens, secrets, signed URLs, and customer data out of incident notes.

### Choose the first check

| Symptom | First check and next action |
| --- | --- |
| Local startup fails or Docker says permission denied | Run `docker --context default info` and `docker --context default ps -a --filter label=com.docker.compose.project=filmassets1b`. Check engine access, required ports and services. Use `docker --context default logs --tail 100 filmassets1b-api-1` for startup failures. See [local startup and recovery](../LOCAL_DEVELOPMENT.md#commands-and-state). |
| Local API data routes return `401` | Use the bundled gateway on 5001 and mint a fresh local access token. Starting the Express server on 5000 is useful for process health. |
| Local job stays `ACCEPTED` | Confirm the gateway was started with `LOCAL_DISPATCH_ENABLED=true`, then run `scripts/local worker`. Restart a stale bundle with `LOCAL_DISPATCH_ENABLED=true scripts/local restart-api`. Use `scripts/local tick` for dispatch repair. |
| Health is down or the hosted API returns `5xx` | Start with the AWS health checks above. Verify API Lambda state, API logs, stack status, database target and SSM permissions. Health can succeed when PostgreSQL is unreachable. |
| Browser fails before an API response | Verify the Vercel origin and production public variables, API Gateway CORS, and exact Cognito callback/logout URLs. Rebuild the frontend when its public variables change. Use the browser probes below. |
| API returns `401` or `403` | Check session expiry, the Cognito pool and app client, token type, and `film-assets/access` scope. For `403`, verify active user and organization, membership and platform-admin status as appropriate. Treat a foreign resource or `404` as an access or ID issue before inspecting storage. |
| `/admins` opens but access is denied | Verify `/v1/me` returns `is_admin: true` for the signed-in user in the intended environment. Check the admin role for that **application** user ID. |
| User profile email is blank | Verify the Cognito UserInfo response supplies verified email for the same subject, the API revision supports email persistence, and the runtime role can update `users.email`. [Email rollout procedure](../PRODUCTION_HANDOFF.md#1-persist-verified-cognito-email) |
| Grant is missing, rejected, or the response timed out | Verify intended `org_id`, workspace active status, positive integer credit string, and the receipt/audit. On an uncertain response use the same key and body. `CREDIT_LIMIT` means the credit-account maximum was reached. |
| `INSUFFICIENT_CREDITS` or `ESTIMATE_CHANGED` | Compare `available` credits with the latest `max_credits`. Held credits are already reserved. Refresh the quote and confirm the new maximum with the user. Use a new idempotency key for a changed request. |
| `ACTIVE_JOB_EXISTS` or `RECONCILING_JOB_LIMIT` | Look up nonterminal jobs for the workspace. Check deadlines, maintenance and queue age. Let the existing jobs settle or recover. |
| `MODEL_DISABLED` or `PRICING_UNAVAILABLE` | Verify the selected model, enabled pricing rule, latest active price version and provider rate validity. Install only a reviewed version for the correct environment. |
| `TOKEN_COUNT_UNAVAILABLE`, `RATE_LIMITED`, or `MODEL_INPUT_LIMIT` | Check whether throttling came from the app or Google. For counting, verify the API’s separate CountTokens secret, role permissions and provider quota. Missing counter configuration can block generation while a quote still appears. Use genuine input-limit errors to shorten or split the script. [Token counting rules](BILLING_PROTOCOL.md#6-tokenizer-and-current-backend-alignment) |
| `PROJECT_NOT_ACTIVE` or `PROJECT_HAS_ACTIVE_JOBS` | Pick an active project, unarchive it, or generate unfiled. A project with a nonterminal original job cannot be trashed yet. |
| `PROVIDER_UNAVAILABLE`, or “The speech provider is disabled or paused” | Read the Gemini control row and its exact pause reason. A closed database gate refuses new jobs before reserving credits. Resolve the credential, billing, or cost incident before using the guarded resume. Also check the service-specific switches if the feature is unavailable. |
| `SERVICE_DISABLED` for Voice Design | Read the Voice Design SSM flag. Ensure CDK configured `VOICE_DESIGN_WORKER_ENABLED=true` on the deployed Worker and the correct environment has enabled Voice Design pricing. Confirm the frontend is using the production origin and API. |
| Voice Design fails with `ORG_VOICE_LIMIT` or `PROVIDER_VOICE_LIMIT` | Count pending and stored voices, including Trash until deletion. Compare the app's slots with the Google project's capacity and any sharing across environments. Check purge failures and review orphan reports before requesting deletion. |
| Unable to use, save, or rename a voice | `VOICE_UNAVAILABLE` or `BASE_VOICE_UNAVAILABLE` warrants an ownership, lifetime and model check. If Keep says `NOT_SUPPORTED` without a network request, check for an older frontend bundle. Studio voices require admin routes for writes. |
| Job says “Generation failed. Your credits were returned” | Look up the job, terminal credit reservation and attempt. `PROVIDER_CREDENTIAL_ERROR`, provider budget exhaustion, unusable output and dispatch expiry can all produce the same customer message. Verify the release before advising a new submission. |
| `PROVIDER_BUDGET_UNAVAILABLE` or rollover | Compare the UTC month row, current committed and reserved cost and older held exposure. Check rate expiry and the attempt’s `budget_month`. Review the budget and original call evidence with the operator. A customer credit grant cannot expand provider spend. |
| A create call takes about a minute or returns `503` | Voice Design's deployed adapter has a 100-second create deadline after the timeout fix. A provider `503` can arrive within that window. Read `voice_design_call_failed`, `job_calls`, and the stored outcome. Leave ambiguous calls to scheduled lookup before any new paid request. |
| Job stays `PROCESSING`, `RECONCILING`, or arrives in DLQ | Compare lease and resolution deadlines with UTC now. Inspect queue mapping, Worker errors, maintenance heartbeat and attempt state. A lost response may still have been billed. Preserve the job and let the existing recovery paths resolve it. |
| `LedgerMismatch` or a stale unknown cost | Compare reservation, ledger, and provider cost evidence. Customer credits can be released while Gemini expense is unknown. Use the read-only queries below and preserve the original records for reconciliation. |
| Signed WAV or preview returns `403`, fails to play, or is missing | Check lifecycle and request a fresh signed URL through the authorized API. Check the browser’s S3 response and exact-origin CORS, then verify output publication and private object metadata. Expired or trashed content is unavailable for new URLs. |
| MP3 fails or mobile playback is blocked | Test original WAV first. MP3 converts in the browser and leaves stored WAV and credits intact. Retry playback via an explicit tap when the browser requires user activation. [Library and MP3 checks](plans/frontend-asset-lifecycle.md) |
| Asset, project, or voice stays in Trash or purge pending | Check its deadline, scheduled maintenance, and S3 or Gemini deletion errors. Recoverable asset/project trash defaults to 15 days. Physical deletion is verified before erasure. Preserve accounting and replay evidence. |

### Check browser access and CORS

Use `api_url` from the production AWS check, or the matching dev URL. Substitute the exact hosted origin for the environment. Expect HTTP `204` and the allowed origin and headers for preflight. Then verify sign-in, the scoped API request, signed media playback and sign-out from the actual browser.

```bash
frontend_origin=https://media-gen-store.vercel.app
read -r -p 'Verified test organization UUID: ' org_id
curl -sS -o /dev/null -D - -X OPTIONS "$api_url/v1/orgs/$org_id/jobs" \
  -H "Origin: $frontend_origin" \
  -H 'Access-Control-Request-Method: POST' \
  -H 'Access-Control-Request-Headers: authorization,content-type,idempotency-key'
```

S3 has separate CORS settings. Read them without generating a signed URL. Compare allowed origins and methods with the Network panel. A request can pass API CORS and fail on the subsequent S3 GET.

```bash
asset_bucket=$(aws cloudformation describe-stacks --stack-name FilmAssets-prod \
  --query "Stacks[0].Outputs[?OutputKey=='AssetBucket'].OutputValue | [0]" --output text)
aws s3api get-bucket-cors --bucket "$asset_bucket"
aws s3api get-public-access-block --bucket "$asset_bucket"
```

### Check a job, wallet, and provider in Neon

Open `psql -X` with your approved connection profile for the intended branch. Use an operator-approved role with access to these diagnostics. Some attempt and call columns are deliberately unavailable to `film_runtime`. Run in a read-only transaction. In the Neon SQL Editor, replace `:'job_id'::uuid` with the verified quoted UUID and omit `\prompt`.

```sql
BEGIN READ ONLY;
SELECT current_database(), current_user, now() AT TIME ZONE 'UTC' AS utc_now;
SELECT provider, enabled, paused_reason, paused_at::text FROM public.provider_controls;
SELECT month, limit_micro_usd, committed_micro_usd, reserved_micro_usd
  FROM public.platform_budgets
 WHERE month = date_trunc('month', now() AT TIME ZONE 'UTC')::date
    OR reserved_micro_usd > 0
 ORDER BY month DESC;

\prompt 'Job UUID: ' job_id
SELECT j.id, j.service, j.org_id, j.status, j.safe_error_code, j.internal_error_code,
       j.created_at, j.dispatch_deadline, j.lease_expires_at, j.resolution_deadline,
       j.charged_credits, r.status AS reservation_status, r.authorized_amount, r.settled_amount
  FROM public.jobs j LEFT JOIN public.credit_reservations r ON r.job_id = j.id
 WHERE j.id = :'job_id'::uuid;
SELECT id, phase, cost_status, failure_code, budget_month, exposure_micro_usd,
       actual_cost_micro_usd, submitted_at, finished_at
  FROM public.job_attempts WHERE job_id = :'job_id'::uuid ORDER BY created_at;
SELECT kind, available_delta, reserved_delta, created_at
  FROM public.credit_ledger WHERE job_id = :'job_id'::uuid ORDER BY id;
SELECT id, deletion_status, details->>'duration_ms' AS duration_ms, bytes
  FROM public.assets WHERE job_id = :'job_id'::uuid;
SELECT ordinal, state, hold_micro_usd, actual_micro_usd, frames
  FROM public.dialogue_calls WHERE job_id = :'job_id'::uuid ORDER BY ordinal;
SELECT ordinal, state, error_code, hold_micro_usd, actual_micro_usd, submitted_at, finished_at
  FROM public.job_calls WHERE job_id = :'job_id'::uuid ORDER BY ordinal;
SELECT id, status, preview_bytes, provider_expires_at
  FROM public.voices WHERE job_id = :'job_id'::uuid ORDER BY ordinal;
ROLLBACK;
```

| Job status | What to verify |
| --- | --- |
| `ACCEPTED` | One credit reservation. If the job is old, check dispatch, the main queue, the provider gate and the dispatch deadline. |
| `PROCESSING` | An active attempt. Check its phase, lease, provider exposure and call states. |
| `RECONCILING` | Recovery has a fixed deadline. Check the attempt and observe scheduled recovery before issuing a new paid job. |
| `COMPLETED` | A single settlement. Speak has a verified WAV asset. Voice Design can complete with fewer variants than requested and settle for the confirmed outputs. |
| `FAILED` | A single release. Confirm `RELEASED` and inspect attempt cost separately before marking the incident resolved. |

For a specific job, query its ID in Worker logs using the discovered `worker_logs` group. Older revisions may log a metric or Lambda request ID without a job ID. Correlate by UTC submission time and database state. The local Speak diagnostic patch adds `tts_provider_http_error` if separately deployed. The earlier deployed Voice Design patch logs `voice_design_call_failed` with the upstream status when available.

```bash
read -r -p 'Verified job UUID for log lookup: ' job_id
aws logs tail "$worker_logs" --since 2h --filter-pattern "\"$job_id\""
```

### Check production prices, bootstrap, and maintenance

Inspect effective pricing versions and subscription or quota settings before changing spend controls. Use the approved seed or migration instructions for writes. Preserve accepted job snapshots and existing committed and reserved amounts. Production launch settings were 500 credits per measured Speak minute, 1,200 credits per created Voice Design variant, and a 25 USD monthly application budget. Treat the live rows and approved rate-card review as the source for the current month.

```sql
SELECT r.service, r.provider, r.model, r.billing_unit, r.enabled,
       p.version, p.credits_per_unit, p.created_at
  FROM public.pricing_rules r
  LEFT JOIN LATERAL (
    SELECT version, credits_per_unit, created_at FROM public.pricing_rule_ledger
     WHERE pricing_rule_id = r.id AND created_at <= statement_timestamp()
     ORDER BY version DESC LIMIT 1
  ) p ON true
 ORDER BY r.service, r.model;
```

Use [reviewed pricing and budget setup](phase-4-dev-handoff.md#change-or-renew-the-monthly-cap) for the budgeting pattern, using the intended environment's approved amounts. The production [Neon and Voice Design runbook](../infra/README.md#activation-sequence) records the production install procedure. A wallet mismatch, a budget that cannot reconcile, or a missing migration/grant should be diagnosed before reopening paid work. Keep exact information about the deployed revision and pending journal entries in the incident record.

For a production admin bootstrap, have the intended user sign in and confirm their application UUID via `/v1/me`. The operator verifies identity, uses the direct owner `psql` session, and records the approval. The following **writes** an admin grant and audit entry together. Existing roles, including inactive ones, are left for operator review. The actor is the database operator, so this initial grant carries its authorization in the audit reason.

```sql
\prompt 'Verified active application user UUID: ' user_id
\prompt 'Approved admin bootstrap reason: ' admin_reason
WITH active_user AS (
  SELECT id FROM public.users
   WHERE id = :'user_id'::uuid AND is_active
     AND length(btrim(:'admin_reason')) > 0
   FOR UPDATE
), added AS (
  INSERT INTO public.platform_admins(user_id)
  SELECT id FROM active_user
  ON CONFLICT (user_id) DO NOTHING
  RETURNING user_id
)
INSERT INTO public.admin_audit(action, target_type, target_id, reason)
SELECT 'ADMIN_BOOTSTRAP', 'user', user_id::text, :'admin_reason' FROM added
RETURNING id, target_id, created_at;
```

Verify one audit row and use the user's approved session to confirm `is_admin: true` and `/admins` access. If the command returns zero rows, inspect the target and any existing role before taking further action.

For missing maintenance, compare the Scheduler state and target with Worker logs and alarm state. Investigate access to the intended database and bucket, function timeouts and queue permissions. Investigate orphan records with the lead operator and provider before deleting anything. Never use queue redrive as a way to retry a paid provider call, or edit the credit ledger to clear an alarm. Preserve the original job and evidence for recovery. [Recovery rules](../RULES.md#r3--execution-and-recovery) · [Storage and deletion rules](../RULES.md#r4--artifact-storage-access-and-privacy)
