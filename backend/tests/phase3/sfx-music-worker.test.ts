// SFX and Music (phase 8) end to end against a fresh database: admission
// through services/audio-generation (admitAudio), then the Worker executor
// with the in-memory mock provider and an in-memory store; recovery and the
// worker's service routing. A throwaway database is migrated with the runtime
// grants and priced with scripts/sfx-music-pricing.sql. The runtime role runs
// the API and the Worker; the owner role only builds fixtures and moves clocks.
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import type { Pool } from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { grantLocalRuntime } from "../../scripts/local-runtime-grants.js";
import { disposablePool } from "../../scripts/local-target.js";
import { createPool, transaction } from "../../src/database/client.js";
import {
  costWithFee,
  type AudioProvider,
  type GenerateAudioOutcome,
} from "../../src/integrations/openrouter/audio.js";
import { mockAudioProvider } from "../../src/integrations/openrouter/audio-mock.js";
import { inspectPcmWav, pcmToWav } from "../../src/modules/audio/pcm-wav.js";
import { admissionSettings } from "../../src/modules/jobs/replay.js";
import { checkWorkspaceInvariants } from "../../src/modules/jobs/verified-purge.js";
import { admitAudio } from "../../src/services/audio-generation/admit.js";
import {
  audioOriginalKey,
  executeAudioJob,
} from "../../src/services/audio-generation/execute.js";
import {
  audioGenerationWorker,
  audioWorkerSettings,
} from "../../src/services/audio-generation/worker.js";
import { repairItemJobs } from "../../src/services/voice-design/dispatch.js";
import { memoryStore } from "../unit/helpers/dialogue-execution.helpers.js";

const database = "sfx_worker_test_" + randomBytes(8).toString("hex");
const settings = {
  leaseSeconds: 180,
  ceilingMicroUsd: 1_000_000n,
  callReserveMs: 125_000,
  costLookupDelaysMs: [0],
};
// The same settings with the Worker's own cost lookup waits.
const defaultLookups = {
  leaseSeconds: settings.leaseSeconds,
  ceilingMicroUsd: settings.ceilingMicroUsd,
  callReserveMs: settings.callReserveMs,
};
const config = {
  digests: { current: 1, keys: new Map([[1, randomBytes(32)]]) },
  settings: admissionSettings.parse({}),
};

let marker: Pool;
let owner: Pool;
let runtime: Pool;
let created = false;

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
  const pricing = await readFile(
    fileURLToPath(
      new URL("../../scripts/sfx-music-pricing.sql", import.meta.url),
    ),
    "utf8",
  );
  await owner.query(pricing.replace(":'openrouter_budget_usd'", "'50'"));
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

type Account = { org: string; user: string };

