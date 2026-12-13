import { z } from "zod";
import { createPool } from "../database/client.js";
import {
  localGenerationSender,
  sendDeployedGeneration,
} from "../integrations/aws/local-generation-queue.js";
import { repairAcceptedJobs } from "../modules/jobs/dispatch.js";
import {
  deployedOutputStore,
  localOutputStore,
} from "../integrations/aws/local-output-store.js";
import {
  deployedAudioRuntime,
  deployedDevPreview,
  deployedDialogueEnabled,
  deployedAudioServiceEnabled,
  deployedPool,
  deployedVoiceDesignEnabled,
  previewGemini,
  runtimeParameter,
} from "../integrations/aws/runtime-settings.js";
import {
  processMockOutput,
  recoverMockOutputs,
  type OpenOutputStore,
} from "../modules/jobs/mock-output.js";
import {
  checkWorkspaceInvariants,
  purgeWorkspaceStorage,
} from "../modules/jobs/verified-purge.js";
import {
  inspectStorageInventory,
  type OpenInventoryStore,
} from "../modules/jobs/storage-inventory.js";
import { dispatchSettings } from "../modules/jobs/dispatch-settings.js";
import {
  mockExecutionSettings,
  mockProvider,
  processMockGeneration,
  recoverMockExecutions,
  type MockProvider,
} from "../modules/jobs/mock-execution.js";
import { repairDialogueJobs } from "../modules/jobs/dialogue-dispatch.js";
import type { SendGeneration } from "../modules/jobs/dispatch.js";
import type { Pool } from "pg";
import { pruneExpiredDialogueCounts } from "../modules/pricing/token-counts.js";
import {
  geminiDialogueTimeoutMs,
  geminiDialogueTts,
  geminiTts,
} from "../integrations/gemini/tts.js";
import {
  dialogueExecutor,
  dialogueSubmissionCutoff,
  type DialogueProvider,
} from "../modules/jobs/dialogue-execution.js";
import { mockDialogueProvider } from "../modules/jobs/dialogue-mock-provider.js";
import {
  geminiVoiceProvider,
  type VoiceProvider,
} from "../integrations/gemini/voices.js";
import { mockVoiceProvider } from "../integrations/gemini/voices-mock.js";
import {
  openRouterAudioProvider,
  type AudioProvider,
} from "../integrations/openrouter/audio.js";
import { mockAudioProvider } from "../integrations/openrouter/audio-mock.js";
import {
  audioGenerationWorker,
  audioTiming,
  audioWorkerSettings,
  enabledAudioServices,
  type OpenAudioProvider,
} from "../services/audio-generation/worker.js";
import type { AudioService } from "../services/audio-generation/contract.js";
import { itemWorkers, type ItemWorker } from "../services/item-worker.js";
import {
  voiceDesignWorker,
  voiceWorkerSettings,
  type OpenVoiceProvider,
  type VoiceDesignWorker,
} from "../services/voice-design/worker.js";

const localSend = localGenerationSender("host");
let localPool: ReturnType<typeof createPool> | undefined;

const maintenance = z.strictObject({
  source: z.literal("film-assets.scheduler"),
  schema_version: z.literal(1),
  environment: z.enum(["dev", "prod"]),
});

const queueDelivery = z.object({
  Records: z.tuple([
    z.object({
      eventSource: z.literal("aws:sqs"),
      eventSourceARN: z.string().min(1),
    }),
  ]),
});

const generationMessage = z.strictObject({
  schema_version: z.literal(1),
  job_id: z.uuid(),
});

function jobId(body: unknown) {
  try {
    return generationMessage.parse(JSON.parse(z.string().max(200).parse(body)))
      .job_id;
  } catch {
    throw new Error("Invalid generation message");
  }
}

/** Headroom kept below the Lambda's remaining time for the last database writes. */
const voiceRunMarginMs = 10_000;
/** Without a Lambda context (local), the Worker's 240 s timeout (infra platform-stack). */
const workerTimeoutMs = 240_000;
/**
 * Voice design's run window, as when the Worker timeout was 150 s: its calls
 * must end inside its 180 s job lease. Only audio uses the longer Worker run.
 */
