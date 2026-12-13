// Migration rehearsal for 0021_dialogue_output_finalization,
// 0022_dialogue_dead_letter_storage (BILLING_PROTOCOL §1, phase 4 plan
// milestone 4), 0023_voice_design (docs/plans/phase-6-voice-design.md),
// 0024_voice_design_unknown_cost and 0025_sfx_music
// (docs/plans/phase-8-sfx-music.md).
// Two throwaway databases on the local Postgres:
//   upgraded  0000..0020 with the runtime grants of that time, the scenario
//             seed (scripts/seed.ts) plus v1 jobs admitted through the API and
//             driven through the Worker SQL functions into every state, then
//             0021..0022 and the runtime grants of that time. Every existing
//             row must be byte-identical and every in-flight v1 job must still
//             finish with exactly one SETTLE or RELEASE. Then new in-flight v1
//             and v2 (dialogue) jobs, 0023 and the full runtime grants, with
//             the same checks under 0023's service guards. Then 0024, then 0025
//             and the full runtime grants, again without changing any
//             existing row.
//   empty     0000..0025 and the full runtime grants on a fresh database. Its
//             catalog must match the upgraded one exactly.
// The shared film_local database is only used as the marker connection that
// creates and drops these databases.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import { dialogueDefaults } from "../../src/modules/jobs/dialogue.js";
import { checkWorkspaceInvariants } from "../../src/modules/jobs/verified-purge.js";
import { geminiModel } from "../../src/modules/pricing/estimate.js";
import { tokenCountSettings } from "../../src/modules/pricing/token-counts.js";

// scripts/seed.ts always writes to the target that local-target.ts returns
// (film_local). While `seedTarget.url` is set, that target is this test's
// throwaway database instead; otherwise the real marker check runs.
const seedTarget = vi.hoisted(() => ({ url: undefined as string | undefined }));
vi.mock("../../scripts/local-target.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../scripts/local-target.js")>();
  const client = await import("../../src/database/client.js");
  return {
    disposablePool: async () => {
      const url = seedTarget.url;
      if (!url) return actual.disposablePool();
      if (!/\/rehearsal_[0-9a-f]{16}_upgraded$/.test(url))
        throw new Error("Seed target must be the rehearsal database");
      return client.createPool(url);
    },
  };
});

const host = "postgres://film_local:film_local@127.0.0.1:55433/";
const runtimeHost = "postgres://film_runtime:film_runtime@127.0.0.1:55433/";
// 12 hex digits of creation time (ms) + 4 random: a later run can tell when a
// database was left behind by a killed run and sweep it.
const suffix =
  Date.now().toString(16).padStart(12, "0") + randomBytes(2).toString("hex");
const rehearsalName =
  /^rehearsal_([0-9a-f]{12})[0-9a-f]{4}_(upgraded|empty|sydney)$/;
const staleAfterMs = 60 * 60 * 1000;

/** Rehearsal databases older than an hour: leftovers of a killed run. */
function staleRehearsals(names: string[], now: number) {
  return names.filter((name) => {
    const match = rehearsalName.exec(name);
    return match !== null && now - parseInt(match[1], 16) > staleAfterMs;
  });
}
const upgradedDb = `rehearsal_${suffix}_upgraded`;
const emptyDb = `rehearsal_${suffix}_empty`;
const migrationsFolder = fileURLToPath(
  new URL("../../drizzle/", import.meta.url),
);
const issuer = "http://127.0.0.1:5001";
const scope = "film-assets/access";
const model = "mock-rehearsal";
const text = "Rehearsal line for a v1 job.";
const units = Buffer.byteLength(text);
const lease = 180;
const reconcileMinutes = 15;
const grantCredits = 100n;
// Price versions of the v1 rule: v1 jobs keep the price they were admitted at.
const v1Price = 60n;
const v2Price = 120n;
const policy = {
  schema_version: 1,
  voices: ["mock-narrator"],
  max_input_bytes: 4096,
  max_output_ms: 120_000,
  input_credits_per_thousand: "3",
  input_micro_usd_per_thousand: "7",
  fixed_fee_credits: "0",
  fixed_fee_micro_usd: "2",
  reservation_buffer_bps: 2_500,
};
// Objects added by 0021 and replaced by 0021/0022.
const added = [
  "claim_dialogue_output(uuid,integer)",
  "fail_dialogue_output(uuid,uuid,uuid,integer)",
  "settle_dialogue_output(uuid,uuid,uuid,bigint,text,integer)",
];
const replaced = [
  "recover_dialogue_execution(uuid,integer)",
  "resolve_dialogue_dead_letter(uuid)",
];
// Grants that arrived with 0023 (voice design) in runtime-grants.sql: six
// statements on services, the per-item job functions, the voice functions,
// voices and job_calls.
const grantsIn0023 = /services|_item_|voice|job_calls/;
const grants0023 = 6;
// Grants that arrived with 0025 (SFX and Music): the provider budget table and
// the two new item functions (that statement also matches grantsIn0023).
const grantsIn0025 = /provider_budgets|record_item_call_cost|record_item_asset/;
const grants0025 = 2;
const grantsAfter0022 = new RegExp(
  grantsIn0023.source + "|" + grantsIn0025.source,
);
// Grants that arrived together with 0021 (commit f349196) in runtime-grants.sql.
const grantsAfter0020 = new RegExp(
  /claim_dialogue_output|fail_dialogue_output|settle_dialogue_output|\(frames\)/
    .source +
    "|" +
    grantsAfter0022.source,
);
const grantsAfter0015 = new RegExp(
  /dialogue|tts_token_|\(estimated_cost_micro_usd\)/.source +
    "|" +
    grantsAfter0022.source,
);
// Functions added by 0023, and the four existing ones it gives a service guard.
const added0023 = [
  "begin_item_call(uuid,uuid,uuid,integer,integer)",
  "begin_item_job(uuid,integer,bigint)",
  "cancel_item_calls(job_attempts)",
  "check_voice_capacity(uuid,text,integer)",
  "claim_item_dispatch(uuid,integer)",
  "claim_item_reconciliation(uuid,integer)",
  "claim_voice_keepalive(uuid,uuid,integer)",
  "claim_voice_orphan_scan(text,integer)",
  "claim_voice_purge(uuid,uuid)",
  "close_item_job(jobs,job_attempts,text)",
  "expire_voice(uuid,uuid)",
  "find_usable_voice(uuid,text,text)",
  "finish_voice_purge(uuid,uuid)",
  "guard_active_jobs_per_org()",
  "guard_job_calls()",
  "guard_voices()",
  "import_global_voice(uuid,text,text,text,text,text,text,text,timestamp with time zone,text,bigint,text,integer)",
  "item_owns_job(jobs,uuid,uuid)",
  "keep_global_voice(uuid,uuid)",
  "keep_voice(uuid,uuid)",
  "lock_item_job(uuid)",
  "lock_org_voice(uuid,uuid)",
  "lock_voice(uuid,uuid,boolean)",
  "notify_voice_expiry(uuid,uuid)",
  "pick_voice(uuid,uuid)",
  "purge_global_voice(uuid,uuid)",
  "record_item_call(uuid,uuid,uuid,integer,text,text,integer,integer,integer,text)",
  "record_item_dispatch(uuid,timestamp with time zone)",
  "record_item_voice(uuid,uuid,uuid,integer,text,timestamp with time zone,text,bigint,text,integer)",
  "record_voice_expiry(uuid,uuid,timestamp with time zone)",
  "record_voice_use(uuid,uuid)",
  "recover_item_job(uuid,integer)",
  "release_item_call_hold(uuid,date,bigint,bigint)",
  "rename_global_voice(uuid,uuid,text)",
  "rename_voice(uuid,uuid,text)",
  "require_platform_admin(uuid)",
  "resolve_item_dead_letter(uuid)",
  "resolve_voice_candidates(uuid,uuid)",
  "restore_global_voice(uuid,uuid)",
  "restore_voice(uuid,uuid)",
  "settle_item_job(uuid,uuid,uuid)",
  "trash_global_voice(uuid,uuid)",
  "trash_voice(uuid,uuid)",
];
const guarded0023 = [
  "claim_mock_dispatch(uuid,uuid,integer)",
  "expire_mock_admission(uuid,uuid)",
  "lock_dialogue_job(uuid)",
  "lock_mock_execution_job(uuid)",
];
// Functions added and replaced by 0025.
const added0025 = [
  "credit_accounts_available_guard()",
  "item_budget_is_provider(text)",
  "job_attempt_budget_month_guard()",
  "record_item_asset(uuid,uuid,uuid,integer,text,bigint,text,bigint,integer,integer)",
  "record_item_call_cost(uuid,uuid,uuid,integer,text,text,bigint,jsonb,text)",
];
const replaced0025 = [
  "begin_item_job(uuid,integer,bigint)",
  "close_item_job(jobs,job_attempts,text)",
  "lock_generation_provider(text)",
  "lock_item_job(uuid)",
  "pricing_rule_ledger_multiplier_guard()",
  "release_item_call_hold(uuid,date,bigint,bigint)",
];
const tables0023 = [
  "job_calls",
  "job_outputs",
  "services",
  "voice_orphan_scans",
  "voices",
];

type Journal = {
  entries: { idx: number; tag: string; when: number; breakpoints: boolean }[];
};
type Catalog = Awaited<ReturnType<typeof catalog>>;
type Snapshot = Awaited<ReturnType<typeof snapshot>>;
type Owner = { attempt_id: string; token: string };

