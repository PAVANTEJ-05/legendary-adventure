// Migration 0024 (SFX and Music, docs/plans/phase-8-sfx-music.md), database
// level. A throwaway database is migrated with the runtime grants, then priced
// with scripts/sfx-music-pricing.sql. The runtime role (film_runtime) drives
// every function the Worker and API call; the owner role only builds fixtures
// and moves clocks.
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import type { Pool } from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { grantLocalRuntime } from "../../scripts/local-runtime-grants.js";
import { disposablePool } from "../../scripts/local-target.js";
import { createPool, transaction } from "../../src/database/client.js";
import { checkWorkspaceInvariants } from "../../src/modules/jobs/verified-purge.js";

const database = "sfx_music_test_" + randomBytes(8).toString("hex");
const model = "bytedance-seed/seed-audio-1-5";
const exposure = 960_000n; // 6 min x 160 000 micro-USD
const holds = { sfx: 30_000, bgm: 45_000 } as const;
const reserved = { sfx: 1100n, bgm: 1650n } as const; // ceil(ms x 2200 / 60 000)
const sha = "b".repeat(64);

let marker: Pool;
let owner: Pool;
let runtime: Pool;
let created = false;
let pricingSql: string;
const rules: Record<string, string> = {};

type Account = { org: string; user: string };
type Begun = { attempt_id: string; token: string };
type Service = keyof typeof holds;

