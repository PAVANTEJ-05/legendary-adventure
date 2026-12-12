import { describe, expect, it } from "vitest";
import {
  dialogueDefaults,
  dialogueRequest,
  dialogueTurnCeiling,
  geminiDialoguePayload,
  type DialogueRequest,
} from "../../src/modules/jobs/dialogue.js";
import { dialogueRequestDigest } from "../../src/modules/jobs/replay.js";
import {
  countableDialogue,
  dialoguePricing,
  estimateDialogue,
} from "../../src/modules/pricing/dialogue-estimate.js";

const now = Date.parse("2027-01-01T00:00:00Z");
const price = dialoguePricing.parse({
  version: 2,
  voices: ["Kore", "Puck"],
  gemini: {
    valid_until: "2027-02-01T00:00:00Z",
    input_micro_usd_per_million: "1000000",
    output_micro_usd_per_million: "18000000",
    max_output_tokens: 13926,
  },
});
const script = (...turns: string[]): DialogueRequest =>
  dialogueRequest.parse({
    schema_version: 2,
    service: "tts",
    model: "gemini-3.8-flash-tts",
    input: {
      speakers: [...new Set(turns)].map((id, index) => ({
        id,
        voice_id: index % 2 === 0 ? "Kore" : "Puck",
      })),
      turns: turns.map((speaker, index) => ({
        speaker,
        text: `Line ${index}`,
      })),
    },
  });

