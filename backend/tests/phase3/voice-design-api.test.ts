/* eslint-disable @typescript-eslint/no-explicit-any -- route responses */
// The voices, catalog and admin voice routes (services/voice-design/routes.ts)
// against Postgres. A throwaway database is migrated 0000..0023 with the
// runtime grants, as in voice-design-db.test.ts; the API runs as film_runtime,
// so every statement must fit its column-level SELECT and EXECUTE grants. The
// owner role only builds fixtures.
import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import type { Pool } from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { grantLocalRuntime } from "../../scripts/local-runtime-grants.js";
import { disposablePool } from "../../scripts/local-target.js";
import { importGlobalVoices } from "../../scripts/import-global-voices.js";
import { createPool, transaction } from "../../src/database/client.js";
import { mockVoiceProvider } from "../../src/integrations/gemini/voices-mock.js";
import { phase2Caller } from "../unit/helpers/assets.helpers.js";
import { BASE_CLAIMS, type EventOptions } from "../unit/helpers/apigw.js";

const database = "voice_design_api_test_" + randomBytes(8).toString("hex");
const model = "gemini-3.8-flash-tts";
const sha = "a".repeat(64);
const input = {
  name: "Warm narrator",
  description: "A warm, calm narrator with a low, steady voice.",
  gender: "female",
  language_code: "en-US",
};

