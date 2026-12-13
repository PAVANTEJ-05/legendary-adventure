/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unused-vars -- test fakes and spec-shaped fixtures */
/**
 * Function 10: Job status (spec lines 1020-1106), Build cases only.
 * createApp() wrapped as an API Gateway v2 handler, with a fake pg pool, an
 * admission loader that returns nothing, and spies as dispatcher and link signer.
 */
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { SSMClient } from "@aws-sdk/client-ssm";
import { SQSClient } from "@aws-sdk/client-sqs";
import { S3Client } from "@aws-sdk/client-s3";
import {
  createFakePool,
  type FakePool,
  type QueryCall,
} from "../helpers/fake-pool.js";
import { jobStatusHandler } from "../helpers/job-status.helpers.js";
import type { EventOptions } from "../helpers/apigw.js";

// Reset spies and stubbed env before each test (the unit-test package ran
// with restoreMocks and unstubEnvs switched on).
beforeEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

// ---- Baseline ids (spec, Function 10) ----
const USER = "10000000-0000-4000-8000-000000000002";
const ORG = "20000000-0000-4000-8000-000000000002";
const OTHER_ORG = "20000000-0000-4000-8000-000000000003";
const P1 = "30000000-0000-4000-8000-000000000001";
const OTHER_P = "30000000-0000-4000-8000-0000000000ff";
const J1 = "50000000-0000-4000-8000-000000000001";
const J3 = "50000000-0000-4000-8000-000000000003";
const J6 = "50000000-0000-4000-8000-000000000006";
const J7 = "50000000-0000-4000-8000-000000000007";

const J3row = {
  id: J3,
  project_id: P1,
  service: "tts",
  status: "FAILED",
  reserved_credits: "3",
  charged_credits: null,
  safe_error_code: "GENERATION_FAILED",
  created_at: "2026-12-07T09:14:02.371000Z",
};
const J7row = {
  id: J7,
  project_id: P1,
  service: "tts",
  status: "ACCEPTED",
  reserved_credits: "6",
  charged_credits: null,
  safe_error_code: null,
  created_at: "2026-12-09T08:00:00.000000Z",
};
const J6row = {
  id: J6,
  project_id: null,
  service: "tts",
  status: "RECONCILING",
  reserved_credits: "2",
  charged_credits: null,
  safe_error_code: null,
  created_at: "2026-12-08T08:00:00.000000Z",
};
const J1row = {
  id: J1,
  project_id: P1,
  service: "tts",
  status: "COMPLETED",
  reserved_credits: "4",
  charged_credits: "3",
  safe_error_code: null,
  created_at: "2026-12-05T08:00:00.000000Z",
};
const EIGHT_KEYS = [
  "charged_credits",
  "created_at",
  "id",
  "project_id",
  "reserved_credits",
  "safe_error_code",
  "service",
  "status",
];
const HIDDEN = [
  "normalized_input",
  "internal_error_code",
  "request_digest",
  "digest_key_version",
  "billing_details",
  "idempotency_key",
  "requested_by",
  "max_authorized_credits",
  "pricing_rule_id",
  "pricing_version",
  "dispatch_deadline",
  "dispatch_retry_after",
  "last_dispatch_at",
  "current_attempt_id",
  "execution_token",
  "finished_at",
];

// ---- SQL helpers ----
/** The select list minus the CASE that yields voice_design `variants`. */
const variantsExpression =
  /CASE WHEN service='voice_design' AND billing_details->>'schema_version'='3'\s+THEN \(billing_details->>'items'\)::int END AS variants/;
/** The CASE that yields sfx and bgm `held_output_ms` (the reserved clip length). */
const heldExpression =
  /CASE WHEN service IN \('sfx','bgm'\) THEN \(billing_details->>'max_output_ms'\)::int END AS held_output_ms/;
const withoutVariants = (text: string) => {
  expect(text).toMatch(variantsExpression);
  expect(text).toMatch(heldExpression);
  return text.replace(variantsExpression, "").replace(heldExpression, "");
};
const isJob = (c: QueryCall) => /\bjobs\b/i.test(c.text);
/** Org access query: a select naming memberships (these routes open no transaction). */
const isOrgAccess = (c: QueryCall) =>
  /^\s*select\b/i.test(c.text) && /\bmemberships\b/i.test(c.text);
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const literal = (value: string) =>
  new RegExp(`(^|[^a-z0-9_])${escape(value)}($|[^a-z0-9_])`, "i");
