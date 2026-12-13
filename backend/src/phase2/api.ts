import type { z } from "zod";
import { randomUUID } from "node:crypto";
import { Router } from "express";
import type { Pool, PoolClient } from "pg";
import { transaction } from "../database/client.js";
import { ApiError } from "../common/api-error.js";
import {
  admitDialogueJob,
  admitJob,
  estimateJob,
  readDialoguePrice,
  recheckDialoguePrice,
  replayDialogue,
  requireActiveProject,
  type AdmissionConfig,
} from "../modules/jobs/admission.js";
import {
  admissionRequest,
  estimateRequest,
  creditGrantRequest,
  idempotencyKey,
  normalizeContent,
  normalizeRequest,
  positiveDecimal,
} from "../modules/jobs/contracts.js";
import { dialogueRequest } from "../modules/jobs/dialogue.js";
import {
  countableDialogue,
  estimateDialogue,
} from "../modules/pricing/dialogue-estimate.js";
import {
  countDialogueTurns,
  type TokenCountSettings,
} from "../modules/pricing/token-counts.js";
import type { SpokenTokenCounter } from "../integrations/gemini/count-tokens.js";
import { fullGeminiOutputTokens } from "../modules/pricing/dialogue-estimate.js";
import { manualCreditGrant } from "../modules/credits/grants.js";
import {
  listAdminOrganizations,
  readAdminOverview,
} from "../modules/admin/dashboard.js";
import { findServiceModule } from "../services/registry.js";
import { voiceRoutes } from "../services/voice-design/routes.js";
import { resolveDialogueVoices } from "../services/voice-design/resolve-voice.js";
import {
  adminAccount,
  assetTitle,
  claims,
  listQuery,
  projectName,
  uuid,
} from "./contracts.js";

type Request = import("express").Request;
type Query = Pick<Pool, "query">;
type User = {
  id: string;
  org_id: string;
  is_active: boolean;
  email: string | null;
};

const missing = () => new ApiError(404, "NOT_FOUND", "Resource not found");
const forbidden = () => new ApiError(403, "FORBIDDEN", "Access denied");
const conflict = (code: string, message: string) =>
  new ApiError(409, code, message);
const timestamp =
  "to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"')";
const retention = "interval '15 days'";

async function onboard(pool: Pool, issuer: string, sub: string): Promise<User> {
  const lookup = async (db: Query) =>
    (
      await db.query<User>(
        "SELECT id, org_id, is_active, email FROM users WHERE issuer=$1 AND auth_sub=$2",
        [issuer, sub],
      )
    ).rows[0];
  const existing = await lookup(pool);
  if (existing) return existing;
  try {
    return await transaction(pool, async (db) => {
      const user = {
        id: randomUUID(),
        org_id: randomUUID(),
        is_active: true,
        email: null,
      };
      await db.query(
        "INSERT INTO organizations (id, kind, name) VALUES ($1,'PERSONAL','Personal workspace')",
        [user.org_id],
      );
      await db.query(
        "INSERT INTO users (id,org_id,issuer,auth_sub) VALUES ($1,$2,$3,$4)",
        [user.id, user.org_id, issuer, sub],
      );
      await db.query(
        "INSERT INTO memberships (org_id,user_id,role) VALUES ($1,$2,'OWNER')",
        [user.org_id, user.id],
      );
      await db.query("INSERT INTO credit_accounts (org_id) VALUES ($1)", [
        user.org_id,
      ]);
      return user;
    });
  } catch (error) {
    if ((error as { constraint?: string }).constraint === "users_identity_uq") {
      const winner = await lookup(pool);
      if (winner) return winner;
    }
    throw error;
  }
}

async function membership(db: Query, org: string, user: string, lock = false) {
  if (lock)
    await db.query("SELECT id FROM organizations WHERE id=$1 FOR UPDATE", [
      org,
    ]);
  const result = await db.query(
    `SELECT m.role FROM memberships m JOIN organizations o ON o.id=m.org_id
     JOIN users u ON u.id=m.user_id
     WHERE m.org_id=$1 AND m.user_id=$2 AND m.is_active AND o.is_active AND o.kind='PERSONAL' AND u.is_active${lock ? " FOR SHARE OF u" : ""}`,
    [org, user],
  );
  if (!result.rowCount) throw forbidden();
  return result.rows[0].role as string;
}

