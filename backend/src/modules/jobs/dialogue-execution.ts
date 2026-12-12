import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Pool } from "pg";
import { z } from "zod";
import {
  dialogueWavHeader,
  inspectDialogueWav,
  maxDialogueWavFrames,
  pcmWavByteLimit,
} from "../audio/native-wav.js";
import { positiveDecimal } from "./contracts.js";
import { dialogueRequest, geminiDialoguePayload } from "./dialogue.js";
import { dispatchDialogueWake } from "./dialogue-dispatch.js";
import {
  fullGeminiOutputTokens,
  maxProviderInputTokens,
} from "../pricing/dialogue-estimate.js";
import type { SendGeneration } from "./dispatch.js";
import type { OutputStore } from "./mock-output.js";
import { recordVoiceUse } from "../../services/voice-design/resolve-voice.js";

export type DialogueOutcome =
  | {
      kind: "usable";
      inputTokens: number;
      outputTokens: number;
      wav: Buffer;
      pcm: { frames: number; sha256: string };
    }
  | { kind: "unusable"; inputTokens: number; outputTokens: number }
  | { kind: "non_billable" | "unknown" | "credential_error" };
export type DialogueProvider = (
  payload: ReturnType<typeof geminiDialoguePayload>,
  remainingFrames: number,
) => Promise<DialogueOutcome>;

/** Object storage for files too large to hold in memory at once. */
export type StreamingOutputStore = {
  /**
   * Write-once put of exactly `bytes` bytes whose SHA-256 is `sha256` (hex),
   * read lazily from `body`. An existing object is kept. If the body fails or
   * differs, the put rejects and nothing is published.
   */
  putStream(
    key: string,
    body: AsyncIterable<Buffer>,
    expected: { bytes: number; sha256: string },
    contentType: string,
  ): Promise<void>;
  /** Streams an object of at most `maxBytes`; undefined only if it is absent. */
  readStream(
    key: string,
    maxBytes: number,
  ): Promise<AsyncIterable<Buffer> | undefined>;
};

export type DialogueStore = OutputStore &
  StreamingOutputStore & {
    remove?(key: string): Promise<void>;
  };
export type OpenDialogueStore = () => Promise<DialogueStore>;

export type DialogueExecutionSettings = {
  leaseSeconds: number;
  reconciliationMinutes: number;
  cooldownSeconds: number;
  ceilingMicroUsd: bigint;
  requireFullOutputExposure?: boolean;
};

export const dialogueSegmentKey = (
  orgId: string,
  jobId: string,
  attemptId: string,
  ordinal: number,
) =>
  `org/${orgId}/jobs/${jobId}/attempts/${attemptId}/calls/${String(ordinal).padStart(3, "0")}.wav`;

const ordinal = z.number().int().min(0).max(999);
const frames = z.number().int().min(1).max(maxDialogueWavFrames);
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);

const submissionClaim = z.object({
  attempt_id: z.uuid(),
  token: z.uuid(),
  ordinal,
});
type DialogueSubmissionIdentity = [string, string, string, number];
export async function dialogueSubmissionCutoff(
  pool: Pool,
  identity: DialogueSubmissionIdentity,
) {
  const { rows } = await pool.query<{ cutoff: Date }>(
    `SELECT least(j.lease_expires_at, j.dialogue_continue_until,
        CASE WHEN c.ordinal=0 THEN j.dispatch_deadline END,
        (j.billing_details #>> '{policy,gemini,valid_until}')::timestamptz,
        (a.budget_month + interval '1 month') AT TIME ZONE 'UTC') AS cutoff
      FROM jobs j
      JOIN job_attempts a ON a.id=j.current_attempt_id AND a.job_id=j.id
      JOIN dialogue_calls c ON c.attempt_id=a.id
      WHERE j.id=$1 AND a.id=$2 AND j.execution_token=$3 AND c.ordinal=$4
        AND j.status='PROCESSING' AND c.state='SUBMITTING'`,
    identity,
  );
  return rows[0]?.cutoff?.getTime();
}

const plannedCall = z.object({
  start_turn: z.number().int().min(0),
  end_turn: z.number().int().min(1),
  max_output_tokens: z.number().int().min(1),
});

const evidenceShape = {
  job_id: z.uuid(),
  org_id: z.uuid(),
  attempt_id: z.uuid(),
  pricing_rule_id: z.uuid(),
  pricing_version: z.number().int().positive(),
  reserved_credits: positiveDecimal,
  model: z.string().min(1).max(100),
};
const checkpointRecord = z.strictObject({ ordinal, frames, sha256 });
const outputClaim = z.discriminatedUnion("mode", [
  z.object({
    ...evidenceShape,
    mode: z.literal("checkpoint"),
    token: z.uuid(),
    ordinal,
    remaining_frames: frames,
  }),
  z.object({
    ...evidenceShape,
    mode: z.literal("finalize"),
    token: z.uuid(),
    total_frames: frames,
    calls: z.array(checkpointRecord).min(1).max(100),
  }),
]);
type FinalizeClaim = Extract<z.infer<typeof outputClaim>, { mode: "finalize" }>;