export const voiceDesignRunMs = 150_000 - voiceRunMarginMs;

/** The epoch ms by which a voice design run must return. */
function runDeadline(context: unknown) {
  const remaining =
    context &&
    typeof context === "object" &&
    "getRemainingTimeInMillis" in context &&
    typeof context.getRemainingTimeInMillis === "function"
      ? Number(context.getRemainingTimeInMillis())
      : workerTimeoutMs;
  return (
    Date.now() +
    (Number.isFinite(remaining) ? remaining : workerTimeoutMs) -
    voiceRunMarginMs
  );
}

function getLocalPool() {
  localPool ??= createPool(
    "postgres://film_runtime:film_runtime@127.0.0.1:55433/film_local",
    true,
  );
  return localPool;
}

function reportMetrics(environment: string, metrics: Record<string, number>) {
  console.log(
    JSON.stringify({
      _aws: {
        Timestamp: Date.now(),
        CloudWatchMetrics: [
          {
            Namespace: "FilmAssets",
            Dimensions: [["Environment"]],
            Metrics: Object.keys(metrics).map((Name) => ({
              Name,
              Unit: "Count",
            })),
          },
        ],
      },
      Environment: environment,
      ...metrics,
    }),
  );
}

export function createWorkerHandler(
  database: () =>
    | ReturnType<typeof getLocalPool>
    | ReturnType<typeof deployedPool>,
  artifacts?: OpenOutputStore,
  purgeStore?: OpenInventoryStore,
  openGemini: (
    id: string,
  ) => MockProvider | undefined | Promise<MockProvider | undefined> = (id) => {
    if (deployedDevPreview()) return previewGemini(id);
    const key = process.env.GEMINI_API_KEY;
    const ceiling = process.env.LOCAL_GEMINI_MAX_MICRO_USD;
    return key &&
      process.env.LOCAL_GEMINI_JOB_ID === id &&
      ceiling &&
      /^[1-9][0-9]{0,18}$/.test(ceiling)
      ? geminiTts(key, undefined, BigInt(ceiling))
      : undefined;
  },
  dialogue?: {
    run: (pool: Pool, jobId: string) => Promise<{ status: string }>;
    send?: SendGeneration;
  },
  // Per-item (schema 3) jobs: voice design, sfx and bgm (services/item-worker.ts).
  voiceDesign?: ItemWorker,
) {
  const requireDatabase = async () => {
    const pool = await database();
    if (!pool) throw new Error("Worker database unavailable");
    return pool;
  };
  async function isDialogueJob(pool: Pool, jobId: string) {
    return Boolean(
      (
        await pool.query(
          "SELECT 1 FROM jobs WHERE id=$1 AND billing_details->>'schema_version'='2' AND billing_details->>'provider'='gemini'",
          [jobId],
        )
      ).rowCount,
    );
  }
  async function isItemJob(pool: Pool, jobId: string) {
    return Boolean(
      (
        await pool.query(
          "SELECT 1 FROM jobs WHERE id=$1 AND billing_details->>'schema_version'='3'",
          [jobId],
        )
      ).rowCount,
    );
  }
  return async (event: unknown, context?: unknown) => {
    const environment = process.env.APP_ENV;
    const localMock =
      environment === "dev" &&
      process.env.PROVIDER_MODE === "mock" &&
      process.env.LIVE_GENERATION_ENABLED === "false" &&
      !process.env.AWS_LAMBDA_FUNCTION_NAME;
    const deployed = deployedAudioRuntime();
    const consumes =
      deployed ||
      (localMock && process.env.LOCAL_MOCK_WORKER_ENABLED === "true");
    const scheduled = maintenance.safeParse(event);
    if (scheduled.success && scheduled.data.environment === environment) {
      if (
        deployed ||
        (localMock && process.env.LOCAL_DISPATCH_MAINTENANCE === "true")
      ) {
        try {
          const config = dispatchSettings(process.env);
          const pool = await requireDatabase();
          const execution = mockExecutionSettings(process.env);
          // Individual storage calls retain their own short timeout. Leave
          // headroom beneath the Worker limit for the last in-flight operation.
          const deadline = Date.now() + 115_000;
          const output =
            artifacts &&
            (await recoverMockOutputs(
              pool,
              artifacts,
              execution.WORKER_LEASE_SECONDS,
              config.DISPATCH_MAINTENANCE_BATCH,
              deadline,
            ));
          const recovery =
            Date.now() < deadline &&
            (await recoverMockExecutions(
              pool,
              execution.TTS_RECONCILIATION_MINUTES,
              config.DISPATCH_MAINTENANCE_BATCH,
              deadline,
            ));
          // A pause still allows expiry, reconciliation and cleanup.
          const dispatchEnabled = deployed
            ? await runtimeParameter("config/live-generation-enabled").then(
                (flag) => flag === "true",
                () => false,
              )
            : config.LOCAL_DISPATCH_ENABLED === "true";
          const repairSend = dispatchEnabled
            ? deployed
              ? sendDeployedGeneration
              : localSend
            : undefined;
          const result =
            Date.now() < deadline
              ? await repairAcceptedJobs(
                  pool,
                  repairSend,
                  config.DISPATCH_COOLDOWN_SECONDS,
                  config.DISPATCH_MAINTENANCE_BATCH,
                  deadline,
                )
              : {};
          const dialogueDispatchEnabled =
            dialogue && process.env.APP_ENV === "prod" && deployed
              ? await runtimeParameter("config/gemini-dialogue-enabled").then(
                  (flag) => flag === "true",
                  () => false,
                )
              : dispatchEnabled;
          const dialogueRecovery =
            dialogue && Date.now() < deadline
              ? await repairDialogueJobs(
                  pool,
                  deployed || dispatchEnabled ? dialogue.send : undefined,
                  {
                    batch: config.DISPATCH_MAINTENANCE_BATCH,
                    cooldown: config.DISPATCH_COOLDOWN_SECONDS,
                    reconciliationMinutes: execution.TTS_RECONCILIATION_MINUTES,
                    ...(deployed && !dialogueDispatchEnabled
                      ? { outputOnly: true }
                      : {}),
                  },
                  deadline,
                )
              : undefined;
          // Per-item (voice_design) jobs and the voice lifecycle get a bounded
          // share of the run, so the steps below still have time.
          const voice =
            voiceDesign && Date.now() < deadline
              ? await voiceDesign
                  .maintain(pool, {
                    send: deployed ? sendDeployedGeneration : repairSend,
                    recoveryOnly:
                      deployed &&
                      !(await deployedVoiceDesignEnabled().catch(() => false)),
                    deadline: Math.min(deadline, Date.now() + 60_000),
                  })
                  .catch(() => ({ error: true }))
              : undefined;
          const purge =
            purgeStore &&
            Date.now() < deadline &&
            (await purgeWorkspaceStorage(
              pool,
              purgeStore,
              config.DISPATCH_MAINTENANCE_BATCH,
              deadline,
            ));
          const inventory =
            purgeStore &&
            Date.now() < deadline &&
            (await inspectStorageInventory(
              pool,
              purgeStore,
              config.DISPATCH_MAINTENANCE_BATCH,
              deadline,
            ));
          const invariants =
            purgeStore &&
            Date.now() < deadline &&
            (await checkWorkspaceInvariants(pool));
          if (Date.now() < deadline)
            await pruneExpiredDialogueCounts(pool, deadline);
          const summary = {
            ...result,
            recovery,
            output,
            purge,
            inventory,
            invariants,
            ...(dialogueRecovery ? { dialogue: dialogueRecovery } : {}),
            ...(voice ? { voice } : {}),
          };
          console.log(
            JSON.stringify({ event: "dispatch_maintenance", ...summary }),
          );
          if (deployed)
            reportMetrics(environment ?? "dev", {
              MaintenanceSucceeded: 1,
              ...(invariants
                ? {
                    LedgerMismatch:
                      invariants.wallet_mismatches +
                      invariants.budget_mismatches,
                    UnknownAttempts: invariants.unknown_attempts,
                  }
                : {}),
            });
          return { status: "dispatch_maintenance", ...summary };
        } catch {
          throw new Error("Worker maintenance failed");
        }
      }
      console.log(
        JSON.stringify({ event: "maintenance_wiring_smoke", environment }),
      );
      return { status: "wiring_only" };
    }

    const delivery = queueDelivery.safeParse(event);
    if (delivery.success) {
      const [{ eventSourceARN }] = delivery.data.Records;
      // Read the body only when a handler consumes the message.
      const body = () =>
        (event as { Records: [{ body?: unknown }] }).Records[0].body;
      if (eventSourceARN === process.env.SQS_DLQ_ARN) {
        if (consumes) {
          let id: string | null;
          try {
            id = jobId(body());
          } catch {
            id = null;
          }
          let failed = true;
          try {
            const pool = await requireDatabase();
            if (voiceDesign && id && (await isItemJob(pool, id))) {
              const disposition = await voiceDesign.deadLetter(pool, id);
              failed = false;
              return { status: disposition };
            }
            const isDialogue =
              dialogue && id && (await isDialogueJob(pool, id));
            const { disposition } = (
              isDialogue
                ? await pool.query<{ disposition: string }>(
                    "SELECT resolve_dialogue_dead_letter($1) AS disposition",
                    [id],
                  )
                : await pool.query<{ disposition: string }>(
                    "SELECT resolve_mock_dead_letter($1) AS disposition",
                    [id],
                  )
            ).rows[0];
            failed = false;
            return { status: disposition };
          } catch {
            throw new Error("Local dead-letter resolution failed");
          } finally {
            reportMetrics(environment ?? "unknown", {
              JobDeadLettered: 1,
              DlqHandlerErrors: failed ? 1 : 0,
            });
          }
        }
        reportMetrics(environment ?? "unknown", {
          JobDeadLettered: 1,
          DlqHandlerErrors: 1,
        });
        throw new Error("Dead-letter handling is disabled");
      }
      if (eventSourceARN === process.env.SQS_GENERATION_ARN) {
        if (consumes) {
          const id = jobId(body());
          try {
            const pool = await requireDatabase();
            if (voiceDesign && (await isItemJob(pool, id)))
              return await voiceDesign.run(pool, id, runDeadline(context));
            if (dialogue && (await isDialogueJob(pool, id)))
              return await dialogue.run(pool, id);
            const config = mockExecutionSettings(process.env);
            const { rows } = await pool.query<{ provider: string }>(
              "SELECT billing_details->>'provider' AS provider FROM jobs WHERE id=$1 AND status='ACCEPTED'",
              [id],
            );
            const provider = rows[0]?.provider;
            if (!provider) return { status: "skipped" };
            const generate =
              provider === "gemini" ? await openGemini(id) : mockProvider;
            if (!generate) return { status: "provider_disabled" };
            const status = await processMockGeneration(
              pool,
              id,
              generate,
              config,
              artifacts &&
                (async (job, attempt, wav) => {
                  await processMockOutput(
                    pool,
                    artifacts,
                    job,
                    config.WORKER_LEASE_SECONDS,
                    attempt,
                    wav,
                  );
                }),
              (job, reason) => {
                if (reason === "credential_error")
                  reportMetrics(environment ?? "unknown", {
                    ProviderAuthError: 1,
                  });
                console.log(
                  JSON.stringify({
                    event: "generation_provider_pause_incident",
                    job_id: job,
                  }),
                );
              },
            );
            if (status === "provider_throttled")
              reportMetrics(environment ?? "unknown", {
                ProviderThrottled: 1,
                TerminalFailures: 1,
              });
            return { status };
          } catch {
            throw new Error(
              deployed
                ? "Deployed generation failed"
                : "Local mock generation failed",
            );
          }
        }
        throw new Error("Generation handling is disabled");
      }
    }

    throw new Error("Unsupported worker event");
  };
}

