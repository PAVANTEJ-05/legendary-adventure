// services/voice-design/resolve-voice.ts: which voice a TTS or dialogue job
// may use (resolveVoice, resolveDialogueVoices), the TTS estimate path that
// uses it, and recording a designed voice's use after settlement.
import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { beforeEach, expect, test, vi } from "vitest";
import { ApiError } from "../../../src/common/api-error.js";
import { estimateJob } from "../../../src/modules/jobs/admission.js";
import {
  recordDesignedVoiceUse,
  recordVoiceUse,
  resolveDialogueVoices,
  resolveVoice,
} from "../../../src/services/voice-design/resolve-voice.js";
import { createFakePool, type QueryCall } from "../helpers/fake-pool.js";

beforeEach(() => {
  vi.restoreAllMocks();
});

const ORG_A = randomUUID();
const ORG_B = randomUUID();
const MODEL = "gemini-3.8-flash-tts";
type Row = {
  id: string;
  provider_voice_id: string;
  org: string | null;
  scope: "ORG" | "GLOBAL";
  status: string;
  model?: string;
};
const voice = (provider_voice_id: string, change: Partial<Row> = {}): Row => ({
  id: randomUUID(),
  provider_voice_id,
  org: ORG_A,
  scope: "ORG",
  status: "ACTIVE",
  ...change,
});
const OWN = voice("voice_own");
const GLOBAL = voice("voice_global", { org: null, scope: "GLOBAL" });
const OTHER = voice("voice_other", { org: ORG_B });
const TRASHED = voice("voice_trashed", { status: "TRASHED" });
const CANDIDATE = voice("voice_candidate", { status: "CANDIDATE" });
const EXPIRED = voice("voice_expired", { status: "EXPIRED" });
const OLD_MODEL = voice("voice_old_model", { model: "gemini-2.5-flash-tts" });
const VOICES = [OWN, GLOBAL, OTHER, TRASHED, CANDIDATE, EXPIRED, OLD_MODEL];

/** A client whose find_usable_voice follows the 0023 rule over VOICES. */
function voiceDb(extra?: (fake: ReturnType<typeof createFakePool>) => void) {
  const fake = createFakePool();
  fake.respond(/find_usable_voice/, (c: QueryCall) => {
    const [org, provider, id] = c.values as string[];
    const row = VOICES.find(
      (v) =>
        provider === "gemini" &&
        v.provider_voice_id === id &&
        v.status === "ACTIVE" &&
        (v.org === org || v.scope === "GLOBAL"),
    );
    return [
      {
        voice: row && {
          voice_id: row.id,
          scope: row.scope,
          provider: "gemini",
          provider_voice_id: row.provider_voice_id,
          model: row.model ?? MODEL,
          language_code: "en-US",
        },
      },
    ];
  });
  extra?.(fake);
  return { fake, db: fake.client as unknown as PoolClient };
}
const gemini = { model: MODEL, voices: ["Kore", "Puck"] };
const refusal = async (run: () => Promise<unknown>) => {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(ApiError);
    return [(error as ApiError).status, (error as ApiError).code];
  }
  return "resolved";
};

test("built-in voices keep the price's allowlist and never read voices", async () => {
  const { fake, db } = voiceDb();
  await expect(
    resolveVoice(db, ORG_A, "gemini", "Kore", gemini),
  ).resolves.toEqual({ kind: "builtin", voice_id: "Kore" });
  await expect(
    resolveVoice(db, ORG_A, "mock", "narrator", {
      model: "mock-tts",
      voices: ["narrator"],
    }),
  ).resolves.toEqual({ kind: "builtin", voice_id: "narrator" });
  expect(
    await refusal(() => resolveVoice(db, ORG_A, "gemini", "Zephyr", gemini)),
  ).toEqual([400, "VOICE_UNAVAILABLE"]);
  expect(fake.find(/find_usable_voice/)).toHaveLength(0);
});

test("mock jobs keep their rules exactly: a voice_ id is only a list entry", async () => {
  const { fake, db } = voiceDb();
  const mock = { model: "mock-tts", voices: ["narrator"] };
  expect(
    await refusal(() => resolveVoice(db, ORG_A, "mock", "voice_own", mock)),
  ).toEqual([400, "VOICE_UNAVAILABLE"]);
  await expect(
    resolveVoice(db, ORG_A, "mock", "voice_own", {
      ...mock,
      voices: ["voice_own"],
    }),
  ).resolves.toEqual({ kind: "builtin", voice_id: "voice_own" });
  expect(fake.find(/find_usable_voice/)).toHaveLength(0);
});

