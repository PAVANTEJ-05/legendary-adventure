import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { mockVoiceSample } from "../../../src/integrations/gemini/voices-mock.js";
import {
  InvalidPreviewError,
  inspectPreview,
  storeVoicePreview,
  voicePreviewKey,
} from "../../../src/services/voice-design/store.js";
import { memoryStore } from "../helpers/voice-worker.helpers.js";

const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

describe("voicePreviewKey", () => {
  it("numbers variants from 1 under the attempt prefix", () => {
    expect(voicePreviewKey("o", "j", "a", 0)).toBe(
      "org/o/jobs/j/attempts/a/variants/1/sample.wav",
    );
    expect(voicePreviewKey("o", "j", "a", 2)).toBe(
      "org/o/jobs/j/attempts/a/variants/3/sample.wav",
    );
  });
});

describe("inspectPreview", () => {
  it("measures a WAV with an extra chunk (as Google's C2PA) over its whole bytes", () => {
    const wav = mockVoiceSample("seed");
    expect(inspectPreview(wav)).toEqual({
      bytes: wav.length,
      sha256: sha(wav),
      durationMs: 1000,
    });
  });

  it("refuses bytes that are not a 24 kHz mono WAV", () => {
    expect(() => inspectPreview(Buffer.alloc(100))).toThrow();
    expect(() => inspectPreview(Buffer.alloc(10))).toThrow(
      "Voice preview size is out of bounds",
    );
  });
});

describe("storeVoicePreview", () => {
  it("stores the original bytes and reports the stored object", async () => {
    const store = memoryStore();
    const wav = mockVoiceSample("a");
    const stored = await storeVoicePreview(store, "k", wav);
    expect(store.put).toHaveBeenCalledWith("k", wav, "audio/wav");
    expect(store.objects.get("k")).toEqual(wav);
    expect(stored).toEqual({
      key: "k",
      bytes: wav.length,
      sha256: sha(wav),
      durationMs: 1000,
    });
  });

  it("reports an existing object, which a write-once put keeps", async () => {
    const store = memoryStore();
    const first = mockVoiceSample("first");
    store.objects.set("k", first);
    const stored = await storeVoicePreview(store, "k", mockVoiceSample("2nd"));
    expect(stored.sha256).toBe(sha(first));
  });

  it("refuses an invalid sample before storing anything", async () => {
    const store = memoryStore();
    await expect(
      storeVoicePreview(store, "k", Buffer.from("nope")),
    ).rejects.toBeInstanceOf(InvalidPreviewError);
    expect(store.put).not.toHaveBeenCalled();
  });

  it("fails when the object is missing after the put", async () => {
    const store = memoryStore();
    store.read.mockResolvedValueOnce(undefined);
    await expect(
      storeVoicePreview(store, "k", mockVoiceSample("a")),
    ).rejects.toThrow("Stored voice preview is missing");
  });
});
