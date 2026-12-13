// Migration 0023 (voice design), database level. A throwaway database is
// migrated 0000..0023 with the runtime grants, as in dialogue-admission.test.ts.
// The runtime role (film_runtime) drives every function the Worker and API will
// call; the owner role only builds fixtures and moves clocks.
import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { grantLocalRuntime } from "../../scripts/local-runtime-grants.js";
import { disposablePool } from "../../scripts/local-target.js";
import { createPool, transaction } from "../../src/database/client.js";
import { checkWorkspaceInvariants } from "../../src/modules/jobs/verified-purge.js";

const database = "voice_design_test_" + randomBytes(8).toString("hex");
const model = "gemini-3.8-flash-tts";
const price = 1200n;
const hold = 5000n;
// Usage of the live call: input 191, output 625, thought 79 tokens.
// 191 x 1 + (625 + 79) x 2 micro-USD = 1599.
const usage = { input: 191, output: 625, thought: 79, actual: 1599n };
const rates = {
  input_micro_usd_per_million: "1000000",
  output_micro_usd_per_million: "2000000",
};
const input = {
  name: "Warm narrator",
  description: "A warm, calm narrator with a low, steady voice.",
  gender: "female",
  language_code: "en-US",
};
const sha = "a".repeat(64);

let marker: Pool;
let owner: Pool;
let runtime: Pool;
let created = false;
let voiceRule: string;
let ttsRule: string;
let slotsVersion = 1;

beforeAll(async () => {
  marker = await disposablePool();
  await marker.query(`CREATE DATABASE "${database}" TEMPLATE template0`);
  created = true;
  owner = createPool(
    "postgres://film_local:film_local@127.0.0.1:55433/" + database,
  );
  await migrate(drizzle(owner), {
    migrationsFolder: fileURLToPath(new URL("../../drizzle/", import.meta.url)),
  });
  await grantLocalRuntime(owner);
  runtime = createPool(
    "postgres://film_runtime:film_runtime@127.0.0.1:55433/" + database,
  );
  await owner.query(
    `INSERT INTO platform_budgets(month,limit_micro_usd)
     VALUES (date_trunc('month', clock_timestamp() AT TIME ZONE 'UTC')::date, 1000000000000)`,
  );
  await owner.query(
    "INSERT INTO provider_controls(provider,enabled) VALUES ('gemini',true) ON CONFLICT (provider) DO UPDATE SET enabled=true",
  );
  voiceRule = (
    await owner.query<{ id: string }>(
      `INSERT INTO pricing_rules(service,provider,model,billing_unit,enabled)
       VALUES ('voice_design','gemini',$1,'PER_ITEM',true) RETURNING id`,
      [model],
    )
  ).rows[0].id;
  await owner.query(
    `INSERT INTO pricing_rule_ledger(pricing_rule_id,version,credits_per_unit,output_ms_per_input_token,
       provider_cost_micro_usd_per_unit,estimation_policy,created_at)
     VALUES ($1,1,$2,NULL,0,$3,now() - interval '1 minute')`,
    [voiceRule, price, { max_items: 3, voice_provider_slots: 200 }],
  );
  ttsRule = (
    await owner.query<{ id: string }>(
      `INSERT INTO pricing_rules(service,provider,model,billing_unit,enabled)
       VALUES ('tts','gemini','gemini-guard-control','PER_OUTPUT_MINUTE',true) RETURNING id`,
    )
  ).rows[0].id;
  await owner.query(
    `INSERT INTO pricing_rule_ledger(pricing_rule_id,version,credits_per_unit,output_ms_per_input_token,
       provider_cost_micro_usd_per_unit,created_at)
     VALUES ($1,1,500,550,0,now() - interval '1 minute')`,
    [ttsRule],
  );
}, 30_000);

afterAll(async () => {
  await runtime?.end();
  await owner?.end();
  try {
    if (created) await marker.query(`DROP DATABASE "${database}"`);
  } finally {
    await marker?.end();
  }
});

// ---- Fixtures -----------------------------------------------------------------

type Account = { org: string; user: string };
type Begun = { attempt_id: string; token: string; items: number };

async function account(credits = 100_000n): Promise<Account> {
  const org = randomUUID();
  const user = randomUUID();
  await transaction(owner, async (db) => {
    await db.query(
      "INSERT INTO organizations(id,kind,name) VALUES ($1,'PERSONAL','Voice test')",
      [org],
    );
    await db.query(
      "INSERT INTO users(id,org_id,issuer,auth_sub) VALUES ($1,$2,'voice-test',$3)",
      [user, org, user],
    );
    await db.query(
      "INSERT INTO memberships(org_id,user_id,role) VALUES ($1,$2,'OWNER')",
      [org, user],
    );
    await db.query(
      "INSERT INTO credit_accounts(org_id,available) VALUES ($1,$2)",
      [org, credits],
    );
    await db.query(
      `INSERT INTO credit_ledger(org_id,kind,available_delta,reserved_delta,operation_key,
         actor_type,actor_user_id,reason_code)
       VALUES ($1,'GRANT',$2,0,$3,'ADMIN',$4,'TEST_GRANT')`,
      [org, credits, "grant:" + org, user],
    );
  });
  return { org, user };
}

function voiceBilling(items: number, schemaVersion = 3) {
  return {
    schema_version: schemaVersion,
    provider: "gemini",
    model,
    items,
    item_exposure_micro_usd: hold.toString(),
    rates,
  };
}

/** Admission as the API does it: INSERT INTO jobs, then reserve_job_credits. */
async function admit(
  a: Account,
  items = 3,
  options: {
    service?: "voice_design" | "tts";
    billing?: object;
    deadline?: string;
    db?: Pool | PoolClient;
    input?: object;
  } = {},
) {
  const db = options.db ?? runtime;
  const service = options.service ?? "voice_design";
  const reserved = service === "voice_design" ? price * BigInt(items) : 100n;
  const { id } = (
    await db.query<{ id: string }>(
      `INSERT INTO jobs (org_id,requested_by,service,normalized_input,request_digest,digest_key_version,
         idempotency_key,pricing_rule_id,pricing_version,reserved_credits,max_authorized_credits,
         billing_details,dispatch_deadline)
       VALUES ($1,$2,$3,$4,'digest',1,$5,$6,1,$7,$7,$8,clock_timestamp() + $9::interval)
       RETURNING id`,
      [
        a.org,
        a.user,
        service,
        options.input ?? input,
        randomUUID(),
        service === "voice_design" ? voiceRule : ttsRule,
        reserved,
        options.billing ?? voiceBilling(items),
        options.deadline ?? "30 minutes",
      ],
    )
  ).rows[0];
  const { reserved: ok } = (
    await db.query<{ reserved: boolean }>(
      "SELECT reserve_job_credits($1,$2) AS reserved",
      [id, a.org],
    )
  ).rows[0];
  expect(ok).toBe(true);
  return id;
}

async function one<T = unknown>(sql: string, params: unknown[] = []) {
  return (await runtime.query<{ r: T }>(sql, params)).rows[0].r;
}

async function begin(job: string) {
  const begun = await one<Begun | null>(
    "SELECT begin_item_job($1,300,1000000) AS r",
    [job],
  );
  expect(begun).not.toBeNull();
  return begun!;
}

const beginCall = (job: string, b: Begun, ordinal: number) =>
  one<string>("SELECT begin_item_call($1,$2,$3,$4,300) AS r", [
    job,
    b.attempt_id,
    b.token,
    ordinal,
  ]);

function recordCall(
  job: string,
  b: Begun,
  ordinal: number,
  result: string,
  extra: {
    ref?: string | null;
    tokens?: [number | null, number | null, number | null];
    error?: string | null;
  } = {},
) {
  const [i, o, t] = extra.tokens ?? [null, null, null];
  return one<string>(
    "SELECT record_item_call($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) AS r",
    [
      job,
      b.attempt_id,
      b.token,
      ordinal,
      result,
      extra.ref ?? null,
      i,
      o,
      t,
      extra.error ?? null,
    ],
  );
}

function previewKey(a: Account, job: string, b: Begun, ordinal: number) {
  return `org/${a.org}/jobs/${job}/attempts/${b.attempt_id}/variants/${ordinal + 1}/sample.wav`;
}

const inOneYear = () => new Date(Date.now() + 365 * 86_400_000).toISOString();

function recordVoice(
  a: Account,
  job: string,
  b: Begun,
  ordinal: number,
  withPreview = true,
) {
  return one<string | null>(
    "SELECT record_item_voice($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) AS r",
    [
      job,
      b.attempt_id,
      b.token,
      ordinal,
      "models/" + model,
      inOneYear(),
      withPreview ? previewKey(a, job, b, ordinal) : null,
      withPreview ? 1_207_760 : null,
      withPreview ? sha : null,
      withPreview ? 25_000 : null,
    ],
  );
}

/** One call made and its voice recorded, as the Worker will do it. */
async function create(a: Account, job: string, b: Begun, ordinal: number) {
  expect(await beginCall(job, b, ordinal)).toBe("submit");
  expect(
    await recordCall(job, b, ordinal, "succeeded", {
      ref: `voice_${randomBytes(6).toString("hex")}`,
      tokens: [usage.input, usage.output, usage.thought],
    }),
  ).toBe("recorded");
  const voice = await recordVoice(a, job, b, ordinal);
  expect(voice).toMatch(/^[0-9a-f-]{36}$/);
  return voice!;
}

async function refuse(job: string, b: Begun, ordinal: number) {
  expect(await beginCall(job, b, ordinal)).toBe("submit");
  expect(
    await recordCall(job, b, ordinal, "failed", { error: "PROVIDER_REFUSED" }),
  ).toBe("recorded");
}

const settle = (job: string, b: Begun) =>
  one<string>("SELECT settle_item_job($1,$2,$3) AS r", [
    job,
    b.attempt_id,
    b.token,
  ]);

async function money(a: Account, job: string) {
  const q = async (sql: string) => (await owner.query(sql, [a.org, job])).rows;
  return {
    wallet: (
      await q(
        "SELECT available::text, reserved::text FROM credit_accounts WHERE org_id=$1 AND $2::uuid IS NOT NULL",
      )
    )[0],
    reservation: (
      await q(
        "SELECT status, settled_amount::text FROM credit_reservations WHERE org_id=$1 AND job_id=$2",
      )
    )[0],
    terminal: await q(
      `SELECT kind, available_delta::text, reserved_delta::text, reason_code FROM credit_ledger
       WHERE org_id=$1 AND job_id=$2 AND kind IN ('SETTLE','RELEASE')`,
    ),
    job: (
      await q(
        "SELECT status, charged_credits::text, safe_error_code, internal_error_code FROM jobs WHERE org_id=$1 AND id=$2",
      )
    )[0],
  };
}

