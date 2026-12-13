/* eslint-disable @typescript-eslint/no-explicit-any -- response bodies */
// SFX and Music through the HTTP API against a fresh database: the catalog,
// estimates, admission with its item dispatch, the job and its clip in the
// library (with the clip's service and the service filter). The Worker step
// is the executor with the mock provider and an in-memory store.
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
import { mockAudioProvider } from "../../src/integrations/openrouter/audio-mock.js";
import { admissionSettings } from "../../src/modules/jobs/replay.js";
import { executeAudioJob } from "../../src/services/audio-generation/execute.js";
import { phase2Caller } from "../unit/helpers/assets.helpers.js";
import { BASE_CLAIMS, type EventOptions } from "../unit/helpers/apigw.js";
import { memoryStore } from "../unit/helpers/dialogue-execution.helpers.js";

const database = "sfx_music_api_test_" + randomBytes(8).toString("hex");
const model = "bytedance-seed/seed-audio-1-5";

let marker: Pool;
let owner: Pool;
let runtime: Pool;
let created = false;
let caller = "";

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

type Account = { org: string; user: string; sub: string };

async function account(): Promise<Account> {
  const org = randomUUID();
  const user = randomUUID();
  const sub = "sfx-api-" + user;
  await transaction(owner, async (db) => {
    await db.query(
      "INSERT INTO organizations(id,kind,name) VALUES ($1,'PERSONAL','SFX API test')",
      [org],
    );
    await db.query(
      "INSERT INTO users(id,org_id,issuer,auth_sub) VALUES ($1,$2,$3,$4)",
      [user, org, BASE_CLAIMS.iss, sub],
    );
    await db.query(
      "INSERT INTO memberships(org_id,user_id,role) VALUES ($1,$2,'OWNER')",
      [org, user],
    );
    await db.query(
      "INSERT INTO credit_accounts(org_id,available) VALUES ($1,10000)",
      [org],
    );
    await db.query(
      `INSERT INTO credit_ledger(org_id,kind,available_delta,reserved_delta,operation_key,
         actor_type,actor_user_id,reason_code)
       VALUES ($1,'GRANT',10000,0,$2,'ADMIN',$3,'TEST_GRANT')`,
      [org, "grant:" + org, user],
    );
  });
  return { org, user, sub };
}

const dispatch = vi.fn(async () => undefined);
let accepting = true;
const app = phase2Caller({
  pool: undefined,
  database: async () => runtime,
  currentClaims: () => ({ ...BASE_CLAIMS, sub: caller }),
  admission: async () => ({
    digests: { current: 1, keys: new Map([[1, randomBytes(32)]]) },
    settings: admissionSettings.parse({}),
  }),
  dispatch: dispatch as any,
  serviceEnabled: async () => accepting,
});
function as(a: Account, options: EventOptions) {
  caller = a.sub;
  return app(options);
}
const at = (a: Account, rest: string) => `/v1/orgs/${a.org}${rest}`;
const post = (
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
): EventOptions => ({ method: "POST", path, body, headers });

it("lists Seed Audio for sfx and bgm in the catalog", async () => {
  const a = await account();
  const res = await as(a, { path: at(a, "/catalog") });
  expect(res.status).toBe(200);
  const byService = Object.fromEntries(
    res.body.services.map((entry: any) => [entry.service, entry]),
  );
  expect(byService.sfx).toEqual({
    service: "sfx",
    enabled: true,
    models: [
      {
        id: model,
        label: "Seed Audio 1.5",
        summary: "Sound effects from a description",
        billing_unit: "minute",
        credits_per_unit: "2200",
        limits: {
          prompt: { min: 3, max: 1000 },
          max_output_ms: 30_000,
          duration_seconds: { min: 1, max: 40 },
          padding_seconds: 5,
        },
      },
    ],
  });
  expect(byService.bgm.models[0].limits).toMatchObject({
    max_output_ms: 45_000,
    duration_seconds: { min: 20, max: 180 },
    padding_seconds: 10,
  });
});

