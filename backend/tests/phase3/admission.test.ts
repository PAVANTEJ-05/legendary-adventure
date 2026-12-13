import { randomBytes, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import request from "supertest";
import { afterAll, beforeAll, expect, test } from "vitest";
import { disposablePool } from "../../scripts/local-target.js";
import { createApp } from "../../src/app.js";
import { createPool, transaction } from "../../src/database/client.js";
import { manualCreditGrant } from "../../src/modules/credits/grants.js";
import {
  admitJob,
  MAX_ACTIVE_JOBS_PER_ORG,
  type AdmissionConfig,
} from "../../src/modules/jobs/admission.js";

const issuer = "http://127.0.0.1:5001";
const scope = "film-assets/access";
let control: Pool;
let pool: Pool;
let admin: Awaited<ReturnType<typeof account>>;

const key1 = randomBytes(32);
const key2 = randomBytes(32);
const config: AdmissionConfig = {
  settings: {
    JOB_DISPATCH_DEADLINE_MINUTES: 30,
    MAX_RECONCILING_JOBS_PER_ORG: 2,
  },
  digests: { current: 1, keys: new Map([[1, key1]]) },
};

function appFor(sub: string, admission = config) {
  return request(
    createApp(() => {}, {
      pool,
      issuer,
      clientId: "film-local",
      scope,
      currentClaims: () => ({
        iss: issuer,
        sub,
        client_id: "film-local",
        token_use: "access",
        scope,
      }),
      admission: async () => admission,
    }),
  );
}

async function account() {
  const sub = randomUUID();
  const app = appFor(sub);
  const { id, org_id } = (await app.get("/v1/me").expect(200)).body as {
    id: string;
    org_id: string;
  };
  return { sub, app, id, org: org_id, path: "/v1/orgs/" + org_id };
}

beforeAll(async () => {
  control = await disposablePool();
  expect(
    (await control.query("SHOW server_version_num")).rows[0].server_version_num,
  ).toBe("170007");
  pool = createPool(
    "postgres://film_runtime:film_runtime@127.0.0.1:55433/film_local",
  );
  admin = await account();
  await control.query("INSERT INTO platform_admins(user_id) VALUES ($1)", [
    admin.id,
  ]);
  expect(
    (
      await control.query(
        "SELECT enabled FROM provider_controls WHERE provider='mock'",
      )
    ).rows[0]?.enabled,
  ).toBe(true);
});

afterAll(async () => {
  await pool?.end();
  await control?.end();
});

const policy = {
  schema_version: 1,
  voices: ["narrator"],
  max_input_bytes: 1000,
  max_output_ms: 100_000,
  input_credits_per_thousand: "10",
  input_micro_usd_per_thousand: "5",
  fixed_fee_credits: "0",
  fixed_fee_micro_usd: "0",
  reservation_buffer_bps: 2500,
};
async function addVersion(
  id: string,
  version: number,
  rate: string,
  future = false,
) {
  await control.query(
    `INSERT INTO pricing_rule_ledger(pricing_rule_id,version,credits_per_unit,output_ms_per_input_token,
      provider_cost_micro_usd_per_unit,estimation_policy,created_at)
     VALUES ($1,$2,$3,100,50,$4,now()+CASE WHEN $5 THEN interval '1 day' ELSE interval '0' END)`,
    [id, version, rate, policy, future],
  );
}
async function fixture() {
  const owner = await account();
  const model = "mock-" + randomUUID();
  const rule = (
    await control.query<{ id: string }>(
      `INSERT INTO pricing_rules(service,provider,model,billing_unit,enabled)
     VALUES ('tts','mock',$1,'PER_OUTPUT_MINUTE',true) RETURNING id`,
      [model],
    )
  ).rows[0].id;
  await addVersion(rule, 1, "60");
  const input = {
    service: "tts" as const,
    model,
    input: { text: "hello", voice_id: "narrator" },
  };
  return { ...owner, rule, input };
}
function grant(
  org: string,
  key: string,
  credits: string,
  reason = "Manual test grant",
) {
  return admin.app
    .post("/v1/admin/orgs/" + org + "/credits/grants")
    .set("Idempotency-Key", key)
    .send({ credits, reason });
}
async function financialState(org: string) {
  return (
    await control.query(
      `SELECT a.available::text,a.reserved::text,
       (SELECT COALESCE(sum(available_delta),0)::text FROM credit_ledger WHERE org_id=$1) AS ledger_available,
       (SELECT COALESCE(sum(reserved_delta),0)::text FROM credit_ledger WHERE org_id=$1) AS ledger_reserved,
       (SELECT count(*)::int FROM jobs WHERE org_id=$1) AS jobs,
       (SELECT count(*)::int FROM credit_reservations WHERE org_id=$1) AS reservations
     FROM credit_accounts a WHERE org_id=$1`,
      [org],
    )
  ).rows[0];
}
async function reconcile(org: string, job: string) {
  // Set up existing unresolved work to exercise admission. Worker transitions are a later milestone.
  await transaction(control, async (db) => {
    await db.query("SELECT id FROM organizations WHERE id=$1 FOR UPDATE", [
      org,
    ]);
    await db.query(
      "UPDATE jobs SET status='RECONCILING',resolution_deadline=now()+interval '15 min' WHERE id=$1",
      [job],
    );
  });
}

test("manual grants require an admin and deduplicate wallet, ledger and audit under contention", async () => {
  const target = await account();
  await target.app
    .post("/v1/admin/orgs/" + target.org + "/credits/grants")
    .set("Idempotency-Key", "grant")
    .send({ credits: "1", reason: "self" })
    .expect(403);
  const replies = await Promise.all(
    Array.from({ length: 6 }, () =>
      grant(
        target.org,
        "grant",
        "9007199254740993",
        "  Manual test grant  ",
      ).expect(200),
    ),
  );
  expect(
    replies.every((reply) => reply.body.grant_id === replies[0].body.grant_id),
  ).toBe(true);
  await grant(target.org, "grant", "9007199254740994").expect(409);
  await grant(target.org, "grant", "9007199254740993", "changed").expect(409);
  await grant(target.org, "zero", "0").expect(400);
  await grant(target.org, "overflow", "9223372036854775807").expect(409);
  const { rows } = await control.query(
    `SELECT actor_user_id,reason,correlation_id,details FROM admin_audit
     WHERE target_type='credit_grant' AND target_id=$1`,
    [replies[0].body.grant_id],
  );
  expect(rows).toEqual([
    {
      actor_user_id: admin.id,
      reason: "Manual test grant",
      correlation_id: expect.any(String),
      details: { org_id: target.org, credits: "9007199254740993" },
    },
  ]);
  expect(replies.map((reply) => reply.headers["x-request-id"])).toContain(
    rows[0].correlation_id,
  );
  expect(await financialState(target.org)).toEqual({
    available: "9007199254740993",
    ledger_available: "9007199254740993",
    reserved: "0",
    ledger_reserved: "0",
    jobs: 0,
    reservations: 0,
  });
});

test("manual grant rolls back the balance, ledger and audit together", async () => {
  const target = await account();
  const requestId = randomUUID();
  await expect(
    transaction(pool, async (db) => {
      await manualCreditGrant(db, {
        org: target.org,
        actor: admin.id,
        credits: "2",
        reason: "Manual test grant",
        key: "rollback",
        requestId,
      });
      const audit = await db.query(
        "SELECT 1 FROM admin_audit WHERE correlation_id=$1",
        [requestId],
      );
      expect(audit.rowCount).toBe(1);
      await db.query("SELECT 1/0");
    }),
  ).rejects.toMatchObject({ code: "22012" });
  expect(await financialState(target.org)).toMatchObject({
    available: "0",
    ledger_available: "0",
  });
  expect(
    (
      await control.query("SELECT 1 FROM admin_audit WHERE correlation_id=$1", [
        requestId,
      ])
    ).rowCount,
  ).toBe(0);
  await grant(target.org, "rollback", "2").expect(200);
});

test("reprices before admission and retains the snapshot and digest across project state and key rotation", async () => {
  const f = await fixture();
  const project = (
    await f.app
      .post(f.path + "/projects")
      .send({ name: "Voiceover" })
      .expect(201)
  ).body.id;
  const input = { ...f.input, project_id: project };
  const quote = (
    await f.app
      .post(f.path + "/estimates")
      .send(input)
      .expect(200)
  ).body;
  expect(quote).toEqual({
    estimated_credits: "2",
    max_credits: "3",
    pricing_version: 1,
  });
  await addVersion(f.rule, 3, "6000", true);
  await addVersion(f.rule, 2, "600");
  const stale = await f.app
    .post(f.path + "/jobs")
    .set("Idempotency-Key", "same")
    .send({ ...input, max_authorized_credits: "3" })
    .expect(409);
  expect(stale.body.error).toMatchObject({
    code: "ESTIMATE_CHANGED",
    estimate: { estimated_credits: "6", max_credits: "8", pricing_version: 2 },
  });
  const job = { ...input, max_authorized_credits: "8" };
  const insufficient = await f.app
    .post(f.path + "/jobs")
    .set("Idempotency-Key", "same")
    .send(job)
    .expect(409);
  expect(insufficient.body.error.code).toBe("INSUFFICIENT_CREDITS");
  expect(await financialState(f.org)).toMatchObject({
    jobs: 0,
    reservations: 0,
    ledger_reserved: "0",
  });
  await grant(f.org, "fund", "8").expect(200);
  const replies = await Promise.all(
    Array.from({ length: 6 }, () =>
      f.app
        .post(f.path + "/jobs")
        .set("Idempotency-Key", "same")
        .send(job)
        .expect(202),
    ),
  );
  const admitted = replies[0].body;
  expect(replies.every((r) => r.body.job_id === admitted.job_id)).toBe(true);
  expect(admitted).toMatchObject({
    status: "ACCEPTED",
    settlement_status: "RESERVED",
    reserved_credits: "8",
  });
  const row = (
    await control.query(
      `SELECT billing_details,project_id,digest_key_version,request_digest,
       last_dispatch_at,dispatch_deadline-created_at < interval '31 minutes' AS deadline
     FROM jobs WHERE id=$1`,
      [admitted.job_id],
    )
  ).rows[0];
  expect(row).toMatchObject({
    billing_details: {
      pricing_version: 2,
      credits_per_unit: "600",
      estimated_input_units: "5",
    },
    project_id: project,
    digest_key_version: 1,
    request_digest: expect.stringMatching(/^[a-f0-9]{64}$/),
    last_dispatch_at: null,
    deadline: true,
  });
  await expect(
    control.query("UPDATE jobs SET billing_details='{}' WHERE id=$1", [
      admitted.job_id,
    ]),
  ).rejects.toMatchObject({ code: "P0001" });
  await expect(
    control.query("UPDATE jobs SET request_digest='different' WHERE id=$1", [
      admitted.job_id,
    ]),
  ).rejects.toMatchObject({ code: "P0001" });
  await expect(
    control.query(
      "UPDATE pricing_rule_ledger SET credits_per_unit=5 WHERE pricing_rule_id=$1",
      [f.rule],
    ),
  ).rejects.toMatchObject({ code: "P0001" });
  await f.app.post(f.path + "/projects/" + project + "/archive").expect(204);
  const rotated = appFor(f.sub, {
    ...config,
    digests: {
      current: 2,
      keys: new Map([
        [1, key1],
        [2, key2],
      ]),
    },
  });
  await rotated
    .post(f.path + "/jobs")
    .set("Idempotency-Key", "same")
    .send({ ...job, input: { ...job.input, text: " hello " } })
    .expect(202, admitted);
  const conflict = await rotated
    .post(f.path + "/jobs")
    .set("Idempotency-Key", "same")
    .send({ ...job, max_authorized_credits: "9" })
    .expect(409);
  expect(conflict.body.error.code).toBe("IDEMPOTENCY_CONFLICT");
  const missing = appFor(f.sub, {
    ...config,
    digests: { current: 2, keys: new Map([[2, key2]]) },
  });
  const retired = await missing
    .post(f.path + "/jobs")
    .set("Idempotency-Key", "same")
    .send(job)
    .expect(503);
  expect(retired.body.error.code).toBe("REPLAY_KEY_UNAVAILABLE");
  expect(await financialState(f.org)).toEqual({
    available: "0",
    ledger_available: "0",
    reserved: "8",
    ledger_reserved: "8",
    jobs: 1,
    reservations: 1,
  });
});

test("captures exact validated input without changing canonical replay or exposing it through the API", async () => {
  const f = await fixture();
  await grant(f.org, "fund", "10").expect(200);
  const input = {
    ...f.input,
    input: {
      voice_id: "narrator",
      text: "  Cafe\u0301\r\nGo.\r\n ",
      style: "  Soft\r voice  ",
    },
  };
  const quote = (
    await f.app
      .post(f.path + "/estimates")
      .send(input)
      .expect(200)
  ).body;
  const body = { ...input, max_authorized_credits: quote.max_credits };
  const submit = (requestBody: typeof body) =>
    f.app
      .post(f.path + "/jobs")
      .set("Idempotency-Key", "original")
      .send(requestBody)
      .expect(202);
  const first = (await submit(body)).body;
  const canonical = {
    voice_id: "narrator",
    text: "Café\nGo.",
    style: "Soft\n voice",
  };
  expect((await submit({ ...body, input: canonical })).body).toEqual(first);
  const snapshot = (
    await control.query(
      "SELECT normalized_input,original_input FROM jobs WHERE id=$1",
      [first.job_id],
    )
  ).rows[0];
  expect(snapshot).toEqual({
    normalized_input: canonical,
    original_input: {
      schema_version: 1,
      ...input.input,
      model_id: f.input.model,
      parameters: { response_mime_type: "audio/wav", duration_ms: 2_000 },
    },
  });
  await expect(
    control.query("UPDATE jobs SET original_input='{}' WHERE id=$1", [
      first.job_id,
    ]),
  ).rejects.toThrow("original job input may only be erased");
  await expect(
    control.query(
      "UPDATE jobs SET original_input=NULL, normalized_input=NULL WHERE id=$1",
      [first.job_id],
    ),
  ).rejects.toThrow("original job input may only be erased");
  await expect(
    control.query("UPDATE jobs SET normalized_input=NULL WHERE id=$1", [
      first.job_id,
    ]),
  ).rejects.toMatchObject({
    code: "23514",
    constraint: "jobs_original_input_check",
  });

  const status = (await f.app.get(f.path + "/jobs/" + first.job_id).expect(200))
    .body;
  expect(status).not.toHaveProperty("original_input");
  expect(status).not.toHaveProperty("normalized_input");
  expect(first).not.toHaveProperty("original_input");
});

test("tenant and project state checks share the admission lock with project trash", async () => {
  const f = await fixture();
  const outsider = await account();
  await grant(f.org, "fund", "10").expect(200);
  const job = { ...f.input, max_authorized_credits: "10" };
  const post = (project_id: string) =>
    f.app
      .post(f.path + "/jobs")
      .set("Idempotency-Key", "project")
      .send({ ...job, project_id });
  const foreign = (
    await outsider.app
      .post(outsider.path + "/projects")
      .send({ name: "Foreign" })
      .expect(201)
  ).body.id;
  await post(foreign).expect(404);
  await outsider.app
    .post(f.path + "/jobs")
    .set("Idempotency-Key", "project")
    .send(job)
    .expect(403);
  const owned = (
    await f.app
      .post(f.path + "/projects")
      .send({ name: "Owned" })
      .expect(201)
  ).body.id;
  const path = f.path + "/projects/" + owned;
  await f.app.post(path + "/archive").expect(204);
  await post(owned).expect(409);
  await f.app
    .post(f.path + "/estimates")
    .send({ ...f.input, project_id: owned })
    .expect(409);
  await f.app.post(path + "/unarchive").expect(204);
  const [admit, trash] = await Promise.all([post(owned), f.app.delete(path)]);
  expect([
    [202, 409],
    [409, 204],
  ]).toContainEqual([admit.status, trash.status]);
  await control.query(
    "UPDATE memberships SET is_active=false WHERE org_id=$1 AND user_id=$2",
    [f.org, f.id],
  );
  await post(owned).expect(403);
});

test("only three active jobs win and two unresolved jobs block further reservations", async () => {
  const f = await fixture();
  await grant(f.org, "fund", "12").expect(200);
  const submit = (key: string) =>
    f.app
      .post(f.path + "/jobs")
      .set("Idempotency-Key", key)
      .send({ ...f.input, max_authorized_credits: "3" });
  const first = await Promise.all(
    Array.from({ length: 6 }, (_, i) => submit("unique-" + i)),
  );
  expect(first.filter((r) => r.status === 202)).toHaveLength(
    MAX_ACTIVE_JOBS_PER_ORG,
  );
  const rejected = first.filter((r) => r.status === 409);
  expect(rejected).toHaveLength(6 - MAX_ACTIVE_JOBS_PER_ORG);
  expect(rejected.every((r) => r.body.error.code === "ACTIVE_JOB_LIMIT")).toBe(
    true,
  );
  await reconcile(f.org, first.find((r) => r.status === 202)!.body.job_id);
  const second = await submit("second").expect(202);
  await reconcile(f.org, second.body.job_id);
  const limited = await Promise.all([
    submit("third").expect(409),
    submit("fourth").expect(409),
  ]);
  expect(
    limited.every((r) => r.body.error.code === "RECONCILING_JOB_LIMIT"),
  ).toBe(true);
  expect(
    (
      await control.query("SELECT project_id FROM jobs WHERE org_id=$1", [
        f.org,
      ])
    ).rows,
  ).toEqual(Array.from({ length: 4 }, () => ({ project_id: null })));
  expect(await financialState(f.org)).toEqual({
    available: "0",
    ledger_available: "0",
    reserved: "12",
    ledger_reserved: "12",
    jobs: 4,
    reservations: 4,
  });
});

test("allows three active jobs per org and refuses the fourth with the same 409", async () => {
  const f = await fixture();
  await grant(f.org, "fund", "30").expect(200);
  const submit = (key: string) =>
    f.app
      .post(f.path + "/jobs")
      .set("Idempotency-Key", key)
      .send({ ...f.input, max_authorized_credits: "3" });
  expect(MAX_ACTIVE_JOBS_PER_ORG).toBe(3);
  for (let i = 0; i < MAX_ACTIVE_JOBS_PER_ORG; i++)
    await submit("allowed-" + i).expect(202);
  const fourth = await submit("fourth").expect(409);
  expect(fourth.body.error).toMatchObject({
    code: "ACTIVE_JOB_LIMIT",
    message:
      "You can run up to 3 generations at a time. Wait for one to finish, then try again.",
  });
  // A replay of an admitted job is still answered while the org is full.
  await submit("allowed-0").expect(202);
  expect(await financialState(f.org)).toMatchObject({
    reserved: "9",
    jobs: 3,
    reservations: 3,
  });
});

test("a SQL failure after reservation and ledger writes rolls every admission write back", async () => {
  const f = await fixture();
  await grant(f.org, "fund", "10").expect(200);
  const admission = async (db: PoolClient) => {
    await db.query("SELECT id FROM organizations WHERE id=$1 FOR UPDATE", [
      f.org,
    ]);
    await admitJob(
      db,
      { org: f.org, user: f.id, key: "retry" },
      { ...f.input, max_authorized_credits: "3" },
      config,
    );
    const written = await db.query(
      "SELECT 1 FROM credit_ledger WHERE org_id=$1 AND kind='RESERVE'",
      [f.org],
    );
    expect(written.rowCount).toBe(1);
    await db.query("SELECT 1/0");
  };
  await expect(transaction(pool, admission)).rejects.toMatchObject({
    code: "22012",
  });
  expect(await financialState(f.org)).toEqual({
    available: "10",
    ledger_available: "10",
    reserved: "0",
    ledger_reserved: "0",
    jobs: 0,
    reservations: 0,
  });
  await f.app
    .post(f.path + "/jobs")
    .set("Idempotency-Key", "retry")
    .send({ ...f.input, max_authorized_credits: "3" })
    .expect(202);
  expect(await financialState(f.org)).toMatchObject({
    available: "7",
    ledger_available: "7",
    reserved: "3",
    ledger_reserved: "3",
    jobs: 1,
    reservations: 1,
  });
});