/** Per-item budget bookkeeping: budget, attempts and calls must agree. */
async function expectItemBudgetConsistent() {
  const { rows } = await owner.query(`
    SELECT
      (SELECT count(*)::int FROM job_attempts a WHERE a.budget_month IS NOT NULL AND (
         a.exposure_micro_usd <> (SELECT coalesce(sum(hold_micro_usd),0) FROM job_calls c
           WHERE c.attempt_id=a.id AND (c.state IN ('PLANNED','SUBMITTED','UNKNOWN')
             OR (c.state='SUCCEEDED' AND c.actual_micro_usd IS NULL)))
         OR coalesce(a.actual_cost_micro_usd,0) <> (SELECT coalesce(sum(actual_micro_usd),0)
           FROM job_calls c WHERE c.attempt_id=a.id AND c.error_code IS DISTINCT FROM 'CALL_NOT_SUBMITTED')
      )) AS attempt_mismatches,
      (SELECT count(*)::int FROM platform_budgets b WHERE
         b.reserved_micro_usd <> (SELECT coalesce(sum(exposure_micro_usd),0) FROM job_attempts WHERE budget_month=b.month)
         OR b.committed_micro_usd <> (SELECT coalesce(sum(actual_cost_micro_usd),0) FROM job_attempts WHERE budget_month=b.month)
      ) AS budget_mismatches`);
  expect(rows[0]).toEqual({ attempt_mismatches: 0, budget_mismatches: 0 });
  expect(await checkWorkspaceInvariants(runtime)).toMatchObject({
    wallet_mismatches: 0,
    budget_mismatches: 0,
  });
}

async function expireLease(job: string) {
  await owner.query(
    "UPDATE jobs SET lease_expires_at = clock_timestamp() - interval '1 second' WHERE id=$1",
    [job],
  );
}

/** Voices made outside the job flow, for capacity and the 7-day rule. */
async function stock(
  a: Account,
  count: number,
  {
    status = "ACTIVE",
    candidateUntil = "7 days",
    jobStatus = "FAILED",
  }: { status?: string; candidateUntil?: string; jobStatus?: string } = {},
) {
  const job = randomUUID();
  const attempt = randomUUID();
  await transaction(owner, async (db) => {
    await db.query(
      `INSERT INTO jobs (id,org_id,requested_by,service,normalized_input,request_digest,digest_key_version,
         idempotency_key,pricing_rule_id,pricing_version,reserved_credits,max_authorized_credits,
         billing_details,dispatch_deadline,status,charged_credits,finished_at,safe_error_code)
       VALUES ($1,$2,$3,'voice_design',$4,'digest',1,$5,$6,1,1200,1200,$7,now(),$8,
         CASE WHEN $8='COMPLETED' THEN 1200 END, now(), CASE WHEN $8='FAILED' THEN 'GENERATION_FAILED' END)`,
      [
        job,
        a.org,
        a.user,
        input,
        randomUUID(),
        voiceRule,
        voiceBilling(1),
        jobStatus,
      ],
    );
    await db.query(
      `INSERT INTO job_attempts(id,job_id,phase,budget_month,submitted_at)
       VALUES ($1,$2,'SUCCEEDED',date_trunc('month', clock_timestamp() AT TIME ZONE 'UTC')::date,now())`,
      [attempt, job],
    );
    await db.query(
      `INSERT INTO job_calls(attempt_id,job_id,ordinal,state,hold_micro_usd,actual_micro_usd,provider_ref,submitted_at,finished_at)
       SELECT $1,$2,n,'SUCCEEDED',1,0,$4::text || n,now(),now() FROM generate_series(0,$3::int - 1) n`,
      [attempt, job, count, `stock_${attempt}_`],
    );
    await db.query(
      `INSERT INTO voices(org_id,job_id,attempt_id,ordinal,provider,provider_voice_id,model,name,description,
         language_code,candidate_until,status,provider_expires_at,trashed_at,purge_after,purge_requested_at,
         expired_at,purged_at)
       SELECT $1,$2,$3,n,'gemini',$9::text || n,$4,
         CASE WHEN $7<>'DELETED' THEN 'Stock ' || n END, CASE WHEN $7<>'DELETED' THEN $5 END,
         'en-US',now() + $6::interval,$7,
         now() + interval '1 year',
         CASE WHEN $7='TRASHED' THEN now() END, CASE WHEN $7='TRASHED' THEN now() + interval '15 days' END,
         CASE WHEN $7 IN ('PURGE_PENDING','DELETED') THEN now() END,
         CASE WHEN $7='EXPIRED' THEN now() END, CASE WHEN $7='DELETED' THEN now() END
       FROM generate_series(0,$8::int - 1) n`,
      [
        a.org,
        job,
        attempt,
        model,
        input.description,
        candidateUntil,
        status,
        count,
        `stock_${attempt}_`,
      ],
    );
    await db.query(
      `INSERT INTO job_outputs(job_id,attempt_id,ordinal,kind,voice_id)
       SELECT job_id,attempt_id,ordinal,'voice',id FROM voices WHERE attempt_id=$1`,
      [attempt],
    );
  });
  return job;
}

async function voice(id: string) {
  return (await owner.query("SELECT * FROM voices WHERE id=$1", [id])).rows[0];
}

async function failure(run: Promise<unknown>) {
  return run.then(
    () => undefined,
    (e: unknown) => e as { code?: string; constraint?: string },
  );
}

/** Calendar days, allowing for a daylight-saving hour in the session zone. */
function expectDays(later: Date, earlier: Date, days: number) {
  const drift = later.getTime() - earlier.getTime() - days * 86_400_000;
  expect(Math.abs(drift)).toBeLessThanOrEqual(3_600_000);
}

async function waitForLock(queryPart: string, event?: string) {
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    const result = await owner.query(
      `SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'
         AND ($2::text IS NULL OR wait_event=$2) AND query LIKE $1`,
      ["%" + queryPart + "%", event ?? null],
    );
    if (result.rowCount) return;
    await delay(5);
  }
  throw new Error("Expected a session to wait on " + queryPart);
}

// ---- Registry and constraints -------------------------------------------------

it("registers services and checks pricing rules against the registry", async () => {
  const { rows } = await owner.query(
    "SELECT service, billing_unit, output_kind FROM services ORDER BY service",
  );
  expect(rows).toEqual([
    { service: "bgm", billing_unit: "PER_OUTPUT_MINUTE", output_kind: "audio" },
    { service: "sfx", billing_unit: "PER_OUTPUT_MINUTE", output_kind: "audio" },
    { service: "tts", billing_unit: "PER_OUTPUT_MINUTE", output_kind: "audio" },
    {
      service: "voice_design",
      billing_unit: "PER_ITEM",
      output_kind: "voice",
    },
  ]);
  const rule = (service: string, unit: string) =>
    failure(
      owner.query(
        "INSERT INTO pricing_rules(service,provider,model,billing_unit) VALUES ($1,'mock',$2,$3)",
        [service, randomUUID(), unit],
      ),
    );
  expect((await rule("voice_design", "PER_OUTPUT_MINUTE"))?.code).toBe("23503");
  expect((await rule("tts", "PER_ITEM"))?.code).toBe("23503");
  expect((await rule("dubbing", "PER_ITEM"))?.code).toBe("23503");
  expect(await rule("sfx", "PER_OUTPUT_MINUTE")).toBeUndefined();
  expect(
    await failure(owner.query("UPDATE services SET output_kind='audio'")),
  ).toBeDefined();
  expect(
    await failure(
      owner.query("DELETE FROM services WHERE service='voice_design'"),
    ),
  ).toBeDefined();
  const constraints = await owner.query(
    `SELECT conname FROM pg_constraint WHERE conname IN
       ('pricing_rules_service_check','pricing_rules_unit_matches_service_ck','pricing_rules_service_unit_fk')`,
  );
  expect(constraints.rows).toEqual([
    { conname: "pricing_rules_service_unit_fk" },
  ]);
  const indexes = await owner.query(
    `SELECT indexname FROM pg_indexes WHERE schemaname='public'
       AND indexname IN ('jobs_active_per_org_idx','jobs_active_org_idx')`,
  );
  expect(indexes.rows).toEqual([{ indexname: "jobs_active_org_idx" }]);
});

// ---- Concurrency --------------------------------------------------------------

it("admits three active jobs per org and refuses a fourth with the named error", async () => {
  const a = await account();
  const jobs = [await admit(a, 1), await admit(a, 1), await admit(a, 1)];
  const refused = await failure(admit(a, 1));
  expect(refused).toMatchObject({
    code: "23505",
    constraint: "jobs_active_per_org_limit",
  });
  // A job of another org, and a terminal row of this one, are not limited.
  const other = await account();
  await admit(other, 1);
  await owner.query(
    `INSERT INTO jobs (org_id,requested_by,service,request_digest,digest_key_version,idempotency_key,
       pricing_rule_id,pricing_version,reserved_credits,max_authorized_credits,dispatch_deadline,
       status,finished_at,safe_error_code)
     VALUES ($1,$2,'voice_design','digest',1,$3,$4,1,1200,1200,now(),'FAILED',now(),'GENERATION_FAILED')`,
    [a.org, a.user, randomUUID(), voiceRule],
  );
  // PROCESSING counts as active too; a finished job frees its slot.
  await begin(jobs[0]);
  expect((await failure(admit(a, 1)))?.constraint).toBe(
    "jobs_active_per_org_limit",
  );
  await expireLease(jobs[1]);
  await owner.query(
    "UPDATE jobs SET dispatch_deadline = clock_timestamp() - interval '1 second' WHERE id=$1",
    [jobs[1]],
  );
  expect(await one("SELECT recover_item_job($1,15) AS r", [jobs[1]])).toBe(
    "refunded",
  );
  await admit(a, 1);
  expect((await failure(admit(a, 1)))?.constraint).toBe(
    "jobs_active_per_org_limit",
  );
});

it("serializes concurrent admissions on the organization row", async () => {
  const a = await account();
  await admit(a, 1);
  await admit(a, 1);
  const first = await runtime.connect();
  const second = await runtime.connect();
  try {
    await first.query("BEGIN");
    await admit(a, 1, { db: first });
    await second.query("BEGIN");
    const racing = failure(admit(a, 1, { db: second }));
    await waitForLock("INSERT INTO jobs");
    await first.query("COMMIT");
    expect((await racing)?.constraint).toBe("jobs_active_per_org_limit");
    await second.query("ROLLBACK");
  } finally {
    first.release();
    second.release();
  }
  const { rows } = await owner.query(
    "SELECT count(*)::int AS n FROM jobs WHERE org_id=$1 AND status IN ('ACCEPTED','PROCESSING')",
    [a.org],
  );
  expect(rows[0].n).toBe(3);
});

// ---- Per-item jobs ------------------------------------------------------------

it("claims and records dispatch tickets with a cooldown", async () => {
  const a = await account();
  const job = await admit(a, 1);
  // As text: a JS Date would drop the microseconds of the ticket.
  const ticket = await one<string | null>(
    "SELECT claim_item_dispatch($1,30)::text AS r",
    [job],
  );
  expect(ticket).toMatch(/^\d{4}-\d{2}-\d{2} /);
  expect(await one("SELECT claim_item_dispatch($1,30) AS r", [job])).toBe(null);
  expect(
    await one("SELECT record_item_dispatch($1,$2) AS r", [
      job,
      "2000-01-01T00:00:00Z",
    ]),
  ).toBe(false);
  expect(
    await one("SELECT record_item_dispatch($1,$2) AS r", [job, ticket]),
  ).toBe(true);
  expect(
    (await owner.query("SELECT last_dispatch_at FROM jobs WHERE id=$1", [job]))
      .rows[0].last_dispatch_at,
  ).not.toBeNull();
  await expect(
    one("SELECT claim_item_dispatch($1,1) AS r", [job]),
  ).rejects.toThrow(/cooldown/);
});

