import { describe, expect, test } from "vitest";
import {
  costWithFee,
  seedAudioModel,
} from "../../src/integrations/openrouter/audio.js";
import {
  mockAudioPcm,
  mockAudioProvider,
} from "../../src/integrations/openrouter/audio-mock.js";

const request = { model: seedAudioModel, prompt: "Thunder rolling in" };

describe("mockAudioProvider", () => {
  test("generates 4 s of 24 kHz mono s16le PCM with a mock generation id", async () => {
    const provider = mockAudioProvider();
    const outcome = await provider.generate(request);
    expect(outcome.kind).toBe("generated");
    if (outcome.kind !== "generated") return;
    expect(outcome.format).toEqual({ sampleRate: 24_000, channels: 1 });
    expect(outcome.pcm.length).toBe(4 * 24_000 * 2);
    expect(outcome.generationId).toBe("mock-gen-1");
    // A tone, not silence, within the 16-bit range.
    let peak = 0;
    for (let i = 0; i < outcome.pcm.length; i += 2)
      peak = Math.max(peak, Math.abs(outcome.pcm.readInt16LE(i)));
    expect(peak).toBeGreaterThan(1_000);
    expect(peak).toBeLessThanOrEqual(32_767);
  });

  test("is deterministic per prompt and differs between prompts", async () => {
    const one = mockAudioProvider();
    const two = mockAudioProvider();
    const a = await one.generate(request);
    const b = await two.generate(request);
    const c = await one.generate({ ...request, prompt: "Birdsong at dawn" });
    if (
      a.kind !== "generated" ||
      b.kind !== "generated" ||
      c.kind !== "generated"
    )
      throw new Error("expected generated outcomes");
    expect(a.pcm.equals(b.pcm)).toBe(true);
    expect(a.pcm.equals(c.pcm)).toBe(false);
    expect(a.generationId).toBe("mock-gen-1");
    expect(c.generationId).toBe("mock-gen-2");
  });

  test("durationMs sets the clip length, clamped to 1..360000 ms", async () => {
    const lengths = new Map([
      ["short", 1_500],
      ["zero", 0],
      ["long", 500_000],
      ["nan", Number.NaN],
    ]);
    const provider = mockAudioProvider({
      durationMs: (req) => lengths.get(req.prompt) ?? 4_000,
    });
    const bytes = async (prompt: string) => {
      const outcome = await provider.generate({ ...request, prompt });
      return outcome.kind === "generated" ? outcome.pcm.length : -1;
    };
    expect(await bytes("short")).toBe(1.5 * 24_000 * 2);
    expect(await bytes("zero")).toBe(24 * 2);
    expect(await bytes("long")).toBe(360 * 24_000 * 2);
    expect(await bytes("nan")).toBe(4 * 24_000 * 2);
  });

  test("honours a configured format with whole frames", async () => {
    const provider = mockAudioProvider({
      format: { sampleRate: 48_000, channels: 2 },
      durationMs: () => 250,
    });
    const outcome = await provider.generate(request);
    expect(outcome).toMatchObject({
      kind: "generated",
      format: { sampleRate: 48_000, channels: 2 },
    });
    if (outcome.kind === "generated")
      expect(outcome.pcm.length).toBe(0.25 * 48_000 * 4);
    expect(
      mockAudioPcm("x", 1, { sampleRate: 8_000, channels: 1 }).length % 2,
    ).toBe(0);
  });

  test("a scripted outcome is returned as is and uses no generation id", async () => {
    const provider = mockAudioProvider({
      outcome: (req) =>
        req.prompt.includes("[throttle]")
          ? { kind: "throttled", status: 429 }
          : undefined,
    });
    expect(
      await provider.generate({ ...request, prompt: "boom [throttle]" }),
    ).toEqual({ kind: "throttled", status: 429 });
    const next = await provider.generate(request);
    expect(next).toMatchObject({
      kind: "generated",
      generationId: "mock-gen-1",
    });
  });

  test("lookupCost bills the clip length at $0.0025/s plus the fee", async () => {
    const provider = mockAudioProvider({
      durationMs: (req) => (req.prompt === "odd" ? 1_001 : 4_000),
    });
    await provider.generate(request);
    await provider.generate({ ...request, prompt: "odd" });
    expect(await provider.lookupCost("mock-gen-1")).toEqual({
      costMicroUsd: costWithFee(0.01),
      billedDurationMs: 4_000,
    });
    expect((await provider.lookupCost("mock-gen-1"))?.costMicroUsd).toBe(
      10_550n,
    );
    // 1001 ms -> ceil(2502.5) = 2503 micro-USD -> 2641 with the fee.
    expect(await provider.lookupCost("mock-gen-2")).toEqual({
      costMicroUsd: 2_641n,
      billedDurationMs: 1_001,
    });
    expect(await provider.lookupCost("gen-real-1")).toBeNull();
  });

  test("records every call in order", async () => {
    const provider = mockAudioProvider();
    await provider.generate(request);
    await provider.lookupCost("mock-gen-1");
    expect(provider.calls).toEqual([
      { method: "generate", request },
      { method: "lookupCost", generationId: "mock-gen-1" },
    ]);
  });
});
