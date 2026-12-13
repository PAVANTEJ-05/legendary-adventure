# Phase 1 AWS foundation

The stack creates the dev footprint in Sydney with an Express health endpoint, a scoped Cognito JWT route, private S3, two SQS queues, one Scheduler target and exactly two ARM64 Node.js 26 functions. Both queue mappings start disabled. The Worker accepts a dev maintenance wiring probe and rejects queue deliveries. There is no job settlement or maintenance heartbeat until the durable worker exists. AWS and Neon credentials are unnecessary for local verification.

The [Sydney deployment handoff](../docs/phase-4-dev-handoff.md) records the deployed preview, rollback assembly, runtime parameters, one-job paid smoke and review gates. The [frontend handoff](../docs/frontend-auth-handoff.md) covers the Vercel domain, Cognito callback/logout and exact API/S3 CORS entries. The baseline commands below are for initial wiring.

## Local verification

From the repository root with the pinned Node and pnpm versions:

```sh
pnpm --dir backend install --frozen-lockfile
pnpm --dir infra install --frozen-lockfile
pnpm --dir backend test:lambda
pnpm --dir infra test
pnpm --dir infra synth
```

The CDK CLI writes the assembly under `infra/cdk.out`. Use `pnpm --dir infra synth --output /tmp/film-assets-synth` to write elsewhere. Tests cover the dev defaults and an explicit production configuration with synthetic input values. The production stack uses an explicit account, HTTPS URLs, separate names and bootstrap qualifier, termination protection and retained state. This handoff targets only dev.

## Operator preflight in the dev account

Select your approved sandbox AWS account and an authenticated AWS CLI profile. Commands below assume Bash and a terminal at the repository root. Reply with nonsecret outcomes only. The agent needs explicit approval to run any of these live read-only AWS checks.

```sh
read -rp 'Dev AWS CLI profile: ' AWS_PROFILE
read -rp 'Expected 12-digit dev AWS account ID: ' FILM_ASSETS_ACCOUNT
export AWS_PROFILE FILM_ASSETS_ACCOUNT
export AWS_REGION=ap-southeast-2 AWS_DEFAULT_REGION=ap-southeast-2 FILM_ASSETS_STAGE=dev
test "$(aws sts get-caller-identity --query Account --output text)" = "$FILM_ASSETS_ACCOUNT" || exit 1
aws lambda get-account-settings --query 'AccountLimit.{Total:ConcurrentExecutions,Unreserved:UnreservedConcurrentExecutions}'
aws cloudformation describe-stacks --stack-name FilmAssetsDevToolkit --query 'Stacks[0].StackStatus'
```

