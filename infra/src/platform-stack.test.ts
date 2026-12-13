import assert from "node:assert/strict";
import test from "node:test";
import { Match, Template } from "aws-cdk-lib/assertions";
import { createApp } from "./app.js";
import { readConfig, region } from "./config.js";
import {
  audioLeaseSeconds,
  queueVisibilitySeconds,
  workerTimeoutSeconds,
} from "./platform-stack.js";

const { stack } = createApp(readConfig({}));
const template = Template.fromStack(stack);
const absent = Match.absent();

test("Sydney has exactly two ARM64 Node 26 functions outside a VPC, with spending disabled", () => {
  assert.equal(stack.region, "ap-southeast-2");
  for (const resource of [
    "AWS::Lambda::Function",
    "AWS::EC2::VPC",
    "AWS::EC2::NatGateway",
    "AWS::StepFunctions::StateMachine",
  ]) {
    template.resourceCountIs(
      resource,
      resource === "AWS::Lambda::Function" ? 2 : 0,
    );
  }
  for (const [name, seconds, memory] of [
    ["api", 20, 256],
    ["worker", 240, 1024],
  ]) {
    template.hasResourceProperties("AWS::Lambda::Function", {
      FunctionName: `film-assets-dev-${name}`,
      Runtime: "nodejs26.x",
      Architectures: ["arm64"],
      Handler: "index.handler",
      Timeout: seconds,
      MemorySize: memory,
      ReservedConcurrentExecutions: absent,
      VpcConfig: absent,
      Environment: {
        Variables: {
          LIVE_GENERATION_ENABLED: "false",
          PROVIDER_MODE: "mock",
          DATABASE_URL: absent,
          GEMINI_API_KEY: absent,
        },
      },
    });
  }
  template.hasResourceProperties("AWS::SSM::Parameter", {
    Name: "/film-assets/dev/config/live-generation-enabled",
    Value: "false",
  });
  template.resourcePropertiesCountIs(
    "AWS::Logs::LogGroup",
    { RetentionInDays: 14 },
    3,
  );
});

test("S3 serves private TLS-only audio with scoped origin and no object expiration", () => {
  template.hasResource("AWS::S3::Bucket", {
    DeletionPolicy: "Retain",
    Properties: {
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        IgnorePublicAcls: true,
        BlockPublicPolicy: true,
        RestrictPublicBuckets: true,
      },
      BucketEncryption: {
        ServerSideEncryptionConfiguration: [
          { ServerSideEncryptionByDefault: { SSEAlgorithm: "AES256" } },
        ],
      },
      OwnershipControls: {
        Rules: [{ ObjectOwnership: "BucketOwnerEnforced" }],
      },
      CorsConfiguration: {
        CorsRules: [
          Match.objectLike({
            AllowedOrigins: ["http://localhost:3000"],
            AllowedMethods: ["GET", "HEAD"],
            AllowedHeaders: ["Range"],
          }),
        ],
      },
      LifecycleConfiguration: {
        Rules: [
          {
            Status: "Enabled",
            AbortIncompleteMultipartUpload: { DaysAfterInitiation: 1 },
          },
        ],
      },
    },
  });
  template.hasResourceProperties("AWS::S3::BucketPolicy", {
    PolicyDocument: {
      Statement: Match.arrayWith([
        Match.objectLike({
          Effect: "Deny",
          Action: "s3:*",
          Condition: { Bool: { "aws:SecureTransport": "false" } },
        }),
      ]),
    },
  });
});

test("only the main queue redrives and both disabled mappings target the same worker", () => {
  const worker = template.getResourceId("AWS::Lambda::Function", {
    Properties: { FunctionName: "film-assets-dev-worker" },
  });
  const dlq = template.getResourceId("AWS::SQS::Queue", {
    Properties: { QueueName: "film-assets-dev-generation-dlq" },
  });
  const queue = template.getResourceId("AWS::SQS::Queue", {
    Properties: { QueueName: "film-assets-dev-generation" },
  });
  template.resourceCountIs("AWS::SQS::Queue", 2);
  template.hasResourceProperties("AWS::SQS::Queue", {
    QueueName: "film-assets-dev-generation",
    VisibilityTimeout: 900,
    MessageRetentionPeriod: 345600,
    SqsManagedSseEnabled: true,
    RedrivePolicy: {
      deadLetterTargetArn: { "Fn::GetAtt": [dlq, "Arn"] },
      maxReceiveCount: 5,
    },
  });
  template.hasResourceProperties("AWS::SQS::Queue", {
    QueueName: "film-assets-dev-generation-dlq",
    VisibilityTimeout: 900,
    MessageRetentionPeriod: 1209600,
    SqsManagedSseEnabled: true,
    RedrivePolicy: absent,
    RedriveAllowPolicy: {
      redrivePermission: "byQueue",
      sourceQueueArns: [Match.anyValue()],
    },
  });
  template.resourceCountIs("AWS::Lambda::EventSourceMapping", 2);
  for (const source of [queue, dlq]) {
    template.hasResourceProperties("AWS::Lambda::EventSourceMapping", {
      BatchSize: 1,
      MaximumBatchingWindowInSeconds: absent,
      Enabled: false,
      ScalingConfig: { MaximumConcurrency: 2 },
      FunctionName: { Ref: worker },
      EventSourceArn: { "Fn::GetAtt": [source, "Arn"] },
    });
  }
});