const projections = {
  projects: `id, name, status, ${timestamp} AS created_at, trashed_at, purge_after`,
  // overage_credits: extra charged because an sfx or bgm clip ran longer than
  // its hold (the OVERAGE entry's unique operation key); held_output_ms: the
  // length that job reserved. voices: a speech clip's voices from its job's
  // input, one per speaker for dialogue (null for other services or an erased input).
  assets: `id, job_id, project_id, (SELECT j.service FROM jobs j WHERE j.id=assets.job_id) AS service, title, media_type, bytes::text, details->>'duration_ms' AS duration_ms, deletion_status AS status, ${timestamp} AS created_at, deletion_requested_at AS trashed_at, purge_after,
    (SELECT (-l.available_delta)::text FROM credit_ledger l WHERE l.operation_key='overage:'||assets.job_id::text) AS overage_credits,
    (SELECT (j.billing_details->>'max_output_ms')::int FROM jobs j WHERE j.id=assets.job_id AND j.service IN ('sfx','bgm')) AS held_output_ms,
    (SELECT CASE
        WHEN jsonb_typeof(j.normalized_input->'speakers')='array' THEN
          (SELECT jsonb_agg(jsonb_build_object('speaker',s->>'id','voice_id',s->>'voice_id') ORDER BY n)
             FROM jsonb_array_elements(j.normalized_input->'speakers') WITH ORDINALITY AS e(s,n)
            WHERE s->>'voice_id' IS NOT NULL)
        WHEN j.normalized_input->>'voice_id' IS NOT NULL THEN
          jsonb_build_array(jsonb_build_object('speaker',NULL,'voice_id',j.normalized_input->>'voice_id'))
      END FROM jobs j WHERE j.id=assets.job_id AND j.service='tts') AS voices`,
  jobs: `id, project_id, service, status, reserved_credits::text, charged_credits::text, safe_error_code, ${timestamp} AS created_at,
    CASE WHEN service='voice_design' AND billing_details->>'schema_version'='3'
      THEN (billing_details->>'items')::int END AS variants,
    CASE WHEN service IN ('sfx','bgm') THEN (billing_details->>'max_output_ms')::int END AS held_output_ms`,
} as const;

/**
 * `variants` (requested voice samples) is part of voice_design jobs only, and
 * `held_output_ms` (the reserved clip length) of sfx and bgm jobs only.
 */
function jobRow(row: Record<string, unknown>) {
  const rest = { ...row };
  for (const field of ["variants", "held_output_ms"])
    if (rest[field] === null || rest[field] === undefined) delete rest[field];
  return rest;
}

/** An active platform admin (the /admin gate). */
async function isPlatformAdmin(db: Query, user: string) {
  const result = await db.query(
    "SELECT 1 FROM platform_admins a JOIN users u ON u.id=a.user_id WHERE u.id=$1 AND a.is_active AND u.is_active",
    [user],
  );
  return Boolean(result.rowCount);
}

function listing(table: keyof typeof projections, trash: boolean) {
  if (table === "projects")
    return trash
      ? "status IN ('TRASHED','PURGE_PENDING')"
      : "status IN ('ACTIVE','ARCHIVED')";
  if (table === "assets")
    return trash
      ? "media_type='audio' AND deletion_status IN ('TRASHED','PURGE_PENDING')"
      : "media_type='audio' AND deletion_status='ACTIVE' AND (project_id IS NULL OR EXISTS (SELECT 1 FROM projects p WHERE p.id=assets.project_id AND p.org_id=assets.org_id AND p.status IN ('ACTIVE','ARCHIVED')))";
  return "TRUE";
}

async function list(
  db: Query,
  table: keyof typeof projections,
  org: string,
  req: Request,
  trash = false,
) {
  const { limit, cursor, project_id, service, status } = listQuery.parse(
    req.query,
  );
  const where = listing(table, trash);
  const services =
    table === "jobs"
      ? "($5::text[] IS NULL OR service = ANY($5))"
      : table === "assets"
        ? "($5::text[] IS NULL OR (SELECT j.service FROM jobs j WHERE j.id=assets.job_id) = ANY($5))"
        : "$5::text[] IS NULL OR TRUE";
  // Jobs only, e.g. the account's active jobs (ACCEPTED,PROCESSING).
  const statuses =
    table === "jobs"
      ? "($6::text[] IS NULL OR status = ANY($6))"
      : "$6::text[] IS NULL OR TRUE";
  const unfiled = project_id === "unfiled";
  const filter =
    table === "projects"
      ? "$4::text IS NULL"
      : unfiled
        ? "$4::text IS NULL AND project_id IS NULL"
        : "($4::text IS NULL OR project_id::text=$4)";
  const result = await db.query(
    `SELECT ${projections[table]} FROM ${table}
     WHERE org_id=$1 AND (${where}) AND (${filter}) AND (${services}) AND (${statuses})
       AND ($2::uuid IS NULL OR (created_at,id) <
         (SELECT created_at,id FROM ${table} WHERE org_id=$1 AND id=$2))
     ORDER BY created_at DESC,id DESC LIMIT $3`,
    [
      org,
      cursor ?? null,
      limit + 1,
      unfiled ? null : (project_id ?? null),
      service ? service.split(",") : null,
      status ? status.split(",") : null,
    ],
  );
  const items = result.rows.slice(0, limit);
  return {
    items: table === "jobs" ? items.map(jobRow) : items,
    next_cursor: result.rows.length > limit ? result.rows[limit - 1].id : null,
  };
}

