// Adapter from the UI's contract (v0, the same one lib/mock.ts implements) to the real API (docs/openapi.yaml).
// lib/api.ts calls handle() for every request outside mock mode. Each v0 route the backend also has is sent to the
// backend's route, and the answer is reshaped to v0 (field names, status codes, error codes).
//
// Nothing is made up here. Data the backend does not return stays null, and a route the backend does not have
// answers NOT_SUPPORTED. The pages do not call those routes: lib/config.ts SUPPORTS fades the features instead.
// The one exception is local mode's model catalog and voice list, fixed values from lib/gemini-tts.ts.

import { hostedDialogue, LOCAL } from "./config";
import {
  GEMINI_TTS_MODEL,
  dialogueRequest,
  dialogueTooLarge,
  localCatalog,
  localVoiceLibrary,
  officialVoice,
  type DialogueRequest,
} from "./gemini-tts";
import type { operations } from "../src/api/generated/schema";

type ReadResult<
  Operation extends "getProfile" | "listOrganizations" | "list_projects",
> = operations[Operation]["responses"][200]["content"]["application/json"];

// ---------------------------------------------------------------------------
// Errors

class Fail {
  status: number;
  code: string;
  message: string;
  details: any;
  requestId?: string | null;
  constructor(status: number, code: string, message: string, details?: any) {
    this.status = status;
    this.code = code;
    this.message = message;
    this.details = details;
  }
}
const fail = (
  status: number,
  code: string,
  message: string,
  details?: any,
): never => {
  throw new Fail(status, code, message, details);
};
const notSupported = (what: string) =>
  fail(501, "NOT_SUPPORTED", `${what} is not available yet.`);

/** Messages for voice design requests, where the TTS wording ("script", "voice and style") does not fit. */
const DESIGN_ERRORS: Record<string, string> = {
  INVALID_REQUEST:
    "The design was not accepted. Check the name, the description and the language.",
  MODEL_INPUT_LIMIT: "Too many variants for this model. Choose fewer.",
  BASE_VOICE_UNAVAILABLE:
    "The base voice is not available. Choose another voice or remove it.",
};

/** Messages for sound effect and music requests. */
const AUDIO_ERRORS: Record<string, string> = {
  INVALID_REQUEST: "The request was not accepted. Check the description.",
  MODEL_INPUT_LIMIT: "The description is too long. Shorten it and try again.",
};

type Service = "tts" | "voice_design" | "sfx" | "bgm";
const AUDIO_SERVICES = ["sfx", "bgm"];

/** The backend's error, renamed where the UI already has a code for the same situation. */
function translateError(
  status: number,
  error: any = {},
  service: Service = "tts",
) {
  const {
    code = "UNKNOWN",
    message = `Request failed with status ${status}.`,
    request_id: requestId,
    ...rest
  } = error;
  if (service === "voice_design" && DESIGN_ERRORS[code])
    return Object.assign(
      new Fail(status, "VALIDATION_FAILED", DESIGN_ERRORS[code]),
      { requestId },
    );
  if (AUDIO_SERVICES.includes(service) && AUDIO_ERRORS[code])
    return Object.assign(
      new Fail(status, "VALIDATION_FAILED", AUDIO_ERRORS[code]),
      { requestId },
    );
  switch (code) {
    case "ACTIVE_JOB_LIMIT":
      return new Fail(status, "ACTIVE_JOB_EXISTS", message);
    case "ESTIMATE_CHANGED":
      return new Fail(status, "AUTHORIZATION_TOO_LOW", message, {
        required: rest.estimate?.max_credits ?? null,
      });
    case "INVALID_REQUEST":
      return new Fail(
        status,
        "VALIDATION_FAILED",
        "The request was not accepted. Check the script, voice and style.",
      );
    case "MODEL_INPUT_LIMIT":
      return new Fail(
        status,
        "VALIDATION_FAILED",
        "The script is too long for this model. Shorten it and try again.",
      );
    case "VOICE_READ_ONLY": // a Studio (global) voice through the org routes; admins use /v1/admin/voices
      return new Fail(status, code, "Studio voices are read-only.");
    case "VOICE_UNAVAILABLE":
      return new Fail(
        status,
        "VALIDATION_FAILED",
        "This voice is not available for the selected model. Pick another voice.",
      );
    default:
      return Object.assign(
        new Fail(status, code, message, Object.keys(rest).length ? rest : null),
        { requestId },
      );
  }
}

