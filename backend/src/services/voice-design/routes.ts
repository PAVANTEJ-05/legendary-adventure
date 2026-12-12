/**
 * Voices, catalog and admin voice routes (docs/plans/phase-6-voice-design.md,
 * "API contract"). Mounted at the end of the phase2 router, so every request
 * here has already passed its token check, the `/orgs/:orgId` membership
 * check (res.locals.org) or the `/admin` platform-admin gate.
 *
 * The runtime role reads voices through its column-level SELECT grant and
 * changes them only through the 0023 SECURITY DEFINER functions.
 */
import { Router } from "express";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { ApiError } from "../../common/api-error.js";
import { transaction } from "../../database/client.js";
import {
  dialogueLimits,
  dialogueTurnCeiling,
} from "../../modules/jobs/dialogue.js";
import { normalizeContent } from "../../modules/jobs/contracts.js";
import { serviceModules } from "../registry.js";
import { voiceDesignLimits, voiceDesignService } from "./contract.js";

type Query = Pick<Pool, "query">;
type Locals = Record<string, unknown>;

/** Stored voices per organization (check_voice_capacity in migration 0023). */
export const orgVoiceCap = 50;
/** Text limits of a dialogue request (modules/jobs/dialogue.ts, app.ts body limit). */
const maxRequestBytes = 16 * 1024;
const maxTurnChars = 8000;
const maxStyleChars = 500;
/** Upper bound of one voices listing: 50 per org plus 200 provider slots. */
const maxListed = 500;
const previewSeconds = 300;

const missing = () => new ApiError(404, "NOT_FOUND", "Resource not found");
const readOnly = () =>
  new ApiError(
    403,
    "VOICE_READ_ONLY",
    "Global voices are managed by administrators",
  );
const invalidState = (message = "Voice state does not permit this action") =>
  new ApiError(409, "INVALID_STATE", message);

