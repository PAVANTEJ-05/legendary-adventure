// API client. The pages speak one contract (v0, docs/frontend-migration.md section 3). In mock mode the built-in
// mock answers it; otherwise lib/backend.ts translates each v0 call to the real API (docs/openapi.yaml) and back.
// Every call carries the auth header and fails with an ApiError that has an error code. Branch on err.code,
// never on the status or the message.

import {
  API_URL,
  MOCK,
  READ_ONLY,
  canEditLibrary,
  devTtsPreview,
  hostedDialogue,
} from "./config";
import {
  authHeaders,
  ensureFreshToken,
  refreshSession,
  clearSession,
} from "./auth";
import {
  handle as backend,
  isAdminAccountPath,
  isAdminGrantPath,
} from "./backend";

export class ApiError extends Error {
  code: string;
  status: number;
  requestId: string | null;
  details: any;
  constructor(
    message: string,
    {
      code = "UNKNOWN",
      status = 0,
      requestId = null,
      details = null,
    }: {
      code?: string;
      status?: number;
      requestId?: string | null;
      details?: any;
    } = {},
  ) {
    super(message);
    this.code = code;
    this.status = status;
    this.requestId = requestId;
    this.details = details;
  }
}

type ErrorHook = (err: ApiError) => void;
const errorHooks = new Set<ErrorHook>();
/** Run fn(err) for every error response (the app uses it for suspended accounts and lost access). */
export const onApiError = (fn: ErrorHook) => {
  errorHooks.add(fn);
  return () => {
    errorHooks.delete(fn);
  };
};

export type ApiRequest = {
  method?: string;
  body?: any;
  signal?: AbortSignal;
  idempotencyKey?: string;
};

let mockHandler: ((req: any) => Promise<{ status: number; data: any }>) | null =
  null;
async function mock() {
  if (!mockHandler) mockHandler = (await import("./mock")).handle;
  return mockHandler;
}

const orgLibraryPath =
  /^\/v1\/orgs\/[a-f0-9-]{36}\/(projects|assets)(?:\/([a-f0-9-]{36})(\/restore)?)?$/;
const orgVoicePath =
  /^\/v1\/orgs\/[a-f0-9-]{36}\/voices\/[a-f0-9-]{36}(?:\/(pick|trash|restore|keep))?$/;

function isLibraryWrite(path: string, method: string | undefined) {
  const route = orgLibraryPath.exec(path);
  if (!route) return false;
  const [, resource, id, restore] = route;
  if (restore) return method === "POST";
  if (id) return method === "PATCH" || method === "DELETE";
  return resource === "projects" && method === "POST";
}

async function send(
  path: string,
  { method, body, signal, idempotencyKey }: ApiRequest,
  headers: Record<string, string>,
): Promise<{ status: number; data: any }> {
  const previewWrite =
    method === "POST" &&
    devTtsPreview() &&
    /^\/v1\/orgs\/[a-f0-9-]{36}\/(estimates|jobs)$/.test(path);
  const libraryWrite = canEditLibrary() && isLibraryWrite(path, method);
  const voiceRoute = hostedDialogue() ? orgVoicePath.exec(path) : null;
  const voiceWrite =
    voiceRoute && method === (voiceRoute[1] ? "POST" : "PATCH");
  const adminWrite =
    (method === "POST" && isAdminGrantPath(path)) ||
    (method === "PATCH" && isAdminAccountPath(path));
  if (
    READ_ONLY &&
    method !== "GET" &&
    !previewWrite &&
    !libraryWrite &&
    !voiceWrite &&
    !adminWrite
  ) {
    throw new ApiError("This workspace is read-only.", {
      code: "NOT_SUPPORTED",
    });
  }
  if (READ_ONLY && !headers.Authorization) {
    return { status: 401, data: null };
  }
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
  if (MOCK) return (await mock())({ method, path, headers, body });
  return backend({
    method: method!,
    path,
    headers,
    body,
    signal,
    fetchRaw: raw,
  });
}