// ---------------------------------------------------------------------------
// Calls to the real API

type FetchRaw = (
  path: string,
  opts: {
    method?: string;
    headers?: Record<string, string>;
    body?: any;
    signal?: AbortSignal;
  },
) => Promise<{ status: number; data: any }>;
type Ctx = {
  fetchRaw: FetchRaw;
  headers: Record<string, string>;
  signal?: AbortSignal;
};

// Every helper takes ctx, the request being handled ({ fetchRaw, headers, signal }): requests run concurrently.
async function call(
  ctx: Ctx,
  path: string,
  {
    method = "GET",
    body,
    idempotent = false,
    service,
  }: {
    method?: string;
    body?: any;
    idempotent?: boolean;
    service?: Service;
  } = {},
) {
  const headers: Record<string, string> = {};
  if (ctx.headers.Authorization)
    headers.Authorization = ctx.headers.Authorization;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (idempotent && ctx.headers["Idempotency-Key"])
    headers["Idempotency-Key"] = ctx.headers["Idempotency-Key"];
  const { status, data } = await ctx.fetchRaw(path, {
    method,
    headers,
    body,
    signal: ctx.signal,
  });
  if (status >= 200 && status < 300) return { status, data };
  throw translateError(status, data?.error, service);
}
const get = async <T = any>(ctx: Ctx, path: string): Promise<T> =>
  (await call(ctx, path)).data;

const query = (params: Record<string, any>) => {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params))
    if (v !== undefined && v !== null && v !== "") qs.set(k, v);
  const s = qs.toString();
  return s ? `?${s}` : "";
};
/** v0 uses project_id=none for clips outside every project; the backend calls that 'unfiled'. */
const projectFilter = (pid: string | null) =>
  pid === "none" ? "unfiled" : pid || undefined;
const limitOf = (qs: URLSearchParams, fallback = 30) =>
  Math.min(100, Math.max(1, Number(qs.get("limit")) || fallback));

// ---------------------------------------------------------------------------
// Shapes

const projectView = (p: any) => ({
  id: p.id,
  name: p.name,
  description: "",
  is_archived: p.status === "ARCHIVED",
  status: p.status,
  purge_after: p.purge_after,
  asset_count: null, // not reported by the backend
});

// Fields set to null are not returned by the backend yet (see lib/config.ts SUPPORTS).
const jobView = (j: any, full = false) => ({
  id: j.id,
  service: j.service,
  model: null,
  status: j.status,
  project_id: j.project_id,
  summary: null,
  voices: null,
  reserved_credits: j.reserved_credits,
  charged_credits: j.charged_credits,
  error_code: j.safe_error_code,
  asset_id: null,
  created_at: j.created_at,
  finished_at: null,
  ...(j.variants != null ? { variants: j.variants } : {}), // voice_design jobs only
  ...(j.held_output_ms != null ? { held_output_ms: j.held_output_ms } : {}), // sfx and bgm jobs only: the held length
  ...(full ? { input: null } : {}),
});

const assetView = (a: any) => ({
  id: a.id,
  job_id: a.job_id,
  project_id: a.project_id,
  service: a.service ?? "tts", // the backend names the job's service (tts, sfx, bgm)
  title: a.title ?? null,
  summary: a.title ?? null,
  purge_after: a.purge_after,
  voices: a.voices ?? null, // speech clips only: [{ speaker, voice_id }]
  duration_ms: Number(a.duration_ms) || 0,
  mime_type: "audio/wav",
  deletion_status: a.status,
  created_at: a.created_at,
  overage_credits: a.overage_credits ?? null, // extra credits for a clip longer than its hold
  held_output_ms: a.held_output_ms ?? null, // sfx and bgm only
});

