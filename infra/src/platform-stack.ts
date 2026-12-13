import {
  ArnFormat,
  CfnOutput,
  Duration,
  RemovalPolicy,
  Stack,
  type StackProps,
} from "aws-cdk-lib";
import * as gateway from "aws-cdk-lib/aws-apigatewayv2";
import { HttpJwtAuthorizer } from "aws-cdk-lib/aws-apigatewayv2-authorizers";
import { HttpLambdaIntegration } from "aws-cdk-lib/aws-apigatewayv2-integrations";
import * as iam from "aws-cdk-lib/aws-iam";
import * as kms from "aws-cdk-lib/aws-kms";
import * as lambda from "aws-cdk-lib/aws-lambda";
import { SqsEventSource } from "aws-cdk-lib/aws-lambda-event-sources";
import * as logs from "aws-cdk-lib/aws-logs";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as scheduler from "aws-cdk-lib/aws-scheduler";
import * as sns from "aws-cdk-lib/aws-sns";
import { EmailSubscription } from "aws-cdk-lib/aws-sns-subscriptions";
import * as sqs from "aws-cdk-lib/aws-sqs";
import * as ssm from "aws-cdk-lib/aws-ssm";
import type { Construct } from "constructs";
import { fileURLToPath } from "node:url";
import { configureAuth } from "./auth.js";
import type { Config } from "./config.js";
import { configureDeploymentRole } from "./deployment-role.js";
import { configureMonitoring } from "./monitoring.js";

/**
 * The Worker's run limit. A Music call (up to 200 s) plus 15 s for the run to
 * start, 15 s for the cost lookup and upload and a 10 s margin fits; voice design keeps its own 140 s
 * window inside its 180 s lease (worker.handler.ts voiceDesignRunMs).
 */
export const workerTimeoutSeconds = 240;
/**
 * The audio job lease: longer than a whole Worker run, so recovery never takes
 * a Sound effects or Music job whose call is still running.
 */
export const audioLeaseSeconds = 300;
/** Generation and dead-letter visibility: at least the Worker timeout. */
export const queueVisibilitySeconds = 900;

