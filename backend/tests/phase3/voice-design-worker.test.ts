// Voice design Worker (slice 4), end to end against a fresh database: the
// executor with the in-memory mock provider and an in-memory store, the item
// dispatch, recovery, dead letters and voice maintenance. A throwaway
// database is migrated with the full chain and runtime grants, as in
// voice-design-db.test.ts. The runtime role (film_runtime) runs the Worker;
// the owner role only builds fixtures and moves clocks.
import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import type { Pool } from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { grantLocalRuntime } from "../../scripts/local-runtime-grants.js";
import { disposablePool } from "../../scripts/local-target.js";
import { createPool, transaction } from "../../src/database/client.js";
import type { VoiceProvider } from "../../src/integrations/gemini/voices.js";
import { mockVoiceProvider } from "../../src/integrations/gemini/voices-mock.js";
import { checkWorkspaceInvariants } from "../../src/modules/jobs/verified-purge.js";
import {
  dispatchItemJob,
  repairItemJobs,
} from "../../src/services/voice-design/dispatch.js";
import {
  executeVoiceDesignJob,
  resolveVoiceDesignDeadLetter,
} from "../../src/services/voice-design/execute.js";
import { maintainVoices } from "../../src/services/voice-design/maintenance.js";
import { inspectPreview } from "../../src/services/voice-design/store.js";
import { memoryStore } from "../unit/helpers/dialogue-execution.helpers.js";
import { scriptedProvider } from "../unit/helpers/voice-worker.helpers.js";

const database = "voice_worker_test_" + randomBytes(8).toString("hex");
const model = "gemini-3.8-flash-tts";
const price = 1200n;
const input = {
  name: "Warm narrator",
  description: "A warm, calm narrator with a low, steady voice.",
  gender: "female",
  language_code: "en-US",
  base_voice: null as string | null,
};
const settings = { leaseSeconds: 180, ceilingMicroUsd: 1_000_000n };

let marker: Pool;
let owner: Pool;
let runtime: Pool;
let created = false;
let voiceRule: string;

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

