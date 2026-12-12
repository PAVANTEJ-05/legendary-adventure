import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  createFakePool,
  type FakePool,
  type QueryCall,
} from "../helpers/fake-pool.js";
import { loadApiHandler } from "../helpers/load-api.js";

// Reset spies and stubbed env before each test (the unit-test package ran
// with restoreMocks and unstubEnvs switched on).
beforeEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

// Function 5: Profile. Baseline ids from the spec.
const USER = "10000000-0000-4000-8000-000000000002";
const ORG = "20000000-0000-4000-8000-000000000002";

const db = vi.hoisted(() => ({ current: undefined as FakePool | undefined }));
vi.mock("../../../src/database/client.js", async (importOriginal) => {
  const real =
    await importOriginal<typeof import("../../../src/database/client.js")>();
  return { ...real, createPool: vi.fn(() => db.current!.pool) };
});

const USER_ROW = { id: USER, org_id: ORG, is_active: true };
const ORG_ROW = { id: ORG, name: "ravi personal", role: "OWNER" };
// Spec Setup: "User lookup (the query on users by issuer and auth_sub)" and
// "Orgs query (the query that names memberships and organizations)". Matched loosely, case-insensitive.
const isUserLookup = (c: QueryCall) =>
  /users/i.test(c.text) &&
  !/memberships/i.test(c.text) &&
  !/platform_admins/i.test(c.text);
const isOrgsQuery = (c: QueryCall) =>
  /memberships/i.test(c.text) && /organizations/i.test(c.text);

function fakePool(
  userRow: Record<string, unknown> = USER_ROW,
  orgRows: unknown[] = [ORG_ROW],
) {
  return createFakePool()
    .respond(isUserLookup, [userRow])
    .respond(isOrgsQuery, orgRows);
}

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

test("PF-01 Me: happy path returns the caller's id and org_id", async () => {
  db.current = fakePool();
  const { call } = await loadApiHandler();

  const res = await call({ method: "GET", path: "/v1/me" });

  expect(res.status).toBe(200);
  expect(res.body).toStrictEqual({ id: USER, org_id: ORG, is_admin: false });
});

test("PF-03 Me: is_active and raw user columns are not in the answer; is_admin and the stored email are", async () => {
  db.current = fakePool({
    ...USER_ROW,
    email: "ravi@example.com",
    is_platform_admin: true,
  });
  const { call } = await loadApiHandler();

  const res = await call({ method: "GET", path: "/v1/me" });

  expect(res.status).toBe(200);
  expect(Object.keys(res.body).sort()).toEqual([
    "email",
    "id",
    "is_admin",
    "org_id",
  ]);
  // is_admin comes from platform_admins, not from a column on the user row.
  expect(res.body.is_admin).toBe(false);
  expect(res.body.email).toBe("ravi@example.com");
  expect(String(res.raw.body)).not.toMatch(/is_platform_admin|is_active/);
});

test("PF-06 Orgs: happy path lists the personal org with its role and no next_cursor", async () => {
  db.current = fakePool();
  const { call } = await loadApiHandler();

  const res = await call({ method: "GET", path: "/v1/orgs" });

  expect(res.status).toBe(200);
  expect(res.body).toStrictEqual({
    items: [{ id: ORG, name: "ravi personal", role: "OWNER" }],
  });
  expect(res.body).not.toHaveProperty("next_cursor");
});

test("PF-10 Orgs: no rows gives 200 with an empty list, not 404 (assumed outcome)", async () => {
  db.current = fakePool(USER_ROW, []);
  const { call } = await loadApiHandler();

  const res = await call({ method: "GET", path: "/v1/orgs" });

  expect(res.status).toBe(200);
  expect(res.body).toStrictEqual({ items: [] });
});