/** v0 TTS input ({ speakers, turns }) to the backend's ({ text, voice_id, style }). */
function ttsInput(input: any) {
  const turns = (input?.turns || []).filter((t: any) =>
    String(t.text || "").trim(),
  );
  if (!turns.length)
    fail(400, "VALIDATION_FAILED", "Write something for the voice to say.");
  if (turns.length > 1 || new Set(turns.map((t: any) => t.speaker)).size > 1) {
    fail(
      400,
      "VALIDATION_FAILED",
      "This model reads one block with one voice. Remove the extra blocks or speakers.",
    );
  }
  const [turn] = turns;
  const voice = (input.speakers || []).find(
    (sp: any) => sp.name === turn.speaker,
  )?.voice_id;
  if (!voice) fail(400, "VALIDATION_FAILED", `"${turn.speaker}" has no voice.`);
  const style = String(turn.style || "").trim();
  return { text: turn.text, voice_id: voice, ...(style ? { style } : {}) };
}

type GenerationEstimateBody =
  operations["estimateGeneration"]["requestBody"]["content"]["application/json"];

function ttsRequest(body: any): GenerationEstimateBody {
  if (body?.service !== "tts")
    fail(409, "MODEL_DISABLED", "This service is unavailable.");
  if (body.schema_version === 2) {
    if (!(LOCAL || hostedDialogue()) || body.model !== GEMINI_TTS_MODEL)
      return notSupported("Dialogue generation");
    let request: DialogueRequest;
    try {
      request = dialogueRequest(body);
    } catch (err: any) {
      return fail(400, "VALIDATION_FAILED", err.message);
    }
    if (dialogueTooLarge(body))
      fail(
        400,
        "VALIDATION_FAILED",
        "The script is too long to send in one request. Shorten it and try again.",
      );
    return request;
  }
  return {
    service: "tts",
    model: body.model,
    input: ttsInput(body.input),
    ...(body.project_id ? { project_id: body.project_id } : {}),
  };
}

async function allProjects(ctx: Ctx, org: string) {
  const items: ReadResult<"list_projects">["items"] = [];
  let cursor: string | null = null;
  do {
    const data: ReadResult<"list_projects"> = await get(
      ctx,
      `/v1/orgs/${org}/projects${query({ limit: 100, cursor })}`,
    );
    items.push(...data.items);
    cursor = data.next_cursor;
  } while (cursor);
  return items;
}

/** Local mode: signed S3 URLs point at the emulator's self-signed HTTPS port. app/s3-local/[...path]/route.ts
 *  serves /s3-local from there with the same path and query, so the signature still matches and the browser
 *  sees same-origin. */
const playableUrl = (url: string) =>
  LOCAL
    ? String(url).replace(/^https:\/\/127\.0\.0\.1:9297/, "/s3-local")
    : url;

// ---------------------------------------------------------------------------
// Voice design (docs/plans/phase-6-voice-design.md, API contract)

/** The voice design request the backend accepts (a strict object): only the contract's fields. Built-in base
 *  voices get their official spelling ("kore" -> "Kore"); designed ones ("voice_...") are sent unchanged. */
export function voiceDesignRequest(body: any) {
  const out: Record<string, any> = {
    service: "voice_design",
    name: String(body?.name ?? ""),
    description: String(body?.description ?? ""),
    language_code: String(body?.language_code ?? ""),
    variants: Number(body?.variants),
  };
  if (body?.gender) out.gender = String(body.gender);
  if (body?.base_voice) out.base_voice = officialVoice(String(body.base_voice));
  if (body?.project_id) out.project_id = String(body.project_id);
  return out;
}

// ---------------------------------------------------------------------------
// Sound effects and music (docs/plans/phase-8-sfx-music.md, API contract)

/** The sound effect or music request the backend accepts: only the contract's fields. duration_seconds (the
 *  length asked for) is sent only when there is one: left out, the model picks the length (Auto). The backend
 *  checks its range. */
export function audioGenerationRequest(body: any) {
  const out: Record<string, any> = {
    service: body?.service === "bgm" ? "bgm" : "sfx",
    prompt: String(body?.prompt ?? ""),
  };
  if (body?.project_id) out.project_id = String(body.project_id);
  if (body?.duration_seconds != null && body.duration_seconds !== "")
    out.duration_seconds = Number(body.duration_seconds);
  return out;
}

/** Local mode and the hosted workspace (dev preview, production): the fixed TTS catalog plus the services the
 *  backend's own catalog adds (voice design, sound effects, music). The backend route may not exist yet; then the fixed catalog is all
 *  there is. */