test("an org's own ACTIVE designed voice resolves through find_usable_voice", async () => {
  const { fake, db } = voiceDb();
  await expect(
    resolveVoice(db, ORG_A, "gemini", "voice_own", gemini),
  ).resolves.toEqual({
    kind: "designed",
    id: OWN.id,
    voice_id: "voice_own",
    scope: "ORG",
  });
  expect(fake.find(/find_usable_voice/)[0].values).toEqual([
    ORG_A,
    "gemini",
    "voice_own",
  ]);
});

test("a GLOBAL voice resolves for any org", async () => {
  const { db } = voiceDb();
  for (const org of [ORG_A, ORG_B])
    await expect(
      resolveVoice(db, org, "gemini", "voice_global", gemini),
    ).resolves.toMatchObject({ kind: "designed", id: GLOBAL.id });
});

test.each([
  ["another org's voice", "voice_other"],
  ["a TRASHED voice", "voice_trashed"],
  ["a CANDIDATE voice", "voice_candidate"],
  ["an EXPIRED voice", "voice_expired"],
  ["an unknown voice", "voice_nobody"],
  ["a voice made for an incompatible model", "voice_old_model"],
])("%s is refused with VOICE_UNAVAILABLE", async (_name, id) => {
  const { db } = voiceDb();
  expect(
    await refusal(() => resolveVoice(db, ORG_A, "gemini", id, gemini)),
  ).toEqual([400, "VOICE_UNAVAILABLE"]);
});

test("a designed voice needs a model that accepts designed voices", async () => {
  const { fake, db } = voiceDb();
  expect(
    await refusal(() =>
      resolveVoice(db, ORG_A, "gemini", "voice_own", {
        ...gemini,
        model: "gemini-2.5-flash-preview-tts",
      }),
    ),
  ).toEqual([400, "VOICE_UNAVAILABLE"]);
  expect(fake.find(/find_usable_voice/)).toHaveLength(0);
  await expect(
    resolveVoice(db, ORG_A, "gemini", "voice_own", {
      ...gemini,
      model: "gemini-3.8-flash-lite-tts",
    }),
  ).resolves.toMatchObject({ kind: "designed" });
});

test("a malformed find_usable_voice answer is refused", async () => {
  const { db } = voiceDb((fake) =>
    fake.respond(/find_usable_voice/, [
      { voice: { voice_id: "x", provider_voice_id: "voice_own" } },
    ]),
  );
  expect(
    await refusal(() => resolveVoice(db, ORG_A, "gemini", "voice_own", gemini)),
  ).toEqual([400, "VOICE_UNAVAILABLE"]);
});

const dialogue = (...voices: string[]) => ({
  model: MODEL as typeof MODEL,
  input: {
    speakers: voices.map((voice_id, index) => ({ id: `s${index}`, voice_id })),
    turns: voices.map((_voice, index) => ({
      speaker: `s${index}`,
      text: "Hello",
    })),
  },
});

test("dialogue resolves each designed speaker voice once and leaves built-ins", async () => {
  const { fake, db } = voiceDb();
  await expect(
    resolveDialogueVoices(
      db,
      ORG_A,
      dialogue("Kore", "voice_own", "voice_global", "voice_own"),
      gemini,
    ),
  ).resolves.toEqual([
    { id: OWN.id, voice_id: "voice_own", scope: "ORG" },
    { id: GLOBAL.id, voice_id: "voice_global", scope: "GLOBAL" },
  ]);
  expect(fake.find(/find_usable_voice/)).toHaveLength(2);
  await expect(
    resolveDialogueVoices(db, ORG_A, dialogue("Kore", "Puck"), gemini),
  ).resolves.toEqual([]);
  expect(fake.find(/find_usable_voice/)).toHaveLength(2);
});

test("dialogue refuses a speaker whose designed voice the org may not use", async () => {
  const { db } = voiceDb();
  expect(
    await refusal(() =>
      resolveDialogueVoices(
        db,
        ORG_A,
        dialogue("voice_own", "voice_other"),
        gemini,
      ),
    ),
  ).toEqual([400, "VOICE_UNAVAILABLE"]);
});

// ----------------------------------------------------------- TTS estimate path

const RULE = randomUUID();
const geminiPrice = {
  id: RULE,
  model: MODEL,
  provider: "gemini",
  version: 7,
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
    gemini: {
      input_micro_usd_per_million: "500000",
      output_micro_usd_per_million: "9000000",
      valid_until: "2100-01-01T00:00:00Z",
      max_output_tokens: 3000,
    },
  },
};
const ttsRequest = (voice_id: string) => ({
  service: "tts" as const,
  model: MODEL,
  input: { text: "Hello there", voice_id },
});