it("creates three variants and settles 3 x 1200 credits in one SETTLE", async () => {
  const a = await account(10_000n);
  const job = await admit(a, 3);
  const b = await begin(job);
  expect(b.items).toBe(3);
  const calls = await owner.query(
    "SELECT ordinal, state, hold_micro_usd::text FROM job_calls WHERE attempt_id=$1 ORDER BY ordinal",
    [b.attempt_id],
  );
  expect(calls.rows).toEqual(
    [0, 1, 2].map((ordinal) => ({
      ordinal,
      state: "PLANNED",
      hold_micro_usd: hold.toString(),
    })),
  );
  // Calls may be in flight together, but none begins while one is in doubt.
  expect(await beginCall(job, b, 0)).toBe("submit");
  expect(await beginCall(job, b, 1)).toBe("submit");
  expect(await recordCall(job, b, 1, "unknown")).toBe("recorded");
  expect(await beginCall(job, b, 2)).toBe("stale");
  expect(
    await recordCall(job, b, 0, "succeeded", {
      ref: "voice_full_0",
      tokens: [usage.input, usage.output, usage.thought],
    }),
  ).toBe("recorded");
  const v0 = await recordVoice(a, job, b, 0);
  expect(await recordVoice(a, job, b, 0)).toBe(v0); // idempotent
  // The call in doubt is found by the provider's list and recorded.
  expect(
    await recordCall(job, b, 1, "succeeded", {
      ref: "voice_full_1",
      tokens: [usage.input, usage.output, usage.thought],
    }),
  ).toBe("recorded");
  expect(await recordVoice(a, job, b, 1)).toMatch(/^[0-9a-f-]{36}$/);
  await create(a, job, b, 2);
  expect(await settle(job, b)).toBe("settled");
  expect(await money(a, job)).toEqual({
    wallet: { available: "6400", reserved: "0" },
    reservation: { status: "SETTLED", settled_amount: "3600" },
    terminal: [
      {
        kind: "SETTLE",
        available_delta: "0",
        reserved_delta: "-3600",
        reason_code: "VERIFIED_ITEMS",
      },
    ],
    job: {
      status: "COMPLETED",
      charged_credits: "3600",
      safe_error_code: null,
      internal_error_code: null,
    },
  });
  const stored = await voice(v0!);
  expect(stored).toMatchObject({
    org_id: a.org,
    job_id: job,
    ordinal: 0,
    status: "CANDIDATE",
    provider: "gemini",
    provider_voice_id: "voice_full_0",
    model,
    name: input.name,
    description: input.description,
    gender: "female",
    language_code: "en-US",
    preview_key: previewKey(a, job, b, 0),
    preview_bytes: "1207760",
    preview_duration_ms: 25000,
  });
  expect(stored.provider_expires_at.getTime()).toBeGreaterThan(
    Date.now() + 364 * 86_400_000,
  );
  const attempt = (
    await owner.query(
      "SELECT phase, cost_status, exposure_micro_usd::text, actual_cost_micro_usd::text FROM job_attempts WHERE id=$1",
      [b.attempt_id],
    )
  ).rows[0];
  expect(attempt).toEqual({
    phase: "SUCCEEDED",
    cost_status: "CONFIRMED",
    exposure_micro_usd: "0",
    actual_cost_micro_usd: (usage.actual * 3n).toString(),
  });
  const call = (
    await owner.query(
      "SELECT usage, actual_micro_usd::text FROM job_calls WHERE attempt_id=$1 AND ordinal=0",
      [b.attempt_id],
    )
  ).rows[0];
  expect(call).toEqual({
    usage: { input_tokens: 191, output_tokens: 625, thought_tokens: 79 },
    actual_micro_usd: "1599",
  });
  expect(
    (
      await owner.query(
        "SELECT count(*)::int AS n FROM job_outputs WHERE job_id=$1 AND kind='voice'",
        [job],
      )
    ).rows[0].n,
  ).toBe(3);
  expect(await settle(job, b)).toBe("stale");
  await expectItemBudgetConsistent();
});

it("charges only created samples: 2 of 3 charges 2400 and releases 1200", async () => {
  const a = await account(10_000n);
  const job = await admit(a, 3);
  const b = await begin(job);
  await create(a, job, b, 0);
  await refuse(job, b, 1);
  await create(a, job, b, 2);
  expect(await settle(job, b)).toBe("settled");
  expect(await money(a, job)).toEqual({
    wallet: { available: "7600", reserved: "0" },
    reservation: { status: "SETTLED", settled_amount: "2400" },
    terminal: [
      {
        kind: "SETTLE",
        available_delta: "1200",
        reserved_delta: "-3600",
        reason_code: "VERIFIED_ITEMS",
      },
    ],
    job: {
      status: "COMPLETED",
      charged_credits: "2400",
      safe_error_code: null,
      internal_error_code: null,
    },
  });
  const refused = (
    await owner.query(
      "SELECT state, error_code, actual_micro_usd::text FROM job_calls WHERE attempt_id=$1 AND ordinal=1",
      [b.attempt_id],
    )
  ).rows[0];
  expect(refused).toEqual({
    state: "FAILED",
    error_code: "PROVIDER_REFUSED",
    actual_micro_usd: "0",
  });
  await expectItemBudgetConsistent();
});

it("releases the whole hold when no sample was created", async () => {
  const a = await account(10_000n);
  const job = await admit(a, 2);
  const b = await begin(job);
  await refuse(job, b, 0);
  await refuse(job, b, 1);
  expect(await settle(job, b)).toBe("refunded");
  expect(await money(a, job)).toEqual({
    wallet: { available: "10000", reserved: "0" },
    reservation: { status: "RELEASED", settled_amount: null },
    terminal: [
      {
        kind: "RELEASE",
        available_delta: "2400",
        reserved_delta: "-2400",
        reason_code: "PROVIDER_REJECTED",
      },
    ],
    job: {
      status: "FAILED",
      charged_credits: null,
      safe_error_code: "GENERATION_FAILED",
      internal_error_code: "PROVIDER_REJECTED",
    },
  });
  expect(
    (
      await owner.query("SELECT phase FROM job_attempts WHERE id=$1", [
        b.attempt_id,
      ])
    ).rows[0].phase,
  ).toBe("REJECTED");
  await expectItemBudgetConsistent();
});

it("stops the remaining calls when the provider is paused and settles what was made", async () => {
  const a = await account(10_000n);
  const job = await admit(a, 3);
  const b = await begin(job);
  await create(a, job, b, 0);
  await owner.query(
    "UPDATE provider_controls SET enabled=false WHERE provider='gemini'",
  );
  try {
    expect(await beginCall(job, b, 1)).toBe("stopped");
  } finally {
    await owner.query(
      "UPDATE provider_controls SET enabled=true WHERE provider='gemini'",
    );
  }
  const cancelled = await owner.query(
    "SELECT ordinal, state, error_code FROM job_calls WHERE attempt_id=$1 AND ordinal>0 ORDER BY ordinal",
    [b.attempt_id],
  );
  expect(cancelled.rows).toEqual([
    { ordinal: 1, state: "FAILED", error_code: "CALL_NOT_SUBMITTED" },
    { ordinal: 2, state: "FAILED", error_code: "CALL_NOT_SUBMITTED" },
  ]);
  expect(await settle(job, b)).toBe("settled");
  expect((await money(a, job)).job.charged_credits).toBe("1200");
  await expectItemBudgetConsistent();
});

it("pauses the provider on a credential error and records the call as failed", async () => {
  const a = await account(10_000n);
  const job = await admit(a, 1);
  const b = await begin(job);
  expect(await beginCall(job, b, 0)).toBe("submit");
  expect(await recordCall(job, b, 0, "credential_error")).toBe(
    "provider_paused",
  );
  try {
    const control = (
      await owner.query(
        "SELECT enabled, paused_reason FROM provider_controls WHERE provider='gemini'",
      )
    ).rows[0];
    expect(control).toEqual({
      enabled: false,
      paused_reason: "PROVIDER_CREDENTIAL_ERROR",
    });
    expect(await settle(job, b)).toBe("refunded");
  } finally {
    await owner.query(
      "UPDATE provider_controls SET enabled=true, paused_reason=NULL, paused_at=NULL WHERE provider='gemini'",
    );
  }
  await expectItemBudgetConsistent();
});

it("refuses invalid call outcomes and stale tokens", async () => {
  const a = await account();
  const job = await admit(a, 1);
  const b = await begin(job);
  expect(await beginCall(job, b, 0)).toBe("submit");
  await expect(recordCall(job, b, 0, "succeeded")).rejects.toThrow(
    /invalid item call outcome/,
  );
  await expect(
    recordCall(job, b, 0, "succeeded", {
      ref: "voice_incomplete_usage",
      tokens: [usage.input, null, usage.thought],
    }),
  ).rejects.toThrow(/invalid item call outcome/);
  await expect(
    recordCall(job, b, 0, "failed", { error: "lower_case" }),
  ).rejects.toThrow(/invalid item call outcome/);
  expect(
    await recordCall(job, { ...b, token: randomUUID() }, 0, "unknown"),
  ).toBe("stale");
  expect(await recordVoice(a, job, b, 0)).toBeNull(); // not SUCCEEDED yet
  expect(await recordCall(job, b, 0, "unknown")).toBe("recorded");
  expect(await recordCall(job, b, 0, "unknown")).toBe("stale");
  expect(await settle(job, b)).toBe("pending");
});

it("refuses to begin when the model is disabled and releases the hold", async () => {
  const a = await account(10_000n);
  const job = await admit(a, 2);
  await owner.query("UPDATE pricing_rules SET enabled=false WHERE id=$1", [
    voiceRule,
  ]);
  try {
    expect(
      await one("SELECT begin_item_job($1,300,1000000) AS r", [job]),
    ).toBeNull();
  } finally {
    await owner.query("UPDATE pricing_rules SET enabled=true WHERE id=$1", [
      voiceRule,
    ]);
  }
  expect((await money(a, job)).job).toMatchObject({
    status: "FAILED",
    internal_error_code: "MODEL_DISABLED",
  });
  // A ceiling below the plan's exposure is refused the same way.
  const capped = await admit(a, 2);
  expect(
    await one("SELECT begin_item_job($1,300,9999) AS r", [capped]),
  ).toBeNull();
  expect((await money(a, capped)).job.internal_error_code).toBe(
    "PROVIDER_EXPOSURE_EXCEEDED",
  );
  await expectItemBudgetConsistent();
});

