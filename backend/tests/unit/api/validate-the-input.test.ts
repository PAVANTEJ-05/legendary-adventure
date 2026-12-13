import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  createFakePool,
  type FakePool,
  type QueryCall,
} from "../helpers/fake-pool.js";
import { loadApiHandler } from "../helpers/load-api.js";
import type { ApiResponse } from "../helpers/apigw.js";
import {
  assetTitle,
  listQuery,
  projectName,
  uuid,
} from "../../../src/phase2/contracts.js";
import { idempotencyKey } from "../../../src/modules/jobs/contracts.js";

// Reset spies and stubbed env before each test (the unit-test package ran
// with restoreMocks and unstubEnvs switched on).
beforeEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

// Function 4: Validate the input. Baseline ids from the spec.
const U1 = "3f6c1b2a-9d4e-4a7b-8c21-5e0f9a7b4e10";
const U2 = "0b9d4c6e-2f3a-4b8c-9d1e-6a5f4c3b7e33";
const USER = "10000000-0000-4000-8000-000000000002";
const ORG = "20000000-0000-4000-8000-000000000002";
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LIMIT = 16384;

const db = vi.hoisted(() => ({ current: undefined as FakePool | undefined }));
vi.mock("../../../src/database/client.js", async (importOriginal) => {
  const real =
    await importOriginal<typeof import("../../../src/database/client.js")>();
  return { ...real, createPool: vi.fn(() => db.current!.pool) };
});

// Spec Setup: "the user lookup returns one row { id: USER, org_id: ORG, is_active: true }, the org check
// returns one row with role OWNER". Matched loosely, case-insensitive: the user lookup names users and not
// memberships; the org check names memberships.
const isUserLookup = (c: QueryCall) =>
  /users/i.test(c.text) && !/memberships/i.test(c.text);
const isOrgCheck = (c: QueryCall) => /memberships/i.test(c.text);

function fakePool() {
  return createFakePool()
    .respond(isUserLookup, [{ id: USER, org_id: ORG, is_active: true }])
    .respond(isOrgCheck, [{ role: "OWNER" }]);
}

