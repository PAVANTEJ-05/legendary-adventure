// Voice design estimate and admission through the API on the real SQL path
// (services/voice-design, migration 0023). A throwaway database is migrated
// 0000..0023 with the runtime grants, as in voice-design-db.test.ts; the API
// runs as film_runtime, the owner role only builds fixtures.
import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import type { Pool } from "pg";
import request from "supertest";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { grantLocalRuntime } from "../../scripts/local-runtime-grants.js";
import { disposablePool } from "../../scripts/local-target.js";
import { createApp } from "../../src/app.js";
import { createPool } from "../../src/database/client.js";
import type { Phase2Dependencies } from "../../src/phase2/api.js";
import { voiceDesignDigest } from "../../src/services/voice-design/admit.js";
import {
  defaultItemExposureMicroUsd,
  defaultVoiceDesignRates,
} from "../../src/services/voice-design/estimate.js";

const issuer = "http://127.0.0.1:5001";
const scope = "film-assets/access";
const model = "gemini-3.8-flash-tts";
const digests = { current: 1, keys: new Map([[1, randomBytes(32)]]) };
const database = "voice_design_admission_" + randomBytes(8).toString("hex");
const body = {
  service: "voice_design" as const,
  name: "Warm narrator",
  description: "A warm, calm narrator with a low, steady voice.",
  gender: "female",
  language_code: "en-US",
  variants: 2,
};
let marker: Pool;
let owner: Pool;
let runtime: Pool;
let created = false;
let rule: string;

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
  rule = (
    await owner.query<{ id: string }>(
      `INSERT INTO pricing_rules(service,provider,model,billing_unit,enabled)
       VALUES ('voice_design','gemini',$1,'PER_ITEM',true) RETURNING id`,
      [model],
    )
  ).rows[0].id;
  // The seed.ts launch version: 1200 credits per sample, max_items 3.
  await owner.query(
    `INSERT INTO pricing_rule_ledger(pricing_rule_id,version,credits_per_unit,output_ms_per_input_token,
       provider_cost_micro_usd_per_unit,estimation_policy,created_at)
     VALUES ($1,1,1200,NULL,20000,$2,now() - interval '1 minute')`,
    [rule, { max_items: 3, voice_provider_slots: 200 }],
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

/** A new user and personal org through the API, with credits granted. */
async function fixture(credits = "20000") {
  const sub = randomUUID();
  const dispatch = vi.fn(async () => {});
  const options: Phase2Dependencies = {
    pool: runtime,
    issuer,
    clientId: "film-local",
    scope,
    currentClaims: () => ({
      iss: issuer,
      sub,
      client_id: "film-local",
      scope,
      token_use: "access",
    }),
    admission: async () => ({
      settings: {
        JOB_DISPATCH_DEADLINE_MINUTES: 30,
        MAX_RECONCILING_JOBS_PER_ORG: 2,
      },
      digests,
    }),
    dispatch,
  };
  const app = request(createApp(() => {}, options));
  const me = (await app.get("/v1/me").expect(200)).body as {
    id: string;
    org_id: string;
  };
  await owner.query("INSERT INTO platform_admins(user_id) VALUES ($1)", [
    me.id,
  ]);
  await app
    .post("/v1/admin/orgs/" + me.org_id + "/credits/grants")
    .set("Idempotency-Key", "grant-" + sub)
    .send({ credits, reason: "Voice design admission test" })
    .expect(200);
  const path = "/v1/orgs/" + me.org_id;
  const admit = (key: string, change: Record<string, unknown> = {}) =>
    app
      .post(path + "/jobs")
      .set("Idempotency-Key", key)
      .send({ ...body, max_authorized_credits: "2400", ...change });
  return { app, org: me.org_id, user: me.id, path, admit, dispatch };
}

async function balance(org: string) {
  return (
    await owner.query<{ available: string; reserved: string }>(
      "SELECT available::text,reserved::text FROM credit_accounts WHERE org_id=$1",
      [org],
    )
  ).rows[0];
}

it("quotes 1200 credits per variant", async () => {
  const { app, path } = await fixture();
  const quote = await app
    .post(path + "/estimates")
    .send({ ...body, variants: 3 })
    .expect(200);
  expect(quote.body).toEqual({
    estimated_credits: "3600",
    max_credits: "3600",
    pricing_version: 1,
    per_item_credits: "1200",
    variants: 3,
  });
});

it("admits a schema 3 job that reserves credits, replays, and is claimable and beginnable", async () => {
  const { org, user, admit, dispatch } = await fixture();
  const first = await admit("vd-1").expect(202);
  expect(first.body).toMatchObject({
    status: "ACCEPTED",
    settlement_status: "RESERVED",
    reserved_credits: "2400",
    service: "voice_design",
  });
  const job = first.body.job_id as string;
  // Dispatched once as a per-item job (the spy sends nothing).
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect((dispatch.mock.calls[0] as unknown[]).slice(1)).toEqual([
    org,
    job,
    "item",
  ]);

  const row = (
    await owner.query(
      `SELECT service,status,normalized_input,billing_details,reserved_credits::text,
              max_authorized_credits::text,pricing_rule_id,pricing_version,request_digest,
              digest_key_version,original_input
       FROM jobs WHERE id=$1`,
      [job],
    )
  ).rows[0];
  expect(row).toMatchObject({
    service: "voice_design",
    status: "ACCEPTED",
    reserved_credits: "2400",
    max_authorized_credits: "2400",
    pricing_rule_id: rule,
    pricing_version: 1,
    digest_key_version: 1,
  });
  expect(row.normalized_input).toEqual({
    name: body.name,
    description: body.description,
    gender: "female",
    language_code: "en-US",
    base_voice: null,
  });
  expect(row.billing_details).toEqual({
    schema_version: 3,
    provider: "gemini",
    model,
    items: 2,
    item_exposure_micro_usd: defaultItemExposureMicroUsd,
    rates: defaultVoiceDesignRates,
  });
  expect(row.request_digest).toBe(
    voiceDesignDigest(
      digests,
      1,
      { org, user, key: "vd-1" },
      { ...body, gender: "female", max_authorized_credits: "2400" },
    ),
  );
  expect(await balance(org)).toEqual({ available: "17600", reserved: "2400" });

  // Idempotent replay: same job, no second hold and no second dispatch.
  const replay = await admit("vd-1").expect(202);
  expect(replay.body).toEqual(first.body);
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect(await balance(org)).toEqual({ available: "17600", reserved: "2400" });
  // The same key with another request conflicts.
  const conflict = await admit("vd-1", { variants: 1 }).expect(409);
  expect(conflict.body.error.code).toBe("IDEMPOTENCY_CONFLICT");

  // Dispatchable later (Worker slice): the per-item functions accept the row.
  const ticket = (
    await runtime.query<{ t: string | null }>(
      "SELECT claim_item_dispatch($1,30)::text AS t",
      [job],
    )
  ).rows[0].t;
  expect(ticket).not.toBeNull();
  const begun = (
    await runtime.query<{ r: { items: number; service: string } | null }>(
      "SELECT begin_item_job($1,300,1000000) AS r",
      [job],
    )
  ).rows[0].r;
  expect(begun).toMatchObject({ items: 2, service: "voice_design" });
  const calls = await owner.query(
    "SELECT ordinal,state,hold_micro_usd::text FROM job_calls WHERE job_id=$1 ORDER BY ordinal",
    [job],
  );
  expect(calls.rows).toEqual([
    {
      ordinal: 0,
      state: "PLANNED",
      hold_micro_usd: defaultItemExposureMicroUsd,
    },
    {
      ordinal: 1,
      state: "PLANNED",
      hold_micro_usd: defaultItemExposureMicroUsd,
    },
  ]);
});

it("refuses a 4th active job with ACTIVE_JOB_LIMIT and holds nothing for it", async () => {
  const { org, admit } = await fixture();
  for (const key of ["a1", "a2", "a3"]) await admit(key).expect(202);
  const fourth = await admit("a4").expect(409);
  expect(fourth.body.error.code).toBe("ACTIVE_JOB_LIMIT");
  const { rows } = await owner.query(
    "SELECT count(*)::int AS n FROM jobs WHERE org_id=$1",
    [org],
  );
  expect(rows[0].n).toBe(3);
  expect(await balance(org)).toEqual({ available: "12800", reserved: "7200" });
});

it("maps check_voice_capacity's org limit to 409 ORG_VOICE_LIMIT", async () => {
  const { org, user, admit } = await fixture();
  // An accepted design job of 49 variants counts toward the org's 50.
  await owner.query(
    `INSERT INTO jobs (org_id,requested_by,service,normalized_input,request_digest,digest_key_version,
       idempotency_key,pricing_rule_id,pricing_version,reserved_credits,max_authorized_credits,
       billing_details,dispatch_deadline)
     VALUES ($1,$2,'voice_design',$3,'digest',1,'seed-49',$4,1,58800,58800,$5,
       clock_timestamp() + interval '30 minutes')`,
    [
      org,
      user,
      { ...body, variants: undefined },
      rule,
      {
        schema_version: 3,
        provider: "gemini",
        model,
        items: 49,
        item_exposure_micro_usd: "1",
        rates: defaultVoiceDesignRates,
      },
    ],
  );
  const refused = await admit("cap-1").expect(409);
  expect(refused.body.error.code).toBe("ORG_VOICE_LIMIT");
  // One variant still fits (49 + 1 = 50).
  await admit("cap-2", { variants: 1, max_authorized_credits: "1200" }).expect(
    202,
  );
});

it("refuses an unusable stored base voice and admits a prebuilt one", async () => {
  const { admit } = await fixture();
  const refused = await admit("bv-1", { base_voice: "voice_missing" }).expect(
    400,
  );
  expect(refused.body.error.code).toBe("BASE_VOICE_UNAVAILABLE");
  const ok = await admit("bv-2", { base_voice: "Puck" }).expect(202);
  const { rows } = await owner.query(
    "SELECT normalized_input->>'base_voice' AS base FROM jobs WHERE id=$1",
    [ok.body.job_id],
  );
  expect(rows[0].base).toBe("Puck");
});

it("refuses an authorization below the quote and too few credits", async () => {
  const { admit } = await fixture("2000");
  const low = await admit("cr-1", { max_authorized_credits: "2399" }).expect(
    409,
  );
  expect(low.body.error.code).toBe("ESTIMATE_CHANGED");
  expect(low.body.error.estimate).toMatchObject({ max_credits: "2400" });
  const poor = await admit("cr-2").expect(409);
  expect(poor.body.error.code).toBe("INSUFFICIENT_CREDITS");
});

it("refuses a disabled rule with PRICING_UNAVAILABLE", async () => {
  const { app, path, admit } = await fixture();
  await owner.query("UPDATE pricing_rules SET enabled=false WHERE id=$1", [
    rule,
  ]);
  try {
    const quote = await app
      .post(path + "/estimates")
      .send(body)
      .expect(503);
    expect(quote.body.error.code).toBe("PRICING_UNAVAILABLE");
    const job = await admit("off-1").expect(503);
    expect(job.body.error.code).toBe("PRICING_UNAVAILABLE");
  } finally {
    await owner.query("UPDATE pricing_rules SET enabled=true WHERE id=$1", [
      rule,
    ]);
  }
});

// Last: it adds a pricing version that lowers the provider's voice slots.
it("maps the provider voice limit to 409 PROVIDER_VOICE_LIMIT and refuses variants above max_items", async () => {
  const { app, path, admit } = await fixture();
  await owner.query(
    `INSERT INTO pricing_rule_ledger(pricing_rule_id,version,credits_per_unit,output_ms_per_input_token,
       provider_cost_micro_usd_per_unit,estimation_policy,created_at)
     VALUES ($1,2,1200,NULL,20000,$2,now() - interval '1 second')`,
    [rule, { max_items: 2, voice_provider_slots: 1 }],
  );
  const refused = await admit("pv-1").expect(409);
  expect(refused.body.error.code).toBe("PROVIDER_VOICE_LIMIT");
  const tooMany = await app
    .post(path + "/estimates")
    .send({ ...body, variants: 3 })
    .expect(400);
  expect(tooMany.body.error.code).toBe("MODEL_INPUT_LIMIT");
});
