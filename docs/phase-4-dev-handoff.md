# Phase 4 deployed dev acceptance

Target the operator-designated AWS dev account ending in `1846` in `ap-southeast-2`. The operator runs live steps under R5 and explicitly authorized Codex to execute the Milestone 3 baseline deployment and remove its failed stack record while preserving the retained bucket. Use the approved development database branch and a dedicated Cognito test account. Keep production configuration and data out of the exercise. The dev preview uses the existing API Lambda, Worker Lambda, main queue, DLQ, Scheduler and private bucket.

## Deployment and review status

| Area | Last recorded evidence | Remaining acceptance |
| --- | --- | --- |
| Sydney infrastructure | `FilmAssets-dev` reached `UPDATE_COMPLETE` with the dialogue API, 512 MB Worker and provider alarm. Health and tokenless profile checks passed. Scheduled maintenance completed with zero invariant mismatches. | Validate the signed-in browser and private S3 path on the intended hosted origin. |
| Neon and secrets | 23 matching migration hashes through 0022, verified restricted pooled runtime login and a December application cap of USD 25. The CountTokens credential passed a live probe and pricing version 2 is installed. The branch expires December 17, 2026 at 07:08:40 UTC. | Record provider tier and quota for production planning. |
| Auth and integration | Sydney localhost managed login, scoped API reads, HTTP 204 preflight and delivered SNS test email. Frontend Cognito flow, cursor paging, credit precision and WAV download passed with local browser fixtures. | Confirm the Vercel stable domain and run hosted OAuth, API and S3 checks. [Frontend operator handoff](frontend-auth-handoff.md) |
| Gemini TTS | The authorized Sydney dev job completed once, settled 3 credits, and published an original WAV verified against PostgreSQL and its manifest. The operator played and downloaded it from the signed-in localhost frontend. Paid SSM controls were reset. | Record project tier and quota values. [Smoke evidence](#verified-sydney-one-job-execution) |
| Final review | Repository re-review passed. Hosted email backfill, SNS delivery and the one-job execution have evidence. | Complete deployed independent review and the separate Phase 5 hosted acceptance. |

## Milestone 1 — Sydney discovery and database isolation

On 2026-12-10, STS confirmed that the `film-assets-dev` profile targets account `371861911846`. Read-only calls in Sydney found no `FilmAssets-dev`, `FilmAssetsDevToolkit` or default `CDKToolkit` stack, no `/cdk-bootstrap/filmdev/version` parameter, and no parameters under `/film-assets/dev/`. Both expected Lambda functions, both queues and the Scheduler group were absent. A Sydney tag query for `Application=FilmAssets` and `Environment=dev` returned no resources.

At discovery, Neon project `rapid-violet-03171066` had only its default `production` branch. The existing repository connection pointed to that branch. Use the separate Sydney dev endpoint for acceptance.

The operator can create `phase4-sydney-dev` in the existing project via **Branches → New branch → Schema only**. Keep the existing default selection for the project and confirm the new branch has its own read-write endpoint and sufficient time before expiry. Schema-only can inherit database objects without the rows in the migration journal. Inspect its catalog before applying Drizzle. If the new branch already contains copied application objects without their migration history, use a fresh empty database on the dev branch.

Record the new branch ID and direct endpoint hostname, along with the database name. Keep the connection string and passwords private. Branch and compute usage depend on the Neon plan. [Branch setup](https://neon.com/docs/manage/branches#create-a-branch) · [Neon plan allowances](https://neon.com/docs/introduction/plans)

The operator created `phase4-sydney-dev` (`br-dawn-moon-bkbq8opn`). Neon metadata confirms a non-default branch initialized from schema only, with its Sydney read-write endpoint at `ep-long-king-bkusauw8.c-2.ap-southeast-2.aws.neon.tech`. Before setup, `neondb` reported PostgreSQL 18.7 with no public tables, Drizzle journal, application budget table, or `film_runtime` role. The branch expires on 2026-12-17 at 07:08 UTC.

## Milestone 2 — Bootstrap Sydney

The toolkit and its `filmdev` version parameter were absent in discovery. Run the [operator bootstrap command](../infra/README.md#bootstrap-and-deploy-dev) against profile `film-assets-dev`, account `371861911846`, region `ap-southeast-2`, and toolkit stack `FilmAssetsDevToolkit`. Use the approved CloudFormation execution policy. The bootstrap creates asset storage and deployment roles. Check that the toolkit is complete and the version parameter has a value before proceeding to the baseline stack. The database and paid generation are outside this step. [AWS bootstrap resources](https://docs.aws.amazon.com/cdk/v2/guide/bootstrapping.html)

### Recover the failed first bootstrap

The first attempt supplied the operator's STS session ARN in the managed-policy field. CloudFormation rejected it and left `FilmAssetsDevToolkit` at `ROLLBACK_COMPLETE` with termination protection enabled. The `filmdev` version parameter and application stack are absent. CloudFormation retained the exact staging bucket below. A read-only check confirmed its owner, Sydney region, and zero object versions, delete markers, or multipart uploads.

Choose the approved IAM managed policy **before** removing the failed bootstrap. The existing operator role has the AWS-managed `arn:aws:iam::aws:policy/AdministratorAccess` policy, which IAM reports as attachable. It grants broad account access to the CloudFormation execution role. Use it only if that scope is approved for this dev account. No customer-managed IAM policies were listed. An ARN beginning with `arn:aws:sts::` identifies a session, while the execution policy must use the IAM `policy/` resource. [CDK execution-role security](https://docs.aws.amazon.com/cdk/v2/guide/best-practices-security.html)

If you approve removing the failed toolkit and its empty retained bucket, run this operator-only sequence. It validates the policy and checks the failed stack and bucket again before deletion. S3 deletion is non-recursive.

```bash
(
  set -euo pipefail
  export AWS_PROFILE=film-assets-dev
  export AWS_REGION=ap-southeast-2 AWS_DEFAULT_REGION=ap-southeast-2
  account=371861911846
  stack=FilmAssetsDevToolkit
  bucket=cdk-filmdev-assets-371861911846-ap-southeast-2
  test "$(aws sts get-caller-identity --query Account --output text)" = "$account"

  read -rp 'Approved CloudFormation managed policy ARN: ' policy
  [[ "$policy" =~ ^arn:aws:iam::(aws|371861911846):policy/.+ ]]
  test "$(aws iam get-policy --policy-arn "$policy" --query Policy.IsAttachable --output json)" = true

  test "$(aws cloudformation describe-stacks --stack-name "$stack" \
    --query 'Stacks[0].StackStatus' --output text)" = ROLLBACK_COMPLETE
  test "$(aws cloudformation list-stack-resources --stack-name "$stack" \
    --query 'StackResourceSummaries[?LogicalResourceId==`"StagingBucket"` && ResourceStatus==`"DELETE_SKIPPED"`].PhysicalResourceId | [0]' \
    --output text)" = "$bucket"
  test "$(aws s3api get-bucket-location --bucket "$bucket" \
    --expected-bucket-owner "$account" --query LocationConstraint --output text)" = "$AWS_REGION"
  aws s3api list-object-versions --bucket "$bucket" --expected-bucket-owner "$account" \
    --max-keys 1 --no-paginate --output json |
    jq -e '(.IsTruncated == false) and ((.Versions // []) | length == 0) and ((.DeleteMarkers // []) | length == 0)' >/dev/null
  aws s3api list-multipart-uploads --bucket "$bucket" --expected-bucket-owner "$account" \
    --max-uploads 1 --no-paginate --output json |
    jq -e '(.IsTruncated == false) and ((.Uploads // []) | length == 0)' >/dev/null

  aws cloudformation update-termination-protection --stack-name "$stack" --no-enable-termination-protection
  aws cloudformation delete-stack --stack-name "$stack"
  aws cloudformation wait stack-delete-complete --stack-name "$stack"
  aws s3api delete-bucket --bucket "$bucket" --expected-bucket-owner "$account"

  pnpm --dir infra exec cdk bootstrap "aws://$account/$AWS_REGION" \
    --profile "$AWS_PROFILE" --qualifier filmdev --toolkit-stack-name "$stack" \
    --cloudformation-execution-policies "$policy" --termination-protection
  aws cloudformation describe-stacks --stack-name "$stack" \
    --query 'Stacks[0].{Status:StackStatus,Protected:EnableTerminationProtection}' --output json
  aws ssm get-parameter --name /cdk-bootstrap/filmdev/version --query Parameter.Value --output text
)
```

Expect `CREATE_COMPLETE`, termination protection enabled and a positive integer bootstrap version. If a guard fails, inspect its output before retrying. The re-created toolkit can incur S3 and ECR charges as deployment assets are used. It sends no Gemini requests. [CloudFormation termination protection](https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/using-cfn-protect-stacks.html)

The operator completed the retry. Read-only verification confirmed `FilmAssetsDevToolkit` at `CREATE_COMPLETE`, termination protection enabled, and `/cdk-bootstrap/filmdev/version` set to `34`. The application stack is still absent. Reuse the toolkit.

## Milestone 3 — Deploy the baseline with generation disabled

From the repository root, target the verified Sydney account. Synthesize with preview and maintenance smoke disabled, then review the diff before proceeding.

### Recover from the Sydney Worker memory limit

The first app deployment was rejected when Lambda compared the proposed 1,024 MB Worker with the account's reported 512 MB maximum. `FilmAssets-dev` is at `ROLLBACK_COMPLETE` with termination protection off. The version-34 toolkit remains healthy. CloudFormation rolled back both function resources and retained the private asset bucket and policy. Readback found zero object versions, delete markers, and multipart uploads, and no dev SSM parameters remain. AWS documents reduced memory limits for newer accounts and does not offer a request to raise the memory quota. The reported 400 concurrent executions are a separate quota. [AWS Lambda deployment troubleshooting](https://docs.aws.amazon.com/lambda/latest/dg/troubleshooting-deployment.html)

The CDK override `FILM_ASSETS_WORKER_MEMORY_MB=512` requires an explicit dev account and excludes the standalone maintenance wiring smoke. For the baseline, keep preview and maintenance smoke off so both event mappings and the schedule stay disabled. The default is 1,024 MB.

To retry this failed deployment, check the account, rollback status and exact retained bucket before removing the failed application stack record. Preserve the retained bucket and its policy. The block below is for a stack still in `ROLLBACK_COMPLETE`.

```bash
(
  set -euo pipefail
  export AWS_PROFILE=film-assets-dev
  export AWS_REGION=ap-southeast-2 AWS_DEFAULT_REGION=ap-southeast-2
  export FILM_ASSETS_ACCOUNT=371861911846 FILM_ASSETS_STAGE=dev
  export FILM_ASSETS_PHASE4_DEV_PREVIEW=false FILM_ASSETS_MAINTENANCE_SMOKE=false
  export FILM_ASSETS_WORKER_MEMORY_MB=512

  test "$(aws sts get-caller-identity --query Account --output text)" = "$FILM_ASSETS_ACCOUNT"
  test "$(aws cloudformation describe-stacks --stack-name FilmAssets-dev \
    --query 'Stacks[0].StackStatus' --output text)" = ROLLBACK_COMPLETE
  test "$(aws cloudformation describe-stacks --stack-name FilmAssets-dev \
    --query 'Stacks[0].EnableTerminationProtection' --output json)" = false
  test "$(aws cloudformation list-stack-resources --stack-name FilmAssets-dev \
    --query 'StackResourceSummaries[?ResourceType==`"AWS::S3::Bucket"` && ResourceStatus==`"DELETE_SKIPPED"`].PhysicalResourceId | [0]' \
    --output text)" = filmassets-dev-assets9a31d427-xycy9buomnvy
  aws cloudformation delete-stack --stack-name FilmAssets-dev
  aws cloudformation wait stack-delete-complete --stack-name FilmAssets-dev
  pnpm --dir infra synth
  pnpm --dir infra exec cdk --app cdk.out diff FilmAssets-dev \
    --method template --profile "$AWS_PROFILE"
)
```

Review that the new diff shows 512 MB for Worker memory. Then use the deploy and verification commands below. The synthesized `cdk.out` from the recovery block already includes the 512 MB setting, so a second synth is unnecessary. After deployment, use `aws lambda get-function-configuration --function-name film-assets-dev-worker --query MemorySize --output text` to confirm `512` and check the disabled safeguards.

### Baseline synthesis and deployment

```bash
export AWS_PROFILE=film-assets-dev
export AWS_REGION=ap-southeast-2 AWS_DEFAULT_REGION=ap-southeast-2
export FILM_ASSETS_ACCOUNT=371861911846 FILM_ASSETS_STAGE=dev
export FILM_ASSETS_PHASE4_DEV_PREVIEW=false FILM_ASSETS_MAINTENANCE_SMOKE=false
export FILM_ASSETS_WORKER_MEMORY_MB=512
test "$(aws sts get-caller-identity --query Account --output text)" = "$FILM_ASSETS_ACCOUNT" || exit 1
pnpm --dir infra synth
pnpm --dir infra exec cdk --app cdk.out diff FilmAssets-dev \
  --method template --profile "$AWS_PROFILE"
```

Expect new baseline resources, including two Lambdas, a private bucket, queues, Cognito, one runtime KMS key, and their monitoring. The locally inspected template contains two disabled event-source mappings, a disabled schedule and `live-generation-enabled=false`. If the diff matches that scope, deploy from the same shell and keep the approval prompt enabled.

```bash
export AWS_PROFILE=film-assets-dev AWS_REGION=ap-southeast-2 AWS_DEFAULT_REGION=ap-southeast-2
export FILM_ASSETS_ACCOUNT=371861911846
test "$(aws sts get-caller-identity --query Account --output text)" = "$FILM_ASSETS_ACCOUNT" || exit 1
pnpm --dir infra exec cdk --app cdk.out deploy FilmAssets-dev \
  --toolkit-stack-name FilmAssetsDevToolkit --profile "$AWS_PROFILE" \
  --require-approval broadening
```

Read back the deployed safeguards. The runtime key output will be used for the dev SecureString parameters in the next milestone.

```bash
aws cloudformation describe-stacks --stack-name FilmAssets-dev \
  --query 'Stacks[0].{Status:StackStatus,Outputs:Outputs[?OutputKey==`"RuntimeSecretsKeyArn"`]}' --output json
aws lambda list-event-source-mappings --function-name film-assets-dev-worker \
  --query 'EventSourceMappings[].{State:State,BatchSize:BatchSize}' --output json
aws scheduler get-schedule --group-name film-assets-dev --name film-assets-dev-maintenance \
  --query State --output text
aws ssm get-parameter --name /film-assets/dev/config/live-generation-enabled \
  --query Parameter.Value --output text
api_url=$(aws cloudformation describe-stacks --stack-name FilmAssets-dev \
  --query 'Stacks[0].Outputs[?OutputKey==`"ApiUrl"`].OutputValue | [0]' --output text)
curl -fsS "$api_url/health"
```

Pass with `CREATE_COMPLETE`, the runtime key output, two `Disabled` mappings, a `DISABLED` schedule, `false` in SSM, and `{"status":"ok"}` from health. The baseline creates one billable customer-managed KMS key at AWS's published USD 1 per month, prorated. The template also creates 18 CloudWatch alarms. Alarm and usage charges depend on regional pricing and account allowances. This step sends no paid Gemini requests. If the first application deployment fails, capture the first failed CloudFormation event and preserve the toolkit for diagnosis. [KMS pricing](https://aws.amazon.com/kms/pricing/) · [CloudWatch pricing](https://aws.amazon.com/cloudwatch/pricing/)

### Verified Sydney baseline

On 2026-12-10, the approved deployment reached `CREATE_COMPLETE` in account `371861911846`. The deployed API is `https://80n3ucnmg9.execute-api.ap-southeast-2.amazonaws.com`, and the active private bucket is `filmassets-dev-assets9a31d427-qvntxqpzd410`. The original retained bucket `filmassets-dev-assets9a31d427-xycy9buomnvy` and its private policy survived removal of the failed stack.

Readback confirmed the two active ARM64 Node.js 26 functions at 256 MB and 512 MB, both Lambda generation and preview flags set to false, two disabled SQS mappings, the disabled schedule, and `live-generation-enabled=false` as the only dev SSM parameter. The customer-managed runtime KMS key is enabled. The new bucket has all four public-access blocks set and a nonpublic policy. `GET /health` returned HTTP 200 and `{"status":"ok"}`. Unauthenticated `GET /v1/me` returned HTTP 401.

The [dev database and runtime parameters](#verified-dev-database-and-runtime-configuration) were set up on this baseline. The hosted preview will use the separately approved and locally validated 512 MB dev configuration.

## Prepare and deploy without spending

Complete the [dev account and toolkit preflight](../infra/README.md#operator-preflight-in-the-dev-account) and retain the last deployed CDK assembly. Confirm the active Google AI Studio project, tier, RPM, TPM and RPD. Record the approved monthly application cap in integer micro-USD independently of the Google console cap. The published December exposure bound for one request is 151,552 micro-USD. Revalidate current rates before approving a request. [Provider spike record](provider-spikes.md)

The operator confirmed that the Google console cap is configured and raised the PostgreSQL cap for deployed dev to USD 25 per UTC month. Apply it using [the cap statement below](#change-or-renew-the-monthly-cap). The per-job smoke ceiling and permission to enable paid generation are separate.

On a first deployment, run the [baseline wiring deployment](../infra/README.md#bootstrap-and-deploy-dev) with `FILM_ASSETS_PHASE4_DEV_PREVIEW=false`. Wait for the stack to create the runtime KMS key and leave both queue mappings disabled. Prepare the database and parameters below before redeploying with the preview enabled.

On the approved isolated dev database, use the direct migration URL and a schema-owner role. Provision `film_runtime` in a direct SQL session as a login without administrator privileges. Issue a temporary random password and use the branch-scoped Neon credential reset to set its final password. Default role creation in the Neon Console grants `neon_superuser` membership. Supply the direct URL as `PHASE4_DEV_MIGRATION_URL` in a private terminal. Enter the verified database name as `PHASE4_DEV_DB_NAME` and direct endpoint hostname as `PHASE4_DEV_DB_HOST`. [Neon role management](https://neon.com/docs/manage/roles)

```bash
(
  cd backend
  node --import tsx --input-type=module <<'JS'
  import { readFile } from "node:fs/promises";
  import { drizzle } from "drizzle-orm/node-postgres";
  import { migrate } from "drizzle-orm/node-postgres/migrator";
  import { createPool } from "./src/database/client.ts";
  const url = new URL(process.env.PHASE4_DEV_MIGRATION_URL);
  if (url.hostname !== process.env.PHASE4_DEV_DB_HOST ||
      decodeURIComponent(url.pathname.slice(1)) !== process.env.PHASE4_DEV_DB_NAME) {
    throw new Error("Dev migration target does not match the verified endpoint and database");
  }
  const pool = createPool(url.href);
  try {
    const { rows } = await pool.query(
      "SELECT current_database() AS name, to_regrole('film_runtime') IS NOT NULL AS runtime_role"
    );
    if (rows[0].name !== process.env.PHASE4_DEV_DB_NAME || !rows[0].runtime_role)
      throw new Error("Unexpected database or missing film_runtime role");
    await migrate(drizzle(pool), { migrationsFolder: "./drizzle" });
    await pool.query(await readFile("./scripts/runtime-grants.sql", "utf8"));
  } finally {
    await pool.end();
  }
JS
)
```

Apply the migration before deploying the preview bundles. Inspect the Drizzle migration journal and confirm that the runtime role can execute the granted functions. Keep additive migrations in place if the application is rolled back. Recover a failed migration by inspecting the migration journal and applying a reviewed forward fix on the dev branch.

Use SecureString parameters with the stack's `RuntimeSecretsKeyArn`. Populate `/film-assets/dev/secrets/database-url` with the pooled URL for `film_runtime`, `/film-assets/dev/secrets/job-digest/keyring` with the versioned `{"current":1,"keys":{"1":"…"}}` format using a cryptographically generated 32-byte hex value, and `/film-assets/dev/secrets/gemini-api-key` with the approved dev key. Preserve historical digest versions for replay. Use Parameter Store in a private operator session. Verify names and value types without printing secret values.

### Verified dev database and runtime configuration

On 2026-12-10, the operator authorized Codex to set up the isolated branch `br-dawn-moon-bkbq8opn` and the Sydney dev parameters. All 16 installed migration hashes matched the repository through 0015, and `jobs.original_input` was present as JSONB. The December UTC budget had `10000000` micro-USD of limit and zero committed and reserved. The database Gemini provider control was disabled.

The `film_runtime` role authenticated through the pooled endpoint with TLS verification. It has the repository runtime grants and lacks administrator membership, schema creation and budget update privileges. The three SecureStrings were created at version 1 and each decrypted successfully under the stack's runtime KMS key in the setup session. The application pool opened the stored database URL, read the cap and confirmed zero jobs and a disabled Gemini provider. API health returned HTTP 200. The AWS paid-generation parameter, both SQS mappings and the schedule were disabled after setup. Lambda-role access from a deployed preview still needs a hosted check. The branch expiry remains 2026-12-17 at 07:08 UTC.

To verify the parameter metadata without retrieving any secret values, run the following. Expect three `SecureString` rows using the stack's runtime key.

```bash
aws --profile film-assets-dev --region ap-southeast-2 ssm describe-parameters \
  --parameter-filters 'Key=Name,Option=BeginsWith,Values=/film-assets/dev/secrets/' \
  --query 'Parameters[].{Name:Name,Type:Type,Key:KeyId,Version:Version}' --output table
```

### Deploy the preview with the paid flag off

The 2026-12-10 Sydney probe requested 1,024 MB with paid generation and triggers disabled. Lambda returned `ValidationException` and a 512 MB maximum. Readback confirmed the original 512 MB Worker and healthy baseline. The operator then approved local validation at 512 MB. Strict synthesis verified two Lambdas, the preview triggers, and both paid controls disabled. AWS documents automatic promotion for reduced new-account memory limits. [Lambda deployment troubleshooting](https://docs.aws.amazon.com/lambda/latest/dg/troubleshooting-deployment.html) · [Lambda service quotas](https://docs.aws.amazon.com/lambda/latest/dg/gettingstarted-limits.html)

The bundled Worker handled a mocked 6,022,144-byte WAV with 12 seconds of PCM and ancillary padding through local PostgreSQL and the AWS Emulator. It matched the stored bytes and settled within the three-credit hold. The isolated Vitest run on the local host peaked at 241,140 KiB RSS and took 2.82 seconds end to end. Hosted Lambda `REPORT` measurements remain pending. To repeat the local check with the marked PostgreSQL and emulator already running, use the pinned Node 26 runtime.

```bash
(
  cd backend
  pnpm bundle:lambda
  /usr/bin/time -f 'Peak RSS %M KiB, elapsed %e seconds' \
    pnpm exec vitest run tests/phase3/dispatch.test.ts -t 'settles a maximum-size native WAV'
)
```

Use the deployment commands below after separate approval for the live preview. When reviewing the diff, expect the dev Worker to stay at 512 MB, the preview configuration and triggers to activate, and the paid SSM flag to stay false. Retain the last verified 512 MB baseline assembly for rollback.

```bash
export AWS_PROFILE=film-assets-dev AWS_REGION=ap-southeast-2 AWS_DEFAULT_REGION=ap-southeast-2
export FILM_ASSETS_STAGE=dev FILM_ASSETS_PHASE4_DEV_PREVIEW=true
export FILM_ASSETS_ACCOUNT=371861911846 FILM_ASSETS_WORKER_MEMORY_MB=512
export FILM_ASSETS_MAINTENANCE_SMOKE=false
test "$(aws sts get-caller-identity --query Account --output text)" = "$FILM_ASSETS_ACCOUNT" || exit 1
test "$AWS_REGION" = ap-southeast-2 || exit 1
pnpm --dir infra synth
pnpm --dir infra exec cdk --app cdk.out diff FilmAssets-dev --method template
pnpm --dir infra exec cdk --app cdk.out deploy FilmAssets-dev \
  --toolkit-stack-name FilmAssetsDevToolkit --require-approval broadening
```

The dev preview enables both queue mappings with batch size one and max concurrency two, and activates the existing 15-minute Scheduler. Both the global SSM flag and selected-job setting default to disabled. The Worker may list the dedicated bucket for inventory and inspect its versioning state. API S3 access remains limited to original WAV reads for URL signing.

### Verified hosted 512 MB preview

On 2026-12-10, the operator authorized this deployment. `FilmAssets-dev` reached `UPDATE_COMPLETE` in account `371861911846`, Sydney. Readback showed the 256 MB API and 512 MB Worker active in preview mode, two enabled mappings at batch size one and max concurrency two, and the enabled 15-minute schedule. The global paid flag is `false`, the selected job is `disabled`, and the database Gemini provider control is disabled. All three runtime SecureStrings stayed at version 1, and the existing S3 bucket passed all four public-access block checks.

The scheduled Worker completed the PostgreSQL maintenance and S3 inventory run at 09:26:52 UTC. Its Lambda REPORT recorded **515.38 ms** and **129 MB peak memory** out of **512 MB**. The database confirms the inventory timestamp, zero jobs, and zero committed Gemini expense. This verifies the Worker role can open the encrypted database connection and inspect the private bucket. The paid WAV path still needs hosted measurement.

API health returned HTTP 200 and tokenless `/v1/me` returned HTTP 401. Cognito discovery and the app client authorization-code flow with `film-assets/access` were confirmed. The active API and bucket are the ones listed under [verified baseline](#verified-sydney-baseline).

The approved hosted Cognito email/password test used one synthetic account with delivery suppressed. PKCE yielded a scoped access token, and a real browser at the registered localhost origin returned HTTP 200 from `/v1/me`. The authenticated organization, project, job, asset and balance reads returned HTTP 200. The ID token and foreign organization returned HTTP 403. A browser preflight initially returned 401. The approved AWS update added an unprotected `OPTIONS` route and the deployed preflight returned HTTP 204. Unregistered origins received no CORS allow-origin header.

The SNS topic has one confirmed email subscription. The first test alarm was denied by the topic policy. The approved AWS update allows CloudWatch to publish only from the deployed stack's alarms in this account. CloudWatch reported a successful publish on the retry. The operator confirmed receipt. Provider quota evidence and the paid smoke remain pending. Paid generation and the Gemini job selector remained off throughout the checks.

For a preview rollback, keep the paid flag off and redeploy the verified 512 MB baseline assembly. Verify both mappings and the schedule return to disabled and `/health` returns HTTP 200. Keep the installed migrations, budget, and encrypted parameters for the next attempt.

### Frontend integration handoff

The operator approved the Phase 5 email/password and read-only workspace milestone. Dev email persistence was deployed and verified. The localhost TTS preview was used to stage the one-job smoke. See the [frontend auth handoff](frontend-auth-handoff.md)
for Vercel variables, stable-domain selection, proposed Cognito and CORS entries, and hosted browser acceptance.
The operator confirmed receipt of the Sydney SNS test notification. Paid execution was disabled after the smoke.

## Run one paid Sydney dev smoke

The first run is recorded below. Use these commands for a separately authorized repeat only. Confirm the isolated dev branch is still active.

Use one selected job in the dev preview. The operator executes live AWS, Neon and Gemini steps in the designated dev environment. The frontend stays in its read-only rollout. The Worker uses Parameter Store for the global flag and selected job while continuing to require an enabled database provider rule and sufficient budget. Leave the Lambda environment's `LIVE_GENERATION_ENABLED` value at its deployed default.

### Approved ceiling and production boundary

The operator accepted USD 0.151552 (151,552 micro-USD) for the next one-job Sydney dev smoke, interpreted as the exact December Standard-rate exposure discussed in the prior review. The earlier USD 0.015 request was below that exposure. The operator reported a free-tier project with credits. Verify the active tier and model quota for the key backing the dev Lambda before dispatch. If the project serves the call on the free tier, the smoke verifies live provider execution and the app's accounting, while paid-tier charging requires separate evidence. [Gemini Standard pricing](https://aistudio.google.com/docs/pricing#gemini-3.8-flash-tts) · [Gemini billing](https://aistudio.google.com/docs/billing)

The rate card expires on January 1, 2027 at 00:00 UTC. Use the new rate card and confirm a new ceiling before a later run. CDK and the Worker currently restrict generation to the dev preview. See [deploy the production baseline](../infra/README.md#deploy-the-production-baseline) for the separate Sydney production stack and its release gates.

### Confirm the target and spending bounds

1. In Google AI Studio, confirm the project backing the Sydney dev Gemini key, its current billing tier, and the displayed `gemini-3.8-flash-tts` RPM, TPM and RPD. Record project identity, limits, and the active Google budget or spend control without recording the key. A public rate-limit page cannot establish this project's entitlement. [Gemini rate limits](https://aistudio.google.com/docs/rate-limits)
2. Confirm the one-call ceiling and UTC monthly application cap before the smoke. The existing approved monthly cap is USD 10. At December Standard rates the Worker's full-model exposure calculation is 151,552 micro-USD from 8,192 input and 16,384 output tokens. The approved ceiling for this one dev job equals that bound. Recheck the model rates and use the rate-card version valid at submission. [Model limits](https://aistudio.google.com/docs/models/gemini-3.8-flash-tts) · [Standard pricing](https://aistudio.google.com/docs/pricing#gemini-3.8-flash-tts)
3. Use a private operator shell with tracing off. Define `film_output` from the [dev wiring guide](../infra/README.md#verify-dev-wiring). Run this preflight in the same shell used for admission and activation.

```bash
set -euo pipefail
set +x
export AWS_PROFILE=film-assets-dev AWS_REGION=ap-southeast-2 AWS_DEFAULT_REGION=ap-southeast-2
test "$(aws sts get-caller-identity --query Account --output text)" = 371861911846
test "$(film_output ApiUrl)" = https://80n3ucnmg9.execute-api.ap-southeast-2.amazonaws.com
test "$(aws ssm get-parameter --name /film-assets/dev/config/live-generation-enabled \
  --query Parameter.Value --output text)" = false
test "$(aws ssm get-parameter --name /film-assets/dev/config/gemini-preview-job \
  --query Parameter.Value --output text)" = disabled
```

In the approved isolated dev database, confirm the active branch and migration version, then check the current UTC budget and provider control.

```sql
SELECT month, limit_micro_usd, committed_micro_usd, reserved_micro_usd
FROM platform_budgets
WHERE month = date_trunc('month', clock_timestamp() AT TIME ZONE 'UTC')::date;

SELECT provider, enabled, paused_reason
FROM provider_controls WHERE provider = 'gemini';

SELECT p.id, p.enabled, l.version, l.estimation_policy->'gemini' AS gemini_rate_card
FROM pricing_rules p JOIN pricing_rule_ledger l ON l.pricing_rule_id=p.id
WHERE p.service='tts' AND p.provider='gemini' AND p.model='gemini-3.8-flash-tts'
ORDER BY l.version DESC;
```

Use the following transaction for a first pricing install in the dev migration-owner psql session with `ON_ERROR_STOP=1`. The provider control supports an existing disabled row. An existing reviewed pricing rule should be reused after verifying its active policy and version. For that case, execute only the provider upsert in its own transaction. If a provider pause reason exists, resolve it before enabling. Preserve all earlier pricing versions and financial evidence. The AWS flag stays false during admission.

```sql
BEGIN;
INSERT INTO pricing_rules (service,provider,model,billing_unit,enabled)
VALUES ('tts','gemini','gemini-3.8-flash-tts','PER_OUTPUT_MINUTE',true)
RETURNING id AS price_id \gset
INSERT INTO pricing_rule_ledger (
  pricing_rule_id,version,credits_per_unit,output_ms_per_input_token,
  provider_cost_micro_usd_per_unit,estimation_policy,reason
) VALUES (:'price_id',1,60,20,0,
  '{"schema_version":1,"voices":["Kore"],"max_input_bytes":256,"max_output_ms":12000,
    "input_credits_per_thousand":"3","input_micro_usd_per_thousand":"0",
    "fixed_fee_credits":"0","fixed_fee_micro_usd":"0","reservation_buffer_bps":2500,
    "gemini":{"input_micro_usd_per_million":"500000","output_micro_usd_per_million":"9000000",
    "valid_until":"2027-01-01T00:00:00Z","max_output_tokens":250}}',
  'Operator approved dev preview policy');
INSERT INTO provider_controls(provider,enabled) VALUES ('gemini',true)
ON CONFLICT (provider) DO UPDATE SET enabled=true
WHERE provider_controls.paused_reason IS NULL
RETURNING enabled \gset
COMMIT;
```

### Sydney dev pricing installed

Version 1 is installed on `phase4-sydney-dev` with Gemini admission enabled and no pause reason. Keep the paid flag false and job selector disabled until the single-job smoke. The December UTC budget is USD 10 with zero committed and reserved at readback. The wallet, held reservations and provider budget reconciled with zero mismatches. The existing 50-credit grant and its unreserved wallet were observed. The operator confirmed “About 2 credits” on the signed-in localhost Speak page for the synthetic Sydney sound-check line. API preflight returned HTTP 204 and both paid controls remained off. Reuse this rule and grant. Rerun neither the first-install transaction nor the sample credit grant.

### Change or renew the monthly cap

In the same dev psql session, set the approved value in integer micro-USD. This statement creates the current UTC month's row if needed or updates only its limit. Existing committed cost and open holds remain recorded. A lower cap takes effect on the next authorization check and can block new submissions while existing exposure exceeds the new limit. An already authorized request can still finish. The Worker requires a budget row for each new UTC month.

```sql
\set cap 25000000
INSERT INTO platform_budgets (month, limit_micro_usd)
VALUES (date_trunc('month', clock_timestamp() AT TIME ZONE 'UTC')::date, :'cap')
ON CONFLICT (month) DO UPDATE
SET limit_micro_usd = EXCLUDED.limit_micro_usd
RETURNING month, limit_micro_usd, committed_micro_usd, reserved_micro_usd;
```

### Admit the smoke job

Use the [API request shapes](api-developer-guide.md#verify-gemini-tts-with-the-emulator) with the dev API Gateway URL and Cognito **access** tokens. Call `GET /v1/me` for a dedicated administrator and a separate test customer. If the administrator needs initial bootstrap, use the migration-owner psql session. Set `admin_user_id` to the verified administrator's returned `id`, then run the following statements and confirm the returned row is active. An existing inactive row is an explicit revocation that requires operator review.

```sql
INSERT INTO platform_admins(user_id)
VALUES (:'admin_user_id') ON CONFLICT DO NOTHING;
SELECT user_id, is_active FROM platform_admins WHERE user_id = :'admin_user_id';
```

Use the administrator token to issue the audited manual grant to the customer's organization. Use the customer token to quote and submit one short synthetic line. Record the job UUID, HTTP 202, the PostgreSQL reservation and the acknowledged dispatch before authorizing it for execution.

Use the output lookup `film_output` from the [dev wiring guide](../infra/README.md#verify-dev-wiring). Set `admin_token` and `customer_token` in a private shell after Cognito login. This block only admits the job. Keep `live-generation-enabled` set to `false` while running it.

```bash
set -euo pipefail
dev_api=$(film_output ApiUrl)
customer=$(curl -fsS -H "Authorization: Bearer $customer_token" "$dev_api/v1/me")
org_id=$(jq -er .org_id <<<"$customer")
base="$dev_api/v1/orgs/$org_id"
smoke_key=$(node -e 'process.stdout.write(require("node:crypto").randomUUID())')

curl -fsS --json '{"credits":"10","reason":"Phase 4 Sydney acceptance"}' \
  -H "Authorization: Bearer $admin_token" -H "Idempotency-Key: grant-$smoke_key" \
  "$dev_api/v1/admin/orgs/$org_id/credits/grants" | jq -e '.credits == "10"'

input='{"service":"tts","model":"gemini-3.8-flash-tts","input":{"text":"The Sydney sound check is complete.","voice_id":"Kore"}}'
quote=$(curl -fsS --json "$input" -H "Authorization: Bearer $customer_token" "$base/estimates")
body=$(jq -c --arg max "$(jq -er .max_credits <<<"$quote")" \
  '. + {max_authorized_credits:$max}' <<<"$input")
admission_file=$(mktemp "${TMPDIR:-/tmp}/phase4-admission.XXXXXXXX")
admission_status=$(curl -fsS --json "$body" -H "Authorization: Bearer $customer_token" \
  -H "Idempotency-Key: $smoke_key" -o "$admission_file" -w '%{http_code}' "$base/jobs")
test "$admission_status" = 202
job_id=$(jq -er 'select(.status == "ACCEPTED" and .settlement_status == "RESERVED") | .job_id' \
  "$admission_file")
printf 'Admitted job %s\n' "$job_id"
```

### Select and execute the admitted job

For localhost browser admission, use the UUID shown by the [frontend smoke flow](frontend-auth-handoff.md#stage-one-gemini-tts-smoke-from-localhost) and skip the preceding CLI grant and admission block.

Use the approved December ceiling and confirm the job is still ACCEPTED, belongs to the intended test organization and is before its dispatch deadline. Check the provider tier and quotas before running this block. Set the selector before the paid flag, and send one SQS wake-up. PostgreSQL fences duplicate deliveries.

In the verified dev database, set psql variables `job_id` and `expected_org_id` to the queued UUID and signed-in test organization. Proceed only if this returns one row.

```sql
SELECT j.id, j.dispatch_deadline, r.authorized_amount
FROM jobs j JOIN credit_reservations r ON r.job_id=j.id
WHERE j.id=:'job_id' AND j.org_id=:'expected_org_id'
  AND j.status='ACCEPTED' AND r.status='RESERVED'
  AND j.dispatch_deadline > clock_timestamp()
  AND j.billing_details->>'provider'='gemini';
```

```bash
set -euo pipefail
set +x
export AWS_PROFILE=film-assets-dev AWS_REGION=ap-southeast-2 AWS_DEFAULT_REGION=ap-southeast-2
test "$(aws sts get-caller-identity --query Account --output text)" = 371861911846
test "$(film_output ApiUrl)" = https://80n3ucnmg9.execute-api.ap-southeast-2.amazonaws.com
test "$(aws ssm get-parameter --name /film-assets/dev/config/live-generation-enabled \
  --query Parameter.Value --output text)" = false
test "$(aws ssm get-parameter --name /film-assets/dev/config/gemini-preview-job \
  --query Parameter.Value --output text)" = disabled
ceiling=151552
[[ "$job_id" =~ ^[[:xdigit:]]{8}-[[:xdigit:]]{4}-[[:xdigit:]]{4}-[[:xdigit:]]{4}-[[:xdigit:]]{12}$ ]]
[[ "$ceiling" =~ ^[1-9][0-9]{0,18}$ ]]
queue_url=$(film_output GenerationQueueUrl)
test "$queue_url" = https://sqs.ap-southeast-2.amazonaws.com/371861911846/film-assets-dev-generation
selection=$(jq -cn --arg id "$job_id" --arg ceiling "$ceiling" \
  '{job_id:$id,max_exposure_micro_usd:$ceiling}')
aws ssm put-parameter --name /film-assets/dev/config/gemini-preview-job \
  --type String --value "$selection" --overwrite
aws ssm put-parameter --name /film-assets/dev/config/live-generation-enabled \
  --type String --value true --overwrite
aws sqs send-message --queue-url "$queue_url" \
  --message-body "$(jq -cn --arg id "$job_id" '{schema_version:1,job_id:$id}')"
```

Poll the authenticated job endpoint and read the matching reservation, attempt, wallet and ledger. Confirm one attempt, one terminal settlement, and customer charge at or below authorization. Read the exact asset key and verify private S3 WAV and manifest, SHA-256 integrity, and playback from a fresh signed URL. Record the job's Worker duration and peak memory from its CloudWatch Lambda REPORT and confirm the SQS queue and DLQ dispositions and Scheduler heartbeat. Record returned usage and rate-card expense. Run the pause sequence at the end of the window, including after an uncertain result. Invoice reconciliation is deferred per operator direction. If a timeout or ambiguous result occurs, leave expense evidence for recovery and stop the smoke. A new paid attempt requires separate authorization.

### Readback and pass criteria

Use the same customer token and job UUID. Refresh the token if needed. These commands read the existing job.

```bash
authorization="Authorization: Bearer $customer_token"
curl -fsS -H "$authorization" "$base/jobs/$job_id" | jq -e 'select(.status == "COMPLETED")'
curl -fsS -H "$authorization" "$base/credits/balance" | jq .
asset_id=$(curl -fsS -H "$authorization" "$base/assets?project_id=unfiled" |
  jq -er --arg job "$job_id" '[.items[] | select(.job_id == $job)] |
    select(length == 1) | .[0].id')
download=$(curl -fsS -H "$authorization" "$base/assets/$asset_id/url" | jq -er .url)
wav_file=$(mktemp "${TMPDIR:-/tmp}/film-assets-phase4.XXXXXXXX")
curl -fsS "$download" -o "$wav_file"
sha256sum "$wav_file"
ffprobe -v error -show_entries stream=codec_name,channels,sample_rate,bits_per_sample,duration \
  -of json "$wav_file"
```

In psql on the same dev branch, set the psql variable `job_id` to the admitted UUID. Check the recorded usage, checksum and exact S3 keys without printing creative inputs.

```sql
SELECT j.status, j.last_dispatch_at IS NOT NULL AS dispatched,
       j.original_input IS NOT NULL AS original_input_captured,
       r.status AS reservation, r.authorized_amount, r.settled_amount,
       (SELECT count(*) FROM job_attempts WHERE job_id=j.id) AS attempts,
       t.cost_status, t.usage, t.actual_cost_micro_usd, t.exposure_micro_usd,
       a.bytes, a.checksum_sha256, a.s3_key, t.manifest_s3_key
FROM jobs j
JOIN credit_reservations r ON r.job_id=j.id
LEFT JOIN job_attempts t ON t.id=j.current_attempt_id
LEFT JOIN assets a ON a.job_id=j.id
WHERE j.id=:'job_id';

SELECT kind, available_delta, reserved_delta
FROM credit_ledger WHERE job_id=:'job_id' ORDER BY id;
```

Acceptance requires `COMPLETED`, one attempt, one `RESERVE` and one `SETTLE`, an original input snapshot for the newly admitted job, a charge within the hold, and a WAV whose SHA-256 matches PostgreSQL. Inspect the corresponding Worker REPORT and maintenance heartbeat in CloudWatch and confirm alerts reach the approved recipient. Return the job UUID, nonsecret evidence and quota values. Keep access tokens, signed URLs and script content out of the report. [Lambda log readback](https://docs.aws.amazon.com/lambda/latest/dg/monitoring-cloudwatchlogs-view.html)

## Pause and roll back

Run this in the verified Sydney shell after the smoke or when stopping early.

```bash
set -euo pipefail
test "$(aws sts get-caller-identity --query Account --output text)" = 371861911846
test "${AWS_REGION:-}" = ap-southeast-2
aws ssm put-parameter --name /film-assets/dev/config/live-generation-enabled \
  --type String --value false --overwrite
aws ssm put-parameter --name /film-assets/dev/config/gemini-preview-job \
  --type String --value disabled --overwrite
test "$(aws ssm get-parameter --name /film-assets/dev/config/live-generation-enabled \
  --query Parameter.Value --output text)" = false
test "$(aws ssm get-parameter --name /film-assets/dev/config/gemini-preview-job \
  --query Parameter.Value --output text)" = disabled
```

In the verified dev migration-owner session, close the temporary admission window without clearing any existing pause reason.

```sql
UPDATE provider_controls SET enabled=false WHERE provider='gemini'
RETURNING provider, enabled, paused_reason;
```

An already submitted request can still complete or enter reconciliation. Keep the Worker running through recovery when healthy. If infrastructure is failing, disable the main mapping using its UUID from `list-event-source-mappings`, preserve queues and ledgers, and restore the last reviewed bundle or deploy with `FILM_ASSETS_PHASE4_DEV_PREVIEW=false`. Retain the database and bucket. Review remaining held jobs before reenabling.

## Verified Sydney one-job execution

The operator authorized the exact dev job `73d8651c-3641-443f-ab6d-e1ba0c4374b9` at 151,552 micro-USD and confirmed quota was available for one request. AWS preflight found a stale selector for a UUID absent from the dev database. Replaced it while the global flag was false. One SQS wake-up was sent and the queued job completed on 2026-12-10 at 18:38:39 UTC with one attempt, one RESERVE and one SETTLE. All 3 reserved credits settled, leaving 47 available and zero held.

The attempt recorded 8 input units, 61 audio tokens, 2.420 seconds and 553 micro-USD at the versioned rate card. The UTC budget showed 553 committed and zero held. This is application metering. Google invoice or credit coverage is unverified. Asset `e0737a8f-df16-4f60-b5b1-1dfae83952d6` was published by attempt `9f73cb88-3e1d-46d1-97cb-b3baa21c8bd1`. The private original WAV and manifest matched PostgreSQL size (123,920 bytes) and SHA-256 `b5657122ee782fc8888757c5b5c99356b5d569ed11367753cd8aee78708e8d94`. The file decoded as 24 kHz mono PCM16. The timestamp-correlated Worker REPORT showed 3,832.49 ms and 132 MB used out of 512 MB. Both queues reported zero visible and in-flight messages. The existing schedule was enabled. Readback confirmed the global paid flag was false and the selector disabled. Dev database admission remains enabled. On 2026-12-11 the operator confirmed audible playback and successful download of the existing WAV from the signed-in localhost frontend. Final independent review remains pending.

## Second authorized Sydney dev job

On 2026-12-11 the operator approved a separate one-time R5 exception and confirmed quota for one request. Sydney dev job `63053e01-9cbb-4cdc-b91b-0eadf06f7acc` completed after one SQS wake-up and one attempt, with a ceiling of 151,552 micro-USD. It settled 3 credits, leaving 44 available and zero held. The application metered 589 micro-USD. PostgreSQL recorded asset `9ccb3b8e-5dbe-4e85-9cb4-00e5ed9172bf` at 2.590 seconds and 132,080 bytes. SSM readback verified that the global paid flag was false and the selector disabled. The operator confirmed successful playback and WAV download for this second clip. Google billing remains unverified.

## Final review and disposition

Follow the [Sydney dialogue preview upgrade](#sydney-dialogue-preview-upgrade) after local verification and independent review. A dialogue canary requires a fresh job selection and explicit spend approval. Reduced exposure requires independent endpoint and billing evidence about the output cap.

- **Recorded as passed.** Phase 4 repository independent re-review, Sydney preview deployment at 512 MB, Worker maintenance and private-bucket inventory, scoped browser reads and origin checks from localhost, SNS delivery, and the frontend's local build and browser/API acceptance. See the [review evidence](plans/phase-4-gemini-tts.md#repository-closeout) and [frontend API audit](frontend-auth-handoff.md#frontend-api-coverage-audit).
- **Hosted job evidence recorded.** Job and attempt, credit settlement, application-metered expense, WAV integrity, timestamp-correlated Worker REPORT, signed-in localhost playback and download, and control reset are recorded above. Project tier and quota inventory, late cost reconciliation and independent review remain open. Invoice matching was deferred.
- **Pending hosted frontend closeout.** Record the stable Vercel domain and deployed revision, browser OAuth and logout, API preflight and workspace reads, and direct WAV playback or download from S3. Apply the proposed allowlist entries through the operator. Registration and Google federation remain outside this staged frontend milestone.
- **Review gate.** After the applicable deployed acceptance evidence is available, run the independent review under RULES.md R7 and record findings, disposition and re-review. Keep broader generation access and later Phase 5 work behind operator approval.

## Sydney dialogue preview upgrade

### Upgrade the isolated database before AWS

Use the dev stack `FilmAssets-dev` and toolkit `FilmAssetsDevToolkit` in account `371861911846`, region `ap-southeast-2`, with profile `film-assets-dev`. Confirm the stack's current origin, Cognito settings, bucket and alarms. In Neon, confirm branch `phase4-sydney-dev` (`br-dawn-moon-bkbq8opn`), the endpoint and database, and the recorded December 17 expiry. Rehearse the migration on a disposable copy of that branch. Use the [guarded migration command](#prepare-and-deploy-without-spending) with the copy's confirmed host and database, then with the confirmed Sydney dev target. The upgrade applies `0016` through `0022` and the updated `runtime-grants.sql`. Verify all 23 migration hashes, counts and totals of existing jobs, reservations and credits, and confirm the restricted pooled login can read `dialogue_calls` and prune expired `tts_token_counts`. Apply this upgrade before the new Worker can run maintenance. Keep those additive migrations through an application rollback.

On December 11, 2026, the operator authorized and Codex applied `0016`–`0022` and the reviewed runtime grants to `neondb` on `phase4-sydney-dev`. The direct owner connection rehearsed the changes on that branch inside a rolled-back transaction. The second transaction applied the same changes and committed after validation. All 23 Drizzle hashes matched after commit. The two jobs, two reservations, two assets, five ledger entries, 44 available credits, zero held credits and 1,142 micro-USD of prior Gemini expense were preserved. The independent pooled `film_runtime` check returned zero wallet, provider budget and unknown-attempt mismatches, and verified dialogue-call access, token-cache pruning permissions and identity-update restrictions. The branch expires December 17 at 07:08:40 UTC.

### Deploy the preview with spending off

The operator explicitly directed Codex to execute the Sydney deployment on December 11, 2026. `FilmAssets-dev` reached `UPDATE_COMPLETE` with both updated Lambda bundles, the dialogue organization setting and the provider-limit alarm. `GET /health` returned HTTP 200 and `GET /v1/me` without a token returned HTTP 401. SSM readback confirmed `live-generation-enabled=false`, `gemini-preview-job=disabled` and `gemini-dialogue-org=disabled`. The enabled 15-minute Scheduler recorded a completed maintenance pass at 17:11:40 UTC with zero wallet mismatches, budget mismatches, unknown attempts and pending assets or projects. Hosted authenticated acceptance remains open.

The paid dialogue preflight found no CountTokens parameter, no v2 pricing card and zero eligible dialogue jobs. The existing Gemini database control is enabled without a pause. The December budget has a 10,000,000 micro-USD limit, 1,142 committed and zero reserved. Project-specific billing and quota still need confirmation in Google AI Studio. The public December Standard rate and full model window imply 151,552 micro-USD of modeled exposure for one call. [Google model limits](https://aistudio.google.com/docs/models/gemini-3.8-flash-tts#specifications) · [Google pricing](https://aistudio.google.com/docs/pricing#gemini-3.8-flash-tts)

For routine dialogue, `gemini-dialogue-enabled=true` opens quote, admission and automatic paid execution for the scope in `gemini-dialogue-org`. The scope accepts one Cognito organization UUID or the exact value `all`. With `all`, authenticated dev organizations can get quotes and can queue jobs only if their wallet covers the credit hold. Paid execution uses the shared PostgreSQL provider budget. To pause routine dialogue, set `gemini-dialogue-enabled=false` and read it back. The Worker rechecks the scope and flag before each paid call. `gemini-preview-job` remains the exact-job selector for v1 single-voice TTS.

The operator confirmed automatic paid clip generation from the localhost frontend after the routine-dialogue deployment. [Deployment, pricing and operator evidence](../SESSION_LOG.md#2026-12-12--routine-paid-dialogue-in-sydney-dev)

On December 12, the operator approved all eligible Sydney dev organizations under the existing USD 10 shared monthly budget. The API and Worker code update is deployed and `gemini-dialogue-org=all` is verified. API health and the hosted estimate preflight passed for `https://legendary-adventure-vercel-xuoj.vercel.app`. The operator had registered the hosted origin manually in Cognito, API Gateway and S3. Those resources were outside this change set. Keep those values in mind when reviewing later infrastructure changes. [Rollout evidence](../SESSION_LOG.md#2026-12-12--hosted-dev-dialogue-for-funded-organizations)

Keep the current stack's frontend, Cognito, SNS and retention options when synthesizing. To use a stable HTTPS dev alias, set the exact origin, callback and logout URLs according to the [infra guide](../infra/README.md#bootstrap-and-deploy-dev) and ensure API Gateway and S3 use that origin. Confirm the existing profile and account, then run the [512 MB preview synth, diff and deploy commands](#deploy-the-preview-with-the-paid-flag-off). Expect two Lambda code updates, one disabled dialogue admission parameter, API IAM for the dedicated counter, and one Gemini limit alarm on the existing SNS topic. Review the diff for unexpected changes before deploying. Confirm health 200, tokenless profile 401, authenticated profile, one successful maintenance pass with zero invariant mismatches, and both paid controls still off.

The operator created `/film-assets/dev/secrets/gemini-count-api-key`. AWS metadata confirmed SecureString version 1 and that `alias/film-assets-dev-runtime` resolves to the stack's runtime KMS key. Confirm that the separate credential's approved use, exact model, quota and latency cover CountTokens before opening admission. Keep the generation key in the existing Worker-only entry.

For the browser, set `NEXT_PUBLIC_AUTH_MODE=cognito`, `NEXT_PUBLIC_API_URL=https://80n3ucnmg9.execute-api.ap-southeast-2.amazonaws.com`, the existing Sydney Cognito settings and `NEXT_PUBLIC_DEV_DIALOGUE_PREVIEW=true`. A hosted dev frontend also needs `NEXT_PUBLIC_DEV_PREVIEW_ORIGIN` set to its exact HTTPS origin. Opt into library writes and MP3 with `NEXT_PUBLIC_DEV_LIBRARY_PREVIEW=true` and `NEXT_PUBLIC_DEV_MP3_PREVIEW=true`. Rebuild the preview using those public settings. Verify a signed-in project creation, rename/trash/restore, private WAV playback/download and MP3 export using synthetic material. Leaving the dialogue setting off preserves the existing v1 localhost smoke when `NEXT_PUBLIC_DEV_TTS_PREVIEW=true`.

### Stage December Standard pricing for the historical single-call canary

Verify the actual project tier, model and current billing rate before using this card. The December Standard rates give one call a minimum modeled exposure of 151,552 micro-USD using the full 8,192 input and 16,384 output windows. In January the same bound is 303,104 micro-USD. The existing 300,000 micro-USD authorization permits a December one-call job and cannot cover two calls or a January call at the full bound. The request still sends its smaller planned output limit. Keep the pricing card capped at one call for this exercise and use a separate approved budget and rate card for broader activation. [Gemini model limits](https://aistudio.google.com/docs/models/gemini-3.8-flash-tts) · [Gemini Standard rates](https://aistudio.google.com/docs/pricing#gemini-3.8-flash-tts)

Generate the non-secret policy in the repository root. This command prints JSON without connecting to the database or Gemini.

```bash
dialogue_policy=$(
  cd backend
  node --import tsx --input-type=module -e '
    import { localDialoguePolicy } from "./scripts/local-dialogue-pricing.ts";
    const policy = localDialoguePolicy();
    policy.limits.maxCalls = 1;
    Object.assign(policy.gemini, {
      input_micro_usd_per_million: "500000",
      output_micro_usd_per_million: "9000000",
      valid_until: "2027-01-01T00:00:00Z",
      modeled_output_tokens: 16384,
    });
    if (Date.parse(policy.gemini.valid_until) <= Date.now())
      throw new Error("December Standard rate card expired");
    console.log(JSON.stringify(policy));
  '
)
```

In the private migration-owner psql session against the confirmed dev database, pass that JSON as the psql variable `dialogue_policy` (`-v dialogue_policy="$dialogue_policy"`). The insert is idempotent for an identical latest v2 card and preserves all v1 prices. Verify the existing rule and provider control first using the [v1 readback](#confirm-the-target-and-spending-bounds). Resolve any provider pause before activating. Confirm the applicable UTC month budget and prior unknown exposure have headroom.

```sql
\set ON_ERROR_STOP on
BEGIN;
SELECT id AS dialogue_rule_id
FROM pricing_rules
WHERE service='tts' AND provider='gemini' AND model='gemini-3.8-flash-tts'
  AND billing_unit='PER_OUTPUT_MINUTE' AND enabled
FOR UPDATE
\gset

INSERT INTO pricing_rule_ledger(
  pricing_rule_id, version, credits_per_unit, output_ms_per_input_token,
  provider_cost_micro_usd_per_unit, estimation_policy, reason
)
SELECT :'dialogue_rule_id', coalesce(max(version),0)+1, 500, 550, 0,
  :'dialogue_policy'::jsonb, 'Sydney dialogue preview, December Standard'
FROM pricing_rule_ledger
WHERE pricing_rule_id=:'dialogue_rule_id'
HAVING (
  SELECT ROW(credits_per_unit, output_ms_per_input_token, estimation_policy)
    IS DISTINCT FROM ROW(500::bigint, 550, :'dialogue_policy'::jsonb)
  FROM pricing_rule_ledger
  WHERE pricing_rule_id=:'dialogue_rule_id' AND estimation_policy->>'schema_version'='2'
  ORDER BY version DESC LIMIT 1
) IS DISTINCT FROM false;
COMMIT;
```

### Run and close an authorized canary

1. Confirm the Sydney account and profile as in the deploy block. Set the dialogue organization parameter to the verified Cognito test customer's organization UUID with `aws ssm put-parameter --name /film-assets/dev/config/gemini-dialogue-org --type String --value "$expected_org_id" --overwrite`. Use an internal account with an audited test credit grant. Existing production users are outside the preview.
2. Leave the AWS paid flag off. Quote and queue exactly one test job from the browser, noting the UUID. For a two-voice check, use one short alternating exchange across two prebuilt voices. A duration-limited provider check requires its own script and approved evidence expectations. Read the frozen plan in psql while it is still in its dispatch window.

   ```sql
   SELECT id, dispatch_deadline, pricing_version,
          billing_details->>'estimated_provider_micro_usd' AS exposure_micro_usd,
          jsonb_array_length(billing_details->'calls') AS calls
   FROM jobs
   WHERE id=:'job_id' AND org_id=:'expected_org_id' AND status='ACCEPTED'
     AND dispatch_deadline>clock_timestamp()
     AND billing_details->>'schema_version'='2'
     AND billing_details #>> '{policy,gemini,modeled_output_tokens}'='16384';
   ```

3. When that exact job and exposure are approved and the readback shows one call, use [Select and execute the admitted job](#select-and-execute-the-admitted-job), substituting the returned exposure for `ceiling`. Confirm it fits the remaining approved total before setting the selector and global flag. Send one wake-up. The Worker checks the selector again for each submission. Keep the Worker active for checkpointing and final WAV recovery.
4. Check the matching job, child call, wallet hold, ledger and budget. Record one submission, exact reported usage, elapsed Worker time, peak memory, and SQS/DLQ disposition.
   - **Short wiring probe.** Expect one verified WAV and manifest, one measured-duration customer settlement, and signed-in playback and download.
   - **Cap-reaching probe.** Expect the adapter to reject capped or incomplete audio, preserve confirmed provider cost, refund the customer once and publish no WAV. Record the provider's terminal reason and usage. If the result has no usable metering, follow ambiguity recovery and leave the cost unresolved. A normal completion below the cap provides no cap evidence. This probe is a separate paid call if a short probe already ran, and two December calls require at least 303,104 micro-USD in aggregate.
   - Use synthetic fixtures to verify missing-checkpoint handling and the maximum-length final WAV with the target role and Worker configuration.
5. Set `/film-assets/dev/config/live-generation-enabled` to `false`, `/film-assets/dev/config/gemini-preview-job` to `disabled`, and `/film-assets/dev/config/gemini-dialogue-org` to `disabled` using `aws ssm put-parameter --type String --overwrite`. Verify all three values. On any ambiguity preserve attempts and expense evidence. If rollback is needed, keep the new Worker available until v2 jobs are terminal or isolated. If the Worker is unhealthy, pause the main mapping, preserve queues and replay evidence, and follow the [existing rollback steps](#pause-and-roll-back).