test("roles scope S3, queue and runtime secret access by operation", () => {
  const policyFor = (name: string) => {
    const fn = template.getResourceId("AWS::Lambda::Function", {
      Properties: { FunctionName: `film-assets-dev-${name}` },
    });
    const role =
      template.toJSON().Resources[fn].Properties.Role["Fn::GetAtt"][0];
    const policy = template.getResourceId("AWS::IAM::Policy", {
      Properties: { Roles: [{ Ref: role }] },
    });
    return template.toJSON().Resources[policy].Properties.PolicyDocument
      .Statement as {
      Action: string | string[];
      Resource: unknown;
      Condition?: unknown;
    }[];
  };
  const api = policyFor("api");
  const worker = policyFor("worker");
  const actions = (policy: ReturnType<typeof policyFor>) =>
    policy.flatMap(({ Action }) => Action);
  for (const action of [
    "sqs:SendMessage",
    "s3:GetObject",
    "ssm:GetParameter",
    "kms:Decrypt",
  ]) {
    assert.ok(actions(api).includes(action));
    assert.ok(actions(worker).includes(action));
  }
  for (const action of [
    "sqs:ReceiveMessage",
    "sqs:DeleteMessage",
    "s3:PutObject",
    "s3:DeleteObject",
    "s3:ListBucket",
    "sns:Publish",
  ]) {
    assert.ok(!actions(api).includes(action));
    assert.ok(actions(worker).includes(action));
  }
  for (const policy of [api, worker]) {
    assert.ok(policy.every(({ Resource }) => ![Resource].flat().includes("*")));
    assert.ok(policy.find(({ Action }) => Action === "kms:Decrypt")?.Condition);
  }
  const ssmResources = (policy: typeof api) =>
    JSON.stringify(
      policy.find(({ Action }) => Action === "ssm:GetParameter")?.Resource,
    );
  assert.match(ssmResources(api), /secrets\/job-digest\/\*/);
  assert.doesNotMatch(ssmResources(api), /gemini-api-key/);
  assert.match(ssmResources(worker), /secrets\/gemini-api-key/);
  assert.doesNotMatch(ssmResources(worker), /job-digest/);
  assert.match(
    JSON.stringify(api.find(({ Action }) => Action === "s3:GetObject")),
    /org\/\*\/jobs\/\*\/attempts\/\*\/original\.wav/,
  );
});