let marker: Pool | undefined;
let owner: Pool | undefined;
let runtime: Pool | undefined;
let empty: Pool | undefined;
const created: string[] = [];
let folder: string | undefined;
let journal: Journal;
const timings: Record<string, number> = {};

// Shared between the ordered steps below.
let admin: ReturnType<typeof appFor>;
const jobs: Record<string, { org: string; id: string }> = {};
const tokens: Record<string, Owner> = {};
let before: Snapshot;
let catalogAt0020: Catalog;
let catalogAt0022: Catalog;
let catalogUpgraded: Catalog;
let invariantsBefore: Record<string, number>;

const ownerPool = () => owner!;
const runtimePool = () => runtime!;

async function timed<T>(label: string, run: () => Promise<T>) {
  const start = performance.now();
  try {
    return await run();
  } finally {
    timings[label] = Math.round(performance.now() - start);
  }
}

beforeAll(async () => {
  marker = await disposablePool();
  journal = JSON.parse(
    await readFile(join(migrationsFolder, "meta/_journal.json"), "utf8"),
  ) as Journal;
  const existing = await marker.query<{ datname: string }>(
    "SELECT datname FROM pg_database WHERE datname LIKE 'rehearsal\\_%'",
  );
  for (const name of staleRehearsals(
    existing.rows.map((row) => row.datname),
    Date.now(),
  ))
    await marker.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  for (const name of [upgradedDb, emptyDb]) {
    await marker.query(`CREATE DATABASE "${name}" TEMPLATE template0`);
    created.push(name);
  }
  owner = createPool(host + upgradedDb);
  runtime = createPool(runtimeHost + upgradedDb);
  empty = createPool(host + emptyDb);
}, 30_000);

afterAll(async () => {
  await Promise.allSettled([owner?.end(), runtime?.end(), empty?.end()]);
  try {
    for (const name of created) {
      try {
        await marker!.query(`DROP DATABASE IF EXISTS "${name}"`);
      } catch {
        await marker!.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      }
    }
  } finally {
    await marker?.end();
    if (folder) await rm(folder, { recursive: true, force: true });
    console.info("migration rehearsal timings (ms)", timings);
  }
}, 30_000);

// A copy of the migrations folder whose journal stops at `lastIdx`, so the
// stock drizzle migrator (as in scripts/local-migrate.ts) applies exactly
// 0000..lastIdx with its own statement-breakpoint splitting and bookkeeping.
async function migrateThrough(pool: Pool, lastIdx: number) {
  if (folder) await rm(folder, { recursive: true, force: true });
  folder = await mkdtemp(join(tmpdir(), "migration-rehearsal-"));
  await mkdir(join(folder, "meta"));
  const entries = journal.entries.filter((entry) => entry.idx <= lastIdx);
  expect(entries.map((entry) => entry.idx)).toEqual(
    Array.from({ length: lastIdx + 1 }, (_, i) => i),
  );
  for (const entry of entries)
    await copyFile(
      join(migrationsFolder, entry.tag + ".sql"),
      join(folder, entry.tag + ".sql"),
    );
  await writeFile(
    join(folder, "meta/_journal.json"),
    JSON.stringify({ ...journal, entries }),
  );
  await migrate(drizzle(pool), { migrationsFolder: folder });
}

async function grantsAt(pool: Pool, laterGrants: RegExp, excluded: number) {
  const statements = (
    await readFile(
      new URL("../../scripts/runtime-grants.sql", import.meta.url),
      "utf8",
    )
  )
    .split(";")
    .map((statement) => statement.trim())
    .filter(Boolean);
  const earlier = statements.filter((s) => !laterGrants.test(s));
  expect(statements.length - earlier.length).toBe(excluded);
  await pool.query(earlier.join(";\n") + ";");
}

async function appliedMigrations(pool: Pool) {
  return (
    await pool.query<{ hash: string; created_at: string }>(
      "SELECT hash, created_at::text FROM drizzle.__drizzle_migrations ORDER BY id",
    )
  ).rows;
}

async function expectedMigrations(lastIdx: number) {
  const rows = [];
  for (const entry of journal.entries.filter((e) => e.idx <= lastIdx)) {
    const sql = await readFile(join(migrationsFolder, entry.tag + ".sql"));
    rows.push({
      hash: createHash("sha256").update(sql.toString()).digest("hex"),
      created_at: String(entry.when),
    });
  }
  return rows;
}

// Every row of every table, as Postgres prints it, in a stable order.
async function snapshot(pool: Pool) {
  const tables = (
    await pool.query<{ name: string }>(
      `SELECT format('%I.%I', schemaname, tablename) AS name FROM pg_tables
       WHERE schemaname IN ('public','drizzle') ORDER BY 1`,
    )
  ).rows.map((row) => row.name);
  const rows: Record<string, string[]> = {};
  for (const table of tables)
    rows[table] = (
      await pool.query<{ row: string }>(
        `SELECT t::text AS row FROM ${table} t ORDER BY 1`,
      )
    ).rows.map((row) => row.row);
  const sequences = (
    await pool.query(
      `SELECT schemaname, sequencename, last_value::text FROM pg_sequences ORDER BY 1, 2`,
    )
  ).rows;
  return { rows, sequences, money: await money(pool) };
}

async function money(pool: Pool) {
  const { rows } = await pool.query(`
    SELECT a.org_id, a.available::text, a.reserved::text,
      coalesce(l.available,0)::text AS ledger_available,
      coalesce(l.reserved,0)::text AS ledger_reserved,
      coalesce(h.held,0)::text AS open_holds
    FROM credit_accounts a
    LEFT JOIN (SELECT org_id, sum(available_delta) AS available, sum(reserved_delta) AS reserved
               FROM credit_ledger GROUP BY org_id) l USING (org_id)
    LEFT JOIN (SELECT org_id, sum(authorized_amount) AS held FROM credit_reservations
               WHERE status='RESERVED' GROUP BY org_id) h USING (org_id)
    ORDER BY a.org_id`);
  return rows as {
    org_id: string;
    available: string;
    reserved: string;
    ledger_available: string;
    ledger_reserved: string;
    open_holds: string;
  }[];
}

// Normalized ACL: default privileges made explicit, PUBLIC named, sorted.
const acl = (column: string, kind: string, ownerColumn: string) => `
  (SELECT coalesce(array_agg(x ORDER BY x), '{}') FROM (
     SELECT CASE WHEN e.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(e.grantee) END
       || ':' || e.privilege_type || CASE WHEN e.is_grantable THEN '*' ELSE '' END AS x
     FROM aclexplode(coalesce(${column}, acldefault('${kind}', ${ownerColumn}))) e) s)`;

// Everything about the public schema that a migration or a grant can change.
async function catalog(pool: Pool) {
  const q = async (sql: string) => (await pool.query(sql)).rows;
  const functions = await q(`
    SELECT p.oid::regprocedure::text AS signature, p.prosecdef AS security_definer,
      p.proconfig AS config, pg_get_userbyid(p.proowner) AS owner,
      md5(pg_get_functiondef(p.oid)) AS body, ${acl("p.proacl", "f", "p.proowner")} AS acl
    FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.prokind IN ('f','p')
    ORDER BY 1`);
  return {
    schema: await q(`
      SELECT pg_get_userbyid(nspowner) AS owner, ${acl("nspacl", "n", "nspowner")} AS acl
      FROM pg_namespace WHERE nspname IN ('public','drizzle') ORDER BY nspname`),
    relations: await q(`
      SELECT c.relname, c.relkind::text, pg_get_userbyid(c.relowner) AS owner,
        c.relrowsecurity, ${acl("c.relacl", "r", "c.relowner")} AS acl
      FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace
        AND c.relkind IN ('r','p','v','m','S','f') ORDER BY 1`),
    columns: await q(`
      SELECT c.relname, a.attname, format_type(a.atttypid, a.atttypmod) AS type,
        a.attnotnull, pg_get_expr(d.adbin, d.adrelid) AS default_value,
        coalesce(a.attacl::text[], '{}') AS acl
      FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
      LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r','p','v','m')
        AND a.attnum > 0 AND NOT a.attisdropped ORDER BY 1, 2`),
    constraints: await q(`
      SELECT conrelid::regclass::text AS relation, conname, pg_get_constraintdef(oid) AS definition
      FROM pg_constraint WHERE connamespace = 'public'::regnamespace ORDER BY 1, 2`),
    indexes: await q(`
      SELECT tablename, indexname, indexdef FROM pg_indexes
      WHERE schemaname = 'public' ORDER BY 1, 2`),
    triggers: await q(`
      SELECT tgrelid::regclass::text AS relation, tgname, tgenabled::text,
        pg_get_triggerdef(oid) AS definition
      FROM pg_trigger WHERE NOT tgisinternal ORDER BY 1, 2`),
    policies: await q(
      `SELECT tablename, policyname, cmd, qual, with_check FROM pg_policies ORDER BY 1, 2`,
    ),
    types: await q(`
      SELECT t.typname, t.typtype::text,
        (SELECT array_agg(enumlabel ORDER BY enumsortorder) FROM pg_enum WHERE enumtypid = t.oid) AS labels
      FROM pg_type t WHERE t.typnamespace = 'public'::regnamespace
        AND t.typtype IN ('e','d','c') AND t.typrelid = 0 ORDER BY 1`),
    defaultAcl: await q(
      `SELECT defaclrole::regrole::text, defaclobjtype::text, defaclacl::text FROM pg_default_acl ORDER BY 1, 2`,
    ),
    functions,
  };
}

