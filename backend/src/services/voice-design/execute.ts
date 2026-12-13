/**
 * The voice_design executor (docs/plans/phase-6-voice-design.md, slice 4).
 *
 * An ACCEPTED job: begin_item_job plans one call per variant. Every call is
 * begun (begin_item_call, one after another: a few ms each), then the
 * provider calls run in parallel, each with its own design -> sample upload
 * -> record_item_call / record_item_voice. Once all of them have finished,
 * settle_item_job charges credits_per_unit x created voices. One call's
 * failure never stops the others.
 *
 * A RECONCILING job (its lease was lost; recover_item_job moved it):
 * claim_item_reconciliation, then each call in doubt is resolved by the
 * provider's list (findByDisplayName on the call's own display name), and
 * each created voice without its row is fetched (get) and recorded. No new
 * voice is created while reconciling.
 *
 * A call is never repeated: its display name carries a reference unique to
 * the (attempt, ordinal) job_calls row, and an ambiguous outcome is only ever
 * looked up, never retried.
 */
import type { Pool } from "pg";
import { z } from "zod";
import {
  callDisplayName,
  voiceCreateTimeoutMs,
  type DesignFailure,
  type DesignOutcome,
  type DesignUsage,
  type ProviderVoice,
  type VoiceProvider,
} from "../../integrations/gemini/voices.js";
import type { OutputStore } from "../../modules/jobs/mock-output.js";
import {
  InvalidPreviewError,
  storeVoicePreview,
  voicePreviewKey,
  type StoredPreview,
} from "./store.js";

export type VoiceDesignSettings = {
  /** Job lease per begin_item_job / begin_item_call, 151..900 s. */
  leaseSeconds: number;
  /** begin_item_job p_ceiling: the largest platform-budget hold of one job. */
  ceilingMicroUsd: bigint;
  /**
   * Time one design call may take with its recovery and upload. No call
   * starts with less than this left before the deadline. Defaults to 125 s
   * for create and 75 s for reconciliation.
   */
  callReserveMs?: number;
};

export type VoiceDesignDeps = {
  provider: VoiceProvider;
  store: OutputStore;
  settings: VoiceDesignSettings;
  now?: () => number;
  /** Epoch ms by which the run must have returned (the Worker's remaining time). */
  deadline?: number;
  log?: (event: Record<string, unknown>) => void;
};

const createReserveMs = voiceCreateTimeoutMs + 25_000;
const recoveryReserveMs = 75_000;
const oneDayMs = 86_400_000;

const designInput = z.object({
  name: z.string().min(1),
  description: z.string().min(1),
  gender: z.string().nullish(),
  language_code: z.string().min(1),
  base_voice: z.string().nullish(),
});
const billing = z.object({
  provider: z.enum(["mock", "gemini"]),
  model: z.string().min(1),
});
const begun = z.object({
  attempt_id: z.uuid(),
  token: z.uuid(),
  org_id: z.uuid(),
  items: z.number().int().min(1).max(100),
  input: designInput,
  billing,
});
const callState = z.enum([
  "PLANNED",
  "SUBMITTED",
  "SUCCEEDED",
  "FAILED",
  "UNKNOWN",
]);
const reconciliation = z.object({
  attempt_id: z.uuid(),
  token: z.uuid(),
  org_id: z.uuid(),
  input: designInput,
  billing,
  calls: z
    .array(
      z.object({
        ordinal: z.number().int().min(0).max(99),
        state: callState,
        provider_ref: z.string().nullable(),
        has_output: z.boolean(),
      }),
    )
    .nullable(),
});

type Context = {
  pool: Pool;
  jobId: string;
  attemptId: string;
  token: string;
  orgId: string;
  provider: VoiceProvider;
  billingProvider: string;
  model: string;
  input: z.infer<typeof designInput>;
  store: OutputStore;
  now: () => number;
  log: (event: Record<string, unknown>) => void;
};