/** A value counts as sent when it is in the values or written as a literal in the text. */
const sent = (c: QueryCall, value: unknown) =>
  (c.values ?? []).some((v) => v === value || String(v) === String(value)) ||
  literal(String(value)).test(c.text);
const asksFor = (c: QueryCall, n: number) =>
  (c.values ?? []).some((v) => v === n || v === String(n)) ||
  new RegExp(`limit\\s+${n}\\b`, "i").test(c.text);
/** The select list: text between the first SELECT and its FROM. */
const selectList = (c: QueryCall) =>
  /select\s+([\s\S]*?)\s+from\s/i.exec(c.text)?.[1] ?? "";

// Setup: "the org access query returns one active row with role OWNER"; row shape of the Check org access tests.
const OWNER_ROW = {
  org_id: ORG,
  user_id: USER,
  role: "OWNER",
  is_active: true,
};
const MEMBER_ROW = { ...OWNER_ROW, role: "MEMBER" };
function basePool() {
  return createFakePool()
    .respond(/from\s+users\b/i, [{ id: USER, org_id: ORG, is_active: true }])
    .respond((c) => isOrgAccess(c), [OWNER_ROW]);
}

let fake: FakePool;
let awsSends: Array<{ mockClear(): unknown }> = [];
beforeEach(() => {
  fake = basePool();
  awsSends = [
    vi.spyOn(SSMClient.prototype, "send"),
    vi.spyOn(SQSClient.prototype, "send"),
    vi.spyOn(S3Client.prototype, "send"),
  ];
});
afterEach(() => vi.restoreAllMocks());

/** Builds the handler around `pool` and returns its deps (spies) plus the caller. */
function arrange(pool: FakePool = fake) {
  return jobStatusHandler(pool);
}

function expectOnlyPostgres(deps: ReturnType<typeof arrange>["deps"]) {
  expect(deps.dispatch).not.toHaveBeenCalled();
  expect(deps.signWav).not.toHaveBeenCalled();
  for (const spy of awsSends) expect(spy).not.toHaveBeenCalled();
}

function expectError(
  res: { status: number; body: any; headers: Record<string, string> },
  status: number,
  code: string,
  message?: string,
) {
  expect(res.status).toBe(status);
  expect(res.body.error.code).toBe(code);
  if (message !== undefined) expect(res.body.error.message).toBe(message);
  expect(res.body.error.request_id).toBe(res.headers["x-request-id"]);
}

const onePath = (id: string) => `/v1/orgs/${ORG}/jobs/${id}`;
const listPath = `/v1/orgs/${ORG}/jobs`;

// ======================= One job =======================

test("JS-01 One job: the worked example returns J3row with exactly its eight keys", async () => {
  fake.respond((c) => isJob(c), [J3row]);
  const { call, deps } = arrange();
  const res = await call({ path: onePath(J3) });
  expect(res.status).toBe(200);
  expect(res.body).toEqual(J3row);
  expect(Object.keys(res.body).sort()).toEqual(EIGHT_KEYS);
  const statements = fake.calls.filter(isJob);
  expect(statements).toHaveLength(1);
  expect(sent(statements[0], J3)).toBe(true);
  expect(sent(statements[0], ORG)).toBe(true);
  expectOnlyPostgres(deps);
});

test("JS-02 One job: hidden columns are never selected", async () => {
  fake.respond((c) => isJob(c), [J3row]);
  const { call, deps } = arrange();
  const res = await call({ path: onePath(J3) });
  expect(res.status).toBe(200);
  const [statement] = fake.calls.filter(isJob);
  // billing_details is read only to derive `variants` and `held_output_ms`; it is not returned.
  const named = HIDDEN.filter((col) =>
    literal(col).test(withoutVariants(statement.text)),
  );
  expect(named).toEqual([]);
  // Harness guard only: proves selectList() located the select list (reserved_credits is one of the eight fields).
  expect(selectList(statement)).toMatch(/reserved_credits/i);
  expect(selectList(statement)).not.toContain("*");
  expectOnlyPostgres(deps);
});

test("JS-03 One job: a completed job carries its charge as decimal strings", async () => {
  fake.respond((c) => isJob(c), [J1row]);
  const { call, deps } = arrange();
  const res = await call({ path: onePath(J1) });
  expect(res.status).toBe(200);
  expect(res.body).toEqual(J1row);
  expect(res.body.reserved_credits).toBe("4");
  expect(res.body.charged_credits).toBe("3");
  expectOnlyPostgres(deps);
});

