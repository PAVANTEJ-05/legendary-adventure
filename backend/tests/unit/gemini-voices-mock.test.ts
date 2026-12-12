import { createHash } from "node:crypto";
import { expect, test } from "vitest";
import { inspectNativeWav } from "../../src/modules/audio/native-wav.js";
import {
  mockVoiceModel,
  mockVoiceProvider,
  mockVoiceSample,
} from "../../src/integrations/gemini/voices-mock.js";
import type { DesignVoiceRequest } from "../../src/integrations/gemini/voices.js";

const created = Date.parse("2026-12-12T03:20:05.000Z");
const request: DesignVoiceRequest = {
  displayName: "Narrator #call1",
  description: "A calm, warm documentary narrator.",
  gender: "female",
  languageCode: "en-IN",
  model: "gemini-3.8-flash-tts",
};

test("mockVoiceSample is a valid native 1 s WAV, deterministic per seed and marked MOCK", () => {
  const wav = mockVoiceSample("a");
  expect(inspectNativeWav(wav)).toMatchObject({
    duration_ms: 1000,
    sample_rate_hz: 24_000,
  });
  expect(wav.equals(mockVoiceSample("a"))).toBe(true);
  expect(wav.equals(mockVoiceSample("b"))).toBe(false);
  expect(wav.includes(Buffer.from("MOCK"))).toBe(true);
});

test("designs a marked mock voice with a stable id, a valid sample and a 1-year expiry", async () => {
  const provider = mockVoiceProvider({ now: () => created });
  const outcome = await provider.design(request);
  expect(outcome).toMatchObject({
    kind: "created",
    usage: null,
    voice: {
      model: mockVoiceModel,
      displayName: "Narrator #call1",
      expireTime: "2027-12-12T03:20:05.000Z",
      type: "prompted",
      description: request.description,
      gender: "female",
      languageCode: "en-IN",
      sample: { mimeType: "audio/wav", durationMs: 1000 },
    },
  });
  if (outcome.kind !== "created") throw new Error("expected created");
  const { voice } = outcome;
  expect(voice.voiceId).toMatch(/^voice_mock_[0-9a-f]{16}$/);
  const again = await mockVoiceProvider({ now: () => created }).design(request);
  expect(again).toMatchObject({ voice: { voiceId: voice.voiceId } });
  const sample = voice.sample!;
  expect(sample.sha256).toBe(
    createHash("sha256").update(sample.wav).digest("hex"),
  );
  expect(inspectNativeWav(sample.wav).duration_ms).toBe(1000);
});

test("get, findByDisplayName, listPrompted and remove reflect the stored voices", async () => {
  const provider = mockVoiceProvider({ now: () => created });
  const first = await provider.design(request);
  await provider.design({ ...request, displayName: "Second #call2" });
  if (first.kind !== "created") throw new Error("expected created");
  const id = first.voice.voiceId;

  await expect(provider.get(id)).resolves.toMatchObject({
    voiceId: id,
    sample: { durationMs: 1000 },
  });
  const found = await provider.findByDisplayName("Narrator #call1");
  expect(found).toMatchObject({ voiceId: id });
  expect(found).not.toHaveProperty("sample");
  await expect(provider.findByDisplayName("missing")).resolves.toBeNull();

  const names: string[] = [];
  for await (const voice of provider.listPrompted()) {
    expect(voice).not.toHaveProperty("sample");
    names.push(voice.displayName);
  }
  expect(names).toEqual(["Narrator #call1", "Second #call2"]);

  await expect(provider.remove(id)).resolves.toBe("deleted");
  await expect(provider.remove(id)).resolves.toBe("not_found");
  await expect(provider.get(id)).resolves.toBe("not_found");
});

test("keepAlive moves the expiry to now + 1 year and fails for a missing voice", async () => {
  let now = created;
  const provider = mockVoiceProvider({ now: () => now });
  const outcome = await provider.design(request);
  if (outcome.kind !== "created") throw new Error("expected created");
  now = Date.parse("2027-06-01T00:00:00.000Z");
  await expect(provider.keepAlive(outcome.voice.voiceId)).resolves.toEqual({
    expireTime: "2028-06-01T00:00:00.000Z",
  });
  await expect(provider.get(outcome.voice.voiceId)).resolves.toMatchObject({
    expireTime: "2028-06-01T00:00:00.000Z",
  });
  await expect(provider.keepAlive("voice_mock_missing")).rejects.toMatchObject({
    kind: "not_found",
  });
});

test.each([
  ["throttle", { kind: "throttled", status: 429 }, false],
  ["credential", { kind: "credential", status: 403 }, false],
  [
    "reject",
    {
      kind: "rejected",
      status: 400,
      code: "INVALID_ARGUMENT",
      message: "mock: scripted rejection",
    },
    false,
  ],
  ["lost", { kind: "unknown", reason: "network" }, false],
  ["unknown", { kind: "unknown", reason: "timeout" }, true],
] as const)(
  "scripted [mock:%s] returns its outcome; stored afterwards: %s",
  async (marker, expected, stored) => {
    const provider = mockVoiceProvider({ now: () => created });
    await expect(
      provider.design({
        ...request,
        description: `Narrator [mock:${marker}]`,
      }),
    ).resolves.toEqual(expected);
    const found = await provider.findByDisplayName(request.displayName);
    expect(found !== null).toBe(stored);
  },
);

test("refuses a reused display name, a full store and an invalid request", async () => {
  const provider = mockVoiceProvider({ capacity: 1 });
  await provider.design(request);
  await expect(provider.design(request)).resolves.toMatchObject({
    kind: "rejected",
    status: 409,
    code: "ALREADY_EXISTS",
  });
  await expect(
    provider.design({ ...request, displayName: "Other #call2" }),
  ).resolves.toEqual({ kind: "throttled", status: 429 });
  await expect(
    provider.design({ ...request, displayName: "" }),
  ).resolves.toMatchObject({ kind: "rejected", code: "LOCAL_VALIDATION" });
});
