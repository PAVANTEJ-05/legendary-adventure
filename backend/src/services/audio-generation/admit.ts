/**
 * SFX and Music admission, in the caller's transaction, following
 * admitVoiceDesign: replay, project, active-job room, price, provider and
 * authorization, then the job row (schema 3) and its credit reservation.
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
  audioServiceText,
  heldOutputMs,
  normalizeAudio,
  type AudioAdmissionRequest,
} from "./contract.js";
import { audioBilling, quoteAudio, readAudioPrice } from "./estimate.js";

/** HMAC of the normalized request, as voiceDesignDigest does (v3 admission). */
export function audioDigest(
  keys: DigestKeys,
  version: number,
  identity: JobIdentity,
  request: AudioAdmissionRequest,
) {
  const { project_id, input } = normalizeAudio(request);
  const canonical = JSON.stringify([
    "film-assets.job-admission.v3",
    identity.org,
    identity.user,
    identity.key,
    project_id ?? null,
    request.service,
    input.prompt,
    request.max_authorized_credits,
    // Only when asked, so requests from before lengths keep their digest.
    ...(input.duration_seconds === undefined ? [] : [input.duration_seconds]),
  ]);
  return createHmac("sha256", requiredDigestKey(keys, version))
    .update(canonical)
    .digest("hex");
}

export async function admitAudio(
  db: PoolClient,
  identity: JobIdentity,
  submitted: AudioAdmissionRequest,
  { digests, settings }: AdmissionConfig,
  gate: { acceptNew?: boolean } = {},
) {
  const service = submitted.service;
  const withService = <T extends { response: object }>(result: T) => ({
    ...result,
    response: { ...result.response, service },
  });
  const existing = await replayJob(db, identity, (version) =>
    audioDigest(digests, version, identity, submitted),
  );
  if (existing) return withService(existing);
  if (gate.acceptNew === false)
    throw new ApiError(
      503,
      "SERVICE_DISABLED",
      audioServiceText[service].disabled,
    );

  const { project_id, input } = normalizeAudio(submitted);
  await requireActiveProject(db, identity.org, project_id);
  await requireAdmissionRoom(db, identity.org, settings);
  const price = await readAudioPrice(db, service);
  const holdMs = heldOutputMs(
    service,
    input.duration_seconds,
    price.estimation_policy,
  );
  const quote = quoteAudio(price, holdMs);
  await authorizeAdmission(
    db,
    price.provider,
    quote,
    submitted.max_authorized_credits,
  );
  return withService(
    await reserveAdmission(db, identity, {
      project_id,
      service,
      input,
      original: {
        schema_version: 3,
        input: {
          prompt: submitted.prompt,
          ...(submitted.duration_seconds === undefined
            ? {}
            : { duration_seconds: submitted.duration_seconds }),
        },
        model_id: price.model,
      },
      digest: audioDigest(digests, digests.current, identity, submitted),
      digestVersion: digests.current,
      price,
      quote,
      authorization: submitted.max_authorized_credits,
      snapshot: audioBilling(price, holdMs),
      settings,
    }),
  );
}
