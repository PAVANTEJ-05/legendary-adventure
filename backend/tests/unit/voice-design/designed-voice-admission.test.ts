// Admission of TTS (admitJob) and dialogue (admitDialogueJob) jobs that use a
// designed voice: find_usable_voice is asked for the org, and the persisted
// pricing snapshot (billing_details) records which designed voices were used.
import { randomBytes, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { expect, test } from "vitest";
import { ApiError } from "../../../src/common/api-error.js";
import {
  admitDialogueJob,
  admitJob,
} from "../../../src/modules/jobs/admission.js";
import { dialoguePricing } from "../../../src/modules/pricing/dialogue-estimate.js";
import { createFakePool, type QueryCall } from "../helpers/fake-pool.js";

const ORG = randomUUID();
const RULE = randomUUID();
const OWN = randomUUID();
const GLOBAL = randomUUID();
const MODEL = "gemini-3.8-flash-tts";
const identity = { org: ORG, user: randomUUID(), key: "designed-voice-key" };
const config = {
  settings: {
    JOB_DISPATCH_DEADLINE_MINUTES: 30,
    MAX_RECONCILING_JOBS_PER_ORG: 2,
  },
  digests: { current: 1, keys: new Map([[1, randomBytes(32)]]) },
};
const rates = {
  input_micro_usd_per_million: "500000",
  output_micro_usd_per_million: "9000000",
  valid_until: "2100-01-01T00:00:00Z",
};
const usable: Record<string, { voice_id: string; scope: string }> = {
  voice_own: { voice_id: OWN, scope: "ORG" },
  voice_global: { voice_id: GLOBAL, scope: "GLOBAL" },
};

function client(pricing: object) {
  const fake = createFakePool();
  fake
    .respond(/FROM pricing_rules/, [pricing])
    .respond(/status IN \('ACCEPTED','PROCESSING'\)/, [
      { active: false, reconciling: 0 },
    ])
    .respond(/lock_dialogue_pricing_rule/, [{ enabled: true }])
    .respond(/lock_generation_provider/, [{ enabled: true }])
    .respond(/INSERT INTO jobs/, [{ job_id: randomUUID() }])
    .respond(/reserve_job_credits/, [{ reserved: true }])
    .respond(/find_usable_voice/, (c: QueryCall) => {
      const [org, provider, id] = c.values as string[];
      const found = org === ORG && provider === "gemini" && usable[id];
      return [
        {
          voice: found && {
            ...found,
            provider: "gemini",
            provider_voice_id: id,
            model: MODEL,
            language_code: "en-US",
          },
        },
      ];
    });
  return { fake, db: fake.client as unknown as PoolClient };
}
const snapshotOf = (fake: ReturnType<typeof createFakePool>) =>
  fake.find(/INSERT INTO jobs/)[0].values![13] as Record<string, unknown>;
const code = async (run: () => Promise<unknown>) => {
  try {
    await run();
  } catch (error) {
    return (error as ApiError).code;
  }
  return "admitted";
};

const ttsPrice = {
  id: RULE,
  model: MODEL,
  provider: "gemini",
  version: 3,
  credits_per_unit: "500",
  output_ms_per_input_token: 50,
  provider_cost_micro_usd_per_unit: "0",
  estimation_policy: {
    schema_version: 1,
    voices: ["Kore"],
    max_input_bytes: 4096,
    max_output_ms: 120_000,
    input_credits_per_thousand: "0",
    input_micro_usd_per_thousand: "0",
    fixed_fee_credits: "1",
    fixed_fee_micro_usd: "0",
    reservation_buffer_bps: 0,
    gemini: { ...rates, max_output_tokens: 3000 },
  },
};
const ttsJob = (voice_id: string) => ({
  service: "tts" as const,
  model: MODEL,
  input: { text: "Hello there", voice_id },
  max_authorized_credits: "1000",
});

test("TTS admission persists the designed voice it resolved", async () => {
  const { fake, db } = client(ttsPrice);
  await expect(
    admitJob(db, identity, ttsJob("voice_own"), config),
  ).resolves.toMatchObject({ newlyAccepted: true });
  expect(snapshotOf(fake).designed_voices).toEqual([
    { id: OWN, voice_id: "voice_own", scope: "ORG" },
  ]);
});

test("TTS admission with Kore persists no designed voices", async () => {
  const { fake, db } = client(ttsPrice);
  await admitJob(db, identity, ttsJob("Kore"), config);
  expect(snapshotOf(fake)).not.toHaveProperty("designed_voices");
  expect(fake.find(/find_usable_voice/)).toHaveLength(0);
});

test("TTS admission refuses an unusable designed voice before holding credits", async () => {
  const { fake, db } = client(ttsPrice);
  expect(
    await code(() => admitJob(db, identity, ttsJob("voice_other"), config)),
  ).toBe("VOICE_UNAVAILABLE");
  expect(fake.find(/INSERT INTO jobs|reserve_job_credits/)).toHaveLength(0);
});

const policy = dialoguePricing.parse({
  version: 2,
  voices: ["Kore", "Puck"],
  gemini: { ...rates, max_output_tokens: 13926 },
});
const dialoguePrice = {
  id: RULE,
  version: 2,
  estimation_policy: { schema_version: "2", ...policy },
  credits_per_unit: "500",
  output_ms_per_input_token: 550,
};
const dialogueJob = (voices: Record<string, string>) => ({
  schema_version: 2 as const,
  service: "tts" as const,
  model: MODEL as typeof MODEL,
  input: {
    speakers: Object.entries(voices).map(([id, voice_id]) => ({
      id,
      voice_id,
    })),
    turns: Object.keys(voices).map((speaker) => ({
      speaker,
      text: `Hello from ${speaker}`,
    })),
  },
  max_authorized_credits: "1000",
});

test("dialogue admission with mixed speakers persists only the designed voices", async () => {
  const { fake, db } = client(dialoguePrice);
  const job = dialogueJob({ a: "Kore", b: "voice_global", c: "voice_own" });
  await expect(
    admitDialogueJob(
      db,
      identity,
      job,
      config,
      { id: RULE, policy },
      [10, 10, 10],
    ),
  ).resolves.toMatchObject({ newlyAccepted: true });
  expect(snapshotOf(fake).designed_voices).toEqual([
    { id: GLOBAL, voice_id: "voice_global", scope: "GLOBAL" },
    { id: OWN, voice_id: "voice_own", scope: "ORG" },
  ]);
});

test("dialogue admission refuses a speaker's unusable designed voice", async () => {
  const { fake, db } = client(dialoguePrice);
  const job = dialogueJob({ a: "Kore", b: "voice_other" });
  expect(
    await code(() =>
      admitDialogueJob(
        db,
        identity,
        job,
        config,
        { id: RULE, policy },
        [10, 10],
      ),
    ),
  ).toBe("VOICE_UNAVAILABLE");
  expect(fake.find(/INSERT INTO jobs/)).toHaveLength(0);
});