async function orgCatalog(ctx: Ctx, base: string) {
  if (!LOCAL && !hostedDialogue()) return get(ctx, `${base}/catalog`);
  const local = localCatalog();
  let remote: any = null;
  try {
    remote = await get(ctx, `${base}/catalog`);
  } catch {
    remote = null;
  }
  const have = new Set(local.services.map((s) => s.service));
  return {
    services: [
      ...local.services,
      ...((remote?.services as any[]) || []).filter(
        (s) => s && !have.has(s.service),
      ),
    ],
  };
}

const VOICE_ACTIONS = ["pick", "trash", "restore", "keep"];
const ADMIN_VOICE_ACTIONS = ["rename", "trash", "restore", "keep", "purge"];

/** /v1/orgs/:orgId/voices... The contract's shapes are the UI's, so answers pass through; only sample links are
 *  made playable in local mode. */
async function voices(
  ctx: Ctx,
  base: string,
  method: string,
  id: string | undefined,
  sub: string | undefined,
  qs: URLSearchParams,
  body: any,
) {
  if (!id && method === "GET") {
    const data = await get(
      ctx,
      `${base}/voices${query({ scope: qs.get("scope"), status: qs.get("status"), job_id: qs.get("job_id") })}`,
    );
    return {
      voices: data.voices || [],
      org_voice_count: data.org_voice_count ?? null,
      org_voice_cap: data.org_voice_cap ?? null,
    };
  }
  if (id && !sub && method === "GET") return get(ctx, `${base}/voices/${id}`);
  if (id && sub === "preview-url" && method === "GET") {
    const data = await get(ctx, `${base}/voices/${id}/preview-url`);
    return { url: playableUrl(data.url), expires_at: data.expires_at };
  }
  if (id && !sub && method === "PATCH") {
    const { data } = await call(ctx, `${base}/voices/${id}`, {
      method: "PATCH",
      body: { name: String(body?.name ?? "") },
    });
    return data;
  }
  if (id && sub && VOICE_ACTIONS.includes(sub) && method === "POST") {
    const { data } = await call(ctx, `${base}/voices/${id}/${sub}`, {
      method: "POST",
    });
    return data;
  }
  return fail(404, "NOT_FOUND", "No such endpoint.");
}

// ---------------------------------------------------------------------------
// Router

