/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unused-vars -- test fakes and spec-shaped fixtures */
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createFakePool, type FakePool } from "../helpers/fake-pool.js";
import { BASE_CLAIMS } from "../helpers/apigw.js";
import { loadApiHandler } from "../helpers/load-api.js";

// Reset spies and stubbed env before each test (the unit-test package ran
// with restoreMocks and unstubEnvs switched on).
beforeEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

// Function 1: Read the caller. Probe: GET /v1/me through the API handler.
const USER = "10000000-0000-4000-8000-000000000002";
const ORG = "20000000-0000-4000-8000-000000000002";
const V = { ...BASE_CLAIMS };
const ISS = "http://127.0.0.1:5001";
const UNAUTHENTICATED = {
  code: "UNAUTHENTICATED",
  message: "Valid access token required",
};
const FORBIDDEN = { code: "FORBIDDEN", message: "Access denied" };

const db = vi.hoisted(() => ({ current: undefined as FakePool | undefined }));
vi.mock("../../../src/database/client.js", async (importOriginal) => {
  const real =
    await importOriginal<typeof import("../../../src/database/client.js")>();
  return { ...real, createPool: vi.fn(() => db.current!.pool) };
});

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  db.current = createFakePool()
    .respond(/\busers\b/i, [{ id: USER, org_id: ORG, is_active: true }])
    // /me's is_admin check: not a platform admin.
    .respond(/platform_admins/i, []);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** Settings of V: COGNITO_API_SCOPE unset. */
const load = (env: Record<string, string | undefined> = {}) =>
  loadApiHandler({ COGNITO_API_SCOPE: undefined, ...env });

const without = (key: keyof typeof V) => {
  const { [key]: _drop, ...rest } = V;
  return rest;
};

// Build-set refusals (input → expected status), reused by RC-34.
const refusals: {
  id: string;
  claims: Record<string, unknown> | null;
  status: 401 | 403;
}[] = [
  { id: "RC-05", claims: null, status: 401 },
  { id: "RC-07", claims: null, status: 401 },
  { id: "RC-09", claims: without("iss"), status: 401 },
  { id: "RC-13", claims: without("sub"), status: 401 },
  { id: "RC-17", claims: { ...V, sub: "s".repeat(513) }, status: 401 },
  { id: "RC-18", claims: { ...V, token_use: "id" }, status: 401 },
  { id: "RC-22", claims: { ...V, scope: ["film-assets/access"] }, status: 401 },
  { id: "RC-23", claims: { ...V, iss: ISS + "/" }, status: 401 },
  { id: "RC-24", claims: { ...V, client_id: "other-client" }, status: 401 },
  { id: "RC-26", claims: { ...V, scope: "openid profile" }, status: 403 },
  {
    id: "RC-27",
    claims: { ...V, scope: "film-assets/access-admin" },
    status: 403,
  },
  {
    id: "RC-31",
    claims: { ...V, client_id: "other-client", scope: "openid" },
    status: 401,
  },
];

/** A value counts as sent when it is a parameter or written as a literal in the text (spec rules, line 29). */
const sentValue = (q: { text: string; values?: unknown[] }, value: string) =>
  (q.values ?? []).includes(value) || String(q.text).includes(value);

function expectError(
  res: { status: number; body: any; headers: Record<string, string> },
  status: number,
) {
  expect(res.status).toBe(status);
  expect(res.body).toEqual({
    error: {
      ...(status === 401 ? UNAUTHENTICATED : FORBIDDEN),
      request_id: res.headers["x-request-id"],
    },
  });
}

test("RC-01 lets a valid access token through and queries the pool once with iss and sub", async () => {
  const { call } = await load();

  const res = await call({ path: "/v1/me", claims: V });

  expect(res.status).toBe(200);
  expect(res.body).toEqual({ id: USER, org_id: ORG, is_admin: false });
  // Spec: "fake pool queried once with iss and sub from V" (parameter or literal, any position).
  // The second statement is /me's own is_admin check.
  expect(db.current!.calls).toHaveLength(2);
  expect(db.current!.calls[1].text).toMatch(/platform_admins/);
  expect(sentValue(db.current!.calls[0], ISS)).toBe(true);
  expect(sentValue(db.current!.calls[0], "local-owner")).toBe(true);
});

