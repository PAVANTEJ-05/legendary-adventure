/**
 * The sfx and bgm executor (docs/plans/phase-8-sfx-music.md, "Backend").
 *
 * An ACCEPTED job: begin_item_job (one call, its budget hold on
 * provider_budgets), begin_item_call, then one Seed Audio request. The PCM is
 * cut to the held length, wrapped as WAV, stored at the attempt's
 * original.wav and read back. Only then is the call recorded as succeeded
 * with OpenRouter's cost (record_item_call_cost), the clip recorded
 * (record_item_asset) and the job settled: the measured length is charged,
 * capped at the hold.
 *
 * A call is never repeated: there is no idempotency key, so an ambiguous
 * outcome is recorded as UNKNOWN and keeps its budget exposure; the job then
 * refunds at its resolution deadline. A clip that came back but could not be
 * used or stored is recorded as failed with its cost (not charged).
 *
 * A RECONCILING job (its lease was lost): a call left SUBMITTED becomes
 * UNKNOWN; a succeeded call whose clip is stored but not recorded is
 * recorded from the stored object. No provider call is made.
 */
import type { Pool } from "pg";
import { z } from "zod";
import type {
  AudioProvider,
  GenerateAudioOutcome,
  PcmFormat,
} from "../../integrations/openrouter/audio.js";
import {
  durationMs,
  framesIn,
  inspectPcmWav,
  pcmToWav,
} from "../../modules/audio/pcm-wav.js";
import type { OutputStore } from "../../modules/jobs/mock-output.js";
import { providerPrompt, type AudioService } from "./contract.js";

export type AudioExecutionSettings = {
  /** Job lease per begin_item_job / begin_item_call, 151..900 s. */
  leaseSeconds: number;
  /** begin_item_job p_ceiling: the largest budget hold of one job. */
  ceilingMicroUsd: bigint;
  /** Time the provider call, cost lookup and upload may take; no call starts with less left. */
  callReserveMs: number;
  /** Waits between generation cost lookups (OpenRouter may not have it yet). */
  costLookupDelaysMs?: readonly number[];
};