/** One HTTP call to the real API. Resolves to { status, data }; rejects only for network failures. */
async function raw(
  path: string,
  {
    method = "GET",
    headers = {},
    body,
    signal,
  }: {
    method?: string;
    headers?: Record<string, string>;
    body?: any;
    signal?: AbortSignal;
  } = {},
) {
  try {
    const resp = await fetch(API_URL + path, {
      method,
      signal,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await resp.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    return { status: resp.status, data };
  } catch (err: any) {
    if (err.name === "AbortError") throw err;
    throw new ApiError(
      "Could not reach the service. Check your connection and try again.",
      {
        code: "NETWORK_ERROR",
      },
    );
  }
}

/**
 * api('/v1/me') or api(orgPath('/jobs'), { method: 'POST', body, idempotencyKey }).
 * Resolves to the response body; rejects with ApiError.
 */
export async function api(
  path: string,
  { method = "GET", body, signal, idempotencyKey }: ApiRequest = {},
  retried = false,
): Promise<any> {
  await ensureFreshToken();
  const headers = authHeaders();
  const { status, data } = await send(
    path,
    { method, body, signal, idempotencyKey },
    headers,
  );
  if (status >= 200 && status < 300) return data;
  const e = data?.error || {};
  const err = new ApiError(
    e.message || `Request failed with status ${status}.`,
    {
      code: status === 401 ? "UNAUTHENTICATED" : e.code || "UNKNOWN",
      status,
      requestId: e.request_id || null,
      details: e.details || null,
    },
  );
  if (err.code === "UNAUTHENTICATED") {
    const current = authHeaders().Authorization;
    const alreadyRenewed = current && current !== headers.Authorization;
    if (
      !retried &&
      (alreadyRenewed ||
        ((!READ_ONLY || headers.Authorization) && (await refreshSession())))
    ) {
      return api(path, { method, body, signal, idempotencyKey }, true);
    }
    await clearSession();
  }
  for (const fn of errorHooks) {
    try {
      fn(err);
    } catch {
      /* a hook must not break the caller */
    }
  }
  throw err;
}

/** Fetch one page of a cursor list: resolves to { items, next_cursor }. */
export function page(
  path: string,
  params: Record<string, any> = {},
  cursor: string | null = null,
) {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params))
    if (v !== undefined && v !== null && v !== "") qs.set(k, v);
  if (cursor) qs.set("cursor", cursor);
  const q = qs.toString();
  return api(q ? `${path}?${q}` : path);
}

/** Async iterator over every item of a cursor list. */
export async function* paginate(
  path: string,
  params: Record<string, any> = {},
) {
  let cursor: string | null = null;
  do {
    const data: any = await page(path, params, cursor);
    yield* data.items;
    cursor = data.next_cursor;
  } while (cursor);
}

export const newKey = () => crypto.randomUUID();

// ---------------------------------------------------------------------------
// Error codes -> what the user is told (table 3.4). Actions live with the callers.

const MESSAGES: Record<string, string> = {
  USER_SUSPENDED: "This account is suspended. Contact support.",
  ORG_SUSPENDED: "This account is suspended. Contact support.",
  FORBIDDEN: "You don't have access to this, or it no longer exists.",
  NOT_FOUND: "You don't have access to this, or it no longer exists.",
  ACTIVE_JOB_EXISTS:
    "This workspace already has as many generations running as it can. Try again when one finishes.",
  ORG_VOICE_LIMIT:
    "Your workspace has reached its voice limit. Delete voices to make room; voices in Trash count until they are deleted.",
  VOICE_READ_ONLY: "Studio voices are read-only.",
  SERVICE_DISABLED: "Voice design is turned off right now.",
  PROVIDER_VOICE_LIMIT:
    "Voice design is at capacity right now. Try again later.",
  IDEMPOTENCY_CONFLICT: "Something changed. Please try again.",
  MODEL_DISABLED: "This model is unavailable right now.",
  PRICING_UNAVAILABLE: "No active pricing is available for this model.",
  PROVIDER_UNAVAILABLE: "The speech provider is disabled or paused.",
  PROJECT_NOT_ACTIVE:
    "That project is archived. Unarchive it or pick another project.",
  PROJECT_HAS_ACTIVE_JOBS:
    "This project still has a generation running. Try again when it finishes.",
  RECONCILING_JOB_LIMIT:
    "Earlier takes are still being checked. Try again in a few minutes.",
  INVALID_STATE: "That change is not possible in its current state.",
  NOT_SUPPORTED: "That is not available yet.",
  UNAVAILABLE: "The service is unavailable right now. Try again soon.",
  PROJECT_NAME_TAKEN: "A project with this name already exists.",
  RATE_LIMITED: "Too many requests. Try again in a moment.",
  GENERATION_FAILED: "Generation failed. Your credits were returned.",
};

/** The text to show for an error. */
export function errorText(err: any): string {
  if (!err) return "Something went wrong.";
  const d = err.details || {};
  switch (err.code) {
    case "VALIDATION_FAILED":
      return err.message;
    case "INSUFFICIENT_CREDITS":
      return d.required != null && d.available != null
        ? `Not enough credits. You need ${fmtCredits(d.required)}, you have ${fmtCredits(d.available)}.`
        : "Not enough credits for this generation.";
    case "AUTHORIZATION_TOO_LOW":
      return d.required != null
        ? `The price changed. This now needs ${fmtCredits(d.required)} credits.`
        : "The price changed.";
    case "NETWORK_ERROR":
      return err.message;
    default:
      if (MESSAGES[err.code]) return MESSAGES[err.code];
      if (!(err instanceof ApiError))
        return err.message || "Something went wrong.";
      return err.requestId
        ? `${err.message} (Request ${err.requestId})`
        : err.message;
  }
}

/** Keep API integer strings exact, including values above Number.MAX_SAFE_INTEGER. */
export function fmtCredits(value: any) {
  if (typeof value === "string" && /^-?\d+$/.test(value))
    return BigInt(value).toLocaleString();
  const n = Number(value);
  return Number.isFinite(n)
    ? n.toLocaleString(undefined, { maximumFractionDigits: 2 })
    : "–";
}