test("JS-04 One job: a large amount stays an exact string", async () => {
  fake.respond(
    (c) => isJob(c),
    [{ ...J3row, reserved_credits: "9223372036854775807" }],
  );
  const { call, deps } = arrange();
  const res = await call({ path: onePath(J3) });
  expect(res.status).toBe(200);
  expect(res.body.reserved_credits).toBe("9223372036854775807");
  expectOnlyPostgres(deps);
});

test("JS-06 One job: not found returns 404", async () => {
  const { call, deps } = arrange();
  const res = await call({ path: onePath(J3) });
  expectError(res, 404, "NOT_FOUND");
  expectOnlyPostgres(deps);
});

test("JS-07 One job: a job of another org returns 404 and the statement is sent ORG only", async () => {
  fake.respond((c) => isJob(c) && sent(c, OTHER_ORG), [J3row]);
  const { call, deps } = arrange();
  const res = await call({ path: onePath(J3) });
  expectError(res, 404, "NOT_FOUND");
  const [statement] = fake.calls.filter(isJob);
  expect(sent(statement, ORG)).toBe(true);
  expect(sent(statement, OTHER_ORG)).toBe(false);
  expectOnlyPostgres(deps);
});

test("JS-09 One job: a plain read open to a member who is not owner", async () => {
  fake
    .respond((c) => isOrgAccess(c), [MEMBER_ROW])
    .respond((c) => isJob(c), [J3row]);
  const { call, deps } = arrange();
  const res = await call({ path: onePath(J3) });
  expect(res.status).toBe(200);
  expect(res.body).toEqual(J3row);
  expect(fake.calls.some((c) => /^\s*begin\b/i.test(c.text))).toBe(false);
  expect(fake.calls.some((c) => /for\s+update/i.test(c.text))).toBe(false);
  expect(
    fake.calls.some((c) => /^\s*(insert|update|delete)\b/i.test(c.text)),
  ).toBe(false);
  expectOnlyPostgres(deps);
});

test("JS-10 One job: fake pool throws gives 500 without leaking the error", async () => {
  fake.respond((c) => isJob(c), new Error("boom-secret"));
  const { call, deps } = arrange();
  const res = await call({ path: onePath(J3) });
  expectError(res, 500, "INTERNAL_ERROR", "Internal server error");
  expect(String(res.raw.body)).not.toContain("boom-secret");
  expectOnlyPostgres(deps);
});

// ======================= List =======================

test("JS-13 List: happy path returns the fake's rows in order with next_cursor null", async () => {
  fake.respond((c) => isJob(c), [J7row, J6row, J3row]);
  const { call, deps } = arrange();
  const res = await call({ path: listPath });
  expect(res.status).toBe(200);
  expect(res.body).toEqual({ items: [J7row, J6row, J3row], next_cursor: null });
  for (const item of res.body.items)
    expect(Object.keys(item).sort()).toEqual(EIGHT_KEYS);
  const statements = fake.calls.filter(isJob);
  expect(statements).toHaveLength(1);
  expect(sent(statements[0], ORG)).toBe(true);
  expectOnlyPostgres(deps);
});

test("JS-14 List: hidden columns are never selected", async () => {
  fake.respond((c) => isJob(c), [J7row, J6row, J3row]);
  const { call, deps } = arrange();
  const res = await call({ path: listPath });
  expect(res.status).toBe(200);
  const [statement] = fake.calls.filter(isJob);
  // billing_details is read only to derive `variants` and `held_output_ms`; it is not returned.
  const named = HIDDEN.filter((col) =>
    literal(col).test(withoutVariants(statement.text)),
  );
  expect(named).toEqual([]);
  // Harness guard only: proves selectList() located the select list (reserved_credits is one of the eight fields).
  expect(selectList(statement)).toMatch(/reserved_credits/i);
  expect(selectList(statement)).not.toContain("*");
  expectOnlyPostgres(deps);
});