type ProjectAction = "archive" | "unarchive" | "trash" | "restore" | "purge";
async function projectAction(
  db: PoolClient,
  org: string,
  id: string,
  action: ProjectAction,
) {
  const project = (
    await db.query(
      "SELECT status FROM projects WHERE org_id=$1 AND id=$2 FOR UPDATE",
      [org, id],
    )
  ).rows[0];
  if (!project || project.status === "DELETED") throw missing();
  if (action === "trash" && project.status === "TRASHED") return;
  const allowed = {
    archive: ["ACTIVE"],
    unarchive: ["ARCHIVED"],
    trash: ["ACTIVE", "ARCHIVED"],
    restore: ["TRASHED"],
    purge: ["TRASHED", "PURGE_PENDING"],
  };
  if (!allowed[action].includes(project.status))
    throw conflict(
      "INVALID_STATE",
      "Project state does not permit this action",
    );
  if (action === "trash") {
    if (
      (
        await db.query(
          "SELECT 1 FROM jobs WHERE org_id=$1 AND project_id=$2 AND status IN ('ACCEPTED','PROCESSING','RECONCILING') LIMIT 1",
          [org, id],
        )
      ).rowCount
    )
      throw conflict("PROJECT_HAS_ACTIVE_JOBS", "Project has nonterminal jobs");
    await db.query(
      `UPDATE projects SET prior_status=status,status='TRASHED',trashed_at=now(),purge_after=now()+${retention} WHERE org_id=$1 AND id=$2`,
      [org, id],
    );
    await db.query(
      `UPDATE assets SET deletion_status='TRASHED',deletion_requested_at=now(),purge_after=now()+${retention},trashed_by_project=$2 WHERE org_id=$1 AND project_id=$2 AND deletion_status='ACTIVE'`,
      [org, id],
    );
  } else if (action === "restore") {
    await db.query(
      "UPDATE projects SET status=prior_status,prior_status=NULL,trashed_at=NULL,purge_after=NULL WHERE org_id=$1 AND id=$2",
      [org, id],
    );
    await db.query(
      "UPDATE assets SET deletion_status='ACTIVE',deletion_requested_at=NULL,purge_after=NULL,trashed_by_project=NULL WHERE org_id=$1 AND trashed_by_project=$2 AND deletion_status='TRASHED'",
      [org, id],
    );
  } else {
    const state = {
      archive: "ARCHIVED",
      unarchive: "ACTIVE",
      purge: "PURGE_PENDING",
    }[action];
    await db.query("UPDATE projects SET status=$3 WHERE org_id=$1 AND id=$2", [
      org,
      id,
      state,
    ]);
    if (action === "purge")
      await db.query(
        "UPDATE assets SET deletion_status='PURGE_PENDING' WHERE org_id=$1 AND trashed_by_project=$2 AND deletion_status='TRASHED'",
        [org, id],
      );
  }
}