const iso = (column: string) =>
  `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/**
 * The contract's Voice, built by SQL from the granted columns. voices.ordinal is
 * 0-based (as job_calls and job_outputs); the API's ordinal is the 1-based
 * variant number, as in the S3 key variants/{ordinal+1}/. NULL stays NULL.
 */
const voiceColumns = `id, provider_voice_id AS voice_id, lower(scope) AS scope, lower(status) AS status,
  name, description, gender, language_code, base_voice, job_id, ordinal + 1 AS ordinal,
  ${iso("created_at")} AS created_at, ${iso("picked_at")} AS picked_at,
  ${iso("candidate_until")} AS candidate_until, ${iso("last_used_at")} AS last_used_at,
  ${iso("provider_expires_at")} AS expires_at, ${iso("expiry_notified_at")} AS expiry_notified_at,
  ${iso("keepalive_requested_at")} AS keepalive_requested_at, ${iso("purge_after")} AS purge_after,
  (preview_key IS NOT NULL) AS has_preview`;

/** An org sees its own voices in these states, and GLOBAL voices only when ACTIVE. */
const orgVisible = `((org_id = $1 AND status IN ('CANDIDATE','ACTIVE','TRASHED','PURGE_PENDING'))
  OR (scope = 'GLOBAL' AND status = 'ACTIVE'))`;
/** Admins see GLOBAL voices until they are deleted or expire. */
const adminVisible = `scope = 'GLOBAL' AND status IN ('ACTIVE','TRASHED','PURGE_PENDING')`;

const id = z.uuid();
const voiceName = z
  .strictObject({
    name: z
      .string()
      .max(240)
      .refine((value) => {
        if (/[\x00\uD800-\uDFFF]/u.test(value)) return false;
        const length = [...normalizeContent(value)].length;
        return (
          length >= voiceDesignLimits.name.min &&
          length <= voiceDesignLimits.name.max
        );
      }),
  })
  .transform(({ name }) => ({ name: normalizeContent(name) }));
export const voiceRenameRequest = voiceName;

// Factories, so generate-openapi.ts can build them after extendZodWithOpenApi.
export const makeVoiceListQuery = () =>
  z.object({
    scope: z.enum(["org", "global", "all"]).default("all"),
    status: z.enum(["candidate", "active", "trashed"]).optional(),
    job_id: z.uuid().optional(),
  });
export const makeAdminVoiceListQuery = () =>
  z.object({
    status: z.enum(["active", "trashed", "purge_pending"]).optional(),
  });
const voiceListQuery = makeVoiceListQuery();
const adminVoiceListQuery = makeAdminVoiceListQuery();

const time = z.string().nullable();
export const voiceResponse = z.object({
  id: z.uuid(),
  voice_id: z.string(),
  scope: z.enum(["org", "global"]),
  status: z.enum(["candidate", "active", "trashed", "purge_pending"]),
  name: z.string(),
  // A GLOBAL voice may have no description or language (imported as Google holds it).
  description: z.string().nullable(),
  gender: z.string().nullable(),
  language_code: z.string().nullable(),
  base_voice: z.string().nullable(),
  job_id: z.uuid().nullable(),
  ordinal: z
    .number()
    .int()
    .min(1)
    .nullable()
    .describe(
      "The 1-based variant number within its design job (null for GLOBAL voices)",
    ),
  created_at: z.string(),
  picked_at: time,
  candidate_until: time,
  last_used_at: time,
  expires_at: z.string(),
  expiry_notified_at: time,
  keepalive_requested_at: time,
  purge_after: time,
  has_preview: z.boolean(),
});
export const voiceListResponse = z.object({
  voices: z.array(voiceResponse),
  org_voice_count: z.number().int(),
  org_voice_cap: z.number().int(),
});
export const adminVoiceListResponse = z.object({
  voices: z.array(voiceResponse),
});
export const pickResponse = z.object({
  kept: voiceResponse,
  deleted_ids: z.array(z.uuid()),
});
export const previewUrlResponse = z.object({
  url: z.string(),
  expires_at: z.string(),
});
export const catalogResponse = z.object({
  services: z.array(
    z.object({
      service: z.string(),
      enabled: z.boolean(),
      models: z.array(
        z.object({
          id: z.string(),
          label: z.string(),
          summary: z.string(),
          billing_unit: z.enum(["minute", "voice"]),
          credits_per_unit: z.string(),
          limits: z.record(z.string(), z.unknown()),
        }),
      ),
    }),
  ),
});

/**
 * Known RAISEs of the 0023 voice functions as API errors. Anything else is
 * rethrown (500).
 */
export function voiceSqlError(error: unknown): unknown {
  const message = (error as { message?: unknown })?.message;
  if (message === "active platform administrator required")
    return new ApiError(403, "FORBIDDEN", "Access denied");
  if (message === "invalid voice name")
    return new ApiError(400, "INVALID_REQUEST", "Invalid request");
  if (message === "provider voice cannot be imported")
    return new ApiError(
      409,
      "VOICE_NOT_IMPORTABLE",
      "This provider voice cannot be imported",
    );
  return error;
}

async function call<T>(run: () => Promise<T>) {
  try {
    return await run();
  } catch (error) {
    throw voiceSqlError(error);
  }
}

async function readVoice(db: Query, org: string, voice: string) {
  const result = await db.query(
    `SELECT ${voiceColumns} FROM voices WHERE id = $2 AND ${orgVisible}`,
    [org, voice],
  );
  if (!result.rowCount) throw missing();
  return result.rows[0];
}

async function readGlobalVoice(db: Query, voice: string) {
  const result = await db.query(
    `SELECT ${voiceColumns} FROM voices WHERE id = $1 AND ${adminVisible}`,
    [voice],
  );
  if (!result.rowCount) throw missing();
  return result.rows[0];
}

type VoiceState = {
  scope: string;
  status: string;
  restorable: boolean;
  notified: boolean;
  expired: boolean;
  job_finished: boolean;
};

/** Why a voice function said no: missing, read-only (GLOBAL) or a state code. */
async function refusal(
  db: Query,
  org: string | null,
  voice: string,
  action: string,
): Promise<ApiError> {
  const result = await db.query<VoiceState>(
    `SELECT scope, status,
       (purge_after > clock_timestamp()) AS restorable,
       (expiry_notified_at IS NOT NULL) AS notified,
       (provider_expires_at <= clock_timestamp()) AS expired,
       EXISTS (SELECT 1 FROM jobs j WHERE j.id = voices.job_id AND j.org_id = voices.org_id
         AND j.status = 'COMPLETED') AS job_finished
     FROM voices WHERE ${org === null ? `id = $1 AND ${adminVisible}` : `id = $2 AND ${orgVisible}`}`,
    org === null ? [voice] : [org, voice],
  );
  const state = result.rows[0];
  if (!state) return missing();
  if (org !== null && state.scope === "GLOBAL") return readOnly();
  if (action === "pick" && state.status === "CANDIDATE" && !state.job_finished)
    return new ApiError(
      409,
      "DESIGN_NOT_FINISHED",
      "The design job has not finished yet",
    );
  if (action === "restore" && state.status === "TRASHED" && !state.restorable)
    return new ApiError(
      409,
      "RESTORE_WINDOW_CLOSED",
      "The voice is past its restore window",
    );
  if (
    action === "keep" &&
    state.status === "ACTIVE" &&
    !state.notified &&
    !state.expired
  )
    return new ApiError(
      409,
      "NO_EXPIRY_NOTICE",
      "The voice has no pending expiry notice",
    );
  return invalidState();
}

/** One boolean voice function: the voice afterwards, or the reason it refused. */
async function act(
  db: PoolClient,
  org: string | null,
  voice: string,
  action: string,
  sql: string,
  params: unknown[],
) {
  const result = await call(() => db.query<{ ok: boolean }>(sql, params));
  if (!result.rows[0]?.ok) throw await refusal(db, org, voice, action);
  return org === null ? readGlobalVoice(db, voice) : readVoice(db, org, voice);
}

/** Stored org voices, as check_voice_capacity counts stored rows. */
async function orgVoiceCount(db: Query, org: string) {
  const result = await db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM voices WHERE org_id = $1
       AND (status IN ('CANDIDATE','ACTIVE','TRASHED','PURGE_PENDING')
         OR (status = 'EXPIRED' AND purged_at IS NULL))`,
    [org],
  );
  return result.rows[0]?.n ?? 0;
}