it("recovers a lost lease: an unknown call reconciles and is found later", async () => {
  const a = await account(10_000n);
  const job = await admit(a, 3);
  const b = await begin(job);
  await create(a, job, b, 0);
  expect(await beginCall(job, b, 1)).toBe("submit");
  await expireLease(job);
  expect(await one("SELECT recover_item_job($1,15) AS r", [job])).toBe(
    "reconciling",
  );
  const states = await owner.query(
    "SELECT ordinal, state FROM job_calls WHERE attempt_id=$1 ORDER BY ordinal",
    [b.attempt_id],
  );
  expect(states.rows.map((r) => r.state)).toEqual([
    "SUCCEEDED",
    "UNKNOWN",
    "FAILED",
  ]);
  // The old token is fenced off; a reconciliation claim gets a fresh one.
  expect(await settle(job, b)).toBe("stale");
  const claim = await one<{
    token: string;
    attempt_id: string;
    calls: { ordinal: number; state: string; has_output: boolean }[];
  }>("SELECT claim_item_reconciliation($1,300) AS r", [job]);
  expect(claim.attempt_id).toBe(b.attempt_id);
  expect(claim.calls.map((c) => [c.state, c.has_output])).toEqual([
    ["SUCCEEDED", true],
    ["UNKNOWN", false],
    ["FAILED", false],
  ]);
  const owned = { ...b, token: claim.token };
  expect(await beginCall(job, owned, 2)).toBe("stale"); // no new calls
  expect(await settle(job, owned)).toBe("pending");
  // The provider's list found the voice made by call 1.
  expect(
    await recordCall(job, owned, 1, "succeeded", {
      ref: "voice_found_by_list",
      tokens: [usage.input, usage.output, usage.thought],
    }),
  ).toBe("recorded");
  expect(await settle(job, owned)).toBe("pending"); // voice not recorded yet
  expect(await recordVoice(a, job, owned, 1, false)).not.toBeNull();
  expect(await settle(job, owned)).toBe("settled");
  expect((await money(a, job)).job.charged_credits).toBe("2400");
  await expectItemBudgetConsistent();
});

it("closes a reconciliation past its deadline with what was recorded", async () => {
  const a = await account(10_000n);
  const job = await admit(a, 2);
  const b = await begin(job);
  await create(a, job, b, 0);
  expect(await beginCall(job, b, 1)).toBe("submit");
  expect(await recordCall(job, b, 1, "unknown")).toBe("recorded");
  await expectItemBudgetConsistent();
  await expireLease(job);
  expect(await one("SELECT recover_item_job($1,15) AS r", [job])).toBe(
    "reconciling",
  );
  expect(await one("SELECT recover_item_job($1,15) AS r", [job])).toBe(
    "skipped",
  );
  await owner.query(
    "UPDATE jobs SET resolution_deadline = clock_timestamp() - interval '1 second' WHERE id=$1",
    [job],
  );
  expect(await one("SELECT recover_item_job($1,15) AS r", [job])).toBe(
    "settled",
  );
  expect(await money(a, job)).toMatchObject({
    job: {
      status: "COMPLETED",
      charged_credits: "1200",
      internal_error_code: "RECONCILIATION_DEADLINE_EXCEEDED",
    },
    terminal: [{ kind: "SETTLE", available_delta: "1200" }],
  });
  // The call in doubt keeps its budget exposure for cost review.
  expect(
    (
      await owner.query(
        "SELECT cost_status, exposure_micro_usd::text FROM job_attempts WHERE id=$1",
        [b.attempt_id],
      )
    ).rows[0],
  ).toEqual({ cost_status: "UNKNOWN", exposure_micro_usd: hold.toString() });
  await expectItemBudgetConsistent();
});

it("closes at once after a lost lease when nothing is in doubt", async () => {
  const a = await account(10_000n);
  const job = await admit(a, 3);
  const b = await begin(job);
  await create(a, job, b, 0);
  await expireLease(job);
  expect(await one("SELECT recover_item_job($1,15) AS r", [job])).toBe(
    "settled",
  );
  expect((await money(a, job)).job).toMatchObject({
    charged_credits: "1200",
    internal_error_code: "EXECUTION_LEASE_EXPIRED",
  });
  // An accepted job past its dispatch deadline is refunded.
  const late = await admit(a, 1, { deadline: "-1 second" });
  expect(await one("SELECT recover_item_job($1,15) AS r", [late])).toBe(
    "refunded",
  );
  await expectItemBudgetConsistent();
});

it("resolves dead letters without double charging", async () => {
  const a = await account(10_000n);
  const accepted = await admit(a, 1);
  expect(
    await one("SELECT resolve_item_dead_letter($1) AS r", [accepted]),
  ).toBe("REFUNDED");
  expect(
    await one("SELECT resolve_item_dead_letter($1) AS r", [accepted]),
  ).toBe("TERMINAL");
  const running = await admit(a, 2);
  const b = await begin(running);
  expect(await one("SELECT resolve_item_dead_letter($1) AS r", [running])).toBe(
    "ACTIVE_LEASE",
  );
  await create(a, running, b, 0);
  await expireLease(running);
  expect(await one("SELECT resolve_item_dead_letter($1) AS r", [running])).toBe(
    "SETTLED",
  );
  expect((await money(a, running)).job.charged_credits).toBe("1200");
  expect(
    await one("SELECT resolve_item_dead_letter($1) AS r", [randomUUID()]),
  ).toBe("MISSING");
  const audit = await owner.query(
    "SELECT reason FROM admin_audit WHERE action='JOB_DEAD_LETTER' AND target_id=$1 ORDER BY id",
    [running],
  );
  expect(audit.rows).toEqual([
    { reason: "ACTIVE_LEASE" },
    { reason: "SETTLED" },
  ]);
  await expectItemBudgetConsistent();
});

// ---- Service guards -----------------------------------------------------------

it("never lets the TTS or dialogue functions claim a voice-design job", async () => {
  const tts = (schemaVersion: number) => ({
    schema_version: schemaVersion,
    provider: "gemini",
    estimated_provider_micro_usd: "10",
  });
  // A real schema 3 job and voice_design jobs forged with the TTS and
  // dialogue discriminators: only the service guard stops the latter.
  const real = await admit(await account());
  const forged1 = await admit(await account(), 1, { billing: tts(1) });
  const forged2 = await admit(await account(), 1, { billing: tts(2) });
  const late = await admit(await account(), 1, {
    billing: tts(1),
    deadline: "-1 second",
  });
  for (const job of [real, forged1, forged2]) {
    const org = (
      await owner.query("SELECT org_id FROM jobs WHERE id=$1", [job])
    ).rows[0].org_id;
    expect(
      await one("SELECT claim_mock_dispatch($1,$2,30) AS r", [org, job]),
    ).toBeNull();
    expect(
      (await runtime.query("SELECT * FROM claim_mock_execution($1,300)", [job]))
        .rowCount,
    ).toBe(0);
    expect(await one("SELECT recover_mock_execution($1,15) AS r", [job])).toBe(
      "skipped",
    );
    expect(await one("SELECT claim_dialogue_wake($1,30) AS r", [job])).toBe(
      null,
    );
    expect(
      await one("SELECT begin_dialogue_call($1,300,1000000) AS r", [job]),
    ).toBeNull();
    expect(
      await one("SELECT recover_dialogue_execution($1,15) AS r", [job]),
    ).toBe("skipped");
  }
  const lateOrg = (
    await owner.query("SELECT org_id FROM jobs WHERE id=$1", [late])
  ).rows[0].org_id;
  expect(
    await one("SELECT expire_mock_admission($1,$2) AS r", [lateOrg, late]),
  ).toBe(false);
  const untouched = await owner.query(
    "SELECT count(*)::int AS n FROM jobs WHERE id = ANY($1) AND status='ACCEPTED' AND current_attempt_id IS NULL",
    [[real, forged1, forged2, late]],
  );
  expect(untouched.rows[0].n).toBe(4);

  // Controls: the same shapes as service 'tts' are still claimed, and the
  // per-item functions leave TTS jobs alone.
  const control1 = await admit(await account(), 1, {
    service: "tts",
    billing: tts(1),
  });
  const control2 = await admit(await account(), 1, {
    service: "tts",
    billing: tts(2),
  });
  const controlLate = await admit(await account(), 1, {
    service: "tts",
    billing: tts(1),
    deadline: "-1 second",
  });
  const orgOf = async (job: string) =>
    (await owner.query("SELECT org_id FROM jobs WHERE id=$1", [job])).rows[0]
      .org_id;
  expect(
    await one("SELECT begin_item_job($1,300,1000000) AS r", [control1]),
  ).toBeNull();
  expect(await one("SELECT claim_item_dispatch($1,30) AS r", [control1])).toBe(
    null,
  );
  expect(
    await one("SELECT claim_mock_dispatch($1,$2,30) AS r", [
      await orgOf(control1),
      control1,
    ]),
  ).toBeInstanceOf(Date);
  expect(
    await one("SELECT claim_dialogue_wake($1,30) AS r", [control2]),
  ).toBeInstanceOf(Date);
  expect(
    await one("SELECT expire_mock_admission($1,$2) AS r", [
      await orgOf(controlLate),
      controlLate,
    ]),
  ).toBe(true);
});

// ---- Voices -------------------------------------------------------------------

async function finishedJob(a: Account, items = 3) {
  const job = await admit(a, items);
  const b = await begin(job);
  const voices: string[] = [];
  for (let n = 0; n < items; n++) voices.push(await create(a, job, b, n));
  return { job, b, voices };
}

it("picks one variant and sends the others to PURGE_PENDING", async () => {
  const a = await account(10_000n);
  const job = await admit(a, 3);
  const b = await begin(job);
  const v = [await create(a, job, b, 0), await create(a, job, b, 1)];
  // Not before the job has finished.
  expect(await one("SELECT pick_voice($1,$2) AS r", [a.org, v[1]])).toBe(false);
  v.push(await create(a, job, b, 2));
  expect(await settle(job, b)).toBe("settled");
  const stranger = await account();
  expect(await one("SELECT pick_voice($1,$2) AS r", [stranger.org, v[1]])).toBe(
    false,
  );
  expect(await one("SELECT pick_voice($1,$2) AS r", [a.org, v[1]])).toBe(true);
  expect(await one("SELECT pick_voice($1,$2) AS r", [a.org, v[1]])).toBe(false);
  const states = await owner.query(
    "SELECT ordinal, status, picked_at IS NOT NULL AS picked, purge_requested_at IS NOT NULL AS purging FROM voices WHERE job_id=$1 ORDER BY ordinal",
    [job],
  );
  expect(states.rows).toEqual([
    { ordinal: 0, status: "PURGE_PENDING", picked: false, purging: true },
    { ordinal: 1, status: "ACTIVE", picked: true, purging: false },
    { ordinal: 2, status: "PURGE_PENDING", picked: false, purging: true },
  ]);
  const claim = await one<Record<string, string>>(
    "SELECT claim_voice_purge($1,$2) AS r",
    [a.org, v[0]],
  );
  expect(claim).toMatchObject({
    voice_id: v[0],
    provider: "gemini",
    preview_key: previewKey(a, job, b, 0),
  });
  expect(
    await one("SELECT finish_voice_purge($1,$2) AS r", [a.org, v[0]]),
  ).toBe(true);
  expect(await voice(v[0])).toMatchObject({
    status: "DELETED",
    name: null,
    description: null,
    preview_key: null,
    preview_bytes: null,
  });
  expect(
    await one("SELECT claim_voice_purge($1,$2) AS r", [a.org, v[0]]),
  ).toBeNull();
});

it("keeps the lowest-numbered candidate after 7 days and purges the rest", async () => {
  const a = await account();
  const due = await stock(a, 3, {
    status: "CANDIDATE",
    candidateUntil: "-1 minute",
    jobStatus: "COMPLETED",
  });
  const fresh = await stock(a, 2, {
    status: "CANDIDATE",
    jobStatus: "COMPLETED",
  });
  expect(
    await one("SELECT resolve_voice_candidates($1,$2) AS r", [a.org, fresh]),
  ).toBeNull();
  const kept = await one<string>(
    "SELECT resolve_voice_candidates($1,$2) AS r",
    [a.org, due],
  );
  const states = await owner.query(
    "SELECT id, ordinal, status, picked_at FROM voices WHERE job_id=$1 ORDER BY ordinal",
    [due],
  );
  expect(states.rows.map((r) => [r.ordinal, r.status, r.picked_at])).toEqual([
    [0, "ACTIVE", null],
    [1, "PURGE_PENDING", null],
    [2, "PURGE_PENDING", null],
  ]);
  expect(kept).toBe(states.rows[0].id);
  expect(
    await one("SELECT resolve_voice_candidates($1,$2) AS r", [a.org, due]),
  ).toBeNull();
});