/** The call reference of one job_calls row: unique per (attempt, ordinal). */
export function voiceCallRef(attemptId: string, ordinal: number) {
  return `${attemptId.replace(/-/g, "")}-${ordinal}`;
}

/** The display_name of one call: "<name> <variant> #<callRef>". */
export function voiceCallDisplayName(
  name: string,
  attemptId: string,
  ordinal: number,
) {
  return callDisplayName(
    `${name} ${ordinal + 1}`,
    voiceCallRef(attemptId, ordinal),
  );
}

/** One year after `ms`, as Google's TTL after a use. */
export function oneYearAfter(ms: number) {
  const at = new Date(ms);
  at.setUTCFullYear(at.getUTCFullYear() + 1);
  return at;
}

/** Google's expire_time when it is a later date, else one year from now. */
export function providerExpiry(expireTime: string | null, now: number) {
  const at = expireTime ? Date.parse(expireTime) : NaN;
  return Number.isFinite(at) && at > now + oneDayMs
    ? new Date(at)
    : oneYearAfter(now);
}

const defaultLog = (event: Record<string, unknown>) =>
  console.log(JSON.stringify(event));

async function recordCall(
  ctx: Context,
  ordinal: number,
  result: "succeeded" | "failed" | "unknown" | "credential_error",
  options: {
    ref?: string;
    usage?: DesignUsage | null;
    errorCode?: string;
  } = {},
) {
  const usage = options.usage;
  const { status } = (
    await ctx.pool.query<{ status: string }>(
      "SELECT record_item_call($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) AS status",
      [
        ctx.jobId,
        ctx.attemptId,
        ctx.token,
        ordinal,
        result,
        options.ref ?? null,
        usage?.inputTokens ?? null,
        usage?.outputTokens ?? null,
        usage?.thoughtTokens ?? null,
        options.errorCode ?? null,
      ],
    )
  ).rows[0];
  return status;
}

function failed(
  ctx: Context,
  ordinal: number,
  outcome: string,
  extra: Record<string, unknown> = {},
) {
  ctx.log({
    event: "voice_design_call_failed",
    job_id: ctx.jobId,
    attempt_id: ctx.attemptId,
    ordinal,
    outcome,
    ...extra,
  });
}

type Preview =
  | { kind: "stored"; preview: StoredPreview }
  | { kind: "none" }
  | { kind: "retry" };

/**
 * The voice's sample, stored. "none": the voice has no usable sample and is
 * recorded without a preview. "retry": the sample could not be fetched or
 * stored now, so the voice is left for reconciliation.
 */
async function storePreview(
  ctx: Context,
  ordinal: number,
  voice: ProviderVoice,
): Promise<Preview> {
  try {
    let sample = voice.sample;
    if (!sample) {
      const fetched = await ctx.provider.get(voice.voiceId);
      if (fetched === "not_found") return { kind: "retry" };
      sample = fetched.sample;
    }
    if (!sample) return { kind: "none" };
    const key = voicePreviewKey(ctx.orgId, ctx.jobId, ctx.attemptId, ordinal);
    return {
      kind: "stored",
      preview: await storeVoicePreview(ctx.store, key, sample.wav),
    };
  } catch (error) {
    if (error instanceof InvalidPreviewError) return { kind: "none" };
    return { kind: "retry" };
  }
}

/**
 * A voice that exists at the provider: store its sample, record the call
 * (unless it is already SUCCEEDED), then record the voice.
 */