type PriceRow = {
  service: string;
  model: string;
  billing_unit: string;
  enabled: boolean;
  credits_per_unit: string;
  estimation_policy: Record<string, unknown> | null;
  dialogue: boolean;
};

const labels: Record<string, string> = {
  "gemini-3.8-flash-tts": "Gemini 3.8 Flash TTS",
  "gemini-3.8-flash-lite-tts": "Gemini 3.8 Flash Lite TTS",
  "mock-tts-v1": "Mock TTS",
};
const singleLimits = z.object({
  max_input_bytes: z.number().int().positive(),
  max_output_ms: z.number().int().positive(),
});
const itemPolicy = z.object({
  max_items: z.number().int().min(1).max(100),
});

function ttsModels(rows: PriceRow[]) {
  const byModel = new Map<string, { single?: PriceRow; dialogue?: PriceRow }>();
  for (const row of rows) {
    if (row.service !== "tts" || row.billing_unit !== "PER_OUTPUT_MINUTE")
      continue;
    if (!row.enabled) continue;
    const entry = byModel.get(row.model) ?? {};
    entry[row.dialogue ? "dialogue" : "single"] = row;
    byModel.set(row.model, entry);
  }
  const models = [];
  for (const [model, { single, dialogue }] of [...byModel].sort(([a], [b]) =>
    a < b ? -1 : 1,
  )) {
    // A dialogue price covers one voice and many; prefer it when both exist.
    const limits = dialogue
      ? dialogueLimits.safeParse(dialogue.estimation_policy?.limits)
      : undefined;
    if (dialogue && limits?.success) {
      const turns = Math.min(limits.data.maxTurns, dialogueTurnCeiling);
      models.push({
        id: model,
        label: labels[model] ?? model,
        summary: "One voice or a dialogue of several speakers.",
        billing_unit: "minute" as const,
        credits_per_unit: dialogue.credits_per_unit,
        limits: {
          max_chars: maxRequestBytes,
          max_turn_chars: maxTurnChars,
          max_turns: turns,
          max_speakers: turns,
          max_style_chars: maxStyleChars,
          max_request_bytes: maxRequestBytes,
        },
      });
      continue;
    }
    const policy = singleLimits.safeParse(single?.estimation_policy);
    if (!single || !policy.success) continue;
    models.push({
      id: model,
      label: labels[model] ?? model,
      summary: "One voice.",
      billing_unit: "minute" as const,
      credits_per_unit: single.credits_per_unit,
      limits: policy.data,
    });
  }
  return { service: "tts", enabled: models.length > 0, models };
}

/** enabled only when exactly one rule is on, as readVoiceDesignPrice requires. */
function voiceDesignEntry(rows: PriceRow[]) {
  const rules = rows.filter(
    (row) =>
      row.service === voiceDesignService && row.billing_unit === "PER_ITEM",
  );
  const on = rules.filter((row) => row.enabled);
  const enabled = on.length === 1;
  const shown = on.length ? on : rules;
  return {
    service: voiceDesignService,
    enabled,
    models: shown.map((row) => {
      const policy = itemPolicy.safeParse(row.estimation_policy);
      return {
        id: row.model,
        label: "Voice design",
        summary: "A new voice from a description.",
        billing_unit: "voice" as const,
        credits_per_unit: row.credits_per_unit,
        limits: {
          max_variants: Math.min(
            voiceDesignLimits.variants.max,
            policy.success ? policy.data.max_items : Infinity,
          ),
          description: { ...voiceDesignLimits.description },
          name: { ...voiceDesignLimits.name },
          org_voice_cap: orgVoiceCap,
        },
      };
    }),
  };
}

