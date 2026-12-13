/**
 * The Worker's sfx and bgm entry points: run a delivered job, resolve a
 * dead-lettered one, and repair item jobs. The environment (local or
 * deployed) chooses the provider adapter, the store and which services run;
 * see handlers/worker.handler.ts.
 */
import { z } from "zod";
import type { AudioProvider } from "../../integrations/openrouter/audio.js";
import { maxPgBigint } from "../../modules/jobs/contracts.js";
import type { SendGeneration } from "../../modules/jobs/dispatch.js";
import { dispatchSettings } from "../../modules/jobs/dispatch-settings.js";
import { mockExecutionSettings } from "../../modules/jobs/mock-execution.js";
import type { OutputStore } from "../../modules/jobs/mock-output.js";
import { repairItemJobs } from "../voice-design/dispatch.js";
import type { ItemWorker } from "../item-worker.js";
import { audioServices, type AudioService } from "./contract.js";
import { executeAudioJob } from "./execute.js";

const configuration = z.object({
  // begin_item_job p_ceiling, above one call's hold (the held length's expected
  // cost at $0.16/min: 80 000 micro-USD for 30 s, up to 960 000 for the
  // longest Music hold, 6 minutes).
  AUDIO_GENERATION_MAX_MICRO_USD: z
    .string()
    .regex(/^[1-9][0-9]{0,18}$/)
    .refine((value) => BigInt(value) <= maxPgBigint)
    .default("1000000"),
  // One Sound effects call (they finish in seconds).
  OPENROUTER_AUDIO_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(5_000)
    .max(129_999)
    .default(110_000),
  // One Music call: a minute of music has taken 35-86 s to generate. At most
  // 200 s: with the 15 s kept after it and the 10 s run margin, a longer call
  // would leave no time in the 240 s Worker to start, so every Music job would
  // be deferred until its dispatch deadline refunded it.
  OPENROUTER_MUSIC_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(5_000)
    .max(200_000)
    .default(180_000),
  // The audio job lease. It must outlast the whole Worker run (the Lambda
  // timeout, 240 s), so recovery never takes a job whose call is still running.
  AUDIO_LEASE_SECONDS: z.coerce.number().int().min(241).max(900).default(300),
  OPENROUTER_PCM_SAMPLE_RATE: z.coerce
    .number()
    .int()
    .min(8_000)
    .max(192_000)
    .default(24_000),
  OPENROUTER_PCM_CHANNELS: z.coerce
    .number()
    .int()
    .pipe(z.union([z.literal(1), z.literal(2)]))
    .default(1),
  AUDIO_REPAIR_BATCH: z.coerce.number().int().min(1).max(25).default(5),
});

/** Kept after the call for the cost lookup, the upload and the settlement. */
const afterCallMs = 15_000;

export type AudioWorkerSettings = {
  leaseSeconds: number;
  reconciliationMinutes: number;
  cooldownSeconds: number;
  ceilingMicroUsd: bigint;
  /** One Sound effects call. */
  timeoutMs: number;
  /** A Sound effects run: the call, the cost lookup and the upload (timeout + 15 s). */
  callReserveMs: number;
  /** One Music call. */
  musicTimeoutMs: number;
  /** A Music run: the call, the cost lookup and the upload (timeout + 15 s). */
  musicCallReserveMs: number;
  sampleRate: number;
  channels: 1 | 2;
  batch: number;
};