test("Cognito and HTTP API require a custom OAuth scope on the v1 routes", () => {
  template.hasResourceProperties("AWS::Cognito::UserPool", {
    UserPoolTier: "ESSENTIALS",
    AutoVerifiedAttributes: ["email"],
    EmailConfiguration: { EmailSendingAccount: "COGNITO_DEFAULT" },
    AdminCreateUserConfig: { AllowAdminCreateUserOnly: false },
    AccountRecoverySetting: {
      RecoveryMechanisms: [{ Name: "verified_email", Priority: 1 }],
    },
  });
  const resource = template.getResourceId(
    "AWS::Cognito::UserPoolResourceServer",
    {
      Properties: {
        Identifier: "film-assets",
        Scopes: [Match.objectLike({ ScopeName: "access" })],
      },
    },
  );
  template.hasResourceProperties("AWS::Cognito::UserPoolClient", {
    GenerateSecret: false,
    AllowedOAuthFlows: ["code"],
    AllowedOAuthFlowsUserPoolClient: true,
    ExplicitAuthFlows: ["ALLOW_REFRESH_TOKEN_AUTH"],
    AllowedOAuthScopes: Match.arrayWith([
      { "Fn::Join": ["", [{ Ref: resource }, "/access"]] },
    ]),
    CallbackURLs: ["http://localhost:3000/auth/callback"],
    LogoutURLs: ["http://localhost:3000"],
  });
  template.hasResourceProperties("AWS::Lambda::Function", {
    FunctionName: "film-assets-dev-api",
    Environment: { Variables: { COGNITO_DOMAIN: Match.anyValue() } },
  });
  template.hasResourceProperties("AWS::Lambda::Function", {
    FunctionName: "film-assets-dev-worker",
    Environment: { Variables: { COGNITO_DOMAIN: Match.absent() } },
  });
  template.resourceCountIs("AWS::Cognito::ManagedLoginBranding", 1);
  template.hasResourceProperties("AWS::ApiGatewayV2::Authorizer", {
    AuthorizerType: "JWT",
    JwtConfiguration: {
      Audience: [Match.anyValue()],
      Issuer: Match.anyValue(),
    },
  });
  template.hasResourceProperties("AWS::ApiGatewayV2::Route", {
    RouteKey: "ANY /v1/{proxy+}",
    AuthorizationType: "JWT",
    AuthorizationScopes: ["film-assets/access"],
  });
  template.hasResourceProperties("AWS::ApiGatewayV2::Route", {
    RouteKey: "OPTIONS /v1/{proxy+}",
    AuthorizationType: "NONE",
    AuthorizerId: Match.absent(),
    AuthorizationScopes: Match.absent(),
  });
  template.hasResourceProperties("AWS::ApiGatewayV2::Route", {
    RouteKey: "GET /health",
    AuthorizationType: "NONE",
  });
  template.hasResourceProperties("AWS::ApiGatewayV2::Stage", {
    DefaultRouteSettings: { ThrottlingRateLimit: 10, ThrottlingBurstLimit: 20 },
    AccessLogSettings: {
      Format:
        '{"requestId":"$context.requestId","routeKey":"$context.routeKey","status":"$context.status","latency":"$context.responseLatency"}',
    },
  });
});

test("scheduler targets worker only with bounded retries and alarms reach SNS", () => {
  const worker = template.getResourceId("AWS::Lambda::Function", {
    Properties: { FunctionName: "film-assets-dev-worker" },
  });
  template.hasResourceProperties("AWS::Scheduler::Schedule", {
    State: "DISABLED",
    ScheduleExpression: "rate(15 minutes)",
    FlexibleTimeWindow: { Mode: "OFF" },
    Target: {
      Arn: { "Fn::GetAtt": [worker, "Arn"] },
      RetryPolicy: { MaximumEventAgeInSeconds: 300, MaximumRetryAttempts: 1 },
      Input:
        '{"source":"film-assets.scheduler","schema_version":1,"environment":"dev"}',
    },
  });
  for (const metric of [
    "Errors",
    "ApproximateNumberOfMessagesVisible",
    "JobDeadLettered",
    "DlqHandlerErrors",
    "TargetErrorCount",
    "InvocationDroppedCount",
  ]) {
    template.hasResourceProperties("AWS::CloudWatch::Alarm", {
      MetricName: metric,
      Threshold: 1,
      AlarmActions: [Match.anyValue()],
    });
  }
  template.hasResourceProperties("AWS::CloudWatch::Alarm", {
    MetricName: "MaintenanceSucceeded",
    ActionsEnabled: false,
    TreatMissingData: "breaching",
    EvaluationPeriods: 2,
  });
  const alerts = template.getResourceId("AWS::SNS::Topic", {
    Properties: { TopicName: "film-assets-dev-alerts" },
  });
  const alarms = Object.keys(template.findResources("AWS::CloudWatch::Alarm"));
  template.hasResourceProperties("AWS::SNS::TopicPolicy", {
    Topics: [{ Ref: alerts }],
    PolicyDocument: {
      Statement: Match.arrayWith([
        Match.objectLike({
          Action: "sns:Publish",
          Effect: "Allow",
          Principal: { Service: "cloudwatch.amazonaws.com" },
          Resource: { Ref: alerts },
          Condition: {
            StringEquals: { "aws:SourceAccount": { Ref: "AWS::AccountId" } },
            ArnEquals: {
              "aws:SourceArn": Match.arrayWith(
                alarms.map((id) => ({ "Fn::GetAtt": [id, "Arn"] })),
              ),
            },
          },
        }),
      ]),
    },
  });
});