async function keepCreated(
  ctx: Context,
  ordinal: number,
  voice: ProviderVoice,
  usage: DesignUsage | null,
  callRecorded: boolean,
): Promise<"recorded" | "pending" | "stale"> {
  const preview = await storePreview(ctx, ordinal, voice);
  if (!callRecorded) {
    const status = await recordCall(ctx, ordinal, "succeeded", {
      ref: voice.voiceId,
      usage,
    });
    if (status !== "recorded") return "stale";
  }
  if (preview.kind === "retry") {
    ctx.log({
      event: "voice_design_preview_deferred",
      job_id: ctx.jobId,
      attempt_id: ctx.attemptId,
      ordinal,
    });
    return "pending";
  }
  const stored = preview.kind === "stored" ? preview.preview : undefined;
  const { voice: recorded } = (
    await ctx.pool.query<{ voice: string | null }>(
      "SELECT record_item_voice($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) AS voice",
      [
        ctx.jobId,
        ctx.attemptId,
        ctx.token,
        ordinal,
        voice.model,
        providerExpiry(voice.expireTime, ctx.now()).toISOString(),
        stored?.key ?? null,
        stored?.bytes ?? null,
        stored?.sha256 ?? null,
        stored?.durationMs ?? null,
      ],
    )
  ).rows[0];
  return recorded ? "recorded" : "stale";
}

/**
 * An ambiguous call: look it up by its display name before anything else.
 * Found: recorded as created. Not found after a complete list: only on the
 * final lookup (reconciliation, at least one lease after the call) is it
 * recorded as failed, since a create Google is still finishing may not be
 * listed yet. Otherwise the call stays in doubt.
 */
async function recoverCall(
  ctx: Context,
  ordinal: number,
  state: "SUBMITTED" | "UNKNOWN",
  final: boolean,
  failure?: Extract<DesignFailure, { kind: "unknown" }>,
): Promise<"recorded" | "pending" | "stale" | "failed" | "unresolved"> {
  const name = voiceCallDisplayName(ctx.input.name, ctx.attemptId, ordinal);
  let found: ProviderVoice | null | undefined;
  try {
    found = await ctx.provider.findByDisplayName(name);
  } catch {
    found = undefined;
  }
  if (found) return keepCreated(ctx, ordinal, found, null, false);
  if (found === null && final) {
    failed(ctx, ordinal, "lost");
    const status = await recordCall(ctx, ordinal, "failed", {
      errorCode: "PROVIDER_CALL_LOST",
    });
    return status === "recorded" ? "failed" : "stale";
  }
  failed(
    ctx,
    ordinal,
    "unknown",
    failure === undefined
      ? {}
      : { reason: failure.reason, status: failure.status },
  );
  if (state === "SUBMITTED") {
    const status = await recordCall(ctx, ordinal, "unknown");
    if (status !== "recorded") return "stale";
  }
  return "unresolved";
}

/**
 * A stored base voice (voice_...) was used: Google moved its expiry. Read it
 * with a get, or assume one year from now when the get fails.
 */
async function touchBaseVoice(ctx: Context) {
  const base = ctx.input.base_voice;
  if (!base?.startsWith("voice_")) return;
  try {
    const { voice } = (
      await ctx.pool.query<{ voice: { voice_id: string } | null }>(
        "SELECT find_usable_voice($1,$2,$3) AS voice",
        [ctx.orgId, ctx.billingProvider, base],
      )
    ).rows[0];
    if (!voice) return;
    let expireTime: string | null = null;
    try {
      const fetched = await ctx.provider.get(base);
      if (fetched !== "not_found") expireTime = fetched.expireTime;
    } catch {
      expireTime = null;
    }
    await ctx.pool.query("SELECT record_voice_expiry($1,$2,$3)", [
      ctx.orgId,
      voice.voice_id,
      providerExpiry(expireTime, ctx.now()).toISOString(),
    ]);
  } catch {
    ctx.log({ event: "voice_base_expiry_deferred", job_id: ctx.jobId });
  }
}

async function settle(ctx: Context) {
  const { status } = (
    await ctx.pool.query<{ status: string }>(
      "SELECT settle_item_job($1,$2,$3) AS status",
      [ctx.jobId, ctx.attemptId, ctx.token],
    )
  ).rows[0];
  if (status === "settled") await touchBaseVoice(ctx);
  return status === "settled" ? "completed" : status;
}

