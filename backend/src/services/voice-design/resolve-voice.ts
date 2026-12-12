import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { ApiError } from "../../common/api-error.js";
import type { DialogueRequest } from "../../modules/jobs/dialogue.js";
import {
  designedVoiceModels,
  isDesignedVoiceId,
  type DesignedVoice,
} from "../../modules/pricing/estimate.js";

export type ResolvedVoice =
  | { kind: "builtin"; voice_id: string }
  | ({ kind: "designed" } & DesignedVoice);

const voiceUnavailable = () =>
  new ApiError(400, "VOICE_UNAVAILABLE", "Voice is unavailable for this model");

const usableVoice = z.object({
  voice_id: z.uuid(),
  scope: z.enum(["ORG", "GLOBAL"]),
  provider: z.string(),
  provider_voice_id: z.string(),
  model: z.string(),
});

/**
 * The voice a TTS or dialogue job may use, or 400 VOICE_UNAVAILABLE.
 * - A designed voice (`voice_...`) needs provider gemini and a model that
 *   accepts designed voices, and find_usable_voice must return the org's own
 *   ACTIVE voice or a GLOBAL ACTIVE one, made for such a model.
 * - Anything else is a built-in voice: the price's allowlist decides, as it
 *   always has (mock jobs included). Pricing applies its own checks on top.
 */
export async function resolveVoice(
  db: Pick<PoolClient, "query">,
  orgId: string,
  provider: string,
  voiceId: string,
  price: { model: string; voices: readonly string[] },
): Promise<ResolvedVoice> {
  if (provider === "gemini" && isDesignedVoiceId(voiceId)) {
    if (!designedVoiceModels.includes(price.model)) throw voiceUnavailable();
    const result = await db.query<{ voice: unknown }>(
      "SELECT find_usable_voice($1,$2,$3) AS voice",
      [orgId, provider, voiceId],
    );
    const found = usableVoice.safeParse(result.rows[0]?.voice);
    if (
      !found.success ||
      found.data.provider !== provider ||
      found.data.provider_voice_id !== voiceId ||
      !designedVoiceModels.includes(found.data.model)
    )
      throw voiceUnavailable();
    return {
      kind: "designed",
      id: found.data.voice_id,
      voice_id: voiceId,
      scope: found.data.scope,
    };
  }
  if (!price.voices.includes(voiceId)) throw voiceUnavailable();
  return { kind: "builtin", voice_id: voiceId };
}

/**
 * The designed voices of a dialogue's speakers, each resolved once. Built-in
 * voices are left to countableDialogue, which checks them after the speaker
 * assignments as before.
 */
export async function resolveDialogueVoices(
  db: Pick<PoolClient, "query">,
  orgId: string,
  request: Pick<DialogueRequest, "model" | "input">,
  price: { voices: readonly string[] },
): Promise<DesignedVoice[]> {
  const designed: DesignedVoice[] = [];
  const wanted = new Set(
    request.input.speakers
      .map((speaker) => speaker.voice_id)
      .filter((voice) => isDesignedVoiceId(voice)),
  );
  for (const voice of wanted) {
    const resolved = await resolveVoice(db, orgId, "gemini", voice, {
      model: request.model,
      voices: price.voices,
    });
    if (resolved.kind === "designed")
      designed.push({
        id: resolved.id,
        voice_id: resolved.voice_id,
        scope: resolved.scope,
      });
  }
  return designed;
}

const recordedVoices = z
  .array(z.object({ id: z.uuid(), voice_id: z.string() }))
  .max(100);

const logFailure = (
  log: (line: string) => void,
  jobId: string,
  voice?: string,
) =>
  log(
    JSON.stringify({
      event: "voice_use_record_failed",
      job_id: jobId,
      ...(voice ? { voice_id: voice } : {}),
    }),
  );

/**
 * After a TTS or dialogue job settled: record each designed voice of its
 * snapshot (`designed_voices`) as used, and Google's expiry as one year from
 * now, since synthesis resets it to a full year. Never throws: a failure is
 * logged and the settled job stays as it is. Returns the voices recorded.
 */
export async function recordDesignedVoiceUse(
  db: Pick<Pool, "query">,
  jobId: string,
  orgId: string,
  designedVoices: unknown,
  log: (line: string) => void = console.log,
) {
  const voices = recordedVoices.safeParse(designedVoices);
  if (!voices.success) {
    logFailure(log, jobId);
    return 0;
  }
  let recorded = 0;
  for (const voice of voices.data) {
    try {
      await db.query(
        "SELECT record_voice_use($1,$2) AS used, record_voice_expiry($1,$2,clock_timestamp() + interval '1 year') AS expiry",
        [orgId, voice.id],
      );
      recorded++;
    } catch {
      logFailure(log, jobId, voice.id);
    }
  }
  return recorded;
}

/** As recordDesignedVoiceUse, reading the org and voices from the job. */
export async function recordVoiceUse(
  db: Pick<Pool, "query">,
  jobId: string,
  log: (line: string) => void = console.log,
) {
  let row: { org_id: string; voices: unknown } | undefined;
  try {
    row = (
      await db.query<{ org_id: string; voices: unknown }>(
        "SELECT org_id, billing_details->'designed_voices' AS voices FROM jobs WHERE id=$1",
        [jobId],
      )
    ).rows[0];
  } catch {
    logFailure(log, jobId);
    return 0;
  }
  if (!row?.voices) return 0;
  return recordDesignedVoiceUse(db, jobId, row.org_id, row.voices, log);
}