it("admits a 10 000-character Music prompt in any script, and refuses a longer one", async () => {
  const a = await account();
  // 10 000 three-byte characters: a 30 KB body, past the 16 KB default.
  const prompt = "ह".repeat(10_000);
  const admitted = await as(
    a,
    post(
      at(a, "/jobs"),
      { service: "bgm", prompt, max_authorized_credits: "13200" },
      { "Idempotency-Key": "bgm-long-" + randomUUID() },
    ),
  );
  expect(admitted.status).toBe(202);
  const { rows } = await owner.query(
    "SELECT length(normalized_input->>'prompt') AS chars FROM jobs WHERE id=$1",
    [admitted.body.job_id],
  );
  expect(rows[0].chars).toBe(10_000);
  const longer = await as(
    a,
    post(at(a, "/estimates"), { service: "bgm", prompt: prompt + "ह" }),
  );
  expect(longer.status).toBe(400);
  const sfx = await as(
    a,
    post(at(a, "/estimates"), { service: "sfx", prompt: "x".repeat(1001) }),
  );
  expect(sfx.status).toBe(400);
});

it("estimates and admits a chosen length, and refuses one out of range", async () => {
  const a = await account();
  const estimate = await as(
    a,
    post(at(a, "/estimates"), {
      service: "bgm",
      prompt: "Slow piano",
      duration_seconds: 60,
    }),
  );
  expect(estimate.status).toBe(200);
  // 60 s asked, 70 s held: ceil(70 000 x 2200 / 60 000) = 2567.
  expect(estimate.body).toMatchObject({
    estimated_credits: "2567",
    max_credits: "13200",
    max_output_ms: 70_000,
  });
  for (const [service, duration_seconds] of [
    ["sfx", 0],
    ["sfx", 41],
    ["bgm", 19],
    ["bgm", 181],
    ["sfx", 2.5],
  ] as const) {
    const refused = await as(
      a,
      post(at(a, "/estimates"), { service, prompt: "Rain", duration_seconds }),
    );
    expect(refused.status, `${service} ${duration_seconds}`).toBe(400);
  }
  const admitted = await as(
    a,
    post(
      at(a, "/jobs"),
      {
        service: "sfx",
        prompt: "Dog bark",
        duration_seconds: 3,
        max_authorized_credits: "13200",
      },
      { "Idempotency-Key": "sfx-len-" + randomUUID() },
    ),
  );
  expect(admitted.status).toBe(202);
  // 3 s asked, 8 s held: 294 credits.
  expect(admitted.body.reserved_credits).toBe("294");
  const job = await as(a, { path: at(a, `/jobs/${admitted.body.job_id}`) });
  expect(job.body.held_output_ms).toBe(8_000);
});

it("estimates, admits, runs and lists a sound effect", async () => {
  const a = await account();
  const estimate = await as(
    a,
    post(at(a, "/estimates"), { service: "sfx", prompt: "Glass shatters" }),
  );
  expect(estimate.status).toBe(200);
  expect(estimate.body).toEqual({
    estimated_credits: "1100",
    max_credits: "13200",
    pricing_version: 1,
    credits_per_minute: "2200",
    max_output_ms: 30_000,
    provider_max_output_ms: 360_000,
  });
  // A body with a field of another service is refused, not routed elsewhere.
  const bad = await as(
    a,
    post(at(a, "/estimates"), {
      service: "sfx",
      prompt: "Glass shatters",
      model,
    }),
  );
  expect(bad.status).toBe(400);

  const key = "sfx-" + randomUUID();
  const admitted = await as(
    a,
    post(
      at(a, "/jobs"),
      {
        service: "sfx",
        prompt: "Glass shatters",
        max_authorized_credits: "13200",
      },
      { "Idempotency-Key": key },
    ),
  );
  expect(admitted.status).toBe(202);
  expect(admitted.body).toMatchObject({
    status: "ACCEPTED",
    reserved_credits: "1100",
    service: "sfx",
  });
  const job = admitted.body.job_id;
  expect(dispatch).toHaveBeenCalledWith(expect.anything(), a.org, job, "item");

  await expect(
    executeAudioJob(runtime, job, {
      provider: mockAudioProvider({ durationMs: () => 6_000 }),
      store: memoryStore(),
      settings: {
        leaseSeconds: 180,
        ceilingMicroUsd: 1_000_000n,
        callReserveMs: 1,
        costLookupDelaysMs: [0],
      },
      log: () => {},
    }),
  ).resolves.toEqual({ status: "completed" });

  const status = await as(a, { path: at(a, `/jobs/${job}`) });
  expect(status.body).toMatchObject({
    service: "sfx",
    status: "COMPLETED",
    charged_credits: "220",
    held_output_ms: 30_000,
  });
  const clips = await as(a, {
    path: at(a, "/assets"),
    query: { service: "sfx,bgm" },
  });
  expect(clips.status, JSON.stringify(clips.body)).toBe(200);
  expect(clips.body.items).toHaveLength(1);
  expect(clips.body.items[0]).toMatchObject({
    job_id: job,
    service: "sfx",
    title: "Sound effect",
    duration_ms: "6000",
    overage_credits: null,
    held_output_ms: 30_000,
    voices: null, // only speech clips name their voices
  });
  const speech = await as(a, {
    path: at(a, "/assets"),
    query: { service: "tts" },
  });
  expect(speech.body.items).toEqual([]);
  const one = await as(a, { path: at(a, `/assets/${clips.body.items[0].id}`) });
  expect(one.body.service).toBe("sfx");
  const jobs = await as(a, { path: at(a, "/jobs"), query: { service: "sfx" } });
  expect(jobs.body.items.map((j: any) => j.id)).toEqual([job]);
  // The status filter counts the account's active jobs: this one is done.
  const done = await as(a, {
    path: at(a, "/jobs"),
    query: { status: "COMPLETED" },
  });
  expect(done.body.items.map((j: any) => j.id)).toEqual([job]);
  const active = await as(a, {
    path: at(a, "/jobs"),
    query: { status: "ACCEPTED,PROCESSING" },
  });
  expect(active.body.items).toEqual([]);
  const badStatus = await as(a, {
    path: at(a, "/jobs"),
    query: { status: "accepted" },
  });
  expect(badStatus.status).toBe(400);
  const invalid = await as(a, {
    path: at(a, "/assets"),
    query: { service: "SFX" },
  });
  expect(invalid.status).toBe(400);
});