function context(
  pool: Pool,
  jobId: string,
  claim: {
    attempt_id: string;
    token: string;
    org_id: string;
    input: z.infer<typeof designInput>;
    billing: z.infer<typeof billing>;
  },
  deps: VoiceDesignDeps,
): Context {
  return {
    pool,
    jobId,
    attemptId: claim.attempt_id,
    token: claim.token,
    orgId: claim.org_id,
    provider: deps.provider,
    billingProvider: claim.billing.provider,
    model: claim.billing.model,
    input: claim.input,
    store: deps.store,
    now: deps.now ?? Date.now,
    log: deps.log ?? defaultLog,
  };
}

async function design(ctx: Context, ordinal: number): Promise<DesignOutcome> {
  try {
    return await ctx.provider.design({
      displayName: voiceCallDisplayName(ctx.input.name, ctx.attemptId, ordinal),
      description: ctx.input.description,
      ...(ctx.input.gender
        ? { gender: ctx.input.gender as "male" | "female" | "neutral" }
        : {}),
      languageCode: ctx.input.language_code,
      ...(ctx.input.base_voice ? { baseVoice: ctx.input.base_voice } : {}),
      model: ctx.model,
    });
  } catch {
    return { kind: "unknown", reason: "network" };
  }
}

/** One begun call: design, then its outcome recorded. */
async function runCall(
  ctx: Context,
  ordinal: number,
  deadline: number | undefined,
): Promise<"done" | "stale"> {
  const outcome = await design(ctx, ordinal);
  if (outcome.kind === "created") {
    const kept = await keepCreated(
      ctx,
      ordinal,
      outcome.voice,
      outcome.usage,
      false,
    );
    return kept === "stale" ? "stale" : "done";
  }
  if (outcome.kind === "unknown") {
    // After a slow create, persist the uncertainty before Lambda runs out of
    // time. Scheduled reconciliation looks up the existing call by name.
    if (deadline !== undefined && ctx.now() + recoveryReserveMs > deadline) {
      failed(ctx, ordinal, "unknown", {
        reason: outcome.reason,
        status: outcome.status,
      });
      const status = await recordCall(ctx, ordinal, "unknown");
      return status === "recorded" ? "done" : "stale";
    }
    const recovered = await recoverCall(
      ctx,
      ordinal,
      "SUBMITTED",
      false,
      outcome,
    );
    return recovered === "stale" ? "stale" : "done";
  }
  const code =
    outcome.kind === "rejected" ? outcome.code : `HTTP_${outcome.status}`;
  failed(ctx, ordinal, outcome.kind, { code, status: outcome.status });
  const status =
    outcome.kind === "credential"
      ? await recordCall(ctx, ordinal, "credential_error")
      : await recordCall(ctx, ordinal, "failed", {
          errorCode:
            outcome.kind === "rejected"
              ? "PROVIDER_REJECTED"
              : "PROVIDER_THROTTLED",
        });
  return status === "stale" ? "stale" : "done";
}

/**
 * Begins every call, then runs them in parallel (at most `items`, 1-3 by
 * policy). Each DB write is one pool.query, so each runs on its own pooled
 * client in its own short transaction; the item functions all lock the
 * organization row first, so concurrent writes of one job queue, not deadlock.
 */
