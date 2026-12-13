/**
 * The Worker's voice_design entry points: run a delivered job, resolve a
 * dead-lettered one, and the scheduled maintenance (item job repair, then the
 * voice lifecycle). The environment (local mock or deployed) only chooses the
 * provider adapter and the store; see handlers/worker.handler.ts.
 */
import type { Pool } from "pg";
import { z } from "zod";
import type { VoiceProvider } from "../../integrations/gemini/voices.js";
import { maxPgBigint } from "../../modules/jobs/contracts.js";
import type { SendGeneration } from "../../modules/jobs/dispatch.js";
import { dispatchSettings } from "../../modules/jobs/dispatch-settings.js";
import { mockExecutionSettings } from "../../modules/jobs/mock-execution.js";
import { repairItemJobs } from "./dispatch.js";
import {
  executeVoiceDesignJob,
  resolveVoiceDesignDeadLetter,
} from "./execute.js";
import { maintainVoices } from "./maintenance.js";
import type { OpenVoiceStore } from "./store.js";

const configuration = z.object({
  // begin_item_job p_ceiling: 3 calls at the 50 000 micro-USD default hold fit.
  VOICE_DESIGN_MAX_MICRO_USD: z
    .string()
    .regex(/^[1-9][0-9]{0,18}$/)
    .refine((value) => BigInt(value) <= maxPgBigint)
    .default("1000000"),
  VOICE_MAINTENANCE_BATCH: z.coerce.number().int().min(1).max(25).default(5),
  VOICE_KEEPALIVE_LEASE_SECONDS: z.coerce
    .number()
    .int()
    .min(30)
    .max(900)
    .default(120),
});

export type VoiceWorkerSettings = {
  leaseSeconds: number;
  reconciliationMinutes: number;
  cooldownSeconds: number;
  ceilingMicroUsd: bigint;
  batch: number;
  keepAliveLeaseSeconds: number;
};

/** Settings from the environment, with safe defaults; throws when malformed. */
export function voiceWorkerSettings(
  env: NodeJS.ProcessEnv,
): VoiceWorkerSettings {
  const parsed = configuration.safeParse(env);
  if (!parsed.success) throw new Error("Invalid voice design configuration");
  const execution = mockExecutionSettings(env);
  return {
    leaseSeconds: execution.WORKER_LEASE_SECONDS,
    reconciliationMinutes: execution.TTS_RECONCILIATION_MINUTES,
    cooldownSeconds: dispatchSettings(env).DISPATCH_COOLDOWN_SECONDS,
    ceilingMicroUsd: BigInt(parsed.data.VOICE_DESIGN_MAX_MICRO_USD),
    batch: parsed.data.VOICE_MAINTENANCE_BATCH,
    keepAliveLeaseSeconds: parsed.data.VOICE_KEEPALIVE_LEASE_SECONDS,
  };
}

/**
 * "design": a new job may create voices. "maintain": reconciliation and the
 * voice lifecycle (list, get, delete, keep-alive), never a new design.
 */
export type VoiceProviderUse = "design" | "maintain";
export type OpenVoiceProvider = (
  provider: string,
  use: VoiceProviderUse,
) => Promise<VoiceProvider | undefined>;

export type VoiceDesignWorker = {
  run(
    pool: Pool,
    jobId: string,
    deadline?: number,
  ): Promise<{ status: string }>;
  deadLetter(pool: Pool, jobId: string): Promise<string>;
  maintain(
    pool: Pool,
    options: {
      send?: SendGeneration;
      deadline: number;
      recoveryOnly?: boolean;
    },
  ): Promise<object>;
};

export function voiceDesignWorker({
  openProvider,
  openStore,
  settings,
  now = Date.now,
}: {
  openProvider: OpenVoiceProvider;
  openStore: OpenVoiceStore;
  settings: () => VoiceWorkerSettings;
  now?: () => number;
}): VoiceDesignWorker {
  return {
    async run(pool, jobId, deadline) {
      const config = settings();
      const { rows } = await pool.query<{ status: string; provider: string }>(
        `SELECT status, billing_details->>'provider' AS provider FROM jobs
         WHERE id=$1 AND billing_details->>'schema_version'='3'`,
        [jobId],
      );
      const job = rows[0];
      if (!job || (job.status !== "ACCEPTED" && job.status !== "RECONCILING"))
        return { status: "skipped" };
      const provider = await openProvider(
        job.provider,
        job.status === "ACCEPTED" ? "design" : "maintain",
      );
      // The job stays as it is: its dispatch or resolution deadline closes it.
      if (!provider) return { status: "provider_disabled" };
      return executeVoiceDesignJob(pool, jobId, {
        provider,
        store: await openStore(),
        now,
        ...(deadline === undefined ? {} : { deadline }),
        settings: {
          leaseSeconds: config.leaseSeconds,
          ceilingMicroUsd: config.ceilingMicroUsd,
        },
      });
    },
    deadLetter: resolveVoiceDesignDeadLetter,
    async maintain(pool, { send, deadline, recoveryOnly }) {
      const config = settings();
      const jobs = await repairItemJobs(
        pool,
        send,
        {
          batch: config.batch,
          cooldown: config.cooldownSeconds,
          reconciliationMinutes: config.reconciliationMinutes,
          recoveryOnly,
        },
        deadline,
      );
      const voices = await maintainVoices(pool, {
        openProvider: (provider) => openProvider(provider, "maintain"),
        openStore,
        batch: config.batch,
        keepAliveLeaseSeconds: config.keepAliveLeaseSeconds,
        deadline,
        keepAlive: Boolean(send),
        now,
      });
      return { jobs, voices };
    },
  };
}
