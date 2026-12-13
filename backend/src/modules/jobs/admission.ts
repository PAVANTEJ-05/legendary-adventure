import type { Pool, PoolClient } from "pg";
import { ApiError } from "../../common/api-error.js";
import {
  dialoguePricing,
  estimateDialogue,
  type DialoguePricing,
} from "../pricing/dialogue-estimate.js";
import type { DialogueRequest } from "./dialogue.js";
import { checkedPrice, estimateCredits } from "../pricing/estimate.js";
import {
  resolveDialogueVoices,
  resolveVoice,
} from "../../services/voice-design/resolve-voice.js";
import {
  normalizeRequest,
  type DialogueAdmissionRequest,
  type AdmissionRequest,
  type EstimateRequest,
  type OriginalGenerationInput,
} from "./contracts.js";
import {
  equalDigest,
  dialogueRequestDigest,
  requestDigest,
  type AdmissionSettings,
  type DigestKeys,
  type JobIdentity,
} from "./replay.js";

export type AdmissionConfig = {
  settings: AdmissionSettings;
  digests: DigestKeys;
};

export async function requireActiveProject(
  db: PoolClient,
  org: string,
  project?: string,
) {
  if (!project) return;
  const result = await db.query<{ status: string }>(
    "SELECT status FROM projects WHERE org_id=$1 AND id=$2 AND status <> 'DELETED' FOR SHARE",
    [org, project],
  );
  if (!result.rowCount)
    throw new ApiError(404, "NOT_FOUND", "Resource not found");
  if (result.rows[0].status !== "ACTIVE")
    throw new ApiError(409, "PROJECT_NOT_ACTIVE", "Project must be active");
}

async function priceRequest(
  db: PoolClient,
  request: EstimateRequest,
  org: string,
) {
  const result = await db.query(
    `SELECT r.id,r.model,r.provider,p.version,p.credits_per_unit::text,p.output_ms_per_input_token,
            p.provider_cost_micro_usd_per_unit::text,p.estimation_policy
     FROM pricing_rules r JOIN pricing_rule_ledger p ON p.pricing_rule_id=r.id
     WHERE r.service=$1 AND r.model=$2 AND r.provider IN ('mock','gemini') AND r.enabled
       AND r.billing_unit='PER_OUTPUT_MINUTE' AND p.created_at <= statement_timestamp()
       AND (p.estimation_policy->>'schema_version') IS DISTINCT FROM '2'
     ORDER BY p.version DESC LIMIT 1`,
    [request.service, request.model],
  );
  const price = checkedPrice(result.rows[0]);
  const voice = await resolveVoice(
    db,
    org,
    price.provider,
    request.input.voice_id,
    { model: price.model, voices: price.estimation_policy.voices },
  );
  return {
    price,
    ...estimateCredits(
      request.input,
      price,
      voice.kind === "designed" ? voice : undefined,
    ),
  };
}

export async function estimateJob(
  db: PoolClient,
  org: string,
  request: EstimateRequest,
) {
  await requireActiveProject(db, org, request.project_id);
  return (await priceRequest(db, request, org)).quote;
}

export async function admitJob(
  db: PoolClient,
  identity: JobIdentity,
  submitted: AdmissionRequest,
  { digests, settings }: AdmissionConfig,
) {
  const { org } = identity;
  const request = {
    ...normalizeRequest(submitted),
    max_authorized_credits: submitted.max_authorized_credits,
  };
  const existing = await replayJob(db, identity, (version) =>
    requestDigest(digests, version, identity, request),
  );
  if (existing) return existing;

  await requireActiveProject(db, org, request.project_id);
  await requireAdmissionRoom(db, org, settings);

  const { price, quote, snapshot, generationParameters } = await priceRequest(
    db,
    request,
    org,
  );
  await authorizeAdmission(
    db,
    price.provider,
    quote,
    request.max_authorized_credits,
  );

  const digest = requestDigest(digests, digests.current, identity, request);
  const original: OriginalGenerationInput = {
    schema_version: 1,
    text: submitted.input.text,
    style: submitted.input.style ?? null,
    voice_id: submitted.input.voice_id,
    model_id: price.model,
    parameters: generationParameters,
  };
  return reserveAdmission(db, identity, {
    project_id: request.project_id,
    service: request.service,
    input: request.input,
    original,
    digest,
    digestVersion: digests.current,
    price,
    quote,
    authorization: request.max_authorized_credits,
    snapshot,
    settings,
  });
}

type Quote = {
  estimated_credits: string;
  max_credits: string;
  /** Reserved at admission when less than max_credits (sfx, bgm). */
  reserve_credits?: string;
  pricing_version: number;
};