/** The operator script, with psql's :'openrouter_budget_usd' filled in. */
const priced = (usd: string) =>
  pricingSql.replace(":'openrouter_budget_usd'", `'${usd}'`);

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
  pricingSql = await readFile(
    fileURLToPath(
      new URL("../../scripts/sfx-music-pricing.sql", import.meta.url),
    ),
    "utf8",
  );
  // The shared platform cap, which OpenRouter jobs must never touch.
  await owner.query(
    `INSERT INTO platform_budgets(month,limit_micro_usd)
     VALUES (date_trunc('month', clock_timestamp() AT TIME ZONE 'UTC')::date, 1000000000)`,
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

async function account(credits = 10_000n): Promise<Account> {
  const org = randomUUID();
  const user = randomUUID();
  await transaction(owner, async (db) => {
    await db.query(
      "INSERT INTO organizations(id,kind,name) VALUES ($1,'PERSONAL','SFX test')",
      [org],
    );
    await db.query(
      "INSERT INTO users(id,org_id,issuer,auth_sub) VALUES ($1,$2,'sfx-test',$3)",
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

function billing(service: Service, overrides: object = {}) {
  return {
    schema_version: 3,
    provider: "openrouter",
    model,
    items: 1,
    item_exposure_micro_usd: exposure.toString(),
    max_output_ms: holds[service],
    ...overrides,
  };
}

/** Admission as the API does it: INSERT INTO jobs, then reserve_job_credits. */
async function admit(
  a: Account,
  service: Service = "sfx",
  options: { credits?: bigint; billing?: object } = {},
) {
  const credits = options.credits ?? reserved[service];
  const { id } = (
    await runtime.query<{ id: string }>(
      `INSERT INTO jobs (org_id,requested_by,service,normalized_input,request_digest,digest_key_version,
         idempotency_key,pricing_rule_id,pricing_version,reserved_credits,max_authorized_credits,
         billing_details,dispatch_deadline)
       VALUES ($1,$2,$3,$4,'digest',1,$5,$6,1,$7,$7,$8,clock_timestamp() + interval '30 minutes')
       RETURNING id`,
      [
        a.org,
        a.user,
        service,
        { prompt: "A heavy wooden door slams shut in a stone hallway" },
        randomUUID(),
        rules[service],
        credits,
        options.billing ?? billing(service),
      ],
    )
  ).rows[0];
  const { ok } = (
    await runtime.query<{ ok: boolean }>(
      "SELECT reserve_job_credits($1,$2) AS ok",
      [id, a.org],
    )
  ).rows[0];
  expect(ok).toBe(true);
  return id;
}

async function one<T = unknown>(sql: string, params: unknown[] = []) {
  return (await runtime.query<{ r: T }>(sql, params)).rows[0].r;
}

const begin = (job: string) =>
  one<Begun | null>("SELECT begin_item_job($1,300,1000000) AS r", [job]);

const beginCall = (job: string, b: Begun) =>
  one<string>("SELECT begin_item_call($1,$2,$3,0,300) AS r", [
    job,
    b.attempt_id,
    b.token,
  ]);

function recordCost(
  job: string,
  b: Begun,
  result: string,
  extra: {
    ref?: string | null;
    cost?: bigint | null;
    usage?: object | null;
    error?: string | null;
  } = {},
) {
  return one<string>(
    "SELECT record_item_call_cost($1,$2,$3,0,$4,$5,$6,$7,$8) AS r",
    [
      job,
      b.attempt_id,
      b.token,
      result,
      extra.ref ?? null,
      extra.cost ?? null,
      extra.usage ?? null,
      extra.error ?? null,
    ],
  );
}

const clipKey = (a: Account, job: string, b: Begun) =>
  `org/${a.org}/jobs/${job}/attempts/${b.attempt_id}/original.wav`;

/** A 24 kHz mono 16-bit clip of `ms` milliseconds. */
function recordAsset(
  a: Account,
  job: string,
  b: Begun,
  ms: number,
  key = clipKey(a, job, b),
) {
  const frames = Math.round((ms * 24_000) / 1000);
  return one<string | null>(
    "SELECT record_item_asset($1,$2,$3,0,$4,$5,$6,$7,24000,1) AS r",
    [job, b.attempt_id, b.token, key, 44 + frames * 2, sha, frames],
  );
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
    terminal: await q(
      `SELECT kind, available_delta::text, reserved_delta::text, reason_code FROM credit_ledger
       WHERE org_id=$1 AND job_id=$2 AND kind IN ('SETTLE','RELEASE')`,
    ),
    job: (
      await q(
        "SELECT status, charged_credits::text, internal_error_code FROM jobs WHERE org_id=$1 AND id=$2",
      )
    )[0],
  };
}

async function budgets() {
  const month = `date_trunc('month', clock_timestamp() AT TIME ZONE 'UTC')::date`;
  const [platform, openrouter] = await Promise.all([
    owner.query(
      `SELECT reserved_micro_usd::text AS reserved, committed_micro_usd::text AS committed
       FROM platform_budgets WHERE month=${month}`,
    ),
    owner.query(
      `SELECT reserved_micro_usd::text AS reserved, committed_micro_usd::text AS committed
       FROM provider_budgets WHERE provider='openrouter' AND month=${month}`,
    ),
  ]);
  return { platform: platform.rows[0], openrouter: openrouter.rows[0] };
}

async function expectConsistent() {
  const invariants = await checkWorkspaceInvariants(owner);
  expect(invariants.wallet_mismatches).toBe(0);
  expect(invariants.budget_mismatches).toBe(0);
}

// ---- Tests --------------------------------------------------------------------

it("prices SFX and Music and opens 12 OpenRouter budget months, idempotently", async () => {
  await owner.query(priced("50"));
  await owner.query(priced("75")); // a rerun keeps every row as it was
  const { rows } = await owner.query(
    `SELECT r.id, r.service, r.provider, r.model, r.billing_unit, r.enabled, l.version,
       l.credits_per_unit::text, l.provider_cost_micro_usd_per_unit::text, l.estimation_policy
     FROM pricing_rules r JOIN pricing_rule_ledger l ON l.pricing_rule_id=r.id
     WHERE r.service IN ('sfx','bgm') ORDER BY r.service`,
  );
  expect(rows.map(({ id: _id, ...row }) => row)).toEqual([
    {
      service: "bgm",
      provider: "openrouter",
      model,
      billing_unit: "PER_OUTPUT_MINUTE",
      enabled: true,
      version: 1,
      credits_per_unit: "2200",
      provider_cost_micro_usd_per_unit: "160000",
      estimation_policy: {
        max_output_ms: 45000,
        provider_max_output_ms: 360000,
      },
    },
    {
      service: "sfx",
      provider: "openrouter",
      model,
      billing_unit: "PER_OUTPUT_MINUTE",
      enabled: true,
      version: 1,
      credits_per_unit: "2200",
      provider_cost_micro_usd_per_unit: "160000",
      estimation_policy: {
        max_output_ms: 30000,
        provider_max_output_ms: 360000,
      },
    },
  ]);
  for (const row of rows) rules[row.service] = row.id;
  expect(
    (
      await owner.query(
        "SELECT enabled FROM provider_controls WHERE provider='openrouter'",
      )
    ).rows,
  ).toEqual([{ enabled: true }]);
  const months = await owner.query(
    `SELECT count(*)::int AS n, min(limit_micro_usd)::text AS lo, max(limit_micro_usd)::text AS hi,
       min(month) = date_trunc('month', now() AT TIME ZONE 'UTC')::date AS starts_now
     FROM provider_budgets WHERE provider='openrouter'`,
  );
  expect(months.rows[0]).toEqual({
    n: 12,
    lo: "50000000",
    hi: "50000000",
    starts_now: true,
  });
});

it("holds 30 s of SFX, then charges the measured clip from the OpenRouter budget only", async () => {
  const a = await account();
  const job = await admit(a, "sfx");
  const before = await budgets();
  const b = (await begin(job))!;
  expect(b).not.toBeNull();
  expect((await budgets()).openrouter.reserved).toBe(
    (BigInt(before.openrouter.reserved) + exposure).toString(),
  );
  expect((await budgets()).platform).toEqual(before.platform);

  expect(await beginCall(job, b)).toBe("submit");
  expect(
    await recordCost(job, b, "succeeded", {
      ref: "gen-1765500000-abc",
      cost: 30_900n,
      usage: { billed_duration_ms: 12_345, cost_source: "provider" },
    }),
  ).toBe("recorded");
  const asset = await recordAsset(a, job, b, 12_345);
  expect(asset).toMatch(/^[0-9a-f-]{36}$/);
  // Idempotent: the same call returns its asset.
  expect(await recordAsset(a, job, b, 12_345)).toBe(asset);
  expect(await settle(job, b)).toBe("settled");

  // ceil(12 345 x 2200 / 60 000) = ceil(452.65) = 453.
  expect(await money(a, job)).toEqual({
    wallet: { available: (10_000 - 453).toString(), reserved: "0" },
    terminal: [
      {
        kind: "SETTLE",
        available_delta: (1100 - 453).toString(),
        reserved_delta: "-1100",
        reason_code: "VERIFIED_WAV",
      },
    ],
    job: {
      status: "COMPLETED",
      charged_credits: "453",
      internal_error_code: null,
    },
  });
  const after = await budgets();
  expect(after.platform).toEqual(before.platform);
  expect(after.openrouter).toEqual({
    reserved: before.openrouter.reserved,
    committed: (BigInt(before.openrouter.committed) + 30_900n).toString(),
  });
  const { rows } = await owner.query(
    `SELECT a.title, a.mime_type, a.s3_key, a.details, o.kind, p.result_s3_key
     FROM assets a JOIN job_outputs o ON o.asset_id=a.id JOIN job_attempts p ON p.id=o.attempt_id
     WHERE a.id=$1`,
    [asset],
  );
  expect(rows[0]).toEqual({
    title: "Sound effect",
    mime_type: "audio/wav",
    s3_key: clipKey(a, job, b),
    details: {
      duration_ms: 12_345,
      frames: 296_280,
      sample_rate_hz: 24_000,
      channels: 1,
      bits_per_sample: 16,
    },
    kind: "audio",
    result_s3_key: clipKey(a, job, b),
  });
  await expectConsistent();
});

it("charges a full 45 s Music clip exactly its hold, and refuses one past the provider's 6 minutes", async () => {
  const a = await account();
  const job = await admit(a, "bgm");
  const b = (await begin(job))!;
  expect(await beginCall(job, b)).toBe("submit");
  expect(
    await recordCost(job, b, "succeeded", { ref: "gen-2", cost: 118_800n }),
  ).toBe("recorded");
  await expect(recordAsset(a, job, b, 360_001)).rejects.toThrow(
    /exceeds the provider maximum/,
  );
  await expect(
    recordAsset(a, job, b, 45_000, clipKey(a, job, b).replace("original", "x")),
  ).rejects.toThrow(/invalid item audio key/);
  const asset = await recordAsset(a, job, b, 45_000);
  expect(
    (await owner.query("SELECT title FROM assets WHERE id=$1", [asset])).rows,
  ).toEqual([{ title: "Music" }]);
  expect(await settle(job, b)).toBe("settled");
  expect((await money(a, job)).job.charged_credits).toBe("1650");
  await expectConsistent();
});

it("refunds a clip that came back unusable but keeps its provider cost", async () => {
  const a = await account();
  const job = await admit(a, "sfx");
  const before = await budgets();
  const b = (await begin(job))!;
  expect(await beginCall(job, b)).toBe("submit");
  expect(
    await recordCost(job, b, "failed", {
      cost: 900_000n,
      usage: { billed_duration_ms: 360_000, cost_source: "provider" },
      error: "OUTPUT_TOO_LONG",
    }),
  ).toBe("recorded");
  expect(await settle(job, b)).toBe("refunded");
  const m = await money(a, job);
  expect(m.wallet).toEqual({ available: "10000", reserved: "0" });
  expect(m.job.status).toBe("FAILED");
  expect((await budgets()).openrouter.committed).toBe(
    (BigInt(before.openrouter.committed) + 900_000n).toString(),
  );
  await expectConsistent();
});

it("pauses OpenRouter on a credential error and refunds the job", async () => {
  const a = await account();
  const job = await admit(a, "sfx");
  const b = (await begin(job))!;
  expect(await beginCall(job, b)).toBe("submit");
  expect(await recordCost(job, b, "credential_error")).toBe("provider_paused");
  expect(await settle(job, b)).toBe("refunded");
  expect(
    (
      await owner.query(
        "SELECT enabled, paused_reason FROM provider_controls WHERE provider='openrouter'",
      )
    ).rows,
  ).toEqual([{ enabled: false, paused_reason: "PROVIDER_CREDENTIAL_ERROR" }]);
  // A paused provider refuses the next job before any spend.
  const next = await admit(a, "sfx");
  expect(await begin(next)).toBeNull();
  expect((await money(a, next)).job.internal_error_code).toBe(
    "PROVIDER_PAUSED",
  );
  // Both jobs tell the user to try again later, not a generic failure.
  const safe = await owner.query(
    "SELECT safe_error_code FROM jobs WHERE id = ANY($1::uuid[]) ORDER BY created_at",
    [[job, next]],
  );
  expect(safe.rows.map((r) => r.safe_error_code)).toEqual([
    "PROVIDER_UNAVAILABLE",
    "PROVIDER_UNAVAILABLE",
  ]);
  await owner.query(
    "UPDATE provider_controls SET enabled=true, paused_reason=NULL, paused_at=NULL WHERE provider='openrouter'",
  );
  await expectConsistent();
});

it("refuses before any spend when the OpenRouter cap is used up, never borrowing the platform cap", async () => {
  const a = await account();
  const month = `date_trunc('month', clock_timestamp() AT TIME ZONE 'UTC')::date`;
  const { rows } = await owner.query(
    `SELECT limit_micro_usd::text FROM provider_budgets WHERE provider='openrouter' AND month=${month}`,
  );
  await owner.query(
    `UPDATE provider_budgets SET limit_micro_usd=committed_micro_usd + reserved_micro_usd + 1
     WHERE provider='openrouter' AND month=${month}`,
  );
  const before = await budgets();
  const job = await admit(a, "sfx");
  expect(await begin(job)).toBeNull();
  expect(await money(a, job)).toMatchObject({
    wallet: { available: "10000", reserved: "0" },
    job: {
      status: "FAILED",
      internal_error_code: "PROVIDER_BUDGET_UNAVAILABLE",
    },
  });
  expect(await budgets()).toEqual(before);
  await owner.query(
    `UPDATE provider_budgets SET limit_micro_usd=$1 WHERE provider='openrouter' AND month=${month}`,
    [rows[0].limit_micro_usd],
  );
  await expectConsistent();
});

it("refuses a per-minute plan whose reservation or hold does not match the price", async () => {
  const a = await account();
  const wrongCredits = await admit(a, "sfx", { credits: 1650n });
  expect(await begin(wrongCredits)).toBeNull();
  const wrongHold = await admit(a, "sfx", {
    billing: billing("sfx", { max_output_ms: 45_000 }),
  });
  expect(await begin(wrongHold)).toBeNull();
  const twoItems = await admit(a, "sfx", {
    billing: billing("sfx", { items: 2 }),
  });
  expect(await begin(twoItems)).toBeNull();
  for (const job of [wrongCredits, wrongHold, twoItems])
    expect((await money(a, job)).job.internal_error_code).toBe(
      "INVALID_ITEM_PLAN",
    );
  expect((await money(a, twoItems)).wallet).toEqual({
    available: "10000",
    reserved: "0",
  });
  await expectConsistent();
});

it("refunds a call lost in doubt at the reconciliation deadline and keeps its exposure for review", async () => {
  const a = await account();
  const job = await admit(a, "sfx");
  const b = (await begin(job))!;
  expect(await beginCall(job, b)).toBe("submit");
  expect(await recordCost(job, b, "unknown")).toBe("recorded");
  expect(await settle(job, b)).toBe("pending");
  await owner.query(
    "UPDATE jobs SET lease_expires_at=clock_timestamp() - interval '1 second' WHERE id=$1",
    [job],
  );
  expect(await one("SELECT recover_item_job($1,15) AS r", [job])).toBe(
    "reconciling",
  );
  await owner.query(
    "UPDATE jobs SET resolution_deadline=clock_timestamp() - interval '1 second' WHERE id=$1",
    [job],
  );
  expect(await one("SELECT recover_item_job($1,15) AS r", [job])).toBe(
    "refunded",
  );
  const m = await money(a, job);
  expect(m.wallet).toEqual({ available: "10000", reserved: "0" });
  expect(
    (
      await owner.query(
        "SELECT cost_status, exposure_micro_usd::text FROM job_attempts WHERE id=$1",
        [b.attempt_id],
      )
    ).rows,
  ).toEqual([
    { cost_status: "UNKNOWN", exposure_micro_usd: exposure.toString() },
  ]);
  await expectConsistent();
});

it("keeps voice clips out of record_item_asset and audio jobs out of TTS functions", async () => {
  const a = await account();
  const job = await admit(a, "sfx");
  // The legacy TTS and dialogue entry points never see a schema 3 audio job.
  // (Internal functions: the owner calls them; the runtime role cannot.)
  const legacy = await owner.query(
    "SELECT (lock_mock_execution_job($1)).id AS tts, (lock_dialogue_job($1)).id AS dialogue",
    [job],
  );
  expect(legacy.rows).toEqual([{ tts: null, dialogue: null }]);
  const b = (await begin(job))!;
  expect(await beginCall(job, b)).toBe("submit");
  // No asset before the call has succeeded.
  expect(await recordAsset(a, job, b, 1_000)).toBeNull();
  expect(
    await recordCost(job, b, "succeeded", { ref: "gen-3", cost: 50n }),
  ).toBe("recorded");
  // A stale token records nothing.
  expect(
    await one(
      "SELECT record_item_asset($1,$2,$3,0,$4,1000,$5,478,24000,1) AS r",
      [job, b.attempt_id, randomUUID(), clipKey(a, job, b), sha],
    ),
  ).toBeNull();
  expect(await recordAsset(a, job, b, 1_000)).not.toBeNull();
  expect(await settle(job, b)).toBe("settled");
  // ceil(1000 x 2200 / 60 000) = 37.
  expect((await money(a, job)).job.charged_credits).toBe("37");
  await expectConsistent();
});

it("checks an attempt's budget month against the budget its provider draws on", async () => {
  const a = await account();
  const job = await admit(a, "sfx");
  const b = (await begin(job))!;
  // An OpenRouter month needs a provider_budgets row, not a platform one.
  await owner.query(
    `INSERT INTO platform_budgets(month,limit_micro_usd) VALUES ('2098-01-01',1)
     ON CONFLICT DO NOTHING`,
  );
  for (const month of ["2098-01-01", "2099-01-01"])
    await expect(
      owner.query("UPDATE job_attempts SET budget_month=$2 WHERE id=$1", [
        b.attempt_id,
        month,
      ]),
    ).rejects.toMatchObject({ code: "23503" });
  // A non-OpenRouter attempt still needs its platform month.
  const { rows } = await owner.query<{ job_id: string }>(
    `INSERT INTO jobs (org_id,requested_by,service,normalized_input,request_digest,digest_key_version,
       idempotency_key,pricing_rule_id,pricing_version,reserved_credits,max_authorized_credits,
       billing_details,dispatch_deadline)
     VALUES ($1,$2,'sfx','{}','digest',1,$3,$4,1,1,1,'{"provider":"mock"}',now() + interval '1 hour')
     RETURNING id AS job_id`,
    [a.org, a.user, randomUUID(), rules.sfx],
  );
  const attempt = (month: string) =>
    owner.query(
      `INSERT INTO job_attempts(job_id,phase,cost_status,budget_month,submitted_at)
       VALUES ($1,'SUBMITTING','EXPOSED',$2,now())`,
      [rows[0].job_id, month],
    );
  await expect(attempt("2099-01-01")).rejects.toMatchObject({ code: "23503" });
  await expect(attempt("2098-01-01")).resolves.toBeDefined();
});
