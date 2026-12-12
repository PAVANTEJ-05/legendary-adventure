import { z } from "zod";
import { ApiError } from "../../common/api-error.js";
import { maxPgBigint } from "../jobs/contracts.js";
import {
  dialogueLimits,
  dialogueTurnCeiling,
  geminiDialoguePayload,
  normalizeDialogue,
  type DialogueRequest,
} from "../jobs/dialogue.js";
import {
  designedVoiceModels,
  geminiExpense,
  geminiRateCard,
  isDesignedVoiceId,
  type DesignedVoice,
} from "./estimate.js";

export const maxProviderInputTokens = 8192;
export const maxProviderOutputTokens = 13926;
export const fullGeminiOutputTokens = 16_384;
export const maxProviderPayloadBytes = 32768;

export const dialogueRateCard = geminiRateCard.extend({
  max_output_tokens: z.number().int().min(1).max(maxProviderOutputTokens),
  modeled_output_tokens: z.literal(fullGeminiOutputTokens).optional(),
});
export const dialoguePricing = z.strictObject({
  version: z.number().int().positive(),
  voices: z.array(z.string()).min(1).max(100),
  gemini: dialogueRateCard,
  limits: dialogueLimits,
});
export type DialoguePricing = z.infer<typeof dialoguePricing>;

const exceedsLimit = () =>
  new ApiError(400, "MODEL_INPUT_LIMIT", "Dialogue exceeds model limits");

/**
 * `designed`: the designed voices find_usable_voice authorized for this org
 * (resolveDialogueVoices). Any other voice must be in the price's list.
 */
export function countableDialogue(
  input: DialogueRequest,
  price: DialoguePricing,
  now = Date.now(),
  designed: readonly DesignedVoice[] = [],
) {
  if (Date.parse(price.gemini.valid_until) <= now)
    throw new ApiError(503, "PRICING_UNAVAILABLE", "Pricing is unavailable");
  const request = normalizeDialogue(input);
  const { speakers, turns } = request.input;
  if (
    turns.length > Math.min(price.limits.maxTurns, dialogueTurnCeiling) ||
    speakers.length > turns.length
  )
    throw exceedsLimit();
  const used = new Set(turns.map((turn) => turn.speaker));
  const configured = new Set(speakers.map((speaker) => speaker.id));
  if (
    configured.size !== speakers.length ||
    used.size !== configured.size ||
    speakers.some((speaker) => !used.has(speaker.id))
  )
    throw new ApiError(
      400,
      "INVALID_REQUEST",
      "Dialogue speaker assignments are invalid",
    );
  const usable = (voice: string) =>
    price.voices.includes(voice) ||
    (isDesignedVoiceId(voice) &&
      designedVoiceModels.includes(request.model) &&
      designed.some((entry) => entry.voice_id === voice));
  if (speakers.some(({ voice_id }) => !usable(voice_id)))
    throw new ApiError(
      400,
      "VOICE_UNAVAILABLE",
      "Voice is unavailable for this model",
    );
  if (
    turns.some(
      (_turn, index) =>
        Buffer.byteLength(
          JSON.stringify(
            geminiDialoguePayload(request, index, index + 1, outputCap(1)),
          ),
        ) > maxProviderPayloadBytes,
    )
  )
    throw exceedsLimit();
  return request;
}

const outputCap = (tokens: number) => Math.ceil((tokens * 550 * 26) / 1000);

function freezePlan<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const field of Object.values(value)) freezePlan(field);
    Object.freeze(value);
  }
  return value;
}

/** The designed voices the speakers use, for the snapshot (none: no key). */
function designedVoicesUsed(
  request: DialogueRequest,
  designed: readonly DesignedVoice[],
) {
  const used = designed
    .filter(
      (entry, index) =>
        designed.findIndex((other) => other.voice_id === entry.voice_id) ===
          index &&
        request.input.speakers.some(
          (speaker) => speaker.voice_id === entry.voice_id,
        ),
    )
    .map(({ id, voice_id, scope }) => ({ id, voice_id, scope }));
  return used.length ? { designed_voices: used } : {};
}