it("refuses a new job with 503 SERVICE_DISABLED while the service is off", async () => {
  const a = await account();
  accepting = false;
  try {
    const res = await as(
      a,
      post(
        at(a, "/jobs"),
        {
          service: "bgm",
          prompt: "Calm piano",
          max_authorized_credits: "1650",
        },
        { "Idempotency-Key": "bgm-" + randomUUID() },
      ),
    );
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe("SERVICE_DISABLED");
  } finally {
    accepting = true;
  }
});

it("shows a balance below zero and the last extra charge after a long clip", async () => {
  const a = await account();
  const fresh = await as(a, { path: at(a, "/credits/balance") });
  expect(fresh.body).toEqual({
    available: "10000",
    reserved: "0",
    last_overage: null,
  });
  const admitted = await as(
    a,
    post(
      at(a, "/jobs"),
      {
        service: "sfx",
        prompt: "Rain that never stops",
        max_authorized_credits: "13200",
      },
      { "Idempotency-Key": "sfx-" + randomUUID() },
    ),
  );
  const job = admitted.body.job_id;
  await expect(
    executeAudioJob(runtime, job, {
      provider: mockAudioProvider({ durationMs: () => 360_000 }),
      store: memoryStore(),
      settings: {
        leaseSeconds: 180,
        ceilingMicroUsd: 1_000_000n,
        callReserveMs: 1,
        costLookupDelaysMs: [0],
      },
      log: () => {},
    }),
  ).resolves.toEqual({ status: "completed" });
  const status = await as(a, { path: at(a, `/jobs/${job}`) });
  expect(status.body).toMatchObject({
    reserved_credits: "1100",
    charged_credits: "13200",
    held_output_ms: 30_000,
  });
  const clips = await as(a, {
    path: at(a, "/assets"),
    query: { service: "sfx" },
  });
  expect(clips.body.items[0]).toMatchObject({
    job_id: job,
    duration_ms: "360000",
    overage_credits: "12100",
    held_output_ms: 30_000,
  });
  // 10 000 - 1100 held - 12 100 extra.
  const balance = await as(a, { path: at(a, "/credits/balance") });
  expect(balance.status).toBe(200);
  expect(balance.body).toMatchObject({
    available: "-3200",
    reserved: "0",
    last_overage: { job_id: job, service: "sfx", credits: "12100" },
  });
  expect(balance.body.last_overage.created_at).toMatch(
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/,
  );
});
