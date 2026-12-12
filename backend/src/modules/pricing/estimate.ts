import { z } from "zod";
import { maxWavDurationMs } from "../audio/mock-wav.js";
import { ApiError } from "../../common/api-error.js";
import {
  maxPgBigint,
  positiveDecimal,
  ttsWavMimeType,
  voiceId,
  type EstimateRequest,
  type OriginalGenerationInput,
} from "../jobs/contracts.js";

const nonnegativeDecimal = z.union([z.literal("0"), positiveDecimal]);
export const geminiModel = "gemini-3.8-flash-tts";
/** Built-in Gemini voices a single-voice TTS job may use. */
export const geminiVoices: readonly string[] = ["Kore"];
/** Models that accept a designed voice (`voice_...`) in speech_config. */
export const designedVoiceModels: readonly string[] = [
  geminiModel,
  "gemini-3.8-flash-lite-tts",
];
export const isDesignedVoiceId = (voice: string) => voice.startsWith("voice_");
/**
 * A designed voice that find_usable_voice authorized at admission: `id` is
 * the voices row, `voice_id` the provider id. Persisted in the pricing
 * snapshot as `designed_voices`, so the Worker never decides again.
 */
export type DesignedVoice = {
  id: string;
  voice_id: string;
  scope: "ORG" | "GLOBAL";
};
export const geminiRateCard = z.strictObject({
  input_micro_usd_per_million: positiveDecimal,
  output_micro_usd_per_million: positiveDecimal,
  valid_until: z.iso.datetime(),
  max_output_tokens: z.number().int().min(1).max(3000),
});
export const mockPricingPolicy = z.strictObject({
  schema_version: z.literal(1),
  voices: z.array(voiceId).min(1).max(100),
  max_input_bytes: z.number().int().min(1).max(16_384),
  max_output_ms: z.number().int().min(1).max(3_600_000),
  input_credits_per_thousand: nonnegativeDecimal,
  input_micro_usd_per_thousand: nonnegativeDecimal,
  fixed_fee_credits: nonnegativeDecimal,
  fixed_fee_micro_usd: nonnegativeDecimal,
  reservation_buffer_bps: z.number().int().min(0).max(10_000),
});
const priceSchema = z.object({
  id: z.uuid(),
  model: z.string(),
  version: z.number().int().positive(),
  credits_per_unit: positiveDecimal,
  output_ms_per_input_token: z.number().int().positive(),
  provider_cost_micro_usd_per_unit: nonnegativeDecimal,
  provider: z.enum(["mock", "gemini"]).default("mock"),
  estimation_policy: mockPricingPolicy.extend({
    gemini: geminiRateCard.optional(),
  }),
});
export type Price = z.infer<typeof priceSchema>;
export function checkedPrice(row: unknown): Price {
  const price = priceSchema.safeParse(row);
  if (!price.success)
    throw new ApiError(503, "PRICING_UNAVAILABLE", "Pricing is unavailable");
  return price.data;
}

const ceil = (value: bigint, divisor: bigint) =>
  (value + divisor - 1n) / divisor;

export function estimateCredits(
  input: EstimateRequest["input"],
  price: Price,
  designed?: DesignedVoice,
) {
  const policy = price.estimation_policy;
  const rates = policy.gemini;
  if (
    price.provider === "gemini" &&
    (price.model !== geminiModel ||
      !rates ||
      Date.parse(rates.valid_until) <= Date.now())
  )
    throw new ApiError(503, "PRICING_UNAVAILABLE", "Pricing is unavailable");
  const designedVoice =
    designed?.voice_id === input.voice_id &&
    isDesignedVoiceId(input.voice_id) &&
    price.provider === "gemini" &&
    designedVoiceModels.includes(price.model);
  if (
    !designedVoice &&
    (!policy.voices.includes(input.voice_id) ||
      (price.provider === "gemini" && !geminiVoices.includes(input.voice_id)))
  )
    throw new ApiError(
      400,
      "VOICE_UNAVAILABLE",
      "Voice is unavailable for this model",
    );

  // UTF-8 length is a heuristic for the customer estimate, not provider usage.
  const inputUnits = BigInt(
    Buffer.byteLength(input.text) + Buffer.byteLength(input.style ?? ""),
  );
  const outputMs = inputUnits * BigInt(price.output_ms_per_input_token);
  if (
    inputUnits > BigInt(policy.max_input_bytes) ||
    outputMs > BigInt(Math.min(policy.max_output_ms, maxWavDurationMs))
  )
    throw new ApiError(400, "MODEL_INPUT_LIMIT", "Input exceeds model limits");

  const expected =
    ceil(inputUnits * BigInt(policy.input_credits_per_thousand), 1_000n) +
    ceil(outputMs * BigInt(price.credits_per_unit), 60_000n) +
    BigInt(policy.fixed_fee_credits);
  const maximum = ceil(
    expected * BigInt(10_000 + policy.reservation_buffer_bps),
    10_000n,
  );
  const providerEstimate =
    price.provider === "gemini" && rates
      ? geminiExpense(rates, 8192, 16384)
      : ceil(inputUnits * BigInt(policy.input_micro_usd_per_thousand), 1_000n) +
        ceil(
          outputMs * BigInt(price.provider_cost_micro_usd_per_unit),
          60_000n,
        ) +
        BigInt(policy.fixed_fee_micro_usd);
  if (maximum > maxPgBigint || providerEstimate > maxPgBigint)
    throw new ApiError(503, "PRICING_UNAVAILABLE", "Pricing is unavailable");

  const quote = {
    estimated_credits: expected.toString(),
    max_credits: maximum.toString(),
    pricing_version: price.version,
  };
  const generationParameters: OriginalGenerationInput["parameters"] =
    price.provider === "gemini" && rates
      ? {
          response_mime_type: ttsWavMimeType,
          max_output_tokens: rates.max_output_tokens,
        }
      : { response_mime_type: ttsWavMimeType, duration_ms: Number(outputMs) };
  return {
    quote,
    generationParameters,
    snapshot: {
      ...quote,
      schema_version: 1,
      provider: price.provider,
      model: price.model,
      billing_unit: "PER_OUTPUT_MINUTE",
      credits_per_unit: price.credits_per_unit,
      output_ms_per_input_token: price.output_ms_per_input_token,
      provider_cost_micro_usd_per_unit: price.provider_cost_micro_usd_per_unit,
      estimation_policy: policy,
      estimated_input_units: inputUnits.toString(),
      estimated_output_ms: outputMs.toString(),
      estimated_provider_micro_usd: providerEstimate.toString(),
      ...(designedVoice && designed
        ? {
            designed_voices: [
              {
                id: designed.id,
                voice_id: designed.voice_id,
                scope: designed.scope,
              },
            ],
          }
        : {}),
    },
  };
}

export function geminiExpense(
  rates: z.infer<typeof geminiRateCard>,
  inputTokens: number,
  outputTokens: number,
) {
  return ceil(
    BigInt(inputTokens) * BigInt(rates.input_micro_usd_per_million) +
      BigInt(outputTokens) * BigInt(rates.output_micro_usd_per_million),
    1_000_000n,
  );
}