/**
 * The local dialogue provider: the network-free mock unless the developer
 * opted in with LOCAL_DIALOGUE_PROVIDER=gemini and supplied GEMINI_API_KEY.
 */
export function localDialogueProvider(
  env: NodeJS.ProcessEnv,
  gemini: (key: string) => DialogueProvider = geminiDialogueTts,
): DialogueProvider {
  const key = env.GEMINI_API_KEY;
  return env.LOCAL_DIALOGUE_PROVIDER === "gemini" && key
    ? gemini(key)
    : mockDialogueProvider;
}

export function localMockDialogue(
  env: NodeJS.ProcessEnv = process.env,
  gemini?: (key: string) => DialogueProvider,
) {
  const ceiling = env.LOCAL_DIALOGUE_MAX_MICRO_USD ?? "5000000";
  if (
    deployedDevPreview(env) ||
    env.AWS_LAMBDA_FUNCTION_NAME ||
    env.APP_ENV !== "dev" ||
    env.PROVIDER_MODE !== "mock" ||
    env.LIVE_GENERATION_ENABLED !== "false" ||
    env.LOCAL_DIALOGUE_WORKER_ENABLED !== "true" ||
    !/^[1-9][0-9]{0,18}$/.test(ceiling)
  )
    return undefined;
  const provider = localDialogueProvider(env, gemini);
  return {
    run: (pool: Pool, id: string) => {
      const execution = mockExecutionSettings(env);
      return dialogueExecutor({
        provider,
        openStore: localOutputStore,
        send: localSend,
        settings: {
          leaseSeconds: execution.WORKER_LEASE_SECONDS,
          reconciliationMinutes: execution.TTS_RECONCILIATION_MINUTES,
          cooldownSeconds: dispatchSettings(env).DISPATCH_COOLDOWN_SECONDS,
          ceilingMicroUsd: BigInt(ceiling),
        },
      })(pool, id);
    },
    send: localSend,
  };
}