test("JS-16 List: filter by project sends P1 and ORG", async () => {
  fake.respond((c) => isJob(c), [J7row, J3row]);
  const { call, deps } = arrange();
  const res = await call({ path: listPath, query: { project_id: P1 } });
  expect(res.status).toBe(200);
  expect(res.body).toEqual({ items: [J7row, J3row], next_cursor: null });
  const [statement] = fake.calls.filter(isJob);
  expect(sent(statement, P1)).toBe(true);
  expect(sent(statement, ORG)).toBe(true);
  expectOnlyPostgres(deps);
});

test("JS-17 List: unfiled keeps jobs with no project and tests project_id for null", async () => {
  fake.respond((c) => isJob(c), [J6row]);
  const { call, deps } = arrange();
  const res = await call({ path: listPath, query: { project_id: "unfiled" } });
  expect(res.status).toBe(200);
  expect(res.body).toEqual({ items: [J6row], next_cursor: null });
  const [statement] = fake.calls.filter(isJob);
  expect(sent(statement, ORG)).toBe(true);
  const uuidShape =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const projectIds = (statement.values ?? []).filter(
    (v) => typeof v === "string" && uuidShape.test(v) && v !== ORG,
  );
  expect(projectIds).toEqual([]);
  expect(sent(statement, P1)).toBe(false);
  // Spec: "tests project_id for null. Report the form the code uses". Quotes are ignored when matching.
  const bare = statement.text.replace(/["`]/g, "");
  const nullTest =
    /project_id\s+is\s+null|project_id\s+is\s+not\s+distinct\s+from\s+null/i.exec(
      bare,
    );
  expect(
    nullTest,
    "the job statement does not test project_id for null",
  ).not.toBeNull();
  console.info(
    `JS-17 null-test form: "${nullTest?.[0]}"; values: ${JSON.stringify(statement.values)}`,
  );
  expectOnlyPostgres(deps);
});

test("JS-18 List: a project of another org gives an empty page and sends OTHER_P and ORG", async () => {
  const { call, deps } = arrange();
  const res = await call({ path: listPath, query: { project_id: OTHER_P } });
  expect(res.status).toBe(200);
  expect(res.body).toEqual({ items: [], next_cursor: null });
  const [statement] = fake.calls.filter(isJob);
  expect(sent(statement, OTHER_P)).toBe(true);
  expect(sent(statement, ORG)).toBe(true);
  expectOnlyPostgres(deps);
});

test("JS-19 List: the status filter narrows the same statement", async () => {
  // Arrange: record V list's statement on a separate pool as the reference.
  const reference = basePool().respond((c) => isJob(c), [J7row, J6row, J3row]);
  await jobStatusHandler(reference).call({ path: listPath });
  const [vStatement] = reference.calls.filter(isJob);
  for (const spy of awsSends) spy.mockClear();
  fake.respond((c) => isJob(c), [J3row]);
  const { call, deps } = arrange();
  const res = await call({
    path: listPath,
    query: { status: "ACCEPTED,PROCESSING" },
  });
  expect(res.status).toBe(200);
  expect(res.body).toEqual({ items: [J3row], next_cursor: null });
  const statements = fake.calls.filter(isJob);
  expect(statements).toHaveLength(1);
  // Same statement and values; only the status parameter is set.
  expect(statements[0].text).toBe(vStatement.text);
  expect(statements[0].text).toContain("status = ANY($6)");
  expect(statements[0].values!.slice(0, 5)).toEqual(
    vStatement.values!.slice(0, 5),
  );
  expect(vStatement.values![5]).toBeNull();
  expect(statements[0].values![5]).toEqual(["ACCEPTED", "PROCESSING"]);
  // An unknown status is refused, not ignored.
  expect(
    (await call({ path: listPath, query: { status: "ACTIVE" } })).status,
  ).toBe(400);
  expectOnlyPostgres(deps);
});

test("JS-20 List: cursor together with the project filter", async () => {
  fake.respond((c) => isJob(c), [J3row]);
  const { call, deps } = arrange();
  const res = await call({
    path: listPath,
    query: { limit: "2", cursor: J7, project_id: P1 },
  });
  expect(res.status).toBe(200);
  expect(res.body).toEqual({ items: [J3row], next_cursor: null });
  const statements = fake.calls.filter(isJob);
  expect(statements.some((c) => sent(c, J7))).toBe(true);
  expect(statements.some((c) => sent(c, P1))).toBe(true);
  expect(statements.some((c) => sent(c, ORG))).toBe(true);
  expect(statements.some((c) => asksFor(c, 3))).toBe(true);
  expectOnlyPostgres(deps);
});