export async function replayJob(
  db: Pick<Pool, "query">,
  { org, user, key }: JobIdentity,
  digestForVersion: (version: number) => string,
) {
  const existing = (
    await db.query<{
      job_id: string;
      status: string;
      reserved_credits: string;
      settlement_status: string | null;
      request_digest: string;
      digest_key_version: number;
    }>(
      `SELECT j.id AS job_id,j.status,j.reserved_credits::text,c.status AS settlement_status,
            j.request_digest,j.digest_key_version
     FROM jobs j LEFT JOIN credit_reservations c ON c.job_id=j.id AND c.org_id=j.org_id
     WHERE j.org_id=$1 AND j.requested_by=$2 AND j.idempotency_key=$3`,
      [org, user, key],
    )
  ).rows[0];
  if (existing) {
    const { request_digest, digest_key_version, ...response } = existing;
    const digest = digestForVersion(digest_key_version);
    if (!equalDigest(request_digest, digest))
      throw new ApiError(
        409,
        "IDEMPOTENCY_CONFLICT",
        "Key already used for a different request",
      );
    if (!response.settlement_status)
      throw new ApiError(
        503,
        "RESERVATION_UNAVAILABLE",
        "Reservation is unavailable",
      );
    return { response, newlyAccepted: false };
  }

  return undefined;
}

/**
 * ACCEPTED or PROCESSING jobs an org may have at once, across all services.
 * The jobs_active_per_org_limit trigger of migration 0023 enforces the same
 * number in the database.
 */
export const MAX_ACTIVE_JOBS_PER_ORG = 3;
/** ACTIVE_JOB_LIMIT's message: the limit is shared by every service. */
export const activeJobLimitMessage = `You can run up to ${MAX_ACTIVE_JOBS_PER_ORG} generations at a time. Wait for one to finish, then try again.`;

// All job transitions affecting admission counts must also take the org lock.
export async function requireAdmissionRoom(
  db: PoolClient,
  org: string,
  settings: AdmissionSettings,
) {
  // active: the org already has MAX_ACTIVE_JOBS_PER_ORG active jobs.
  const { active, reconciling } = (
    await db.query<{ active: boolean; reconciling: number }>(
      `SELECT (SELECT count(*) FROM (SELECT 1 FROM jobs WHERE org_id=$1 AND status IN ('ACCEPTED','PROCESSING') LIMIT $3) busy) >= $3 AS active,
            (SELECT count(*)::int FROM (SELECT 1 FROM jobs WHERE org_id=$1 AND status='RECONCILING' LIMIT $2) pending) AS reconciling`,
      [org, settings.MAX_RECONCILING_JOBS_PER_ORG, MAX_ACTIVE_JOBS_PER_ORG],
    )
  ).rows[0];
  if (active)
    throw new ApiError(409, "ACTIVE_JOB_LIMIT", activeJobLimitMessage);
  if (reconciling >= settings.MAX_RECONCILING_JOBS_PER_ORG)
    throw new ApiError(
      409,
      "RECONCILING_JOB_LIMIT",
      "Too many jobs are reconciling",
    );
}

export async function authorizeAdmission(
  db: PoolClient,
  providerName: "mock" | "gemini" | "openrouter",
  quote: Quote,
  authorization: string,
) {
  await requireProvider(db, providerName);
  requireCreditAuthorization(quote, authorization);
}

async function requireProvider(
  db: PoolClient,
  providerName: "mock" | "gemini" | "openrouter",
) {
  const provider =
    providerName === "mock"
      ? await db.query<{ enabled: boolean }>(
          "SELECT lock_mock_provider() AS enabled",
        )
      : await db.query<{ enabled: boolean }>(
          "SELECT lock_generation_provider($1) AS enabled",
          [providerName],
        );
  if (!provider.rows[0].enabled)
    throw new ApiError(
      503,
      "PROVIDER_UNAVAILABLE",
      providerName === "openrouter"
        ? "Sound effects and Music are temporarily unavailable. Try again in 15 minutes or contact your admin."
        : "Generation is unavailable",
    );
}

function requireCreditAuthorization(quote: Quote, authorization: string) {
  if (BigInt(quote.max_credits) > BigInt(authorization))
    throw new ApiError(
      409,
      "ESTIMATE_CHANGED",
      "Current estimate exceeds credit authorization",
      { estimate: quote },
    );
}

