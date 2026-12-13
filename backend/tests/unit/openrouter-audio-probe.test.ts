// scripts/openrouter-audio-probe.ts: the paid probe needs an explicit --spend
// and an output file; it never runs on import.
import { describe, expect, it } from "vitest";
import { probeArgs } from "../../scripts/openrouter-audio-probe.js";

describe("probeArgs", () => {
  it("refuses to spend without --spend or without --out", () => {
    expect(() => probeArgs(["--out", "a.wav"])).toThrow(/--spend/);
    expect(() => probeArgs(["--spend"])).toThrow(/--out/);
    expect(() => probeArgs(["--spend", "--out", "--x"])).toThrow(/--out/);
  });

  it("takes the output file and the prompt, with a short default prompt", () => {
    expect(
      probeArgs(["--spend", "--out", "a.wav", "Rain", "on", "glass"]),
    ).toEqual({ out: "a.wav", prompt: "Rain on glass" });
    expect(probeArgs(["--out", "b.wav", "--spend"]).prompt).toMatch(
      /^A single wooden door knock/,
    );
  });
});
