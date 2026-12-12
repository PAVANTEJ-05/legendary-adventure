/**
 * Voice design admission, in the caller's transaction, following admitJob
 * (modules/jobs/admission.ts): replay, project, active-job room, price,
 * provider and authorization, then voice capacity and the base voice, then
 * the job row (schema 3) and its credit reservation.
 */
import { createHmac } from "node:crypto";
import type { PoolClient } from "pg";
import { ApiError } from "../../common/api-error.js";
import {
  authorizeAdmission,
  replayJob,
  requireActiveProject,
  requireAdmissionRoom,
  reserveAdmission,
  type AdmissionConfig,
} from "../../modules/jobs/admission.js";
import {
  requiredDigestKey,
  type DigestKeys,
  type JobIdentity,
} from "../../modules/jobs/replay.js";
import {
  normalizeVoiceDesign,
  voiceDesignService,
  type VoiceDesignAdmissionRequest,
} from "./contract.js";
import {
  quoteVoiceDesign,
  readVoiceDesignPrice,
  requireBaseVoice,
  voiceDesignBilling,
} from "./estimate.js";

/** HMAC of the normalized request, as requestDigest does for TTS (v1) and dialogue (v2). */
export function voiceDesignDigest(
  keys: DigestKeys,
  version: number,
  identity: JobIdentity,
  request: VoiceDesignAdmissionRequest,
) {
  const { project_id, variants, input } = normalizeVoiceDesign(request);
  const canonical = JSON.stringify([
    "film-assets.job-admission.v3",
    identity.org,
    identity.user,
    identity.key,
    project_id ?? null,
    voiceDesignService,
    input.name,
    input.description,
    input.gender,
    input.language_code,
    input.base_voice,
    variants,
    request.max_authorized_credits,
  ]);
  return createHmac("sha256", requiredDigestKey(keys, version))
    .update(canonical)
    .digest("hex");
}

/**
 * check_voice_capacity (50 stored voices per org, the provider's slots across
 * all orgs; in-flight calls and accepted jobs count) under its advisory lock,
 * which this transaction holds until the job row is committed.
 */
export async function requireVoiceCapacity(
  db: PoolClient,
  org: string,
  provider: string,
  variants: number,
) {
  const { refusal } = (
    await db.query<{ refusal: string | null }>(
      "SELECT check_voice_capacity($1,$2,$3) AS refusal",
      [org, provider, variants],
    )
  ).rows[0];
  if (refusal === null) return;
  if (refusal === "ORG_VOICE_LIMIT")
    throw new ApiError(
      409,
      "ORG_VOICE_LIMIT",
      "Your organization has reached its voice limit. Delete voices to make room.",
    );
  if (refusal === "PROVIDER_VOICE_LIMIT")
    throw new ApiError(
      409,
      "PROVIDER_VOICE_LIMIT",
      "Voice design is at capacity. Try again later.",
    );
  throw new ApiError(503, "UNAVAILABLE", "Admission is unavailable");
}

/** 503 for a new voice design job while the deployed flag is off. */
export const voiceDesignDisabled = () =>
  new ApiError(503, "SERVICE_DISABLED", "Voice design is not enabled");

export async function admitVoiceDesign(
  db: PoolClient,
  identity: JobIdentity,
  submitted: VoiceDesignAdmissionRequest,
  { digests, settings }: AdmissionConfig,
  gate: { acceptNew?: boolean } = {},
) {
  const withService = <T extends { response: object }>(result: T) => ({
    ...result,
    response: { ...result.response, service: voiceDesignService },
  });
  const existing = await replayJob(db, identity, (version) =>
    voiceDesignDigest(digests, version, identity, submitted),
  );
  if (existing) return withService(existing);
  if (gate.acceptNew === false) throw voiceDesignDisabled();

  const { project_id, variants, input } = normalizeVoiceDesign(submitted);
  await requireActiveProject(db, identity.org, project_id);
  await requireAdmissionRoom(db, identity.org, settings);
  const price = await readVoiceDesignPrice(db);
  const quote = quoteVoiceDesign(price, variants);
  await authorizeAdmission(
    db,
    price.provider,
    quote,
    submitted.max_authorized_credits,
  );
  await requireBaseVoice(db, identity.org, price.provider, input.base_voice);
  await requireVoiceCapacity(db, identity.org, price.provider, variants);

  // The submitted fields before normalization (jobs.original_input).
  const original = {
    name: submitted.name,
    description: submitted.description,
    gender: submitted.gender ?? null,
    language_code: submitted.language_code,
    base_voice: submitted.base_voice ?? null,
    variants: submitted.variants,
  };
  return withService(
    await reserveAdmission(db, identity, {
      project_id,
      service: voiceDesignService,
      input,
      original: { schema_version: 3, input: original, model_id: price.model },
      digest: voiceDesignDigest(digests, digests.current, identity, submitted),
      digestVersion: digests.current,
      price,
      quote,
      authorization: submitted.max_authorized_credits,
      snapshot: voiceDesignBilling(price, variants),
      settings,
    }),
  );
}