test("production has retained data and an explicit account and optional environment-bound OIDC and Google", () => {
  assert.throws(() => readConfig({ FILM_ASSETS_STAGE: "prod" }));
  assert.throws(() =>
    readConfig({ FILM_ASSETS_WORKER_RESERVED_CONCURRENCY: "5" }),
  );
  const { stack: prod } = createApp(
    readConfig({
      FILM_ASSETS_STAGE: "prod",
      FILM_ASSETS_ACCOUNT: "111111111111",
      FILM_ASSETS_FRONTEND_ORIGIN: "https://film.example.com",
      FILM_ASSETS_CALLBACK_URL: "https://film.example.com/auth/callback",
      FILM_ASSETS_LOGOUT_URL: "https://film.example.com",
      FILM_ASSETS_GITHUB_REPO: "example/films",
      FILM_ASSETS_GOOGLE_CLIENT_ID: "example.apps.googleusercontent.com",
      FILM_ASSETS_GOOGLE_SECRET_VERSION: "a".repeat(32),
    }),
  );
  assert.equal(prod.region, region);
  assert.equal(prod.terminationProtection, true);
  const prodTemplate = Template.fromStack(prod);
  prodTemplate.hasResource("AWS::Cognito::UserPool", {
    DeletionPolicy: "Retain",
    Properties: { DeletionProtection: "ACTIVE" },
  });
  prodTemplate.hasResourceProperties("AWS::Cognito::UserPoolIdentityProvider", {
    ProviderName: "Google",
    AttributeMapping: { email: "email", email_verified: "email_verified" },
    ProviderDetails: {
      client_secret: Match.stringLikeRegexp(
        "\\{\\{resolve:secretsmanager:film-assets-prod/cognito/google:SecretString:::",
      ),
      client_id: "example.apps.googleusercontent.com",
    },
  });
  prodTemplate.hasResourceProperties("AWS::IAM::Role", {
    AssumeRolePolicyDocument: {
      Statement: [
        Match.objectLike({
          Action: "sts:AssumeRoleWithWebIdentity",
          Condition: {
            StringEquals: {
              "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
              "token.actions.githubusercontent.com:sub":
                "repo:example/films:environment:prod",
            },
          },
        }),
      ],
    },
  });
});

for (const memory of [512, 1024]) {
  test(`Phase 4 preview at ${memory} MB enables only the explicit dev stack and defaults provider spending off`, () => {
    assert.throws(() => readConfig({ FILM_ASSETS_PHASE4_DEV_PREVIEW: "true" }));
    assert.throws(
      () =>
        readConfig({
          FILM_ASSETS_STAGE: "prod",
          FILM_ASSETS_ACCOUNT: "111111111111",
          FILM_ASSETS_PHASE4_DEV_PREVIEW: "true",
        }),
      /Phase 4 preview/,
    );
    const { stack } = createApp(
      readConfig({
        FILM_ASSETS_ACCOUNT: "111111111111",
        FILM_ASSETS_PHASE4_DEV_PREVIEW: "true",
        ...(memory === 512 ? { FILM_ASSETS_WORKER_MEMORY_MB: "512" } : {}),
      }),
    );
    const preview = Template.fromStack(stack);
    preview.resourceCountIs("AWS::Lambda::Function", 2);
    preview.resourcePropertiesCountIs(
      "AWS::Lambda::EventSourceMapping",
      {
        Enabled: true,
        BatchSize: 1,
        ScalingConfig: { MaximumConcurrency: 2 },
      },
      2,
    );
    preview.hasResourceProperties("AWS::SSM::Parameter", {
      Name: "/film-assets/dev/config/gemini-preview-job",
      Value: "disabled",
    });
    preview.hasResourceProperties("AWS::SSM::Parameter", {
      Name: "/film-assets/dev/config/gemini-dialogue-org",
      Value: "disabled",
    });
    preview.hasResourceProperties("AWS::SSM::Parameter", {
      Name: "/film-assets/dev/config/gemini-dialogue-enabled",
      Value: "false",
    });
    const policies = Object.values(preview.findResources("AWS::IAM::Policy"));
    const readers = (secret: string) =>
      policies
        .filter((policy) =>
          JSON.stringify(policy.Properties.PolicyDocument).includes(
            `/secrets/${secret}"`,
          ),
        )
        .flatMap((policy) => policy.Properties.Roles as { Ref: string }[])
        .map(({ Ref }) => Ref);
    assert.match(readers("gemini-count-api-key").join(","), /^ApiRole/);
    assert.match(readers("gemini-api-key").join(","), /^WorkerRole/);
    assert.equal(readers("gemini-count-api-key").length, 1);
    assert.equal(readers("gemini-api-key").length, 1);
    preview.hasResourceProperties("AWS::SSM::Parameter", {
      Name: "/film-assets/dev/config/live-generation-enabled",
      Value: "false",
    });
    preview.hasResourceProperties("AWS::Lambda::Function", {
      FunctionName: "film-assets-dev-worker",
      MemorySize: memory,
      Environment: {
        Variables: {
          PHASE4_DEV_PREVIEW: "true",
          LIVE_GENERATION_ENABLED: "false",
          GEMINI_API_KEY: Match.absent(),
        },
      },
    });
    preview.hasResourceProperties("AWS::Scheduler::Schedule", {
      State: "ENABLED",
    });
    preview.hasResourceProperties("AWS::CloudWatch::Alarm", {
      MetricName: "MaintenanceSucceeded",
      ActionsEnabled: true,
    });
    preview.hasResourceProperties("AWS::IAM::Policy", {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: "s3:GetBucketVersioning",
            Resource: Match.anyValue(),
          }),
        ]),
      },
    });
  });
}