/** One in-memory mock per process, so recovery, delete and keep-alive see its voices. */
let sharedMockVoices: VoiceProvider | undefined;
const mockVoices = () => (sharedMockVoices ??= mockVoiceProvider());

/**
 * The local voice provider: the network-free mock unless the developer opted
 * in with LOCAL_VOICE_DESIGN_PROVIDER=gemini and supplied GEMINI_API_KEY.
 * A "mock" job always uses the mock.
 */
export function localVoiceProvider(
  env: NodeJS.ProcessEnv,
  gemini: (key: string) => VoiceProvider = (apiKey) =>
    geminiVoiceProvider({ apiKey }),
): OpenVoiceProvider {
  let real: VoiceProvider | undefined;
  return async (provider) => {
    const key = env.GEMINI_API_KEY;
    if (
      provider === "gemini" &&
      env.LOCAL_VOICE_DESIGN_PROVIDER === "gemini" &&
      key
    )
      return (real ??= gemini(key));
    return mockVoices();
  };
}

/**
 * Voice design in the local mock stack: the mock Worker's switches plus the
 * LOCAL_VOICE_DESIGN_WORKER_ENABLED opt-in (as LOCAL_DIALOGUE_WORKER_ENABLED).
 */
export function localMockVoiceDesign(
  env: NodeJS.ProcessEnv = process.env,
  gemini?: (key: string) => VoiceProvider,
) {
  if (
    deployedDevPreview(env) ||
    env.AWS_LAMBDA_FUNCTION_NAME ||
    env.APP_ENV !== "dev" ||
    env.PROVIDER_MODE !== "mock" ||
    env.LIVE_GENERATION_ENABLED !== "false" ||
    env.LOCAL_VOICE_DESIGN_WORKER_ENABLED !== "true"
  )
    return undefined;
  return voiceDesignWorker({
    openProvider: localVoiceProvider(env, gemini),
    openStore: localOutputStore,
    settings: () => voiceWorkerSettings(env),
  });
}