async function assetAction(
  db: PoolClient,
  org: string,
  id: string,
  action: "trash" | "restore" | "purge",
) {
  const asset = (
    await db.query(
      "SELECT deletion_status,trashed_by_project FROM assets WHERE org_id=$1 AND id=$2 AND media_type='audio' FOR UPDATE",
      [org, id],
    )
  ).rows[0];
  if (!asset || asset.deletion_status === "DELETED") throw missing();
  const state = asset.deletion_status;
  if (
    (action === "trash" && state === "TRASHED") ||
    (action === "purge" && state === "PURGE_PENDING")
  )
    return;
  if (action === "trash" && state === "ACTIVE") {
    await db.query(
      `UPDATE assets SET deletion_status='TRASHED',deletion_requested_at=now(),purge_after=now()+${retention} WHERE org_id=$1 AND id=$2`,
      [org, id],
    );
    return;
  }
  if (state !== "TRASHED")
    throw conflict("INVALID_STATE", "Asset state does not permit this action");
  if (action === "purge") {
    await db.query(
      "UPDATE assets SET deletion_status='PURGE_PENDING' WHERE org_id=$1 AND id=$2",
      [org, id],
    );
  } else {
    if (
      asset.trashed_by_project &&
      (
        await db.query(
          "SELECT 1 FROM projects WHERE id=$1 AND org_id=$2 AND status IN ('PURGE_PENDING','DELETED')",
          [asset.trashed_by_project, org],
        )
      ).rowCount
    )
      throw conflict(
        "INVALID_STATE",
        "Parent project purge prevents restoration",
      );
    await db.query(
      `UPDATE assets SET deletion_status='ACTIVE',deletion_requested_at=NULL,purge_after=NULL,trashed_by_project=NULL,
      project_id=CASE WHEN EXISTS (SELECT 1 FROM projects p WHERE p.id=assets.project_id AND p.org_id=assets.org_id AND p.status IN ('ACTIVE','ARCHIVED')) THEN project_id ELSE NULL END
      WHERE org_id=$1 AND id=$2`,
      [org, id],
    );
  }
}

type DialogueAccess = {
  count: SpokenTokenCounter;
  settings: TokenCountSettings;
  fallback?: (text: string) => number;
  approximate?: boolean;
  executionReady?: boolean;
  requireFullOutputExposure?: boolean;
};

export type Phase2Dependencies = {
  pool?: Pool;
  database?: () => Promise<Pool | undefined>;
  /**
   * `kind` is passed for dialogue (schema 2) and per-item service module
   * (schema 3, e.g. voice_design) admissions; legacy TTS passes none.
   */
  dispatch?: (
    pool: Pool,
    org: string,
    job: string,
    kind?: "dialogue" | "item",
  ) => Promise<void>;
  /**
   * Deployed only: whether a service module may admit NEW jobs (voice_design:
   * the config/voice-design-enabled flag). A replay is always answered.
   * Absent (local mode), the pricing rule's enabled flag decides.
   */
  serviceEnabled?: (service: string) => Promise<boolean>;
  admission?: () => Promise<AdmissionConfig | undefined>;
  dialogue?: DialogueAccess;
  openDialogue?: (org: string) => Promise<DialogueAccess | undefined>;
  signWav?: (key: string) => Promise<string>;
  currentClaims: () => unknown;
  resolveEmail?: (token: string, subject: string) => Promise<string | null>;
  issuer: string;
  clientId: string;
  scope: string;
};

/** Job admission needs a configured counter (docs/BILLING_PROTOCOL.md §6). */
const inexactCount = () =>
  new ApiError(
    503,
    "TOKEN_COUNT_UNAVAILABLE",
    "Could not count this script's speech exactly. Try again shortly.",
  );

/**
 * An approximate (upper-bound) count can exceed the model limits for a script
 * whose real count fits. Report that as a temporary counting failure, not as a
 * script that is too long.
 */
export async function approximateLimit<T>(
  approximate: boolean,
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (
      approximate &&
      error instanceof ApiError &&
      error.code === "MODEL_INPUT_LIMIT"
    )
      throw new ApiError(
        503,
        "TOKEN_COUNT_UNAVAILABLE",
        "Could not measure this script's speech length exactly. Try again, or shorten the script.",
      );
    throw error;
  }
}