test("512 MB requires an explicit account and baseline triggers stay disabled", () => {
  const reduced = {
    FILM_ASSETS_WORKER_MEMORY_MB: "512",
    FILM_ASSETS_ACCOUNT: "111111111111",
  };
  for (const options of [
    { FILM_ASSETS_ACCOUNT: undefined },
    { FILM_ASSETS_MAINTENANCE_SMOKE: "true" },
  ]) {
    assert.throws(
      () => readConfig({ ...reduced, ...options }),
      /512 MB is only supported/,
    );
  }

  const { stack } = createApp(readConfig(reduced));
  const baseline = Template.fromStack(stack);
  baseline.resourceCountIs("AWS::Lambda::Function", 2);
  baseline.hasResourceProperties("AWS::Lambda::Function", {
    FunctionName: "film-assets-dev-worker",
    MemorySize: 512,
    Environment: {
      Variables: {
        PHASE4_DEV_PREVIEW: "false",
        LIVE_GENERATION_ENABLED: "false",
      },
    },
  });
  baseline.resourcePropertiesCountIs(
    "AWS::Lambda::EventSourceMapping",
    { Enabled: false },
    2,
  );
  baseline.hasResourceProperties("AWS::Scheduler::Schedule", {
    State: "DISABLED",
  });
});

test("voice design has a default-off flag that only the API and Worker read", () => {
  template.hasResourceProperties("AWS::SSM::Parameter", {
    Name: "/film-assets/dev/config/voice-design-enabled",
    Type: "String",
    Value: "false",
  });
  const flag = template.getResourceId("AWS::SSM::Parameter", {
    Properties: { Name: "/film-assets/dev/config/voice-design-enabled" },
  });
  const readers = Object.values(template.findResources("AWS::IAM::Policy"))
    .filter((policy) =>
      JSON.stringify(policy.Properties.PolicyDocument).includes(
        `"Ref":"${flag}"`,
      ),
    )
    .flatMap((policy) => policy.Properties.Roles as { Ref: string }[])
    .map(({ Ref }) => Ref.replace(/[0-9A-F]{8}$/, ""))
    .sort();
  assert.deepEqual(readers, ["ApiRole", "WorkerRole"]);
});

test("voice previews are writable by the Worker and signable by the API on both prefixes", () => {
  const statements = (name: string) => {
    const fn = template.getResourceId("AWS::Lambda::Function", {
      Properties: { FunctionName: `film-assets-dev-${name}` },
    });
    const role =
      template.toJSON().Resources[fn].Properties.Role["Fn::GetAtt"][0];
    const policy = template.getResourceId("AWS::IAM::Policy", {
      Properties: { Roles: [{ Ref: role }] },
    });
    return template.toJSON().Resources[policy].Properties.PolicyDocument
      .Statement as {
      Action: string | string[];
      Resource: unknown;
      Condition?: unknown;
    }[];
  };
  const resourcesFor = (name: string, action: string) =>
    JSON.stringify(
      statements(name)
        .filter(({ Action }) => [Action].flat().includes(action))
        .map(({ Resource }) => Resource),
    );
  const variant =
    /\/org\/\*\/jobs\/\*\/attempts\/\*\/variants\/\*\/sample\.wav"/;
  const global = /\/global\/voices\/\*\/sample\.wav"/;
  const attempts = /\/org\/\*\/jobs\/\*\/attempts\/\*"/;
  assert.match(resourcesFor("api", "s3:GetObject"), variant);
  assert.match(resourcesFor("api", "s3:GetObject"), global);
  assert.doesNotMatch(resourcesFor("api", "s3:GetObject"), attempts);
  for (const action of ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]) {
    // The attempt wildcard covers variants/{n}/sample.wav.
    assert.match(resourcesFor("worker", action), attempts);
    assert.match(resourcesFor("worker", action), global);
    assert.doesNotMatch(resourcesFor("worker", action), /\/global\/\*"/);
  }
  assert.deepEqual(
    statements("worker").find(({ Action }) => Action === "s3:ListBucket")
      ?.Condition,
    { StringLike: { "s3:prefix": ["org/*", "global/voices/*"] } },
  );
});

