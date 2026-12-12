/* eslint-disable @typescript-eslint/no-explicit-any -- test fakes and spec-shaped fixtures */
// The operator script backend/scripts/import-global-voices.ts, driven with the
// mock voice provider, an in-memory store and a fake pool. Nothing reaches
// Google, S3 or a database.
import { beforeEach, expect, test, vi } from "vitest";
import {
  globalVoiceText,
  importGlobalVoices,
  parseArguments,
  sampleKey,
  unimportable,
  voiceName,
} from "../../../scripts/import-global-voices.js";
import { mockVoiceProvider } from "../../../src/integrations/gemini/voices-mock.js";
import {
  callDisplayName,
  type ProviderVoice,
  type VoiceProvider,
} from "../../../src/integrations/gemini/voices.js";
import { createFakePool, type QueryCall } from "../helpers/fake-pool.js";

beforeEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const ADMIN = "10000000-0000-4000-8000-0000000000c1";
const description = "A warm, calm narrator with a low, steady voice.";

async function provider() {
  const p = mockVoiceProvider();
  const ids: Record<string, string> = {};
  for (const [name, text] of [
    ["Ember", description],
    ["Slate", "A dry, precise newsreader with crisp consonants."],
    ["Short", "Too short."],
    [callDisplayName("Org design", "abc123"), description],
  ]) {
    const made = await p.design({
      displayName: name,
      description: text,
      languageCode: "en-US",
      gender: "female",
      model: "gemini-3.8-flash-tts",
    });
    if (made.kind !== "created") throw new Error("mock design failed");
    ids[name] = made.voice.voiceId;
  }
  return { p, ids };
}

function memoryStore() {
  const objects = new Map<string, Buffer>();
  return {
    objects,
    put: vi.fn(async (key: string, bytes: Buffer) => {
      if (!objects.has(key)) objects.set(key, bytes);
    }),
    read: vi.fn(async (key: string) => objects.get(key)),
  };
}