beforeEach(() => {
  db.current = fakePool();
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** JSON body sent as text with content-type and a byte-exact content-length. */
function jsonBody(text: string) {
  return {
    body: text,
    headers: {
      "content-type": "application/json",
      "content-length": String(Buffer.byteLength(text, "utf8")),
    },
  };
}
const padTo = (text: string, bytes: number) =>
  text + " ".repeat(bytes - Buffer.byteLength(text, "utf8"));

function expectErrorShape(res: ApiResponse, code: string, message?: string) {
  expect(Object.keys(res.body)).toEqual(["error"]);
  expect(Object.keys(res.body.error).sort()).toEqual([
    "code",
    "message",
    "request_id",
  ]);
  expect(res.body.error.code).toBe(code);
  if (message === undefined) {
    expect(typeof res.body.error.message).toBe("string");
    expect(res.body.error.message.length).toBeGreaterThan(0);
  } else expect(res.body.error.message).toBe(message);
  expect(res.body.error.request_id).toBe(res.headers["x-request-id"]);
}

const poolUntouched = (pool: FakePool) => {
  expect(pool.calls).toHaveLength(0);
  expect(pool.pool.connect).not.toHaveBeenCalled();
};

// ---------- App cases: body parser ----------

test("VI-01 a body of exactly 16384 bytes passes the parser and reaches the 404 handler", async () => {
  const { call } = await loadApiHandler();
  const text = padTo('{ "name": "Teaser" }', LIMIT);
  expect(Buffer.byteLength(text)).toBe(LIMIT);

  const res = await call({
    method: "POST",
    path: "/nope",
    claims: null,
    ...jsonBody(text),
  });

  expect(res.status).toBe(404);
  expectErrorShape(res, "NOT_FOUND", "Resource not found");
});

test("VI-02 a body one byte over the limit is refused with 413 INVALID_REQUEST", async () => {
  const { call } = await loadApiHandler();
  const text = padTo('{ "name": "Teaser" }', LIMIT + 1);

  const res = await call({
    method: "POST",
    path: "/nope",
    claims: null,
    ...jsonBody(text),
  });

  expect(res.status).toBe(413);
  expectErrorShape(res, "INVALID_REQUEST");
});

test("VI-02b estimates and jobs take bodies up to 128 KB (10 000-character Music prompts); other routes keep 16 KB", async () => {
  const { call } = await loadApiHandler();
  const LARGE = 128 * 1024;
  for (const route of ["estimates", "jobs"]) {
    const path = `/v1/orgs/${ORG}/${route}`;
    // Past the parser: an unauthenticated caller is refused, not the body.
    const fits = await call({
      method: "POST",
      path,
      claims: null,
      ...jsonBody(padTo('{ "service": "bgm" }', LARGE)),
    });
    expect(fits.status, route).toBe(401);
    const over = await call({
      method: "POST",
      path,
      claims: null,
      ...jsonBody(padTo('{ "service": "bgm" }', LARGE + 1)),
    });
    expect(over.status, route).toBe(413);
    expectErrorShape(over, "INVALID_REQUEST");
  }
  const projects = await call({
    method: "POST",
    path: `/v1/orgs/${ORG}/projects`,
    claims: null,
    ...jsonBody(padTo('{ "name": "Teaser" }', LIMIT + 1)),
  });
  expect(projects.status).toBe(413);
});

test("VI-04 broken JSON is refused with 400 INVALID_REQUEST", async () => {
  const { call } = await loadApiHandler();

  const res = await call({
    method: "POST",
    path: "/nope",
    claims: null,
    ...jsonBody('{ "name": '),
  });

  expect(res.status).toBe(400);
  expectErrorShape(res, "INVALID_REQUEST");
});

test("VI-07 the parser runs before the caller is read: oversize body gets 413, not 401, and no pool call", async () => {
  const { call } = await loadApiHandler();
  const text = padTo('{ "name": "Teaser" }', LIMIT + 1);

  const res = await call({
    method: "POST",
    path: `/v1/orgs/${ORG}/projects`,
    claims: null,
    ...jsonBody(text),
  });

  expect(res.status).toBe(413);
  expectErrorShape(res, "INVALID_REQUEST");
  poolUntouched(db.current!);
});

// ---------- Schema cases ----------

test("VI-11 uuid refuses near misses", () => {
  const inputs = [
    U1.slice(0, -1),
    U1 + "0",
    "g" + U1.slice(1),
    U1.replace(/-/g, ""),
    "not-a-uuid",
    "",
  ];

  const results = inputs.map((input) => uuid.safeParse(input).success);

  expect(results).toEqual(inputs.map(() => false));
});

test("VI-15 projectName accepts a 200-character name", () => {
  const result = projectName.safeParse({ name: "a".repeat(200) });

  expect(result.success).toBe(true);
  expect(result.data?.name).toHaveLength(200);
});

test("VI-16 projectName rejects a 201-character name", () => {
  const result = projectName.safeParse({ name: "a".repeat(201) });

  expect(result.success).toBe(false);
});

test("VI-17 projectName rejects an empty name", () => {
  const result = projectName.safeParse({ name: "" });

  expect(result.success).toBe(false);
});

test("VI-18 projectName trims the name at the ends only", () => {
  const result = projectName.safeParse({ name: "  My Teaser  " });

  expect(result.success).toBe(true);
  expect(result.data?.name).toBe("My Teaser");
});

test("VI-19 projectName rejects a name of only spaces", () => {
  const result = projectName.safeParse({ name: "   " });

  expect(result.success).toBe(false);
});

test("VI-20 projectName counts length after trimming", () => {
  const result = projectName.safeParse({ name: "  " + "a".repeat(200) + "  " });

  expect(result.success).toBe(true);
  expect(result.data?.name).toHaveLength(200);
});

test("VI-21 projectName refuses an unknown field", () => {
  const result = projectName.safeParse({ name: "Teaser", org_id: ORG });

  expect(result.success).toBe(false);
});

test("VI-25 assetTitle accepts and trims a title", () => {
  const result = assetTitle.safeParse({ title: "  Scene 1  " });

  expect(result.success).toBe(true);
  expect(result.data).toEqual({ title: "Scene 1" });
});

test("VI-27 assetTitle rejects a title outside both limits", () => {
  const inputs = ["", "   ", "a".repeat(201)];

  const results = inputs.map(
    (title) => assetTitle.safeParse({ title }).success,
  );

  expect(results).toEqual([false, false, false]);
});

test("VI-28 assetTitle refuses an unknown field", () => {
  const result = assetTitle.safeParse({ title: "Scene 1", project_id: U1 });

  expect(result.success).toBe(false);
});

test("VI-30 listQuery gives the defaults for an empty query", () => {
  const result = listQuery.safeParse({});

  expect(result.success).toBe(true);
  expect(result.data?.limit).toBe(30);
  expect(result.data?.cursor).toBeUndefined();
  expect(result.data?.project_id).toBeUndefined();
});

test("VI-32 listQuery accepts the largest limit 100", () => {
  const result = listQuery.safeParse({ limit: "100" });

  expect(result.success).toBe(true);
  expect(result.data?.limit).toBe(100);
});

test("VI-33 listQuery rejects limit 0", () => {
  const result = listQuery.safeParse({ limit: "0" });

  expect(result.success).toBe(false);
});

test("VI-34 listQuery rejects limit 101", () => {
  const result = listQuery.safeParse({ limit: "101" });

  expect(result.success).toBe(false);
});

test("VI-38 listQuery accepts a UUID cursor", () => {
  const result = listQuery.safeParse({ cursor: U1 });

  expect(result.success).toBe(true);
  expect(result.data?.cursor).toBe(U1);
  expect(result.data?.limit).toBe(30);
});

test("VI-40 listQuery accepts a UUID project_id", () => {
  const result = listQuery.safeParse({ project_id: U2 });

  expect(result.success).toBe(true);
  expect(result.data?.project_id).toBe(U2);
});

test("VI-41 listQuery accepts project_id unfiled", () => {
  const result = listQuery.safeParse({ project_id: "unfiled" });

  expect(result.success).toBe(true);
  expect(result.data?.project_id).toBe("unfiled");
});

test("VI-42 listQuery rejects a project_id that is neither a UUID nor unfiled", () => {
  const inputs = ["abc", "none", "null"];

  const results = inputs.map(
    (project_id) => listQuery.safeParse({ project_id }).success,
  );

  expect(results).toEqual([false, false, false]);
});

test("VI-45 listQuery ignores unknown query values", () => {
  const result = listQuery.safeParse({
    page: "2",
    foo: "bar",
  });

  expect(result.success).toBe(true);
  expect(result.data?.limit).toBe(30);
});

test("VI-45b listQuery accepts job statuses only, comma-separated", () => {
  expect(listQuery.safeParse({ status: "ACCEPTED,PROCESSING" }).success).toBe(
    true,
  );
  for (const status of ["ACTIVE", "accepted", "ACCEPTED,", ""])
    expect(listQuery.safeParse({ status }).success, status).toBe(false);
});

test("VI-49 idempotencyKey accepts each allowed character class alone at length 1", () => {
  const inputs = ["a", "Z", "7", ".", "_", ":", "-"];

  const results = inputs.map((key) => idempotencyKey.safeParse(key).success);

  expect(results).toEqual(inputs.map(() => true));
});

test("VI-51 idempotencyKey accepts a 200-character key", () => {
  const result = idempotencyKey.safeParse("a".repeat(200));

  expect(result.success).toBe(true);
});

test("VI-52 idempotencyKey rejects a 201-character key", () => {
  const result = idempotencyKey.safeParse("a".repeat(201));

  expect(result.success).toBe(false);
});

test("VI-53 idempotencyKey rejects an empty key", () => {
  const result = idempotencyKey.safeParse("");

  expect(result.success).toBe(false);
});

test("VI-54 idempotencyKey rejects disallowed characters", () => {
  const inputs = ["gen 9c2f41", "a/b", "a+b", "a@b", "a,b", "a=b"];

  const results = inputs.map((key) => idempotencyKey.safeParse(key).success);

  expect(results).toEqual(inputs.map(() => false));
});

// ---------- App cases: schema failure, 404, 500, error shape ----------

test("VI-59 a schema failure gets the documented 400 after the user lookup and org check, with no transaction", async () => {
  const { call } = await loadApiHandler();

  const res = await call({
    method: "POST",
    path: `/v1/orgs/${ORG}/projects`,
    ...jsonBody(JSON.stringify({ name: "" })),
  });

  expect(res.status).toBe(400);
  expectErrorShape(res, "INVALID_REQUEST", "Invalid request");
  const pool = db.current!;
  expect(pool.calls.filter(isUserLookup)).toHaveLength(1);
  expect(pool.calls.filter(isOrgCheck)).toHaveLength(1);
  expect(pool.pool.connect).not.toHaveBeenCalled();
  expect(pool.find(/^\s*BEGIN/i)).toHaveLength(0);
  expect(pool.find(/insert/i)).toHaveLength(0);
});

test("VI-60 the 400 message does not name the offending field", async () => {
  const bodies = [{ name: "a".repeat(201) }, { name: "Teaser", org_id: ORG }];

  const results = [];
  for (const body of bodies) {
    db.current = fakePool();
    const { call } = await loadApiHandler();
    results.push(
      await call({
        method: "POST",
        path: `/v1/orgs/${ORG}/projects`,
        ...jsonBody(JSON.stringify(body)),
      }),
    );
  }

  for (const res of results) {
    expect(res.status).toBe(400);
    expectErrorShape(res, "INVALID_REQUEST", "Invalid request");
    expect(String(res.raw.body)).not.toContain("org_id");
  }
});

test("VI-61 an unknown path outside /v1 gets the 404 shape without touching the pool", async () => {
  const { call } = await loadApiHandler();

  const res = await call({ method: "GET", path: "/nope", claims: null });

  expect(res.status).toBe(404);
  expectErrorShape(res, "NOT_FOUND", "Resource not found");
  poolUntouched(db.current!);
});

test("VI-65 an unexpected error gets a safe 500 that leaks nothing", async () => {
  db.current = fakePool().respond(
    isUserLookup,
    new Error("connect ECONNREFUSED 10.0.0.5:5432 password=hunter2"),
  );
  const { call } = await loadApiHandler();

  const res = await call({ method: "GET", path: "/v1/me" });

  expect(res.status).toBe(500);
  expectErrorShape(res, "INTERNAL_ERROR", "Internal server error");
  const text = String(res.raw.body);
  for (const secret of ["ECONNREFUSED", "hunter2", "stack"])
    expect(text).not.toContain(secret);
});

test("VI-68 every error answer has one shape with a UUID request_id equal to X-Request-Id", async () => {
  const over = padTo('{ "name": "Teaser" }', LIMIT + 1);
  const scenarios: {
    name: string;
    pool: () => FakePool;
    event: Parameters<Awaited<ReturnType<typeof loadApiHandler>>["call"]>[0];
  }[] = [
    {
      name: "VI-02",
      pool: fakePool,
      event: { method: "POST", path: "/nope", claims: null, ...jsonBody(over) },
    },
    {
      name: "VI-04",
      pool: fakePool,
      event: {
        method: "POST",
        path: "/nope",
        claims: null,
        ...jsonBody('{ "name": '),
      },
    },
    {
      name: "VI-59",
      pool: fakePool,
      event: {
        method: "POST",
        path: `/v1/orgs/${ORG}/projects`,
        ...jsonBody(JSON.stringify({ name: "" })),
      },
    },
    {
      name: "VI-61",
      pool: fakePool,
      event: { method: "GET", path: "/nope", claims: null },
    },
    {
      name: "VI-65",
      pool: () =>
        fakePool().respond(
          isUserLookup,
          new Error("connect ECONNREFUSED 10.0.0.5:5432 password=hunter2"),
        ),
      event: { method: "GET", path: "/v1/me" },
    },
  ];

  const answers: { name: string; res: ApiResponse }[] = [];
  for (const scenario of scenarios) {
    db.current = scenario.pool();
    const { call } = await loadApiHandler();
    answers.push({ name: scenario.name, res: await call(scenario.event) });
  }

  for (const { res } of answers) {
    expect(Object.keys(res.body)).toEqual(["error"]);
    expect(Object.keys(res.body.error).sort()).toEqual([
      "code",
      "message",
      "request_id",
    ]);
    expect(res.body.error.request_id).toMatch(UUID_RE);
    expect(res.body.error.request_id).toBe(res.headers["x-request-id"]);
  }
});