/** Settings from the environment, with safe defaults; throws when malformed. */
export function audioWorkerSettings(
  env: NodeJS.ProcessEnv,
): AudioWorkerSettings {
  const parsed = configuration.safeParse(env);
  if (!parsed.success)
    throw new Error("Invalid audio generation configuration");
  const execution = mockExecutionSettings(env);
  const data = parsed.data;
  if (data.AUDIO_LEASE_SECONDS > execution.TTS_RECONCILIATION_MINUTES * 60)
    throw new Error(
      "The audio lease must end within the reconciliation window",
    );
  return {
    leaseSeconds: data.AUDIO_LEASE_SECONDS,
    reconciliationMinutes: execution.TTS_RECONCILIATION_MINUTES,
    cooldownSeconds: dispatchSettings(env).DISPATCH_COOLDOWN_SECONDS,
    ceilingMicroUsd: BigInt(parsed.data.AUDIO_GENERATION_MAX_MICRO_USD),
    timeoutMs: data.OPENROUTER_AUDIO_TIMEOUT_MS,
    callReserveMs: data.OPENROUTER_AUDIO_TIMEOUT_MS + afterCallMs,
    musicTimeoutMs: data.OPENROUTER_MUSIC_TIMEOUT_MS,
    musicCallReserveMs: data.OPENROUTER_MUSIC_TIMEOUT_MS + afterCallMs,
    sampleRate: parsed.data.OPENROUTER_PCM_SAMPLE_RATE,
    channels: parsed.data.OPENROUTER_PCM_CHANNELS,
    batch: parsed.data.AUDIO_REPAIR_BATCH,
  };
}

/**
 * The adapter for a NEW call of `service`, or undefined when none may be made
 * (flag off, no key). Reconciliation makes no provider call.
 */
export type OpenAudioProvider = (
  service: AudioService,
  settings: AudioWorkerSettings,
) => Promise<AudioProvider | undefined>;

/** One call's timeout and the time a run keeps for it, by service. */
export function audioTiming(
  settings: AudioWorkerSettings,
  service: AudioService,
) {
  return service === "bgm"
    ? {
        timeoutMs: settings.musicTimeoutMs,
        callReserveMs: settings.musicCallReserveMs,
      }
    : { timeoutMs: settings.timeoutMs, callReserveMs: settings.callReserveMs };
}

/** Services from comma-free env flags: which of sfx and bgm this Worker runs. */
export function enabledAudioServices(flags: Record<AudioService, boolean>) {
  return audioServices.filter((service) => flags[service]);
}

export function audioGenerationWorker({
  services,
  openProvider,
  openStore,
  settings,
  now = Date.now,
}: {
  services: readonly AudioService[];
  openProvider: OpenAudioProvider;
  openStore: () => Promise<OutputStore>;
  settings: () => AudioWorkerSettings;
  now?: () => number;
}): ItemWorker {
  return {
    services,
    async run(pool, jobId, deadline) {
      const config = settings();
      const { rows } = await pool.query<{ status: string; service: string }>(
        `SELECT status, service FROM jobs
         WHERE id=$1 AND billing_details->>'schema_version'='3'`,
        [jobId],
      );
      const job = rows[0];
      const service = services.find((name) => name === job?.service);
      if (!job || !service) return { status: "skipped" };
      if (job.status !== "ACCEPTED" && job.status !== "RECONCILING")
        return { status: "skipped" };
      const provider =
        job.status === "ACCEPTED"
          ? await openProvider(service, config).catch(() => undefined)
          : undefined;
      return executeAudioJob(pool, jobId, {
        provider,
        store: await openStore(),
        now,
        ...(deadline === undefined ? {} : { deadline }),
        settings: {
          leaseSeconds: config.leaseSeconds,
          ceilingMicroUsd: config.ceilingMicroUsd,
          // A run starts a call only with this much time left; otherwise the
          // job stays ACCEPTED for redelivery (or its deadline refunds it).
          callReserveMs: audioTiming(config, service).callReserveMs,
        },
      });
    },
    async deadLetter(pool, jobId) {
      const { disposition } = (
        await pool.query<{ disposition: string }>(
          "SELECT resolve_item_dead_letter($1) AS disposition",
          [jobId],
        )
      ).rows[0];
      return disposition;
    },
    async maintain(pool, { send, deadline, recoveryOnly }) {
      const config = settings();
      const jobs = await repairItemJobs(
        pool,
        send as SendGeneration | undefined,
        {
          batch: config.batch,
          cooldown: config.cooldownSeconds,
          reconciliationMinutes: config.reconciliationMinutes,
          // When this worker runs item repair, voice design's pause still holds.
          recoveryOnly,
        },
        deadline,
      );
      return { jobs };
    },
  };
}
