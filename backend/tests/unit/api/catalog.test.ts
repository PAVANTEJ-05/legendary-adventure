/* eslint-disable @typescript-eslint/no-explicit-any -- test fakes and spec-shaped fixtures */
// GET /v1/orgs/:orgId/catalog (services/voice-design/routes.ts buildCatalog):
// services, models, prices and limits from the latest effective price of
// every pricing rule plus the registered service modules.
import { beforeEach, expect, test, vi } from "vitest";
import { V, orgPath, voiceWorld } from "../helpers/voices.helpers.js";

beforeEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const dialogueRow = {
  service: "tts",
  model: "gemini-3.8-flash-tts",
  billing_unit: "PER_OUTPUT_MINUTE",
  enabled: true,
  credits_per_unit: "500",
  estimation_policy: {
    schema_version: 2,
    voices: ["Kore"],
    limits: { maxTurns: 12, maxCalls: 12, continuationMinutes: 60 },
  },
  dialogue: true,
};
const singleRow = {
  ...dialogueRow,
  credits_per_unit: "60",
  estimation_policy: {
    schema_version: 1,
    voices: ["Kore"],
    max_input_bytes: 256,
    max_output_ms: 12000,
  },
  dialogue: false,
};
const mockRow = {
  ...singleRow,
  model: "mock-tts-v1",
  credits_per_unit: "60",
  estimation_policy: {
    schema_version: 1,
    voices: ["mock-narrator"],
    max_input_bytes: 4096,
    max_output_ms: 120000,
  },
};
const voiceRow = (enabled: boolean, max_items = 3) => ({
  service: "voice_design",
  model: "gemini-3.8-flash-tts",
  billing_unit: "PER_ITEM",
  enabled,
  credits_per_unit: "1200",
  estimation_policy: { max_items, voice_provider_slots: 200 },
  dialogue: false,
});
const service = (body: any, name: string) =>
  body.services.find((s: any) => s.service === name);

test("the catalog lists TTS (dialogue first) and an enabled voice design with its limits", async () => {
  const w = voiceWorld({ priceRows: [singleRow, dialogueRow, voiceRow(true)] });
  const res = await w.call({ path: orgPath("/catalog") });
  expect(res.status).toBe(200);
  expect(service(res.body, "tts")).toEqual({
    service: "tts",
    enabled: true,
    models: [
      {
        id: "gemini-3.8-flash-tts",
        label: "Gemini 3.8 Flash TTS",
        summary: "One voice or a dialogue of several speakers.",
        billing_unit: "minute",
        credits_per_unit: "500",
        limits: {
          max_chars: 16384,
          max_turn_chars: 8000,
          max_turns: 12,
          max_speakers: 12,
          max_style_chars: 500,
          max_request_bytes: 16384,
        },
      },
    ],
  });
  expect(service(res.body, "voice_design")).toEqual({
    service: "voice_design",
    enabled: true,
    models: [
      {
        id: "gemini-3.8-flash-tts",
        label: "Voice design",
        summary: "A new voice from a description.",
        billing_unit: "voice",
        credits_per_unit: "1200",
        limits: {
          max_variants: 3,
          description: { min: 20, max: 1000 },
          name: { min: 1, max: 60 },
          org_voice_cap: 50,
        },
      },
    ],
  });
});

test("a disabled voice design shows enabled false", async () => {
  const w = voiceWorld({ priceRows: [dialogueRow, voiceRow(false)] });
  const res = await w.call({ path: orgPath("/catalog") });
  const vd = service(res.body, "voice_design");
  expect(vd.enabled).toBe(false);
  expect(vd.models[0].credits_per_unit).toBe("1200");
});

test("a price that allows fewer items lowers max_variants", async () => {
  const w = voiceWorld({ priceRows: [voiceRow(true, 2)] });
  const res = await w.call({ path: orgPath("/catalog") });
  expect(service(res.body, "voice_design").models[0].limits.max_variants).toBe(
    2,
  );
});

test("two enabled voice design rules leave voice design disabled", async () => {
  const w = voiceWorld({ priceRows: [voiceRow(true), voiceRow(true)] });
  const res = await w.call({ path: orgPath("/catalog") });
  expect(service(res.body, "voice_design").enabled).toBe(false);
});

test("a single-voice TTS price shows its own limits; disabled TTS rules are left out", async () => {
  const w = voiceWorld({
    priceRows: [mockRow, { ...dialogueRow, enabled: false }],
  });
  const res = await w.call({ path: orgPath("/catalog") });
  expect(service(res.body, "tts").models).toEqual([
    {
      id: "mock-tts-v1",
      label: "Mock TTS",
      summary: "One voice.",
      billing_unit: "minute",
      credits_per_unit: "60",
      limits: { max_input_bytes: 4096, max_output_ms: 120000 },
    },
  ]);
});

test("with no prices every service is disabled", async () => {
  const w = voiceWorld({ priceRows: [] });
  const res = await w.call({ path: orgPath("/catalog") });
  expect(res.body).toEqual({
    services: [
      { service: "tts", enabled: false, models: [] },
      { service: "voice_design", enabled: false, models: [] },
      { service: "sfx", enabled: false, models: [] },
      { service: "bgm", enabled: false, models: [] },
    ],
  });
});

test("the catalog reads the latest effective price of each rule", async () => {
  const w = voiceWorld({ priceRows: [] });
  await w.call({ path: orgPath("/catalog") });
  const [read] = w.fake.find(/FROM pricing_rules r/);
  expect(read.text).toMatch(/DISTINCT ON \(r\.id/);
  expect(read.text).toMatch(/p\.created_at <= statement_timestamp\(\)/);
  expect(read.text).toMatch(/p\.version DESC/);
});

test("the catalog needs membership of the org and a valid token", async () => {
  const w = voiceWorld({ priceRows: [dialogueRow] });
  const other = await w.call({ path: orgPath("/catalog", V.OTHER_ORG) });
  expect(other.status).toBe(403);
  expect(w.fake.find(/FROM pricing_rules r/)).toHaveLength(0);
  const anon = voiceWorld({ claims: null });
  const res = await anon.call({ path: orgPath("/catalog") });
  expect(res.status).toBe(401);
});
