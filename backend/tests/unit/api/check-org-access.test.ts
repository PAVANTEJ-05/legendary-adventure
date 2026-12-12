/* eslint-disable @typescript-eslint/no-explicit-any -- test fakes and spec-shaped fixtures */
import { beforeEach, expect, test, vi } from "vitest";
import { BASE_CLAIMS } from "../helpers/apigw.js";
import {
  createFakePool,
  type FakePool,
  type QueryCall,
} from "../helpers/fake-pool.js";
import {
  appCaller,
  isInsertInto,
  isLookup,
  isStatement,
  kinds,
  norm,
  sent,
  withoutRequestId,
} from "../helpers/find-or-create-user.helpers.js";

// Reset spies and stubbed env before each test (the unit-test package ran
// with restoreMocks and unstubEnvs switched on).
beforeEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

// Function 3: Check org access. createApp + phase2 with injected claims
// reader, database opener and link signer; the fake pool logs every statement.
const USER = "10000000-0000-4000-8000-000000000002";
const ORG = "20000000-0000-4000-8000-000000000002";
const TEAM_ORG = "20000000-0000-4000-8000-000000000007";
const MEENA_ORG = "20000000-0000-4000-8000-000000000003";
const NO_ORG = "20000000-0000-4000-8000-000000000099";
const HEX_ORG = "ab12cd34-ef56-4a78-9b0c-d1e2f3a4b5c6";
const ASSET = "70000000-0000-4000-8000-000000000001";
const PROJECT_ROW = {
  id: "c41d0000-0000-4000-8000-000000009e07",
  name: "Teaser",
  status: "ACTIVE",
  created_at: "2026-12-09T12:00:00.482913Z",
  trashed_at: null,
  purge_after: null,
};
const OWNER_ROW = {
  org_id: ORG,
  user_id: USER,
  role: "OWNER",
  is_active: true,
};

const selects = (call: QueryCall) => /^select/.test(norm(call.text));
const names = (call: QueryCall, table: string) =>
  new RegExp(`\\b${table}\\b`).test(norm(call.text));
/** Membership check: a select naming memberships, outside a transaction (on the pool). */
const isMembershipCheck = (c: QueryCall) =>
  c.via === "pool" && selects(c) && names(c, "memberships");
/** Membership re-read: a select naming memberships inside the transaction (on the client). */
const isReread = (c: QueryCall) =>
  c.via === "client" && selects(c) && names(c, "memberships");
/** Org lock: inside the transaction, names organizations, contains FOR UPDATE. */
const isLock = (c: QueryCall) =>
  c.via === "client" &&
  names(c, "organizations") &&
  /for update/.test(norm(c.text)) &&
  !names(c, "memberships");
const isBalance = (c: QueryCall) => selects(c) && names(c, "credit_accounts");

let fake: FakePool;
let signWav: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  signWav = vi.fn(async (key: string) => "https://signed.invalid/" + key);
  fake = createFakePool()
    .respond(isLookup, [{ id: USER, org_id: ORG, is_active: true }])
    .respond(isMembershipCheck, [OWNER_ROW])
    .respond(isBalance, [{ available: "70", reserved: "8" }])
    .respond(isLock, [{ id: ORG, kind: "PERSONAL", is_active: true }])
    .respond(isReread, [OWNER_ROW])
    .respond(isInsertInto("projects"), [PROJECT_ROW]);
});

const app = () =>
  appCaller({
    currentClaims: () => BASE_CLAIMS,
    database: async () => fake.pool as any,
    signWav: signWav as any,
  });
const read = (org: string) => ({ path: `/v1/orgs/${org}/credits/balance` });
const write = (org: string, body: unknown = { name: "Teaser" }) => ({
  method: "POST",
  path: `/v1/orgs/${org}/projects`,
  body,
});

function expectError(res: any, status: number, code: string, message: string) {
  expect(res.status).toBe(status);
  expect(res.body).toEqual({
    error: { code, message, request_id: res.headers["x-request-id"] },
  });
}
const forbidden = (res: any) =>
  expectError(res, 403, "FORBIDDEN", "Access denied");
const has = (pred: (c: QueryCall) => boolean) => fake.calls.some(pred);

test("OA-01 does not check org access on /v1/me", async () => {
  const call = app();

  const res = await call({ path: "/v1/me" });

  expect(res.status).toBe(200);
  // The lookup and is_admin's platform-admin check; no membership query.
  expect(kinds(fake.calls)).toEqual(["lookup", "platform_admins"]);
});

test("OA-03 does not check org access on admin routes", async () => {
  const call = app();

  const res = await call({
    method: "POST",
    path: `/v1/admin/orgs/${MEENA_ORG}/credits/grants`,
    headers: { "Idempotency-Key": "welcome-meena-1" },
    body: { credits: "50", reason: "Welcome credits" },
  });

  forbidden(res);
  expect(kinds(fake.calls)).toEqual(["lookup", "platform_admins"]);
  expect(fake.calls.some((c) => names(c, "memberships"))).toBe(false);
});