async function account(credits = 100_000n): Promise<Account> {
  const org = randomUUID();
  const user = randomUUID();
  await transaction(owner, async (db) => {
    await db.query(
      "INSERT INTO organizations(id,kind,name) VALUES ($1,'PERSONAL','Voice worker test')",
      [org],
    );
    await db.query(
      "INSERT INTO users(id,org_id,issuer,auth_sub) VALUES ($1,$2,'voice-worker-test',$3)",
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

/** Admission as the API does it: INSERT INTO jobs, then reserve_job_credits. */
async function admit(
  a: Account,
  items: number,
  change: Partial<typeof input> = {},
) {
  const { id } = (
    await runtime.query<{ id: string }>(
      `INSERT INTO jobs (org_id,requested_by,service,normalized_input,request_digest,digest_key_version,
         idempotency_key,pricing_rule_id,pricing_version,reserved_credits,max_authorized_credits,
         billing_details,dispatch_deadline)
       VALUES ($1,$2,'voice_design',$3,'digest',1,$4,$5,1,$6,$6,$7,clock_timestamp() + interval '30 minutes')
       RETURNING id`,
      [
        a.org,
        a.user,
        { ...input, ...change },
        randomUUID(),
        voiceRule,
        price * BigInt(items),
        {
          schema_version: 3,
          provider: "gemini",
          model,
          items,
          item_exposure_micro_usd: "50000",
          rates: {
            input_micro_usd_per_million: "1000000",
            output_micro_usd_per_million: "18000000",
          },
        },
      ],
    )
  ).rows[0];
  const { reserved } = (
    await runtime.query<{ reserved: boolean }>(
      "SELECT reserve_job_credits($1,$2) AS reserved",
      [id, a.org],
    )
  ).rows[0];
  expect(reserved).toBe(true);
  return id;
}

function execute(job: string, provider: VoiceProvider, store = memoryStore()) {
  return executeVoiceDesignJob(runtime, job, {
    provider,
    store,
    settings,
    log: () => undefined,
  });
}

async function jobRow(job: string) {
  return (
    await owner.query(
      "SELECT status, charged_credits::text, reserved_credits::text FROM jobs WHERE id=$1",
      [job],
    )
  ).rows[0];
}

async function wallet(a: Account) {
  return (
    await owner.query<{ available: string; reserved: string }>(
      "SELECT available::text, reserved::text FROM credit_accounts WHERE org_id=$1",
      [a.org],
    )
  ).rows[0];
}

async function calls(job: string) {
  return (
    await owner.query<{ state: string; error_code: string | null }>(
      "SELECT state, error_code FROM job_calls WHERE job_id=$1 ORDER BY ordinal",
      [job],
    )
  ).rows.map((row) => [row.state, row.error_code]);
}

async function voices(job: string) {
  return (
    await owner.query(
      `SELECT id, ordinal, status, provider_voice_id, preview_key, preview_bytes::int AS bytes,
         preview_sha256, preview_duration_ms, provider_expires_at, model
       FROM voices WHERE job_id=$1 ORDER BY ordinal`,
      [job],
    )
  ).rows;
}

async function expectBalanced() {
  expect(await checkWorkspaceInvariants(runtime)).toMatchObject({
    wallet_mismatches: 0,
    budget_mismatches: 0,
  });
  const { rows } = await owner.query(`
    SELECT count(*)::int AS budget_mismatches FROM platform_budgets b WHERE
      b.reserved_micro_usd <> (SELECT coalesce(sum(exposure_micro_usd),0) FROM job_attempts WHERE budget_month=b.month)
      OR b.committed_micro_usd <> (SELECT coalesce(sum(actual_cost_micro_usd),0) FROM job_attempts WHERE budget_month=b.month)`);
  expect(rows[0].budget_mismatches).toBe(0);
}

/** Moves voice clocks the immutable-identity trigger guards (owner only). */
async function moveVoiceClock(sql: string, params: unknown[]) {
  await transaction(owner, async (db) => {
    await db.query("ALTER TABLE voices DISABLE TRIGGER voices_integrity");
    await db.query(sql, params);
    await db.query("ALTER TABLE voices ENABLE TRIGGER voices_integrity");
  });
}

// ---- Executor -------------------------------------------------------------------

it("designs three variants, stores each sample and charges 1200 per voice", async () => {
  const a = await account();
  const job = await admit(a, 3);
  const store = memoryStore();
  const provider = scriptedProvider({}, mockVoiceProvider());
  await expect(execute(job, provider, store)).resolves.toEqual({
    status: "completed",
  });
  expect(await jobRow(job)).toMatchObject({
    status: "COMPLETED",
    charged_credits: "3600",
  });
  expect(await wallet(a)).toEqual({ available: "96400", reserved: "0" });
  expect(await calls(job)).toEqual([
    ["SUCCEEDED", null],
    ["SUCCEEDED", null],
    ["SUCCEEDED", null],
  ]);
  const rows = await voices(job);
  expect(rows.map((row) => row.status)).toEqual([
    "CANDIDATE",
    "CANDIDATE",
    "CANDIDATE",
  ]);
  for (const row of rows) {
    const stored = store.objects.get(row.preview_key)!;
    expect(row.preview_key).toMatch(
      new RegExp(
        `^org/${a.org}/jobs/${job}/attempts/[0-9a-f-]+/variants/${row.ordinal + 1}/sample\\.wav$`,
      ),
    );
    expect(inspectPreview(stored)).toEqual({
      bytes: row.bytes,
      sha256: row.preview_sha256,
      durationMs: row.preview_duration_ms,
    });
    expect(row.model).toBe("mock-voice-design");
    expect(row.provider_voice_id).toMatch(/^voice_mock_/);
  }
  expect(provider.design).toHaveBeenCalledTimes(3);
  await expectBalanced();
});

it("charges only the variants that were created", async () => {
  const a = await account();
  const job = await admit(a, 3);
  const provider = scriptedProvider(
    {
      1: {
        kind: "rejected",
        status: 400,
        code: "INVALID_ARGUMENT",
        message: "refused",
      },
    },
    mockVoiceProvider(),
  );
  await expect(execute(job, provider)).resolves.toEqual({
    status: "completed",
  });
  expect(await jobRow(job)).toMatchObject({ charged_credits: "2400" });
  expect(await calls(job)).toEqual([
    ["SUCCEEDED", null],
    ["FAILED", "PROVIDER_REJECTED"],
    ["SUCCEEDED", null],
  ]);
  expect(await wallet(a)).toEqual({ available: "97600", reserved: "0" });
  await expectBalanced();
});

it("recovers timed-out creates by display name and charges each voice once", async () => {
  const a = await account();
  const job = await admit(a, 2, {
    description: "A warm narrator voice. [mock:unknown]",
  });
  const provider = scriptedProvider({}, mockVoiceProvider());
  const budget = async () =>
    (
      await owner.query<{ reserved: string; committed: string }>(
        `SELECT reserved_micro_usd::text AS reserved, committed_micro_usd::text AS committed
         FROM platform_budgets WHERE month=date_trunc('month', now() AT TIME ZONE 'UTC')::date`,
      )
    ).rows[0];
  const before = await budget();
  await expect(execute(job, provider)).resolves.toEqual({
    status: "completed",
  });
  await execute(job, provider);
  expect(provider.design).toHaveBeenCalledTimes(2);
  expect(provider.findByDisplayName).toHaveBeenCalledTimes(2);
  expect(await jobRow(job)).toMatchObject({ charged_credits: "2400" });
  expect(await wallet(a)).toEqual({ available: "97600", reserved: "0" });
  expect((await voices(job)).every((row) => row.preview_key)).toBe(true);
  expect(
    (
      await owner.query(
        `SELECT state, actual_micro_usd, usage FROM job_calls WHERE job_id=$1 ORDER BY ordinal`,
        [job],
      )
    ).rows,
  ).toEqual(
    Array(2).fill({ state: "SUCCEEDED", actual_micro_usd: null, usage: null }),
  );
  expect(
    (
      await owner.query(
        `SELECT phase, cost_status, exposure_micro_usd::text, actual_cost_micro_usd
         FROM job_attempts WHERE job_id=$1`,
        [job],
      )
    ).rows,
  ).toEqual([
    {
      phase: "SUCCEEDED",
      cost_status: "UNKNOWN",
      exposure_micro_usd: "100000",
      actual_cost_micro_usd: null,
    },
  ]);
  expect(await budget()).toEqual({
    reserved: (BigInt(before.reserved) + 100_000n).toString(),
    committed: before.committed,
  });
  await expectBalanced();
});

it("refunds a lost call after reconciliation cannot find it", async () => {
  const a = await account();
  const job = await admit(a, 2, {
    description: "A warm narrator voice. [mock:lost]",
  });
  const provider = scriptedProvider({}, mockVoiceProvider());
  await expect(execute(job, provider)).resolves.toEqual({ status: "pending" });
  // Both calls ran together; both are in doubt.
  expect(await calls(job)).toEqual([
    ["UNKNOWN", null],
    ["UNKNOWN", null],
  ]);
  expect(await jobRow(job)).toMatchObject({ status: "PROCESSING" });

  // The lease runs out; maintenance moves the job to reconciliation.
  await owner.query(
    "UPDATE jobs SET lease_expires_at = clock_timestamp() - interval '1 second' WHERE id=$1",
    [job],
  );
  const send = vi.fn(async () => undefined);
  const waiting = await admit(await account(), 1);
  const repaired = await repairItemJobs(runtime, send, {
    batch: 5,
    cooldown: 60,
    reconciliationMinutes: 15,
    recoveryOnly: true,
  });
  expect(repaired).toMatchObject({ reconciling: 1, sent: 1, failed: 0 });
  expect(send).toHaveBeenCalledExactlyOnceWith(job);
  expect(await jobRow(waiting)).toMatchObject({ status: "ACCEPTED" });

  await expect(execute(job, provider)).resolves.toEqual({
    status: "refunded",
  });
  expect(provider.design).toHaveBeenCalledTimes(2);
  expect(await calls(job)).toEqual([
    ["FAILED", "PROVIDER_CALL_LOST"],
    ["FAILED", "PROVIDER_CALL_LOST"],
  ]);
  expect(await jobRow(job)).toMatchObject({ status: "FAILED" });
  expect(await wallet(a)).toEqual({ available: "100000", reserved: "0" });
  send.mockClear();
  await expect(
    repairItemJobs(runtime, send, {
      batch: 5,
      cooldown: 60,
      reconciliationMinutes: 15,
    }),
  ).resolves.toMatchObject({ sent: 1, failed: 0 });
  expect(send).toHaveBeenCalledExactlyOnceWith(waiting);
  await resolveVoiceDesignDeadLetter(runtime, waiting);
  await expectBalanced();
});

it("dispatches an admitted job once per cooldown and refunds it as a dead letter", async () => {
  const a = await account();
  const job = await admit(a, 1);
  const send = vi.fn(async () => undefined);
  await expect(dispatchItemJob(runtime, job, send, 60)).resolves.toBe("sent");
  await expect(dispatchItemJob(runtime, job, send, 60)).resolves.toBe(
    "skipped",
  );
  expect(send).toHaveBeenCalledTimes(1);
  expect(
    (await owner.query("SELECT last_dispatch_at FROM jobs WHERE id=$1", [job]))
      .rows[0].last_dispatch_at,
  ).not.toBeNull();
  await expect(resolveVoiceDesignDeadLetter(runtime, job)).resolves.toBe(
    "REFUNDED",
  );
  expect(await jobRow(job)).toMatchObject({ status: "FAILED" });
  expect(await wallet(a)).toEqual({ available: "100000", reserved: "0" });
});

// ---- Maintenance ----------------------------------------------------------------

it("runs the voice lifecycle: 7-day rule, purge, notice, keep-alive, base voice use and expiry", async () => {
  const a = await account();
  const google = mockVoiceProvider();
  const provider = scriptedProvider({}, google);
  const store = memoryStore();
  const job = await admit(a, 2);
  await expect(execute(job, provider, store)).resolves.toEqual({
    status: "completed",
  });
  const [first, second] = await voices(job);
  const maintenance = {
    openProvider: async () => provider,
    openStore: async () => store,
    batch: 5,
    keepAliveLeaseSeconds: 120,
    deadline: Date.now() + 120_000,
    keepAlive: true,
    log: () => undefined,
  };

  // 7 days pass without a pick: the first variant is kept, the second purged.
  await moveVoiceClock(
    "UPDATE voices SET candidate_until = clock_timestamp() - interval '1 minute' WHERE job_id=$1",
    [job],
  );
  const run1 = await maintainVoices(runtime, maintenance);
  expect(run1.candidates).toMatchObject({ resolved: 1 });
  expect(run1.purge).toMatchObject({ purged: 1, failed: 0 });
  const [kept, purged] = await voices(job);
  expect([kept.status, purged.status]).toEqual(["ACTIVE", "DELETED"]);
  expect(purged.preview_key).toBeNull();
  expect(store.objects.has(second.preview_key)).toBe(false);
  expect(store.objects.has(first.preview_key)).toBe(true);
  expect(await google.get(second.provider_voice_id)).toBe("not_found");

  // The kept voice is the base of a new design: its expiry is refreshed.
  await owner.query(
    "UPDATE voices SET provider_expires_at = clock_timestamp() + interval '30 days' WHERE id=$1",
    [kept.id],
  );
  const derived = await admit(a, 1, { base_voice: kept.provider_voice_id });
  await expect(execute(derived, provider, store)).resolves.toEqual({
    status: "completed",
  });
  expect(provider.design.mock.calls.at(-1)![0].baseVoice).toBe(
    kept.provider_voice_id,
  );
  const refreshed = (await voices(job))[0].provider_expires_at as Date;
  expect(refreshed.getTime()).toBeGreaterThan(Date.now() + 300 * 86_400_000);

  // 30 days before Google's expiry: notice, keep, keep-alive.
  await owner.query(
    "UPDATE voices SET provider_expires_at = clock_timestamp() + interval '30 days' WHERE id=$1",
    [kept.id],
  );
  const run2 = await maintainVoices(runtime, maintenance);
  expect(run2.notices).toMatchObject({ notified: 1 });
  expect(
    await runtime
      .query("SELECT keep_voice($1,$2) AS kept", [a.org, kept.id])
      .then((r) => r.rows[0].kept),
  ).toBe(true);
  const run3 = await maintainVoices(runtime, maintenance);
  expect(run3.keepalive).toEqual({ kept: 1, failed: 0 });
  const afterKeep = (
    await owner.query(
      "SELECT provider_expires_at, expiry_notified_at, keepalive_requested_at FROM voices WHERE id=$1",
      [kept.id],
    )
  ).rows[0];
  expect(afterKeep.provider_expires_at.getTime()).toBeGreaterThan(
    Date.now() + 300 * 86_400_000,
  );
  expect(afterKeep.expiry_notified_at).toBeNull();
  expect(afterKeep.keepalive_requested_at).toBeNull();

  // Google's date passes: the voice expires and is purged in the same run.
  await owner.query(
    "UPDATE voices SET provider_expires_at = clock_timestamp() - interval '1 second' WHERE id=$1",
    [kept.id],
  );
  const run4 = await maintainVoices(runtime, maintenance);
  expect(run4.expired).toMatchObject({ expired: 1 });
  expect(run4.purge).toMatchObject({ purged: 1 });
  const expired = (
    await owner.query(
      "SELECT status, purged_at, preview_key, name FROM voices WHERE id=$1",
      [kept.id],
    )
  ).rows[0];
  expect(expired).toMatchObject({ status: "EXPIRED", preview_key: null });
  expect(expired.purged_at).not.toBeNull();
  expect(store.objects.has(first.preview_key)).toBe(false);
  await expectBalanced();
});