test("voice design and audio generation failures alarm to SNS from Worker log events", () => {
  const worker = template.getResourceId("AWS::Lambda::Function", {
    Properties: { FunctionName: "film-assets-dev-worker" },
  });
  const workerGroup =
    template.toJSON().Resources[worker].Properties.LoggingConfig.LogGroup.Ref;
  const alerts = template.getResourceId("AWS::SNS::Topic", {
    Properties: { TopicName: "film-assets-dev-alerts" },
  });
  template.resourceCountIs("AWS::Logs::MetricFilter", 5);
  for (const [metric, event, threshold, period] of [
    ["VoiceDesignCallFailed", "voice_design_call_failed", 3, 900],
    ["VoicePurgeFailed", "voice_purge_failed", 2, 3600],
    ["VoiceKeepaliveFailed", "voice_keepalive_failed", 1, 900],
    ["VoiceOrphanFound", "voice_orphan_found", 1, 3600],
    ["AudioGenerationCallFailed", "audio_generation_call_failed", 3, 900],
  ] as const) {
    template.hasResourceProperties("AWS::Logs::MetricFilter", {
      LogGroupName: { Ref: workerGroup },
      FilterPattern: `{ $.event = "${event}" }`,
      MetricTransformations: [
        {
          MetricNamespace: "FilmAssets/dev",
          MetricName: metric,
          MetricValue: "1",
        },
      ],
    });
    template.hasResourceProperties("AWS::CloudWatch::Alarm", {
      Namespace: "FilmAssets/dev",
      MetricName: metric,
      Statistic: "Sum",
      Period: period,
      Threshold: threshold,
      EvaluationPeriods: 1,
      ComparisonOperator: "GreaterThanOrEqualToThreshold",
      TreatMissingData: "notBreaching",
      AlarmActions: [{ Ref: alerts }],
    });
  }
});

test("an untracked designed voice alarms to SNS within the hour", () => {
  const alerts = template.getResourceId("AWS::SNS::Topic", {
    Properties: { TopicName: "film-assets-dev-alerts" },
  });
  template.hasResourceProperties("AWS::Logs::MetricFilter", {
    FilterPattern: '{ $.event = "voice_orphan_found" }',
    MetricTransformations: [
      {
        MetricNamespace: "FilmAssets/dev",
        MetricName: "VoiceOrphanFound",
        MetricValue: "1",
      },
    ],
  });
  template.hasResourceProperties("AWS::CloudWatch::Alarm", {
    Namespace: "FilmAssets/dev",
    MetricName: "VoiceOrphanFound",
    Statistic: "Sum",
    Period: 3600,
    Threshold: 1,
    EvaluationPeriods: 1,
    ComparisonOperator: "GreaterThanOrEqualToThreshold",
    TreatMissingData: "notBreaching",
    AlarmActions: [{ Ref: alerts }],
  });
});

test("the Worker routes voice design jobs only when the config opts in", () => {
  const workerVariables = (t: Template) =>
    Object.values(t.findResources("AWS::Lambda::Function")).find(
      (fn) => fn.Properties.FunctionName === "film-assets-dev-worker",
    )?.Properties.Environment.Variables;
  const apiVariables = Object.values(
    template.findResources("AWS::Lambda::Function"),
  ).find((fn) => fn.Properties.FunctionName === "film-assets-dev-api")
    ?.Properties.Environment.Variables;
  assert.equal(workerVariables(template).VOICE_DESIGN_WORKER_ENABLED, "false");
  assert.equal(apiVariables.VOICE_DESIGN_WORKER_ENABLED, undefined);
  assert.equal(readConfig({}).voiceDesignWorker, false);
  const on = readConfig({ FILM_ASSETS_VOICE_DESIGN_WORKER_ENABLED: "true" });
  assert.equal(on.voiceDesignWorker, true);
  assert.equal(
    workerVariables(Template.fromStack(createApp(on).stack))
      .VOICE_DESIGN_WORKER_ENABLED,
    "true",
  );
  assert.throws(() =>
    readConfig({ FILM_ASSETS_VOICE_DESIGN_WORKER_ENABLED: "yes" }),
  );
});