const dialogueManifest = z.strictObject({
  schema_version: z.literal(2),
  evidence: z.strictObject({
    ...evidenceShape,
    provider: z.literal("gemini"),
    calls: z.array(checkpointRecord).min(1).max(100),
  }),
  wav: z.strictObject({
    bytes: z
      .number()
      .int()
      .min(46)
      .max(44 + 2 * maxDialogueWavFrames),
    frames,
    duration_ms: z
      .number()
      .int()
      .min(1)
      .max(maxDialogueWavFrames / 24),
    sample_rate_hz: z.literal(24000),
    channels: z.literal(1),
    bits_per_sample: z.literal(16),
    sha256,
  }),
});
export const maxDialogueManifestBytes = 16_384;
/** Largest piece of the final WAV handed to storage at once. */
export const dialogueStreamChunkBytes = 64 * 1024;

/** Copies `bytes` out in bounded pieces, so no piece keeps a whole segment alive. */
function* pieces(bytes: Buffer) {
  for (let at = 0; at < bytes.length; at += dialogueStreamChunkBytes)
    yield Buffer.from(bytes.subarray(at, at + dialogueStreamChunkBytes));
}

type Status = { status: string };

export function dialogueExecutor({
  provider,
  openStore,
  send,
  settings,
  onProviderIncident,
}: {
  provider:
    | DialogueProvider
    | {
        openForSubmission: (
          identity: DialogueSubmissionIdentity,
        ) => Promise<DialogueProvider | undefined>;
      };
  openStore: OpenDialogueStore;
  send: SendGeneration;
  settings: DialogueExecutionSettings;
  onProviderIncident?: (incident: "credential_error" | "limit_breach") => void;
}) {
  // A wake is repaired by the scheduler, so a failure here never undoes committed work.
  const wake = (pool: Pool, jobId: string) =>
    dispatchDialogueWake(pool, jobId, send, settings.cooldownSeconds).catch(
      () => "deferred",
    );

  async function checkpoint(
    pool: Pool,
    identity: DialogueSubmissionIdentity,
    verified: { frames: number; sha256: string },
  ) {
    const { status } = (
      await pool.query<{ status: string }>(
        "SELECT checkpoint_dialogue_call($1,$2,$3,$4,$5,$6) AS status",
        [...identity, verified.frames, verified.sha256],
      )
    ).rows[0];
    if (status !== "next_call" && status !== "ready_to_finalize") return status;
    await wake(pool, identity[0]);
    return status === "next_call" ? "call_checkpointed" : status;
  }

  async function submit(
    pool: Pool,
    jobId: string,
    raw: unknown,
  ): Promise<string> {
    const claim = submissionClaim.parse(raw);
    const identity: DialogueSubmissionIdentity = [
      jobId,
      claim.attempt_id,
      claim.token,
      claim.ordinal,
    ];
    const record = async (
      result: DialogueOutcome["kind"],
      inputTokens: number | null = null,
      outputTokens: number | null = null,
    ) =>
      (
        await pool.query<{ status: string }>(
          "SELECT record_dialogue_call($1,$2,$3,$4,$5,$6,$7,$8) AS status",
          [
            ...identity,
            result,
            inputTokens,
            outputTokens,
            settings.reconciliationMinutes,
          ],
        )
      ).rows[0].status;

    let prepared;
    try {
      const { input, call, policy } = z
        .object({
          input: z.unknown(),
          call: plannedCall,
          policy: z.unknown().optional(),
        })
        .parse(raw);
      if (
        settings.requireFullOutputExposure &&
        !z
          .object({
            gemini: z.object({
              modeled_output_tokens: z.literal(fullGeminiOutputTokens),
            }),
          })
          .safeParse(policy).success
      )
        return record("non_billable");
      const { rows } = await pool.query<{
        org_id: string;
        model: string;
        ready: string;
      }>(
        `SELECT org_id, billing_details->>'model' AS model,
           (SELECT coalesce(sum(frames),0) FROM dialogue_calls
             WHERE attempt_id=$2 AND state='READY')::text AS ready
         FROM jobs WHERE id=$1`,
        [jobId, claim.attempt_id],
      );
      // The job stores the normalized speakers and turns; the model is in its billing snapshot.
      const request = dialogueRequest.parse({
        schema_version: 2,
        service: "tts",
        model: rows[0].model,
        input,
      });
      if (
        call.end_turn <= call.start_turn ||
        call.end_turn > request.input.turns.length
      )
        throw new Error("Invalid planned dialogue call");
      const remaining = maxDialogueWavFrames - Number(rows[0].ready);
      if (!Number.isSafeInteger(remaining) || remaining < 1)
        throw new Error("No frame allowance remains");
      prepared = {
        orgId: z.uuid().parse(rows[0].org_id),
        remaining,
        payload: geminiDialoguePayload(
          request,
          call.start_turn,
          call.end_turn,
          call.max_output_tokens,
        ),
      };
    } catch {
      // The provider has not been contacted, so the call is provably not billable.
      return record("non_billable");
    }

    const generate =
      typeof provider === "function"
        ? provider
        : await provider.openForSubmission(identity).catch(() => undefined);
    if (!generate) return record("non_billable");
    let outcome: DialogueOutcome;
    try {
      outcome = await generate(prepared.payload, prepared.remaining);
    } catch {
      outcome = { kind: "unknown" };
    }
    const status =
      outcome.kind === "usable" || outcome.kind === "unusable"
        ? await record(outcome.kind, outcome.inputTokens, outcome.outputTokens)
        : await record(outcome.kind);
    if (status !== "stale") {
      if (outcome.kind === "credential_error")
        onProviderIncident?.("credential_error");
      if (
        (outcome.kind === "usable" || outcome.kind === "unusable") &&
        (outcome.inputTokens > maxProviderInputTokens ||
          outcome.outputTokens >
            prepared.payload.generation_config.max_output_tokens)
      )
        onProviderIncident?.("limit_breach");
    }
    if (status !== "metered") return status;
    if (outcome.kind !== "usable")
      throw new Error("Unusable dialogue output was metered");

    // An exception from here on leaves a METERED call for checkpoint recovery.
    const key = dialogueSegmentKey(
      prepared.orgId,
      jobId,
      claim.attempt_id,
      claim.ordinal,
    );
    const store = await openStore();
    await store.put(key, outcome.wav, "audio/wav");
    const stored = await store.read(key, pcmWavByteLimit(prepared.remaining));
    if (!stored) throw new Error("Stored dialogue segment is missing");
    const verified = inspectDialogueWav(stored, prepared.remaining);
    if (
      verified.frames !== outcome.pcm.frames ||
      verified.sha256 !== outcome.pcm.sha256
    )
      throw new Error("Stored dialogue segment differs from provider output");
    return checkpoint(pool, identity, verified);
  }

  async function finalize(
    pool: Pool,
    store: DialogueStore,
    claim: FinalizeClaim,
  ): Promise<string> {
    const identity = [claim.job_id, claim.attempt_id, claim.token];
    const fail = async () =>
      (
        await pool.query<{ status: string }>(
          "SELECT fail_dialogue_output($1,$2,$3,$4) AS status",
          [...identity, null],
        )
      ).rows[0].status;
    const total = claim.total_frames;
    if (
      claim.calls.some((call, index) => call.ordinal !== index) ||
      claim.calls.reduce((sum, call) => sum + call.frames, 0) !== total
    )
      throw new Error("Invalid dialogue finalization claim");

    // The final WAV is never held in memory: at most one segment is.
    const header = dialogueWavHeader(total);
    const keys = claim.calls.map((call) =>
      dialogueSegmentKey(
        claim.org_id,
        claim.job_id,
        claim.attempt_id,
        call.ordinal,
      ),
    );
    /** The PCM of one stored segment, or undefined if it is absent. */
    const segmentPcm = async (index: number) => {
      const call = claim.calls[index];
      const segment = await store.read(
        keys[index],
        pcmWavByteLimit(call.frames),
      );
      if (!segment) return undefined;
      const pcm = inspectDialogueWav(segment, call.frames);
      if (pcm.frames !== call.frames || pcm.sha256 !== call.sha256)
        throw new Error("Dialogue segment differs from its checkpoint");
      return segment.subarray(pcm.offset, pcm.offset + 2 * pcm.frames);
    };

    // First pass: every checkpoint is present and unchanged before anything is
    // uploaded, so a missing one refunds with nothing published. The pass also
    // yields the final hash, which S3 checks before it publishes the upload.
    const hash = createHash("sha256").update(header);
    let bytes = header.length;
    for (let index = 0; index < keys.length; index++) {
      const pcm = await segmentPcm(index);
      if (!pcm) return fail();
      hash.update(pcm);
      bytes += pcm.length;
    }
    if (bytes !== 44 + 2 * total)
      throw new Error("Assembled dialogue WAV is incomplete");
    const wav = {
      bytes,
      frames: total,
      duration_ms: Math.ceil(total / 24),
      sample_rate_hz: 24000 as const,
      channels: 1 as const,
      bits_per_sample: 16 as const,
      sha256: hash.digest("hex"),
    };

    // Second pass: each segment is read and verified again right before it is
    // streamed. A segment that changed or vanished since the first pass aborts
    // the upload; the next run starts over and refunds if it is still missing.
    async function* assembled() {
      yield* pieces(header);
      for (let index = 0; index < keys.length; index++) {
        const pcm = await segmentPcm(index);
        if (!pcm) throw new Error("Dialogue segment vanished during assembly");
        yield* pieces(pcm);
      }
    }
    const prefix = `org/${claim.org_id}/jobs/${claim.job_id}/attempts/${claim.attempt_id}/`;
    await store.putStream(
      prefix + "original.wav",
      assembled(),
      wav,
      "audio/wav",
    );

    // A put that found an earlier upload in place stored nothing new, so the
    // read-back hash is the authority either way.
    const saved = await store.readStream(prefix + "original.wav", wav.bytes);
    if (!saved) throw new Error("Stored dialogue WAV differs from assembly");
    const readBack = createHash("sha256");
    let savedBytes = 0;
    for await (const chunk of saved) {
      savedBytes += chunk.length;
      readBack.update(chunk);
    }
    if (savedBytes !== wav.bytes || readBack.digest("hex") !== wav.sha256)
      throw new Error("Stored dialogue WAV differs from assembly");

    const manifest = dialogueManifest.parse({
      schema_version: 2,
      evidence: {
        job_id: claim.job_id,
        org_id: claim.org_id,
        attempt_id: claim.attempt_id,
        pricing_rule_id: claim.pricing_rule_id,
        pricing_version: claim.pricing_version,
        reserved_credits: claim.reserved_credits,
        model: claim.model,
        provider: "gemini",
        calls: claim.calls,
      },
      wav,
    });
    const encoded = Buffer.from(JSON.stringify(manifest));
    if (encoded.length > maxDialogueManifestBytes)
      throw new Error("Dialogue manifest exceeds its bound");
    await store.put(prefix + "manifest.json", encoded, "application/json");
    const savedManifest = await store.read(
      prefix + "manifest.json",
      maxDialogueManifestBytes,
    );
    if (
      !savedManifest ||
      !isDeepStrictEqual(
        dialogueManifest.parse(JSON.parse(savedManifest.toString("utf8"))),
        manifest,
      )
    )
      throw new Error("Stored dialogue manifest differs");

    const { settled } = (
      await pool.query<{ settled: boolean }>(
        "SELECT settle_dialogue_output($1,$2,$3,$4,$5,$6) AS settled",
        [...identity, wav.bytes, wav.sha256, total],
      )
    ).rows[0];
    if (!settled) return "stale";
    await recordVoiceUse(pool, claim.job_id);
    // The inventory sweep removes any segment left behind here.
    if (store.remove)
      for (const key of keys) await store.remove(key).catch(() => undefined);
    return "completed";
  }

  async function recoverOutput(pool: Pool, jobId: string, raw: unknown) {
    const claim = outputClaim.parse(raw);
    if (claim.job_id !== jobId) throw new Error("Mismatched dialogue claim");
    const store = await openStore();
    if (claim.mode === "finalize") return finalize(pool, store, claim);

    // A Worker stopped after metering. Recover the stored audio or refund at once.
    const identity: [string, string, string, number] = [
      jobId,
      claim.attempt_id,
      claim.token,
      claim.ordinal,
    ];
    const segment = await store.read(
      dialogueSegmentKey(claim.org_id, jobId, claim.attempt_id, claim.ordinal),
      pcmWavByteLimit(claim.remaining_frames),
    );
    if (!segment)
      return (
        await pool.query<{ status: string }>(
          "SELECT fail_dialogue_output($1,$2,$3,$4) AS status",
          identity,
        )
      ).rows[0].status;
    return checkpoint(
      pool,
      identity,
      inspectDialogueWav(segment, claim.remaining_frames),
    );
  }

  return async function run(
    pool: Pool,
    jobId: string,
    submissionEnabled = true,
  ): Promise<Status> {
    if (submissionEnabled) {
      const { claim } = (
        await pool.query<{ claim: unknown }>(
          "SELECT begin_dialogue_call($1,$2,$3) AS claim",
          [jobId, settings.leaseSeconds, settings.ceilingMicroUsd.toString()],
        )
      ).rows[0];
      if (claim) return { status: await submit(pool, jobId, claim) };
    }

    const { output } = (
      await pool.query<{ output: unknown }>(
        "SELECT claim_dialogue_output($1,$2) AS output",
        [jobId, settings.leaseSeconds],
      )
    ).rows[0];
    if (!output) return { status: "skipped" };
    return { status: await recoverOutput(pool, jobId, output) };
  };
}