function bySignature(rows: Catalog["functions"]) {
  return new Map(rows.map((row) => [row.signature as string, row]));
}

function appFor(sub: string, pool = runtimePool()) {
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
      admission: async () => ({
        settings: {
          JOB_DISPATCH_DEADLINE_MINUTES: 30,
          MAX_RECONCILING_JOBS_PER_ORG: 2,
        },
        digests: { current: 1, keys: new Map([[1, Buffer.alloc(32, 7)]]) },
      }),
    }),
  );
}

async function fundedOrg() {
  const app = appFor("rehearsal-" + randomUUID());
  const org = (await app.get("/v1/me").expect(200)).body.org_id as string;
  await admin
    .post("/v1/admin/orgs/" + org + "/credits/grants")
    .set("Idempotency-Key", "rehearsal-fund")
    .send({ credits: grantCredits.toString(), reason: "Migration rehearsal" })
    .expect(200);
  const submit = async (key: string) =>
    (
      await app
        .post("/v1/orgs/" + org + "/jobs")
        .set("Idempotency-Key", key)
        .send({
          service: "tts",
          model,
          input: { text, voice_id: "mock-narrator" },
          max_authorized_credits: "50",
        })
        .expect(202)
    ).body.job_id as string;
  return { org, submit };
}

// The Worker's v1 transitions, called as film_runtime exactly as
// src/modules/jobs/mock-execution.ts and mock-output.ts call them.
async function call<T>(sql: string, values: unknown[]) {
  return (await runtimePool().query(sql, values)).rows[0] as T;
}
async function claimExecution(job: string) {
  const claimed = await call<Owner | undefined>(
    "SELECT * FROM claim_mock_execution($1,$2)",
    [job, lease],
  );
  expect(claimed).toBeDefined();
  return claimed!;
}
async function beginSubmission(job: string, by: Owner) {
  const { snapshot } = await call<{ snapshot: Record<string, string> | null }>(
    "SELECT begin_mock_submission($1,$2,$3) AS snapshot",
    [job, by.attempt_id, by.token],
  );
  expect(snapshot).not.toBeNull();
  return snapshot!;
}
async function recordOutcome(
  job: string,
  by: Owner,
  outcome: "confirmed" | "rejected" | "unknown",
  snapshot?: Record<string, string>,
) {
  const confirmed = outcome === "confirmed";
  const { result } = await call<{ result: string }>(
    "SELECT record_mock_outcome($1,$2,$3,$4,$5,$6,$7) AS result",
    [
      job,
      by.attempt_id,
      by.token,
      outcome,
      confirmed ? snapshot!.estimated_provider_micro_usd : null,
      confirmed
        ? {
            input_units: snapshot!.estimated_input_units,
            output_ms: snapshot!.estimated_output_ms,
          }
        : null,
      reconcileMinutes,
    ],
  );
  return result;
}
async function settleOutput(job: string) {
  const claim = await call<{
    claim: { token: string; attempt_id: string; usage: { output_ms: string } };
  }>("SELECT claim_mock_output($1,NULL,$2) AS claim", [job, lease]);
  expect(claim.claim).not.toBeNull();
  const duration = Number(claim.claim.usage.output_ms);
  const { settled } = await call<{ settled: boolean }>(
    "SELECT settle_mock_output($1,$2,$3,$4,$5,$6) AS settled",
    [
      job,
      claim.claim.attempt_id,
      claim.claim.token,
      44 + duration * 16,
      createHash("sha256").update(job).digest("hex"),
      duration,
    ],
  );
  return settled;
}
async function generate(job: string) {
  const by = await claimExecution(job);
  const snapshot = await beginSubmission(job, by);
  expect(await recordOutcome(job, by, "confirmed", snapshot)).toBe("recorded");
  expect(await settleOutput(job)).toBe(true);
}

// settle_mock_output's formula, from the job's own admission snapshot.
function expectedCharge(price: bigint) {
  const ceil = (value: bigint, divisor: bigint) =>
    (value + divisor - 1n) / divisor;
  const outputMs = BigInt(units) * 200n;
  const priced =
    ceil(BigInt(units) * 3n, 1_000n) + ceil(outputMs * price, 60_000n);
  const reserved = ceil(priced * 12_500n, 10_000n);
  return { charge: priced < reserved ? priced : reserved, reserved };
}

async function jobRow(job: string) {
  return (
    await ownerPool().query(
      `SELECT j.status, j.pricing_version, j.reserved_credits::text, j.charged_credits::text,
         j.billing_details->>'credits_per_unit' AS credits_per_unit,
         j.internal_error_code, r.status AS hold, r.settled_amount::text,
         a.phase, a.cost_status,
         (SELECT count(*)::int FROM credit_ledger l WHERE l.job_id=j.id AND l.kind='RESERVE') AS reserves,
         (SELECT count(*)::int FROM credit_ledger l WHERE l.job_id=j.id AND l.kind='SETTLE') AS settles,
         (SELECT count(*)::int FROM credit_ledger l WHERE l.job_id=j.id AND l.kind='RELEASE') AS releases,
         (SELECT count(*)::int FROM assets s WHERE s.job_id=j.id) AS assets
       FROM jobs j JOIN credit_reservations r ON r.job_id=j.id
       LEFT JOIN job_attempts a ON a.id=j.current_attempt_id WHERE j.id=$1`,
      [job],
    )
  ).rows[0];
}

async function moneyTables(pool: Pool) {
  const data = (await snapshot(pool)).rows;
  return [
    "public.jobs",
    "public.job_attempts",
    "public.credit_ledger",
    "public.credit_reservations",
    "public.credit_accounts",
    "public.assets",
    "public.platform_budgets",
    "public.dialogue_calls",
  ].map((table) => data[table]);
}

