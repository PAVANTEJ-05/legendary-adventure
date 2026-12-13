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
  OPENROUTER_AUDIO_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(5_000)
    .max(129_999)
    .default(110_000),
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

export type AudioWorkerSettings = {
  leaseSeconds: number;
  reconciliationMinutes: number;
  cooldownSeconds: number;
  ceilingMicroUsd: bigint;
  timeoutMs: number;
  /** The call, the cost lookup and the upload: the timeout plus 15 s. */
  callReserveMs: number;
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
  return {
    leaseSeconds: execution.WORKER_LEASE_SECONDS,
    reconciliationMinutes: execution.TTS_RECONCILIATION_MINUTES,
    cooldownSeconds: dispatchSettings(env).DISPATCH_COOLDOWN_SECONDS,
    ceilingMicroUsd: BigInt(parsed.data.AUDIO_GENERATION_MAX_MICRO_USD),
    timeoutMs: parsed.data.OPENROUTER_AUDIO_TIMEOUT_MS,
    callReserveMs: parsed.data.OPENROUTER_AUDIO_TIMEOUT_MS + 15_000,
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
          callReserveMs: config.callReserveMs,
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
    async maintain(pool, { send, deadline }) {
      const config = settings();
      const jobs = await repairItemJobs(
        pool,
        send as SendGeneration | undefined,
        {
          batch: config.batch,
          cooldown: config.cooldownSeconds,
          reconciliationMinutes: config.reconciliationMinutes,
        },
        deadline,
      );
      return { jobs };
    },
  };
}