const counterUnavailable = () =>
  new ApiError(503, "TOKEN_COUNT_UNAVAILABLE", "Could not estimate speech");

export function estimateDialogue(
  input: DialogueRequest,
  price: DialoguePricing,
  spokenCounts: readonly number[],
  now = Date.now(),
  designed: readonly DesignedVoice[] = [],
) {
  const request = countableDialogue(input, price, now, designed);
  const { turns } = request.input;
  if (spokenCounts.length !== turns.length) throw counterUnavailable();
  let total = 0;
  const bySpeaker = new Map<string, number>();
  for (const [index, { speaker }] of turns.entries()) {
    const count = spokenCounts[index];
    if (!Number.isSafeInteger(count) || count < 1) throw counterUnavailable();
    const speakerTotal = (bySpeaker.get(speaker) ?? 0) + count;
    total += count;
    if (speakerTotal > 218 || total > 981) throw exceedsLimit();
    bySpeaker.set(speaker, speakerTotal);
  }

  const voiceById = new Map(
    request.input.speakers.map(({ id, voice_id }) => [id, voice_id]),
  );
  const calls = [];
  let jobExposure = 0n;
  for (let start = 0; start < turns.length; ) {
    let end = start;
    let tokens = 0;
    const speakers = new Set<string>();
    while (end < turns.length) {
      const speaker = turns[end].speaker;
      const candidateTokens = tokens + spokenCounts[end];
      const maxOutputTokens = outputCap(candidateTokens);
      if (
        (!speakers.has(speaker) && speakers.size === 2) ||
        maxOutputTokens > price.gemini.max_output_tokens ||
        Buffer.byteLength(
          JSON.stringify(
            geminiDialoguePayload(request, start, end + 1, maxOutputTokens),
          ),
        ) > maxProviderPayloadBytes
      )
        break;
      tokens = candidateTokens;
      speakers.add(speaker);
      end++;
    }
    if (end === start || calls.length >= price.limits.maxCalls)
      throw exceedsLimit();
    const maxOutputTokens = outputCap(tokens);
    const forecast = geminiExpense(
      price.gemini,
      maxProviderInputTokens,
      maxOutputTokens,
    );
    const maximum = geminiExpense(
      price.gemini,
      maxProviderInputTokens,
      price.gemini.modeled_output_tokens ?? maxOutputTokens,
    );
    const buffered = 2n * forecast;
    const exposure = buffered > maximum ? buffered : maximum;
    jobExposure += exposure;
    calls.push({
      start_turn: start,
      end_turn: end,
      voice_ids: [...speakers].map((speaker) => voiceById.get(speaker)!),
      estimated_ms: tokens * 550,
      estimated_input_tokens: maxProviderInputTokens,
      max_input_tokens: maxProviderInputTokens,
      estimated_output_tokens: maxOutputTokens,
      forecast_micro_usd: forecast.toString(),
      max_output_tokens: maxOutputTokens,
      modeled_maximum_micro_usd: maximum.toString(),
      exposure_micro_usd: exposure.toString(),
    });
    start = end;
  }
  if (jobExposure > maxPgBigint)
    throw new ApiError(503, "PRICING_UNAVAILABLE", "Pricing is unavailable");

  const estimatedMs = total * 550;
  const hold = Math.ceil((estimatedMs * 500) / 60000).toString();
  const quote = {
    estimated_credits: hold,
    max_credits: hold,
    pricing_version: price.version,
  };
  return freezePlan({
    quote,
    request,
    snapshot: {
      ...quote,
      schema_version: 2,
      provider: "gemini",
      model: request.model,
      credits_per_unit: "500",
      estimated_output_ms: estimatedMs,
      estimated_provider_micro_usd: jobExposure.toString(),
      continuation_minutes: price.limits.continuationMinutes,
      policy: structuredClone(price),
      calls,
      ...designedVoicesUsed(request, designed),
    },
  });
}
