// The operator's Voice Design launch price (scripts/voice-design-pricing.sql)
// on a throwaway database migrated 0000..0023 with the runtime grants, as a
// deployed environment has it before go-live. The catalog is read as
// film_runtime, the role the API uses.
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import type { Pool } from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { grantLocalRuntime } from "../../scripts/local-runtime-grants.js";
import { disposablePool } from "../../scripts/local-target.js";
import { createPool } from "../../src/database/client.js";
import { buildCatalog } from "../../src/services/voice-design/routes.js";

const database = "voice_design_pricing_" + randomBytes(8).toString("hex");
const script = fileURLToPath(
  new URL("../../scripts/voice-design-pricing.sql", import.meta.url),
);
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

const voiceDesign = async () =>
  (
    (await buildCatalog(runtime)).services as {
      service: string;
      enabled: boolean;
      models: {
        id: string;
        credits_per_unit: string;
        limits: { max_variants: number };
      }[];
    }[]
  ).find((s) => s.service === "voice_design");

it("before the script, voice design is not an enabled service", async () => {
  expect((await voiceDesign())?.enabled ?? false).toBe(false);
});

it("installs and enables the launch price once, however often it runs", async () => {
  const sql = await readFile(script, "utf8");
  await owner.query(sql);
  await owner.query(sql);

  const rows = (
    await owner.query(
      `SELECT r.provider, r.model, r.billing_unit, r.enabled, l.version,
              l.credits_per_unit::text, l.provider_cost_micro_usd_per_unit::text AS cost,
              l.estimation_policy
       FROM pricing_rules r JOIN pricing_rule_ledger l ON l.pricing_rule_id = r.id
       WHERE r.service = 'voice_design'`,
    )
  ).rows;
  expect(rows).toEqual([
    {
      provider: "gemini",
      model: "gemini-3.8-flash-tts",
      billing_unit: "PER_ITEM",
      enabled: true,
      version: 1,
      credits_per_unit: "1200",
      cost: "20000",
      estimation_policy: { max_items: 3, voice_provider_slots: 200 },
    },
  ]);

  const entry = await voiceDesign();
  expect(entry?.enabled).toBe(true);
  expect(entry?.models).toHaveLength(1);
  expect(entry?.models[0]).toMatchObject({
    id: "gemini-3.8-flash-tts",
    credits_per_unit: "1200",
    limits: { max_variants: 3 },
  });
});