it("builds a 0020 database holding the scenario seed and v1 jobs in every state", async () => {
  const db = ownerPool();
  await timed("migrate 0000-0020", () => migrateThrough(db, 20));
  expect(await appliedMigrations(db)).toEqual(await expectedMigrations(20));
  expect(
    (
      await db.query(
        "SELECT to_regprocedure('claim_dialogue_output(uuid,integer)') AS fn",
      )
    ).rows[0].fn,
  ).toBeNull();
  await grantsAt(db, grantsAfter0020, 2 + grants0023 + grants0025);

  // The scenario seed: 7 orgs, legacy jobs in all states, two price versions.
  await timed("scenario seed", async () => {
    const quiet = [
      vi.spyOn(console, "log").mockImplementation(() => {}),
      vi.spyOn(console, "table").mockImplementation(() => {}),
    ];
    seedTarget.url = host + upgradedDb;
    try {
      await import("../../scripts/seed.js");
    } finally {
      seedTarget.url = undefined;
      for (const spy of quiet) spy.mockRestore();
    }
  });
  expect(
    (await db.query("SELECT count(*)::int AS n FROM jobs")).rows[0].n,
  ).toBe(14);

  // A v1 mock rule with an estimation policy, as the Worker's functions need.
  const rule = (
    await db.query(
      `INSERT INTO pricing_rules(service,provider,model,billing_unit,enabled)
       VALUES ('tts','mock',$1,'PER_OUTPUT_MINUTE',true) RETURNING id`,
      [model],
    )
  ).rows[0].id as string;
  const addPrice = (version: number, credits: bigint) =>
    db.query(
      `INSERT INTO pricing_rule_ledger(pricing_rule_id,version,credits_per_unit,
         output_ms_per_input_token,provider_cost_micro_usd_per_unit,estimation_policy,reason)
       VALUES ($1,$2,$3,200,300,$4,'Migration rehearsal price')`,
      [rule, version, credits.toString(), policy],
    );
  await addPrice(1, v1Price);
  await db.query(
    "INSERT INTO provider_controls(provider,enabled) VALUES ('mock',true)",
  );
  await db.query(
    `INSERT INTO platform_budgets(month,limit_micro_usd)
     VALUES (date_trunc('month', now() AT TIME ZONE 'UTC')::date, 5000000) ON CONFLICT DO NOTHING`,
  );
  admin = appFor("google_asha"); // the seed's platform admin

  await timed("v1 jobs", async () => {
    // Org A: history plus two reconciling jobs, all at price v1.
    const a = await fundedOrg();
    jobs.completed = { org: a.org, id: await a.submit("a-completed") };
    await generate(jobs.completed.id);
    jobs.failed = { org: a.org, id: await a.submit("a-failed") };
    const rejected = await claimExecution(jobs.failed.id);
    await beginSubmission(jobs.failed.id, rejected);
    expect(await recordOutcome(jobs.failed.id, rejected, "rejected")).toBe(
      "recorded",
    );
    jobs.reconcilingConfirmed = { org: a.org, id: await a.submit("a-output") };
    const confirmed = await claimExecution(jobs.reconcilingConfirmed.id);
    const snapshot = await beginSubmission(
      jobs.reconcilingConfirmed.id,
      confirmed,
    );
    expect(
      await recordOutcome(
        jobs.reconcilingConfirmed.id,
        confirmed,
        "confirmed",
        snapshot,
      ),
    ).toBe("recorded");
    jobs.reconcilingUnknown = { org: a.org, id: await a.submit("a-unknown") };
    const unknown = await claimExecution(jobs.reconcilingUnknown.id);
    await beginSubmission(jobs.reconcilingUnknown.id, unknown);
    expect(
      await recordOutcome(jobs.reconcilingUnknown.id, unknown, "unknown"),
    ).toBe("recorded");

    // Orgs C, G, D: PROCESSING with a live lease, at price v1.
    const c = await fundedOrg();
    jobs.submitting = { org: c.org, id: await c.submit("c-submitting") };
    tokens.submitting = await claimExecution(jobs.submitting.id);
    await beginSubmission(jobs.submitting.id, tokens.submitting);
    const g = await fundedOrg();
    jobs.deadLetter = { org: g.org, id: await g.submit("g-dead-letter") };
    tokens.deadLetter = await claimExecution(jobs.deadLetter.id);
    await beginSubmission(jobs.deadLetter.id, tokens.deadLetter);
    const d = await fundedOrg();
    jobs.prepared = { org: d.org, id: await d.submit("d-prepared") };
    tokens.prepared = await claimExecution(jobs.prepared.id);

    // The price rises; later admissions snapshot v2.
    await addPrice(2, v2Price);
    const b = await fundedOrg();
    jobs.accepted = { org: b.org, id: await b.submit("b-accepted") };
    const { ticket } = await call<{ ticket: string | null }>(
      "SELECT claim_mock_dispatch($1,$2,60)::text AS ticket",
      [b.org, jobs.accepted.id],
    );
    expect(ticket).not.toBeNull();
    expect(
      (
        await call<{ ok: boolean }>(
          "SELECT record_mock_dispatch($1,$2,$3,60) AS ok",
          [b.org, jobs.accepted.id, ticket],
        )
      ).ok,
    ).toBe(true);
    const e = await fundedOrg();
    jobs.undispatched = { org: e.org, id: await e.submit("e-undispatched") };
  });

  const v1 = expectedCharge(v1Price);
  const v2 = expectedCharge(v2Price);
  expect(v1.charge).not.toBe(v2.charge);
  const state = async (name: string) => jobRow(jobs[name]!.id);
  expect(await state("completed")).toMatchObject({
    status: "COMPLETED",
    pricing_version: 1,
    charged_credits: String(v1.charge),
    hold: "SETTLED",
    settles: 1,
    releases: 0,
    assets: 1,
  });
  expect(await state("failed")).toMatchObject({
    status: "FAILED",
    hold: "RELEASED",
    settles: 0,
    releases: 1,
  });
  expect(await state("reconcilingConfirmed")).toMatchObject({
    status: "RECONCILING",
    phase: "SUCCEEDED",
    cost_status: "CONFIRMED",
    pricing_version: 1,
    hold: "RESERVED",
  });
  expect(await state("reconcilingUnknown")).toMatchObject({
    status: "RECONCILING",
    phase: "UNKNOWN",
    cost_status: "UNKNOWN",
    hold: "RESERVED",
  });
  for (const name of ["submitting", "deadLetter"])
    expect(await state(name)).toMatchObject({
      status: "PROCESSING",
      phase: "SUBMITTING",
      cost_status: "EXPOSED",
      pricing_version: 1,
      hold: "RESERVED",
    });
  expect(await state("prepared")).toMatchObject({
    status: "PROCESSING",
    phase: "PREPARED",
    pricing_version: 1,
    hold: "RESERVED",
  });
  for (const name of ["accepted", "undispatched"])
    expect(await state(name)).toMatchObject({
      status: "ACCEPTED",
      phase: null,
      pricing_version: 2,
      credits_per_unit: String(v2Price),
      reserved_credits: String(v2.reserved),
      hold: "RESERVED",
    });

  const statuses = (
    await db.query(
      "SELECT status, count(*)::int AS n FROM jobs GROUP BY 1 ORDER BY 1",
    )
  ).rows;
  // Seed: 6 COMPLETED, 1 FAILED, 3 ACCEPTED, 2 PROCESSING, 2 RECONCILING.
  expect(statuses).toEqual([
    { status: "ACCEPTED", n: 5 },
    { status: "COMPLETED", n: 7 },
    { status: "FAILED", n: 2 },
    { status: "PROCESSING", n: 5 },
    { status: "RECONCILING", n: 4 },
  ]);
  invariantsBefore = await checkWorkspaceInvariants(db);
  expect(invariantsBefore).toMatchObject({
    wallet_mismatches: 0,
    budget_mismatches: 0,
  });
  for (const row of await money(db)) {
    expect(row.available).toBe(row.ledger_available);
    expect(row.reserved).toBe(row.ledger_reserved);
    expect(row.reserved).toBe(row.open_holds);
  }
  catalogAt0020 = await catalog(db);
  before = await snapshot(db);
}, 60_000);

it("applies 0021 and 0022 without changing any existing row, balance, rate snapshot or grant", async () => {
  const db = ownerPool();
  // The stock migrator applies only what is pending (here up to 0022; 0023
  // is rehearsed below), then scripts/runtime-grants.sql of that time.
  await timed("migrate 0021-0022", () => migrateThrough(db, 22));
  expect(await appliedMigrations(db)).toEqual(await expectedMigrations(22));

  const after = await snapshot(db);
  // Only drizzle's own bookkeeping gains rows: 0021 and 0022.
  const ledgerTable = "drizzle.__drizzle_migrations";
  expect(after.rows[ledgerTable]).toHaveLength(23);
  expect(before.rows[ledgerTable]).toHaveLength(21);
  expect(
    before.rows[ledgerTable]!.filter(
      (row) => !after.rows[ledgerTable]!.includes(row),
    ),
  ).toEqual([]);
  const withoutLedger = (rows: Snapshot["rows"]) =>
    Object.fromEntries(
      Object.entries(rows).filter(([table]) => table !== ledgerTable),
    );
  const beforeRows = withoutLedger(before.rows);
  const afterRows = withoutLedger(after.rows);
  expect(Object.keys(afterRows)).toEqual(Object.keys(beforeRows));
  for (const table of Object.keys(beforeRows))
    expect(afterRows[table], table).toEqual(beforeRows[table]);
  expect(
    after.sequences.filter(
      (s) => s.sequencename !== "__drizzle_migrations_id_seq",
    ),
  ).toEqual(
    before.sequences.filter(
      (s) => s.sequencename !== "__drizzle_migrations_id_seq",
    ),
  );
  expect(after.money).toEqual(before.money);
  expect(beforeRows["public.pricing_rule_ledger"]!.length).toBeGreaterThan(0);

  // Schema: only the five functions of 0021/0022 differ, and the two replaced
  // ones keep their owner, SECURITY DEFINER, search_path and ACL.
  const upgraded = await catalog(db);
  const { functions: oldFunctions, ...oldRest } = catalogAt0020;
  const { functions: newFunctions, ...newRest } = upgraded;
  expect(newRest).toEqual(oldRest);
  const oldBy = bySignature(oldFunctions);
  const newBy = bySignature(newFunctions);
  expect([...newBy.keys()].filter((key) => !oldBy.has(key))).toEqual(added);
  expect([...oldBy.keys()].filter((key) => !newBy.has(key))).toEqual([]);
  const changed = [...oldBy.keys()].filter(
    (key) => JSON.stringify(oldBy.get(key)) !== JSON.stringify(newBy.get(key)),
  );
  expect(changed).toEqual(replaced);
  for (const key of replaced)
    expect({ ...newBy.get(key), body: "" }).toEqual({
      ...oldBy.get(key),
      body: "",
    });
  // Between the migration and the grants the runtime keeps its access.
  for (const key of replaced)
    expect(newBy.get(key)!.acl).toContain("film_runtime:EXECUTE");

  await timed("runtime grants", () =>
    grantsAt(db, grantsAfter0022, grants0023 + grants0025),
  );
  catalogAt0022 = await catalog(db);
  const granted = bySignature(catalogAt0022.functions);
  for (const key of [...added, ...replaced]) {
    const fn = granted.get(key)!;
    expect(fn, key).toMatchObject({
      security_definer: true,
      config: ["search_path=pg_catalog, pg_temp"],
      owner: "film_local",
    });
    expect(fn.acl, key).toEqual(["film_local:EXECUTE", "film_runtime:EXECUTE"]);
  }
  const runtimeCan = (
    await db.query(
      `SELECT f, has_function_privilege('film_runtime', f, 'EXECUTE') AS runtime,
         has_function_privilege('public', f, 'EXECUTE') AS public
       FROM unnest($1::text[]) f ORDER BY f`,
      [[...added, ...replaced]],
    )
  ).rows;
  expect(runtimeCan.every((row) => row.runtime && !row.public)).toBe(true);
  // The grants change nothing but the 0021 additions.
  const { functions: grantedFunctions, columns, ...rest } = catalogAt0022;
  const { columns: upgradedColumns, ...upgradedRest } = newRest;
  expect(rest).toEqual(upgradedRest);
  const columnAcl = (rows: typeof columns) =>
    rows
      .filter((row) => row.acl.length)
      .map((row) => `${row.relname}.${row.attname}=${row.acl.join(",")}`);
  const newColumnAcls = columnAcl(columns).filter(
    (entry) => !columnAcl(upgradedColumns).includes(entry),
  );
  expect(newColumnAcls).toHaveLength(1);
  expect(newColumnAcls[0]).toMatch(
    /^dialogue_calls\.frames=.*film_runtime=r\/film_local/,
  );
  expect(
    grantedFunctions.filter(
      (fn) =>
        !added.includes(fn.signature) &&
        JSON.stringify(fn) !== JSON.stringify(newBy.get(fn.signature)),
    ),
  ).toEqual([]);

  // The grants left the data alone too.
  expect((await snapshot(db)).rows).toEqual(after.rows);
  expect(await checkWorkspaceInvariants(db)).toEqual(invariantsBefore);
}, 60_000);