describe("version 2 dialogue planning", () => {
  it("reserves the full serving limit for every canary call while preserving the request cap", () => {
    const canary = dialoguePricing.parse({
      ...price,
      gemini: {
        ...price.gemini,
        input_micro_usd_per_million: "500000",
        output_micro_usd_per_million: "9000000",
        modeled_output_tokens: 16_384,
      },
    });
    const one = estimateDialogue(script("a", "b"), canary, [50, 50], now);
    expect(one.quote.max_credits).toBe("459");
    expect(one.snapshot.calls).toMatchObject([
      {
        max_output_tokens: 1430,
        forecast_micro_usd: "16966",
        modeled_maximum_micro_usd: "151552",
        exposure_micro_usd: "151552",
      },
    ]);
    const two = estimateDialogue(
      script("a", "b", "c"),
      canary,
      [50, 50, 50],
      now,
    );
    expect(two.snapshot.estimated_provider_micro_usd).toBe("303104");
  });
  it("uses the text-only hold and the full input allowance after adding style", () => {
    const request = script("a");
    request.input.turns[0].style = "slow and deliberate";
    const result = estimateDialogue(request, price, [100], now);
    expect(result.quote).toEqual({
      estimated_credits: "459",
      max_credits: "459",
      pricing_version: 2,
    });
    expect(result.snapshot.estimated_provider_micro_usd).toBe("67864");
    expect(result.snapshot.calls[0]).toMatchObject({
      voice_ids: ["Kore"],
      estimated_input_tokens: 8192,
      max_input_tokens: 8192,
      estimated_ms: 55_000,
      estimated_output_tokens: 1430,
      forecast_micro_usd: "33932",
      max_output_tokens: 1430,
      modeled_maximum_micro_usd: "33932",
      exposure_micro_usd: "67864",
    });
    expect(JSON.stringify(result.snapshot)).not.toContain(
      "slow and deliberate",
    );
    expect(
      geminiDialoguePayload(result.request, 0, 1, 1430).input[0].content[0]
        .annotations,
    ).toEqual([{ type: "speech_metadata", style: "slow and deliberate" }]);
  });

  it("detaches and freezes the plan, including provider voice and financial evidence", () => {
    const request = script("a");
    const mutablePrice = structuredClone(price);
    const result = estimateDialogue(request, mutablePrice, [100], now);
    const evidence = JSON.stringify(result.snapshot);
    const payload = JSON.stringify(
      geminiDialoguePayload(result.request, 0, 1, 1430),
    );
    mutablePrice.gemini.input_micro_usd_per_million = "1";
    request.input.speakers[0].voice_id = "Puck";
    expect(JSON.stringify(result.snapshot)).toBe(evidence);
    expect(
      JSON.stringify(geminiDialoguePayload(result.request, 0, 1, 1430)),
    ).toBe(payload);
    expect(Object.isFrozen(result.snapshot.calls[0].voice_ids)).toBe(true);
    expect(Object.isFrozen(result.snapshot.policy.gemini)).toBe(true);
    expect(Object.isFrozen(result.request.input.speakers[0])).toBe(true);
  });

  it("checks repeated speaker and complete job boundaries with one hold", () => {
    expect(
      estimateDialogue(script("a", "a"), price, [109, 109], now).quote
        .max_credits,
    ).toBe("1000");
    expect(() =>
      estimateDialogue(script("a", "a"), price, [109, 110], now),
    ).toThrow(/model limits/);
    const request = script("a", "b", "c", "d", "e");
    const result = estimateDialogue(
      request,
      price,
      [218, 218, 218, 218, 109],
      now,
    );
    expect(result.quote.max_credits).toBe("4497");
    expect(result.snapshot.estimated_output_ms).toBe(539_550);
    expect(
      result.snapshot.calls.map(
        ({ start_turn, end_turn, max_output_tokens }) => [
          start_turn,
          end_turn,
          max_output_tokens,
        ],
      ),
    ).toEqual([
      [0, 2, 6235],
      [2, 4, 6235],
      [4, 5, 1559],
    ]);
    expect(result.snapshot.estimated_provider_micro_usd).toBe("554196");
    expect(() =>
      estimateDialogue(request, price, [218, 218, 218, 218, 110], now),
    ).toThrow(/model limits/);
  });

  it("preserves interleaved order and rejects a plan exceeding the configured calls", () => {
    const request = script("a", "b", "a", "c", "b", "c");
    const result = estimateDialogue(
      request,
      price,
      [20, 20, 20, 20, 20, 20],
      now,
    );
    expect(result.snapshot.continuation_minutes).toBe(60);
    expect(
      result.snapshot.calls.map(({ start_turn, end_turn }) => [
        start_turn,
        end_turn,
      ]),
    ).toEqual([
      [0, 3],
      [3, 6],
    ]);
    const payload = geminiDialoguePayload(result.request, 0, 3, 858);
    expect(
      payload.input[0].content.map((part) => part.annotations?.[0].speaker),
    ).toEqual(["a", "b", "a"]);
    expect(payload.generation_config.speech_config).toEqual({
      speakers: [
        { speaker: "a", voice: "Kore" },
        { speaker: "b", voice: "Puck" },
      ],
    });
    expect(() =>
      estimateDialogue(
        request,
        { ...price, limits: { ...dialogueDefaults, maxCalls: 1 } },
        [20, 20, 20, 20, 20, 20],
        now,
      ),
    ).toThrow(/model limits/);
  });

  it("allows 12 turns and refuses a 13th, even when a price allows more", () => {
    expect(dialogueTurnCeiling).toBe(12);
    expect(dialogueDefaults.maxTurns).toBe(12);
    const twelve = script(...Array.from({ length: 12 }, (_, i) => "ab"[i % 2]));
    const thirteen = script(
      ...Array.from({ length: 13 }, (_, i) => "ab"[i % 2]),
    );
    expect(countableDialogue(twelve, price, now)).toBeDefined();
    expect(() => countableDialogue(thirteen, price, now)).toThrow(
      /model limits/,
    );
    const looser = { ...price, limits: { ...dialogueDefaults, maxTurns: 24 } };
    expect(() => countableDialogue(thirteen, looser, now)).toThrow(
      /model limits/,
    );
    const tighter = { ...price, limits: { ...dialogueDefaults, maxTurns: 6 } };
    expect(() => countableDialogue(twelve, tighter, now)).toThrow(
      /model limits/,
    );
  });

  it("fails closed for mismatched counts or expired rates", () => {
    expect(() => estimateDialogue(script("a"), price, [], now)).toThrow(
      /estimate speech/,
    );
    expect(() => estimateDialogue(script("a"), price, [0], now)).toThrow(
      /estimate speech/,
    );
    expect(() =>
      estimateDialogue(
        script("a"),
        price,
        [12],
        Date.parse(price.gemini.valid_until),
      ),
    ).toThrow(/Pricing/);
  });

  it("rejects a sparse token result with a safe counter error", () => {
    expect(() =>
      estimateDialogue(script("a"), price, new Array<number>(1), now),
    ).toThrow(
      expect.objectContaining({ status: 503, code: "TOKEN_COUNT_UNAVAILABLE" }),
    );
  });

  it("applies the byte limit to the escaped provider payload and does not split a turn", () => {
    const request = script("a");
    request.input.turns[0].text = '"'.repeat(8000);
    request.input.turns[0].style = "é".repeat(500);
    expect(
      estimateDialogue(request, price, [218], now).snapshot.calls,
    ).toHaveLength(1);
    request.input.turns[0].text = "\u0001".repeat(7999) + "a";
    expect(() => estimateDialogue(request, price, [218], now)).toThrow(
      /model limits/,
    );
  });

  it("rejects a serialized turn that is one byte over the provider limit before counting", () => {
    const request = script("a");
    request.input.turns[0].text = "a";
    const emptyBytes =
      Buffer.byteLength(
        JSON.stringify(geminiDialoguePayload(request, 0, 1, 15)),
      ) - 1;
    const available = 32768 - emptyBytes;
    const text =
      "\u0001".repeat(Math.floor((available - 1) / 6)) +
      "a".repeat(((available - 1) % 6) + 1);
    request.input.turns[0].text = text;
    expect(countableDialogue(request, price, now)).toBeDefined();
    request.input.turns[0].text += "a";
    expect(
      Buffer.byteLength(
        JSON.stringify(geminiDialoguePayload(request, 0, 1, 15)),
      ),
    ).toBe(32769);
    expect(() => countableDialogue(request, price, now)).toThrow(
      /model limits/,
    );
  });

  it("keeps ordered v2 replay stable across Unicode normalization and speaker-list order", () => {
    const request = script("a", "b");
    request.input.turns[0].text = "marée";
    const keys = { current: 1, keys: new Map([[1, Buffer.alloc(32, 1)]]) };
    const identity = { org: "org", user: "user", key: "key" };
    const digest = (input: DialogueRequest, credits = "10") =>
      dialogueRequestDigest(keys, 1, identity, input, credits);
    const original = digest(request);
    expect(original).toBe(
      "c74037b2dcb5aca4a86b0c8c1d8544d517c7d1b4c45c7c618d3d7c68c2267059",
    );
    expect(digest(request, "11")).not.toBe(original);
    const styled = structuredClone(request);
    styled.input.turns[0].style = "quiet";
    expect(digest(styled)).not.toBe(original);
    const recast = structuredClone(request);
    recast.input.speakers[0].voice_id = "Puck";
    expect(digest(recast)).not.toBe(original);
    const reassigned = structuredClone(request);
    reassigned.input.turns[0].speaker = "b";
    expect(digest(reassigned)).not.toBe(original);
    request.input.turns[0].text = "mare\u0301e";
    request.input.speakers.reverse();
    expect(digest(request)).toBe(original);
    request.input.turns.reverse();
    expect(digest(request)).not.toBe(original);
  });
});

