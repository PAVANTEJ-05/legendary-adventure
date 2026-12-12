/**
 * Voice design request contract (docs/plans/phase-6-voice-design.md, Decisions).
 * Limits match the voices table checks of migration 0023 and the Gemini voices
 * adapter (designVoiceRequest), so an admitted job never fails a database
 * check when its voice is recorded.
 */
import { z } from "zod";
import { designVoiceRequest } from "../../integrations/gemini/voices.js";
import {
  admissionResponse,
  normalizeContent,
  positiveDecimal,
} from "../../modules/jobs/contracts.js";

export const voiceDesignService = "voice_design";
export const voiceDesignLimits = {
  name: { min: 1, max: 60 },
  description: { min: 20, max: 1000 },
  variants: { min: 1, max: 3, default: 2 },
} as const;

/** voices_base_voice_check: a prebuilt voice name or a stored voice id. */
export const baseVoicePattern =
  /^(?:[A-Z][a-z]{1,31}|voice_[A-Za-z0-9_-]{1,190})$/;

/**
 * Text whose normalized form (normalizeContent) has min..max characters,
 * counted as Postgres counts them (code points), without NUL or lone
 * surrogates.
 */
const text = ({ min, max }: { min: number; max: number }) =>
  z
    .string()
    .max(max * 4)
    .refine((value) => {
      if (/[\x00\uD800-\uDFFF]/u.test(value)) return false;
      const length = [...normalizeContent(value)].length;
      return length >= min && length <= max;
    })
    // OpenAPI: the limits a client should apply (characters after trimming).
    .meta({ minLength: min, maxLength: max });

export const voiceDesignRequest = z.strictObject({
  service: z.literal(voiceDesignService),
  project_id: z.uuid().optional(),
  name: text(voiceDesignLimits.name),
  description: text(voiceDesignLimits.description),
  gender: designVoiceRequest.shape.gender,
  language_code: designVoiceRequest.shape.languageCode,
  base_voice: z.string().regex(baseVoicePattern).optional(),
  variants: z
    .number()
    .int()
    .min(voiceDesignLimits.variants.min)
    .max(voiceDesignLimits.variants.max)
    .default(voiceDesignLimits.variants.default),
});
export const voiceDesignAdmissionRequest = voiceDesignRequest.extend({
  max_authorized_credits: positiveDecimal,
});
export const voiceDesignEstimateResponse = z.object({
  estimated_credits: positiveDecimal,
  max_credits: positiveDecimal,
  pricing_version: z.number().int().positive(),
  per_item_credits: positiveDecimal,
  variants: z.number().int().min(1).max(3),
});
/** The existing job response plus the service (shared API contract). */
export const voiceDesignAdmissionResponse = admissionResponse.extend({
  service: z.literal(voiceDesignService),
});

export type VoiceDesignRequest = z.infer<typeof voiceDesignRequest>;
export type VoiceDesignAdmissionRequest = z.infer<
  typeof voiceDesignAdmissionRequest
>;

/** jobs.normalized_input of a voice_design job (read by begin_item_job and record_item_voice). */
export type VoiceDesignInput = {
  name: string;
  description: string;
  gender: string | null;
  language_code: string;
  base_voice: string | null;
};

export function normalizeVoiceDesign(request: VoiceDesignRequest): {
  project_id?: string;
  variants: number;
  input: VoiceDesignInput;
} {
  return {
    ...(request.project_id === undefined
      ? {}
      : { project_id: request.project_id.toLowerCase() }),
    variants: request.variants,
    input: {
      name: normalizeContent(request.name),
      description: normalizeContent(request.description),
      gender: request.gender ?? null,
      language_code: request.language_code,
      base_voice: request.base_voice ?? null,
    },
  };
}