async function runCalls(
  ctx: Context,
  items: number,
  deps: VoiceDesignDeps,
): Promise<"done" | "stale"> {
  const reserve = deps.settings.callReserveMs ?? createReserveMs;
  // The calls start together, so one check covers them all. Calls not begun
  // are cancelled (never charged) by settle_item_job.
  if (deps.deadline !== undefined && ctx.now() + reserve > deps.deadline) {
    ctx.log({
      event: "voice_design_out_of_time",
      job_id: ctx.jobId,
      attempt_id: ctx.attemptId,
      ordinal: 0,
    });
    return "done";
  }
  const begun: number[] = [];
  for (let ordinal = 0; ordinal < items; ordinal++) {
    const { step } = (
      await ctx.pool.query<{ step: string }>(
        "SELECT begin_item_call($1,$2,$3,$4,$5) AS step",
        [
          ctx.jobId,
          ctx.attemptId,
          ctx.token,
          ordinal,
          deps.settings.leaseSeconds,
        ],
      )
    ).rows[0];
    // Access, model or provider lost: the rest are cancelled; run the begun.
    if (step === "stopped") break;
    // Lease lost: no provider call is made. A begun call is looked up by
    // reconciliation, found missing and failed, never charged.
    if (step !== "submit") return "stale";
    begun.push(ordinal);
  }

  const results = await Promise.allSettled(
    begun.map((ordinal) => runCall(ctx, ordinal, deps.deadline)),
  );
  // Every call has finished; a database error still fails the run.
  for (const result of results)
    if (result.status === "rejected") throw result.reason;
  return results.some(
    (result) => result.status === "fulfilled" && result.value === "stale",
  )
    ? "stale"
    : "done";
}

async function reconcile(
  pool: Pool,
  jobId: string,
  deps: VoiceDesignDeps,
): Promise<{ status: string }> {
  const { claim } = (
    await pool.query<{ claim: unknown }>(
      "SELECT claim_item_reconciliation($1,$2) AS claim",
      [jobId, deps.settings.leaseSeconds],
    )
  ).rows[0];
  if (!claim) return { status: "skipped" };
  const parsed = reconciliation.parse(claim);
  const ctx = context(pool, jobId, parsed, deps);
  const reserve = deps.settings.callReserveMs ?? recoveryReserveMs;
  // One call at a time: reconciliation makes no new voice and is not urgent.
  for (const call of parsed.calls ?? []) {
    if (deps.deadline !== undefined && ctx.now() + reserve > deps.deadline)
      break;
    if (call.state === "SUCCEEDED" && !call.has_output && call.provider_ref) {
      let voice: ProviderVoice | "not_found";
      try {
        voice = await ctx.provider.get(call.provider_ref);
      } catch {
        continue;
      }
      if (voice === "not_found") continue;
      if ((await keepCreated(ctx, call.ordinal, voice, null, true)) === "stale")
        return { status: "stale" };
    } else if (call.state === "UNKNOWN" || call.state === "SUBMITTED") {
      if ((await recoverCall(ctx, call.ordinal, call.state, true)) === "stale")
        return { status: "stale" };
    }
  }
  return { status: await settle(ctx) };
}

/**
 * Runs one delivered voice_design job: an ACCEPTED job is begun and its
 * variants designed; a RECONCILING job is reconciled. Anything else: skipped.
 * Returns completed (charged), refunded (nothing created), pending (a call is
 * still in doubt; recovery continues), stale (the lease was lost) or skipped.
 */
export async function executeVoiceDesignJob(
  pool: Pool,
  jobId: string,
  deps: VoiceDesignDeps,
): Promise<{ status: string }> {
  const { rows } = await pool.query<{ status: string }>(
    "SELECT status FROM jobs WHERE id=$1 AND billing_details->>'schema_version'='3'",
    [jobId],
  );
  const status = rows[0]?.status;
  if (status === "RECONCILING") return reconcile(pool, jobId, deps);
  if (status !== "ACCEPTED") return { status: "skipped" };

  const { claim } = (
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
  if (!claim) return { status: "skipped" };
  const parsed = begun.parse(claim);
  const ctx = context(pool, jobId, parsed, deps);
  if ((await runCalls(ctx, parsed.items, deps)) === "stale")
    return { status: "stale" };
  return { status: await settle(ctx) };
}

/** A dead-lettered voice_design job: closed with what was recorded, or refunded. */
export async function resolveVoiceDesignDeadLetter(pool: Pool, jobId: string) {
  const { disposition } = (
    await pool.query<{ disposition: string }>(
      "SELECT resolve_item_dead_letter($1) AS disposition",
      [jobId],
    )
  ).rows[0];
  return disposition;
}