let marker: Pool;
let owner: Pool;
let runtime: Pool;
let created = false;
let voiceRule: string;
let caller = "";
const signWav = vi.fn(async (key: string) => `https://signer.test/${key}`);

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
     VALUES ($1,1,1200,NULL,0,$2,now() - interval '1 minute')`,
    [voiceRule, { max_items: 3, voice_provider_slots: 200 }],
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

type Account = { org: string; user: string; sub: string };

async function account(): Promise<Account> {
  const org = randomUUID();
  const user = randomUUID();
  const sub = "voice-api-" + user;
  await transaction(owner, async (db) => {
    await db.query(
      "INSERT INTO organizations(id,kind,name) VALUES ($1,'PERSONAL','Voice API test')",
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
      "INSERT INTO credit_accounts(org_id,available) VALUES ($1,100000)",
      [org],
    );
    await db.query(
      `INSERT INTO credit_ledger(org_id,kind,available_delta,reserved_delta,operation_key,
         actor_type,actor_user_id,reason_code)
       VALUES ($1,'GRANT',100000,0,$2,'ADMIN',$3,'TEST_GRANT')`,
      [org, "grant:" + org, user],
    );
  });
  return { org, user, sub };
}

async function one<T = unknown>(sql: string, params: unknown[] = []) {
  return (await runtime.query<{ r: T }>(sql, params)).rows[0].r;
}

/** A finished 3-variant design job of the account: three CANDIDATE voices. */
async function designed(a: Account) {
  const { id: job } = (
    await runtime.query<{ id: string }>(
      `INSERT INTO jobs (org_id,requested_by,service,normalized_input,request_digest,digest_key_version,
         idempotency_key,pricing_rule_id,pricing_version,reserved_credits,max_authorized_credits,
         billing_details,dispatch_deadline)
       VALUES ($1,$2,'voice_design',$3,'digest',1,$4,$5,1,3600,3600,$6,clock_timestamp() + interval '30 minutes')
       RETURNING id`,
      [
        a.org,
        a.user,
        input,
        randomUUID(),
        voiceRule,
        {
          schema_version: 3,
          provider: "gemini",
          model,
          items: 3,
          item_exposure_micro_usd: "5000",
          rates: {
            input_micro_usd_per_million: "1000000",
            output_micro_usd_per_million: "2000000",
          },
        },
      ],
    )
  ).rows[0];
  expect(
    await one("SELECT reserve_job_credits($1,$2) AS r", [job, a.org]),
  ).toBe(true);
  const b = await one<{ attempt_id: string; token: string }>(
    "SELECT begin_item_job($1,300,1000000) AS r",
    [job],
  );
  const voices: string[] = [];
  for (let n = 0; n < 3; n++) {
    expect(
      await one("SELECT begin_item_call($1,$2,$3,$4,300) AS r", [
        job,
        b.attempt_id,
        b.token,
        n,
      ]),
    ).toBe("submit");
    expect(
      await one(
        "SELECT record_item_call($1,$2,$3,$4,'succeeded',$5,191,625,79,NULL) AS r",
        [
          job,
          b.attempt_id,
          b.token,
          n,
          `voice_${randomBytes(6).toString("hex")}`,
        ],
      ),
    ).toBe("recorded");
    voices.push(
      await one<string>(
        "SELECT record_item_voice($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) AS r",
        [
          job,
          b.attempt_id,
          b.token,
          n,
          "models/" + model,
          new Date(Date.now() + 365 * 86_400_000).toISOString(),
          `org/${a.org}/jobs/${job}/attempts/${b.attempt_id}/variants/${n + 1}/sample.wav`,
          1_207_760,
          sha,
          25_000,
        ],
      ),
    );
  }
  expect(
    await one("SELECT settle_item_job($1,$2,$3) AS r", [
      job,
      b.attempt_id,
      b.token,
    ]),
  ).toBe("settled");
  return { job, attempt: b.attempt_id, voices };
}

async function platformAdmin() {
  const a = await account();
  await owner.query("INSERT INTO platform_admins(user_id) VALUES ($1)", [
    a.user,
  ]);
  return a;
}

async function importGlobal(admin: Account, name = "Ember") {
  const providerId = "voice_g" + randomBytes(6).toString("hex");
  return one<string>(
    "SELECT import_global_voice($1,'gemini',$2,$3,$4,$5,'female','en-US',$6,$7,1207760,$8,25000) AS r",
    [
      admin.user,
      providerId,
      "models/" + model,
      name,
      input.description,
      new Date(Date.now() + 300 * 86_400_000).toISOString(),
      `global/voices/${providerId}/sample.wav`,
      sha,
    ],
  );
}

const app = phase2Caller({
  pool: undefined,
  database: async () => runtime,
  currentClaims: () => ({ ...BASE_CLAIMS, sub: caller }),
  signWav,
});
function as(a: Account, options: EventOptions) {
  caller = a.sub;
  return app(options);
}
const at = (a: Account, rest: string) => `/v1/orgs/${a.org}${rest}`;
const post = (path: string, body?: unknown): EventOptions => ({
  method: "POST",
  path,
  ...(body === undefined ? {} : { body }),
});

// ---- Tests --------------------------------------------------------------------

it("lists an org's own voices and the active global voices, never another org's", async () => {
  const admin = await platformAdmin();
  const a = await account();
  const b = await account();
  const design = await designed(a);
  const global = await importGlobal(admin);
  const listA = await as(a, { path: at(a, "/voices") });
  expect(listA.status).toBe(200);
  const idsA = listA.body.voices.map((v: any) => v.id);
  expect(idsA).toEqual(expect.arrayContaining([...design.voices, global]));
  expect(listA.body.org_voice_count).toBe(3);
  expect(listA.body.org_voice_cap).toBe(50);
  const candidate = listA.body.voices.find(
    (v: any) => v.id === design.voices[0],
  );
  expect(candidate).toMatchObject({
    scope: "org",
    status: "candidate",
    job_id: design.job,
    ordinal: 1,
    has_preview: true,
    name: input.name,
  });
  expect(candidate.created_at).toMatch(/^\d{4}-\d\d-\d\dT.*Z$/);
  const listB = await as(b, { path: at(b, "/voices") });
  expect(listB.body.voices.map((v: any) => v.id)).not.toEqual(
    expect.arrayContaining([design.voices[0]]),
  );
  expect(listB.body.voices.map((v: any) => v.id)).toContain(global);
  expect(listB.body.org_voice_count).toBe(0);
  const filtered = await as(a, {
    path: at(a, "/voices"),
    query: { scope: "org", status: "candidate", job_id: design.job },
  });
  expect(filtered.body.voices.map((v: any) => v.id).sort()).toEqual(
    [...design.voices].sort(),
  );
  // Another org's path, and another org's voice through your own path.
  expect((await as(b, { path: at(a, "/voices") })).status).toBe(403);
  expect(
    (await as(b, { path: at(b, `/voices/${design.voices[0]}`) })).status,
  ).toBe(404);
  const seen = await as(b, { path: at(b, `/voices/${global}`) });
  expect(seen.body).toMatchObject({ id: global, scope: "global" });
});

it("returns ordinal as the 1-based variant number over the stored 0-based column, null for GLOBAL", async () => {
  const admin = await platformAdmin();
  const a = await account();
  const design = await designed(a);
  const global = await importGlobal(admin);
  const stored = await owner.query<{ id: string; ordinal: number | null }>(
    "SELECT id, ordinal FROM voices WHERE id = ANY($1::uuid[])",
    [[...design.voices, global]],
  );
  const byId = (rows: { id: string; ordinal: number | null }[]) =>
    Object.fromEntries(rows.map((row) => [row.id, row.ordinal]));
  expect(byId(stored.rows)).toEqual({
    [design.voices[0]]: 0,
    [design.voices[1]]: 1,
    [design.voices[2]]: 2,
    [global]: null,
  });
  const list = await as(a, { path: at(a, "/voices") });
  expect(byId(list.body.voices)).toMatchObject({
    [design.voices[0]]: 1,
    [design.voices[1]]: 2,
    [design.voices[2]]: 3,
    [global]: null,
  });
  const one = await as(a, { path: at(a, `/voices/${design.voices[1]}`) });
  expect(one.body.ordinal).toBe(2);
  const shared = await as(a, { path: at(a, `/voices/${global}`) });
  expect(shared.body.ordinal).toBeNull();
  const admins = await as(admin, { path: "/v1/admin/voices" });
  expect(admins.body.voices.find((v: any) => v.id === global).ordinal).toBe(
    null,
  );
});

it("signs previews only at the layout the Worker and the import script write", async () => {
  const admin = await platformAdmin();
  const a = await account();
  const design = await designed(a);
  const global = await importGlobal(admin);
  signWav.mockClear();
  const own = await as(a, {
    path: at(a, `/voices/${design.voices[1]}/preview-url`),
  });
  expect(own.status).toBe(200);
  expect(signWav).toHaveBeenLastCalledWith(
    `org/${a.org}/jobs/${design.job}/attempts/${design.attempt}/variants/2/sample.wav`,
  );
  const shared = await as(a, { path: at(a, `/voices/${global}/preview-url`) });
  expect(shared.status).toBe(200);
  expect(signWav.mock.calls.at(-1)?.[0]).toMatch(
    /^global\/voices\/voice_g[0-9a-f]+\/sample\.wav$/,
  );
  const b = await account();
  expect(
    (await as(b, { path: at(b, `/voices/${design.voices[1]}/preview-url`) }))
      .status,
  ).toBe(404);
});

it("renames, picks, trashes and restores the org's own voices through the 0023 functions", async () => {
  const admin = await platformAdmin();
  const a = await account();
  const b = await account();
  const design = await designed(a);
  const global = await importGlobal(admin);

  const renamed = await as(a, {
    method: "PATCH",
    path: at(a, `/voices/${design.voices[0]}`),
    body: { name: "Night reader" },
  });
  expect(renamed.status).toBe(200);
  expect(renamed.body.name).toBe("Night reader");
  expect(
    (
      await as(a, {
        method: "PATCH",
        path: at(a, `/voices/${global}`),
        body: { name: "Mine" },
      })
    ).body.error.code,
  ).toBe("VOICE_READ_ONLY");
  expect(
    (
      await as(b, {
        method: "PATCH",
        path: at(b, `/voices/${design.voices[0]}`),
        body: { name: "Mine" },
      })
    ).status,
  ).toBe(404);

  const picked = await as(a, post(at(a, `/voices/${design.voices[1]}/pick`)));
  expect(picked.status).toBe(200);
  expect(picked.body.kept).toMatchObject({
    id: design.voices[1],
    status: "active",
  });
  expect(picked.body.kept.picked_at).not.toBeNull();
  expect(picked.body.deleted_ids.sort()).toEqual(
    [design.voices[0], design.voices[2]].sort(),
  );
  const gone = await as(a, { path: at(a, `/voices/${design.voices[0]}`) });
  expect(gone.body.status).toBe("purge_pending");
  const again = await as(a, post(at(a, `/voices/${design.voices[1]}/pick`)));
  expect(again.status).toBe(409);
  expect(again.body.error.code).toBe("INVALID_STATE");

  const trashed = await as(a, post(at(a, `/voices/${design.voices[1]}/trash`)));
  expect(trashed.body).toMatchObject({ status: "trashed" });
  expect(trashed.body.purge_after).not.toBeNull();
  const twice = await as(a, post(at(a, `/voices/${design.voices[1]}/trash`)));
  expect(twice.status).toBe(200);
  const restored = await as(
    a,
    post(at(a, `/voices/${design.voices[1]}/restore`)),
  );
  expect(restored.body).toMatchObject({ status: "active", purge_after: null });

  const noNotice = await as(a, post(at(a, `/voices/${design.voices[1]}/keep`)));
  expect(noNotice.body.error.code).toBe("NO_EXPIRY_NOTICE");
  await owner.query(
    "UPDATE voices SET expiry_notified_at = now() WHERE id = $1",
    [design.voices[1]],
  );
  const kept = await as(a, post(at(a, `/voices/${design.voices[1]}/keep`)));
  expect(kept.status).toBe(200);
  expect(kept.body.keepalive_requested_at).not.toBeNull();

  expect((await as(a, post(at(a, `/voices/${global}/trash`)))).status).toBe(
    403,
  );
  expect(
    (await owner.query("SELECT status FROM voices WHERE id=$1", [global]))
      .rows[0].status,
  ).toBe("ACTIVE");
});

it("lets only platform admins manage global voices, audited as the acting admin", async () => {
  const admin = await platformAdmin();
  const a = await account();
  const global = await importGlobal(admin);
  const path = (action: string) => `/v1/admin/voices/${global}/${action}`;
  expect((await as(a, { path: "/v1/admin/voices" })).status).toBe(403);
  expect((await as(a, post(path("trash")))).status).toBe(403);

  const list = await as(admin, { path: "/v1/admin/voices" });
  expect(list.status).toBe(200);
  expect(list.body.voices.map((v: any) => v.id)).toContain(global);
  const renamed = await as(admin, post(path("rename"), { name: "Ember 2" }));
  expect(renamed.body).toMatchObject({ id: global, name: "Ember 2" });
  expect((await as(admin, post(path("trash")))).body.status).toBe("trashed");
  expect((await as(admin, post(path("restore")))).body.status).toBe("active");
  expect((await as(admin, post(path("purge")))).body.error.code).toBe(
    "INVALID_STATE",
  );
  expect((await as(admin, post(path("trash")))).status).toBe(200);
  const purged = await as(admin, post(path("purge")));
  expect(purged.body.status).toBe("purge_pending");
  const actions = await owner.query(
    "SELECT action FROM admin_audit WHERE target_id=$1 AND actor_user_id=$2 ORDER BY id",
    [global, admin.user],
  );
  expect(actions.rows.map((r) => r.action)).toEqual([
    "GLOBAL_VOICE_IMPORT",
    "GLOBAL_VOICE_RENAME",
    "GLOBAL_VOICE_TRASH",
    "GLOBAL_VOICE_RESTORE",
    "GLOBAL_VOICE_TRASH",
    "GLOBAL_VOICE_PURGE",
  ]);
  const design = await designed(a);
  expect(
    (await as(admin, post(`/v1/admin/voices/${design.voices[0]}/trash`)))
      .status,
  ).toBe(404);
});

it("builds the catalog from the prices the runtime role can read", async () => {
  const a = await account();
  const res = await as(a, { path: at(a, "/catalog") });
  expect(res.status).toBe(200);
  const vd = res.body.services.find((s: any) => s.service === "voice_design");
  expect(vd).toEqual({
    service: "voice_design",
    enabled: true,
    models: [
      expect.objectContaining({
        id: model,
        billing_unit: "voice",
        credits_per_unit: "1200",
        limits: {
          max_variants: 3,
          description: { min: 20, max: 1000 },
          name: { min: 1, max: 60 },
          org_voice_cap: 50,
        },
      }),
    ],
  });
});

it("imports provider voices as global voices once, with the mock provider and an in-memory store", async () => {
  const admin = await platformAdmin();
  const provider = mockVoiceProvider();
  for (const name of ["Import one", "Import two"])
    await provider.design({
      displayName: name,
      description: input.description,
      languageCode: "en-US",
      model,
    });
  const objects = new Map<string, Buffer>();
  const store = {
    put: async (key: string, bytes: Buffer) => void objects.set(key, bytes),
    read: async (key: string) => objects.get(key),
  };
  const options = {
    provider,
    providerName: "mock" as const,
    store,
    pool: runtime,
    admin: admin.user,
    log: () => {},
  };
  const dry = await importGlobalVoices({ ...options, dryRun: true });
  expect(dry.map((o) => o.action)).toEqual(["would_import", "would_import"]);
  expect(objects.size).toBe(0);
  const real = await importGlobalVoices({ ...options, dryRun: false });
  expect(real.map((o) => o.action)).toEqual(["imported", "imported"]);
  const rows = await owner.query(
    "SELECT scope, status, provider, preview_key, name FROM voices WHERE provider='mock' ORDER BY name",
  );
  expect(rows.rows).toEqual([
    expect.objectContaining({
      scope: "GLOBAL",
      status: "ACTIVE",
      name: "Import one",
    }),
    expect.objectContaining({ name: "Import two" }),
  ]);
  for (const row of rows.rows) expect(objects.has(row.preview_key)).toBe(true);
  const again = await importGlobalVoices({ ...options, dryRun: false });
  expect(again.map((o) => o.reason)).toEqual([
    "already imported",
    "already imported",
  ]);
});
