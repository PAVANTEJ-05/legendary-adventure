/**
 * SFX and Music pricing (docs/plans/phase-8-sfx-music.md, "Billing"): a hold
 * of the asked length plus its padding (or max_output_ms when none is asked)
 * at credits_per_unit per minute, reserved at admission; close_item_job charges the measured clip, refunding what is under
 * the hold and taking what is over it from the balance, up to the provider's
 * maximum length (the credits the user authorizes).
 */
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { ApiError } from "../../common/api-error.js";
import {
  providerMaxOutputMs,
  seedAudioModel,
} from "../../integrations/openrouter/audio.js";
import { requireActiveProject } from "../../modules/jobs/admission.js";
import { maxPgBigint, positiveDecimal } from "../../modules/jobs/contracts.js";
import {
  audioDurationLimits,
  audioPromptLimits,
  audioServiceText,
  heldOutputMs,
  normalizeAudio,
  type AudioRequest,
  type AudioService,
} from "./contract.js";

const unavailable = () =>
  new ApiError(503, "PRICING_UNAVAILABLE", "Pricing is unavailable");

const audioPrice = z.object({
  id: z.uuid(),
  version: z.number().int().positive(),
  provider: z.literal("openrouter"),
  model: z.literal(seedAudioModel),
  credits_per_unit: positiveDecimal,
  /** micro-USD per output minute, OpenRouter's fee included. */
  provider_cost_micro_usd_per_unit: z.string().regex(/^[0-9]{1,19}$/),
  estimation_policy: z.object({
    max_output_ms: z.number().int().min(1000).max(providerMaxOutputMs),
    provider_max_output_ms: z
      .number()
      .int()
      .min(1000)
      .max(providerMaxOutputMs)
      .default(providerMaxOutputMs),
  }),
});
export type AudioPrice = z.infer<typeof audioPrice>;

const priceQuery = `SELECT DISTINCT ON (r.id) r.id,r.provider,r.model,p.version,p.credits_per_unit::text,
       p.provider_cost_micro_usd_per_unit::text,p.estimation_policy
     FROM pricing_rules r JOIN pricing_rule_ledger p ON p.pricing_rule_id=r.id
     WHERE r.service=$1 AND r.billing_unit='PER_OUTPUT_MINUTE' AND r.enabled
       AND r.provider='openrouter' AND p.created_at <= statement_timestamp()
     ORDER BY r.id, p.version DESC`;

/**
 * The latest effective version of the one enabled rule of `service`. None,
 * several, or a malformed one: 503 PRICING_UNAVAILABLE.
 */
export async function readAudioPrice(
  db: Pick<PoolClient, "query">,
  service: AudioService,
): Promise<AudioPrice> {
  const result = await db.query(priceQuery, [service]);
  if (result.rows.length !== 1) throw unavailable();
  const price = audioPrice.safeParse(result.rows[0]);
  if (!price.success) throw unavailable();
  return price.data;
}

/** ceil(ms x credits per minute / 60 000), as BILLING_PROTOCOL §3 rounds. */
export function creditsForMs(ms: number, creditsPerMinute: string) {
  const numerator = BigInt(ms) * BigInt(creditsPerMinute);
  return (numerator + 59_999n) / 60_000n;
}

/**
 * The quote: estimated_credits is the hold reserved at admission (the held
 * length, heldOutputMs); max_credits is the most the job can be charged (the
 * provider's maximum length), which the user must authorize.
 */
export function quoteAudio(
  price: AudioPrice,
  holdMs: number = price.estimation_policy.max_output_ms,
) {
  const policy = price.estimation_policy;
  const hold = creditsForMs(holdMs, price.credits_per_unit);
  const max = creditsForMs(
    Math.max(policy.provider_max_output_ms, holdMs),
    price.credits_per_unit,
  );
  if (hold < 1n || max > maxPgBigint) throw unavailable();
  return {
    estimated_credits: hold.toString(),
    max_credits: max.toString(),
    reserve_credits: hold.toString(),
    pricing_version: price.version,
    credits_per_minute: price.credits_per_unit,
    max_output_ms: holdMs,
    provider_max_output_ms: policy.provider_max_output_ms,
  };
}

/**
 * jobs.billing_details of an sfx or bgm job (schema 3, read by begin_item_job):
 * one call; its provider-budget hold is the expected cost of the held length
 * (operator, 2026-12-13: count the expected cost, not the 6-minute worst
 * case), so a longer clip may commit more than it held.
 */
export function audioBilling(
  price: AudioPrice,
  holdMs: number = price.estimation_policy.max_output_ms,
) {
  const policy = price.estimation_policy;
  const exposure =
    (BigInt(holdMs) * BigInt(price.provider_cost_micro_usd_per_unit) +
      59_999n) /
    60_000n;
  return {
    schema_version: 3,
    provider: price.provider,
    model: price.model,
    items: 1,
    item_exposure_micro_usd: (exposure > 0n ? exposure : 1n).toString(),
    max_output_ms: holdMs,
    provider_max_output_ms: policy.provider_max_output_ms,
    // The cost of a clip when OpenRouter's generation lookup has none.
    rates: {
      provider_micro_usd_per_minute: price.provider_cost_micro_usd_per_unit,
    },
  };
}

export async function estimateAudio(
  db: PoolClient,
  org: string,
  request: AudioRequest,
) {
  const normalized = normalizeAudio(request);
  await requireActiveProject(db, org, normalized.project_id);
  const price = await readAudioPrice(db, request.service);
  // reserve_credits is admission's; the estimate shows it as estimated_credits.
  const estimate: Partial<ReturnType<typeof quoteAudio>> = quoteAudio(
    price,
    heldOutputMs(
      request.service,
      normalized.input.duration_seconds,
      price.estimation_policy,
    ),
  );
  delete estimate.reserve_credits;
  return estimate;
}

/** This service's GET /v1/catalog entry: enabled when exactly one rule is on. */
export async function audioCatalogEntry(
  db: Pick<Pool, "query">,
  service: AudioService,
) {
  const result = await db.query(priceQuery, [service]);
  const price =
    result.rows.length === 1 ? audioPrice.safeParse(result.rows[0]) : null;
  if (!price?.success) return { service, enabled: false, models: [] };
  return {
    service,
    enabled: true,
    models: [
      {
        id: price.data.model,
        label: "Seed Audio 1.5",
        summary: audioServiceText[service].summary,
        billing_unit: "minute" as const,
        credits_per_unit: price.data.credits_per_unit,
        limits: {
          prompt: { ...audioPromptLimits[service] },
          // The held length when no length is asked.
          max_output_ms: price.data.estimation_policy.max_output_ms,
          duration_seconds: {
            min: audioDurationLimits[service].min,
            max: audioDurationLimits[service].max,
          },
          padding_seconds: audioDurationLimits[service].padding,
        },
      },
    ],
  };
}