describe("designed voices in a dialogue", () => {
  const mixed = (voices: Record<string, string>) =>
    dialogueRequest.parse({
      schema_version: 2,
      service: "tts",
      model: "gemini-3.8-flash-tts",
      input: {
        speakers: Object.entries(voices).map(([id, voice_id]) => ({
          id,
          voice_id,
        })),
        turns: ["a", "b", "a"]
          .filter((speaker) => speaker in voices)
          .map((speaker, index) => ({ speaker, text: `Line ${index}` })),
      },
    });
  const own = {
    id: "00000000-0000-4000-8000-0000000000a1",
    voice_id: "voice_own",
    scope: "ORG" as const,
  };
  const global = {
    id: "00000000-0000-4000-8000-0000000000a2",
    voice_id: "voice_global",
    scope: "GLOBAL" as const,
  };

  it("plans mixed built-in and designed speakers and records only the designed ones", () => {
    const request = mixed({ a: "Kore", b: "voice_own" });
    const plan = estimateDialogue(request, price, [40, 40, 40], now, [
      own,
      global,
    ]);
    expect(plan.snapshot.calls.map((call) => call.voice_ids)).toEqual([
      ["Kore", "voice_own"],
    ]);
    expect(plan.snapshot).toMatchObject({ designed_voices: [own] });
    const builtIn = estimateDialogue(
      script("a", "b", "a"),
      price,
      [40, 40, 40],
      now,
    );
    expect(builtIn.snapshot).not.toHaveProperty("designed_voices");
    expect(plan.quote).toEqual(builtIn.quote);
  });

  it("plans two designed speakers", () => {
    const plan = estimateDialogue(
      mixed({ a: "voice_global", b: "voice_own" }),
      price,
      [40, 40, 40],
      now,
      [own, global],
    );
    expect(plan.snapshot).toMatchObject({ designed_voices: [own, global] });
  });

  it("refuses a designed speaker voice that was not resolved for the org", () => {
    expect(() =>
      countableDialogue(mixed({ a: "Kore", b: "voice_other" }), price, now, [
        own,
      ]),
    ).toThrow("Voice is unavailable");
    expect(() =>
      countableDialogue(mixed({ a: "Kore", b: "voice_own" }), price, now),
    ).toThrow("Voice is unavailable");
    expect(() =>
      countableDialogue(mixed({ a: "Zephyr", b: "voice_own" }), price, now, [
        own,
      ]),
    ).toThrow("Voice is unavailable");
  });
});
