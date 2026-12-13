// modules/audio/pcm-wav.ts: PCM is wrapped as a canonical WAV in one buffer,
// cut at a frame boundary to the hold, and read back exactly.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  durationMs,
  framesIn,
  inspectPcmWav,
  pcmToWav,
  wavHeaderBytes,
} from "../../../src/modules/audio/pcm-wav.js";

const pcm = (frames: number, channels = 1) => {
  const bytes = Buffer.alloc(frames * channels * 2);
  for (let i = 0; i < bytes.length / 2; i++)
    bytes.writeInt16LE(i % 3000, i * 2);
  return bytes;
};

describe("pcmToWav", () => {
  it("prepends a 44-byte header and keeps every sample under the cap", () => {
    const samples = pcm(24_000);
    const { wav, frames, sentFrames } = pcmToWav(
      samples,
      { sampleRate: 24_000, channels: 1 },
      framesIn(30_000, 24_000),
    );
    expect(frames).toBe(24_000);
    expect(sentFrames).toBe(24_000);
    expect(wav.length).toBe(wavHeaderBytes + samples.length);
    expect(wav.subarray(wavHeaderBytes).equals(samples)).toBe(true);
    expect(inspectPcmWav(wav)).toEqual({
      sampleRate: 24_000,
      channels: 1,
      frames: 24_000,
      durationMs: 1000,
      bytes: wav.length,
      sha256: createHash("sha256").update(wav).digest("hex"),
    });
  });

  it("cuts a longer clip at the held length, on a frame boundary", () => {
    const samples = pcm(48_000 * 40, 2); // 40 s of stereo at 48 kHz
    const cap = framesIn(30_000, 48_000);
    const { wav, frames, sentFrames } = pcmToWav(
      samples,
      { sampleRate: 48_000, channels: 2 },
      cap,
    );
    expect(sentFrames).toBe(48_000 * 40);
    expect(frames).toBe(cap);
    expect(
      wav.subarray(wavHeaderBytes).equals(samples.subarray(0, cap * 4)),
    ).toBe(true);
    expect(inspectPcmWav(wav)).toMatchObject({
      sampleRate: 48_000,
      channels: 2,
      frames: cap,
      durationMs: 30_000,
    });
  });

  it("refuses empty, ragged or impossible input", () => {
    const layout = { sampleRate: 24_000, channels: 1 as const };
    expect(() => pcmToWav(Buffer.alloc(0), layout, 10)).toThrow();
    expect(() => pcmToWav(Buffer.alloc(3), layout, 10)).toThrow();
    expect(() => pcmToWav(pcm(10), layout, 0)).toThrow();
    expect(() =>
      pcmToWav(pcm(10), { sampleRate: 4000, channels: 1 }, 10),
    ).toThrow();
    expect(() =>
      pcmToWav(pcm(10, 2), { sampleRate: 24_000, channels: 3 as 1 }, 10),
    ).toThrow();
  });
});

describe("inspectPcmWav", () => {
  it("rejects a damaged or truncated WAV", () => {
    const { wav } = pcmToWav(
      pcm(100),
      { sampleRate: 24_000, channels: 1 },
      100,
    );
    expect(() => inspectPcmWav(wav.subarray(0, wav.length - 2))).toThrow();
    const bad = Buffer.from(wav);
    bad.write("RIFX", 0, "latin1");
    expect(() => inspectPcmWav(bad)).toThrow();
    const float = Buffer.from(wav);
    float.writeUInt16LE(3, 20);
    expect(() => inspectPcmWav(float)).toThrow();
  });

  it("measures duration as record_item_asset does", () => {
    expect(durationMs(296_280, 24_000)).toBe(12_345);
    expect(durationMs(1, 24_000)).toBe(1);
    expect(framesIn(45_000, 24_000)).toBe(1_080_000);
  });
});