it("leaves in-flight v1 jobs to the v1 Worker: each ends with exactly one SETTLE or RELEASE", async () => {
  const db = ownerPool();
  const id = (name: string) => jobs[name]!.id;
  const inFlight = [
    "reconcilingConfirmed",
    "reconcilingUnknown",
    "submitting",
    "deadLetter",
    "prepared",
    "accepted",
    "undispatched",
  ];
  const legacy = (
    await db.query(
      `SELECT id FROM jobs WHERE billing_details->>'schema_version' IS NULL
         AND status IN ('ACCEPTED','PROCESSING','RECONCILING') ORDER BY id`,
    )
  ).rows.map((row) => row.id as string);
  expect(legacy).toHaveLength(7);

  // The new dialogue entry points refuse v1 and legacy jobs without a write.
  const untouched = await moneyTables(db);
  for (const job of [...inFlight.map(id), ...legacy]) {
    const owned = tokens.submitting!;
    expect(
      (
        await call<{ r: unknown }>("SELECT claim_dialogue_output($1,$2) AS r", [
          job,
          lease,
        ])
      ).r,
    ).toBeNull();
    expect(
      (
        await call<{ r: unknown }>(
          "SELECT fail_dialogue_output($1,$2,$3,NULL) AS r",
          [job, owned.attempt_id, owned.token],
        )
      ).r,
    ).toBe("stale");
    expect(
      (
        await call<{ r: unknown }>(
          "SELECT settle_dialogue_output($1,$2,$3,$4,$5,$6) AS r",
          [
            job,
            owned.attempt_id,
            owned.token,
            44 + 2 * 24_000,
            "a".repeat(64),
            24_000,
          ],
        )
      ).r,
    ).toBe(false);
    expect(
      (
        await call<{ r: unknown }>(
          "SELECT recover_dialogue_execution($1,$2) AS r",
          [job, reconcileMinutes],
        )
      ).r,
    ).toBe("skipped");
    expect(
      (
        await call<{ r: unknown }>(
          "SELECT resolve_dialogue_dead_letter($1) AS r",
          [job],
        )
      ).r,
    ).toBe("MISSING");
  }
  // v1's own dead-letter handler still leaves legacy rows alone.
  for (const job of legacy)
    expect(
      (
        await call<{ r: unknown }>("SELECT resolve_mock_dead_letter($1) AS r", [
          job,
        ])
      ).r,
    ).toBe("HISTORICAL");
  expect(await moneyTables(db)).toEqual(untouched);

  await timed("drive in-flight v1 jobs", async () => {
    // RECONCILING with confirmed usage: verified WAV settles at its v1 price.
    expect(await settleOutput(id("reconcilingConfirmed"))).toBe(true);

    // RECONCILING with unknown outcome: the window ends, the hold is released.
    expect(
      (
        await call<{ r: string }>("SELECT recover_mock_execution($1,$2) AS r", [
          id("reconcilingUnknown"),
          reconcileMinutes,
        ])
      ).r,
    ).toBe("skipped");
    await db.query(
      "UPDATE jobs SET resolution_deadline=now()-interval '1 second' WHERE id=$1",
      [id("reconcilingUnknown")],
    );
    expect(
      (
        await call<{ r: string }>("SELECT recover_mock_execution($1,$2) AS r", [
          id("reconcilingUnknown"),
          reconcileMinutes,
        ])
      ).r,
    ).toBe("refunded");

    // PROCESSING/SUBMITTING: the fence issued before the migration still holds.
    expect(
      await recordOutcome(id("submitting"), tokens.submitting!, "rejected"),
    ).toBe("recorded");

    // PROCESSING/SUBMITTING dead-lettered: refused while leased, refunded after.
    expect(
      (
        await call<{ r: string }>("SELECT resolve_mock_dead_letter($1) AS r", [
          id("deadLetter"),
        ])
      ).r,
    ).toBe("ACTIVE_LEASE");
    await db.query(
      "UPDATE jobs SET lease_expires_at=now()-interval '1 second' WHERE id=$1",
      [id("deadLetter")],
    );
    expect(
      (
        await call<{ r: string }>("SELECT resolve_mock_dead_letter($1) AS r", [
          id("deadLetter"),
        ])
      ).r,
    ).toBe("REFUNDED");

    // PROCESSING/PREPARED with a lapsed lease: requeued, then generated at v1.
    await db.query(
      "UPDATE jobs SET lease_expires_at=now()-interval '1 second' WHERE id=$1",
      [id("prepared")],
    );
    expect(
      (
        await call<{ r: string }>("SELECT recover_mock_execution($1,$2) AS r", [
          id("prepared"),
          reconcileMinutes,
        ])
      ).r,
    ).toBe("requeued");
    await generate(id("prepared"));

    // ACCEPTED and dispatched: the full Worker path at its v2 snapshot.
    await generate(id("accepted"));

    // ACCEPTED, never dispatched, past its deadline: expired and refunded.
    await db.query(
      "UPDATE jobs SET dispatch_deadline=now()-interval '1 second' WHERE id=$1",
      [id("undispatched")],
    );
    expect(
      (
        await call<{ r: boolean }>("SELECT expire_mock_admission($1,$2) AS r", [
          jobs.undispatched!.org,
          id("undispatched"),
        ])
      ).r,
    ).toBe(true);
  });

  const v1 = expectedCharge(v1Price);
  const v2 = expectedCharge(v2Price);
  const settled = (price: typeof v1, version: number) => ({
    status: "COMPLETED",
    pricing_version: version,
    reserved_credits: String(price.reserved),
    charged_credits: String(price.charge),
    hold: "SETTLED",
    settled_amount: String(price.charge),
    reserves: 1,
    settles: 1,
    releases: 0,
    assets: 1,
  });
  const released = (reason: string) => ({
    status: "FAILED",
    internal_error_code: reason,
    charged_credits: null,
    hold: "RELEASED",
    reserves: 1,
    settles: 0,
    releases: 1,
    assets: 0,
  });
  const expected: Record<string, object> = {
    reconcilingConfirmed: settled(v1, 1),
    prepared: settled(v1, 1),
    accepted: settled(v2, 2),
    reconcilingUnknown: released("RECONCILIATION_DEADLINE_EXCEEDED"),
    submitting: released("PROVIDER_REJECTED"),
    deadLetter: released("DLQ_EXHAUSTED"),
    undispatched: released("DISPATCH_DEADLINE_EXCEEDED"),
  };
  for (const name of inFlight)
    expect(await jobRow(id(name)), name).toMatchObject(expected[name]!);

  // Wallets: the grant minus what was settled; no hold left behind.
  const charges = new Map<string, bigint>();
  for (const name of ["completed", ...inFlight]) {
    const row = await jobRow(id(name));
    const org = jobs[name]!.org;
    charges.set(
      org,
      (charges.get(org) ?? 0n) + BigInt(row.charged_credits ?? "0"),
    );
  }
  const wallets = await money(db);
  for (const [org, charged] of charges)
    expect(wallets.find((row) => row.org_id === org)).toEqual({
      org_id: org,
      available: String(grantCredits - charged),
      reserved: "0",
      ledger_available: String(grantCredits - charged),
      ledger_reserved: "0",
      open_holds: "0",
    });
  // Seed wallets and every pre-existing row of untouched jobs are unchanged.
  const ours = new Set(charges.keys());
  expect(wallets.filter((row) => !ours.has(row.org_id))).toEqual(
    before.money.filter((row) => !ours.has(row.org_id)),
  );
  const nowRows = (await snapshot(db)).rows;
  for (const table of [
    "public.credit_ledger",
    "public.assets",
    "public.pricing_rule_ledger",
    "public.pricing_rules",
  ])
    expect(
      before.rows[table]!.filter((row) => !nowRows[table]!.includes(row)),
      table,
    ).toEqual([]);
  for (const job of legacy)
    for (const table of ["public.jobs", "public.credit_reservations"])
      expect(
        nowRows[table]!.filter((row) => row.includes(job)),
        table,
      ).toEqual(before.rows[table]!.filter((row) => row.includes(job)));

  const ledger = (
    await db.query(
      `SELECT job_id, count(*) FILTER (WHERE kind IN ('SETTLE','RELEASE'))::int AS terminal
       FROM credit_ledger WHERE job_id = ANY($1) GROUP BY job_id`,
      [inFlight.map(id)],
    )
  ).rows;
  expect(ledger).toHaveLength(inFlight.length);
  expect(ledger.every((row) => row.terminal === 1)).toBe(true);

  // The dead-lettered SUBMITTING attempt's cost stays unknown by design (v1).
  expect(await checkWorkspaceInvariants(db)).toEqual({
    ...invariantsBefore,
    wallet_mismatches: 0,
    budget_mismatches: 0,
    unknown_attempts: invariantsBefore.unknown_attempts! + 1,
  });
}, 60_000);

// The API with dialogue (schema 2) admission enabled, as dialogue-admission.test.ts builds it.
function dialogueAppFor(sub: string) {
  return request(
    createApp(() => {}, {
      pool: runtimePool(),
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
      admission: async () => ({
        settings: {
          JOB_DISPATCH_DEADLINE_MINUTES: 30,
          MAX_RECONCILING_JOBS_PER_ORG: 2,
        },
        digests: { current: 1, keys: new Map([[1, Buffer.alloc(32, 7)]]) },
      }),
      dialogue: {
        count: async () => 10,
        executionReady: true,
        settings: tokenCountSettings.parse({
          requestsPerMinute: 48,
          counterRevision: "rehearsal-v1",
        }),
      },
    }),
  );
}

