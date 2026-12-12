/* eslint-disable @typescript-eslint/no-explicit-any -- test fakes and spec-shaped fixtures */
import { beforeEach, expect, test, vi } from "vitest";
import { BASE_CLAIMS } from "../helpers/apigw.js";
import {
  createFakePool,
  sqlError,
  type FakePool,
} from "../helpers/fake-pool.js";
import {
  appCaller,
  insertColumns,
  isInsertInto,
  isLookup,
  isStatement,
  kinds,
  sent,
  ISSUER,
} from "../helpers/find-or-create-user.helpers.js";

// Reset spies and stubbed env before each test (the unit-test package ran
// with restoreMocks and unstubEnvs switched on).
beforeEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

// Function 2: Find or create user. createApp + phase2 with injected claims
// reader and database opener; the fake pool logs every statement in order.
const USER = "10000000-0000-4000-8000-000000000002";
const ORG = "20000000-0000-4000-8000-000000000002";
const OTHER_U = "10000000-0000-4000-8000-0000000000aa";
const OTHER_A = "20000000-0000-4000-8000-0000000000aa";
const SUSPENDED = {
  id: "10000000-0000-4000-8000-000000000009",
  org_id: "20000000-0000-4000-8000-000000000009",
  is_active: false,
};
const V = { ...BASE_CLAIMS };
const N = { ...V, sub: "google_priya" };

let fake: FakePool;

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  fake = createFakePool()
    .respond(isLookup, [{ id: USER, org_id: ORG, is_active: true }])
    .respond(isInsertInto("users"), (call) => {
      const row = insertColumns(call);
      return [{ id: row.id, org_id: row.org_id, is_active: true }];
    });
});

const app = (claims: Record<string, unknown> = V) =>
  appCaller({
    currentClaims: () => claims,
    database: async () => fake.pool as any,
  });

/** N: first login, the user lookup finds no row. */
function firstLogin() {
  fake.respond(isLookup, []);
}
/** RACE: N, the users insert hits users_identity_uq, the second lookup finds OTHER_U. */
function race(second = { id: OTHER_U, org_id: OTHER_A, is_active: true }) {
  fake.respond(isLookup, [second]);
  fake.respondOnce(isLookup, []);
  fake.respond(
    isInsertInto("users"),
    sqlError("duplicate key value violates unique constraint", {
      code: "23505",
      constraint: "users_identity_uq",
    }),
  );
}
const one = (predicate: (c: any) => boolean) => {
  const found = fake.calls.filter(predicate);
  expect(found).toHaveLength(1);
  return found[0];
};
function expectError(res: any, status: number, code: string, message: string) {
  expect(res.status).toBe(status);
  expect(res.body).toEqual({
    error: { code, message, request_id: res.headers["x-request-id"] },
  });
}

test("FU-01 lets a known user through with its id and org id", async () => {
  const call = app();

  const res = await call({ path: "/v1/me" });

  expect(res.status).toBe(200);
  expect(res.body).toEqual({ id: USER, org_id: ORG, is_admin: false });
});

test("FU-02 looks the user up by issuer and subject in a single statement", async () => {
  const call = app();

  await call({ path: "/v1/me" });

  // The lookup, then /me's own platform-admin check (is_admin).
  expect(fake.calls).toHaveLength(2);
  expect(kinds(fake.calls)).toEqual(["lookup", "platform_admins"]);
  expect(sent(fake.calls[0], ISSUER)).toBe(true);
  expect(sent(fake.calls[0], "local-owner")).toBe(true);
});

test("FU-03 writes nothing for a user that is found", async () => {
  const call = app();

  await call({ path: "/v1/me" });

  expect(fake.calls.some(isStatement("begin"))).toBe(false);
  expect(fake.calls.some(isStatement("insert"))).toBe(false);
  expect(fake.pool.connect).not.toHaveBeenCalled();
});

test("FU-06 answers 503 and issues no statement when there is no pool", async () => {
  const call = appCaller({
    currentClaims: () => V,
    database: async () => undefined,
  });

  const res = await call({ path: "/v1/me" });

  expectError(res, 503, "UNAVAILABLE", "Database unavailable");
  expect(fake.calls).toHaveLength(0);
  expect(fake.pool.connect).not.toHaveBeenCalled();
});

