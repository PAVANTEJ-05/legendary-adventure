/**
 * Voice design pricing: credits_per_unit (1200 at launch) per created sample,
 * quoted and reserved for every requested variant. Settlement (settle_item_job)
 * charges only the samples actually created.
 */
import type { PoolClient } from "pg";
import { z } from "zod";
import { ApiError } from "../../common/api-error.js";
import { designVoiceRequest } from "../../integrations/gemini/voices.js";
import { requireActiveProject } from "../../modules/jobs/admission.js";
import { maxPgBigint, positiveDecimal } from "../../modules/jobs/contracts.js";
import {
  normalizeVoiceDesign,
  voiceDesignService,
  type VoiceDesignRequest,
} from "./contract.js";

/**
 * Platform-budget hold per provider call when the price sets none. The one
 * live sample cost about 12 900 micro-USD at the January 2027 rates; the
 * operator chose a fixed hold over modelling the variance.
 */
export const defaultItemExposureMicroUsd = "50000";
/** Gemini 3.8 Flash TTS Standard rates from 2027-01-01 (docs/provider-spikes.md). */
export const defaultVoiceDesignRates = {
  input_micro_usd_per_million: "1000000",
  output_micro_usd_per_million: "18000000",
} as const;

const unavailable = () =>
  new ApiError(503, "PRICING_UNAVAILABLE", "Pricing is unavailable");

const voiceModel = /^[a-z0-9][a-z0-9.-]{0,99}$/; // voices_model_check
const voiceDesignPrice = z.object({
  id: z.uuid(),
  version: z.number().int().positive(),
  provider: z.enum(["mock", "gemini"]),
  model: z.string().regex(voiceModel),
  credits_per_unit: positiveDecimal,
  estimation_policy: z.object({
    // begin_item_job caps items at least(max_items, 100).
    max_items: z.number().int().min(1).max(100),
    item_exposure_micro_usd: positiveDecimal.optional(),
    rates: z
      .strictObject({
        input_micro_usd_per_million: positiveDecimal,
        output_micro_usd_per_million: positiveDecimal,
      })
      .optional(),
  }),
});
export type VoiceDesignPrice = z.infer<typeof voiceDesignPrice>;

/**
 * The latest effective version of the one enabled voice_design rule. None,
 * several, or a malformed one: 503 PRICING_UNAVAILABLE.
 */
export async function readVoiceDesignPrice(
  db: PoolClient,
): Promise<VoiceDesignPrice> {
  const result = await db.query(
    `SELECT DISTINCT ON (r.id) r.id,r.provider,r.model,p.version,p.credits_per_unit::text,p.estimation_policy
     FROM pricing_rules r JOIN pricing_rule_ledger p ON p.pricing_rule_id=r.id
     WHERE r.service=$1 AND r.billing_unit='PER_ITEM' AND r.enabled
       AND r.provider IN ('mock','gemini') AND p.created_at <= statement_timestamp()
     ORDER BY r.id, p.version DESC`,
    [voiceDesignService],
  );
  if (result.rows.length !== 1) throw unavailable();
  const price = voiceDesignPrice.safeParse(result.rows[0]);
  if (
    !price.success ||
    (price.data.provider === "gemini" &&
      !designVoiceRequest.shape.model.safeParse(price.data.model).success)
  )
    throw unavailable();
  return price.data;
}

/** The quote for `variants` samples, in the existing estimate response shape. */
export function quoteVoiceDesign(price: VoiceDesignPrice, variants: number) {
  if (variants > price.estimation_policy.max_items)
    throw new ApiError(
      400,
      "MODEL_INPUT_LIMIT",
      "Too many variants for this model",
    );
  const credits = BigInt(price.credits_per_unit) * BigInt(variants);
  if (credits > maxPgBigint) throw unavailable();
  return {
    estimated_credits: credits.toString(),
    max_credits: credits.toString(),
    pricing_version: price.version,
    per_item_credits: price.credits_per_unit,
    variants,
  };
}

/** jobs.billing_details of a voice_design job (schema 3, read by begin_item_job). */
export function voiceDesignBilling(price: VoiceDesignPrice, variants: number) {
  const policy = price.estimation_policy;
  return {
    schema_version: 3,
    provider: price.provider,
    model: price.model,
    items: variants,
    item_exposure_micro_usd:
      policy.item_exposure_micro_usd ?? defaultItemExposureMicroUsd,
    rates: policy.rates ?? defaultVoiceDesignRates,
  };
}

/**
 * A stored base voice (voice_...) must be ACTIVE and usable by the org: its
 * own or a GLOBAL voice of the same provider. begin_item_job checks again at
 * submission. A prebuilt name is left to the provider.
 */
export async function requireBaseVoice(
  db: PoolClient,
  org: string,
  provider: string,
  baseVoice: string | null,
) {
  if (!baseVoice?.startsWith("voice_")) return;
  const result = await db.query<{ voice: object | null }>(
    "SELECT find_usable_voice($1,$2,$3) AS voice",
    [org, provider, baseVoice],
  );
  if (!result.rows[0]?.voice)
    throw new ApiError(
      400,
      "BASE_VOICE_UNAVAILABLE",
      "Base voice is unavailable",
    );
}

export async function estimateVoiceDesign(
  db: PoolClient,
  org: string,
  request: VoiceDesignRequest,
) {
  const normalized = normalizeVoiceDesign(request);
  await requireActiveProject(db, org, normalized.project_id);
  const price = await readVoiceDesignPrice(db);
  const quote = quoteVoiceDesign(price, normalized.variants);
  await requireBaseVoice(db, org, price.provider, normalized.input.base_voice);
  return quote;
}