async function route(
  ctx: Ctx,
  method: string,
  url: URL,
  body: any,
): Promise<any> {
  const qs = url.searchParams;
  const parts = url.pathname.split("/").filter(Boolean); // v1, ...

  if (method === "GET" && url.pathname === "/v1/me") {
    const [me, orgs] = await Promise.all([
      get<ReadResult<"getProfile">>(ctx, "/v1/me"),
      get<ReadResult<"listOrganizations">>(ctx, "/v1/orgs"),
    ]);
    return {
      user: {
        id: me.id,
        email: me.email ?? null,
        is_admin: me.is_admin === true,
      },
      organizations: orgs.items.map((o) => ({
        id: o.id,
        name: o.name,
        kind: o.id === me.org_id ? "personal" : null,
        role: String(o.role).toLowerCase(),
      })),
    };
  }
  // Local mode: fixed answers for Gemini 3.8 Flash TTS (lib/gemini-tts.ts) until the backend has these routes.
  if (method === "GET" && url.pathname === "/v1/catalog")
    return LOCAL || hostedDialogue()
      ? localCatalog()
      : notSupported("The model catalog");
  if (method === "GET" && url.pathname === "/v1/catalog/voices")
    return LOCAL || hostedDialogue()
      ? localVoiceLibrary()
      : notSupported("The voice library");
  if (parts[1] === "admin") {
    if (
      method === "GET" &&
      parts.length === 3 &&
      ["overview", "orgs"].includes(parts[2])
    ) {
      return get(ctx, url.pathname + url.search);
    }
    if (method === "POST" && isAdminGrantPath(url.pathname)) {
      const { data } = await call(ctx, url.pathname, {
        method,
        body,
        idempotent: true,
      });
      return data;
    }
    if (method === "PATCH" && isAdminAccountPath(url.pathname)) {
      await call(ctx, url.pathname, { method, body });
      return { __status: 204 };
    }
  }
  if (parts[1] === "admin" && parts[2] === "voices") {
    const [voiceId, action] = parts.slice(3);
    if (!voiceId && method === "GET")
      return get(ctx, `/v1/admin/voices${url.search}`);
    if (
      voiceId &&
      action &&
      ADMIN_VOICE_ACTIONS.includes(action) &&
      method === "POST"
    ) {
      const { data } = await call(
        ctx,
        `/v1/admin/voices/${voiceId}/${action}`,
        {
          method: "POST",
          ...(action === "rename"
            ? { body: { name: String(body?.name ?? "") } }
            : {}),
        },
      );
      return data;
    }
  }
  if (parts[1] !== "orgs" || !parts[2])
    fail(404, "NOT_FOUND", "No such endpoint.");

  const org = parts[2];
  const base = `/v1/orgs/${org}`;
  const [res, id, sub] = parts.slice(3);

  if (res === "catalog" && !id && method === "GET")
    return orgCatalog(ctx, base);
  if (res === "voices") return voices(ctx, base, method, id, sub, qs, body);

  if (body?.service === "voice_design" && method === "POST" && !id) {
    if (res === "estimates") {
      const { data } = await call(ctx, `${base}/estimates`, {
        method: "POST",
        body: voiceDesignRequest(body),
        service: "voice_design",
      });
      return {
        estimated_credits: data.estimated_credits,
        maximum_credits: data.max_credits,
        estimated_output_ms: null,
        per_item_credits: data.per_item_credits ?? null,
        variants: data.variants ?? null,
      };
    }
    if (res === "jobs") {
      const { data } = await call(ctx, `${base}/jobs`, {
        method: "POST",
        body: {
          ...voiceDesignRequest(body),
          max_authorized_credits: String(body.max_authorized_credits),
        },
        idempotent: true,
        service: "voice_design",
      });
      return {
        __status: 202,
        job_id: data.job_id,
        status: data.status,
        reserved_credits: data.reserved_credits,
        service: data.service ?? "voice_design",
      };
    }
  }

  if (AUDIO_SERVICES.includes(body?.service) && method === "POST" && !id) {
    const service = body.service as Service;
    if (res === "estimates") {
      const { data } = await call(ctx, `${base}/estimates`, {
        method: "POST",
        body: audioGenerationRequest(body),
        service,
      });
      return {
        estimated_credits: data.estimated_credits,
        maximum_credits: data.max_credits,
        estimated_output_ms: null,
        credits_per_minute: data.credits_per_minute ?? null,
        max_output_ms: data.max_output_ms ?? null,
        provider_max_output_ms: data.provider_max_output_ms ?? null,
      };
    }
    if (res === "jobs") {
      const { data } = await call(ctx, `${base}/jobs`, {
        method: "POST",
        body: {
          ...audioGenerationRequest(body),
          max_authorized_credits: String(body.max_authorized_credits),
        },
        idempotent: true,
        service,
      });
      return {
        __status: 202,
        job_id: data.job_id,
        status: data.status,
        reserved_credits: data.reserved_credits,
        service: data.service ?? service,
      };
    }
  }

  if (res === "estimates" && method === "POST") {
    const { data } = await call(ctx, `${base}/estimates`, {
      method: "POST",
      body: ttsRequest(body),
    });
    return {
      estimated_credits: data.estimated_credits,
      maximum_credits: data.max_credits,
      estimated_output_ms: null,
    };
  }

  if (res === "jobs" && !id && method === "POST") {
    const request = {
      ...ttsRequest(body),
      max_authorized_credits: String(body.max_authorized_credits),
    };
    const { data } = await call(ctx, `${base}/jobs`, {
      method: "POST",
      body: request,
      idempotent: true,
    });
    return {
      __status: 202,
      job_id: data.job_id,
      status: data.status,
      reserved_credits: data.reserved_credits,
    };
  }
  if (res === "jobs" && !id && method === "GET") {
    const data = await get(
      ctx,
      `${base}/jobs${query({ project_id: projectFilter(qs.get("project_id")), service: qs.get("service"), status: qs.get("status"), cursor: qs.get("cursor"), limit: limitOf(qs) })}`,
    );
    return {
      items: data.items.map((j: any) => jobView(j)),
      next_cursor: data.next_cursor,
    };
  }
  if (res === "jobs" && id && method === "GET")
    return jobView(await get(ctx, `${base}/jobs/${id}`), true);

  if (
    res === "recycle-bin" &&
    (id === "projects" || id === "assets") &&
    method === "GET"
  ) {
    const data = await get(
      ctx,
      `${base}/recycle-bin/${id}${query({ cursor: qs.get("cursor"), limit: limitOf(qs) })}`,
    );
    return {
      items: data.items.map(id === "projects" ? projectView : assetView),
      next_cursor: data.next_cursor,
    };
  }
  if (
    (res === "projects" || res === "assets") &&
    id &&
    sub === "restore" &&
    method === "POST"
  ) {
    await call(ctx, `${base}/${res}/${id}/restore`, { method });
    return {};
  }

  if (res === "assets") {
    if (!id && method === "GET") {
      if (qs.get("q")) notSupported("Searching clips");
      const data = await get(
        ctx,
        `${base}/assets${query({ project_id: projectFilter(qs.get("project_id")), service: qs.get("service"), cursor: qs.get("cursor"), limit: limitOf(qs) })}`,
      );
      return {
        items: data.items.map(assetView),
        next_cursor: data.next_cursor,
      };
    }
    if (id && sub === "url" && method === "GET") {
      const data = await get(ctx, `${base}/assets/${id}/url`);
      return { url: playableUrl(data.url), expires_at: data.expires_at };
    }
    if (id && !sub && method === "GET")
      return assetView(await get(ctx, `${base}/assets/${id}`));
    if (id && !sub && method === "PATCH") {
      if (body?.project_id !== undefined)
        notSupported("Moving clips between projects");
      const { data } = await call(ctx, `${base}/assets/${id}`, {
        method,
        body: { title: body?.title },
      });
      return assetView(data);
    }
    if (id && !sub && method === "DELETE") {
      await call(ctx, `${base}/assets/${id}`, { method: "DELETE" }); // the backend moves it to its recycle bin
      return { __status: 202, deletion_status: "TRASHED" };
    }
  }

  if (res === "projects") {
    if (id && !sub && method === "DELETE") {
      await call(ctx, `${base}/projects/${id}`, { method });
      return {};
    }
    if (!id && method === "GET") {
      return {
        items: (await allProjects(ctx, org)).map(projectView),
        unfiled_count: null,
      };
    }
    if (!id && method === "POST") {
      const { data } = await call(ctx, `${base}/projects`, {
        method: "POST",
        body: { name: String(body?.name ?? "") },
      });
      return projectView(data);
    }
    if (id && !sub && method === "PATCH") {
      if (body?.name !== undefined) {
        await call(ctx, `${base}/projects/${id}`, {
          method: "PATCH",
          body: { name: String(body.name) },
        });
      }
      if (body?.is_archived !== undefined) {
        await call(
          ctx,
          `${base}/projects/${id}/${body.is_archived ? "archive" : "unarchive"}`,
          { method: "POST" },
        );
      }
      return projectView(await get(ctx, `${base}/projects/${id}`));
    }
  }

  if (res === "credits" && id === "balance" && method === "GET")
    return get(ctx, `${base}/credits/balance`);
  if (res === "credits" && id === "ledger" && method === "GET")
    notSupported("Credit history");

  fail(404, "NOT_FOUND", "No such endpoint.");
}