type Rows = Record<string, unknown>[];
/** Rows keyed by `key`: which were added, removed or changed. */
function rowDiff(
  before: Rows,
  after: Rows,
  key: (row: Rows[number]) => string,
) {
  const old = new Map(before.map((row) => [key(row), JSON.stringify(row)]));
  const now = new Map(after.map((row) => [key(row), JSON.stringify(row)]));
  return {
    added: [...now.keys()].filter((k) => !old.has(k)).sort(),
    removed: [...old.keys()].filter((k) => !now.has(k)).sort(),
    changed: [...old.keys()]
      .filter((k) => now.has(k) && now.get(k) !== old.get(k))
      .sort(),
  };
}

const flight: Record<string, { org: string; id: string }> = {};
const dialogueClaims: Record<
  string,
  { attempt_id: string; token: string; ordinal: number }
> = {};
let v1Snapshot: Record<string, string>;

it("upgrades the seeded 0022 database to 0023 without changing existing rows, balances, rate snapshots or grants", async () => {
  const db = ownerPool();
  expect(await appliedMigrations(db)).toEqual(await expectedMigrations(22));

  // In-flight work at 0022 (one active job per org then): v1 jobs and v2
  // dialogue jobs admitted through the API.
  await timed("0022 in-flight jobs", async () => {
    const h = await fundedOrg();
    flight.v1Accepted = { org: h.org, id: await h.submit("h-accepted") };
    const { ticket } = await call<{ ticket: string | null }>(
      "SELECT claim_mock_dispatch($1,$2,60)::text AS ticket",
      [h.org, flight.v1Accepted.id],
    );
    expect(
      (
        await call<{ ok: boolean }>(
          "SELECT record_mock_dispatch($1,$2,$3,60) AS ok",
          [h.org, flight.v1Accepted.id, ticket],
        )
      ).ok,
    ).toBe(true);
    const i = await fundedOrg();
    flight.v1Processing = { org: i.org, id: await i.submit("i-processing") };
    tokens.v1Processing = await claimExecution(flight.v1Processing.id);
    v1Snapshot = await beginSubmission(
      flight.v1Processing.id,
      tokens.v1Processing,
    );
    const k = await fundedOrg();
    flight.v1Undispatched = {
      org: k.org,
      id: await k.submit("k-undispatched"),
    };

    // A v2 (dialogue) price for Gemini and two dialogue customers.
    const { id: rule } = (
      await db.query(
        `INSERT INTO pricing_rules(service,provider,model,billing_unit,enabled)
         VALUES ('tts','gemini',$1,'PER_OUTPUT_MINUTE',true)
         ON CONFLICT (service,model) DO UPDATE SET enabled=true RETURNING id`,
        [geminiModel],
      )
    ).rows[0];
    await db.query(
      `INSERT INTO pricing_rule_ledger(pricing_rule_id,version,credits_per_unit,output_ms_per_input_token,
         provider_cost_micro_usd_per_unit,estimation_policy,reason)
       SELECT $1,coalesce(max(version),0)+1,500,550,0,$2,'Migration rehearsal dialogue price'
       FROM pricing_rule_ledger WHERE pricing_rule_id=$1`,
      [
        rule,
        {
          schema_version: 2,
          voices: ["Kore", "Puck"],
          limits: dialogueDefaults,
          gemini: {
            input_micro_usd_per_million: "1000000",
            output_micro_usd_per_million: "18000000",
            valid_until: new Date(Date.now() + 86_400_000).toISOString(),
            max_output_tokens: 13926,
          },
        },
      ],
    );
    await db.query(
      `INSERT INTO provider_controls(provider,enabled) VALUES ('gemini',true)
       ON CONFLICT (provider) DO UPDATE SET enabled=true, paused_reason=NULL, paused_at=NULL`,
    );
    const dialogueJob = async (name: string) => {
      const app = dialogueAppFor("rehearsal-v2-" + randomUUID());
      const org = (await app.get("/v1/me").expect(200)).body.org_id as string;
      await admin
        .post("/v1/admin/orgs/" + org + "/credits/grants")
        .set("Idempotency-Key", "rehearsal-v2-fund")
        .send({ credits: "1000", reason: "Migration rehearsal" })
        .expect(200);
      const { job_id } = (
        await app
          .post("/v1/orgs/" + org + "/jobs")
          .set("Idempotency-Key", name)
          .send({
            schema_version: 2,
            service: "tts",
            model: geminiModel,
            input: {
              speakers: [{ id: "a", voice_id: "Kore" }],
              turns: [{ speaker: "a", text: "One rehearsal line." }],
            },
            max_authorized_credits: "1000",
          })
          .expect(202)
      ).body;
      return { org, id: job_id as string };
    };
    flight.v2Accepted = await dialogueJob("v2-accepted");
    flight.v2Processing = await dialogueJob("v2-processing");
    const claim = (
      await call<{ claim: typeof dialogueClaims.x | null }>(
        "SELECT begin_dialogue_call($1,180,1000000) AS claim",
        [flight.v2Processing.id],
      )
    ).claim;
    expect(claim).not.toBeNull();
    dialogueClaims.v2Processing = claim!;
  });
  const states = async () =>
    Object.fromEntries(
      await Promise.all(
        Object.entries(flight).map(async ([name, job]) => [
          name,
          (await jobRow(job.id)).status,
        ]),
      ),
    );
  expect(await states()).toEqual({
    v1Accepted: "ACCEPTED",
    v1Processing: "PROCESSING",
    v1Undispatched: "ACCEPTED",
    v2Accepted: "ACCEPTED",
    v2Processing: "PROCESSING",
  });
  const invariants0022 = await checkWorkspaceInvariants(db);
  expect(invariants0022).toMatchObject({
    wallet_mismatches: 0,
    budget_mismatches: 0,
  });
  const catalog0022 = await catalog(db);
  expect(catalog0022).toEqual(catalogAt0022); // new jobs only, no schema change
  const before0023 = await snapshot(db);

  // Stop at 0023 to verify its exact changes before applying the follow-up.
  await timed("migrate 0023", () => migrateThrough(db, 23));
  expect(await appliedMigrations(db)).toEqual(await expectedMigrations(23));
  const after = await snapshot(db);
  const ledgerTable = "drizzle.__drizzle_migrations";
  expect(after.rows[ledgerTable]).toHaveLength(24);
  expect(
    before0023.rows[ledgerTable]!.filter(
      (row) => !after.rows[ledgerTable]!.includes(row),
    ),
  ).toEqual([]);
  // Every existing row is unchanged; only the 0023 tables are new, and only
  // the services registry holds rows.
  const newTables = tables0023.map((t) => "public." + t);
  for (const table of Object.keys(before0023.rows))
    if (table !== ledgerTable)
      expect(after.rows[table], table).toEqual(before0023.rows[table]);
  expect(
    Object.keys(after.rows).filter((t) => !(t in before0023.rows)),
  ).toEqual(newTables);
  expect(after.rows["public.services"]).toHaveLength(4);
  for (const table of newTables.filter((t) => t !== "public.services"))
    expect(after.rows[table], table).toEqual([]);
  const withoutLedgerSeq = (rows: typeof after.sequences) =>
    rows.filter((s) => s.sequencename !== "__drizzle_migrations_id_seq");
  expect(withoutLedgerSeq(after.sequences)).toEqual(
    withoutLedgerSeq(before0023.sequences),
  );
  expect(after.money).toEqual(before0023.money);

  // Schema: exactly the 0023 changes.
  const upgraded = await catalog(db);
  const fn = (row: Rows[number]) => row.signature as string;
  const functions = rowDiff(catalog0022.functions, upgraded.functions, fn);
  expect(functions.added).toEqual([...added0023].sort());
  expect(functions.removed).toEqual([]);
  expect(functions.changed).toEqual(guarded0023);
  const oldFns = bySignature(catalog0022.functions);
  const newFns = bySignature(upgraded.functions);
  for (const key of guarded0023)
    expect({ ...newFns.get(key), body: "" }, key).toEqual({
      ...oldFns.get(key),
      body: "",
    });
  const inNew = (relation: unknown) =>
    tables0023.includes(String(relation).replace(/^public\./, ""));
  const relations = rowDiff(catalog0022.relations, upgraded.relations, (r) =>
    String(r.relname),
  );
  expect(relations).toEqual({ added: tables0023, removed: [], changed: [] });
  const columns = rowDiff(
    catalog0022.columns,
    upgraded.columns,
    (r) => `${r.relname}.${r.attname}`,
  );
  expect(columns.removed).toEqual([]);
  expect(columns.changed).toEqual([]);
  expect(columns.added.every((c) => inNew(c.split(".")[0]))).toBe(true);
  const constraints = rowDiff(
    catalog0022.constraints,
    upgraded.constraints,
    (r) => `${r.relation}.${r.conname}`,
  );
  expect(constraints.removed).toEqual([
    "pricing_rules.pricing_rules_service_check",
    "pricing_rules.pricing_rules_unit_matches_service_ck",
  ]);
  expect(constraints.changed).toEqual([]);
  expect(constraints.added.filter((c) => !inNew(c.split(".")[0]))).toEqual([
    "pricing_rules.pricing_rules_service_unit_fk",
  ]);
  const indexes = rowDiff(
    catalog0022.indexes,
    upgraded.indexes,
    (r) => `${r.tablename}.${r.indexname}`,
  );
  expect(indexes.removed).toEqual(["jobs.jobs_active_per_org_idx"]);
  expect(indexes.changed).toEqual([]);
  expect(indexes.added.filter((i) => !inNew(i.split(".")[0]))).toEqual([
    "jobs.jobs_active_org_idx",
  ]);
  const triggers = rowDiff(
    catalog0022.triggers,
    upgraded.triggers,
    (r) => `${r.relation}.${r.tgname}`,
  );
  expect(triggers.removed).toEqual([]);
  expect(triggers.changed).toEqual([]);
  expect(triggers.added.filter((t) => !inNew(t.split(".")[0]))).toEqual([
    "jobs.jobs_active_per_org_limit",
  ]);
  for (const part of ["schema", "policies", "types", "defaultAcl"] as const)
    expect(upgraded[part], part).toEqual(catalog0022[part]);
  // Between the migration and the grants the runtime keeps its access.
  for (const key of [
    "claim_mock_dispatch(uuid,uuid,integer)",
    "expire_mock_admission(uuid,uuid)",
  ])
    expect(newFns.get(key)!.acl, key).toContain("film_runtime:EXECUTE");

  // The full grants change only the ACLs of 0023 objects.
  await timed("runtime grants 0023", () =>
    grantsAt(db, grantsIn0025, grants0025),
  );
  catalogUpgraded = await catalog(db);
  const grantedFns = rowDiff(upgraded.functions, catalogUpgraded.functions, fn);
  expect(grantedFns.added).toEqual([]);
  expect(grantedFns.removed).toEqual([]);
  expect(grantedFns.changed.every((k) => added0023.includes(k))).toBe(true);
  expect(grantedFns.changed).toContain("begin_item_job(uuid,integer,bigint)");
  expect(
    rowDiff(upgraded.relations, catalogUpgraded.relations, (r) =>
      String(r.relname),
    ).changed,
  ).toEqual(["services"]);
  const grantedColumns = rowDiff(
    upgraded.columns,
    catalogUpgraded.columns,
    (r) => `${r.relname}.${r.attname}`,
  ).changed;
  expect(grantedColumns.length).toBeGreaterThan(0);
  expect(grantedColumns.every((c) => /^(voices|job_calls)\./.test(c))).toBe(
    true,
  );
  for (const part of [
    "schema",
    "constraints",
    "indexes",
    "triggers",
    "policies",
    "types",
    "defaultAcl",
  ] as const)
    expect(catalogUpgraded[part], part).toEqual(upgraded[part]);
  expect((await snapshot(db)).rows).toEqual(after.rows);
  expect(await checkWorkspaceInvariants(db)).toEqual(invariants0022);
}, 90_000);