test("OA-04 refuses an org id that is not a UUID with 400 before any membership query", async () => {
  const call = app();

  const res = await call(read("not-a-uuid"));

  expectError(res, 400, "INVALID_REQUEST", "Invalid request");
  expect(JSON.stringify(res.body)).not.toMatch(/orgId/i);
  expect(kinds(fake.calls)).toEqual(["lookup"]);
});

test("OA-09 accepts an upper-case org id and checks membership with the lower-case form", async () => {
  fake.respond(isMembershipCheck, [{ ...OWNER_ROW, org_id: HEX_ORG }]);
  const call = app();

  const res = await call(read(HEX_ORG.toUpperCase()));

  expect(res.status).toBe(200);
  const check = fake.calls.filter(isMembershipCheck);
  expect(check).toHaveLength(1);
  expect(sent(check[0], HEX_ORG)).toBe(true);
});

test("OA-12 lets a member read the balance", async () => {
  const call = app();

  const res = await call(read(ORG));

  expect(res.status).toBe(200);
  expect(res.body).toEqual({ available: "70", reserved: "8" });
});

test("OA-13 runs exactly one membership query, sent ORG and USER", async () => {
  const call = app();

  await call(read(ORG));

  const order = kinds(fake.calls);
  const from = order.indexOf("lookup");
  const to = order.indexOf("credit_accounts");
  expect(to - from - 1).toBe(1);
  const between = fake.calls[from + 1];
  expect(isMembershipCheck(between)).toBe(true);
  expect(sent(between, ORG)).toBe(true);
  expect(sent(between, USER)).toBe(true);
});

test("OA-16 takes no lock and opens no transaction on a read", async () => {
  const call = app();

  await call(read(ORG));

  expect(kinds(fake.calls)).toEqual([
    "lookup",
    "membership",
    "credit_accounts",
  ]);
  expect(has(isStatement("begin"))).toBe(false);
  expect(fake.calls.some((c) => /for update/.test(norm(c.text)))).toBe(false);
  expect(fake.pool.connect).not.toHaveBeenCalled();
});

test("OA-17 lets a member who is not the owner read", async () => {
  fake.respond(isMembershipCheck, [{ ...OWNER_ROW, role: "MEMBER" }]);
  const call = app();

  const res = await call(read(ORG));

  expect(res.status).toBe(200);
  expect(res.body).toEqual({ available: "70", reserved: "8" });
});

test("OA-18 refuses a team org, even to its owner, with 403", async () => {
  fake.respond(isMembershipCheck, []);
  const call = app();

  const res = await call(read(TEAM_ORG));

  forbidden(res);
  expect(has(isBalance)).toBe(false);
});

test("OA-19 refuses an org that does not exist with 403, not 404", async () => {
  fake.respond(isMembershipCheck, []);
  const call = app();

  const res = await call(read(NO_ORG));

  forbidden(res);
  expect(has(isBalance)).toBe(false);
});

test("OA-22 gives every refusal the same answer", async () => {
  fake.respond(isMembershipCheck, []);
  const call = app();
  const answers = [];

  for (const org of [TEAM_ORG, NO_ORG]) answers.push(await call(read(org)));

  expect(new Set(answers.map((r) => r.status))).toEqual(new Set([403]));
  expect(withoutRequestId(answers[1].body)).toEqual(
    withoutRequestId(answers[0].body),
  );
  for (const r of answers)
    expect(Object.keys(r.body.error).sort()).toEqual([
      "code",
      "message",
      "request_id",
    ]);
});

test("OA-23 does no route work for a refused request", async () => {
  fake.respond(isMembershipCheck, []);
  const call = app();

  const res = await call({ path: `/v1/orgs/${TEAM_ORG}/assets/${ASSET}/url` });

  forbidden(res);
  expect(signWav).not.toHaveBeenCalled();
  expect(kinds(fake.calls)).toEqual(["lookup", "membership"]);
});

test("OA-26 lets the owner write", async () => {
  const call = app();

  const res = await call(write(ORG));

  // Spec: "201". The body of the projects route is out of scope here.
  expect(res.status).toBe(201);
});

test("OA-27 orders a write as lookup, check, BEGIN, lock, re-read, insert, COMMIT", async () => {
  const call = app();

  await call(write(ORG));

  expect(kinds(fake.calls)).toEqual([
    "lookup",
    "membership",
    "BEGIN",
    "lock",
    "reread",
    "insert:projects",
    "COMMIT",
  ]);
  expect(fake.calls.filter(isStatement("begin"))).toHaveLength(1);
  expect(fake.calls.filter(isStatement("commit"))).toHaveLength(1);
  expect(has(isStatement("rollback"))).toBe(false);
});