test("sound effects and music have default-off flags that only the API and Worker read", () => {
  const readersOf = (resource: string) =>
    Object.values(template.findResources("AWS::IAM::Policy"))
      .filter((policy) =>
        JSON.stringify(policy.Properties.PolicyDocument).includes(resource),
      )
      .flatMap((policy) => policy.Properties.Roles as { Ref: string }[])
      .map(({ Ref }) => Ref.replace(/[0-9A-F]{8}$/, ""))
      .sort();
  for (const service of ["sfx", "bgm"]) {
    const name = `/film-assets/dev/config/${service}-enabled`;
    template.hasResourceProperties("AWS::SSM::Parameter", {
      Name: name,
      Type: "String",
      Value: "false",
    });
    const flag = template.getResourceId("AWS::SSM::Parameter", {
      Properties: { Name: name },
    });
    assert.deepEqual(readersOf(`"Ref":"${flag}"`), ["ApiRole", "WorkerRole"]);
  }
  assert.deepEqual(readersOf("/secrets/openrouter-api-key"), ["WorkerRole"]);
});

test("the Worker routes sound effects and music jobs only when the config opts in", () => {
  const variables = (t: Template, name: string) =>
    Object.values(t.findResources("AWS::Lambda::Function")).find(
      (fn) => fn.Properties.FunctionName === `film-assets-dev-${name}`,
    )?.Properties.Environment.Variables;
  const worker = variables(template, "worker");
  const api = variables(template, "api");
  assert.equal(worker.SFX_WORKER_ENABLED, "false");
  assert.equal(worker.BGM_WORKER_ENABLED, "false");
  assert.equal(worker.OPENROUTER_AUDIO_TIMEOUT_MS, "110000");
  assert.equal(worker.OPENROUTER_MUSIC_TIMEOUT_MS, "180000");
  assert.equal(worker.AUDIO_LEASE_SECONDS, "300");
  assert.equal(worker.OPENROUTER_API_KEY, undefined);
  for (const key of [
    "SFX_WORKER_ENABLED",
    "BGM_WORKER_ENABLED",
    "OPENROUTER_AUDIO_TIMEOUT_MS",
    "OPENROUTER_MUSIC_TIMEOUT_MS",
    "AUDIO_LEASE_SECONDS",
  ]) {
    assert.equal(api[key], undefined);
  }
  const defaults = readConfig({});
  assert.equal(defaults.sfxWorker, false);
  assert.equal(defaults.bgmWorker, false);
  assert.equal(defaults.openRouterAudioTimeoutMs, 110000);
  const on = readConfig({
    FILM_ASSETS_SFX_WORKER_ENABLED: "true",
    FILM_ASSETS_BGM_WORKER_ENABLED: "true",
    FILM_ASSETS_OPENROUTER_AUDIO_TIMEOUT_MS: "90000",
  });
  assert.equal(on.sfxWorker, true);
  assert.equal(on.bgmWorker, true);
  const onWorker = variables(Template.fromStack(createApp(on).stack), "worker");
  assert.equal(onWorker.SFX_WORKER_ENABLED, "true");
  assert.equal(onWorker.BGM_WORKER_ENABLED, "true");
  assert.equal(onWorker.OPENROUTER_AUDIO_TIMEOUT_MS, "90000");
  const sfxOnly = readConfig({ FILM_ASSETS_SFX_WORKER_ENABLED: "true" });
  assert.equal(sfxOnly.sfxWorker, true);
  assert.equal(sfxOnly.bgmWorker, false);
  for (const env of [
    { FILM_ASSETS_SFX_WORKER_ENABLED: "yes" },
    { FILM_ASSETS_BGM_WORKER_ENABLED: "1" },
    { FILM_ASSETS_OPENROUTER_AUDIO_TIMEOUT_MS: "130000" },
    { FILM_ASSETS_OPENROUTER_AUDIO_TIMEOUT_MS: "abc" },
    // A Music call plus 40 s (start, cost lookup and upload, margin) must fit
    // the 240 s Worker, or every Music job would be deferred.
    { FILM_ASSETS_OPENROUTER_MUSIC_TIMEOUT_MS: "200001" },
    { FILM_ASSETS_OPENROUTER_MUSIC_TIMEOUT_MS: "999" },
  ]) {
    assert.throws(() => readConfig(env));
  }
  assert.equal(readConfig({}).openRouterMusicTimeoutMs, 180000);
  assert.equal(
    readConfig({ FILM_ASSETS_OPENROUTER_MUSIC_TIMEOUT_MS: "200000" })
      .openRouterMusicTimeoutMs,
    200000,
  );
  assert.equal(
    readConfig({ FILM_ASSETS_OPENROUTER_AUDIO_TIMEOUT_MS: "129999" })
      .openRouterAudioTimeoutMs,
    129999,
  );
});