it("trashes, restores, renames and purges a voice after 15 days", async () => {
  const a = await account(10_000n);
  const { job, b, voices } = await finishedJob(a, 1);
  expect(await settle(job, b)).toBe("settled");
  const [v] = voices;
  expect(await one("SELECT trash_voice($1,$2) AS r", [a.org, v])).toBe(false); // a candidate
  expect(await one("SELECT pick_voice($1,$2) AS r", [a.org, v])).toBe(true);
  expect(
    await one("SELECT rename_voice($1,$2,$3) AS r", [a.org, v, "Studio voice"]),
  ).toBe(true);
  await expect(
    one("SELECT rename_voice($1,$2,$3) AS r", [a.org, v, "x".repeat(61)]),
  ).rejects.toThrow(/invalid voice name/);
  expect(await one("SELECT trash_voice($1,$2) AS r", [a.org, v])).toBe(true);
  const trashed = await voice(v);
  expect(trashed.status).toBe("TRASHED");
  expectDays(trashed.purge_after, trashed.trashed_at, 15);
  expect(
    await one("SELECT rename_voice($1,$2,$3) AS r", [a.org, v, "Other"]),
  ).toBe(false);
  expect(await one("SELECT restore_voice($1,$2) AS r", [a.org, v])).toBe(true);
  expect(await voice(v)).toMatchObject({
    status: "ACTIVE",
    name: "Studio voice",
    trashed_at: null,
    purge_after: null,
  });
  expect(await one("SELECT trash_voice($1,$2) AS r", [a.org, v])).toBe(true);
  expect(
    await one("SELECT claim_voice_purge($1,$2) AS r", [a.org, v]),
  ).toBeNull(); // not due
  await owner.query(
    "UPDATE voices SET purge_after = clock_timestamp() - interval '1 second' WHERE id=$1",
    [v],
  );
  expect(await one("SELECT restore_voice($1,$2) AS r", [a.org, v])).toBe(false);
  const claim = await one<Record<string, string>>(
    "SELECT claim_voice_purge($1,$2) AS r",
    [a.org, v],
  );
  expect(claim.provider_voice_id).toMatch(/^voice_/);
  expect((await voice(v)).status).toBe("PURGE_PENDING");
  expect(await one("SELECT finish_voice_purge($1,$2) AS r", [a.org, v])).toBe(
    true,
  );
  expect(await voice(v)).toMatchObject({ status: "DELETED", name: null });
  expect(await one("SELECT finish_voice_purge($1,$2) AS r", [a.org, v])).toBe(
    false,
  );
  expect(await one("SELECT restore_voice($1,$2) AS r", [a.org, v])).toBe(false);
});

const daysFromNow = (days: number) =>
  new Date(Date.now() + days * 86_400_000).toISOString();

it("records use, warns 60 days before expiry, keeps alive through the Worker and expires", async () => {
  const a = await account();
  await stock(a, 1);
  const v = (
    await owner.query<{ id: string }>("SELECT id FROM voices WHERE org_id=$1", [
      a.org,
    ])
  ).rows[0].id;
  const notify = () =>
    one<boolean>("SELECT notify_voice_expiry($1,$2) AS r", [a.org, v]);
  const expiry = (days: number) =>
    one<boolean>("SELECT record_voice_expiry($1,$2,$3) AS r", [
      a.org,
      v,
      daysFromNow(days),
    ]);
  const claim = (org: string | null = a.org) =>
    one<Record<string, string> | null>(
      "SELECT claim_voice_keepalive($1,$2,60) AS r",
      [org, v],
    );
  expect(await one("SELECT record_voice_use($1,$2) AS r", [a.org, v])).toBe(
    true,
  );
  expect((await voice(v)).last_used_at).not.toBeNull();
  expect(await notify()).toBe(false); // a year away
  expect(await expiry(61)).toBe(true);
  expect(await notify()).toBe(false); // more than 60 days left
  expect(await one("SELECT keep_voice($1,$2) AS r", [a.org, v])).toBe(false); // no notice yet
  expect(await claim()).toBeNull(); // nothing to keep alive
  expect(await expiry(59)).toBe(true); // earlier: a sync, not a refresh
  expect(await notify()).toBe(true); // about 10 months after the last refresh
  expect(await notify()).toBe(false);
  expect(await one("SELECT notify_voice_expiry(NULL,$1) AS r", [v])).toBe(
    false,
  ); // not a GLOBAL voice

  // Keep: a pending keep-alive the Worker claims under a lease.
  expect(await one("SELECT keep_voice($1,$2) AS r", [a.org, v])).toBe(true);
  const requested = (await voice(v)).keepalive_requested_at;
  expect(requested).not.toBeNull();
  expect(await one("SELECT keep_voice($1,$2) AS r", [a.org, v])).toBe(true);
  expect((await voice(v)).keepalive_requested_at).toEqual(requested);
  expect((await voice(v)).expiry_notified_at).not.toBeNull(); // still pending
  expect(await claim(null)).toBeNull(); // only GLOBAL voices without an org
  const claimed = await claim();
  expect(claimed).toMatchObject({
    voice_id: v,
    org_id: a.org,
    scope: "ORG",
    provider: "gemini",
    model,
  });
  expect(claimed!.provider_voice_id).toMatch(/^stock_/);
  expect(await claim()).toBeNull(); // the lease is live
  await expect(
    one("SELECT claim_voice_keepalive($1,$2,5) AS r", [a.org, v]),
  ).rejects.toThrow(/keep-alive lease/);
  // A failed keep-alive is retried once its lease lapses.
  await owner.query(
    "UPDATE voices SET keepalive_lease_until = clock_timestamp() - interval '1 second' WHERE id=$1",
    [v],
  );
  expect(await claim()).toMatchObject({ voice_id: v });
  // Google reports the refreshed expire_time: notice and keep-alive end.
  expect(await expiry(365)).toBe(true);
  expect(await voice(v)).toMatchObject({
    expiry_notified_at: null,
    keepalive_requested_at: null,
    keepalive_lease_until: null,
  });
  expect(await claim()).toBeNull();

  // No answer: the voice runs out at the provider's date.
  expect(await expiry(30)).toBe(true);
  expect(await notify()).toBe(true);
  expect(await one("SELECT expire_voice($1,$2) AS r", [a.org, v])).toBe(false);
  expect(await expiry(-1)).toBe(true);
  expect(await one("SELECT keep_voice($1,$2) AS r", [a.org, v])).toBe(false);
  expect(await one("SELECT expire_voice($1,$2) AS r", [a.org, v])).toBe(true);
  expect(await voice(v)).toMatchObject({ status: "EXPIRED" });
  expect(await one("SELECT record_voice_use($1,$2) AS r", [a.org, v])).toBe(
    false,
  );
  expect(
    await one("SELECT claim_voice_purge($1,$2) AS r", [a.org, v]),
  ).toMatchObject({ voice_id: v });
  expect(await one("SELECT finish_voice_purge($1,$2) AS r", [a.org, v])).toBe(
    true,
  );
  expect(await voice(v)).toMatchObject({
    status: "EXPIRED",
    name: "Stock 0",
    preview_key: null,
  });
  expect((await voice(v)).purged_at).not.toBeNull();
  expect(
    await one("SELECT claim_voice_purge($1,$2) AS r", [a.org, v]),
  ).toBeNull();
});

it("drops a pending keep-alive when the voice is trashed or expires", async () => {
  const a = await account();
  await stock(a, 2);
  const [v1, v2] = (
    await owner.query<{ id: string }>(
      "SELECT id FROM voices WHERE org_id=$1 ORDER BY ordinal",
      [a.org],
    )
  ).rows.map((r) => r.id);
  for (const v of [v1, v2]) {
    await one("SELECT record_voice_expiry($1,$2,$3) AS r", [
      a.org,
      v,
      daysFromNow(10),
    ]);
    expect(
      await one("SELECT notify_voice_expiry($1,$2) AS r", [a.org, v]),
    ).toBe(true);
    expect(await one("SELECT keep_voice($1,$2) AS r", [a.org, v])).toBe(true);
  }
  expect(await one("SELECT trash_voice($1,$2) AS r", [a.org, v1])).toBe(true);
  expect(await voice(v1)).toMatchObject({
    status: "TRASHED",
    keepalive_requested_at: null,
  });
  expect(
    await one("SELECT claim_voice_keepalive($1,$2,60) AS r", [a.org, v1]),
  ).toBeNull();
  await one("SELECT record_voice_expiry($1,$2,$3) AS r", [
    a.org,
    v2,
    daysFromNow(-1),
  ]);
  expect(
    await one("SELECT claim_voice_keepalive($1,$2,60) AS r", [a.org, v2]),
  ).toBeNull(); // too late to keep alive
  expect(await one("SELECT expire_voice($1,$2) AS r", [a.org, v2])).toBe(true);
  expect(await voice(v2)).toMatchObject({
    status: "EXPIRED",
    keepalive_requested_at: null,
    keepalive_lease_until: null,
  });
  // The row itself refuses a keep-alive on a voice that is not ACTIVE.
  expect(
    await failure(
      owner.query(
        "UPDATE voices SET keepalive_requested_at=now(), expiry_notified_at=now() WHERE id=$1",
        [v1],
      ),
    ),
  ).toMatchObject({ code: "23514", constraint: "voices_keepalive_ck" });
});

// ---- GLOBAL voices -------------------------------------------------------------

/** A platform admin: an account with an active platform_admins row. */
async function platformAdmin() {
  const a = await account();
  await owner.query("INSERT INTO platform_admins(user_id) VALUES ($1)", [
    a.user,
  ]);
  return a.user;
}

function importGlobal(
  actor: string,
  providerVoiceId = "voice_g" + randomBytes(6).toString("hex"),
  {
    expiresInDays = 300,
    preview = false,
  }: { expiresInDays?: number; preview?: boolean } = {},
) {
  return one<string>(
    "SELECT import_global_voice($1,'gemini',$2,$3,'Ember 2',$4,'female','en-US',$5,$6,$7,$8,$9) AS r",
    [
      actor,
      providerVoiceId,
      "models/" + model,
      input.description,
      daysFromNow(expiresInDays),
      preview ? `global/voices/${providerVoiceId}/sample.wav` : null,
      preview ? 1_207_760 : null,
      preview ? sha : null,
      preview ? 25_000 : null,
    ],
  );
}