/**
 * Deployed: the Gemini adapter with the stored key. A new design also needs
 * the voice-design flag; reconciliation and maintenance (list, get, delete,
 * keep-alive) need only the key. A "mock" voice uses the in-memory mock.
 */
export function deployedVoiceProvider(
  read: typeof runtimeParameter = runtimeParameter,
  enabled: () => Promise<boolean> = () => deployedVoiceDesignEnabled(read),
  gemini: (key: string) => VoiceProvider = (apiKey) =>
    geminiVoiceProvider({ apiKey }),
): OpenVoiceProvider {
  return async (provider, use) => {
    if (provider === "mock") return mockVoices();
    if (provider !== "gemini") return undefined;
    if (use === "design" && !(await enabled().catch(() => false)))
      return undefined;
    const key = await read("secrets/gemini-api-key").catch(() => undefined);
    return key?.trim() ? gemini(key) : undefined;
  };
}

/**
 * The deployed Worker routes voice_design jobs only with
 * VOICE_DESIGN_WORKER_ENABLED=true in its environment; new designs also need
 * the config/voice-design-enabled flag (deployedVoiceProvider).
 */
export function deployedVoiceDesign(env: NodeJS.ProcessEnv = process.env) {
  if (env.VOICE_DESIGN_WORKER_ENABLED !== "true") return undefined;
  return voiceDesignWorker({
    openProvider: deployedVoiceProvider(),
    openStore: deployedOutputStore,
    settings: () => voiceWorkerSettings(env),
  });
}