test("no audio job is lost to a long Music call: lease > Worker run > longest call", () => {
  // The longest Music call allowed, plus 15 s for the run to start, the 15 s
  // after it and the 10 s run margin, fits the Worker; the Worker run ends
  // before the audio lease; SQS does not redeliver a message while the Worker
  // that holds it can still be running.
  const longestMusicMs = 200_000;
  assert.throws(() =>
    readConfig({
      FILM_ASSETS_OPENROUTER_MUSIC_TIMEOUT_MS: String(longestMusicMs + 1),
    }),
  );
  assert.ok(
    15_000 + longestMusicMs + 15_000 + 10_000 <= workerTimeoutSeconds * 1000,
  );
  assert.ok(audioLeaseSeconds > workerTimeoutSeconds);
  assert.ok(queueVisibilitySeconds >= workerTimeoutSeconds);
});

test("production audio at 512 MB uses separate resources and defaults paid dialogue off", () => {
  const origin = "https://film.example.com";
  const { stack } = createApp(
    readConfig({
      FILM_ASSETS_STAGE: "prod",
      FILM_ASSETS_ACCOUNT: "111111111111",
      FILM_ASSETS_FRONTEND_ORIGIN: origin,
      FILM_ASSETS_CALLBACK_URL: `${origin}/auth/callback`,
      FILM_ASSETS_LOGOUT_URL: origin,
      FILM_ASSETS_PRODUCTION_AUDIO: "true",
      FILM_ASSETS_WORKER_MEMORY_MB: "512",
    }),
  );
  const template = Template.fromStack(stack);
  template.hasResourceProperties("AWS::Lambda::Function", {
    FunctionName: "film-assets-prod-worker",
    MemorySize: 512,
    Environment: { Variables: { APP_ENV: "prod", PRODUCTION_AUDIO: "true" } },
  });
  template.resourcePropertiesCountIs(
    "AWS::Lambda::EventSourceMapping",
    { Enabled: true },
    2,
  );
  template.hasResourceProperties("AWS::Scheduler::Schedule", {
    State: "ENABLED",
  });
  template.hasResourceProperties("AWS::SSM::Parameter", {
    Name: "/film-assets/prod/config/gemini-dialogue-enabled",
    Value: "false",
  });
  template.hasResourceProperties("AWS::SSM::Parameter", {
    Name: "/film-assets/prod/config/gemini-dialogue-org",
    Value: "all",
  });
  assert.doesNotMatch(
    JSON.stringify(template.toJSON()),
    /film-assets\/dev|film-assets-dev/,
  );
});

test("a frontend hostname cutover registers both origins for Cognito, API, and audio", () => {
  const origin = "https://media.example.com";
  const previous = "https://old.example.com";
  const env = {
    FILM_ASSETS_STAGE: "prod",
    FILM_ASSETS_ACCOUNT: "111111111111",
    FILM_ASSETS_FRONTEND_ORIGIN: origin,
    FILM_ASSETS_CALLBACK_URL: `${origin}/auth/callback`,
    FILM_ASSETS_LOGOUT_URL: origin,
  };
  const cutover = Template.fromStack(
    createApp(
      readConfig({ ...env, FILM_ASSETS_PREVIOUS_FRONTEND_ORIGIN: previous }),
    ).stack,
  );
  cutover.hasResourceProperties("AWS::Cognito::UserPoolClient", {
    CallbackURLs: [`${origin}/auth/callback`, `${previous}/auth/callback`],
    LogoutURLs: [origin, previous],
  });
  cutover.hasResourceProperties("AWS::ApiGatewayV2::Api", {
    CorsConfiguration: { AllowOrigins: [origin, previous] },
  });
  cutover.hasResourceProperties("AWS::S3::Bucket", {
    CorsConfiguration: {
      CorsRules: [
        Match.objectLike({
          AllowedOrigins: [origin, previous],
          AllowedMethods: ["GET", "HEAD"],
        }),
      ],
    },
  });
  assert.throws(() =>
    readConfig({ ...env, FILM_ASSETS_PREVIOUS_FRONTEND_ORIGIN: "https://*" }),
  );
  assert.deepEqual(
    readConfig({ ...env, FILM_ASSETS_PREVIOUS_FRONTEND_ORIGIN: origin })
      .frontendOrigins,
    [origin],
  );
});