test("RC-02 answers /health without a token and never touches the pool", async () => {
  const { call } = await load();

  const res = await call({ path: "/health", claims: null });

  expect(res.status).toBe(200);
  expect(res.body).toEqual({ status: "ok" });
  expect(db.current!.calls).toHaveLength(0);
  expect(db.current!.pool.query).not.toHaveBeenCalled();
  expect(db.current!.pool.connect).not.toHaveBeenCalled();
});

test("RC-05 puts the X-Request-Id value in error.request_id", async () => {
  const { call } = await load();

  const res = await call({ path: "/v1/me", claims: null });

  expect(res.status).toBe(401);
  // Spec: "error.request_id equals the X-Request-Id header" (the UUID shape is RC-03, Hold).
  expect(res.headers["x-request-id"]).toBeTruthy();
  expect(res.body.error.request_id).toBe(res.headers["x-request-id"]);
});

test("RC-06 writes one safe log line per request holding only request id and status", async () => {
  const { call } = await load();
  const lines: unknown[][] = [];
  vi.spyOn(console, "log").mockImplementation(
    (...args) => void lines.push(args),
  );
  const requests = [
    { claims: V, status: 200 },
    { claims: null, status: 401 },
  ];

  for (const request of requests) {
    lines.length = 0;
    const res = await call({ path: "/v1/me", claims: request.claims });

    expect(res.status).toBe(request.status);
    expect(lines).toHaveLength(1);
    // Spec: "holding only the request id and the status; no sub, iss or scope text".
    // The line format is not specified, so the check is format-agnostic.
    const text = lines[0]
      .map((a) => (typeof a === "string" ? a : JSON.stringify(a)))
      .join(" ");
    expect(text).toContain(res.headers["x-request-id"]);
    expect(text).toContain(String(request.status));
    for (const secret of ["local-owner", ISS, "film-assets/access"])
      expect(text).not.toContain(secret);
    // "only": once the request id and the status are removed, no value text is left
    // (keys, quotes, braces, separators and whitespace are allowed).
    const rest = text
      .replace(res.headers["x-request-id"], "")
      .replace(String(request.status), "");
    const values = (() => {
      try {
        const parsed = JSON.parse(text);
        return typeof parsed === "object" && parsed
          ? Object.values(parsed).map(String)
          : null;
      } catch {
        return null;
      }
    })();
    if (values)
      expect(values.sort()).toEqual(
        [res.headers["x-request-id"], String(request.status)].sort(),
      );
    else expect(rest).not.toMatch(/[\/:@.]/);
  }
});

test("RC-07 refuses an event without an authorizer block with 401", async () => {
  const { call } = await load();

  const res = await call({ path: "/v1/me", claims: null });

  expectError(res, 401);
});

test("RC-09 refuses claims without iss with 401", async () => {
  const { call } = await load();

  const res = await call({ path: "/v1/me", claims: without("iss") });

  expectError(res, 401);
});

test("RC-13 refuses claims without sub with 401", async () => {
  const { call } = await load();

  const res = await call({ path: "/v1/me", claims: without("sub") });

  expectError(res, 401);
});

test("RC-17 refuses a sub over 512 characters with 401", async () => {
  const { call } = await load();

  const res = await call({
    path: "/v1/me",
    claims: { ...V, sub: "s".repeat(513) },
  });

  expectError(res, 401);
});

test("RC-18 refuses an ID token with 401", async () => {
  const { call } = await load();

  const res = await call({ path: "/v1/me", claims: { ...V, token_use: "id" } });

  expectError(res, 401);
});

test("RC-22 refuses a scope that is not text with 401", async () => {
  const { call } = await load();

  const res = await call({
    path: "/v1/me",
    claims: { ...V, scope: ["film-assets/access"] },
  });

  expectError(res, 401);
});

test("RC-23 refuses an issuer with a trailing slash with 401", async () => {
  const { call } = await load();

  const res = await call({ path: "/v1/me", claims: { ...V, iss: ISS + "/" } });

  expectError(res, 401);
});

test("RC-24 refuses another client id with 401", async () => {
  const { call } = await load();

  const res = await call({
    path: "/v1/me",
    claims: { ...V, client_id: "other-client" },
  });

  expectError(res, 401);
});

test("RC-25 accepts the scope when it is one of several", async () => {
  const { call } = await load();

  const res = await call({
    path: "/v1/me",
    claims: { ...V, scope: "openid film-assets/access profile" },
  });

  expect(res.status).toBe(200);
  expect(res.body).toEqual({ id: USER, org_id: ORG, is_admin: false });
});

