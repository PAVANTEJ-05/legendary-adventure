/* eslint-disable @typescript-eslint/no-explicit-any -- fake pool */
// GET /v1/me reports is_admin (an active platform admin, the /admin gate's
// query), and voice_design jobs carry `variants` (billing_details.items) in
// GET job and the jobs list; other jobs do not.
import request from "supertest";
import { beforeEach, expect, test, vi } from "vitest";
import { createApp } from "../../../src/app.js";
import { createFakePool, type FakePool } from "../helpers/fake-pool.js";
import { CLAIMS, ORG, USER } from "../helpers/submit-job.helpers.js";

const JOB = "80000000-0000-4000-8000-0000000000a1";
const TTS_JOB = "80000000-0000-4000-8000-0000000000a2";
const isAdminCheck = /FROM platform_admins a JOIN users u/;

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(console, "log").mockImplementation(() => {});
});

function pool(admin: boolean, jobs: Record<string, unknown>[] = []): FakePool {
  return createFakePool()
    .respond(/FROM users WHERE issuer=\$1 AND auth_sub=\$2/, [
      { id: USER, org_id: ORG, is_active: true, email: null },
    ])
    .respond(/FROM memberships m JOIN organizations o/, [{ role: "OWNER" }])
    .respond(isAdminCheck, admin ? [{ "?column?": 1 }] : [])
    .respond(/FROM jobs/, jobs);
}

const app = (fake: FakePool) =>
  request(
    createApp(() => {}, {
      database: async () => fake.pool as any,
      issuer: CLAIMS.iss,
      clientId: CLAIMS.client_id,
      scope: CLAIMS.scope,
      currentClaims: () => CLAIMS,
    }),
  );

const job = (id: string, service: string, variants: number | null) => ({
  id,
  project_id: null,
  service,
  status: "COMPLETED",
  reserved_credits: "2400",
  charged_credits: "2400",
  safe_error_code: null,
  created_at: "2026-12-12T10:00:00.000000Z",
  variants,
});

test("ME-01 /me says is_admin true for an active platform admin", async () => {
  const fake = pool(true);
  const res = await app(fake).get("/v1/me").expect(200);
  expect(res.body).toEqual({
    id: USER,
    org_id: ORG,
    email: null,
    is_admin: true,
  });
  const check = fake.find(isAdminCheck);
  expect(check).toHaveLength(1);
  // The same statement as the /admin gate: active admin and active user.
  expect(check[0].text).toMatch(/a\.is_active AND u\.is_active/);
  expect(check[0].values).toEqual([USER]);
});

test("ME-02 /me says is_admin false otherwise, and /admin still refuses", async () => {
  const fake = pool(false);
  const res = await app(fake).get("/v1/me").expect(200);
  expect(res.body.is_admin).toBe(false);
  const admin = await app(fake).get("/v1/admin/voices").expect(403);
  expect(admin.body.error.code).toBe("FORBIDDEN");
});

test("JV-01 GET job: a voice_design job carries variants from billing_details.items", async () => {
  const fake = pool(false, [job(JOB, "voice_design", 3)]);
  const res = await app(fake).get(`/v1/orgs/${ORG}/jobs/${JOB}`).expect(200);
  expect(res.body).toMatchObject({
    id: JOB,
    service: "voice_design",
    variants: 3,
  });
  const select = fake.find(/FROM jobs WHERE org_id=\$1 AND id=\$2/)[0];
  expect(select.text).toMatch(
    /CASE WHEN service='voice_design' AND billing_details->>'schema_version'='3'\s+THEN \(billing_details->>'items'\)::int END AS variants/,
  );
});

test("JV-02 GET job: other jobs have no variants field", async () => {
  const fake = pool(false, [job(TTS_JOB, "tts", null)]);
  const res = await app(fake)
    .get(`/v1/orgs/${ORG}/jobs/${TTS_JOB}`)
    .expect(200);
  expect(res.body).not.toHaveProperty("variants");
  expect(res.body).toMatchObject({ id: TTS_JOB, service: "tts" });
});

test("JV-03 the jobs list carries variants for voice_design jobs only", async () => {
  const fake = pool(false, [
    job(JOB, "voice_design", 2),
    job(TTS_JOB, "tts", null),
  ]);
  const res = await app(fake).get(`/v1/orgs/${ORG}/jobs`).expect(200);
  expect(res.body.items).toHaveLength(2);
  expect(res.body.items[0]).toMatchObject({ id: JOB, variants: 2 });
  expect(res.body.items[1]).not.toHaveProperty("variants");
  expect(res.body.next_cursor).toBeNull();
});
