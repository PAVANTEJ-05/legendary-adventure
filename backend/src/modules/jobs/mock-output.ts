import { isDeepStrictEqual } from "node:util";
import type { Pool } from "pg";
import { z } from "zod";
import {
  inspectMockWav,
  mockWav,
  maxWavBytes,
  maxWavDurationMs,
} from "../audio/mock-wav.js";
import { positiveDecimal } from "./contracts.js";
import { inspectNativeWav, maxNativeWavBytes } from "../audio/native-wav.js";
import { generationUsage } from "./mock-execution.js";
import { recordDesignedVoiceUse } from "../../services/voice-design/resolve-voice.js";

export type OutputStore = {
  put(key: string, bytes: Buffer, contentType: string): Promise<void>;
  read(key: string, maxBytes: number): Promise<Buffer | undefined>;
};
export type OpenOutputStore = () => Promise<OutputStore>;

const evidenceSchema = z.strictObject({
  job_id: z.uuid(),
  org_id: z.uuid(),
  attempt_id: z.uuid(),
  pricing_rule_id: z.uuid(),
  pricing_version: z.number().int().positive(),
  reserved_credits: positiveDecimal,
  model: z.string().min(1).max(100),
  provider: z.literal("gemini").optional(),
  usage: generationUsage,
  provider_micro_usd: z.string().regex(/^(0|[1-9][0-9]{0,18})$/),
});
const wavSchema = z.strictObject({
  bytes: z.number().int().min(45).max(maxNativeWavBytes),
  duration_ms: z.number().int().min(1).max(maxWavDurationMs),
  sample_rate_hz: z.union([z.literal(8000), z.literal(24000)]),
  channels: z.literal(1),
  bits_per_sample: z.literal(16),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
const manifestSchema = z.strictObject({
  schema_version: z.literal(1),
  evidence: evidenceSchema,
  wav: wavSchema,
});
const outputClaim = evidenceSchema
  .omit({ reserved_credits: true })
  .extend({ token: z.uuid() });
const maxManifestBytes = 4_096;

export async function processMockOutput(
  pool: Pool,
  openStore: OpenOutputStore,
  jobId: string,
  leaseSeconds: number,
  writeAttemptId?: string,
  original?: Buffer,
) {
  const { claim, reserved, designed_voices } = (
    await pool.query<{
      claim: unknown;
      reserved: string;
      designed_voices?: unknown;
    }>(
      `SELECT claim_mock_output($1,$2,$3) AS claim,
        (SELECT reserved_credits::text FROM jobs WHERE id=$1) AS reserved,
        (SELECT billing_details->'designed_voices' FROM jobs WHERE id=$1) AS designed_voices`,
      [jobId, writeAttemptId ?? null, leaseSeconds],
    )
  ).rows[0];
  if (!claim) return "skipped";

  const { token, ...attempt } = outputClaim.parse(claim);
  const evidence = { ...attempt, reserved_credits: reserved };
  const identity = [jobId, evidence.attempt_id, token];
  const prefix = `org/${evidence.org_id}/jobs/${jobId}/attempts/${evidence.attempt_id}/`;
  const wavKey = prefix + "original.wav";
  const manifestKey = prefix + "manifest.json";
  const duration = Number(evidence.usage.output_ms);
  const native = evidence.provider === "gemini";
  const bound = native ? maxNativeWavBytes : maxWavBytes;
  const inspect = (bytes: Buffer) => {
    const wav = native
      ? inspectNativeWav(bytes)
      : inspectMockWav(bytes, duration);
    if (wav.duration_ms !== duration)
      throw new Error("WAV duration differs from attempt");
    return wav;
  };

  try {
    const store = await openStore();
    if (writeAttemptId) {
      const generated = native ? original : mockWav(duration);
      if (!generated) throw new Error("Missing provider WAV");
      const wanted = inspect(generated);
      await store.put(wavKey, generated, "audio/wav");
      const stored = await store.read(wavKey, bound);
      if (!stored || !isDeepStrictEqual(inspect(stored), wanted))
        throw new Error("Stored WAV differs from provider output");
      const manifest = manifestSchema.parse({
        schema_version: 1,
        evidence,
        wav: wanted,
      });
      await store.put(
        manifestKey,
        Buffer.from(JSON.stringify(manifest)),
        "application/json",
      );
    }

    const savedManifest = await store.read(manifestKey, maxManifestBytes);
    if (!savedManifest) return "missing";
    const manifest = manifestSchema.parse(
      JSON.parse(savedManifest.toString("utf8")),
    );
    if (!isDeepStrictEqual(manifest.evidence, evidence))
      throw new Error("WAV manifest does not match the claimed attempt");
    const savedWav = await store.read(wavKey, bound);
    if (!savedWav) return "missing";
    const verified = inspect(savedWav);
    if (!isDeepStrictEqual(verified, manifest.wav))
      throw new Error("WAV does not match manifest");

    const { settled } = (
      await pool.query<{ settled: boolean }>(
        "SELECT settle_mock_output($1,$2,$3,$4,$5,$6) AS settled",
        [...identity, verified.bytes, verified.sha256, duration],
      )
    ).rows[0];
    if (!settled) return "skipped";
    if (designed_voices)
      await recordDesignedVoiceUse(
        pool,
        jobId,
        evidence.org_id,
        designed_voices,
      );
    return "completed";
  } finally {
    await pool.query("SELECT release_mock_output_claim($1,$2,$3)", identity);
  }
}

export async function recoverMockOutputs(
  pool: Pool,
  store: OpenOutputStore,
  leaseSeconds: number,
  batchSize: number,
  deadline = Infinity,
) {
  const { rows } = await pool.query<{ id: string }>(
    `SELECT j.id FROM jobs j JOIN job_attempts a ON a.id=j.current_attempt_id AND a.job_id=j.id
     WHERE j.status='RECONCILING' AND j.resolution_deadline > statement_timestamp()
       AND (j.lease_expires_at IS NULL OR j.lease_expires_at <= statement_timestamp())
       AND j.billing_details->>'provider' IN ('mock','gemini') AND j.billing_details->>'schema_version'='1'
       AND a.phase='SUCCEEDED' AND a.cost_status='CONFIRMED' AND a.usage->>'output_ms' <> '0'
     ORDER BY j.updated_at,j.resolution_deadline,j.id LIMIT $1`,
    [batchSize],
  );
  let completed = 0;
  let deferred = 0;
  for (const { id } of rows) {
    if (Date.now() >= deadline) break;
    try {
      if (
        (await processMockOutput(pool, store, id, leaseSeconds)) === "completed"
      )
        completed++;
    } catch {
      // A corrupt or unavailable checkpoint cannot block dispatch, expiry or other recoveries.
      deferred++;
    }
  }
  return { completed, deferred };
}