test("FU-08 lets a first login through with the ids sent in the users insert", async () => {
  firstLogin();
  const call = app(N);

  const res = await call({ path: "/v1/me" });

  const users = insertColumns(one(isInsertInto("users")));
  expect(res.status).toBe(200);
  // U and A must be real values, so that { id: undefined } cannot match an empty body.
  // (Their UUID shape is FU-16, Hold, and is not asserted here.)
  expect(typeof users.id === "string" && users.id.length > 0).toBe(true);
  expect(typeof users.org_id === "string" && users.org_id.length > 0).toBe(
    true,
  );
  // A first login has no stored email yet (backup-main added email to Me).
  expect(res.body).toEqual({
    id: users.id,
    org_id: users.org_id,
    email: null,
    is_admin: false,
  });
});

test("FU-09 creates the account in one transaction on one client", async () => {
  firstLogin();
  const call = app(N);

  await call({ path: "/v1/me" });

  // Spec: "After the lookup: one BEGIN, four inserts, one COMMIT, in that order and on one
  // client; no ROLLBACK". The order among the four inserts is FU-10 (Hold), so it is not pinned.
  // The eighth statement is /me's platform-admin check, after the commit.
  const order = kinds(fake.calls);
  expect(order).toHaveLength(8);
  expect(order[7]).toBe("platform_admins");
  expect(order[0]).toBe("lookup");
  expect(order[1]).toBe("BEGIN");
  expect([...order.slice(2, 6)].sort()).toEqual([
    "insert:credit_accounts",
    "insert:memberships",
    "insert:organizations",
    "insert:users",
  ]);
  expect(order[6]).toBe("COMMIT");
  expect(fake.calls.slice(1, 7).every((c) => c.via === "client")).toBe(true);
  expect(fake.pool.connect).toHaveBeenCalledTimes(1);
  expect(fake.calls.some(isStatement("rollback"))).toBe(false);
});

test("FU-11 sends id A, PERSONAL and Personal workspace in the organizations insert", async () => {
  firstLogin();
  const call = app(N);

  await call({ path: "/v1/me" });

  const A = insertColumns(one(isInsertInto("users"))).org_id;
  expect(A).toBeTruthy();
  const org = one(isInsertInto("organizations"));
  expect(insertColumns(org).id).toBe(A);
  expect(sent(org, "PERSONAL")).toBe(true);
  expect(sent(org, "Personal workspace")).toBe(true);
});

test("FU-12 sends id U, org id A, the issuer and the subject in the users insert", async () => {
  firstLogin();
  const call = app(N);

  const res = await call({ path: "/v1/me" });

  const user = one(isInsertInto("users"));
  const row = insertColumns(user);
  expect(row.id).toBeTruthy();
  expect(row.org_id).toBeTruthy();
  expect(row.id).toBe(res.body.id);
  expect(row.org_id).toBe(res.body.org_id);
  expect(row.org_id).toBe(insertColumns(one(isInsertInto("organizations"))).id);
  expect(sent(user, ISSUER)).toBe(true);
  expect(sent(user, "google_priya")).toBe(true);
});

test("FU-13 leaves email empty in the users insert", async () => {
  firstLogin();
  const call = app(N);

  await call({ path: "/v1/me" });

  const row = insertColumns(one(isInsertInto("users")));
  expect(Object.keys(row).length).toBeGreaterThan(0); // the insert was read, so the check below is not vacuous
  if ("email" in row) expect(row.email).toBeNull();
  else expect(Object.keys(row)).not.toContain("email");
});

test("FU-14 sends org id A, user id U and OWNER in the memberships insert", async () => {
  firstLogin();
  const call = app(N);

  await call({ path: "/v1/me" });

  const users = insertColumns(one(isInsertInto("users")));
  expect(users.id && users.org_id).toBeTruthy();
  const member = one(isInsertInto("memberships"));
  const row = insertColumns(member);
  expect(row.org_id).toBe(users.org_id);
  expect(row.user_id).toBe(users.id);
  expect(sent(member, "OWNER")).toBe(true);
});

test("FU-15 sends org id A and zero balances in the credit_accounts insert", async () => {
  firstLogin();
  const call = app(N);

  await call({ path: "/v1/me" });

  const A = insertColumns(one(isInsertInto("users"))).org_id;
  expect(A).toBeTruthy();
  const row = insertColumns(one(isInsertInto("credit_accounts")));
  expect(row.org_id).toBe(A);
  for (const column of ["available", "reserved"])
    if (column in row) expect(Number(row[column])).toBe(0);
});