it("imports GLOBAL voices as a platform admin only, idempotently", async () => {
  const admin = await platformAdmin();
  const stranger = await account();
  const id = "voice_g" + randomBytes(6).toString("hex");
  await expect(importGlobal(stranger.user, id)).rejects.toThrow(
    /active platform administrator required/,
  );
  const g = await importGlobal(admin, id, { preview: true });
  expect(await voice(g)).toMatchObject({
    scope: "GLOBAL",
    org_id: null,
    created_by: admin,
    job_id: null,
    attempt_id: null,
    ordinal: null,
    project_id: null,
    candidate_until: null,
    status: "ACTIVE",
    provider: "gemini",
    provider_voice_id: id,
    model,
    name: "Ember 2",
    preview_key: `global/voices/${id}/sample.wav`,
    preview_bytes: "1207760",
  });
  const stored = (await voice(g)).provider_expires_at as Date;
  expectDays(stored, new Date(), 300);
  // A repeat returns the same voice and records only a later expire_time.
  expect(await importGlobal(admin, id, { expiresInDays: 200 })).toBe(g);
  expect((await voice(g)).provider_expires_at).toEqual(stored);
  expect(await importGlobal(admin, id, { expiresInDays: 365 })).toBe(g);
  expectDays((await voice(g)).provider_expires_at, new Date(), 365);
  expect((await voice(g)).preview_key).toBe(`global/voices/${id}/sample.wav`);
  const audit = await owner.query(
    "SELECT actor_user_id, action FROM admin_audit WHERE target_type='voice' AND target_id=$1",
    [g],
  );
  expect(audit.rows).toEqual([
    { actor_user_id: admin, action: "GLOBAL_VOICE_IMPORT" },
  ]);
  // An inactive admin, a bad preview key, a past expiry and an org's own
  // provider voice are all refused.
  await owner.query(
    "UPDATE platform_admins SET is_active=false WHERE user_id=$1",
    [admin],
  );
  await expect(importGlobal(admin)).rejects.toThrow(/administrator required/);
  await owner.query(
    "UPDATE platform_admins SET is_active=true WHERE user_id=$1",
    [admin],
  );
  await expect(
    one(
      "SELECT import_global_voice($1,'gemini','voice_gkey',$2,'Bad key',$3,NULL,'en-US',$4,'org/x/sample.wav',100,$5,10) AS r",
      [admin, model, input.description, daysFromNow(10), sha],
    ),
  ).rejects.toThrow(/preview key/);
  await expect(
    importGlobal(admin, undefined, { expiresInDays: -1 }),
  ).rejects.toThrow(/invalid provider voice/);
  const a = await account();
  await stock(a, 1);
  const own = (
    await owner.query<{ provider_voice_id: string }>(
      "SELECT provider_voice_id FROM voices WHERE org_id=$1",
      [a.org],
    )
  ).rows[0].provider_voice_id;
  await expect(importGlobal(admin, own)).rejects.toThrow(/cannot be imported/);
});

it("imports a GLOBAL voice with no description, gender or language, or a short or long description", async () => {
  const admin = await platformAdmin();
  const bare = (description: string | null, language: string | null) => {
    const id = "voice_g" + randomBytes(6).toString("hex");
    return one<string>(
      "SELECT import_global_voice($1,'gemini',$2,$3,'Studio',$4,NULL,$5,$6,NULL,NULL,NULL,NULL) AS r",
      [admin, id, model, description, language, daysFromNow(300)],
    );
  };
  const none = await bare(null, null);
  expect(await voice(none)).toMatchObject({
    scope: "GLOBAL",
    status: "ACTIVE",
    description: null,
    gender: null,
    language_code: null,
  });
  // Blank text is stored as NULL.
  const blank = await bare("   ", "  ");
  expect(await voice(blank)).toMatchObject({
    description: null,
    language_code: null,
  });
  const short = await bare("Too short.", "en-US");
  expect((await voice(short)).description).toBe("Too short.");
  const long = await bare("x".repeat(4000), null);
  expect((await voice(long)).description).toHaveLength(4000);
  expect(await failure(bare("x".repeat(4001), null))).toMatchObject({
    code: "23514",
    constraint: "voices_text_ck",
  });
  expect(await failure(bare("Too short.", "English"))).toMatchObject({
    code: "23514",
    constraint: "voices_language_code_check",
  });
  // A GLOBAL voice without text is usable by every org and can be renamed.
  const a = await account();
  expect(
    await one("SELECT find_usable_voice($1,'gemini',$2) AS r", [
      a.org,
      (await voice(none)).provider_voice_id,
    ]),
  ).toMatchObject({ language_code: null });
  expect(
    await one("SELECT rename_global_voice($1,$2,'Renamed') AS r", [
      admin,
      none,
    ]),
  ).toBe(true);
});

it("keeps the 20-1000 character description and the language required for ORG voices", async () => {
  const a = await account();
  const made = async (change: object) => {
    const job = await admit(a, 1, { input: { ...input, ...change } });
    const b = await begin(job);
    expect(await beginCall(job, b, 0)).toBe("submit");
    expect(
      await recordCall(job, b, 0, "succeeded", {
        ref: `voice_${randomBytes(6).toString("hex")}`,
        tokens: [usage.input, usage.output, usage.thought],
      }),
    ).toBe("recorded");
    return failure(recordVoice(a, job, b, 0));
  };
  expect(await made({ description: "Too short." })).toMatchObject({
    code: "23514",
    constraint: "voices_text_ck",
  });
  expect(await made({ language_code: undefined })).toMatchObject({
    code: "23514",
    constraint: "voices_language_code_check",
  });
});

it("leases the orphan-voice scan once per provider and lease", async () => {
  const claim = (provider: string, seconds = 3600) =>
    one<boolean>("SELECT claim_voice_orphan_scan($1,$2) AS r", [
      provider,
      seconds,
    ]);
  await owner.query("DELETE FROM voice_orphan_scans");
  expect(await claim("gemini")).toBe(true);
  expect(await claim("gemini")).toBe(false);
  expect(await claim("mock")).toBe(true);
  // The lease runs out: the next claim takes a new one.
  await owner.query(
    "UPDATE voice_orphan_scans SET lease_until=now() - interval '1 second' WHERE provider='gemini'",
  );
  expect(await claim("gemini")).toBe(true);
  expect(await claim("gemini")).toBe(false);
  for (const [provider, seconds] of [
    ["openai", 3600],
    ["gemini", 59],
    ["gemini", 86_401],
  ] as const)
    await expect(claim(provider, seconds), provider + seconds).rejects.toThrow(
      /invalid orphan scan lease/,
    );
  // The runtime role reads and writes the lease only through the function.
  expect(
    await failure(runtime.query("SELECT * FROM voice_orphan_scans")),
  ).toMatchObject({ code: "42501" });
});

it("lets every organization use a GLOBAL voice but not manage it", async () => {
  const admin = await platformAdmin();
  const id = "voice_g" + randomBytes(6).toString("hex");
  const g = await importGlobal(admin, id);
  const a = await account();
  const b = await account();
  await stock(b, 1);
  const own = (
    await owner.query("SELECT * FROM voices WHERE org_id=$1", [b.org])
  ).rows[0];
  const find = (org: string, providerVoiceId: string) =>
    one<Record<string, string> | null>(
      "SELECT find_usable_voice($1,'gemini',$2) AS r",
      [org, providerVoiceId],
    );
  for (const org of [a.org, b.org])
    expect(await find(org, id)).toEqual({
      voice_id: g,
      scope: "GLOBAL",
      provider: "gemini",
      provider_voice_id: id,
      model,
      language_code: "en-US",
    });
  expect(
    await one("SELECT find_usable_voice($1,'mock',$2) AS r", [a.org, id]),
  ).toBeNull();
  // An org's own voice stays private.
  expect(await find(b.org, own.provider_voice_id)).toMatchObject({
    voice_id: own.id,
    scope: "ORG",
  });
  expect(await find(a.org, own.provider_voice_id)).toBeNull();
  expect(
    await one("SELECT record_voice_use($1,$2) AS r", [a.org, own.id]),
  ).toBe(false);
  // Use and expiry are recorded for any org.
  expect(await one("SELECT record_voice_use($1,$2) AS r", [a.org, g])).toBe(
    true,
  );
  expect(await one("SELECT record_voice_use(NULL,$1) AS r", [g])).toBe(false);
  expect((await voice(g)).last_used_at).not.toBeNull();
  expect(
    await one("SELECT record_voice_expiry($1,$2,$3) AS r", [
      b.org,
      g,
      daysFromNow(365),
    ]),
  ).toBe(true);
  expectDays((await voice(g)).provider_expires_at, new Date(), 365);
  // The org-facing functions never reach a GLOBAL voice.
  for (const sql of [
    "SELECT pick_voice($1,$2) AS r",
    "SELECT trash_voice($1,$2) AS r",
    "SELECT restore_voice($1,$2) AS r",
    "SELECT keep_voice($1,$2) AS r",
    "SELECT finish_voice_purge($1,$2) AS r",
    "SELECT expire_voice($1,$2) AS r",
    "SELECT notify_voice_expiry($1,$2) AS r",
  ]) {
    expect(await one(sql, [a.org, g]), sql).toBe(false);
    if (!/finish|expire_voice|notify/.test(sql))
      expect(await one(sql, [null, g]), sql).toBe(false);
  }
  expect(
    await one("SELECT rename_voice($1,$2,'Mine now') AS r", [a.org, g]),
  ).toBe(false);
  expect(
    await one("SELECT claim_voice_purge($1,$2) AS r", [a.org, g]),
  ).toBeNull();
  expect(await voice(g)).toMatchObject({ status: "ACTIVE", name: "Ember 2" });
  // An inactive org finds nothing.
  await owner.query("UPDATE organizations SET is_active=false WHERE id=$1", [
    a.org,
  ]);
  expect(await find(a.org, id)).toBeNull();
});

it("lets platform admins trash, restore, rename and purge a GLOBAL voice", async () => {
  const admin = await platformAdmin();
  const stranger = await account();
  const id = "voice_g" + randomBytes(6).toString("hex");
  const g = await importGlobal(admin, id);
  const as = (actor: string, fn: string, extra: unknown[] = []) =>
    one<boolean>(
      `SELECT ${fn}($1,$2${extra.map((_, i) => ",$" + (i + 3)).join("")}) AS r`,
      [actor, g, ...extra],
    );
  for (const fn of [
    "trash_global_voice",
    "restore_global_voice",
    "purge_global_voice",
    "keep_global_voice",
  ])
    await expect(as(stranger.user, fn)).rejects.toThrow(
      /administrator required/,
    );
  await expect(
    as(stranger.user, "rename_global_voice", ["Other"]),
  ).rejects.toThrow(/administrator required/);
  expect(await as(admin, "rename_global_voice", ["Ember Prime"])).toBe(true);
  await expect(
    as(admin, "rename_global_voice", ["x".repeat(61)]),
  ).rejects.toThrow(/invalid voice name/);
  expect(await as(admin, "restore_global_voice")).toBe(false); // not trashed
  expect(await as(admin, "purge_global_voice")).toBe(false); // trash first
  expect(await as(admin, "trash_global_voice")).toBe(true);
  const trashed = await voice(g);
  expect(trashed).toMatchObject({ status: "TRASHED", name: "Ember Prime" });
  expectDays(trashed.purge_after, trashed.trashed_at, 15);
  const org = await account();
  expect(
    await one("SELECT find_usable_voice($1,'gemini',$2) AS r", [org.org, id]),
  ).toBeNull();
  expect(await one("SELECT record_voice_use($1,$2) AS r", [org.org, g])).toBe(
    false,
  );
  expect(await as(admin, "rename_global_voice", ["Other"])).toBe(false);
  expect(await as(admin, "restore_global_voice")).toBe(true);
  expect(await voice(g)).toMatchObject({
    status: "ACTIVE",
    trashed_at: null,
    purge_after: null,
  });
  expect(await as(admin, "trash_global_voice")).toBe(true);
  expect(await one("SELECT claim_voice_purge(NULL,$1) AS r", [g])).toBeNull(); // not due
  expect(await as(admin, "purge_global_voice")).toBe(true);
  expect(await as(admin, "restore_global_voice")).toBe(false);
  expect(
    await one("SELECT claim_voice_purge($1,$2) AS r", [org.org, g]),
  ).toBeNull();
  expect(await one("SELECT claim_voice_purge(NULL,$1) AS r", [g])).toEqual({
    voice_id: g,
    org_id: null,
    provider: "gemini",
    provider_voice_id: id,
    preview_key: null,
  });
  expect(await one("SELECT finish_voice_purge(NULL,$1) AS r", [g])).toBe(true);
  expect(await voice(g)).toMatchObject({ status: "DELETED", name: null });
  await expect(importGlobal(admin, id)).rejects.toThrow(/cannot be imported/);
  const audit = await owner.query(
    "SELECT action, details FROM admin_audit WHERE target_type='voice' AND target_id=$1 ORDER BY id",
    [g],
  );
  expect(audit.rows.map((r) => r.action)).toEqual([
    "GLOBAL_VOICE_IMPORT",
    "GLOBAL_VOICE_RENAME",
    "GLOBAL_VOICE_TRASH",
    "GLOBAL_VOICE_RESTORE",
    "GLOBAL_VOICE_TRASH",
    "GLOBAL_VOICE_PURGE",
  ]);
  expect(audit.rows[1].details).toEqual({ from: "Ember 2", to: "Ember Prime" });
});