it("finishes in-flight v1 and v2 jobs after 0023 under the service guards", async () => {
  const db = ownerPool();
  const id = (name: string) => flight[name]!.id;
  const inFlight = Object.keys(flight);
  // The per-item (schema 3) entry points refuse them without a write.
  const untouched = await moneyTables(db);
  for (const name of inFlight) {
    const job = id(name);
    expect(
      (
        await call<{ r: unknown }>(
          "SELECT begin_item_job($1,300,1000000) AS r",
          [job],
        )
      ).r,
      name,
    ).toBeNull();
    for (const sql of [
      "SELECT claim_item_dispatch($1,30) AS r",
      "SELECT claim_item_reconciliation($1,300) AS r",
    ])
      expect((await call<{ r: unknown }>(sql, [job])).r, sql).toBeNull();
    expect(
      (await call<{ r: unknown }>("SELECT recover_item_job($1,15) AS r", [job]))
        .r,
    ).toBe("skipped");
  }
  expect(await moneyTables(db)).toEqual(untouched);

  await timed("drive 0023 in-flight jobs", async () => {
    // v1 ACCEPTED and dispatched: the full Worker path at its v2 price.
    await generate(id("v1Accepted"));
    // v1 PROCESSING: the fence issued before the migration still holds.
    expect(
      await recordOutcome(
        id("v1Processing"),
        tokens.v1Processing!,
        "confirmed",
        v1Snapshot,
      ),
    ).toBe("recorded");
    expect(await settleOutput(id("v1Processing"))).toBe(true);
    // v1 ACCEPTED, never dispatched, past its deadline: refunded.
    await db.query(
      "UPDATE jobs SET dispatch_deadline=now()-interval '1 second' WHERE id=$1",
      [id("v1Undispatched")],
    );
    expect(
      (
        await call<{ r: boolean }>("SELECT expire_mock_admission($1,$2) AS r", [
          flight.v1Undispatched!.org,
          id("v1Undispatched"),
        ])
      ).r,
    ).toBe(true);
    // v2 ACCEPTED: woken and begun through lock_dialogue_job's guard.
    expect(
      (
        await call<{ r: string | null }>(
          "SELECT claim_dialogue_wake($1,30)::text AS r",
          [id("v2Accepted")],
        )
      ).r,
    ).not.toBeNull();
    const claim = (
      await call<{ claim: typeof dialogueClaims.x | null }>(
        "SELECT begin_dialogue_call($1,180,1000000) AS claim",
        [id("v2Accepted")],
      )
    ).claim;
    expect(claim).not.toBeNull();
    const record = (
      job: string,
      by: typeof dialogueClaims.x,
      outcome: string,
      input: number | null,
      output: number | null,
    ) =>
      call<{ r: string }>(
        "SELECT record_dialogue_call($1,$2,$3,$4,$5,$6,$7,15) AS r",
        [job, by.attempt_id, by.token, by.ordinal, outcome, input, output],
      );
    await record(id("v2Accepted"), claim!, "non_billable", null, null);
    // v2 PROCESSING: the call submitted before the migration is recorded.
    await record(
      id("v2Processing"),
      dialogueClaims.v2Processing!,
      "unusable",
      5,
      20,
    );
  });

  const v2 = expectedCharge(v2Price);
  expect(await jobRow(id("v1Accepted"))).toMatchObject({
    status: "COMPLETED",
    pricing_version: 2,
    charged_credits: String(v2.charge),
    hold: "SETTLED",
    settles: 1,
    releases: 0,
  });
  expect(await jobRow(id("v1Processing"))).toMatchObject({
    status: "COMPLETED",
    pricing_version: 2,
    charged_credits: String(v2.charge),
    hold: "SETTLED",
    settles: 1,
  });
  expect(await jobRow(id("v1Undispatched"))).toMatchObject({
    status: "FAILED",
    internal_error_code: "DISPATCH_DEADLINE_EXCEEDED",
    hold: "RELEASED",
    releases: 1,
  });
  for (const name of ["v2Accepted", "v2Processing"])
    expect(await jobRow(id(name)), name).toMatchObject({
      status: "FAILED",
      charged_credits: null,
      hold: "RELEASED",
      reserves: 1,
      settles: 0,
      releases: 1,
      assets: 0,
    });
  const ledger = (
    await db.query(
      `SELECT job_id, count(*) FILTER (WHERE kind IN ('SETTLE','RELEASE'))::int AS terminal
       FROM credit_ledger WHERE job_id = ANY($1) GROUP BY job_id`,
      [inFlight.map(id)],
    )
  ).rows;
  expect(ledger).toHaveLength(inFlight.length);
  expect(ledger.every((row) => row.terminal === 1)).toBe(true);
  for (const row of await money(db)) {
    expect(row.available).toBe(row.ledger_available);
    expect(row.reserved).toBe(row.ledger_reserved);
    expect(row.reserved).toBe(row.open_holds);
  }
  for (const name of inFlight)
    expect(
      (await money(db)).find((row) => row.org_id === flight[name]!.org)
        ?.reserved,
      name,
    ).toBe("0");
  expect(await checkWorkspaceInvariants(db)).toMatchObject({
    wallet_mismatches: 0,
    budget_mismatches: 0,
  });
  // 0023's limit holds for new admissions: three active jobs per org.
  const z = appFor("rehearsal-" + randomUUID());
  const zOrg = (await z.get("/v1/me").expect(200)).body.org_id as string;
  await admin
    .post("/v1/admin/orgs/" + zOrg + "/credits/grants")
    .set("Idempotency-Key", "rehearsal-fund")
    .send({ credits: grantCredits.toString(), reason: "Migration rehearsal" })
    .expect(200);
  const submit = (key: string) =>
    z
      .post("/v1/orgs/" + zOrg + "/jobs")
      .set("Idempotency-Key", key)
      .send({
        service: "tts",
        model,
        input: { text, voice_id: "mock-narrator" },
        max_authorized_credits: "50",
      });
  for (const key of ["z-1", "z-2", "z-3"]) await submit(key).expect(202);
  expect((await submit("z-4").expect(409)).body.error.code).toBe(
    "ACTIVE_JOB_LIMIT",
  );
}, 60_000);

it("applies 0024 to the populated 0023 database without rewriting evidence or grants", async () => {
  const db = ownerPool();
  const evidence = await snapshot(db);
  const previous = await catalog(db);
  await timed("migrate 0024", () => migrateThrough(db, 24));
  expect(await appliedMigrations(db)).toEqual(await expectedMigrations(24));
  const upgraded = await snapshot(db);
  expect(
    Object.entries(upgraded.rows).filter(
      ([table]) => table !== "drizzle.__drizzle_migrations",
    ),
  ).toEqual(
    Object.entries(evidence.rows).filter(
      ([table]) => table !== "drizzle.__drizzle_migrations",
    ),
  );
  expect(upgraded.money).toEqual(evidence.money);
  catalogUpgraded = await catalog(db);
  expect(catalogUpgraded.functions.map(({ acl }) => acl)).toEqual(
    previous.functions.map(({ acl }) => acl),
  );
  expect(await checkWorkspaceInvariants(runtimePool())).toMatchObject({
    wallet_mismatches: 0,
    budget_mismatches: 0,
  });
}, 60_000);