/** GET /orgs/:orgId/catalog from the latest effective price of every rule. */
export async function buildCatalog(db: Query) {
  const result = await db.query<PriceRow>(
    `SELECT DISTINCT ON (r.id, (p.estimation_policy->>'schema_version') IS NOT DISTINCT FROM '2')
       r.service, r.model, r.billing_unit, r.enabled, p.credits_per_unit::text AS credits_per_unit,
       p.estimation_policy,
       ((p.estimation_policy->>'schema_version') IS NOT DISTINCT FROM '2') AS dialogue
     FROM pricing_rules r JOIN pricing_rule_ledger p ON p.pricing_rule_id = r.id
     JOIN services s ON s.service = r.service AND s.billing_unit = r.billing_unit
     WHERE r.provider IN ('mock','gemini') AND p.created_at <= statement_timestamp()
     ORDER BY r.id, (p.estimation_policy->>'schema_version') IS NOT DISTINCT FROM '2', p.version DESC`,
  );
  const services: object[] = [ttsModels(result.rows)];
  for (const module of serviceModules.values()) {
    if (module.catalogEntry) services.push(await module.catalogEntry(db));
    else if (module.service === voiceDesignService)
      services.push(voiceDesignEntry(result.rows));
  }
  return { services };
}

export type VoiceRouteOptions = {
  /** Signs a short-lived S3 GET (phase2/wav.ts signWav). */
  signWav?: (key: string) => Promise<string>;
  /** phase2's owner transaction: org row locked, caller re-checked as OWNER. */
  mutation: <T>(
    locals: Locals,
    run: (db: PoolClient, org: string) => Promise<T>,
  ) => Promise<T>;
};