const dialogueJobCeiling = 10_000_000n;

function deployedDialogue() {
  return {
    run: async (pool: Pool, id: string) => {
      const {
        rows: [job],
      } = await pool.query<{ org_id: string }>(
        "SELECT org_id FROM jobs WHERE id=$1",
        [id],
      );
      const allowed = job
        ? await deployedDialogueEnabled(job.org_id).catch(() => false)
        : false;
      const execution = mockExecutionSettings(process.env);
      return dialogueExecutor({
        provider: {
          openForSubmission: async (identity) => {
            const key = await runtimeParameter("secrets/gemini-api-key");
            if (!job || !(await deployedDialogueEnabled(job.org_id))) return;
            if (!key?.trim()) return async () => ({ kind: "credential_error" });
            // Read the current fence after the SSM calls. A priced request
            // must have room for its entire timeout before any cutoff.
            const cutoff = await dialogueSubmissionCutoff(pool, identity);
            if (!cutoff || Date.now() + geminiDialogueTimeoutMs >= cutoff)
              return undefined;
            return geminiDialogueTts(
              key,
              undefined,
              geminiDialogueTimeoutMs,
              (diagnostic) => {
                console.log(
                  JSON.stringify({
                    event: "tts_provider_http_error",
                    job_id: id,
                    attempt_id: identity[1],
                    ordinal: identity[3],
                    ...diagnostic,
                  }),
                );
              },
            );
          },
        },
        openStore: deployedOutputStore,
        send: sendDeployedGeneration,
        settings: {
          leaseSeconds: execution.WORKER_LEASE_SECONDS,
          reconciliationMinutes: execution.TTS_RECONCILIATION_MINUTES,
          cooldownSeconds: dispatchSettings(process.env)
            .DISPATCH_COOLDOWN_SECONDS,
          ceilingMicroUsd: dialogueJobCeiling,
          requireFullOutputExposure: true,
        },
        onProviderIncident: (incident) =>
          reportMetrics(
            process.env.APP_ENV ?? "unknown",
            incident === "credential_error"
              ? { ProviderAuthError: 1 }
              : { DialogueProviderLimitBreach: 1, TerminalFailures: 1 },
          ),
      })(pool, id, allowed);
    },
    send: sendDeployedGeneration,
  };
}

/** Voice design as an item worker: it runs voice_design jobs only. */
export function voiceDesignItems(
  worker: VoiceDesignWorker | undefined,
): ItemWorker | undefined {
  return (
    worker && {
      services: ["voice_design"],
      maxRunMs: voiceDesignRunMs,
      ...worker,
    }
  );
}

/**
 * The local audio provider: the network-free mock unless the developer opted
 * in with LOCAL_AUDIO_PROVIDER=openrouter and supplied OPENROUTER_API_KEY.
 */