it("runs the expiry flow for a GLOBAL voice with the admins", async () => {
  const admin = await platformAdmin();
  const g = await importGlobal(admin, undefined, { expiresInDays: 59 });
  const org = await account();
  expect(
    await one("SELECT notify_voice_expiry($1,$2) AS r", [org.org, g]),
  ).toBe(false);
  expect(await one("SELECT notify_voice_expiry(NULL,$1) AS r", [g])).toBe(true);
  expect(await one("SELECT keep_voice($1,$2) AS r", [org.org, g])).toBe(false);
  expect(await one("SELECT keep_global_voice($1,$2) AS r", [admin, g])).toBe(
    true,
  );
  expect(await one("SELECT keep_global_voice($1,$2) AS r", [admin, g])).toBe(
    true,
  ); // idempotent, audited once
  expect(
    await one("SELECT claim_voice_keepalive($1,$2,60) AS r", [org.org, g]),
  ).toBeNull();
  expect(
    await one("SELECT claim_voice_keepalive(NULL,$1,60) AS r", [g]),
  ).toMatchObject({ voice_id: g, org_id: null, scope: "GLOBAL" });
  expect(
    await one("SELECT record_voice_expiry(NULL,$1,$2) AS r", [
      g,
      daysFromNow(365),
    ]),
  ).toBe(true);
  expect(await voice(g)).toMatchObject({
    expiry_notified_at: null,
    keepalive_requested_at: null,
  });
  await one("SELECT record_voice_expiry(NULL,$1,$2) AS r", [
    g,
    daysFromNow(-1),
  ]);
  expect(await one("SELECT expire_voice(NULL,$1) AS r", [g])).toBe(true);
  expect((await voice(g)).status).toBe("EXPIRED");
  expect(
    (
      await owner.query(
        "SELECT count(*)::int AS n FROM admin_audit WHERE action='GLOBAL_VOICE_KEEP' AND target_id=$1",
        [g],
      )
    ).rows[0].n,
  ).toBe(1);
});

it("counts GLOBAL voices toward the provider slots but no org's 50", async () => {
  const admin = await platformAdmin();
  const a = await account();
  await stock(a, 48);
  await importGlobal(admin);
  await importGlobal(admin);
  const capacity = (items: number) =>
    one<string | null>("SELECT check_voice_capacity($1,'gemini',$2) AS r", [
      a.org,
      items,
    ]);
  expect(await capacity(2)).toBeNull(); // 48 own + 2: GLOBAL voices excluded
  expect(await capacity(3)).toBe("ORG_VOICE_LIMIT");
  const stored = Number(
    (
      await owner.query(`
      SELECT (SELECT count(*) FROM voices WHERE provider='gemini' AND (status IN
          ('CANDIDATE','ACTIVE','TRASHED','PURGE_PENDING') OR (status='EXPIRED' AND purged_at IS NULL)))
        + (SELECT count(*) FROM job_calls c WHERE c.state IN ('PLANNED','SUBMITTED','UNKNOWN')
          OR (c.state='SUCCEEDED' AND NOT EXISTS (SELECT 1 FROM job_outputs o
            WHERE o.attempt_id=c.attempt_id AND o.ordinal=c.ordinal)))
        + (SELECT coalesce(sum((billing_details->>'items')::int),0) FROM jobs WHERE service='voice_design'
          AND status='ACCEPTED' AND current_attempt_id IS NULL AND billing_details->>'schema_version'='3') AS n`)
    ).rows[0].n,
  );
  const fresh = await account();
  const freshCapacity = (items: number) =>
    one<string | null>("SELECT check_voice_capacity($1,'gemini',$2) AS r", [
      fresh.org,
      items,
    ]);
  const setSlots = async (slots: number) => {
    slotsVersion += 1;
    await owner.query(
      `INSERT INTO pricing_rule_ledger(pricing_rule_id,version,credits_per_unit,provider_cost_micro_usd_per_unit,
         estimation_policy,created_at) VALUES ($1,$2,$3,0,$4,now() - interval '1 second')`,
      [
        voiceRule,
        slotsVersion,
        price,
        { max_items: 3, voice_provider_slots: slots },
      ],
    );
  };
  await setSlots(stored + 1);
  try {
    expect(await freshCapacity(1)).toBeNull();
    await importGlobal(admin); // one more GLOBAL voice fills the last slot
    expect(await freshCapacity(1)).toBe("PROVIDER_VOICE_LIMIT");
  } finally {
    await setSlots(200);
  }
});

it("guards the scope of a voice row", async () => {
  const admin = await platformAdmin();
  const g = await importGlobal(admin);
  const a = await account();
  await stock(a, 1);
  const own = (
    await owner.query("SELECT * FROM voices WHERE org_id=$1", [a.org])
  ).rows[0];
  for (const change of [
    "scope='ORG'",
    `org_id='${a.org}'`,
    `created_by='${a.user}'`,
    "base_voice='Kore'",
  ])
    expect(
      await failure(
        owner.query(`UPDATE voices SET ${change} WHERE id=$1`, [g]),
      ),
      change,
    ).toBeDefined();
  expect(
    await failure(
      owner.query("UPDATE voices SET scope='GLOBAL' WHERE id=$1", [own.id]),
    ),
  ).toBeDefined();
  const insert = (columns: string, values: string) =>
    failure(
      owner.query(
        `INSERT INTO voices(provider,provider_voice_id,model,name,description,language_code,provider_expires_at,${columns})
         VALUES ('gemini',$1,$2,'Bad',$3,'en-US',now() + interval '1 year',${values})`,
        [
          "voice_bad" + randomBytes(4).toString("hex"),
          model,
          input.description,
        ],
      ),
    );
  // GLOBAL with an org, GLOBAL as a candidate, ORG without provenance.
  for (const [columns, values] of [
    [
      "scope,org_id,created_by,status",
      `'GLOBAL','${a.org}','${admin}','ACTIVE'`,
    ],
    ["scope,created_by,status", `'GLOBAL','${admin}','CANDIDATE'`],
    ["scope,org_id,status", `'ORG','${a.org}','ACTIVE'`],
    ["scope,status", `'GLOBAL','ACTIVE'`],
  ])
    expect(await insert(columns, values), columns + values).toMatchObject({
      code: "23514",
    });
  expect(
    await insert(
      "scope,created_by,status,preview_key,preview_bytes,preview_sha256,preview_duration_ms",
      `'GLOBAL','${admin}','ACTIVE','org/elsewhere.wav',100,'${sha}',10`,
    ),
  ).toMatchObject({ code: "23514", constraint: "voices_scope_ck" });
});

// ---- base_voice ---------------------------------------------------------------

it("records an optional base voice: a prebuilt name or a usable stored voice", async () => {
  const admin = await platformAdmin();
  const globalId = "voice_g" + randomBytes(6).toString("hex");
  const g = await importGlobal(admin, globalId);
  const a = await account(100_000n);
  // An ACTIVE voice of the org's own, with a voice_... id.
  const made = await finishedJob(a, 1);
  expect(await settle(made.job, made.b)).toBe("settled");
  expect(
    await one("SELECT pick_voice($1,$2) AS r", [a.org, made.voices[0]]),
  ).toBe(true);
  const ownId = (await voice(made.voices[0])).provider_voice_id as string;
  const designed = async (base: string) => {
    const job = await admit(a, 1, { input: { ...input, base_voice: base } });
    const b = await begin(job);
    const v = await create(a, job, b, 0);
    expect(await settle(job, b)).toBe("settled");
    return voice(v);
  };
  for (const base of ["Kore", globalId, ownId])
    expect(await designed(base), base).toMatchObject({
      base_voice: base,
      created_by: a.user,
      scope: "ORG",
    });
  expect((await voice(made.voices[0])).base_voice).toBeNull();
  // Using a stored voice as a base extends its expiry at Google: recorded
  // through record_voice_expiry, for the org's own and for GLOBAL voices.
  for (const v of [g, made.voices[0]])
    expect(
      await one("SELECT record_voice_expiry($1,$2,$3) AS r", [
        a.org,
        v,
        daysFromNow(365),
      ]),
    ).toBe(true);

  // Refused before any call, with the hold released: another org's voice, a
  // trashed one, an unknown id and a malformed name.
  const other = await account();
  await stock(other, 1, { status: "ACTIVE" });
  const otherMade = await finishedJob(other, 1);
  expect(await settle(otherMade.job, otherMade.b)).toBe("settled");
  expect(
    await one("SELECT pick_voice($1,$2) AS r", [
      other.org,
      otherMade.voices[0],
    ]),
  ).toBe(true);
  const foreign = (await voice(otherMade.voices[0])).provider_voice_id;
  expect(
    await one("SELECT trash_voice($1,$2) AS r", [a.org, made.voices[0]]),
  ).toBe(true);
  for (const base of [foreign, ownId, "voice_unknown", "kore", "Kore Two"]) {
    const job = await admit(a, 1, { input: { ...input, base_voice: base } });
    expect(
      await one("SELECT begin_item_job($1,300,1000000) AS r", [job]),
      base,
    ).toBeNull();
    expect((await money(a, job)).job, base).toMatchObject({
      status: "FAILED",
      internal_error_code: "BASE_VOICE_UNAVAILABLE",
    });
  }
  await expectItemBudgetConsistent();
});