it("upgrades the 0024 database to 0025 without changing existing rows, balances or grants", async () => {
  const db = ownerPool();
  const before = await snapshot(db);
  const catalog0024 = await catalog(db);
  const invariants0024 = await checkWorkspaceInvariants(db);
  // The production path: the stock migrator on the real folder applies only
  // what is pending (0025), then scripts/runtime-grants.sql.
  await timed("migrate 0025", () => migrate(drizzle(db), { migrationsFolder }));
  expect(await appliedMigrations(db)).toEqual(await expectedMigrations(25));
  await timed("runtime grants 0025", () => grantLocalRuntime(db));
  const after = await snapshot(db);
  const ledgerTable = "drizzle.__drizzle_migrations";
  expect(after.rows[ledgerTable]).toHaveLength(
    before.rows[ledgerTable]!.length + 1,
  );
  for (const table of Object.keys(before.rows))
    if (table !== ledgerTable)
      expect(after.rows[table], table).toEqual(before.rows[table]);
  expect(Object.keys(after.rows).filter((t) => !(t in before.rows))).toEqual([
    "public.provider_budgets",
  ]);
  expect(after.rows["public.provider_budgets"]).toEqual([]);
  expect(after.money).toEqual(before.money);

  const upgraded0025 = await catalog(db);
  const fn = (row: Rows[number]) => row.signature as string;
  const functions = rowDiff(catalog0024.functions, upgraded0025.functions, fn);
  expect(functions.added).toEqual(added0025);
  expect(functions.removed).toEqual([]);
  expect(functions.changed).toEqual(replaced0025);
  const relations = rowDiff(
    catalog0024.relations,
    upgraded0025.relations,
    (r) => String(r.relname),
  );
  expect(relations.removed).toEqual([]);
  expect(relations.changed).toEqual([]);
  expect(relations.added).toContain("provider_budgets");
  const indexes = rowDiff(catalog0024.indexes, upgraded0025.indexes, (r) =>
    String(r.indexname),
  );
  expect(indexes.removed).toEqual([]);
  expect(indexes.changed).toEqual([]);
  expect(indexes.added).toEqual([
    "credit_ledger_org_overage_idx",
    "provider_budgets_provider_month_pk",
  ]);
  // job_attempts.budget_month: the foreign key to platform_budgets becomes a
  // trigger that also accepts an OpenRouter job's provider_budgets month.
  const constraints = rowDiff(
    catalog0024.constraints,
    upgraded0025.constraints,
    (r) => `${r.relation}.${r.conname}`,
  );
  // Longer sfx and bgm clips: OVERAGE ledger entries, charges past the hold,
  // and a balance below zero only through credit_accounts_available_guard.
  expect(constraints.removed).toEqual([
    "credit_accounts.credit_accounts_available_check",
    "job_attempts.job_attempts_budget_month_fkey",
  ]);
  expect(constraints.changed).toEqual([
    "credit_ledger.credit_ledger_kind_check",
    "credit_ledger.credit_ledger_shape_ck",
    "jobs.jobs_charge_within_reserved_ck",
  ]);
  // A constraint trigger is also a constraint (contype 't').
  expect(
    constraints.added.filter((c) => !c.startsWith("provider_budgets.")),
  ).toEqual(["job_attempts.job_attempts_budget_month_guard"]);
  const triggers = rowDiff(
    catalog0024.triggers,
    upgraded0025.triggers,
    (r) => `${r.relation}.${r.tgname}`,
  );
  expect(triggers.removed).toEqual([]);
  expect(triggers.changed).toEqual([]);
  expect(triggers.added).toEqual([
    "credit_accounts.credit_accounts_available_guard",
    "job_attempts.job_attempts_budget_month_guard",
    "provider_budgets.provider_budgets_set_updated_at",
  ]);
  for (const part of ["schema", "policies", "types", "defaultAcl"] as const)
    expect(upgraded0025[part], part).toEqual(catalog0024[part]);
  catalogUpgraded = upgraded0025;
  expect(await checkWorkspaceInvariants(db)).toEqual(invariants0024);
}, 60_000);

it("installs 0000-0025 and the runtime grants cleanly on an empty database", async () => {
  const db = empty!;
  await timed("migrate empty 0000-0025", () =>
    migrate(drizzle(db), { migrationsFolder }),
  );
  await timed("empty runtime grants", () => grantLocalRuntime(db));
  expect(await appliedMigrations(db)).toEqual(await expectedMigrations(25));
  const fresh = await catalog(db);
  // A fresh install and the upgrade converge on the same schema and grants.
  expect(fresh).toEqual(catalogUpgraded);
  const rows = (await snapshot(db)).rows;
  expect(
    Object.entries(rows)
      .filter(
        ([table, data]) =>
          table !== "drizzle.__drizzle_migrations" && data.length,
      )
      .map(([table]) => table),
  ).toEqual(["public.services"]); // the registry rows of 0023
  expect(await checkWorkspaceInvariants(db)).toEqual({
    wallet_mismatches: 0,
    budget_mismatches: 0,
    unknown_attempts: 0,
    pending_assets: 0,
    pending_projects: 0,
  });
}, 60_000);

it("upgrades a 0015 Sydney-shaped database with a held v1 job to 0025", async () => {
  const name = `rehearsal_${suffix}_sydney`;
  await marker!.query(`CREATE DATABASE "${name}" TEMPLATE template0`);
  created.push(name);
  const db = createPool(host + name);
  const login = createPool(runtimeHost + name);
  try {
    await migrateThrough(db, 15);
    expect(await appliedMigrations(db)).toEqual(await expectedMigrations(15));
    await grantsAt(db, grantsAfter0015, 10 + grants0023 + grants0025);
    const customer = appFor("sydney-v1-customer", login);
    const operator = appFor("sydney-v1-admin", login);
    const { org_id: org } = (await customer.get("/v1/me").expect(200)).body;
    const { id: adminId } = (await operator.get("/v1/me").expect(200)).body;
    await db.query("INSERT INTO platform_admins(user_id) VALUES ($1)", [
      adminId,
    ]);
    await db.query(
      `WITH rule AS (
        INSERT INTO pricing_rules(service,provider,model,billing_unit,enabled)
        VALUES ('tts','mock',$1,'PER_OUTPUT_MINUTE',true) RETURNING id
      ) INSERT INTO pricing_rule_ledger(pricing_rule_id,version,credits_per_unit,
        output_ms_per_input_token,provider_cost_micro_usd_per_unit,estimation_policy,reason)
      SELECT id,1,60,200,300,$2,'Sydney migration rehearsal' FROM rule`,
      [model, policy],
    );
    await db.query(
      "INSERT INTO provider_controls(provider,enabled) VALUES ('mock',true)",
    );
    await operator
      .post(`/v1/admin/orgs/${org}/credits/grants`)
      .set("Idempotency-Key", "sydney-rehearsal-grant")
      .send({ credits: "100", reason: "Sydney migration rehearsal" })
      .expect(200);
    const submitted = () =>
      customer
        .post(`/v1/orgs/${org}/jobs`)
        .set("Idempotency-Key", "sydney-rehearsal-job")
        .send({
          service: "tts",
          model,
          input: { text, voice_id: "mock-narrator" },
          max_authorized_credits: "50",
        });
    const { job_id: job } = (await submitted().expect(202)).body;
    const snapshotJob = () =>
      db.query(
        "SELECT to_jsonb(j) - 'dialogue_continue_until' AS evidence FROM jobs j WHERE id=$1",
        [job],
      );
    const original = (await snapshotJob()).rows;
    expect(original[0].evidence.status).toBe("ACCEPTED");
    const wallets = await money(db);
    await migrate(drizzle(db), { migrationsFolder });
    await grantLocalRuntime(db);
    expect(await appliedMigrations(db)).toEqual(await expectedMigrations(25));
    expect((await snapshotJob()).rows).toEqual(original);
    expect(await money(db)).toEqual(wallets);
    expect((await submitted().expect(202)).body.job_id).toBe(job);
    expect(await checkWorkspaceInvariants(login)).toMatchObject({
      wallet_mismatches: 0,
      budget_mismatches: 0,
    });
    expect(
      (
        await login.query(
          "SELECT count(attempt_id)::int AS n FROM dialogue_calls",
        )
      ).rows[0].n,
    ).toBe(0);
  } finally {
    await Promise.all([db.end(), login.end()]);
  }
}, 60_000);

it("sweeps only rehearsal databases a killed run left more than an hour ago", () => {
  const now = Date.now();
  const name = (at: number, kind: string) =>
    `rehearsal_${at.toString(16).padStart(12, "0")}abcd_${kind}`;
  const old = now - 61 * 60 * 1000;
  const recent = now - 59 * 60 * 1000;
  expect(
    staleRehearsals(
      [
        name(old, "upgraded"),
        name(old, "empty"),
        name(recent, "upgraded"),
        upgradedDb,
        emptyDb,
        name(old, "other"),
        "film_local",
        `x${name(old, "empty")}`,
      ],
      now,
    ),
  ).toEqual([name(old, "upgraded"), name(old, "empty")]);
  expect(rehearsalName.test(upgradedDb)).toBe(true);
  expect(rehearsalName.test(emptyDb)).toBe(true);
});