export async function reserveAdmission(
  db: PoolClient,
  { org, user, key }: JobIdentity,
  {
    project_id,
    service,
    input,
    original,
    digest,
    digestVersion,
    price,
    quote,
    authorization,
    snapshot,
    settings,
  }: {
    project_id?: string;
    service: string;
    input: object;
    original: object;
    digest: string;
    digestVersion: number;
    price: { id: string; version: number };
    quote: Quote;
    authorization: string;
    snapshot: object;
    settings: AdmissionSettings;
  },
) {
  const { job_id } = (
    await db.query<{ job_id: string }>(
      `INSERT INTO jobs
       (org_id,project_id,requested_by,service,normalized_input,original_input,request_digest,digest_key_version,
        idempotency_key,pricing_rule_id,pricing_version,reserved_credits,max_authorized_credits,
        billing_details,dispatch_deadline)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,clock_timestamp()+make_interval(mins => $15))
     RETURNING id AS job_id`,
      [
        org,
        project_id ?? null,
        user,
        service,
        input,
        original,
        digest,
        digestVersion,
        key,
        price.id,
        price.version,
        quote.reserve_credits ?? quote.max_credits,
        authorization,
        snapshot,
        settings.JOB_DISPATCH_DEADLINE_MINUTES,
      ],
    )
  ).rows[0];
  const result = await db.query<{ reserved: boolean }>(
    "SELECT reserve_job_credits($1,$2) AS reserved",
    [job_id, org],
  );
  if (!result.rows[0].reserved)
    throw new ApiError(
      409,
      "INSUFFICIENT_CREDITS",
      "Insufficient available credits",
    );

  return {
    newlyAccepted: true,
    response: {
      job_id,
      status: "ACCEPTED",
      settlement_status: "RESERVED",
      reserved_credits: quote.reserve_credits ?? quote.max_credits,
    },
  };
}

export async function readDialoguePrice(
  db: PoolClient,
  request: DialogueRequest,
) {
  const result = await db.query<{
    id: string;
    version: number;
    estimation_policy: Record<string, unknown>;
    credits_per_unit: string;
    output_ms_per_input_token: number;
  }>(
    `SELECT r.id, p.version, p.estimation_policy, p.credits_per_unit::text, p.output_ms_per_input_token
     FROM pricing_rules r JOIN pricing_rule_ledger p ON p.pricing_rule_id=r.id
     WHERE r.service=$1 AND r.model=$2 AND r.provider='gemini' AND r.enabled
        AND r.billing_unit='PER_OUTPUT_MINUTE' AND p.created_at <= statement_timestamp()
        AND p.estimation_policy->>'schema_version'='2'
     ORDER BY p.version DESC LIMIT 1`,
    [request.service, request.model],
  );
  const row = result.rows[0];
  const price = dialoguePricing.safeParse(
    row && {
      version: row.version,
      voices: row.estimation_policy.voices,
      gemini: row.estimation_policy.gemini,
      limits: row.estimation_policy.limits,
    },
  );
  if (
    !price.success ||
    !row ||
    row.credits_per_unit !== "500" ||
    row.output_ms_per_input_token !== 550
  )
    throw new ApiError(503, "PRICING_UNAVAILABLE", "Pricing is unavailable");
  return { id: row.id, policy: price.data };
}

export async function recheckDialoguePrice(
  db: PoolClient,
  request: DialogueRequest,
  previous: { id: string; policy: DialoguePricing },
) {
  const current = await readDialoguePrice(db, request);
  if (
    current.id !== previous.id ||
    current.policy.version !== previous.policy.version
  )
    throw new ApiError(
      409,
      "ESTIMATE_CHANGED",
      "Pricing changed. Request a fresh quote.",
    );
  return current;
}

export function replayDialogue(
  db: Pick<Pool, "query">,
  identity: JobIdentity,
  request: DialogueAdmissionRequest,
  digests: DigestKeys,
) {
  return replayJob(db, identity, (version) =>
    dialogueRequestDigest(
      digests,
      version,
      identity,
      request,
      request.max_authorized_credits,
    ),
  );
}

export async function admitDialogueJob(
  db: PoolClient,
  identity: JobIdentity,
  submitted: DialogueAdmissionRequest,
  config: AdmissionConfig,
  previous: { id: string; policy: DialoguePricing },
  counts: readonly number[],
) {
  const existing = await replayDialogue(
    db,
    identity,
    submitted,
    config.digests,
  );
  if (existing) return existing;
  await requireActiveProject(
    db,
    identity.org,
    submitted.project_id?.toLowerCase(),
  );
  await requireAdmissionRoom(db, identity.org, config.settings);
  const locked = await db.query<{ enabled: boolean }>(
    "SELECT lock_dialogue_pricing_rule($1) AS enabled",
    [previous.id],
  );
  if (!locked.rows[0]?.enabled)
    throw new ApiError(503, "PRICING_UNAVAILABLE", "Pricing is unavailable");
  await requireProvider(db, "gemini");
  const { id, policy } = await recheckDialoguePrice(db, submitted, previous);
  const { quote, snapshot, request } = estimateDialogue(
    submitted,
    policy,
    counts,
    undefined,
    await resolveDialogueVoices(db, identity.org, submitted, policy),
  );
  requireCreditAuthorization(quote, submitted.max_authorized_credits);
  return reserveAdmission(db, identity, {
    project_id: request.project_id,
    service: request.service,
    input: request.input,
    original: {
      schema_version: 2,
      input: submitted.input,
      model_id: submitted.model,
    },
    digest: dialogueRequestDigest(
      config.digests,
      config.digests.current,
      identity,
      request,
      submitted.max_authorized_credits,
    ),
    digestVersion: config.digests.current,
    price: { id, version: policy.version },
    quote,
    authorization: submitted.max_authorized_credits,
    snapshot,
    settings: config.settings,
  });
}
