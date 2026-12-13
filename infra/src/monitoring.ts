import { Duration, type Stack } from "aws-cdk-lib";
import * as cw from "aws-cdk-lib/aws-cloudwatch";
import { SnsAction } from "aws-cdk-lib/aws-cloudwatch-actions";
import type { HttpApi } from "aws-cdk-lib/aws-apigatewayv2";
import * as iam from "aws-cdk-lib/aws-iam";
import type { Function } from "aws-cdk-lib/aws-lambda";
import * as logs from "aws-cdk-lib/aws-logs";
import type { Topic } from "aws-cdk-lib/aws-sns";
import type { Queue } from "aws-cdk-lib/aws-sqs";

export function configureMonitoring(
  stack: Stack,
  {
    api,
    worker,
    gateway,
    generation,
    deadLetter,
    group,
    stage,
    topic,
    maintenanceActive,
  }: {
    api: Function;
    worker: Function;
    gateway: HttpApi;
    generation: Queue;
    deadLetter: Queue;
    group: string;
    stage: string;
    topic: Topic;
    maintenanceActive: boolean;
  },
) {
  const minute = Duration.minutes(1);
  const alarmArns: string[] = [];
  const alarm = (
    id: string,
    metric: cw.IMetric,
    threshold = 1,
    heartbeat = false,
  ) => {
    const rule = new cw.Alarm(stack, id, {
      metric,
      threshold,
      evaluationPeriods: heartbeat ? 2 : 1,
      comparisonOperator: heartbeat
        ? cw.ComparisonOperator.LESS_THAN_THRESHOLD
        : cw.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: heartbeat
        ? cw.TreatMissingData.BREACHING
        : cw.TreatMissingData.NOT_BREACHING,
      actionsEnabled: !heartbeat || maintenanceActive,
    });
    rule.addAlarmAction(new SnsAction(topic));
    alarmArns.push(rule.alarmArn);
  };
  for (const [id, fn] of [
    ["Api", api],
    ["Worker", worker],
  ] as const) {
    alarm(`${id}Errors`, fn.metricErrors({ period: minute, statistic: "Sum" }));
    alarm(
      `${id}Throttles`,
      fn.metricThrottles({ period: minute, statistic: "Sum" }),
    );
  }
  alarm(
    "GatewayErrors",
    gateway.metricServerError({ period: minute, statistic: "Sum" }),
  );
  alarm(
    "GenerationBacklog",
    generation.metricApproximateNumberOfMessagesVisible({ period: minute }),
    10,
  );
  alarm(
    "GenerationAge",
    generation.metricApproximateAgeOfOldestMessage({ period: minute }),
    900,
  );
  alarm(
    "DeadLetterVisible",
    deadLetter.metricApproximateNumberOfMessagesVisible({
      period: minute,
      statistic: "Maximum",
    }),
  );
  alarm(
    "DeadLetterAge",
    deadLetter.metricApproximateAgeOfOldestMessage({ period: minute }),
    900,
  );
  for (const metricName of [
    "TargetErrorCount",
    "InvocationDroppedCount",
    "InvocationThrottleCount",
  ]) {
    alarm(
      `Scheduler${metricName}`,
      new cw.Metric({
        namespace: "AWS/Scheduler",
        metricName,
        dimensionsMap: { ScheduleGroup: group },
        period: minute,
        statistic: "Sum",
      }),
    );
  }
  for (const metricName of [
    "JobDeadLettered",
    "DlqHandlerErrors",
    "ProviderAuthError",
    "TerminalFailures",
    "LedgerMismatch",
    ...(stage === "dev" || maintenanceActive
      ? ["DialogueProviderLimitBreach"]
      : []),
  ]) {
    alarm(
      metricName,
      new cw.Metric({
        namespace: "FilmAssets",
        metricName,
        dimensionsMap: { Environment: stage },
        period: minute,
        statistic: "Sum",
      }),
    );
  }
  // Voice design and audio generation events are structured Worker log lines, e.g.
  // console.log(JSON.stringify({ event: "voice_purge_failed", ... })).
  // A stage namespace keeps dev and prod apart without a log dimension.
  for (const [metricName, event, threshold, period] of [
    ["VoiceDesignCallFailed", "voice_design_call_failed", 3, 15],
    ["VoicePurgeFailed", "voice_purge_failed", 2, 60],
    ["VoiceKeepaliveFailed", "voice_keepalive_failed", 1, 15],
    // An untracked designed voice still holds a provider slot; the operator decides.
    ["VoiceOrphanFound", "voice_orphan_found", 1, 60],
    // Failed OpenRouter calls for Sound effects and Music.
    ["AudioGenerationCallFailed", "audio_generation_call_failed", 3, 15],
  ] as const) {
    const filter = new logs.MetricFilter(stack, `${metricName}Filter`, {
      logGroup: worker.logGroup,
      filterPattern: logs.FilterPattern.stringValue("$.event", "=", event),
      metricNamespace: `FilmAssets/${stage}`,
      metricName,
      metricValue: "1",
    });
    alarm(
      metricName,
      filter.metric({ period: Duration.minutes(period), statistic: "Sum" }),
      threshold,
    );
  }
  alarm(
    "MaintenanceMissing",
    new cw.Metric({
      namespace: "FilmAssets",
      metricName: "MaintenanceSucceeded",
      dimensionsMap: { Environment: stage },
      period: Duration.minutes(15),
      statistic: "Sum",
    }),
    1,
    true,
  );
  topic.addToResourcePolicy(
    new iam.PolicyStatement({
      principals: [new iam.ServicePrincipal("cloudwatch.amazonaws.com")],
      actions: ["sns:Publish"],
      resources: [topic.topicArn],
      conditions: {
        StringEquals: { "aws:SourceAccount": stack.account },
        ArnEquals: { "aws:SourceArn": alarmArns },
      },
    }),
  );
}