export const isAdminGrantPath = (path: string) =>
  /^\/v1\/admin\/orgs\/[a-f0-9-]{36}\/credits\/grants$/.test(path);

export const isAdminAccountPath = (path: string) =>
  /^\/v1\/admin\/accounts\/(users|organizations)\/[a-f0-9-]{36}$/.test(path);

/** Called by lib/api.ts outside mock mode. Resolves to { status, data } in v0 shape, like lib/mock.ts. */
export async function handle({
  method,
  path,
  headers,
  body,
  signal,
  fetchRaw,
}: {
  method: string;
  path: string;
  headers: Record<string, string>;
  body?: any;
  signal?: AbortSignal;
  fetchRaw: FetchRaw;
}): Promise<{ status: number; data: any }> {
  const ctx: Ctx = { fetchRaw, headers, signal };
  try {
    const data = await route(
      ctx,
      method,
      new URL(path, "http://api.local"),
      body,
    );
    const status = data?.__status || 200;
    if (data) delete data.__status;
    return { status, data };
  } catch (err) {
    if (!(err instanceof Fail)) throw err;
    return {
      status: err.status,
      data: {
        error: {
          code: err.code,
          message: err.message,
          request_id: err.requestId ?? null,
          details: err.details,
        },
      },
    };
  }
}