async function account(credits = 10_000n): Promise<Account> {
  const org = randomUUID();
  const user = randomUUID();
  await transaction(owner, async (db) => {
    await db.query(
      "INSERT INTO organizations(id,kind,name) VALUES ($1,'PERSONAL','SFX worker test')",
      [org],
    );
    await db.query(
      "INSERT INTO users(id,org_id,issuer,auth_sub) VALUES ($1,$2,'sfx-worker-test',$3)",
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

async function admit(
  a: Account,
  service: "sfx" | "bgm",
  prompt = "Heavy wooden door slams shut",
  key: string = randomUUID(),
  duration_seconds?: number,
) {
  const identity = { org: a.org, user: a.user, key };
  const request = {
    service,
    prompt,
    // The 6-minute maximum at 2200 credits/min: a longer clip may cost this.
    max_authorized_credits: "13200",
    ...(duration_seconds === undefined ? {} : { duration_seconds }),
  };
  return transaction(runtime, (db) =>
    admitAudio(db as never, identity, request, config),
  );
}

const execute = (
  job: string,
  provider: AudioProvider | undefined,
  store = memoryStore(),
  extra: { deadline?: number; log?: (event: object) => void } = {},
) =>
  executeAudioJob(runtime, job, {
    provider,
    store,
    settings,
    log: extra.log ?? (() => {}),
    ...(extra.deadline === undefined ? {} : { deadline: extra.deadline }),
  });

async function state(job: string) {
  const { rows } = await owner.query(
    `SELECT j.status, j.safe_error_code, j.charged_credits::text AS charged, j.reserved_credits::text AS reserved,
       c.state AS call, c.error_code, c.actual_micro_usd::text AS cost, c.provider_ref, c.usage,
       (SELECT reason_code FROM credit_ledger l WHERE l.job_id=j.id AND l.kind IN ('SETTLE','RELEASE')) AS reason
     FROM jobs j LEFT JOIN job_calls c ON c.job_id=j.id WHERE j.id=$1`,
    [job],
  );
  return rows[0];
}

async function asset(job: string) {
  const { rows } = await owner.query(
    `SELECT s3_key, title, mime_type, bytes::text, checksum_sha256, details
     FROM assets WHERE job_id=$1`,
    [job],
  );
  return rows[0];
}

async function expectConsistent() {
  const invariants = await checkWorkspaceInvariants(owner);
  expect(invariants.wallet_mismatches).toBe(0);
  expect(invariants.budget_mismatches).toBe(0);
}

const clip = (ms: number) => mockAudioProvider({ durationMs: () => ms });
const scripted = (outcome: GenerateAudioOutcome) =>
  mockAudioProvider({ outcome: () => outcome });

// ---- Tests --------------------------------------------------------------------

it("admits an SFX job at its 30 s hold and replays it by key", async () => {
  const a = await account();
  const first = await admit(a, "sfx", "Rain on a tin roof", "same-key");
  expect(first.response).toMatchObject({
    status: "ACCEPTED",
    settlement_status: "RESERVED",
    reserved_credits: "1100",
    service: "sfx",
  });
  const again = await admit(a, "sfx", "  Rain on a tin roof\r\n", "same-key");
  expect(again.newlyAccepted).toBe(false);
  expect(again.response.job_id).toBe(first.response.job_id);
  const { rows } = await owner.query(
    "SELECT normalized_input, billing_details FROM jobs WHERE id=$1",
    [first.response.job_id],
  );
  expect(rows[0].normalized_input).toEqual({ prompt: "Rain on a tin roof" });
  expect(rows[0].billing_details).toMatchObject({
    schema_version: 3,
    provider: "openrouter",
    model: "bytedance-seed/seed-audio-1-5",
    items: 1,
    item_exposure_micro_usd: "80000",
    max_output_ms: 30_000,
    provider_max_output_ms: 360_000,
  });
  await expect(
    admit(a, "sfx", "Something else", "same-key"),
  ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
});

it("refuses a new job while the service is off, and without enough authorization", async () => {
  const a = await account();
  await expect(
    transaction(runtime, (db) =>
      admitAudio(
        db as never,
        { org: a.org, user: a.user, key: randomUUID() },
        {
          service: "bgm",
          prompt: "Calm piano",
          max_authorized_credits: "1650",
        },
        config,
        { acceptNew: false },
      ),
    ),
  ).rejects.toMatchObject({ status: 503, code: "SERVICE_DISABLED" });
  await expect(
    transaction(runtime, (db) =>
      admitAudio(
        db as never,
        { org: a.org, user: a.user, key: randomUUID() },
        {
          service: "bgm",
          prompt: "Calm piano",
          // Below the 6-minute maximum (13 200), though above the 1650 hold.
          max_authorized_credits: "13199",
        },
        config,
      ),
    ),
  ).rejects.toMatchObject({ status: 409 });
});

it("generates, stores and charges a 12.345 s sound effect", async () => {
  const a = await account();
  const { response } = await admit(a, "sfx");
  const provider = clip(12_345);
  const store = memoryStore();
  await expect(execute(response.job_id, provider, store)).resolves.toEqual({
    status: "completed",
  });
  const generate = provider.calls.find((call) => call.method === "generate");
  expect(generate).toEqual({
    method: "generate",
    request: {
      model: "bytedance-seed/seed-audio-1-5",
      // No length asked: the prompt alone.
      prompt: "Heavy wooden door slams shut",
    },
  });
  const s = await state(response.job_id);
  expect(s).toMatchObject({
    status: "COMPLETED",
    charged: "453",
    call: "SUCCEEDED",
    provider_ref: "mock-gen-1",
    cost: costWithFee(30_863 / 1e6).toString(),
    reason: "VERIFIED_WAV",
  });
  expect(s.usage).toMatchObject({
    cost_source: "openrouter",
    billed_duration_ms: 12_345,
    sent_ms: 12_345,
    kept_ms: 12_345,
    sample_rate_hz: 24_000,
    channels: 1,
  });
  const row = await asset(response.job_id);
  const { rows } = await owner.query(
    "SELECT current_attempt_id FROM jobs WHERE id=$1",
    [response.job_id],
  );
  const key = audioOriginalKey(
    a.org,
    response.job_id,
    rows[0].current_attempt_id,
  );
  const stored = store.objects.get(key)!;
  expect(inspectPcmWav(stored)).toMatchObject({
    sampleRate: 24_000,
    channels: 1,
    durationMs: 12_345,
  });
  expect(row).toMatchObject({
    s3_key: key,
    title: "Sound effect",
    mime_type: "audio/wav",
    bytes: String(stored.length),
    checksum_sha256: inspectPcmWav(stored).sha256,
  });
  expect(row.details).toMatchObject({
    duration_ms: 12_345,
    bits_per_sample: 16,
  });
  await expectConsistent();
});

it("asks for a chosen SFX length, holds it plus 5 s and settles the clip", async () => {
  const a = await account();
  const { response } = await admit(a, "sfx", "Dog bark", undefined, 5);
  // 10 s held: ceil(10 000 x 2200 / 60 000) = 367.
  expect(response.reserved_credits).toBe("367");
  const { rows } = await owner.query(
    "SELECT normalized_input, original_input, billing_details FROM jobs WHERE id=$1",
    [response.job_id],
  );
  expect(rows[0].normalized_input).toEqual({
    prompt: "Dog bark",
    duration_seconds: 5,
  });
  expect(rows[0].original_input.input).toEqual({
    prompt: "Dog bark",
    duration_seconds: 5,
  });
  expect(rows[0].billing_details).toMatchObject({
    max_output_ms: 10_000,
    item_exposure_micro_usd: "26667",
  });
  const provider = clip(4_000);
  await expect(
    execute(response.job_id, provider, memoryStore()),
  ).resolves.toEqual({ status: "completed" });
  expect(provider.calls.find((c) => c.method === "generate")).toMatchObject({
    request: { prompt: "Dog bark\n\nLength: 5 seconds." },
  });
  // 4 s charged (147), the rest of the 367 refunded.
  expect(await state(response.job_id)).toMatchObject({
    status: "COMPLETED",
    charged: "147",
    reason: "VERIFIED_WAV",
  });
  expect(await available(a.org)).toEqual({ available: "9853", reserved: "0" });
  await expectConsistent();
});

it("holds a chosen Music length plus 10 s and charges a longer clip past it", async () => {
  const a = await account();
  const { response } = await admit(a, "bgm", "Slow piano", undefined, 20);
  // 30 s held: 1100 credits.
  expect(response.reserved_credits).toBe("1100");
  await expect(
    execute(response.job_id, clip(33_000), memoryStore()),
  ).resolves.toEqual({ status: "completed" });
  // ceil(33 000 x 2200 / 60 000) = 1210: the 1100 hold plus 110 extra.
  expect(await state(response.job_id)).toMatchObject({
    status: "COMPLETED",
    charged: "1210",
  });
  expect(await overage(response.job_id)).toMatchObject([
    { available_delta: "-110", reason_code: "LONGER_OUTPUT" },
  ]);
  await expectConsistent();
});

it("holds 3 min 10 s for the longest Music length (3 minutes)", async () => {
  const a = await account(20_000n);
  const { response } = await admit(a, "bgm", "Long ambient", undefined, 180);
  expect(response.reserved_credits).toBe("6967");
  const { rows } = await owner.query(
    "SELECT billing_details FROM jobs WHERE id=$1",
    [response.job_id],
  );
  expect(rows[0].billing_details).toMatchObject({
    max_output_ms: 190_000,
    item_exposure_micro_usd: "506667",
  });
});

it("begins and settles every boundary length: admission's hold and begin_item_job agree", async () => {
  const a = await account(100_000n);
  for (const [service, seconds, heldMs, credits] of [
    ["sfx", 1, 6_000, "220"],
    ["sfx", 40, 45_000, "1650"],
    ["bgm", 20, 30_000, "1100"],
    ["bgm", 180, 190_000, "6967"],
  ] as const) {
    const label = `${service} ${seconds} s`;
    const { response } = await admit(a, service, "Rain", undefined, seconds);
    expect(response.reserved_credits, label).toBe(credits);
    const { rows } = await owner.query(
      "SELECT billing_details->>'max_output_ms' AS held FROM jobs WHERE id=$1",
      [response.job_id],
    );
    expect(Number(rows[0].held), label).toBe(heldMs);
    // Started by begin_item_job (a mismatch would skip and refund it).
    await expect(
      execute(response.job_id, clip(1_000), memoryStore()),
      label,
    ).resolves.toEqual({ status: "completed" });
    expect((await state(response.job_id)).charged, label).toBe("37");
  }
  await expectConsistent();
});

it("refuses to begin a job whose held length does not match its asked length", async () => {
  const a = await account();
  const tampered = async (input: object) => {
    const { response } = await admit(a, "sfx", "Dog bark", undefined, 5);
    // Stored input is immutable; skip its trigger to fake a corrupted row.
    const client = await owner.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      await client.query("UPDATE jobs SET normalized_input=$2 WHERE id=$1", [
        response.job_id,
        input,
      ]);
      await client.query("COMMIT");
    } finally {
      client.release();
    }
    const provider = clip(4_000);
    await execute(response.job_id, provider, memoryStore());
    expect(provider.calls).toEqual([]);
    return state(response.job_id);
  };
  for (const input of [
    { prompt: "Dog bark" }, // 10 s held, but no length asked: 30 s expected
    { prompt: "Dog bark", duration_seconds: 6 },
    { prompt: "Dog bark", duration_seconds: 41 },
    { prompt: "Dog bark", duration_seconds: 5.5 },
    { prompt: "Dog bark", duration_seconds: "5" },
  ])
    expect(await tampered(input), JSON.stringify(input)).toMatchObject({
      status: "FAILED",
      charged: null,
      reason: "INVALID_ITEM_PLAN",
    });
  expect(await available(a.org)).toEqual({ available: "10000", reserved: "0" });
  await expectConsistent();
});

it("waits 3 s and 6 s for OpenRouter's cost, and records it once it appears", async () => {
  const a = await account();
  const { response } = await admit(a, "sfx");
  const provider = clip(4_000);
  const real = provider.lookupCost.bind(provider);
  let lookups = 0;
  // Not recorded yet at the first lookup, as OpenRouter on 2026-12-13.
  provider.lookupCost = async (id) => (++lookups === 1 ? null : real(id));
  const slept: number[] = [];
  await expect(
    executeAudioJob(runtime, response.job_id, {
      provider,
      store: memoryStore(),
      settings: defaultLookups,
      sleep: async (ms) => {
        slept.push(ms);
      },
      log: () => {},
    }),
  ).resolves.toEqual({ status: "completed" });
  expect(slept).toEqual([3000, 3000]);
  expect(lookups).toBe(2);
  expect((await state(response.job_id)).usage).toMatchObject({
    cost_source: "openrouter",
  });
  await expectConsistent();
});

it("skips a cost wait that would leave too little time, and records the estimate", async () => {
  const a = await account();
  const { response } = await admit(a, "sfx");
  const provider = clip(4_000);
  const start = Date.now();
  let clock = start;
  const generate = provider.generate.bind(provider);
  // The call takes 115 s of the 125 s left: no room for a 3 s wait and a lookup.
  provider.generate = async (request) => {
    const result = await generate(request);
    clock = start + 115_000;
    return result;
  };
  const slept: number[] = [];
  await expect(
    executeAudioJob(runtime, response.job_id, {
      provider,
      store: memoryStore(),
      settings: defaultLookups,
      now: () => clock,
      deadline: start + 125_000,
      sleep: async (ms) => {
        slept.push(ms);
      },
      log: () => {},
    }),
  ).resolves.toEqual({ status: "completed" });
  expect(slept).toEqual([]);
  expect(provider.calls.some((c) => c.method === "lookupCost")).toBe(false);
  expect((await state(response.job_id)).usage).toMatchObject({
    cost_source: "estimated",
  });
  await expectConsistent();
});

it("prices a timed-out Music call once OpenRouter records its cost, and refunds the job", async () => {
  const a = await account();
  const { response } = await admit(a, "bgm");
  const priced = clip(2_000);
  await priced.generate({ model: "m", prompt: "warm-up" }); // issues mock-gen-1
  const timedOut = mockAudioProvider({
    outcome: () => ({
      kind: "unknown",
      reason: "timeout",
      generationId: "mock-gen-1",
    }),
  });
  let lookups = 0;
  // Not recorded at once or after 3 s; found after 6 s.
  timedOut.lookupCost = async (id) =>
    ++lookups < 3 ? null : priced.lookupCost(id);
  const slept: number[] = [];
  await expect(
    executeAudioJob(runtime, response.job_id, {
      provider: timedOut,
      store: memoryStore(),
      settings: defaultLookups,
      sleep: async (ms) => {
        slept.push(ms);
      },
      log: () => {},
    }),
  ).resolves.toEqual({ status: "refunded" });
  expect(slept).toEqual([3000, 3000]);
  expect(await state(response.job_id)).toMatchObject({
    status: "FAILED",
    call: "FAILED",
    charged: null,
    error_code: "PROVIDER_TIMEOUT",
    cost: costWithFee(5_000 / 1e6).toString(),
  });

  // Never recorded in time: the call stays in doubt, refunded at its deadline.
  const second = await admit(a, "bgm");
  const missing = mockAudioProvider({
    outcome: () => ({
      kind: "unknown",
      reason: "timeout",
      generationId: "mock-gen-404",
    }),
  });
  missing.lookupCost = async () => null;
  await expect(
    executeAudioJob(runtime, second.response.job_id, {
      provider: missing,
      store: memoryStore(),
      settings: defaultLookups,
      sleep: async () => {},
      log: () => {},
    }),
  ).resolves.toEqual({ status: "pending" });
  expect(await state(second.response.job_id)).toMatchObject({
    status: "PROCESSING",
    call: "UNKNOWN",
    charged: null,
  });
  await expectConsistent();
});

it("replays a key only with the same length", async () => {
  const a = await account();
  const first = await admit(a, "sfx", "Rain", "len-key", 5);
  const again = await admit(a, "sfx", "Rain", "len-key", 5);
  expect(again.response.job_id).toBe(first.response.job_id);
  await expect(admit(a, "sfx", "Rain", "len-key", 6)).rejects.toMatchObject({
    code: "IDEMPOTENCY_CONFLICT",
  });
  await expect(admit(a, "sfx", "Rain", "len-key")).rejects.toMatchObject({
    code: "IDEMPOTENCY_CONFLICT",
  });
});

async function overage(job: string) {
  const { rows } = await owner.query(
    `SELECT available_delta::text, reserved_delta::text, reason_code, actor_type
     FROM credit_ledger WHERE job_id=$1 AND kind='OVERAGE'`,
    [job],
  );
  return rows;
}

async function available(org: string) {
  const { rows } = await owner.query(
    "SELECT available::text, reserved::text FROM credit_accounts WHERE org_id=$1",
    [org],
  );
  return rows[0];
}

it("keeps a Music clip longer than its hold and charges the extra length", async () => {
  const a = await account();
  const { response } = await admit(a, "bgm", "Slow ambient pads");
  expect(response.reserved_credits).toBe("1650");
  const log = vi.fn();
  await expect(
    execute(response.job_id, clip(50_000), memoryStore(), { log }),
  ).resolves.toEqual({ status: "completed" });
  // ceil(50 000 ms x 2200 / 60 000) = 1834: the 1650 hold plus 184 extra.
  expect(await state(response.job_id)).toMatchObject({
    status: "COMPLETED",
    charged: "1834",
    reason: "VERIFIED_WAV",
  });
  expect((await asset(response.job_id)).details).toMatchObject({
    duration_ms: 50_000,
    frames: 1_200_000,
  });
  expect(await overage(response.job_id)).toEqual([
    {
      available_delta: "-184",
      reserved_delta: "0",
      reason_code: "LONGER_OUTPUT",
      actor_type: "SYSTEM",
    },
  ]);
  expect(await available(a.org)).toEqual({ available: "8166", reserved: "0" });
  expect(log).toHaveBeenCalledWith(
    expect.objectContaining({
      event: "audio_generation_clip_longer",
      sent_ms: 50_000,
      max_output_ms: 45_000,
    }),
  );
  await expectConsistent();
});

it("takes the extra below zero when the balance is short, then refuses new jobs", async () => {
  const a = await account(1650n);
  const { response } = await admit(a, "bgm", "Long orchestral swell");
  await expect(execute(response.job_id, clip(120_000))).resolves.toEqual({
    status: "completed",
  });
  // 120 s = 4400 credits: the 1650 hold settles and 2750 is taken from 0.
  expect(await state(response.job_id)).toMatchObject({ charged: "4400" });
  expect(await overage(response.job_id)).toMatchObject([
    { available_delta: "-2750" },
  ]);
  expect(await available(a.org)).toEqual({ available: "-2750", reserved: "0" });
  await expect(admit(a, "sfx")).rejects.toMatchObject({
    status: 409,
    code: "INSUFFICIENT_CREDITS",
  });
  await expectConsistent();
});

it("cuts only past the provider's 6 minutes and charges at most the authorization", async () => {
  const a = await account(20_000n);
  const { response } = await admit(a, "sfx", "Endless rain");
  await expect(execute(response.job_id, clip(361_000))).resolves.toEqual({
    status: "completed",
  });
  expect(await state(response.job_id)).toMatchObject({ charged: "13200" });
  expect((await asset(response.job_id)).details).toMatchObject({
    duration_ms: 360_000,
  });
  expect(await overage(response.job_id)).toMatchObject([
    { available_delta: "-12100" },
  ]);
  await expectConsistent();
});

it("shares the 3 active jobs of an account across services", async () => {
  const a = await account(20_000n);
  await admit(a, "sfx");
  await admit(a, "bgm");
  await admit(a, "sfx");
  await expect(admit(a, "bgm")).rejects.toMatchObject({
    status: 409,
    code: "ACTIVE_JOB_LIMIT",
    message:
      "You can run up to 3 generations at a time. Wait for one to finish, then try again.",
  });
});

it("lets no other write take a balance below zero", async () => {
  const a = await account(100n);
  await expect(
    owner.query(
      "UPDATE credit_accounts SET available = available - 101 WHERE org_id=$1",
      [a.org],
    ),
  ).rejects.toMatchObject({ code: "23514" });
  await expect(
    owner.query(
      "INSERT INTO credit_accounts(org_id,available) VALUES ($1,-1)",
      [randomUUID()],
    ),
  ).rejects.toMatchObject({ code: "23514" });
});

it("refunds a rejected or throttled call without cost and logs the alarm event", async () => {
  const a = await account();
  for (const [outcome, code] of [
    [
      { kind: "rejected", status: 400, code: "bad_prompt" },
      "PROVIDER_REJECTED",
    ],
    [{ kind: "throttled", status: 429 }, "PROVIDER_THROTTLED"],
  ] as const) {
    const { response } = await admit(a, "sfx");
    const log = vi.fn();
    await expect(
      execute(response.job_id, scripted(outcome), memoryStore(), { log }),
    ).resolves.toEqual({ status: "refunded" });
    expect(await state(response.job_id)).toMatchObject({
      status: "FAILED",
      safe_error_code: "GENERATION_FAILED",
      charged: null,
      call: "FAILED",
      error_code: code,
      cost: "0",
    });
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({ event: "audio_generation_call_failed" }),
    );
  }
  await expectConsistent();
});

it("keeps the reason of a rejected call in the log and on the call", async () => {
  const a = await account();
  const { response } = await admit(a, "bgm", "Calm piano", undefined, 30);
  const log = vi.fn();
  const reason = 'Provider returned error | {"code":"InvalidParameter"}';
  await expect(
    execute(
      response.job_id,
      scripted({ kind: "rejected", status: 400, code: "400", message: reason }),
      memoryStore(),
      { log },
    ),
  ).resolves.toEqual({ status: "refunded" });
  expect(log).toHaveBeenCalledWith(
    expect.objectContaining({
      event: "audio_generation_call_failed",
      code: "400",
      message: reason,
    }),
  );
  expect(await state(response.job_id)).toMatchObject({
    status: "FAILED",
    error_code: "PROVIDER_REJECTED",
    usage: { error_message: reason },
  });
  await expectConsistent();
});

it("records an unusable or unstorable clip as failed with its provider cost", async () => {
  const a = await account();
  // A store that never keeps the object.
  const { response } = await admit(a, "sfx");
  const broken = {
    put: async () => {},
    read: async () => undefined,
  };
  await expect(
    execute(response.job_id, clip(5_000), broken as never),
  ).resolves.toEqual({ status: "refunded" });
  expect(await state(response.job_id)).toMatchObject({
    status: "FAILED",
    charged: null,
    error_code: "OUTPUT_STORE_FAILED",
    cost: costWithFee(12_500 / 1e6).toString(),
  });

  // A started response that broke off: its id prices it, the job refunds.
  const second = await admit(a, "sfx");
  const provider = clip(2_000);
  await provider.generate({ model: "m", prompt: "warm-up" }); // issues mock-gen-1
  const unknown = mockAudioProvider({
    outcome: () => ({
      kind: "unknown",
      reason: "malformed",
      generationId: "mock-gen-1",
    }),
  });
  unknown.lookupCost = provider.lookupCost;
  await expect(execute(second.response.job_id, unknown)).resolves.toEqual({
    status: "refunded",
  });
  expect(await state(second.response.job_id)).toMatchObject({
    status: "FAILED",
    error_code: "PROVIDER_OUTPUT_INVALID",
    cost: costWithFee(5_000 / 1e6).toString(),
  });
  await expectConsistent();
});

it("keeps a call without a generation id in doubt, and pauses OpenRouter on a credential error", async () => {
  const a = await account();
  const { response } = await admit(a, "sfx");
  await expect(
    execute(
      response.job_id,
      scripted({ kind: "unknown", reason: "timeout", generationId: null }),
    ),
  ).resolves.toEqual({ status: "pending" });
  expect(await state(response.job_id)).toMatchObject({
    status: "PROCESSING",
    call: "UNKNOWN",
  });

  const b = await account();
  const paused = await admit(b, "bgm");
  await expect(
    execute(
      paused.response.job_id,
      scripted({ kind: "credential", status: 401 }),
    ),
  ).resolves.toEqual({ status: "refunded" });
  expect(await state(paused.response.job_id)).toMatchObject({
    status: "FAILED",
    error_code: "PROVIDER_CREDENTIAL_ERROR",
    safe_error_code: "PROVIDER_UNAVAILABLE",
  });
  try {
    await expect(admit(b, "bgm")).rejects.toMatchObject({
      status: 503,
      code: "PROVIDER_UNAVAILABLE",
      message:
        "Sound effects and Music are temporarily unavailable. Try again in 15 minutes or contact your admin.",
    });
  } finally {
    await owner.query(
      "UPDATE provider_controls SET enabled=true, paused_reason=NULL, paused_at=NULL WHERE provider='openrouter'",
    );
  }
});

it("makes no call without a provider or without time for one", async () => {
  const a = await account();
  const { response } = await admit(a, "sfx");
  await expect(execute(response.job_id, undefined)).resolves.toEqual({
    status: "provider_disabled",
  });
  const provider = clip(1_000);
  await expect(
    execute(response.job_id, provider, memoryStore(), {
      deadline: Date.now() + 60_000,
    }),
  ).resolves.toEqual({ status: "deferred" });
  expect(provider.calls).toEqual([]);
  expect((await state(response.job_id)).status).toBe("ACCEPTED");
  await expect(execute(response.job_id, provider)).resolves.toEqual({
    status: "completed",
  });
});

it("reconciles a stored clip whose asset was not recorded, without a provider call", async () => {
  const a = await account();
  const { response } = await admit(a, "sfx");
  const job = response.job_id;
  const { claim } = (
    await runtime.query("SELECT begin_item_job($1,180,1000000) AS claim", [job])
  ).rows[0];
  await runtime.query("SELECT begin_item_call($1,$2,$3,0,180)", [
    job,
    claim.attempt_id,
    claim.token,
  ]);
  const store = memoryStore();
  const pcm = Buffer.alloc(24_000 * 2 * 3); // 3 s of silence
  const { wav } = pcmToWav(pcm, { sampleRate: 24_000, channels: 1 }, 1e9);
  await store.put(audioOriginalKey(a.org, job, claim.attempt_id), wav);
  await runtime.query(
    "SELECT record_item_call_cost($1,$2,$3,0,'succeeded','gen-x',7913,NULL,NULL)",
    [job, claim.attempt_id, claim.token],
  );
  // The run is lost: its lease lapses and repair moves the job to RECONCILING.
  await owner.query(
    "UPDATE jobs SET lease_expires_at = now() - interval '1 second' WHERE id=$1",
    [job],
  );
  const repaired = await repairItemJobs(runtime, undefined, {
    batch: 5,
    cooldown: 60,
    reconciliationMinutes: 15,
  });
  expect(repaired).toMatchObject({ reconciling: 1 });
  expect((await state(job)).status).toBe("RECONCILING");
  await expect(execute(job, undefined, store)).resolves.toEqual({
    status: "completed",
  });
  expect(await state(job)).toMatchObject({
    status: "COMPLETED",
    charged: "110",
  });
  expect((await asset(job)).details).toMatchObject({ duration_ms: 3_000 });
  await expectConsistent();
});

it("still sends Sound effects and Music while new voice designs are paused", async () => {
  const a = await account();
  const sfx = await admit(a, "sfx");
  const bgm = await admit(a, "bgm");
  const send = vi.fn(async (_jobId: string) => undefined);
  const repaired = await repairItemJobs(runtime, send, {
    batch: 50,
    cooldown: 60,
    reconciliationMinutes: 15,
    recoveryOnly: true,
  });
  expect(repaired).toMatchObject({ failed: 0 });
  const sent = send.mock.calls.map(([id]) => id);
  expect(sent).toContain(sfx.response.job_id);
  expect(sent).toContain(bgm.response.job_id);
  // Close both (refunded) so later repairs in this file do not see them.
  for (const { response } of [sfx, bgm])
    await runtime.query("SELECT resolve_item_dead_letter($1)", [
      response.job_id,
    ]);
  await expectConsistent();
});

it("starts a Music call only with 195 s left, keeps a short-of-time job queued, and leases audio jobs for 300 s", async () => {
  const a = await account();
  const bgm = await admit(a, "bgm");
  const sfx = await admit(a, "sfx");
  // While the call runs, how long the job's lease has left.
  const leases: number[] = [];
  const openProvider = vi.fn(async () => {
    const base = clip(1_000);
    return {
      ...base,
      generate: async (request: Parameters<typeof base.generate>[0]) => {
        const { rows } = await owner.query(
          "SELECT round(extract(epoch FROM lease_expires_at - clock_timestamp()))::int AS s FROM jobs WHERE status='PROCESSING' AND lease_expires_at IS NOT NULL ORDER BY updated_at DESC LIMIT 1",
        );
        leases.push(rows[0].s);
        return base.generate(request);
      },
    };
  });
  const worker = audioGenerationWorker({
    services: ["sfx", "bgm"],
    openProvider,
    openStore: async () => memoryStore(),
    settings: () => audioWorkerSettings({}),
  });
  // 150 s left: too little for a Music run (180 s call + 15 s), enough for
  // Sound effects (110 s + 15 s).
  const soon = Date.now() + 150_000;
  await expect(worker.run(runtime, bgm.response.job_id, soon)).resolves.toEqual(
    { status: "deferred" },
  );
  // Not begun: still ACCEPTED and held, no call, nothing charged or refunded.
  expect(await state(bgm.response.job_id)).toMatchObject({
    status: "ACCEPTED",
    call: null,
    charged: null,
    reason: null,
  });
  await expect(worker.run(runtime, sfx.response.job_id, soon)).resolves.toEqual(
    { status: "completed" },
  );
  // With enough time the deferred Music job runs on its next delivery.
  await expect(
    worker.run(runtime, bgm.response.job_id, Date.now() + 230_000),
  ).resolves.toEqual({ status: "completed" });
  expect(await state(bgm.response.job_id)).toMatchObject({
    status: "COMPLETED",
    charged: "37",
  });
  // Both calls ran under the 300 s audio lease (longer than the 240 s Worker).
  expect(leases).toHaveLength(2);
  for (const left of leases) expect(left).toBeGreaterThan(290);
  await expectConsistent();
  // Each completed run waits out the Worker's 3 s + 3 s cost lookups.
}, 30_000);

it("runs only the services it was given and resolves dead letters", async () => {
  const a = await account();
  const sfx = await admit(a, "sfx");
  const bgm = await admit(a, "bgm");
  const openProvider = vi.fn(async () => clip(1_000));
  const worker = audioGenerationWorker({
    services: ["sfx"],
    openProvider,
    openStore: async () => memoryStore(),
    settings: () => ({
      ...audioWorkerSettings({}),
      callReserveMs: 1,
    }),
  });
  await expect(worker.run(runtime, bgm.response.job_id)).resolves.toEqual({
    status: "skipped",
  });
  expect(openProvider).not.toHaveBeenCalled();
  await expect(worker.run(runtime, sfx.response.job_id)).resolves.toEqual({
    status: "completed",
  });
  expect(openProvider).toHaveBeenCalledWith("sfx", expect.anything());
  // An ACCEPTED job that dead-letters is refunded.
  await expect(
    worker.deadLetter(runtime, bgm.response.job_id),
  ).resolves.toMatch(/REFUNDED|RELEASED|FAILED|refunded/i);
  expect((await state(bgm.response.job_id)).charged).toBeNull();
  await expectConsistent();
});