it("checks voice capacity: 50 per org and the provider slots, under one lock", async () => {
  const capacity = (org: string, items: number) =>
    one<string | null>("SELECT check_voice_capacity($1,'gemini',$2) AS r", [
      org,
      items,
    ]);
  const a = await account();
  await stock(a, 40);
  await stock(a, 3, { status: "TRASHED" });
  await stock(a, 4, { status: "DELETED" }); // gone: not counted
  await stock(a, 1, { status: "EXPIRED" }); // not yet purged: counted
  expect(await capacity(a.org, 3)).toBeNull(); // 44 + 3 = 47
  // In-flight work counts: an accepted job's items and planned calls.
  await admit(a, 3);
  const running = await admit(a, 3);
  await begin(running);
  expect(await capacity(a.org, 1)).toBe("ORG_VOICE_LIMIT"); // 44 + 6 + 1
  expect(
    await one("SELECT check_voice_capacity($1,'mock',1) AS r", [a.org]),
  ).toBe("ORG_VOICE_LIMIT");

  // Provider slots come from the latest voice_design price for the provider.
  const stored = Number(
    (
      await owner.query(`
      SELECT (SELECT count(*) FROM voices WHERE provider='gemini' AND (status IN
          ('CANDIDATE','ACTIVE','TRASHED','PURGE_PENDING') OR (status='EXPIRED' AND purged_at IS NULL)))
        + (SELECT count(*) FROM job_calls c WHERE c.state IN ('PLANNED','SUBMITTED','UNKNOWN')
          OR (c.state='SUCCEEDED' AND NOT EXISTS (SELECT 1 FROM job_outputs o
            WHERE o.attempt_id=c.attempt_id AND o.ordinal=c.ordinal)))
        + (SELECT coalesce(sum((billing_details->>'items')::int),0) FROM jobs WHERE service='voice_design'
          AND status='ACCEPTED' AND current_attempt_id IS NULL AND billing_details->>'schema_version'='3') AS n`)
    ).rows[0].n,
  );
  const fresh = await account();
  const setSlots = async (slots: number) => {
    slotsVersion += 1;
    await owner.query(
      `INSERT INTO pricing_rule_ledger(pricing_rule_id,version,credits_per_unit,provider_cost_micro_usd_per_unit,
         estimation_policy,created_at) VALUES ($1,$2,$3,0,$4,now() - interval '1 second')`,
      [
        voiceRule,
        slotsVersion,
        price,
        { max_items: 3, voice_provider_slots: slots },
      ],
    );
  };
  await setSlots(stored + 2);
  try {
    expect(await capacity(fresh.org, 2)).toBeNull();
    expect(await capacity(fresh.org, 3)).toBe("PROVIDER_VOICE_LIMIT");
  } finally {
    await setSlots(200);
  }
  await expect(capacity(fresh.org, 0)).rejects.toThrow(/capacity/);

  // The advisory lock is held until the caller's transaction ends.
  const first = await runtime.connect();
  const second = await runtime.connect();
  try {
    await first.query("BEGIN");
    await first.query("SELECT check_voice_capacity($1,'gemini',1)", [
      fresh.org,
    ]);
    const waiting = second.query(
      "SELECT check_voice_capacity($1,'gemini',1) AS r",
      [fresh.org],
    );
    await waitForLock("check_voice_capacity", "advisory");
    await first.query("COMMIT");
    expect((await waiting).rows[0].r).toBeNull();
  } finally {
    first.release();
    second.release();
  }
});

it("guards voice rows, job calls and outputs", async () => {
  const a = await account();
  await stock(a, 1);
  const v = (await owner.query("SELECT * FROM voices WHERE org_id=$1", [a.org]))
    .rows[0];
  for (const change of [
    "status='DELETED'",
    "provider_voice_id='other'",
    "preview_key='org/elsewhere.wav'",
    "description='A different description of this voice.'",
  ])
    expect(
      await failure(
        owner.query(`UPDATE voices SET ${change} WHERE id=$1`, [v.id]),
      ),
    ).toBeDefined();
  expect(
    await failure(owner.query("DELETE FROM voices WHERE id=$1", [v.id])),
  ).toBeDefined();
  expect(
    await failure(
      owner.query("UPDATE job_outputs SET kind='voice' WHERE voice_id=$1", [
        v.id,
      ]),
    ),
  ).toBeDefined();
  expect(
    await failure(
      owner.query(
        "UPDATE job_calls SET state='FAILED', error_code='X_Y' WHERE attempt_id=$1",
        [v.attempt_id],
      ),
    ),
  ).toBeDefined();
  expect(
    await failure(
      owner.query("DELETE FROM job_calls WHERE attempt_id=$1", [v.attempt_id]),
    ),
  ).toBeDefined();
});

// ---- Grants -------------------------------------------------------------------

it("lets the runtime execute the entry points but not write the tables", async () => {
  const entry = [
    "claim_item_dispatch(uuid,integer)",
    "record_item_dispatch(uuid,timestamptz)",
    "begin_item_job(uuid,integer,bigint)",
    "begin_item_call(uuid,uuid,uuid,integer,integer)",
    "record_item_call(uuid,uuid,uuid,integer,text,text,integer,integer,integer,text)",
    "record_item_voice(uuid,uuid,uuid,integer,text,timestamptz,text,bigint,text,integer)",
    "settle_item_job(uuid,uuid,uuid)",
    "claim_item_reconciliation(uuid,integer)",
    "recover_item_job(uuid,integer)",
    "resolve_item_dead_letter(uuid)",
    "check_voice_capacity(uuid,text,integer)",
    "pick_voice(uuid,uuid)",
    "resolve_voice_candidates(uuid,uuid)",
    "trash_voice(uuid,uuid)",
    "restore_voice(uuid,uuid)",
    "rename_voice(uuid,uuid,text)",
    "record_voice_use(uuid,uuid)",
    "record_voice_expiry(uuid,uuid,timestamptz)",
    "claim_voice_purge(uuid,uuid)",
    "finish_voice_purge(uuid,uuid)",
    "notify_voice_expiry(uuid,uuid)",
    "keep_voice(uuid,uuid)",
    "expire_voice(uuid,uuid)",
  ];
  const internal = [
    "guard_active_jobs_per_org()",
    "guard_job_calls()",
    "guard_voices()",
    "lock_item_job(uuid)",
    "item_owns_job(jobs,uuid,uuid)",
    "release_item_call_hold(uuid,date,bigint,bigint)",
    "cancel_item_calls(job_attempts)",
    "close_item_job(jobs,job_attempts,text)",
    "lock_org_voice(uuid,uuid)",
  ];
  const { rows } = await owner.query(
    `SELECT s AS signature, p.prosecdef AS definer, p.proconfig AS config,
       has_function_privilege('film_runtime', p.oid, 'EXECUTE') AS runtime,
       EXISTS (SELECT 1 FROM aclexplode(p.proacl) e WHERE e.grantee = 0) AS public
     FROM unnest($1::text[]) s JOIN pg_proc p ON p.oid = s::regprocedure`,
    [[...entry, ...internal]],
  );
  expect(rows).toHaveLength(entry.length + internal.length);
  const by = new Map(rows.map((r) => [r.signature as string, r]));
  for (const signature of entry)
    expect(by.get(signature), signature).toMatchObject({
      definer: true,
      config: ["search_path=pg_catalog, pg_temp"],
      runtime: true,
      public: false,
    });
  for (const signature of internal)
    expect(by.get(signature), signature).toMatchObject({
      runtime: false,
      public: false,
    });
  // The four guarded functions keep their privileges.
  const guarded = await owner.query(
    `SELECT p.oid::regprocedure::text AS signature, has_function_privilege('film_runtime', p.oid, 'EXECUTE') AS runtime
     FROM pg_proc p WHERE p.oid = ANY($1::regprocedure[]) ORDER BY 1`,
    [
      [
        "claim_mock_dispatch(uuid,uuid,integer)",
        "expire_mock_admission(uuid,uuid)",
        "lock_mock_execution_job(uuid)",
        "lock_dialogue_job(uuid)",
      ],
    ],
  );
  expect(guarded.rows.map((r) => r.runtime)).toEqual([
    true,
    true,
    false,
    false,
  ]);

  const tables = await owner.query(`
    SELECT t, p, has_table_privilege('film_runtime', t, p) AS allowed
    FROM unnest(ARRAY['voices','job_calls','job_outputs','services']) t,
         unnest(ARRAY['INSERT','UPDATE','DELETE']) p`);
  expect(tables.rows.filter((r) => r.allowed)).toEqual([]);
  expect(
    (
      await owner.query(
        "SELECT has_table_privilege('film_runtime','job_outputs','SELECT') AS o, has_table_privilege('film_runtime','services','SELECT') AS s",
      )
    ).rows[0],
  ).toEqual({ o: false, s: true });

  const a = await account();
  await stock(a, 1);
  expect(
    (
      await runtime.query(
        "SELECT name, status, provider_voice_id FROM voices WHERE org_id=$1",
        [a.org],
      )
    ).rowCount,
  ).toBe(1);
  for (const sql of [
    "UPDATE voices SET name='x' WHERE org_id=$1",
    "DELETE FROM voices WHERE org_id=$1",
    "SELECT * FROM job_outputs WHERE job_id=$1",
    "UPDATE job_calls SET state='FAILED' WHERE job_id=$1",
    "SELECT * FROM lock_item_job($1)",
  ])
    expect((await failure(runtime.query(sql, [a.org])))?.code, sql).toBe(
      "42501",
    );
});

it("grants the runtime the GLOBAL, lookup and keep-alive entry points only", async () => {
  const entry = [
    "find_usable_voice(uuid,text,text)",
    "claim_voice_keepalive(uuid,uuid,integer)",
    "import_global_voice(uuid,text,text,text,text,text,text,text,timestamptz,text,bigint,text,integer)",
    "trash_global_voice(uuid,uuid)",
    "restore_global_voice(uuid,uuid)",
    "rename_global_voice(uuid,uuid,text)",
    "purge_global_voice(uuid,uuid)",
    "keep_global_voice(uuid,uuid)",
  ];
  const internal = [
    "lock_voice(uuid,uuid,boolean)",
    "require_platform_admin(uuid)",
  ];
  const { rows } = await owner.query(
    `SELECT s AS signature, p.prosecdef AS definer, p.proconfig AS config,
       has_function_privilege('film_runtime', p.oid, 'EXECUTE') AS runtime,
       EXISTS (SELECT 1 FROM aclexplode(p.proacl) e WHERE e.grantee = 0) AS public
     FROM unnest($1::text[]) s JOIN pg_proc p ON p.oid = s::regprocedure`,
    [[...entry, ...internal]],
  );
  expect(rows).toHaveLength(entry.length + internal.length);
  const by = new Map(rows.map((r) => [r.signature as string, r]));
  for (const signature of entry)
    expect(by.get(signature), signature).toMatchObject({
      definer: true,
      config: ["search_path=pg_catalog, pg_temp"],
      runtime: true,
      public: false,
    });
  for (const signature of internal)
    expect(by.get(signature), signature).toMatchObject({
      runtime: false,
      public: false,
    });
  const admin = await platformAdmin();
  const g = await importGlobal(admin);
  expect(
    (
      await runtime.query(
        `SELECT scope, org_id, created_by, base_voice, keepalive_requested_at, keepalive_lease_until
         FROM voices WHERE id=$1`,
        [g],
      )
    ).rows,
  ).toEqual([
    {
      scope: "GLOBAL",
      org_id: null,
      created_by: admin,
      base_voice: null,
      keepalive_requested_at: null,
      keepalive_lease_until: null,
    },
  ]);
  for (const sql of [
    "SELECT * FROM lock_voice(NULL,$1,false)",
    "SELECT require_platform_admin($1)",
    "UPDATE voices SET scope='GLOBAL' WHERE id=$1",
  ])
    expect((await failure(runtime.query(sql, [g])))?.code, sql).toBe("42501");
});