If the toolkit stack is absent, the last command should report that it does not exist. Confirm unreserved Sydney capacity for the API, two generation slots, two DLQ slots, maintenance and existing consumers. Worker reserved concurrency is omitted by default. Keep that setting for the initial dev deploy. If considering a later reservation, leave the AWS-required 100 units unreserved and measure combined traffic first. [AWS Lambda concurrency configuration](https://docs.aws.amazon.com/lambda/latest/dg/configuration-concurrency.html)

Before deploying, create a Sydney estimate in AWS Pricing Calculator for HTTP API, both ARM64 functions, SQS and S3 requests/storage/egress, Cognito Essentials, CloudWatch logs/alarms, SNS, the customer managed KMS key, and Secrets Manager if using Google. Include CDK bootstrap storage and the actual sandbox usage assumptions and review currency/taxes. In **Billing and Cost Management → Budgets → Create budget → Customize → Cost budget**, use the approved monthly amount and recipient, set actual and forecast notifications, and review the budget in the list after creation. Use the dedicated dev account scope. If using a shared account, activate the `Application` and `Environment` cost allocation tags before filtering by them and account separately for untaggable or shared charges. Remove only the newly created budget if reverting this change. An AWS Budget is an alerting threshold. [AWS Pricing Calculator](https://calculator.aws/) · [Creating a budget](https://docs.aws.amazon.com/cost-management/latest/userguide/budgets-create.html)

## Bootstrap and deploy dev

The dev synthesizer uses qualifier `filmdev`. Bootstrap once using the separate stack name below. Use your approved CloudFormation execution policy ARN with permissions for the resources in the template. Review that policy with the account owner. Stage-specific qualifiers separate bootstrap resources. Use separate AWS accounts for dev and prod where deployment principals must be isolated. [CDK bootstrap security](https://docs.aws.amazon.com/cdk/v2/guide/best-practices-security.html)

```sh
read -rp 'Approved CloudFormation managed policy ARN (arn:aws:iam::…:policy/…): ' FILM_ASSETS_CFN_POLICY_ARN
[[ "$FILM_ASSETS_CFN_POLICY_ARN" =~ ^arn:aws:iam::(aws|[0-9]{12}):policy/.+ ]] || exit 1
test "$(aws iam get-policy --policy-arn "$FILM_ASSETS_CFN_POLICY_ARN" \
  --query Policy.IsAttachable --output json)" = true || exit 1
pnpm --dir infra exec cdk bootstrap "aws://$FILM_ASSETS_ACCOUNT/$AWS_REGION" \
  --qualifier filmdev --toolkit-stack-name FilmAssetsDevToolkit \
  --cloudformation-execution-policies "$FILM_ASSETS_CFN_POLICY_ARN" --termination-protection
aws cloudformation describe-stacks --stack-name FilmAssetsDevToolkit --query 'Stacks[0].StackStatus'
aws ssm get-parameter --name /cdk-bootstrap/filmdev/version --query Parameter.Value --output text
```

Expect a completed toolkit stack and a bootstrap version. CDK uses the bootstrap file asset bucket and IAM roles to publish and deploy the two bundles. If setup fails, inspect the first failed stack event in CloudFormation and resolve it before retrying. Keep a working toolkit when reverting the app. For a failed, newly created toolkit with no dependents, use CloudFormation to review retained resources, disable its termination protection and delete that toolkit stack only. Never remove a shared toolkit.

Set the approved alert email and optional frontend configuration before synth. The defaults are origin `http://localhost:3000`, callback `http://localhost:3000/auth/callback` and logout `http://localhost:3000`. To use a hosted dev frontend set `FILM_ASSETS_FRONTEND_ORIGIN`, `FILM_ASSETS_CALLBACK_URL`, and `FILM_ASSETS_LOGOUT_URL` to its exact URLs. The default Cognito managed login prefix is `film-assets-dev-<account-id>`. If unavailable, set `FILM_ASSETS_COGNITO_PREFIX` before initial deployment and use the same value with Google.

```sh
read -rp 'Confirmed dev alarm recipient: ' FILM_ASSETS_ALERT_EMAIL
export FILM_ASSETS_ALERT_EMAIL
pnpm --dir infra synth
pnpm --dir infra exec cdk --app cdk.out diff FilmAssets-dev --toolkit-stack-name FilmAssetsDevToolkit
pnpm --dir infra exec cdk --app cdk.out deploy FilmAssets-dev \
  --toolkit-stack-name FilmAssetsDevToolkit --require-approval broadening
aws cloudformation describe-stacks --stack-name FilmAssets-dev --query 'Stacks[0].{Status:StackStatus,Outputs:Outputs}'
```

Review change set replacements, IAM, public signup and the exact endpoint origins before confirming. Expect `CREATE_COMPLETE` or `UPDATE_COMPLETE`, followed by an SNS subscription confirmation email. Confirm the subscription and retain the reviewed build inputs and synthesized CDK assembly as the rollback revision. No database or provider secret is required for the wiring smoke.

## Credentials and Google

Use the Neon console to confirm the dev project region and plan, and select the intended development branch, database and roles. Use Neon Connect with pooling on and off to get the runtime and direct URLs. For an operator-only TLS check in a private terminal with `psql`, run `read -rsp 'Neon URL: ' FILM_ASSETS_NEON_URL; printf '\n'` and then `PGDATABASE="$FILM_ASSETS_NEON_URL" PGSSLMODE=verify-full psql -X -v ON_ERROR_STOP=1 -c 'SELECT 1'; unset FILM_ASSETS_NEON_URL` for each URL. Keep credentials out of shared logs. Phase 0 previously verified the pooled dev connection. The schema and first migrations belong to Phase 2.

In **Systems Manager → Parameter Store → Create parameter**, select **Standard** and **SecureString**. Create `/film-assets/dev/secrets/database-url` with the pooled runtime URL and pick the customer managed key in the `RuntimeSecretsKeyArn` stack output. Verify the parameter name, type and key under **Details** without displaying the value. The operator can restore the last known-good value using the same key, then verify the isolated dev connection. Keep the direct URL with the migration operator and provision `/film-assets/dev/secrets/job-digest/<version>` when a digest key exists. Provision `/film-assets/dev/secrets/gemini-api-key` only after the provider work is approved. The preview handlers use these encrypted runtime parameters. See the deployment handoff for the verified parameter inventory and access evidence.

For Google federation, create a **Web application** OAuth client in the dev Google Cloud project. In Google Auth Platform → Clients, register the exact redirect `<CognitoDomain>/oauth2/idpresponse`. Keep the OAuth consent screen restricted to approved dev testers during the smoke. In Sydney **Secrets Manager → Store a new secret → Other type of secret → Plaintext**, store the Google client secret as the whole secret string under `film-assets-dev/cognito/google`. Copy its version ID from the secret's versions view. Supply the client ID and version ID via `FILM_ASSETS_GOOGLE_CLIENT_ID` and `FILM_ASSETS_GOOGLE_SECRET_VERSION`, rerun synth/diff/deploy above, then confirm the Cognito public client lists both identity providers. Cognito is outside the Lambda runtime secret path and CloudFormation uses a Secrets Manager dynamic reference for this integration. The execution policy must grant access to that secret. Pinning a version makes Google credential rotation and rollback explicit. Keep the previous Google credential valid through verification, then revoke it. To roll back, restore the previous version ID and redeploy, or unset both inputs and redeploy to remove Google federation while preserving the pool and email/password. [Cognito social sign-in](https://docs.aws.amazon.com/cognito/latest/developerguide/cognito-user-pools-social-idp.html) · [CloudFormation secret reference](https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/dynamic-references-secretsmanager.html)

Optional for future operator-controlled GitHub deployments. In **IAM → Identity providers**, verify or add the GitHub OIDC provider `https://token.actions.githubusercontent.com` with audience `sts.amazonaws.com`. In the approved GitHub repository create a `dev` environment with deployment protection. Set `FILM_ASSETS_GITHUB_REPO=OWNER/REPO`, synth/diff/deploy, and check the `GitHubDeploymentRoleArn` trust in IAM. Expect exact audience, repository and environment conditions, plus assume-role access to the dev deployment and file publishing bootstrap roles. There is no deployment workflow in Phase 1. Roll back by unsetting `FILM_ASSETS_GITHUB_REPO` and deploying the removal. Keep a shared OIDC provider. [GitHub OIDC on AWS](https://docs.github.com/en/actions/how-tos/secure-your-work/security-harden-deployments/oidc-in-aws)

## Verify dev wiring

```sh
film_output() {
  aws cloudformation describe-stacks --stack-name FilmAssets-dev \
    --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue | [0]" --output text
}

FILM_ASSETS_API="$(film_output ApiUrl)"
curl -fsS "$FILM_ASSETS_API/health"
curl -sS -o /dev/null -w '%{http_code}\n' "$FILM_ASSETS_API/v1/me"
curl -i -X OPTIONS "$FILM_ASSETS_API/v1/me" \
  -H 'Origin: http://localhost:3000' -H 'Access-Control-Request-Method: GET' \
  -H 'Access-Control-Request-Headers: authorization'
aws s3api get-public-access-block --bucket "$(film_output AssetBucket)"
aws lambda list-event-source-mappings --function-name "$(film_output WorkerName)" \
  --query 'EventSourceMappings[].[UUID,State,BatchSize,ScalingConfig.MaximumConcurrency,EventSourceArn]'
aws scheduler get-schedule --group-name film-assets-dev --name film-assets-dev-maintenance \
  --query '{State:State,Expression:ScheduleExpression,Target:Target.Arn}'
aws sns list-subscriptions-by-topic --topic-arn "$(film_output AlertsTopicArn)" --query 'Subscriptions[].{Protocol:Protocol,Arn:SubscriptionArn}'
```

Expect health JSON `{"status":"ok"}`, HTTP 401 without a token on the protected route, the configured CORS origin in the preflight response, four public-access flags set to `true`, two worker mappings in `Disabled` with batch size 1 and cap 2, a disabled 15-minute schedule and a confirmed SNS subscription. Substitute your configured frontend origin in the preflight test. For auth smoke, configure a local OAuth test client for the registered redirect and use Cognito managed login with code flow, PKCE S256, `state`, and scopes `openid email profile film-assets/access`. Set the client’s authorization endpoint to `<CognitoDomain>/oauth2/authorize`, token endpoint to `<CognitoDomain>/oauth2/token`, client ID to the stack’s `CognitoClientId` and client authentication to none. The authorize request sends the S256 challenge and callback URL. The token exchange posts the code, original verifier, same callback URL and client ID. Use dedicated test accounts. Verify email/password signup and recovery, then Google verified-email sign-in when configured. Call `GET /v1/me` with each token from the test client. Expect HTTP 401 without a token, HTTP 403 for a valid ID token lacking the API scope, and HTTP 200 for the scoped access token after the operator has applied the Phase 2 migrations and provisioned the pooled runtime database secret. A wiring-only Phase 1 build returns HTTP 404 for a scoped token. Delete only the dedicated test users after the smoke.

For a dev-only scheduler smoke, set `FILM_ASSETS_MAINTENANCE_SMOKE=true`, repeat synth/diff/deploy, wait for one scheduled invocation, and inspect the worker logs safely:

```sh
FILM_ASSETS_WORKER_LOG="$(aws lambda get-function-configuration --function-name "$(film_output WorkerName)" --query LoggingConfig.LogGroup --output text)"
aws logs filter-log-events --log-group-name "$FILM_ASSETS_WORKER_LOG" \
  --filter-pattern '{ $.event = "maintenance_wiring_smoke" }' --query 'events[].message'
```

Expect the wiring event with `environment=dev`. To restore the baseline, unset `FILM_ASSETS_MAINTENANCE_SMOKE`, rerun synth/diff/deploy and verify the schedule is `DISABLED`. The missing-maintenance alarm's actions are suppressed until the durable handler emits a real maintenance heartbeat. For alert delivery smoke, in the Sydney CloudWatch console find the stack's WorkerErrors alarm, use its exact physical name with `aws cloudwatch set-alarm-state --alarm-name "$ALARM_NAME" --state-value ALARM --state-reason 'Phase 1 dev notification smoke'`, and verify the confirmed SNS recipient receives a message. The alarm evaluates its metric on the next period and returns to its evaluated state. This smoke verifies SNS delivery. Sandbox DLQ metric delivery and durable worker behavior remain separate tests.

## Pause and roll back

For later worker incidents, pause application admission/redispatch when available and record the exact mapping UUIDs from the verification command. The operator can disable a mapping with `aws lambda update-event-source-mapping --uuid "$MAPPING_UUID" --no-enabled` and verify `Disabled` with `aws lambda get-event-source-mapping --uuid "$MAPPING_UUID" --query State`. Pause the DLQ mapping and Scheduler as needed for a shared Worker defect. To pause Scheduler, use **EventBridge → Scheduler → Schedules → film-assets-dev-maintenance → Disable** and confirm `DISABLED`. In-flight invocations can finish. Avoid queue purge or DLQ redrive.

For a failed update, watch CloudFormation for `UPDATE_ROLLBACK_COMPLETE` and inspect the first resource failure. If rollback stalls, correct the cause and use **CloudFormation → Stack actions → Continue update rollback**. For a completed bad update, deploy the previous reviewed assembly through the same bootstrap, confirm the health route and compare the mapping/schedule states with that baseline. Only after durable worker acceptance tests and operator approval, resume sources in scope with `--enabled` for an individual mapping or **Enable** for Scheduler. Keep the bootstrap stack and retained S3 bucket. On a disposable first dev deployment, stack removal also deletes the dev pool, queue contents and log groups and schedules the runtime key for deletion. Review dependencies and outstanding data before deleting `FilmAssets-dev` via CloudFormation. The private bucket and TLS policy are retained for explicit operator disposition; external SSM parameters, the Google secret and budget require separate lifecycle review.

## Deploy the production baseline

Deploy the reviewed source revision as `FilmAssets-prod` in the operator-approved shared account `371861911846`, Sydney. The production CDK synthesizer uses qualifier `filmprod` and stack termination protection. Dev uses its own `FilmAssets-dev` stack and `filmdev` qualifier. With `FILM_ASSETS_PRODUCTION_AUDIO=true`, the production stack starts both queue mappings and maintenance. Paid dialogue is controlled independently through production SSM and starts off.

### Prepare the production target

Use the production CLI profile, approved account, stable frontend domain and approved CloudFormation execution policy. The operator approved the same 512 MB Worker configuration used in Sydney dev. Isolate production Neon and Cognito from dev, and keep production SSM settings and KMS in the production stack. Use Node and pnpm pinned by the repo.

The `film-assets-prod` profile uses the console-based AWS CLI login. If its session expires, renew it with `aws login --profile film-assets-prod`. The verified console role is `AccountFullAccessRole`. The two profiles share an AWS account and regional quotas, so verify the exact toolkit and application stack names before any mutation. [AWS CLI console login](https://docs.aws.amazon.com/cli/latest/userguide/cli-configure-sign-in.html)

```bash
set -euo pipefail
export AWS_PROFILE=film-assets-prod FILM_ASSETS_ACCOUNT=371861911846
export FILM_ASSETS_FRONTEND_ORIGIN=https://media-gen-store.vercel.app
export FILM_ASSETS_PREVIOUS_FRONTEND_ORIGIN=https://legendary-adventure-vercel-xuoj.vercel.app
read -rp 'Approved production alarm recipient: ' FILM_ASSETS_ALERT_EMAIL
export AWS_PROFILE FILM_ASSETS_ACCOUNT FILM_ASSETS_FRONTEND_ORIGIN FILM_ASSETS_ALERT_EMAIL
export AWS_REGION=ap-southeast-2 AWS_DEFAULT_REGION=ap-southeast-2 FILM_ASSETS_STAGE=prod
export FILM_ASSETS_PHASE4_DEV_PREVIEW=false FILM_ASSETS_MAINTENANCE_SMOKE=false
export FILM_ASSETS_WORKER_MEMORY_MB=512 FILM_ASSETS_PRODUCTION_AUDIO=true
export FILM_ASSETS_VOICE_DESIGN_WORKER_ENABLED=true
export FILM_ASSETS_SFX_WORKER_ENABLED=true FILM_ASSETS_BGM_WORKER_ENABLED=true
export FILM_ASSETS_CALLBACK_URL="${FILM_ASSETS_FRONTEND_ORIGIN}/auth/callback"
export FILM_ASSETS_LOGOUT_URL="$FILM_ASSETS_FRONTEND_ORIGIN"
unset FILM_ASSETS_COGNITO_PREFIX FILM_ASSETS_GOOGLE_CLIENT_ID FILM_ASSETS_GOOGLE_SECRET_VERSION
unset FILM_ASSETS_GITHUB_REPO FILM_ASSETS_WORKER_RESERVED_CONCURRENCY
test "$(aws sts get-caller-identity --query Account --output text)" = "$FILM_ASSETS_ACCOUNT"
[[ "$(aws sts get-caller-identity --query Arn --output text)" == arn:aws:sts::371861911846:assumed-role/AccountFullAccessRole/* ]]
```

For the hostname cutover, `FILM_ASSETS_PREVIOUS_FRONTEND_ORIGIN` retains the old production origin in the Cognito callback and sign-out lists and API Gateway and S3 CORS. Set Vercel Production `NEXT_PUBLIC_PRODUCTION_ORIGIN` to the primary origin and rebuild. After hosted sign-in, sign-out, audio playback and `/admins` pass on the new URL, unset the previous-origin variable for the cleanup deployment.

### Prepare production Neon

Identify the production project, branch and direct endpoint in Neon and record a restore point. Run the promoted migration rehearsal against a disposable schema-only branch first. Provision the separate `film_runtime` login before applying grants. Verify TLS with `sslmode=verify-full` on both connections. [Neon migration guidance](https://neon.com/docs/guides/drizzle-migrations)

The verified target is project `rapid-violet-03171066`, branch `production` / `br-sweet-river-bkwsq52d`, database `neondb`, owner `neondb_owner`. The direct host is `ep-lucky-resonance-bk5ymxnw.c-2.ap-southeast-2.aws.neon.tech` and the pooled host adds `-pooler` after the endpoint ID. The owner connected to both with TLS verification. The database had no app tables or Drizzle journal, and `film_runtime` needs provisioning.

Use the confirmed direct owner URL in a private shell. The command below accepts the endpoint and database explicitly. It checks an empty journal or an exact prefix of the promoted Drizzle chain, applies the pending suffix and runtime grants in a transaction, and checks the journal and role privileges before commit. Use `rehearse` to roll back before running `apply`. The script reads the credential from a file descriptor and emits only the migration count.

```bash
(
  set -euo pipefail
  set +x
  cd backend
  read -rp 'Verified direct production Neon hostname: ' prod_db_host
  read -rp 'Verified production database: ' prod_db_name
  read -rp 'Mode (rehearse or apply): ' prod_db_mode
  read -rsp 'Direct TLS migration-owner URL: ' prod_db_url
  printf '\n'
  node --input-type=module - "$prod_db_host" "$prod_db_name" "$prod_db_mode" \
    3<<< "$prod_db_url" <<'JS'
import { readFileSync } from "node:fs";
import { readMigrationFiles } from "drizzle-orm/migrator";
import pg from "pg";

const [host, database, mode] = process.argv.slice(2);
const input = readFileSync(3, "utf8").trim();
if (!URL.canParse(input)) throw new Error("Invalid migration URL");
const url = new URL(input);
if (!["rehearse", "apply"].includes(mode) ||
    host !== url.hostname ||
    host !== "ep-lucky-resonance-bk5ymxnw.c-2.ap-southeast-2.aws.neon.tech" ||
    database !== "neondb" || url.username !== "neondb_owner" ||
    database !== decodeURIComponent(url.pathname.slice(1)) ||
    url.searchParams.get("sslmode") !== "verify-full")
  throw new Error("Use the separately verified direct production Neon target");

const migrations = readMigrationFiles({ migrationsFolder: "./drizzle" });
const grants = readFileSync("./scripts/runtime-grants.sql", "utf8");
const db = new pg.Client({ connectionString: url.href, enableChannelBinding: true });
await db.connect();
const journal = async () => (await db.query(
  "SELECT hash, created_at FROM drizzle.__drizzle_migrations ORDER BY id",
)).rows;
const matches = (rows) => rows.length <= migrations.length &&
  rows.every((row, i) => row.hash === migrations[i].hash &&
    Number(row.created_at) === migrations[i].folderMillis);
try {
  await db.query("BEGIN");
  await db.query("SET LOCAL lock_timeout = '5s'");
  await db.query("SELECT pg_advisory_xact_lock(610378404)");
  const { rows: [target] } = await db.query(
    "SELECT current_database() AS name, pg_is_in_recovery() AS standby, to_regrole('film_runtime') AS runtime, to_regclass('drizzle.__drizzle_migrations') AS journal",
  );
  if (target.name !== database || target.standby || !target.runtime)
    throw new Error("Unexpected database or missing film_runtime role");
  if (!target.journal) {
    await db.query("CREATE SCHEMA IF NOT EXISTS drizzle");
    await db.query("CREATE TABLE drizzle.__drizzle_migrations (id serial PRIMARY KEY, hash text NOT NULL, created_at bigint)");
  }
  const before = await journal();
  if (!matches(before)) throw new Error("Installed Drizzle journal has drift");
  for (const migration of migrations.slice(before.length)) {
    for (const statement of migration.sql) await db.query(statement);
    await db.query(
      "INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES ($1, $2)",
      [migration.hash, migration.folderMillis],
    );
  }
  await db.query(grants);
  const { rows: [role] } = await db.query(
    "SELECT has_column_privilege('film_runtime','public.users','email','UPDATE') AS email, has_column_privilege('film_runtime','public.users','auth_sub','UPDATE') AS identity",
  );
  const after = await journal();
  if (!matches(after) || after.length !== migrations.length || !role.email || role.identity)
    throw new Error("Migration or runtime grant verification failed");
  await db.query(mode === "apply" ? "COMMIT" : "ROLLBACK");
  if (mode === "apply") {
    const committed = await journal();
    if (!matches(committed) || committed.length !== migrations.length)
      throw new Error("Post-commit journal verification failed");
  }
  console.log(`${mode} verified ${after.length} migration hashes`);
} catch (error) {
  await db.query("ROLLBACK");
  throw new Error(error.code ?? error.message);
} finally {
  await db.end();
}
JS
)
```

For this release expect 26 hashes (`0000` through `0025`; `0023` adds Voice Design, `0024` records Voice Design calls with an unknown cost and `0025` adds Sound effects, Music and the OpenRouter budget). Test the pooled `film_runtime` login separately with `SELECT current_user, current_database()` and a query against a granted table. Confirm the role lacks Neon admin membership and write access to identity columns. Use the pooled URL in the production Lambda secret.

### Bootstrap, review and deploy

The read-only preflight found no `FilmAssetsProdToolkit` or `/cdk-bootstrap/filmprod/version`. The existing `FilmAssetsDevToolkit` owns `filmdev`. For initial production bootstrap, use the following command with the approved attachable IAM policy. It creates dedicated production artifact storage and roles. [CDK bootstrap settings](https://docs.aws.amazon.com/cdk/v2/guide/bootstrapping-customizing.html)

```bash
read -rp 'Approved production CloudFormation execution policy ARN: ' FILM_ASSETS_CFN_POLICY_ARN
[[ "$FILM_ASSETS_CFN_POLICY_ARN" =~ ^arn:aws:iam::(aws|[0-9]{12}):policy/.+ ]]
test "$(aws iam get-policy --policy-arn "$FILM_ASSETS_CFN_POLICY_ARN" \
  --query Policy.IsAttachable --output json)" = true
pnpm --dir infra exec cdk bootstrap "aws://$FILM_ASSETS_ACCOUNT/$AWS_REGION" \
  --qualifier filmprod --toolkit-stack-name FilmAssetsProdToolkit \
  --cloudformation-execution-policies "$FILM_ASSETS_CFN_POLICY_ARN" --termination-protection
aws ssm get-parameter --name /cdk-bootstrap/filmprod/version \
  --query Parameter.Value --output text
```

Synthesize and review the exact artifact, then deploy that artifact in the same shell. Review resource replacements and permissions in the diff before deploying. Expect two Lambdas, disabled event-source mappings and schedule, a private S3 bucket, dedicated Cognito and SSM/KMS resources. Save the reviewed assembly with its source revision and build inputs for rollback.

```bash
prod_assembly=$(mktemp -d "${TMPDIR:-/tmp}/film-assets-prod.XXXXXXXX")
pnpm --dir infra synth FilmAssets-prod --output "$prod_assembly"
pnpm --dir infra exec cdk --app "$prod_assembly" diff FilmAssets-prod \
  --toolkit-stack-name FilmAssetsProdToolkit --method template
pnpm --dir infra exec cdk --app "$prod_assembly" deploy FilmAssets-prod --exclusively \
  --toolkit-stack-name FilmAssetsProdToolkit --require-approval broadening \
  --method prepare-change-set --change-set-name film-assets-prod-release
aws cloudformation describe-change-set --stack-name FilmAssets-prod \
  --change-set-name film-assets-prod-release
```

After verifying the change set targets only `FilmAssets-prod`, apply it and verify the dev stack alongside it. Use `stack-create-complete` for the first deployment and `stack-update-complete` for updates.

```bash
aws cloudformation execute-change-set --stack-name FilmAssets-prod \
  --change-set-name film-assets-prod-release
aws cloudformation wait stack-create-complete --stack-name FilmAssets-prod
aws cloudformation describe-stacks --stack-name FilmAssets-prod \
  --query 'Stacks[0].{Status:StackStatus,TerminationProtection:EnableTerminationProtection,Outputs:Outputs}'
aws cloudformation describe-stacks --stack-name FilmAssets-dev \
  --query 'Stacks[0].{Status:StackStatus,LastUpdated:LastUpdatedTime,Outputs:Outputs}'
```

### Connect and verify

1. Apply the reviewed migrations through the promoted revision on the dedicated production Neon database using the migration-owner role. Provision the restricted runtime login with the reviewed grants. Have the operator confirm the exact production endpoint and database before migration. Preserve the migration journal and retained data on rollback.
   For an existing migrated environment receiving the email release, apply the new grant before deploying the API. In the verified direct database session as the migration owner, run:

   ```sql
   GRANT UPDATE (email) ON TABLE public.users TO film_runtime;
   SELECT has_column_privilege('film_runtime', 'public.users', 'email', 'UPDATE') AS email_update,
          has_column_privilege('film_runtime', 'public.users', 'auth_sub', 'UPDATE') AS identity_update;
   ```

   Expect true for email and false for identity. The existing nullable column requires no schema change. Deploy the API from the reviewed assembly and verify that a dev test account with a NULL email gains its verified Cognito email on `GET /v1/me`. In production use the authorized production test account. The prior API remains compatible with the column grant and persisted values if rolled back. Revoke the added email grant only after rolling back the API if the operator elects to remove the permission.

2. Under the production stack's `RuntimeSecretsKeyArn`, store the pooled database URL, job digest keyring and separate generation and CountTokens credentials as SecureStrings under `/film-assets/prod/secrets/`. Confirm `/film-assets/prod/config/live-generation-enabled` reads `false` for legacy generation. For the audio runtime, verify the two active queue mappings and a successful maintenance run with paid dialogue off before enabling `/film-assets/prod/config/gemini-dialogue-enabled`. The scope `/film-assets/prod/config/gemini-dialogue-org=all` allows eligible funded organizations.
3. Set Vercel's production public variables using `ApiUrl`, `CognitoPoolId`, `CognitoClientId` and `CognitoDomain` from **FilmAssets-prod**, with region `ap-southeast-2` and auth mode `cognito`. Use the existing Git integration and the [frontend browser checklist](../docs/frontend-auth-handoff.md#browser-smoke-after-your-github-push), substituting production values. Verify health, exact CORS, scoped reads from an authorized test account, sign-out, and SNS delivery. The deployment provisions billable AWS resources under the production account.
4. If the release fails acceptance, pause cutover. On updates, redeploy the last accepted production assembly and restore the previous Vercel alias target through the operator. Preserve the Neon database, private bucket, Cognito pool and bootstrap. For a first deployment, preserve the stack and review failed CloudFormation events before retrying.
5. Verify the production provider quota, current rate card and monthly budget. Use the production dialogue SSM control to pause new paid work without disabling maintenance, DLQ or output recovery. Capture a hosted paid smoke and billing evidence with an authorized funded account.

### Turn on Voice Design

Voice Design creates org-owned voices with Gemini at 1200 credits per created sample, 1 to 3 variants per design. It ships with the stack but stays off until each step below is done. [Plan](../docs/plans/phase-6-voice-design.md)

#### Update the existing Sydney production stack

Use the existing `FilmAssetsProdToolkit` and its `filmprod` qualifier in account `371861911846`, region `ap-southeast-2`. Run the production profile and role checks above. From `infra/`, point CDK at the locally reviewed assembly with the API at 256 MB, Worker at 512 MB, and Voice Design Worker routing enabled.

```bash
prod_assembly=/tmp/la-prod-voice-activation-fixes
prod_change_set=film-assets-prod-voice-activation-fixes

node node_modules/aws-cdk/bin/cdk --app "$prod_assembly" \
  diff FilmAssets-prod --profile film-assets-prod --toolkit-stack-name FilmAssetsProdToolkit --method template
node node_modules/aws-cdk/bin/cdk --app "$prod_assembly" \
  deploy FilmAssets-prod --profile film-assets-prod --toolkit-stack-name FilmAssetsProdToolkit --exclusively \
  --method prepare-change-set --change-set-name "$prod_change_set"
aws cloudformation describe-change-set --profile film-assets-prod --region ap-southeast-2 \
  --stack-name FilmAssets-prod --change-set-name "$prod_change_set" \
  --query '{status:Status,execution:ExecutionStatus,changes:Changes[].ResourceChange.{action:Action,id:LogicalResourceId,type:ResourceType,replacement:Replacement}}'
```

For this follow-up, expect a Worker code update and related CloudFormation dependency evaluation. The two Lambda functions, alarms, metric filters and default-off Voice Design parameter are already deployed. Review the change set for the intended stack, any resource removal or replacement, and any change to Cognito, API Gateway CORS, S3, queue mappings or the existing dialogue settings. Execute the reviewed change set and wait for `UPDATE_COMPLETE` before performing the rollout checks below. Use the previous accepted assembly for an application rollback and keep the additive Neon schema. [AWS CDK diff](https://docs.aws.amazon.com/cdk/v2/guide/ref-cli-cmd-diff.html) · [AWS CDK deployment methods](https://docs.aws.amazon.com/cdk/v2/guide/ref-cli-cmd-deploy.html)

#### Roll out the Voice Design timeout fix

For Sydney production in account `371861911846`, use `film-assets-prod` and the already-synthesized `/tmp/la-prod-voice-design-timeout` assembly. It allows one Gemini create request per variant to run up to 100 seconds. When time is short, the Worker records ambiguous calls for its scheduled lookup. The proposed CloudFormation update changes the code of `Worker11F36D0F` and may evaluate dependent references.

Run the production account and role checks above. From `infra/`, prepare the change set:

```bash
node node_modules/aws-cdk/bin/cdk --app /tmp/la-prod-voice-design-timeout \
  deploy FilmAssets-prod --profile film-assets-prod --toolkit-stack-name FilmAssetsProdToolkit --exclusively \
  --method prepare-change-set --change-set-name film-assets-prod-voice-design-timeout
aws cloudformation describe-change-set --profile film-assets-prod --region ap-southeast-2 \
  --stack-name FilmAssets-prod --change-set-name film-assets-prod-voice-design-timeout \
  --query 'Changes[].ResourceChange.{action:Action,id:LogicalResourceId,replacement:Replacement}'
```

Review the change set for the Worker code update, dependent evaluations, and zero replacements or removals. Execute the reviewed change set:

```bash
aws cloudformation execute-change-set --profile film-assets-prod --region ap-southeast-2 \
  --stack-name FilmAssets-prod --change-set-name film-assets-prod-voice-design-timeout
aws cloudformation wait stack-update-complete --profile film-assets-prod --region ap-southeast-2 \
  --stack-name FilmAssets-prod
```

Check that the Worker is active with its new code hash. From a funded test workspace, create one fresh variant and verify its preview and single 1,200-credit settlement. For a failed call, check `voice_design_call_failed` in the Worker logs for the reason or provider HTTP status and code, and confirm the terminal ledger entry. For rollback, prepare and review a change set from `/tmp/la-prod-media-gen-store-assembly`, the prior production assembly with both frontend origins.

#### Activation sequence

The Sydney production schema, follow-up Worker and launch price are deployed. New Voice Design admission is enabled. The deployed Worker's completed inventory scan listed 32 prompted Gemini voices, and the maintenance counters showed zero wallet or budget mismatches and zero unknown attempts. Studio voice import, Vercel build verification and a funded browser smoke remain pending. A previous orphan-scan lease can cause a skipped scan for up to an hour. Use a completed scan to verify the Gemini list path. [Activation evidence](../SESSION_LOG.md#2026-12-12--production-voice-design-enabled)

1. **Database.** Before deploying, apply migrations through `0024` and the updated `backend/scripts/runtime-grants.sql` as the migration owner, as in step 1. Expect 25 journal rows. A confirmed Gemini creation with missing usage settles customer credits once and retains the call's provider budget hold for cost review.
2. **Deploy.** Deploy with `FILM_ASSETS_VOICE_DESIGN_WORKER_ENABLED=true`, which is set in the production target above. Then verify that the Worker has `VOICE_DESIGN_WORKER_ENABLED=true`, that `/film-assets/prod/config/voice-design-enabled` reads `false`, and that `/film-assets/prod/secrets/gemini-api-key` is present (the Worker uses the generation key).
3. **Price.** In the verified direct owner session, run:

   ```bash
   psql "$DIRECT_OWNER_URL" -X -v ON_ERROR_STOP=1 -f backend/scripts/voice-design-pricing.sql
   ```

   The readback must show one enabled `gemini` / `gemini-3.8-flash-tts` row with 1200 credits and `max_items` 3. The script is safe to run again.
4. **Studio voices.** Import the existing Google voices as GLOBAL voices. In `backend`, with `GEMINI_API_KEY`, the production `DATABASE_URL` and the stack's private bucket as `S3_BUCKET_NAME` set in a private terminal, run `node --import tsx scripts/import-global-voices.ts --admin <production platform admin user id> --dry-run`, then run it again without `--dry-run`. The script is idempotent. [Import](../docs/plans/phase-6-voice-design.md)
5. **Frontend.** Redeploy Vercel production from the same revision. The hosted catalog then adds the backend's `voice_design` service.
6. **Open.** Turn on new designs and read the flag back:

   ```bash
   aws ssm put-parameter --name /film-assets/prod/config/voice-design-enabled --type String --value true --overwrite
   aws ssm get-parameter --name /film-assets/prod/config/voice-design-enabled --query Parameter.Value --output text
   ```

7. **Smoke.** With an authorized funded test account, design one voice with one variant. Expect 1200 credits charged once, a preview that plays, Keep that leaves an ACTIVE voice, and that voice usable in Speak. Check that the Worker logs and the voice design alarms are quiet.

To pause, set `/film-assets/prod/config/voice-design-enabled` to `false`. Admission then refuses new designs with `SERVICE_DISABLED`, while existing voices, keep-alive, purge and recovery continue. Check the flag after every stack deploy. Dev and prod share one Gemini project, so their designed voices count against the same Google voice limit; `voice_provider_slots` (200) is per database.

### Turn on Sound effects and Music

Sound effects (`sfx`) and Music (`bgm`) make one WAV clip from a text prompt with Seed Audio 1.5 through OpenRouter. They are charged 2200 credits per minute of the measured clip. The hold is 1100 credits for Sound effects (30 s) and 1650 for Music (45 s); a shorter clip refunds the difference and a longer one is charged the extra, even below a zero balance, up to 13,200 credits (6 minutes). They have their own monthly OpenRouter budget ($30 at launch). Both ship with the stack but stay off until each step below is done. [Plan](../docs/plans/phase-8-sfx-music.md)

0. **Go or no-go.** Confirm that the BytePlus Seed Audio terms allow commercial use of the outputs. [BytePlus terms](https://docs.byteplus.com/en/docs/legal/docs-terms-of-service) Also confirm that the business accepts that the provider keeps prompts (there is no zero data retention). If either answer is no, stop here.
1. **Key.** In the OpenRouter dashboard, create a prod-only API key with a credit limit. Keep it separate from the dev key. Store it under the stack's `RuntimeSecretsKeyArn` in a private terminal, without echoing it:

   ```bash
   RUNTIME_SECRETS_KEY_ARN="$(aws cloudformation describe-stacks --stack-name FilmAssets-prod \
     --query "Stacks[0].Outputs[?OutputKey=='RuntimeSecretsKeyArn'].OutputValue" --output text)"
   read -rsp 'OpenRouter prod key: ' OPENROUTER_API_KEY; printf '\n'
   aws ssm put-parameter --name /film-assets/prod/secrets/openrouter-api-key --type SecureString --key-id "$RUNTIME_SECRETS_KEY_ARN" --value "$OPENROUTER_API_KEY" --overwrite
   unset OPENROUTER_API_KEY
   ```

   Only the Worker can read this key. The API cannot.
2. **Database.** Before deploying, apply migration `0025` and the updated `backend/scripts/runtime-grants.sql` as the migration owner, as in step 1. Expect 26 journal rows.
3. **Deploy.** Deploy with `FILM_ASSETS_SFX_WORKER_ENABLED=true` and `FILM_ASSETS_BGM_WORKER_ENABLED=true`, which are set in the production target above. Then verify that the Worker has `SFX_WORKER_ENABLED=true`, `BGM_WORKER_ENABLED=true` and `OPENROUTER_AUDIO_TIMEOUT_MS=110000`, and that `/film-assets/prod/config/sfx-enabled` and `/film-assets/prod/config/bgm-enabled` read `false`. To change the call timeout, set `FILM_ASSETS_OPENROUTER_AUDIO_TIMEOUT_MS`. It must stay more than 20 s under the 150 s Worker timeout, so synth rejects 130000 or more.
4. **Price and budget.** In the verified direct owner session, run with the monthly OpenRouter cap in USD (30 at launch):

   ```bash
   psql "$DIRECT_OWNER_URL" -X -v ON_ERROR_STOP=1 -v openrouter_budget_usd=30 -f backend/scripts/sfx-music-pricing.sql
   ```

   The readback must show two enabled rules at 2200 credits, holds of 30000 and 45000 ms, the `openrouter` control enabled, and 12 budget months. The script is safe to run again.
5. **Frontend.** Redeploy Vercel production from the same revision. The hosted catalog then adds the backend's `sfx` and `bgm` services.
6. **Open.** Turn on each service and read the flags back:

   ```bash
   aws ssm put-parameter --name /film-assets/prod/config/sfx-enabled --type String --value true --overwrite
   aws ssm put-parameter --name /film-assets/prod/config/bgm-enabled --type String --value true --overwrite
   aws ssm get-parameter --name /film-assets/prod/config/sfx-enabled --query Parameter.Value --output text
   aws ssm get-parameter --name /film-assets/prod/config/bgm-enabled --query Parameter.Value --output text
   ```

7. **Smoke.** With an authorized funded test account, run one Sound effects job and one Music job. Expect at most 1100 and 1650 credits. Confirm that each clip plays. Confirm that each charge equals `ceil(measured ms × 2200 / 60000)`, and compare the cost with the OpenRouter dashboard. Check that the Worker logs and the `AudioGenerationCallFailed` alarm are quiet.

The first paid call to OpenRouter (the provider probe in the plan) is run by the operator, not by Claude.

To pause a service, set its flag to `false`. Admission then refuses new jobs with `SERVICE_DISABLED`, and the Worker makes no new calls. Check the flags after every stack deploy. Each month needs its budget row before jobs can run there. The script adds 12 months, so run it again every year.
