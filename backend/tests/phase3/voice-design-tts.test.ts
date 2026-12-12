// Slice 6 of voice design, database level: resolveVoice / resolveDialogueVoices
// against the real find_usable_voice, and recording a designed voice's use
// (record_voice_use, record_voice_expiry) after a TTS or dialogue job settled.
// A throwaway database is migrated 0000..0023 with the runtime grants, as in
// voice-design-db.test.ts; the runtime role (film_runtime) makes every call.
import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import type { Pool } from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { grantLocalRuntime } from "../../scripts/local-runtime-grants.js";
import { disposablePool } from "../../scripts/local-target.js";
import { ApiError } from "../../src/common/api-error.js";
import { createPool, transaction } from "../../src/database/client.js";
import {
  recordDesignedVoiceUse,
  recordVoiceUse,
  resolveDialogueVoices,
  resolveVoice,
} from "../../src/services/voice-design/resolve-voice.js";

const database = "voice_design_tts_test_" + randomBytes(8).toString("hex");
const model = "gemini-3.8-flash-tts" as const;
const description = "A warm, calm narrator with a low, steady voice.";
const gemini = { model, voices: ["Kore", "Puck"] };

let marker: Pool;
let owner: Pool;
let runtime: Pool;
let created = false;
let voiceRule: string;
let ttsRule: string;
let globalVoice: { id: string; voice_id: string };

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
     VALUES ($1,1,1200,NULL,0,$2,now() - interval '1 minute')`,
    [voiceRule, { max_items: 3, voice_provider_slots: 200 }],
  );
  ttsRule = (
    await owner.query<{ id: string }>(
      `INSERT INTO pricing_rules(service,provider,model,billing_unit,enabled)
       VALUES ('tts','gemini',$1,'PER_OUTPUT_MINUTE',true) RETURNING id`,
      [model],
    )
  ).rows[0].id;
  await owner.query(
    `INSERT INTO pricing_rule_ledger(pricing_rule_id,version,credits_per_unit,output_ms_per_input_token,
       provider_cost_micro_usd_per_unit,created_at)
     VALUES ($1,1,500,550,0,now() - interval '1 minute')`,
    [ttsRule],
  );
  const admin = await account();
  await owner.query("INSERT INTO platform_admins(user_id) VALUES ($1)", [
    admin.user,
  ]);
  const providerId = "voice_g" + randomBytes(6).toString("hex");
  globalVoice = {
    voice_id: providerId,
    id: (
      await runtime.query<{ r: string }>(
        "SELECT import_global_voice($1,'gemini',$2,$3,'Ember 2',$4,'female','en-US',$5,NULL,NULL,NULL,NULL) AS r",
        [
          admin.user,
          providerId,
          "models/" + model,
          description,
          new Date(Date.now() + 30 * 86_400_000).toISOString(),
        ],
      )
    ).rows[0].r,
  };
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

async function account(): Promise<Account> {
  const org = randomUUID();
  const user = randomUUID();
  await transaction(owner, async (db) => {
    await db.query(
      "INSERT INTO organizations(id,kind,name) VALUES ($1,'PERSONAL','Voice TTS test')",
      [org],
    );
    await db.query(
      "INSERT INTO users(id,org_id,issuer,auth_sub) VALUES ($1,$2,'voice-tts-test',$3)",
      [user, org, user],
    );
    await db.query(
      "INSERT INTO memberships(org_id,user_id,role) VALUES ($1,$2,'OWNER')",
      [org, user],
    );
  });
  return { org, user };
}

/**
 * One designed voice of the org in the given status, made outside the job flow
 * (as voice-design-db.test.ts stocks them), with a provider id voice_...
 */
async function orgVoice(a: Account, status = "ACTIVE") {
  const job = randomUUID();
  const attempt = randomUUID();
  const providerId = "voice_s" + randomBytes(6).toString("hex");
  const id = await transaction(owner, async (db) => {
    await db.query(
      `INSERT INTO jobs (id,org_id,requested_by,service,normalized_input,request_digest,digest_key_version,
         idempotency_key,pricing_rule_id,pricing_version,reserved_credits,max_authorized_credits,
         billing_details,dispatch_deadline,status,charged_credits,finished_at)
       VALUES ($1,$2,$3,'voice_design',$4,'digest',1,$5,$6,1,1200,1200,$7,now(),'COMPLETED',1200,now())`,
      [
        job,
        a.org,
        a.user,
        { name: "Warm", description, language_code: "en-US" },
        randomUUID(),
        voiceRule,
        {
          schema_version: 3,
          provider: "gemini",
          model,
          items: 1,
          item_exposure_micro_usd: "5000",
          rates: {
            input_micro_usd_per_million: "1000000",
            output_micro_usd_per_million: "2000000",
          },
        },
      ],
    );
    await db.query(
      `INSERT INTO job_attempts(id,job_id,phase,budget_month,submitted_at)
       VALUES ($1,$2,'SUCCEEDED',date_trunc('month', clock_timestamp() AT TIME ZONE 'UTC')::date,now())`,
      [attempt, job],
    );
    await db.query(
      `INSERT INTO job_calls(attempt_id,job_id,ordinal,state,hold_micro_usd,actual_micro_usd,provider_ref,submitted_at,finished_at)
       VALUES ($1,$2,0,'SUCCEEDED',1,0,$3,now(),now())`,
      [attempt, job, providerId],
    );
    const voice = await db.query<{ id: string }>(
      `INSERT INTO voices(org_id,job_id,attempt_id,ordinal,provider,provider_voice_id,model,name,description,
         language_code,candidate_until,status,provider_expires_at,trashed_at,purge_after,expired_at)
       VALUES ($1,$2,$3,0,'gemini',$4,$5,'Stock',$6,'en-US',now() + interval '7 days',$7,
         now() + interval '30 days',
         CASE WHEN $7='TRASHED' THEN now() END, CASE WHEN $7='TRASHED' THEN now() + interval '15 days' END,
         CASE WHEN $7='EXPIRED' THEN now() END)
       RETURNING id`,
      [a.org, job, attempt, providerId, model, description, status],
    );
    await db.query(
      `INSERT INTO job_outputs(job_id,attempt_id,ordinal,kind,voice_id) VALUES ($1,$2,0,'voice',$3)`,
      [job, attempt, voice.rows[0].id],
    );
    return voice.rows[0].id;
  });
  return { id, voice_id: providerId };
}

/** A settled TTS job whose pricing snapshot names the designed voices used. */
async function ttsJob(a: Account, designed?: object[]) {
  return (
    await owner.query<{ id: string }>(
      `INSERT INTO jobs (org_id,requested_by,service,normalized_input,request_digest,digest_key_version,
         idempotency_key,pricing_rule_id,pricing_version,reserved_credits,max_authorized_credits,
         billing_details,dispatch_deadline)
       VALUES ($1,$2,'tts',$3,'digest',1,$4,$5,1,100,100,$6,now() + interval '30 minutes')
       RETURNING id`,
      [
        a.org,
        a.user,
        { text: "Hello", voice_id: "Kore" },
        randomUUID(),
        ttsRule,
        {
          schema_version: 1,
          provider: "gemini",
          estimated_provider_micro_usd: "10",
          ...(designed ? { designed_voices: designed } : {}),
        },
      ],
    )
  ).rows[0].id;
}

async function voiceRow(id: string) {
  return (
    await owner.query<{
      last_used_at: Date | null;
      provider_expires_at: Date;
    }>("SELECT last_used_at, provider_expires_at FROM voices WHERE id=$1", [id])
  ).rows[0];
}

const refusal = async (run: () => Promise<unknown>) =>
  run().then(
    () => "resolved",
    (error: unknown) => {
      expect(error).toBeInstanceOf(ApiError);
      return (error as ApiError).code;
    },
  );

function expectOneYearFromNow(at: Date) {
  const drift = at.getTime() - Date.now() - 365 * 86_400_000;
  // interval '1 year' is 365 or 366 days, and the session zone may add an hour.
  expect(drift).toBeGreaterThan(-60_000 - 3_600_000);
  expect(drift).toBeLessThanOrEqual(86_400_000 + 3_600_000);
}

// ---- resolveVoice ---------------------------------------------------------------

it("resolves the org's own ACTIVE voice and a GLOBAL voice for any org", async () => {
  const a = await account();
  const b = await account();
  const own = await orgVoice(a);
  await expect(
    resolveVoice(runtime, a.org, "gemini", own.voice_id, gemini),
  ).resolves.toEqual({
    kind: "designed",
    id: own.id,
    voice_id: own.voice_id,
    scope: "ORG",
  });
  for (const org of [a.org, b.org])
    await expect(
      resolveVoice(runtime, org, "gemini", globalVoice.voice_id, gemini),
    ).resolves.toEqual({
      kind: "designed",
      id: globalVoice.id,
      voice_id: globalVoice.voice_id,
      scope: "GLOBAL",
    });
  await expect(
    resolveVoice(runtime, a.org, "gemini", "Kore", gemini),
  ).resolves.toEqual({ kind: "builtin", voice_id: "Kore" });
});

it("refuses another org's voice, TRASHED, CANDIDATE, EXPIRED and unknown voices", async () => {
  const a = await account();
  const b = await account();
  const others = [
    (await orgVoice(b)).voice_id,
    (await orgVoice(a, "TRASHED")).voice_id,
    (await orgVoice(a, "CANDIDATE")).voice_id,
    (await orgVoice(a, "EXPIRED")).voice_id,
    "voice_unknown" + randomBytes(4).toString("hex"),
  ];
  for (const id of others)
    expect(
      await refusal(() => resolveVoice(runtime, a.org, "gemini", id, gemini)),
      id,
    ).toBe("VOICE_UNAVAILABLE");
  // A designed voice is never a mock voice.
  const own = await orgVoice(a);
  expect(
    await refusal(() =>
      resolveVoice(runtime, a.org, "mock", own.voice_id, {
        model: "mock-tts",
        voices: ["narrator"],
      }),
    ),
  ).toBe("VOICE_UNAVAILABLE");
});

it("refuses a voice of a deactivated organization", async () => {
  const a = await account();
  const own = await orgVoice(a);
  await owner.query("UPDATE organizations SET is_active=false WHERE id=$1", [
    a.org,
  ]);
  expect(
    await refusal(() =>
      resolveVoice(runtime, a.org, "gemini", own.voice_id, gemini),
    ),
  ).toBe("VOICE_UNAVAILABLE");
});

it("resolves a dialogue's mixed built-in and designed speakers", async () => {
  const a = await account();
  const own = await orgVoice(a);
  const request = {
    model,
    input: {
      speakers: [
        { id: "a", voice_id: "Kore" },
        { id: "b", voice_id: own.voice_id },
        { id: "c", voice_id: globalVoice.voice_id },
      ],
      turns: [{ speaker: "a", text: "Hi" }],
    },
  };
  await expect(
    resolveDialogueVoices(runtime, a.org, request, gemini),
  ).resolves.toEqual([
    { id: own.id, voice_id: own.voice_id, scope: "ORG" },
    { id: globalVoice.id, voice_id: globalVoice.voice_id, scope: "GLOBAL" },
  ]);
  const stranger = await account();
  expect(
    await refusal(() =>
      resolveDialogueVoices(runtime, stranger.org, request, gemini),
    ),
  ).toBe("VOICE_UNAVAILABLE");
});

// ---- record use -------------------------------------------------------------------

it("records use and a one-year expiry for the job's designed voices", async () => {
  const a = await account();
  const own = await orgVoice(a);
  const job = await ttsJob(a, [
    { ...own, scope: "ORG" },
    { ...globalVoice, scope: "GLOBAL" },
  ]);
  expect((await voiceRow(own.id)).last_used_at).toBeNull();
  await expect(recordVoiceUse(runtime, job, vi.fn())).resolves.toBe(2);
  for (const id of [own.id, globalVoice.id]) {
    const row = await voiceRow(id);
    expect(row.last_used_at).not.toBeNull();
    expectOneYearFromNow(row.provider_expires_at);
  }
});

it("records nothing for a job with built-in voices only", async () => {
  const a = await account();
  const own = await orgVoice(a);
  const before = await voiceRow(own.id);
  await expect(recordVoiceUse(runtime, await ttsJob(a), vi.fn())).resolves.toBe(
    0,
  );
  expect(await voiceRow(own.id)).toEqual(before);
});

it("a voice trashed since admission still gets Google's new expiry but no use", async () => {
  const a = await account();
  const trashed = await orgVoice(a, "TRASHED");
  await expect(
    recordDesignedVoiceUse(runtime, randomUUID(), a.org, [trashed], vi.fn()),
  ).resolves.toBe(1);
  const row = await voiceRow(trashed.id);
  expect(row.last_used_at).toBeNull();
  expectOneYearFromNow(row.provider_expires_at);
});

it("a recording error is logged and never thrown", async () => {
  const a = await account();
  const log = vi.fn();
  await expect(
    recordDesignedVoiceUse(
      runtime,
      randomUUID(),
      "not-a-uuid",
      [{ id: globalVoice.id, voice_id: globalVoice.voice_id }],
      log,
    ),
  ).resolves.toBe(0);
  expect(log).toHaveBeenCalledWith(
    expect.stringContaining("voice_use_record_failed"),
  );
  // Another org's voice is not recorded for this org, and that is no error.
  const b = await account();
  const theirs = await orgVoice(b);
  await expect(
    recordDesignedVoiceUse(runtime, randomUUID(), a.org, [theirs], log),
  ).resolves.toBe(1);
  expect((await voiceRow(theirs.id)).last_used_at).toBeNull();
});