test("RC-26 refuses a token without the API scope with 403", async () => {
  const { call } = await load();

  const res = await call({
    path: "/v1/me",
    claims: { ...V, scope: "openid profile" },
  });

  expectError(res, 403);
});

test("RC-27 treats the scope as a whole word and refuses film-assets/access-admin with 403", async () => {
  const { call } = await load();

  const res = await call({
    path: "/v1/me",
    claims: { ...V, scope: "film-assets/access-admin" },
  });

  expectError(res, 403);
});

test("RC-29 honours a custom COGNITO_API_SCOPE", async () => {
  const { call } = await load({ COGNITO_API_SCOPE: "custom/x" });

  const res = await call({
    path: "/v1/me",
    claims: { ...V, scope: "custom/x" },
  });

  expect(res.status).toBe(200);
  expect(res.body).toEqual({ id: USER, org_id: ORG, is_admin: false });
});

test("RC-31 answers 401, not 403, when both the client and the scope are wrong", async () => {
  const { call } = await load();

  const res = await call({
    path: "/v1/me",
    claims: { ...V, client_id: "other-client", scope: "openid" },
  });

  expectError(res, 401);
});

test("RC-32 does not recheck expiry and accepts an exp in the past", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-09T12:00:00Z"));
  const { call } = await load();

  const res = await call({
    path: "/v1/me",
    claims: { ...V, exp: 1_700_000_000 },
  });

  vi.useRealTimers();
  expect(res.status).toBe(200);
  expect(res.body).toEqual({ id: USER, org_id: ORG, is_admin: false });
});

test("RC-34 touches no database on any 401 or 403 refusal", async () => {
  const { call } = await load();

  for (const refusal of refusals) {
    db.current!.reset();
    const res = await call({ path: "/v1/me", claims: refusal.claims });

    expect(res.status, refusal.id).toBe(refusal.status);
    expect(db.current!.calls, refusal.id).toHaveLength(0);
    expect(db.current!.pool.connect, refusal.id).not.toHaveBeenCalled();
  }
});

/** The one-letter sub a lookup was sent: a parameter, or a quoted literal in the text. */
const sentSub = (q: { text: string; values?: unknown[] }): "a" | "b" => {
  const has = (v: string) =>
    (q.values ?? []).includes(v) || String(q.text).includes(`'${v}'`);
  return has("a") && !has("b") ? "a" : "b";
};

test("RC-35 keeps claims per request when two handler calls overlap", async () => {
  const { call } = await load();
  const rows: Record<
    string,
    { id: string; org_id: string; is_active: boolean }
  > = {
    a: {
      id: "10000000-0000-4000-8000-00000000000a",
      org_id: "20000000-0000-4000-8000-00000000000a",
      is_active: true,
    },
    b: {
      id: "10000000-0000-4000-8000-00000000000b",
      org_id: "20000000-0000-4000-8000-00000000000b",
      is_active: true,
    },
  };
  // Delay: each lookup waits until both requests have reached the pool.
  let arrived = 0;
  let release!: () => void;
  const bothArrived = new Promise<void>((resolve) => (release = resolve));
  db.current!.respond(/\busers\b/i, async (q) => {
    if (++arrived === 2) release();
    await bothArrived;
    // Which sub was sent: a parameter or a literal, in any position.
    return [rows[sentSub(q)]];
  });
  db.current!.respond(/platform_admins/i, []);

  const [resA, resB] = await Promise.all([
    call({ path: "/v1/me", claims: { ...V, sub: "a" } }),
    call({ path: "/v1/me", claims: { ...V, sub: "b" } }),
  ]);

  // Spec: "Each pool call receives its own sub".
  const lookups = db.current!.calls.filter(
    (c) => !/platform_admins/.test(c.text),
  );
  expect(lookups).toHaveLength(2);
  const subs = lookups.map(sentSub);
  expect(subs.sort()).toEqual(["a", "b"]);
  expect(resA.body).toEqual({
    id: rows.a.id,
    org_id: rows.a.org_id,
    is_admin: false,
  });
  expect(resB.body).toEqual({
    id: rows.b.id,
    org_id: rows.b.org_id,
    is_admin: false,
  });
});
