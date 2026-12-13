/**
 * Sound effects (sfx) and Music (bgm) request contract
 * (docs/plans/phase-8-sfx-music.md, "API contract"). Text prompts only.
 */
import { z } from "zod";
import {
  admissionResponse,
  normalizeContent,
  positiveDecimal,
} from "../../modules/jobs/contracts.js";

export const audioServices = ["sfx", "bgm"] as const;
export type AudioService = (typeof audioServices)[number];

/** Prompt length in characters: Music takes up to 10 000 (operator, 2026-12-13). */
export const audioPromptLimits: Record<
  AudioService,
  { min: number; max: number }
> = {
  sfx: { min: 3, max: 1000 },
  bgm: { min: 3, max: 10_000 },
};

/**
 * The clip length a user may ask for, in whole seconds, and the padding held
 * past it (operator, 2026-12-13): Sound effects 1-40 s holding t+5 s, Music
 * 20-180 s holding t+10 s. Music stops at 3 minutes (operator, 2026-12-13):
 * one call may take 180 s, and a minute of Music took 35-86 s to generate, so
 * longer lengths would mostly time out (refunded late, possibly still billed
 * by OpenRouter). No length asked ("Auto") holds the price's max_output_ms and
 * puts no length in the prompt.
 */
export const audioDurationLimits: Record<
  AudioService,
  { min: number; max: number; padding: number }
> = {
  sfx: { min: 1, max: 40, padding: 5 },
  bgm: { min: 20, max: 180, padding: 10 },
};

/**
 * The held length in ms: the asked length plus its padding, at most the
 * provider's maximum; without one, the price's default hold.
 */
export function heldOutputMs(
  service: AudioService,
  durationSeconds: number | undefined,
  policy: { max_output_ms: number; provider_max_output_ms: number },
) {
  if (durationSeconds === undefined) return policy.max_output_ms;
  return Math.min(
    (durationSeconds + audioDurationLimits[service].padding) * 1000,
    policy.provider_max_output_ms,
  );
}

/** Catalog wording per service. */
export const audioServiceText: Record<
  AudioService,
  { asset: string; summary: string; disabled: string }
> = {
  sfx: {
    asset: "Sound effect",
    summary: "Sound effects from a description",
    disabled: "Sound effects are not enabled",
  },
  bgm: {
    asset: "Music",
    summary: "Music from a description",
    disabled: "Music is not enabled",
  },
};

/**
 * Text whose normalized form has min..max characters, counted as Postgres
 * counts them (code points), without NUL or lone surrogates.
 */
function promptOf(service: AudioService) {
  const { min, max } = audioPromptLimits[service];
  return z
    .string()
    .max(max * 4)
    .refine((value) => {
      if (/[\x00\uD800-\uDFFF]/u.test(value)) return false;
      const length = [...normalizeContent(value)].length;
      return length >= min && length <= max;
    })
    .meta({ minLength: min, maxLength: max });
}

export function audioRequest<S extends AudioService>(service: S) {
  const { min, max } = audioDurationLimits[service];
  return z.strictObject({
    service: z.literal(service),
    project_id: z.uuid().optional(),
    prompt: promptOf(service),
    duration_seconds: z
      .number()
      .int()
      .min(min)
      .max(max)
      .optional()
      .describe(
        "The clip length to ask for, in seconds. Omitted: no length is asked and the default length is held",
      ),
  });
}
export function audioAdmissionRequest<S extends AudioService>(service: S) {
  return audioRequest(service).extend({
    max_authorized_credits: positiveDecimal,
  });
}

export type AudioRequest = {
  service: AudioService;
  project_id?: string | undefined;
  prompt: string;
  duration_seconds?: number | undefined;
};
export type AudioAdmissionRequest = AudioRequest & {
  max_authorized_credits: string;
};

export const audioEstimateResponse = z.object({
  estimated_credits: positiveDecimal.describe(
    "Reserved at admission: the held length (max_output_ms)",
  ),
  max_credits: positiveDecimal.describe(
    "The most the job can be charged (provider_max_output_ms); authorize at least this",
  ),
  pricing_version: z.number().int().positive(),
  credits_per_minute: positiveDecimal,
  max_output_ms: z
    .number()
    .int()
    .positive()
    .describe("The held length; a longer clip is charged per minute past it"),
  provider_max_output_ms: z.number().int().positive(),
});
export const audioAdmissionResponse = admissionResponse.extend({
  service: z.enum(audioServices),
});

/** jobs.normalized_input of an sfx or bgm job. */
export type AudioInput = { prompt: string; duration_seconds?: number };

export function normalizeAudio(request: AudioRequest): {
  project_id?: string;
  input: AudioInput;
} {
  return {
    ...(request.project_id === undefined
      ? {}
      : { project_id: request.project_id.toLowerCase() }),
    input: {
      prompt: normalizeContent(request.prompt),
      ...(request.duration_seconds === undefined
        ? {}
        : { duration_seconds: request.duration_seconds }),
    },
  };
}

/**
 * The prompt sent to Seed Audio, which has no length parameter: the user's
 * description, plus the length they asked for, if any (operator, 2026-12-13).
 * Whatever comes back is kept and charged by its length.
 */
export function providerPrompt(input: AudioInput) {
  return input.duration_seconds === undefined
    ? input.prompt
    : `${input.prompt}\n\nLength: ${input.duration_seconds} seconds.`;
}