export function voiceRoutes(options: VoiceRouteOptions) {
  const router = Router();
  const org = "/orgs/:orgId";

  router.get(org + "/catalog", async (_req, res) => {
    res.json(await buildCatalog(res.locals.pool as Pool));
  });

  router.get(org + "/voices", async (req, res) => {
    const { scope, status, job_id } = voiceListQuery.parse(req.query);
    const db = res.locals.pool as Pool;
    const orgId = res.locals.org as string;
    const scopes = {
      org: "org_id = $1",
      global: "scope = 'GLOBAL'",
      all: "TRUE",
    }[scope];
    const result = await db.query(
      `SELECT ${voiceColumns} FROM voices
       WHERE ${orgVisible} AND ${scopes}
         AND ($2::text IS NULL OR status = upper($2))
         AND ($3::uuid IS NULL OR job_id = $3)
       ORDER BY created_at DESC, id DESC LIMIT ${maxListed}`,
      [orgId, status ?? null, job_id ?? null],
    );
    res.json({
      voices: result.rows,
      org_voice_count: await orgVoiceCount(db, orgId),
      org_voice_cap: orgVoiceCap,
    });
  });

  router.get(org + "/voices/:voiceId", async (req, res) => {
    res.json(
      await readVoice(
        res.locals.pool as Pool,
        res.locals.org as string,
        id.parse(req.params.voiceId),
      ),
    );
  });

  router.get(org + "/voices/:voiceId/preview-url", async (req, res) => {
    const orgId = res.locals.org as string;
    const result = await (res.locals.pool as Pool).query<{
      scope: string;
      preview_key: string | null;
      job_id: string | null;
      attempt_id: string | null;
      ordinal: number | null;
      provider_voice_id: string;
    }>(
      `SELECT scope, preview_key, job_id, attempt_id, ordinal, provider_voice_id FROM voices
       WHERE id = $2 AND ((org_id = $1 AND status IN ('CANDIDATE','ACTIVE'))
         OR (scope = 'GLOBAL' AND status = 'ACTIVE'))`,
      [orgId, id.parse(req.params.voiceId)],
    );
    const row = result.rows[0];
    // Only the key layout the Worker or the import script writes is signed.
    const expected =
      row?.scope === "GLOBAL"
        ? `global/voices/${row.provider_voice_id}/sample.wav`
        : row &&
          `org/${orgId}/jobs/${row.job_id}/attempts/${row.attempt_id}/variants/${(row.ordinal ?? 0) + 1}/sample.wav`;
    if (!row?.preview_key || row.preview_key !== expected) throw missing();
    if (!options.signWav)
      throw new ApiError(503, "UNAVAILABLE", "File signer unavailable");
    const expires_at = new Date(
      Date.now() + previewSeconds * 1000,
    ).toISOString();
    const url = await options.signWav(row.preview_key);
    res.set("Cache-Control", "private, no-store").json({ url, expires_at });
  });

  router.patch(org + "/voices/:voiceId", async (req, res) => {
    const voice = id.parse(req.params.voiceId);
    const { name } = voiceName.parse(req.body);
    res.json(
      await options.mutation(res.locals, (db, orgId) =>
        act(db, orgId, voice, "rename", "SELECT rename_voice($1,$2,$3) AS ok", [
          orgId,
          voice,
          name,
        ]),
      ),
    );
  });

  router.post(org + "/voices/:voiceId/pick", async (req, res) => {
    const voice = id.parse(req.params.voiceId);
    res.json(
      await options.mutation(res.locals, async (db, orgId) => {
        // The org row is locked, so the candidates cannot change before pick_voice.
        const siblings = await db.query<{ id: string }>(
          `SELECT s.id FROM voices s JOIN voices v ON v.org_id = s.org_id AND v.job_id = s.job_id
           WHERE v.org_id = $1 AND v.id = $2 AND v.status = 'CANDIDATE'
             AND s.status = 'CANDIDATE' AND s.id <> v.id ORDER BY s.ordinal`,
          [orgId, voice],
        );
        const kept = await act(
          db,
          orgId,
          voice,
          "pick",
          "SELECT pick_voice($1,$2) AS ok",
          [orgId, voice],
        );
        return { kept, deleted_ids: siblings.rows.map((row) => row.id) };
      }),
    );
  });

  router.post(org + "/voices/:voiceId/trash", async (req, res) => {
    const voice = id.parse(req.params.voiceId);
    res.json(
      await options.mutation(res.locals, async (db, orgId) => {
        // Trashing a trashed voice is a no-op, as for assets.
        const current = await readVoice(db, orgId, voice);
        if (current.scope === "org" && current.status === "trashed")
          return current;
        return act(
          db,
          orgId,
          voice,
          "trash",
          "SELECT trash_voice($1,$2) AS ok",
          [orgId, voice],
        );
      }),
    );
  });

  for (const action of ["restore", "keep"] as const) {
    router.post(org + "/voices/:voiceId/" + action, async (req, res) => {
      const voice = id.parse(req.params.voiceId);
      res.json(
        await options.mutation(res.locals, (db, orgId) =>
          act(db, orgId, voice, action, `SELECT ${action}_voice($1,$2) AS ok`, [
            orgId,
            voice,
          ]),
        ),
      );
    });
  }

  // GLOBAL voices; the phase2 `/admin` gate has already run.
  router.get("/admin/voices", async (req, res) => {
    const { status } = adminVoiceListQuery.parse(req.query);
    const result = await (res.locals.pool as Pool).query(
      `SELECT ${voiceColumns} FROM voices
       WHERE ${adminVisible} AND ($1::text IS NULL OR status = upper($1))
       ORDER BY created_at DESC, id DESC LIMIT ${maxListed}`,
      [status ?? null],
    );
    res.json({ voices: result.rows });
  });

  const admin = (
    locals: Locals,
    voice: string,
    action: string,
    sql: string,
    extra: unknown[] = [],
  ) =>
    transaction(locals.pool as Pool, (db) =>
      act(db, null, voice, action, sql, [
        (locals.user as { id: string }).id,
        voice,
        ...extra,
      ]),
    );
  router.post("/admin/voices/:voiceId/rename", async (req, res) => {
    const voice = id.parse(req.params.voiceId);
    const { name } = voiceName.parse(req.body);
    res.json(
      await admin(
        res.locals,
        voice,
        "rename",
        "SELECT rename_global_voice($1,$2,$3) AS ok",
        [name],
      ),
    );
  });
  for (const action of ["trash", "restore", "keep", "purge"] as const) {
    router.post("/admin/voices/:voiceId/" + action, async (req, res) => {
      const voice = id.parse(req.params.voiceId);
      res.json(
        await admin(
          res.locals,
          voice,
          action,
          `SELECT ${action}_global_voice($1,$2) AS ok`,
        ),
      );
    });
  }
  return router;
}