function database(options: { admin?: boolean; known?: string[] } = {}) {
  const fake = createFakePool();
  const imported = new Map<string, string>(
    (options.known ?? []).map((id, n) => [id, `existing-${n}`]),
  );
  fake.respond(/FROM platform_admins/, () =>
    options.admin === false ? [] : [{ "?column?": 1 }],
  );
  fake.respond(/^SELECT provider_voice_id FROM voices/, (c: QueryCall) =>
    (c.values?.[1] as string[])
      .filter((id) => imported.has(id))
      .map((id) => ({ provider_voice_id: id })),
  );
  fake.respond(/^SELECT import_global_voice\(/, (c: QueryCall) => {
    const id = c.values?.[2] as string;
    if (!imported.has(id)) imported.set(id, `new-${imported.size}`);
    return [{ id: imported.get(id) }];
  });
  return { fake, imported };
}

const run = (
  p: VoiceProvider,
  store: ReturnType<typeof memoryStore>,
  db: ReturnType<typeof database>,
  extra: Partial<Parameters<typeof importGlobalVoices>[0]> = {},
) =>
  importGlobalVoices({
    provider: p,
    providerName: "mock",
    store,
    pool: db.fake.pool as any,
    admin: ADMIN,
    dryRun: false,
    log: () => {},
    ...extra,
  });

test("a dry run lists what it would import and changes nothing", async () => {
  const { p, ids } = await provider();
  const get = vi.spyOn(p, "get");
  const store = memoryStore();
  const db = database();
  const outcomes = await run(p, store, db, { dryRun: true });
  // "Too short." (10 characters) is a valid GLOBAL description.
  expect(
    outcomes.filter((o) => o.action === "would_import").map((o) => o.voice_id),
  ).toEqual([ids.Ember, ids.Slate, ids.Short]);
  expect(
    outcomes.find(
      (o) => o.voice_id === ids[callDisplayName("Org design", "abc123")],
    ),
  ).toMatchObject({ action: "skipped", reason: "made by a voice design job" });
  expect(get).not.toHaveBeenCalled();
  expect(store.put).not.toHaveBeenCalled();
  expect(db.fake.find(/import_global_voice/)).toHaveLength(0);
});

test("a real run uploads each sample to its global key, then imports it as the admin", async () => {
  const { p, ids } = await provider();
  const store = memoryStore();
  const db = database();
  const outcomes = await run(p, store, db);
  expect(
    outcomes.filter((o) => o.action === "imported").map((o) => o.voice_id),
  ).toEqual([ids.Ember, ids.Slate, ids.Short]);
  expect([...store.objects.keys()].sort()).toEqual(
    [sampleKey(ids.Ember), sampleKey(ids.Slate), sampleKey(ids.Short)].sort(),
  );
  const calls = db.fake.find(/^SELECT import_global_voice\(/);
  expect(calls).toHaveLength(3);
  const ember = (await p.get(ids.Ember)) as ProviderVoice;
  expect(calls[0].values).toEqual([
    ADMIN,
    "mock",
    ids.Ember,
    "mock-voice-design",
    "Ember",
    description,
    "female",
    "en-US",
    ember.expireTime,
    `global/voices/${ids.Ember}/sample.wav`,
    ember.sample!.wav.length,
    ember.sample!.sha256,
    1000,
  ]);
  expect(store.objects.get(sampleKey(ids.Ember))).toEqual(ember.sample!.wav);
  // The upload happens before the database row points at it.
  const putOrder = store.put.mock.invocationCallOrder[0];
  const importOrder = (db.fake.pool.query as any).mock.invocationCallOrder.at(
    -3,
  );
  expect(putOrder).toBeLessThan(importOrder);
});

test("a second run imports nothing new", async () => {
  const { p } = await provider();
  const store = memoryStore();
  const db = database();
  await run(p, store, db);
  store.put.mockClear();
  db.fake.calls.length = 0;
  const again = await run(p, store, db);
  expect(again.filter((o) => o.action === "imported")).toHaveLength(0);
  expect(
    again.filter((o) => o.reason === "already imported").length,
  ).toBeGreaterThanOrEqual(2);
  expect(store.put).not.toHaveBeenCalled();
  expect(db.fake.find(/import_global_voice/)).toHaveLength(0);
});

test("voices already in the voices table are skipped", async () => {
  const { p, ids } = await provider();
  const store = memoryStore();
  const db = database({ known: [ids.Ember] });
  const outcomes = await run(p, store, db);
  expect(outcomes.find((o) => o.voice_id === ids.Ember)).toMatchObject({
    action: "skipped",
    reason: "already imported",
  });
  expect(store.objects.has(sampleKey(ids.Ember))).toBe(false);
});

test("the limit bounds how many voices one run imports", async () => {
  const { p, ids } = await provider();
  const store = memoryStore();
  const db = database();
  const outcomes = await run(p, store, db, { limit: 1 });
  expect(outcomes.filter((o) => o.action === "imported")).toHaveLength(1);
  expect(outcomes.find((o) => o.voice_id === ids.Slate)).toMatchObject({
    action: "skipped",
    reason: "limit reached",
  });
  await expect(run(p, store, db, { limit: 0 })).rejects.toThrow(/limit/);
  await expect(run(p, store, db, { limit: 201 })).rejects.toThrow(/limit/);
});

test("the admin must be an active platform administrator", async () => {
  const { p } = await provider();
  const store = memoryStore();
  await expect(run(p, store, database({ admin: false }))).rejects.toThrow(
    /platform administrator/,
  );
  await expect(
    run(p, store, database(), { admin: "not-a-uuid" }),
  ).rejects.toThrow();
  expect(store.put).not.toHaveBeenCalled();
});

test("a voice deleted at the provider between list and get is skipped", async () => {
  const { p, ids } = await provider();
  const store = memoryStore();
  const db = database();
  vi.spyOn(p, "get").mockImplementation(async (id) =>
    id === ids.Ember ? "not_found" : (await mockGet(p, id))!,
  );
  const outcomes = await run(p, store, db);
  expect(outcomes.find((o) => o.voice_id === ids.Ember)).toMatchObject({
    action: "skipped",
    reason: "deleted at the provider",
  });
  expect(store.objects.has(sampleKey(ids.Ember))).toBe(false);
});

async function mockGet(p: VoiceProvider, id: string) {
  for await (const voice of p.listPrompted())
    if (voice.voiceId === id) return voice;
}

test("progress lines name voices and never carry audio or keys", async () => {
  vi.stubEnv("GEMINI_API_KEY", "secret-key-123");
  const { p } = await provider();
  const lines: string[] = [];
  await run(p, memoryStore(), database(), {
    log: (entry) => lines.push(JSON.stringify(entry)),
  });
  expect(lines.length).toBeGreaterThan(0);
  for (const line of lines) {
    expect(line).not.toMatch(/secret-key-123/);
    expect(line.length).toBeLessThan(300);
  }
});

test("unimportable explains each refusal and voiceName bounds the name", () => {
  const base: ProviderVoice = {
    voiceId: "voice_x",
    model: "gemini-3.8-flash-tts",
    displayName: "Ember",
    expireTime: "2027-12-01T00:00:00Z",
    type: "prompted",
    description,
    gender: "female",
    languageCode: "en-US",
  };
  const now = Date.parse("2026-12-12T00:00:00Z");
  expect(unimportable(base, now)).toBeNull();
  // Missing text is not a refusal for a GLOBAL voice (globalVoiceText).
  expect(
    unimportable(
      { ...base, languageCode: null, gender: null, description: null },
      now,
    ),
  ).toBeNull();
  expect(unimportable({ ...base, expireTime: null }, now)).toMatch(/expire/);
  expect(
    unimportable({ ...base, expireTime: "2026-01-01T00:00:00Z" }, now),
  ).toMatch(/expire/);
  expect(unimportable({ ...base, model: "Bad Model" }, now)).toMatch(/model/);
  expect(voiceName({ ...base, displayName: "x".repeat(80) })).toHaveLength(60);
  expect(voiceName({ ...base, displayName: "  " })).toBe("voice_x");
});

test("the command line needs --admin and reads --dry-run, --local and --limit", () => {
  expect(
    parseArguments(["--admin", ADMIN, "--dry-run", "--limit", "5"]),
  ).toEqual({ admin: ADMIN, dryRun: true, local: false, limit: 5 });
  expect(parseArguments(["--admin", ADMIN, "--local"])).toEqual({
    admin: ADMIN,
    dryRun: false,
    local: true,
    limit: 200,
  });
  expect(() => parseArguments(["--dry-run"])).toThrow();
  expect(() => parseArguments(["--admin", ADMIN, "--limit", "500"])).toThrow();
});

/** The mock provider, with each listed and fetched voice changed by `edit`. */
function edited(p: VoiceProvider, edit: (v: ProviderVoice) => ProviderVoice) {
  const listed = p.listPrompted.bind(p);
  const get = p.get.bind(p);
  return {
    ...p,
    async *listPrompted() {
      for await (const voice of listed()) yield edit(voice);
    },
    async get(id: string) {
      const voice = await get(id);
      return voice === "not_found" ? voice : edit(voice);
    },
  } as VoiceProvider;
}

test("a voice with no language, gender or description is imported with NULLs", async () => {
  const { p, ids } = await provider();
  const bare = edited(p, (v) =>
    v.voiceId === ids.Slate
      ? { ...v, languageCode: null, gender: null, description: null }
      : v,
  );
  const db = database();
  const outcomes = await run(bare, memoryStore(), db);
  expect(outcomes.find((o) => o.voice_id === ids.Slate)).toMatchObject({
    action: "imported",
  });
  const call = db.fake
    .find(/^SELECT import_global_voice\(/)
    .find((c) => c.values?.[2] === ids.Slate)!;
  // description, gender, language_code
  expect(call.values?.slice(5, 8)).toEqual([null, null, null]);
  expect(call.values?.[4]).toBe("Slate");
});

test("a 10-character description is imported as it is", async () => {
  const { p, ids } = await provider();
  const db = database();
  await run(p, memoryStore(), db);
  const call = db.fake
    .find(/^SELECT import_global_voice\(/)
    .find((c) => c.values?.[2] === ids.Short)!;
  expect(call.values?.[5]).toBe("Too short.");
  expect([...(call.values?.[5] as string)]).toHaveLength(10);
});

test("voices from our design jobs and expired voices are still skipped", async () => {
  const { p, ids } = await provider();
  const expired = edited(p, (v) =>
    v.voiceId === ids.Ember ? { ...v, expireTime: "2020-01-01T00:00:00Z" } : v,
  );
  const db = database();
  const outcomes = await run(expired, memoryStore(), db);
  expect(outcomes.find((o) => o.voice_id === ids.Ember)).toMatchObject({
    action: "skipped",
    reason: "expired or no expire time",
  });
  expect(
    outcomes.find(
      (o) => o.voice_id === ids[callDisplayName("Org design", "abc123")],
    ),
  ).toMatchObject({ action: "skipped", reason: "made by a voice design job" });
  expect(
    db.fake
      .find(/^SELECT import_global_voice\(/)
      .map((c) => c.values?.[2])
      .sort(),
  ).toEqual([ids.Short, ids.Slate].sort());
});

test("globalVoiceText keeps valid text and turns blank or malformed values into NULL", () => {
  const base: ProviderVoice = {
    voiceId: "voice_x",
    model: "gemini-3.8-flash-tts",
    displayName: "Ember",
    expireTime: "2027-12-01T00:00:00Z",
    type: "prompted",
    description: "  Too short.  ",
    gender: "female",
    languageCode: "en-US",
  };
  expect(globalVoiceText(base)).toEqual({
    description: "Too short.",
    gender: "female",
    languageCode: "en-US",
  });
  expect(
    globalVoiceText({
      ...base,
      description: "   ",
      gender: "x".repeat(33),
      languageCode: "English",
    }),
  ).toEqual({ description: null, gender: null, languageCode: null });
  const long = globalVoiceText({ ...base, description: "é".repeat(4100) });
  expect([...long.description!]).toHaveLength(4000);
});