export function localAudioProvider(
  env: NodeJS.ProcessEnv,
  openRouter: (key: string, timeoutMs: number) => AudioProvider = (
    apiKey,
    timeoutMs,
  ) =>
    openRouterAudioProvider({
      apiKey,
      timeoutMs,
      defaultFormat: { sampleRate: 24_000, channels: 1 },
    }),
): OpenAudioProvider {
  let mock: AudioProvider | undefined;
  return async (_service, settings) => {
    const key = env.OPENROUTER_API_KEY?.trim();
    if (env.LOCAL_AUDIO_PROVIDER === "openrouter" && key)
      return openRouter(key, audioTiming(settings, _service).timeoutMs);
    return (mock ??= mockAudioProvider({
      format: { sampleRate: settings.sampleRate, channels: settings.channels },
    }));
  };
}

/**
 * SFX and Music in the local mock stack: the mock Worker's switches plus the
 * LOCAL_SFX_WORKER_ENABLED / LOCAL_BGM_WORKER_ENABLED opt-ins.
 */
export function localAudioGeneration(
  env: NodeJS.ProcessEnv = process.env,
  openRouter?: (key: string, timeoutMs: number) => AudioProvider,
) {
  const services = enabledAudioServices({
    sfx: env.LOCAL_SFX_WORKER_ENABLED === "true",
    bgm: env.LOCAL_BGM_WORKER_ENABLED === "true",
  });
  if (
    deployedDevPreview(env) ||
    env.AWS_LAMBDA_FUNCTION_NAME ||
    env.APP_ENV !== "dev" ||
    env.PROVIDER_MODE !== "mock" ||
    env.LIVE_GENERATION_ENABLED !== "false" ||
    !services.length
  )
    return undefined;
  return audioGenerationWorker({
    services,
    openProvider: localAudioProvider(env, openRouter),
    openStore: localOutputStore,
    settings: () => audioWorkerSettings(env),
  });
}

/**
 * Deployed: the OpenRouter adapter with the stored key, for a new call only
 * while the service's config flag is on. Reconciliation needs neither.
 */
export function deployedAudioProvider(
  read: typeof runtimeParameter = runtimeParameter,
  enabled: (service: AudioService) => Promise<boolean> = (service) =>
    deployedAudioServiceEnabled(service, read),
  openRouter: (
    key: string,
    timeoutMs: number,
    format: { sampleRate: number; channels: 1 | 2 },
  ) => AudioProvider = (apiKey, timeoutMs, defaultFormat) =>
    openRouterAudioProvider({ apiKey, timeoutMs, defaultFormat }),
): OpenAudioProvider {
  return async (service, settings) => {
    if (!(await enabled(service).catch(() => false))) return undefined;
    const key = await read("secrets/openrouter-api-key").catch(() => undefined);
    return key?.trim()
      ? openRouter(key.trim(), audioTiming(settings, service).timeoutMs, {
          sampleRate: settings.sampleRate,
          channels: settings.channels,
        })
      : undefined;
  };
}

/**
 * The deployed Worker runs sfx and bgm jobs only with SFX_WORKER_ENABLED /
 * BGM_WORKER_ENABLED=true in its environment; a new call also needs the
 * config/sfx-enabled or config/bgm-enabled flag (deployedAudioProvider).
 */
export function deployedAudioGeneration(env: NodeJS.ProcessEnv = process.env) {
  const services = enabledAudioServices({
    sfx: env.SFX_WORKER_ENABLED === "true",
    bgm: env.BGM_WORKER_ENABLED === "true",
  });
  if (!services.length) return undefined;
  return audioGenerationWorker({
    services,
    openProvider: deployedAudioProvider(),
    openStore: deployedOutputStore,
    settings: () => audioWorkerSettings(env),
  });
}

export const handler = createWorkerHandler(
  () => (deployedAudioRuntime() ? deployedPool() : getLocalPool()),
  () => (deployedAudioRuntime() ? deployedOutputStore() : localOutputStore()),
  () => (deployedAudioRuntime() ? deployedOutputStore() : localOutputStore()),
  undefined,
  deployedAudioRuntime() ? deployedDialogue() : localMockDialogue(),
  itemWorkers(
    voiceDesignItems(
      deployedAudioRuntime() ? deployedVoiceDesign() : localMockVoiceDesign(),
    ),
    deployedAudioRuntime() ? deployedAudioGeneration() : localAudioGeneration(),
  ),
);
