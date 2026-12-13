// Migration 0023 replaced the one-active-job unique index with a jobs trigger
// that raises SQLSTATE 23505 with constraint jobs_active_per_org_limit. The API
// keeps answering with the existing 409 ACTIVE_JOB_LIMIT.
import { beforeEach, expect, test, vi } from "vitest";
import { MAX_ACTIVE_JOBS_PER_ORG } from "../../../src/modules/jobs/admission.js";
import { sqlError } from "../helpers/fake-pool.js";
import {
  buildRoute,
  is,
  ORG,
  rolledBack,
  seededPool,
} from "../helpers/submit-job.helpers.js";

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(console, "log").mockImplementation(() => {});
});

test("AJL-01 the active-job trigger maps to 409 ACTIVE_JOB_LIMIT", async () => {
  const fake = seededPool();
  fake.respond(
    is.insertJob,
    sqlError("an organization may have at most 3 active jobs", {
      code: "23505",
      constraint: "jobs_active_per_org_limit",
    }),
  );
  const { call, DISPATCH } = buildRoute({ fake });

  const res = await call();

  expect(res.status).toBe(409);
  expect(res.body.error.code).toBe("ACTIVE_JOB_LIMIT");
  expect(res.body.error.message).toBe(
    "You can run up to 3 generations at a time. Wait for one to finish, then try again.",
  );
  expect(res.body.error.request_id).toBe(res.headers["x-request-id"]);
  expect(JSON.stringify(res.body)).not.toContain("at most 3");
  expect(rolledBack(fake)).toBe(true);
  expect(DISPATCH).not.toHaveBeenCalled();
});

test("AJL-02 another unique violation on the job insert stays a hidden 500", async () => {
  const fake = seededPool();
  fake.respond(
    is.insertJob,
    sqlError("duplicate key", {
      code: "23505",
      constraint: "jobs_idempotency_uq",
    }),
  );
  const { call } = buildRoute({ fake });

  const res = await call();

  expect(res.status).toBe(500);
  expect(res.body.error.code).toBe("INTERNAL_ERROR");
  expect(rolledBack(fake)).toBe(true);
});

test("AJL-03 the admission count asks whether the org holds MAX_ACTIVE_JOBS_PER_ORG (3) active jobs", async () => {
  expect(MAX_ACTIVE_JOBS_PER_ORG).toBe(3);
  const { fake, call } = buildRoute();

  const res = await call();

  expect(res.status).toBe(202);
  const counts = fake.calls.filter(is.count);
  expect(counts).toHaveLength(1);
  expect(counts[0].text).toMatch(
    /status IN \('ACCEPTED','PROCESSING'\) LIMIT \$3\) busy\) >= \$3 AS active/,
  );
  expect(counts[0].values).toEqual([ORG, 2, MAX_ACTIVE_JOBS_PER_ORG]);
});

test("AJL-04 an org at the active-job limit is refused before the job insert", async () => {
  const fake = seededPool({ count: { active: 1, reconciling: 0 } });
  const { call } = buildRoute({ fake });

  const res = await call();

  expect(res.status).toBe(409);
  expect(res.body.error.code).toBe("ACTIVE_JOB_LIMIT");
  expect(fake.calls.filter(is.insertJob)).toHaveLength(0);
  expect(rolledBack(fake)).toBe(true);
});