export type AudioExecutionDeps = {
  /** Undefined: no new call may be made (flag off, no key); recovery still runs. */
  provider: AudioProvider | undefined;
  store: OutputStore;
  settings: AudioExecutionSettings;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Epoch ms by which the run must have returned (the Worker's remaining time). */
  deadline?: number;
  log?: (event: Record<string, unknown>) => void;
};

const billing = z.object({
  provider: z.literal("openrouter"),
  model: z.string().min(1),
  items: z.literal(1),
  max_output_ms: z.number().int().min(1000).max(360_000),
  /** The longest clip kept (the provider's maximum); older jobs: 6 minutes. */
  provider_max_output_ms: z
    .number()
    .int()
    .min(1000)
    .max(360_000)
    .default(360_000),
  rates: z
    .object({
      provider_micro_usd_per_minute: z.string().regex(/^[0-9]{1,12}$/),
    })
    .optional(),
});
const claim = z.object({
  attempt_id: z.uuid(),
  token: z.uuid(),
  org_id: z.uuid(),
  service: z.enum(["sfx", "bgm"]),
  input: z.object({
    prompt: z.string().min(1),
    duration_seconds: z.number().int().min(1).max(360).optional(),
  }),
  billing,
});
const reconciliation = claim.extend({
  calls: z
    .array(
      z.object({
        ordinal: z.number().int().min(0).max(99),
        state: z.enum([
          "PLANNED",
          "SUBMITTED",
          "SUCCEEDED",
          "FAILED",
          "UNKNOWN",
        ]),
        provider_ref: z.string().nullable(),
        has_output: z.boolean(),
      }),
    )
    .nullable(),
});
type Claim = z.infer<typeof claim>;

/** Seed Audio's published price with OpenRouter's 5.5% fee, per minute. */
const fallbackMicroUsdPerMinute = 160_000n;
const maxRecordedMicroUsd = 100_000_000n;
/**
 * Waits before each generation cost lookup: OpenRouter had not recorded a
 * generation 1.5 s after its response (2026-12-13), so ask at 3 s and 6 s.
 */
const defaultCostLookupDelaysMs = [3000, 3000];
/** Time one lookup (its 10 s timeout) and recording the call may take. */
const costLookupReserveMs = 15_000;
/** The largest WAV an attempt may store: 6 min of 48 kHz stereo plus slack. */
const maxStoredWavBytes = 44 + 360 * 48_000 * 2 * 2 + 1024;

export const audioOriginalKey = (org: string, job: string, attempt: string) =>
  `org/${org}/jobs/${job}/attempts/${attempt}/original.wav`;

type Context = {
  pool: Pool;
  jobId: string;
  claim: Claim;
  store: OutputStore;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  log: (event: Record<string, unknown>) => void;
  /** Epoch ms by which the run must have returned, if bounded. */
  deadline?: number;
};

const defaultLog = (event: Record<string, unknown>) =>
  console.log(JSON.stringify(event));

async function recordCall(
  ctx: Context,
  result: "succeeded" | "failed" | "unknown" | "credential_error",
  options: {
    ref?: string;
    costMicroUsd?: bigint;
    usage?: Record<string, unknown>;
    errorCode?: string;
  } = {},
) {
  const cost =
    options.costMicroUsd === undefined
      ? null
      : (options.costMicroUsd > maxRecordedMicroUsd
          ? maxRecordedMicroUsd
          : options.costMicroUsd
        ).toString();
  const { status } = (
    await ctx.pool.query<{ status: string }>(
      "SELECT record_item_call_cost($1,$2,$3,0,$4,$5,$6,$7,$8) AS status",
      [
        ctx.jobId,
        ctx.claim.attempt_id,
        ctx.claim.token,
        result,
        options.ref ?? null,
        cost,
        options.usage ? JSON.stringify(options.usage) : null,
        options.errorCode ?? null,
      ],
    )
  ).rows[0];
  return status;
}

function failed(
  ctx: Context,
  outcome: string,
  extra: Record<string, unknown> = {},
) {
  // The infra alarm counts this event (monitoring.ts AudioGenerationCallFailed).
  ctx.log({
    event: "audio_generation_call_failed",
    service: ctx.claim.service,
    job_id: ctx.jobId,
    attempt_id: ctx.claim.attempt_id,
    outcome,
    ...extra,
  });
}

/**
 * OpenRouter's cost of a generation, retried briefly since its stats lag the
 * response; else the published rate for the seconds the provider sent. A wait
 * that would leave too little of the run for one lookup and the recording is
 * skipped, and the estimate is used.
 */
/**
 * OpenRouter's cost of a generation, asked after each delay while the run has
 * time for the lookup and recording the call; null when none was found.
 */
async function openRouterCost(
  ctx: Context,
  provider: AudioProvider,
  generationId: string,
  delays: readonly number[],
) {
  for (const delay of delays) {
    if (
      ctx.deadline !== undefined &&
      ctx.now() + delay + costLookupReserveMs > ctx.deadline
    )
      break;
    if (delay > 0) await ctx.sleep(delay);
    const cost = await provider.lookupCost(generationId).catch(() => null);
    if (cost) return cost;
  }
  return null;
}

async function generationCost(
  ctx: Context,
  provider: AudioProvider,
  generationId: string | null,
  sentMs: number,
  delays: readonly number[],
) {
  const cost = generationId
    ? await openRouterCost(ctx, provider, generationId, delays)
    : null;
  if (cost)
    return {
      costMicroUsd: cost.costMicroUsd,
      usage: {
        cost_source: "openrouter",
        billed_duration_ms: cost.billedDurationMs,
      },
    };
  const rate = BigInt(
    ctx.claim.billing.rates?.provider_micro_usd_per_minute ??
      fallbackMicroUsdPerMinute,
  );
  return {
    costMicroUsd: (BigInt(Math.max(0, sentMs)) * rate + 59_999n) / 60_000n,
    usage: { cost_source: "estimated" },
  };
}

type Stored = {
  key: string;
  bytes: number;
  sha256: string;
  frames: number;
  sampleRate: number;
  channels: number;
};

/** Writes the WAV and reads it back: the stored object is what gets recorded. */
async function storeClip(ctx: Context, wav: Buffer): Promise<Stored> {
  const key = audioOriginalKey(
    ctx.claim.org_id,
    ctx.jobId,
    ctx.claim.attempt_id,
  );
  await ctx.store.put(key, wav, "audio/wav");
  const stored = await ctx.store.read(key, maxStoredWavBytes);
  if (!stored || !stored.equals(wav)) throw new Error("Stored clip differs");
  const inspected = inspectPcmWav(stored);
  return {
    key,
    bytes: inspected.bytes,
    sha256: inspected.sha256,
    frames: inspected.frames,
    sampleRate: inspected.sampleRate,
    channels: inspected.channels,
  };
}

async function recordAsset(ctx: Context, stored: Stored) {
  const { asset } = (
    await ctx.pool.query<{ asset: string | null }>(
      "SELECT record_item_asset($1,$2,$3,0,$4,$5,$6,$7,$8,$9) AS asset",
      [
        ctx.jobId,
        ctx.claim.attempt_id,
        ctx.claim.token,
        stored.key,
        stored.bytes,
        stored.sha256,
        stored.frames,
        stored.sampleRate,
        stored.channels,
      ],
    )
  ).rows[0];
  return asset;
}

async function settle(ctx: Context) {
  const { status } = (
    await ctx.pool.query<{ status: string }>(
      "SELECT settle_item_job($1,$2,$3) AS status",
      [ctx.jobId, ctx.claim.attempt_id, ctx.claim.token],
    )
  ).rows[0];
  return status === "settled" ? "completed" : status;
}

async function generate(
  provider: AudioProvider,
  ctx: Context,
): Promise<GenerateAudioOutcome> {
  try {
    return await provider.generate({
      model: ctx.claim.billing.model,
      prompt: providerPrompt(ctx.claim.input),
    });
  } catch {
    return { kind: "unknown", reason: "network", generationId: null };
  }
}

/** A clip came back: cut, wrap, store, then record the call and the clip. */
async function keepClip(
  ctx: Context,
  provider: AudioProvider,
  pcm: Buffer,
  format: PcmFormat,
  generationId: string | null,
  delays: readonly number[],
): Promise<"done" | "stale"> {
  const frameBytes = format.channels * 2;
  const sentMs = durationMs(
    Math.floor(pcm.length / frameBytes),
    format.sampleRate,
  );
  let wav: Buffer | undefined;
  let kept = 0;
  try {
    const wrapped = pcmToWav(
      pcm,
      format,
      framesIn(ctx.claim.billing.provider_max_output_ms, format.sampleRate),
    );
    wav = wrapped.wav;
    kept = wrapped.frames;
  } catch {
    wav = undefined;
  }
  let stored: Stored | undefined;
  let storeError = false;
  if (wav) {
    try {
      stored = await storeClip(ctx, wav);
    } catch {
      storeError = true;
    }
  }
  const cost = await generationCost(
    ctx,
    provider,
    generationId,
    sentMs,
    delays,
  );
  const usage = {
    ...cost.usage,
    generation_id: generationId,
    sent_ms: sentMs,
    kept_ms: stored ? durationMs(kept, format.sampleRate) : 0,
    sample_rate_hz: format.sampleRate,
    channels: format.channels,
  };
  if (!stored) {
    const code = storeError ? "OUTPUT_STORE_FAILED" : "PROVIDER_OUTPUT_INVALID";
    failed(ctx, "unusable_output", { code, generation_id: generationId });
    const status = await recordCall(ctx, "failed", {
      costMicroUsd: cost.costMicroUsd,
      usage,
      errorCode: code,
    });
    return status === "stale" ? "stale" : "done";
  }
  // Without X-Generation-Id the call is referenced by its attempt.
  const status = await recordCall(ctx, "succeeded", {
    ref: generationId ?? `attempt:${ctx.claim.attempt_id}`,
    costMicroUsd: cost.costMicroUsd,
    usage,
  });
  if (status !== "recorded") return "stale";
  // Kept whole and charged past the hold at settlement (operator, 2026-12-13).
  if (sentMs > ctx.claim.billing.max_output_ms)
    ctx.log({
      event: "audio_generation_clip_longer",
      job_id: ctx.jobId,
      sent_ms: sentMs,
      max_output_ms: ctx.claim.billing.max_output_ms,
    });
  return (await recordAsset(ctx, stored)) ? "done" : "stale";
}

/** One begun call: generate, then its outcome recorded. */
async function runCall(
  ctx: Context,
  provider: AudioProvider,
  delays: readonly number[],
): Promise<"done" | "stale"> {
  const outcome = await generate(provider, ctx);
  if (outcome.kind === "generated")
    return keepClip(
      ctx,
      provider,
      outcome.pcm,
      outcome.format,
      outcome.generationId,
      delays,
    );
  if (outcome.kind === "unknown") {
    // A response that started (it has an id) but was unusable or timed out:
    // once OpenRouter knows its cost, it is recorded as failed with that cost.
    // Asked at once and again after each delay, as a long call's cost may be
    // recorded late. Otherwise it stays in doubt (refunded at its deadline).
    if (outcome.generationId) {
      const cost = await openRouterCost(ctx, provider, outcome.generationId, [
        0,
        ...delays,
      ]);
      if (cost) {
        failed(ctx, "unknown", {
          reason: outcome.reason,
          generation_id: outcome.generationId,
        });
        const status = await recordCall(ctx, "failed", {
          costMicroUsd: cost.costMicroUsd,
          usage: {
            cost_source: "openrouter",
            billed_duration_ms: cost.billedDurationMs,
            generation_id: outcome.generationId,
          },
          errorCode:
            outcome.reason === "timeout"
              ? "PROVIDER_TIMEOUT"
              : "PROVIDER_OUTPUT_INVALID",
        });
        return status === "stale" ? "stale" : "done";
      }
    }
    failed(ctx, "unknown", {
      reason: outcome.reason,
      generation_id: outcome.generationId,
    });
    const status = await recordCall(ctx, "unknown");
    return status === "stale" ? "stale" : "done";
  }
  if (outcome.kind === "credential") {
    failed(ctx, "credential", { code: `HTTP_${outcome.status}` });
    const status = await recordCall(ctx, "credential_error");
    return status === "stale" ? "stale" : "done";
  }
  const message =
    outcome.kind === "rejected" ? (outcome.message ?? null) : null;
  failed(ctx, outcome.kind, {
    code: outcome.kind === "rejected" ? outcome.code : `HTTP_${outcome.status}`,
    // OpenRouter's or the provider's reason, so a refusal can be explained.
    ...(message ? { message } : {}),
  });
  const status = await recordCall(ctx, "failed", {
    errorCode:
      outcome.kind === "rejected" ? "PROVIDER_REJECTED" : "PROVIDER_THROTTLED",
    ...(message ? { usage: { error_message: message } } : {}),
  });
  return status === "stale" ? "stale" : "done";
}

function context(
  pool: Pool,
  jobId: string,
  parsed: Claim,
  deps: AudioExecutionDeps,
): Context {
  return {
    pool,
    jobId,
    claim: parsed,
    store: deps.store,
    now: deps.now ?? Date.now,
    sleep:
      deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
    log: deps.log ?? defaultLog,
    ...(deps.deadline === undefined ? {} : { deadline: deps.deadline }),
  };
}

async function reconcile(
  pool: Pool,
  jobId: string,
  deps: AudioExecutionDeps,
): Promise<{ status: string }> {
  const { claim: raw } = (
    await pool.query<{ claim: unknown }>(
      "SELECT claim_item_reconciliation($1,$2) AS claim",
      [jobId, deps.settings.leaseSeconds],
    )
  ).rows[0];
  if (!raw) return { status: "skipped" };
  const parsed = reconciliation.parse(raw);
  const ctx = context(pool, jobId, parsed, deps);
  for (const call of parsed.calls ?? []) {
    if (call.ordinal !== 0) continue;
    if (call.state === "SUBMITTED") {
      // The run that made the call is gone: its clip, if any, is lost.
      failed(ctx, "lost");
      if ((await recordCall(ctx, "unknown")) === "stale")
        return { status: "stale" };
    } else if (call.state === "SUCCEEDED" && !call.has_output) {
      const key = audioOriginalKey(parsed.org_id, jobId, parsed.attempt_id);
      let stored: Stored | undefined;
      try {
        const bytes = await ctx.store.read(key, maxStoredWavBytes);
        if (bytes) {
          const inspected = inspectPcmWav(bytes);
          stored = { key, ...inspected };
        }
      } catch {
        stored = undefined;
      }
      if (stored && !(await recordAsset(ctx, stored)))
        return { status: "stale" };
    }
  }
  return { status: await settle(ctx) };
}

/**
 * Runs one delivered sfx or bgm job: an ACCEPTED job is begun and its clip
 * generated; a RECONCILING job is reconciled. Anything else: skipped. Returns
 * completed (charged), refunded (no clip), pending (the call is in doubt;
 * the job refunds at its deadline), stale (the lease was lost),
 * provider_disabled or skipped.
 */
export async function executeAudioJob(
  pool: Pool,
  jobId: string,
  deps: AudioExecutionDeps,
): Promise<{ status: string }> {
  const { rows } = await pool.query<{ status: string }>(
    "SELECT status FROM jobs WHERE id=$1 AND billing_details->>'schema_version'='3' AND service IN ('sfx','bgm')",
    [jobId],
  );
  const status = rows[0]?.status;
  if (status === "RECONCILING") return reconcile(pool, jobId, deps);
  if (status !== "ACCEPTED") return { status: "skipped" };
  const provider = deps.provider;
  // The job stays ACCEPTED: its dispatch deadline refunds it.
  if (!provider) return { status: "provider_disabled" };
  const now = deps.now ?? Date.now;
  // Not begun when the call could not finish in this run; redelivery retries.
  if (
    deps.deadline !== undefined &&
    now() + deps.settings.callReserveMs > deps.deadline
  )
    return { status: "deferred" };

  const { claim: raw } = (
    await pool.query<{ claim: unknown }>(
      "SELECT begin_item_job($1,$2,$3) AS claim",
      [
        jobId,
        deps.settings.leaseSeconds,
        deps.settings.ceilingMicroUsd.toString(),
      ],
    )
  ).rows[0];
  // Not begun: another delivery won, or the job was refused and refunded.
  if (!raw) return { status: "skipped" };
  const ctx = context(pool, jobId, claim.parse(raw), deps);
  const { step } = (
    await pool.query<{ step: string }>(
      "SELECT begin_item_call($1,$2,$3,0,$4) AS step",
      [
        jobId,
        ctx.claim.attempt_id,
        ctx.claim.token,
        deps.settings.leaseSeconds,
      ],
    )
  ).rows[0];
  if (step === "submit") {
    const result = await runCall(
      ctx,
      provider,
      deps.settings.costLookupDelaysMs ?? defaultCostLookupDelaysMs,
    );
    if (result === "stale") return { status: "stale" };
  } else if (step !== "stopped") return { status: "stale" };
  return { status: await settle(ctx) };
}

export type { AudioService };