test("the TTS estimate accepts an org's designed voice and the GLOBAL one", async () => {
  const { fake, db } = voiceDb((f) =>
    f.respond(/FROM pricing_rules/, [geminiPrice]),
  );
  const kore = await estimateJob(db, ORG_A, ttsRequest("Kore"));
  expect(fake.find(/find_usable_voice/)).toHaveLength(0);
  for (const [org, id] of [
    [ORG_A, "voice_own"],
    [ORG_B, "voice_global"],
  ])
    await expect(estimateJob(db, org, ttsRequest(id))).resolves.toEqual(kore);
  expect(fake.find(/find_usable_voice/).map((c) => c.values)).toEqual([
    [ORG_A, "gemini", "voice_own"],
    [ORG_B, "gemini", "voice_global"],
  ]);
});

test("the TTS estimate refuses another org's voice and keeps built-in refusals", async () => {
  const { db } = voiceDb((f) => f.respond(/FROM pricing_rules/, [geminiPrice]));
  for (const id of ["voice_other", "voice_trashed", "Puck"])
    expect(await refusal(() => estimateJob(db, ORG_A, ttsRequest(id)))).toEqual(
      [400, "VOICE_UNAVAILABLE"],
    );
});

// ------------------------------------------------------------ recording use

const JOB = randomUUID();
const recordPool = (answer?: (c: QueryCall) => unknown) => {
  const fake = createFakePool();
  fake.respond(/record_voice_use/, answer ?? [{ used: true, expiry: true }]);
  return { fake, pool: fake.pool as unknown as Pool };
};

test("each designed voice is recorded as used with a fresh one-year expiry", async () => {
  const { fake, pool } = recordPool();
  const log = vi.fn();
  await expect(
    recordDesignedVoiceUse(
      pool,
      JOB,
      ORG_A,
      [
        { id: OWN.id, voice_id: "voice_own", scope: "ORG" },
        { id: GLOBAL.id, voice_id: "voice_global", scope: "GLOBAL" },
      ],
      log,
    ),
  ).resolves.toBe(2);
  const calls = fake.find(/record_voice_use/);
  expect(calls.map((c) => c.values)).toEqual([
    [ORG_A, OWN.id],
    [ORG_A, GLOBAL.id],
  ]);
  expect(calls[0].text).toMatch(
    /record_voice_expiry\(\$1,\$2,clock_timestamp\(\) \+ interval '1 year'\)/,
  );
  expect(log).not.toHaveBeenCalled();
});

test("a recording error is logged, never thrown, and the other voices go on", async () => {
  const { fake, pool } = recordPool((c) =>
    (c.values as string[])[1] === OWN.id
      ? new Error("connection reset")
      : [{ used: true, expiry: true }],
  );
  const log = vi.fn();
  await expect(
    recordDesignedVoiceUse(
      pool,
      JOB,
      ORG_A,
      [
        { id: OWN.id, voice_id: "voice_own" },
        { id: GLOBAL.id, voice_id: "voice_global" },
      ],
      log,
    ),
  ).resolves.toBe(1);
  expect(fake.find(/record_voice_use/)).toHaveLength(2);
  expect(JSON.parse(log.mock.calls[0][0])).toEqual({
    event: "voice_use_record_failed",
    job_id: JOB,
    voice_id: OWN.id,
  });
  const malformed = vi.fn();
  await expect(
    recordDesignedVoiceUse(pool, JOB, ORG_A, [{ id: "x" }], malformed),
  ).resolves.toBe(0);
  expect(malformed).toHaveBeenCalledTimes(1);
});

test("recordVoiceUse reads the job's snapshot and skips jobs without designed voices", async () => {
  const { fake, pool } = recordPool();
  fake.respond(/designed_voices/, (c: QueryCall) =>
    (c.values as string[])[0] === JOB
      ? [{ org_id: ORG_A, voices: [{ id: OWN.id, voice_id: "voice_own" }] }]
      : [{ org_id: ORG_A, voices: null }],
  );
  await expect(recordVoiceUse(pool, JOB, vi.fn())).resolves.toBe(1);
  await expect(recordVoiceUse(pool, randomUUID(), vi.fn())).resolves.toBe(0);
  expect(fake.find(/record_voice_use/)).toHaveLength(1);

  const failing = recordPool();
  failing.fake.respond(/designed_voices/, new Error("read failed"));
  const log = vi.fn();
  await expect(recordVoiceUse(failing.pool, JOB, log)).resolves.toBe(0);
  expect(log).toHaveBeenCalledTimes(1);
  expect(failing.fake.find(/record_voice_use/)).toHaveLength(0);
});