export function phase2(options: Phase2Dependencies) {
  const router = Router();
  router.use(async (_req, res, next) => {
    const parsed = claims.safeParse(options.currentClaims());
    if (
      !parsed.success ||
      parsed.data.iss !== options.issuer ||
      parsed.data.client_id !== options.clientId
    ) {
      throw new ApiError(401, "UNAUTHENTICATED", "Valid access token required");
    }
    if (!parsed.data.scope.split(" ").includes(options.scope))
      throw forbidden();
    const pool = options.pool ?? (await options.database?.());
    if (!pool) throw new ApiError(503, "UNAVAILABLE", "Database unavailable");
    const user = await onboard(pool, parsed.data.iss, parsed.data.sub);
    if (!user.is_active) throw forbidden();
    res.locals.user = user;
    res.locals.identity = parsed.data;
    res.locals.pool = pool;
    next();
  });
  router.get("/me", async (req, res) => {
    const { id, org_id, email } = res.locals.user as User;
    const { iss, sub, scope } = res.locals.identity as z.infer<typeof claims>;
    const scopes = scope.split(" ");
    const token = /^Bearer ([A-Za-z0-9._~-]+)$/i.exec(
      req.get("Authorization") ?? "",
    )?.[1];
    let storedEmail = email;
    if (
      email === null &&
      options.resolveEmail &&
      token &&
      scopes.includes("openid") &&
      scopes.includes("email")
    ) {
      const verified = await options.resolveEmail(token, sub);
      if (verified) {
        const db = res.locals.pool as Pool;
        const updated = await db.query<{ email: string }>(
          "UPDATE users SET email=$3 WHERE issuer=$1 AND auth_sub=$2 AND email IS NULL AND is_active RETURNING email",
          [iss, sub, verified],
        );
        if (updated.rowCount) storedEmail = updated.rows[0].email;
        else {
          const current = await db.query<{ email: string | null }>(
            "SELECT email FROM users WHERE issuer=$1 AND auth_sub=$2 AND is_active",
            [iss, sub],
          );
          if (!current.rowCount) throw forbidden();
          storedEmail = current.rows[0].email;
        }
      }
    }
    const is_admin = await isPlatformAdmin(res.locals.pool as Pool, id);
    res
      .set("Cache-Control", "private, no-store")
      .json({ id, org_id, email: storedEmail, is_admin });
  });
  router.get("/orgs", async (_req, res) => {
    const db = res.locals.pool as Pool;
    const result = await db.query(
      "SELECT o.id,o.name,m.role FROM memberships m JOIN organizations o ON o.id=m.org_id WHERE m.user_id=$1 AND m.is_active AND o.is_active AND o.kind='PERSONAL' ORDER BY o.id",
      [res.locals.user.id],
    );
    res.json({ items: result.rows });
  });
  router.use("/orgs/:orgId", async (req, res, next) => {
    const org = uuid.parse(req.params.orgId).toLowerCase();
    await membership(res.locals.pool, org, res.locals.user.id);
    res.locals.org = org;
    next();
  });
  /** Sends a newly admitted job's first message; a failure is left to repair. */
  const dispatchAdmitted = async (
    locals: Record<string, unknown>,
    job: string,
    kind?: "dialogue" | "item",
  ) => {
    if (!options.dispatch) return;
    try {
      const target = [locals.pool as Pool, locals.org as string, job] as const;
      await (kind
        ? options.dispatch(...target, kind)
        : options.dispatch(...target));
    } catch {
      // The durable admission succeeded. Maintenance owns delivery repair.
      console.log(
        JSON.stringify({ event: "job_dispatch_deferred", job_id: job }),
      );
    }
  };
  const mutation = async <T>(
    locals: Record<string, unknown>,
    run: (db: PoolClient, org: string) => Promise<T>,
  ) => {
    const org = locals.org as string;
    return transaction(locals.pool as Pool, async (db) => {
      if (
        (await membership(db, org, (locals.user as User).id, true)) !== "OWNER"
      )
        throw forbidden();
      return run(db, org);
    });
  };
  for (const type of ["projects", "jobs", "assets"] as const) {
    router.get("/orgs/:orgId/" + type, async (req, res) => {
      res.json(await list(res.locals.pool, type, res.locals.org, req));
    });
    if (type !== "jobs")
      router.get("/orgs/:orgId/recycle-bin/" + type, async (req, res) => {
        res.json(await list(res.locals.pool, type, res.locals.org, req, true));
      });
    const idKey = { projects: "projectId", jobs: "jobId", assets: "assetId" }[
      type
    ];
    router.get("/orgs/:orgId/" + type + "/:" + idKey, async (req, res) => {
      const result = await (res.locals.pool as Pool).query(
        `SELECT ${projections[type]} FROM ${type} WHERE org_id=$1 AND id=$2 AND (${listing(type, false)})`,
        [res.locals.org, uuid.parse(req.params[idKey])],
      );
      if (!result.rowCount) throw missing();
      res.json(type === "jobs" ? jobRow(result.rows[0]) : result.rows[0]);
    });
  }
  router.get("/orgs/:orgId/credits/balance", async (_req, res) => {
    // last_overage: the latest extra charge for a clip longer than its hold
    // (sfx, bgm) in the last 30 days, which the UI explains on the balance.
    const result = await (res.locals.pool as Pool).query(
      `SELECT a.available::text,a.reserved::text,(
         SELECT jsonb_build_object('job_id',l.job_id,'service',j.service,
           'credits',(-l.available_delta)::text,
           'created_at',to_char(l.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'))
         FROM credit_ledger l JOIN jobs j ON j.id=l.job_id
         WHERE l.org_id=a.org_id AND l.kind='OVERAGE' AND l.created_at > now() - interval '30 days'
         ORDER BY l.id DESC LIMIT 1) AS last_overage
       FROM credit_accounts a WHERE a.org_id=$1`,
      [res.locals.org],
    );
    if (!result.rowCount) throw missing();
    res.json(result.rows[0]);
  });
  router.post("/orgs/:orgId/estimates", async (req, res) => {
    // Registered service modules first (services/registry.ts); TTS and
    // dialogue bodies fall through to the code below unchanged.
    const serviceModule = findServiceModule(req.body);
    if (serviceModule) {
      const input = serviceModule.request.parse(req.body);
      if (!(await options.admission?.()))
        throw new ApiError(503, "UNAVAILABLE", "Estimation is unavailable");
      res.json(
        await mutation(res.locals, (db, org) =>
          serviceModule.estimate(db, org, input),
        ),
      );
      return;
    }
    if (req.body?.schema_version === 2) {
      const input = dialogueRequest.parse(req.body);
      const config = await options.admission?.();
      const dialogue =
        options.dialogue ?? (await options.openDialogue?.(res.locals.org));
      if (!config || !dialogue)
        throw new ApiError(503, "UNAVAILABLE", "Estimation is unavailable");
      const prepared = await mutation(res.locals, async (db, org) => {
        await requireActiveProject(db, org, input.project_id?.toLowerCase());
        const price = await readDialoguePrice(db, input);
        if (
          dialogue.requireFullOutputExposure &&
          price.policy.gemini.modeled_output_tokens !== fullGeminiOutputTokens
        )
          throw new ApiError(
            503,
            "PRICING_UNAVAILABLE",
            "Pricing is unavailable",
          );
        const voices = await resolveDialogueVoices(
          db,
          org,
          input,
          price.policy,
        );
        return {
          price,
          request: countableDialogue(input, price.policy, undefined, voices),
        };
      });
      let approximate = dialogue.approximate === true;
      const counts = await countDialogueTurns(
        res.locals.pool,
        res.locals.org,
        prepared.request,
        config.digests,
        dialogue.count,
        dialogue.settings,
        dialogue.fallback,
        () => (approximate = true),
      );
      res.json(
        await approximateLimit(approximate, () =>
          mutation(res.locals, async (db, org) => {
            await requireActiveProject(db, org, prepared.request.project_id);
            const current = await recheckDialoguePrice(
              db,
              prepared.request,
              prepared.price,
            );
            const voices = await resolveDialogueVoices(
              db,
              org,
              prepared.request,
              current.policy,
            );
            return estimateDialogue(
              prepared.request,
              current.policy,
              counts,
              undefined,
              voices,
            ).quote;
          }),
        ),
      );
      return;
    }
    const input = normalizeRequest(estimateRequest.parse(req.body));
    if (!(await options.admission?.()))
      throw new ApiError(503, "UNAVAILABLE", "Estimation is unavailable");
    res.json(
      await mutation(res.locals, (db, org) => estimateJob(db, org, input)),
    );
  });
  router.post("/orgs/:orgId/jobs", async (req, res) => {
    const serviceModule = findServiceModule(req.body);
    if (serviceModule) {
      const input = serviceModule.admissionRequest.parse(req.body);
      const key = idempotencyKey.parse(req.get("Idempotency-Key"));
      const config = await options.admission?.();
      if (!config)
        throw new ApiError(503, "UNAVAILABLE", "Admission is unavailable");
      const identity = {
        org: res.locals.org as string,
        user: (res.locals.user as User).id,
        key,
      };
      const acceptNew = options.serviceEnabled
        ? await options.serviceEnabled(serviceModule.service).catch(() => false)
        : true;
      const result = await mutation(res.locals, (db) =>
        serviceModule.admit(db, identity, input, config, { acceptNew }),
      );
      // Per-item jobs go out through claim_item_dispatch (dispatchAdmittedJob "item").
      if (result.newlyAccepted)
        await dispatchAdmitted(res.locals, result.response.job_id, "item");
      res.status(202).json(result.response);
      return;
    }
    const request =
      req.body?.schema_version === 2
        ? {
            kind: "dialogue" as const,
            input: dialogueRequest
              .extend({ max_authorized_credits: positiveDecimal })
              .parse(req.body),
          }
        : { kind: "legacy" as const, input: admissionRequest.parse(req.body) };
    const key = idempotencyKey.parse(req.get("Idempotency-Key"));
    const config = await options.admission?.();
    if (!config)
      throw new ApiError(503, "UNAVAILABLE", "Admission is unavailable");

    const identity = {
      org: res.locals.org as string,
      user: (res.locals.user as User).id,
      key,
    };
    let result;
    if (request.kind === "dialogue") {
      const { input } = request;
      const preflight = await mutation(res.locals, async (db, org) => {
        const replay = await replayDialogue(
          db,
          identity,
          input,
          config.digests,
        );
        if (replay) return { kind: "replay" as const, result: replay };
        if (!options.openDialogue && !options.dialogue?.executionReady)
          throw new ApiError(503, "UNAVAILABLE", "Admission is unavailable");
        if (options.dialogue?.approximate) throw inexactCount();
        await requireActiveProject(db, org, input.project_id?.toLowerCase());
        const price = await readDialoguePrice(db, input);
        return {
          kind: "new" as const,
          price,
          request: countableDialogue(
            input,
            price.policy,
            undefined,
            await resolveDialogueVoices(db, org, input, price.policy),
          ),
        };
      });
      if (preflight.kind === "replay") result = preflight.result;
      else {
        const dialogue =
          options.dialogue ?? (await options.openDialogue?.(identity.org));
        if (!dialogue?.executionReady)
          throw new ApiError(503, "UNAVAILABLE", "Admission is unavailable");
        if (dialogue.approximate) throw inexactCount();
        if (
          dialogue.requireFullOutputExposure &&
          preflight.price.policy.gemini.modeled_output_tokens !==
            fullGeminiOutputTokens
        )
          throw new ApiError(
            503,
            "PRICING_UNAVAILABLE",
            "Pricing is unavailable",
          );
        // After the counter's retries fail, the upper-bound fallback holds
        // at least the real amount; settlement charges measured audio only.
        let approximate = false;
        const counts = await countDialogueTurns(
          res.locals.pool,
          identity.org,
          preflight.request,
          config.digests,
          dialogue.count,
          dialogue.settings,
          dialogue.fallback,
          () => (approximate = true),
        );
        result = await approximateLimit(approximate, () =>
          mutation(res.locals, (db) =>
            admitDialogueJob(
              db,
              identity,
              input,
              config,
              preflight.price,
              counts,
            ),
          ),
        );
      }
    } else {
      result = await mutation(res.locals, (db) =>
        admitJob(db, identity, request.input, config),
      );
    }
    if (result.newlyAccepted)
      await dispatchAdmitted(
        res.locals,
        result.response.job_id,
        request.kind === "dialogue" ? "dialogue" : undefined,
      );
    res.status(202).json(result.response);
  });
  router.post("/orgs/:orgId/projects", async (req, res) => {
    const { name } = projectName.parse(req.body);
    const project = await mutation(
      res.locals,
      async (db, org) =>
        (
          await db.query(
            `INSERT INTO projects (name,org_id,created_by) VALUES ($1,$2,$3) RETURNING ${projections.projects}`,
            [name, org, res.locals.user.id],
          )
        ).rows[0],
    );
    res.status(201).json(project);
  });
  router.patch("/orgs/:orgId/projects/:projectId", async (req, res) => {
    const { name } = projectName.parse(req.body);
    const id = uuid.parse(req.params.projectId);
    const project = await mutation(
      res.locals,
      async (db, org) =>
        (
          await db.query(
            `UPDATE projects SET name=$3 WHERE org_id=$1 AND id=$2 AND status IN ('ACTIVE','ARCHIVED') RETURNING ${projections.projects}`,
            [org, id, name],
          )
        ).rows[0],
    );
    if (!project) throw missing();
    res.json(project);
  });
  router.delete("/orgs/:orgId/projects/:projectId", async (req, res) => {
    const id = uuid.parse(req.params.projectId);
    await mutation(res.locals, (db, org) =>
      projectAction(db, org, id, "trash"),
    );
    res.status(204).end();
  });
  for (const action of ["archive", "unarchive", "restore", "purge"] as const) {
    router.post(
      "/orgs/:orgId/projects/:projectId/" + action,
      async (req, res) => {
        const id = uuid.parse(req.params.projectId);
        await mutation(res.locals, (db, org) =>
          projectAction(db, org, id, action),
        );
        res.status(action === "purge" ? 202 : 204).end();
      },
    );
  }
  router.get("/orgs/:orgId/assets/:assetId/url", async (req, res) => {
    const result = await (res.locals.pool as Pool).query(
      `SELECT a.s3_key,a.job_id,a.attempt_id FROM assets a
       WHERE a.org_id=$1 AND a.id=$2 AND a.deletion_status='ACTIVE' AND a.media_type='audio'
       AND a.mime_type='audio/wav'
       AND (a.project_id IS NULL OR EXISTS (SELECT 1 FROM projects p WHERE p.org_id=a.org_id AND p.id=a.project_id AND p.status IN ('ACTIVE','ARCHIVED')))`,
      [res.locals.org, uuid.parse(req.params.assetId)],
    );
    const row = result.rows[0];
    if (
      !row ||
      row.s3_key !==
        `org/${res.locals.org}/jobs/${row.job_id}/attempts/${row.attempt_id}/original.wav`
    )
      throw missing();
    if (!options.signWav)
      throw new ApiError(503, "UNAVAILABLE", "File signer unavailable");
    const expires_at = new Date(Date.now() + 300_000).toISOString();
    const url = await options.signWav(row.s3_key);
    res.set("Cache-Control", "private, no-store").json({ url, expires_at });
  });
  router.patch("/orgs/:orgId/assets/:assetId", async (req, res) => {
    const id = uuid.parse(req.params.assetId);
    const { title } = assetTitle.parse(req.body);
    const asset = await mutation(
      res.locals,
      async (db, org) =>
        (
          await db.query(
            `UPDATE assets SET title=$3 WHERE org_id=$1 AND id=$2 AND (${listing("assets", false)}) RETURNING ${projections.assets}`,
            [org, id, title],
          )
        ).rows[0],
    );
    if (!asset) throw missing();
    res.json(asset);
  });
  router.use("/admin", async (_req, res, next) => {
    if (!(await isPlatformAdmin(res.locals.pool as Pool, res.locals.user.id)))
      throw forbidden();
    next();
  });
  router.get("/admin/orgs", async (req, res) => {
    const directory = await listAdminOrganizations(
      res.locals.pool as Pool,
      req.query,
    );
    res.set("Cache-Control", "private, no-store").json(directory);
  });
  router.get("/admin/overview", async (_req, res) => {
    const overview = await readAdminOverview(res.locals.pool as Pool);
    res.set("Cache-Control", "private, no-store").json(overview);
  });
  router.post("/admin/orgs/:orgId/credits/grants", async (req, res) => {
    const org = uuid.parse(req.params.orgId).toLowerCase();
    const key = idempotencyKey.parse(req.get("Idempotency-Key"));
    const { credits, reason } = creditGrantRequest.parse(req.body);
    const result = await transaction(res.locals.pool as Pool, (db) =>
      manualCreditGrant(db, {
        org,
        actor: res.locals.user.id,
        key,
        credits,
        reason: normalizeContent(reason),
        requestId: res.locals.requestId,
      }),
    );
    res.status(200).json(result);
  });
  router.patch("/admin/accounts/:kind/:id", async (req, res) => {
    const kind = req.params.kind;
    if (kind !== "users" && kind !== "organizations") throw missing();
    // Postgres matches uuids in any case; compare the canonical lower-case form.
    const id = uuid.parse(req.params.id).toLowerCase();
    const { active, reason } = adminAccount.parse(req.body);
    await transaction(res.locals.pool as Pool, async (db) => {
      if (kind === "users" && id === res.locals.user.id)
        throw conflict("INVALID_STATE", "Cannot change your own account state");
      const changed = await db.query(
        `UPDATE ${kind} SET is_active=$2 WHERE id=$1`,
        [id, active],
      );
      if (!changed.rowCount) throw missing();
      const action =
        (kind === "users" ? "USER_" : "ORG_") +
        (active ? "REACTIVATE" : "SUSPEND");
      await db.query(
        "INSERT INTO admin_audit (actor_user_id,action,target_type,target_id,reason) VALUES ($1,$2,$3,$4,$5)",
        [
          res.locals.user.id,
          action,
          kind === "users" ? "user" : "organization",
          id,
          reason,
        ],
      );
    });
    res.status(204).end();
  });
  router.delete("/orgs/:orgId/assets/:assetId", async (req, res) => {
    const id = uuid.parse(req.params.assetId);
    await mutation(res.locals, (db, org) => assetAction(db, org, id, "trash"));
    res.status(204).end();
  });
  for (const action of ["restore", "purge"] as const) {
    router.post("/orgs/:orgId/assets/:assetId/" + action, async (req, res) => {
      const id = uuid.parse(req.params.assetId);
      await mutation(res.locals, (db, org) => assetAction(db, org, id, action));
      res.status(action === "purge" ? 202 : 204).end();
    });
  }
  // Voices, catalog and admin voice routes (after the membership and admin gates).
  router.use(voiceRoutes({ signWav: options.signWav, mutation }));
  return router;
}