// Spec note above the OA table: "OA-31 and OA-34 return a row that the real SQL may already
// filter out: they hold as written if the code compares the value itself; if the code filters in
// SQL, assert instead that the statement carries the filter (OWNER, the active flag) and report
// which form the code uses." The form is read from the behaviour, not from the source.
const inTransaction = () => {
  const order = kinds(fake.calls);
  const begin = order.indexOf("BEGIN");
  return begin < 0 ? [] : fake.calls.slice(begin + 1);
};

test("OA-31 refuses a write by a member who is not the owner", async () => {
  fake.respond(isMembershipCheck, [{ ...OWNER_ROW, role: "MEMBER" }]);
  fake.respond(isReread, [{ ...OWNER_ROW, role: "MEMBER" }]);
  const call = app();

  const res = await call(write(ORG));

  if (res.status !== 201) {
    // Form 1, as written: the code compares the role itself.
    forbidden(res);
    expect(has(isStatement("rollback"))).toBe(true);
    expect(has(isInsertInto("projects"))).toBe(false);
    expect(has(isStatement("commit"))).toBe(false);
  } else {
    // Form 2, permitted by the note: the in-transaction membership read carries OWNER.
    const reread = inTransaction().filter(isReread);
    expect(reread.length).toBeGreaterThan(0);
    expect(reread.some((c) => sent(c, "OWNER"))).toBe(true);
  }
});

test("OA-32 refuses a write when the membership is gone between the two checks", async () => {
  fake.respond(isReread, []);
  const call = app();

  const res = await call(write(ORG));

  forbidden(res);
  expect(has(isStatement("rollback"))).toBe(true);
  expect(has(isInsertInto("projects"))).toBe(false);
  expect(has(isStatement("commit"))).toBe(false);
});

/**
 * True when the statement's WHERE/ON keeps only rows whose organizations.is_active
 * is true: `<alias>.is_active` (or `organizations.is_active`) appears as a positive
 * condition, where <alias> is the alias the statement gives organizations. A bare
 * `is_active` that belongs to memberships or users does not count.
 */
function filtersOrgActive(c: QueryCall) {
  const t = norm(c.text);
  const alias = /\borganizations(?: as)? (?!where\b|join\b|on\b)(\w+)/.exec(
    t,
  )?.[1];
  const refs = [alias, "organizations"].filter(Boolean) as string[];
  return refs.some((r) => {
    const flag = `\\b${r}\\.is_active\\b`;
    return (
      new RegExp(flag).test(t) &&
      !new RegExp(`\\bnot ${flag}`).test(t) &&
      !new RegExp(`${flag} ?(=|is) ?(false|not true)`).test(t)
    );
  });
}

test("OA-34 refuses a write when the org is switched off between the two checks", async () => {
  // The org is switched off. Each statement inside the transaction is answered
  // the way Postgres would answer it: the org lock returns the switched-off row,
  // and the membership re-read returns no row when it filters on the org's
  // active flag (spec note: "if the code filters in SQL"), otherwise the owner
  // row. Either form must end in the spec's 403, so a code path that neither
  // compares the flag nor filters on it reaches 201 and fails here.
  fake.respond(isLock, [{ id: ORG, kind: "PERSONAL", is_active: false }]);
  fake.respond(isReread, (c: QueryCall) =>
    names(c, "organizations") && filtersOrgActive(c) ? [] : [OWNER_ROW],
  );
  const call = app();

  const res = await call(write(ORG));

  forbidden(res);
  expect(has(isStatement("rollback"))).toBe(true);
  expect(has(isInsertInto("projects"))).toBe(false);
  expect(has(isStatement("commit"))).toBe(false);
  const form = inTransaction().some(
    (c) => isReread(c) && names(c, "organizations") && filtersOrgActive(c),
  )
    ? "filters in SQL (membership re-read carries the org active flag)"
    : "compares the value in code";
  console.info(`[OA-34] form used by the code: ${form}`);
});

test("OA-36 refuses a write at the first check without opening a transaction", async () => {
  fake.respond(isMembershipCheck, []);
  const call = app();

  const res = await call(write(TEAM_ORG));

  forbidden(res);
  expect(fake.pool.connect).not.toHaveBeenCalled();
  expect(has(isStatement("begin"))).toBe(false);
});

test("OA-38 checks the org before the body and answers 403, not 400", async () => {
  fake.respond(isMembershipCheck, []);
  const call = app();

  const res = await call(write(TEAM_ORG, { name: "" }));

  forbidden(res);
});

test("OA-40 rolls back when the route's own statement fails", async () => {
  fake.respond(isInsertInto("projects"), new Error("boom"));
  const call = app();

  const res = await call(write(ORG));

  expectError(res, 500, "INTERNAL_ERROR", "Internal server error");
  expect(JSON.stringify(res.body)).not.toContain("boom");
  expect(has(isStatement("rollback"))).toBe(true);
  expect(has(isStatement("commit"))).toBe(false);
});