test("FU-20 recovers the users_identity_uq race with the winner's row", async () => {
  race();
  const call = app(N);

  const res = await call({ path: "/v1/me" });

  const made = insertColumns(one(isInsertInto("users")));
  expect(res.status).toBe(200);
  expect(res.body).toEqual({ id: OTHER_U, org_id: OTHER_A, is_admin: false });
  expect(res.body.id).not.toBe(made.id);
});

test("FU-21 rolls back the race, then reads the user again", async () => {
  race();
  const call = app(N);

  await call({ path: "/v1/me" });

  expect(kinds(fake.calls)).toEqual([
    "lookup",
    "BEGIN",
    "insert:organizations",
    "insert:users",
    "ROLLBACK",
    "lookup",
    "platform_admins",
  ]);
  const lookups = fake.calls.filter(isLookup);
  // Spec: "lookup with the same iss and sub" (a value may be a parameter or a literal).
  expect(sent(lookups[1], ISSUER) && sent(lookups[1], "google_priya")).toBe(
    true,
  );
  expect(fake.calls.some(isStatement("commit"))).toBe(false);
});

test("FU-22 stops the remaining writes after the race", async () => {
  race();
  const call = app(N);

  await call({ path: "/v1/me" });

  expect(fake.calls.some(isInsertInto("memberships"))).toBe(false);
  expect(fake.calls.some(isInsertInto("credit_accounts"))).toBe(false);
  expect(fake.calls.filter(isStatement("begin"))).toHaveLength(1);
});

test("FU-23 does not treat another unique rule as the race", async () => {
  firstLogin();
  fake.respond(
    isInsertInto("users"),
    sqlError("duplicate key", { code: "23505", constraint: "users_org_uq" }),
  );
  const call = app(N);

  const res = await call({ path: "/v1/me" });

  expectError(res, 500, "INTERNAL_ERROR", "Internal server error");
  expect(fake.calls.some(isStatement("rollback"))).toBe(true);
  expect(fake.calls.filter(isLookup)).toHaveLength(1);
});

test("FU-24 does not swallow a plain database error", async () => {
  firstLogin();
  fake.respond(isInsertInto("organizations"), new Error("boom"));
  const call = app(N);

  const res = await call({ path: "/v1/me" });

  expectError(res, 500, "INTERNAL_ERROR", "Internal server error");
  expect(JSON.stringify(res.body)).not.toContain("boom");
  expect(kinds(fake.calls)).toEqual([
    "lookup",
    "BEGIN",
    "insert:organizations",
    "ROLLBACK",
  ]);
  expect(fake.calls.some(isStatement("commit"))).toBe(false);
});

test("FU-26 does not swallow a foreign key failure at COMMIT", async () => {
  firstLogin();
  fake.respond(
    isStatement("commit"),
    sqlError("violates foreign key constraint", {
      code: "23503",
      constraint: "users_home_membership_fk",
    }),
  );
  const call = app(N);

  const res = await call({ path: "/v1/me" });

  expectError(res, 500, "INTERNAL_ERROR", "Internal server error");
  expect(fake.calls.filter(isLookup)).toHaveLength(1);
});

test("FU-29 stops a suspended user with a plain 403 FORBIDDEN", async () => {
  fake.respond(isLookup, [SUSPENDED]);
  const call = app();

  const res = await call({ path: "/v1/me" });

  expectError(res, 403, "FORBIDDEN", "Access denied");
});

test("FU-30 runs nothing else for a suspended user", async () => {
  fake.respond(isLookup, [SUSPENDED]);
  const call = app();

  const res = await call({ path: "/v1/orgs" });

  expectError(res, 403, "FORBIDDEN", "Access denied");
  expect(kinds(fake.calls)).toEqual(["lookup"]);
  expect(fake.calls.some(isStatement("begin"))).toBe(false);
  expect(fake.pool.connect).not.toHaveBeenCalled();
});

test("FU-32 stops a suspended user found by the read after a race", async () => {
  race({ id: OTHER_U, org_id: OTHER_A, is_active: false });
  const call = app(N);

  const res = await call({ path: "/v1/me" });

  expectError(res, 403, "FORBIDDEN", "Access denied");
});