export class PlatformStack extends Stack {
  constructor(
    scope: Construct,
    id: string,
    config: Config,
    qualifier: string,
    props: StackProps,
  ) {
    super(scope, id, props);
    const { stage } = config;
    const audioRuntime = config.phase4DevPreview || config.productionAudio;
    const name = `film-assets-${stage}`;
    const retainInProd =
      stage === "prod" ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY;
    const parameterPrefix = `/film-assets/${stage}`;

    const auth = configureAuth(this, config, name);
    const bucket = new s3.Bucket(this, "Assets", {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      removalPolicy: RemovalPolicy.RETAIN,
      lifecycleRules: [
        { abortIncompleteMultipartUploadAfter: Duration.days(1) },
      ],
      cors: [
        {
          allowedOrigins: config.frontendOrigins,
          allowedMethods: [s3.HttpMethods.GET, s3.HttpMethods.HEAD],
          allowedHeaders: ["Range"],
          exposedHeaders: [
            "Accept-Ranges",
            "Content-Length",
            "Content-Range",
            "ETag",
          ],
          maxAge: 300,
        },
      ],
    });

    bucket.policy?.applyRemovalPolicy(RemovalPolicy.RETAIN);

    const queueName = `${name}-generation`;
    const queueArn = this.formatArn({ service: "sqs", resource: queueName });
    const queueDefaults = {
      visibilityTimeout: Duration.seconds(queueVisibilitySeconds),
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      removalPolicy: retainInProd,
    };
    const deadLetter = new sqs.Queue(this, "DeadLetter", {
      ...queueDefaults,
      queueName: `${name}-generation-dlq`,
      retentionPeriod: Duration.days(14),
    });
    const queueResource = deadLetter.node.defaultChild as sqs.CfnQueue;
    queueResource.redriveAllowPolicy = {
      redrivePermission: "byQueue",
      sourceQueueArns: [queueArn],
    };
    const generation = new sqs.Queue(this, "Generation", {
      ...queueDefaults,
      queueName,
      retentionPeriod: Duration.days(4),
      deadLetterQueue: { queue: deadLetter, maxReceiveCount: 5 },
    });

    const secretsKey = new kms.Key(this, "RuntimeSecretsKey", {
      alias: `alias/${name}-runtime`,
      enableKeyRotation: true,
      removalPolicy: retainInProd,
    });
    const topic = new sns.Topic(this, "Alerts", {
      topicName: `${name}-alerts`,
      enforceSSL: true,
    });
    if (config.alertEmail)
      topic.addSubscription(new EmailSubscription(config.alertEmail));

    const settings = {
      APP_ENV: stage,
      PROVIDER_MODE: "mock",
      LIVE_GENERATION_ENABLED: "false",
      PHASE4_DEV_PREVIEW: String(config.phase4DevPreview),
      ...(config.productionAudio ? { PRODUCTION_AUDIO: "true" } : {}),
      S3_BUCKET_NAME: bucket.bucketName,
      SQS_QUEUE_URL: generation.queueUrl,
      SSM_PARAMETER_PREFIX: parameterPrefix,
    };
    new ssm.StringParameter(this, "LiveGenerationConfiguration", {
      parameterName: `${parameterPrefix}/config/live-generation-enabled`,
      stringValue: "false",
    });
    // Voice design stays off until the operator flips this per environment.
    const voiceDesignEnabled = new ssm.StringParameter(
      this,
      "VoiceDesignEnabled",
      {
        parameterName: `${parameterPrefix}/config/voice-design-enabled`,
        stringValue: "false",
      },
    );
    // Sound effects and Music stay off until the operator flips each one.
    const sfxEnabled = new ssm.StringParameter(this, "SfxEnabled", {
      parameterName: `${parameterPrefix}/config/sfx-enabled`,
      stringValue: "false",
    });
    const bgmEnabled = new ssm.StringParameter(this, "BgmEnabled", {
      parameterName: `${parameterPrefix}/config/bgm-enabled`,
      stringValue: "false",
    });
    const previewJob = config.phase4DevPreview
      ? new ssm.StringParameter(this, "GeminiPreviewJob", {
          parameterName: `${parameterPrefix}/config/gemini-preview-job`,
          stringValue: "disabled",
        })
      : undefined;
    const previewDialogueOrg = audioRuntime
      ? new ssm.StringParameter(this, "GeminiDialogueOrg", {
          parameterName: `${parameterPrefix}/config/gemini-dialogue-org`,
          stringValue: config.productionAudio ? "all" : "disabled",
        })
      : undefined;
    const previewDialogueEnabled = audioRuntime
      ? new ssm.StringParameter(this, "GeminiDialogueEnabled", {
          parameterName: `${parameterPrefix}/config/gemini-dialogue-enabled`,
          stringValue: "false",
        })
      : undefined;

    const createFunction = (
      kind: "Api" | "Worker",
      options: Pick<
        lambda.FunctionProps,
        | "timeout"
        | "memorySize"
        | "environment"
        | "reservedConcurrentExecutions"
      >,
    ) => {
      const role = new iam.Role(this, `${kind}Role`, {
        assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com"),
      });
      const logGroup = new logs.LogGroup(this, `${kind}Logs`, {
        retention: logs.RetentionDays.TWO_WEEKS,
        removalPolicy: retainInProd,
      });
      logGroup.grantWrite(role);
      return new lambda.Function(this, kind, {
        ...options,
        role,
        logGroup,
        functionName: `${name}-${kind.toLowerCase()}`,
        architecture: lambda.Architecture.ARM_64,
        runtime: lambda.Runtime.NODEJS_26_X,
        handler: "index.handler",
        code: lambda.Code.fromAsset(
          fileURLToPath(
            new URL(
              `../../backend/build/lambda/${kind.toLowerCase()}/`,
              import.meta.url,
            ),
          ),
        ),
      });
    };
    const api = createFunction("Api", {
      timeout: Duration.seconds(20),
      memorySize: 256,
      environment: {
        ...settings,
        COGNITO_ISSUER: auth.issuer,
        COGNITO_DOMAIN: auth.domain,
        COGNITO_CLIENT_ID: auth.audience,
        COGNITO_API_SCOPE: auth.scope,
      },
    });
    const worker = createFunction("Worker", {
      timeout: Duration.seconds(workerTimeoutSeconds),
      memorySize: config.workerMemoryMb,
      reservedConcurrentExecutions: config.workerReservedConcurrency,
      environment: {
        ...settings,
        SQS_GENERATION_ARN: generation.queueArn,
        SQS_DLQ_ARN: deadLetter.queueArn,
        VOICE_DESIGN_WORKER_ENABLED: String(config.voiceDesignWorker),
        SFX_WORKER_ENABLED: String(config.sfxWorker),
        BGM_WORKER_ENABLED: String(config.bgmWorker),
        OPENROUTER_AUDIO_TIMEOUT_MS: String(config.openRouterAudioTimeoutMs),
        OPENROUTER_MUSIC_TIMEOUT_MS: String(config.openRouterMusicTimeoutMs),
        AUDIO_LEASE_SECONDS: String(audioLeaseSeconds),
      },
    });
    generation.grantSendMessages(api);
    generation.grantSendMessages(worker);
    // Voice previews: org variants under the attempt prefix, global voices
    // under their own prefix. The API only signs GETs for them.
    const variantSample = "org/*/jobs/*/attempts/*/variants/*/sample.wav";
    const globalSample = "global/voices/*/sample.wav";
    api.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["s3:GetObject"],
        resources: [
          bucket.arnForObjects("org/*/jobs/*/attempts/*/original.wav"),
          bucket.arnForObjects(variantSample),
          bucket.arnForObjects(globalSample),
        ],
      }),
    );
    worker.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
        resources: [
          bucket.arnForObjects("org/*/jobs/*/attempts/*"),
          bucket.arnForObjects(globalSample),
        ],
      }),
    );
    worker.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["s3:ListBucket"],
        resources: [bucket.bucketArn],
        conditions: audioRuntime
          ? undefined
          : { StringLike: { "s3:prefix": ["org/*", "global/voices/*"] } },
      }),
    );
    if (audioRuntime) {
      worker.addToRolePolicy(
        new iam.PolicyStatement({
          actions: ["s3:GetBucketVersioning"],
          resources: [bucket.bucketArn],
        }),
      );
      worker.addToRolePolicy(
        new iam.PolicyStatement({
          actions: ["ssm:GetParameter"],
          resources: [
            ...(previewJob ? [previewJob.parameterArn] : []),
            this.formatArn({
              service: "ssm",
              resource: "parameter",
              resourceName: `${parameterPrefix.slice(1)}/config/live-generation-enabled`,
            }),
          ],
        }),
      );
    }
    const readSecrets = (fn: lambda.Function, names: string[]) => {
      const resources = names.map((secret) =>
        this.formatArn({
          service: "ssm",
          resource: "parameter",
          resourceName: `${parameterPrefix.slice(1)}/secrets/${secret}`,
        }),
      );
      fn.addToRolePolicy(
        new iam.PolicyStatement({ actions: ["ssm:GetParameter"], resources }),
      );
      fn.addToRolePolicy(
        new iam.PolicyStatement({
          actions: ["kms:Decrypt"],
          resources: [secretsKey.keyArn],
          conditions: {
            StringEquals: {
              "kms:ViaService": `ssm.${this.region}.${this.urlSuffix}`,
            },
            StringLike: { "kms:EncryptionContext:PARAMETER_ARN": resources },
          },
        }),
      );
    };
    readSecrets(api, [
      "database-url",
      "job-digest/*",
      ...(previewDialogueOrg ? ["gemini-count-api-key"] : []),
    ]);
    if (previewDialogueOrg && previewDialogueEnabled) {
      const dialogueSettings = new iam.PolicyStatement({
        actions: ["ssm:GetParameter"],
        resources: [
          previewDialogueOrg.parameterArn,
          previewDialogueEnabled.parameterArn,
        ],
      });
      api.addToRolePolicy(dialogueSettings);
      worker.addToRolePolicy(dialogueSettings);
    }
    readSecrets(worker, [
      "database-url",
      "gemini-api-key",
      "openrouter-api-key",
    ]);
    const serviceSettings = new iam.PolicyStatement({
      actions: ["ssm:GetParameter"],
      resources: [
        voiceDesignEnabled.parameterArn,
        sfxEnabled.parameterArn,
        bgmEnabled.parameterArn,
      ],
    });
    api.addToRolePolicy(serviceSettings);
    worker.addToRolePolicy(serviceSettings);
    topic.grantPublish(worker);
    const mapping = {
      batchSize: 1,
      maxConcurrency: 2,
      enabled: audioRuntime,
    };
    worker.addEventSource(new SqsEventSource(generation, mapping));
    worker.addEventSource(new SqsEventSource(deadLetter, mapping));
    worker.configureAsyncInvoke({
      retryAttempts: 1,
      maxEventAge: Duration.minutes(5),
    });

    const group = new scheduler.CfnScheduleGroup(this, "MaintenanceGroup", {
      name,
    });
    const schedulerRole = new iam.Role(this, "SchedulerRole", {
      assumedBy: new iam.ServicePrincipal("scheduler.amazonaws.com", {
        conditions: {
          StringEquals: { "aws:SourceAccount": this.account },
          ArnEquals: {
            "aws:SourceArn": this.formatArn({
              service: "scheduler",
              resource: "schedule-group",
              resourceName: group.ref,
              arnFormat: ArnFormat.SLASH_RESOURCE_NAME,
            }),
          },
        },
      }),
      inlinePolicies: {
        InvokeWorker: new iam.PolicyDocument({
          statements: [
            new iam.PolicyStatement({
              actions: ["lambda:InvokeFunction"],
              resources: [worker.functionArn],
            }),
          ],
        }),
      },
    });
    new scheduler.CfnSchedule(this, "Maintenance", {
      name: `${name}-maintenance`,
      groupName: group.ref,
      state: config.maintenanceSmoke || audioRuntime ? "ENABLED" : "DISABLED",
      scheduleExpression: "rate(15 minutes)",
      flexibleTimeWindow: { mode: "OFF" },
      target: {
        arn: worker.functionArn,
        roleArn: schedulerRole.roleArn,
        input: JSON.stringify({
          source: "film-assets.scheduler",
          schema_version: 1,
          environment: stage,
        }),
        retryPolicy: { maximumEventAgeInSeconds: 300, maximumRetryAttempts: 1 },
      },
    });

    const http = new gateway.HttpApi(this, "HttpApi", {
      apiName: name,
      corsPreflight: {
        allowOrigins: config.frontendOrigins,
        allowMethods: [
          gateway.CorsHttpMethod.GET,
          gateway.CorsHttpMethod.POST,
          gateway.CorsHttpMethod.PATCH,
          gateway.CorsHttpMethod.DELETE,
          gateway.CorsHttpMethod.OPTIONS,
        ],
        allowHeaders: ["Authorization", "Content-Type", "Idempotency-Key"],
        exposeHeaders: ["X-Request-Id"],
        maxAge: Duration.minutes(5),
      },
    });
    const integration = new HttpLambdaIntegration("Express", api, {
      payloadFormatVersion: gateway.PayloadFormatVersion.VERSION_2_0,
    });
    http.addRoutes({
      path: "/health",
      methods: [gateway.HttpMethod.GET],
      integration,
    });
    http.addRoutes({
      path: "/v1/{proxy+}",
      methods: [gateway.HttpMethod.OPTIONS],
      integration,
    });
    http.addRoutes({
      path: "/v1/{proxy+}",
      methods: [gateway.HttpMethod.ANY],
      integration,
      authorizer: new HttpJwtAuthorizer("CognitoJwt", auth.issuer, {
        jwtAudience: [auth.audience],
      }),
      authorizationScopes: [auth.scope],
    });
    const accessLogs = new logs.LogGroup(this, "GatewayLogs", {
      retention: logs.RetentionDays.TWO_WEEKS,
      removalPolicy: retainInProd,
    });
    const httpStage = http.defaultStage?.node.defaultChild as gateway.CfnStage;
    httpStage.accessLogSettings = {
      destinationArn: accessLogs.logGroupArn,
      format: JSON.stringify({
        requestId: "$context.requestId",
        routeKey: "$context.routeKey",
        status: "$context.status",
        latency: "$context.responseLatency",
      }),
    };
    httpStage.defaultRouteSettings = {
      throttlingBurstLimit: 20,
      throttlingRateLimit: 10,
    };

    configureMonitoring(this, {
      api,
      worker,
      gateway: http,
      generation,
      deadLetter,
      group: group.ref,
      stage,
      topic,
      maintenanceActive: audioRuntime,
    });
    if (config.githubRepo)
      configureDeploymentRole(this, config.githubRepo, stage, qualifier);

    new CfnOutput(this, "ApiUrl", { value: http.apiEndpoint });
    new CfnOutput(this, "AssetBucket", { value: bucket.bucketName });
    new CfnOutput(this, "GenerationQueueUrl", { value: generation.queueUrl });
    new CfnOutput(this, "DeadLetterQueueUrl", { value: deadLetter.queueUrl });
    new CfnOutput(this, "WorkerName", { value: worker.functionName });
    new CfnOutput(this, "RuntimeSecretsKeyArn", { value: secretsKey.keyArn });
    new CfnOutput(this, "AlertsTopicArn", { value: topic.topicArn });
  }
}
