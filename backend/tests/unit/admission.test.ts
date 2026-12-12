import { expect, test } from "vitest";
import {
  admissionRequest,
  estimateRequest,
  normalizeRequest,
  positiveDecimal,
} from "../../src/modules/jobs/contracts.js";
import { equalDigest, requestDigest } from "../../src/modules/jobs/replay.js";
import {
  checkedPrice,
  estimateCredits,
} from "../../src/modules/pricing/estimate.js";

test("mock pricing rounds each meter and the buffer using exact integers", () => {
  const price = checkedPrice({
    id: "00000000-0000-4000-8000-000000000001",
    model: "mock-tts",
    version: 4,
    credits_per_unit: "9007199254740993",
    output_ms_per_input_token: 20_000,
    provider_cost_micro_usd_per_unit: "5",
    estimation_policy: {
      schema_version: 1,
      voices: ["narrator"],
      max_input_bytes: 10,
      max_output_ms: 60_000,
      input_credits_per_thousand: "501",
      input_micro_usd_per_thousand: "501",
      fixed_fee_credits: "2",
      fixed_fee_micro_usd: "3",
      reservation_buffer_bps: 2_500,
    },
  });
  const result = estimateCredits(
    { text: "é", style: "x", voice_id: "narrator" },
    price,
  );
  expect(result.quote).toEqual({
    estimated_credits: "9007199254740997",
    max_credits: "11258999068426247",
    pricing_version: 4,
  });
  expect(result.snapshot).toMatchObject({
    estimated_input_units: "3",
    estimated_output_ms: "60000",
    estimated_provider_micro_usd: "10",
  });
  expect(() =>
    estimateCredits({ text: "éé", voice_id: "narrator" }, price),
  ).toThrow("Input exceeds model limits");
  expect(() =>
    estimateCredits({ text: "x", voice_id: "unknown" }, price),
  ).toThrow("Voice is unavailable");
  expect(() =>
    estimateCredits(
      { text: "ab", voice_id: "narrator" },
      {
        ...price,
        credits_per_unit: "9223372036854775807",
        output_ms_per_input_token: 30_000,
      },
    ),
  ).toThrow("Pricing is unavailable");
  const olderPolicy = checkedPrice({
    ...price,
    estimation_policy: { ...price.estimation_policy, max_output_ms: 180_000 },
  });
  expect(
    estimateCredits({ text: "x", voice_id: "narrator" }, olderPolicy).snapshot
      .estimated_output_ms,
  ).toBe("20000");
  expect(() =>
    estimateCredits({ text: "1234567", voice_id: "narrator" }, olderPolicy),
  ).toThrow("Input exceeds model limits");
  expect(() => checkedPrice({ ...price, estimation_policy: null })).toThrow(
    "Pricing is unavailable",
  );
});

test("canonical replay binds request terms and verifies historical versions", () => {
  const digests = {
    current: 2,
    keys: new Map([
      [1, Buffer.alloc(32, 1)],
      [2, Buffer.alloc(32, 2)],
    ]),
  };
  const identity = { org: "org", user: "user", key: "request" };
  const input = admissionRequest.parse({
    service: "tts",
    model: "mock-tts",
    max_authorized_credits: "10",
    input: {
      text: "  Cafe\u0301\r\nline ",
      voice_id: "narrator",
      style: " calm ",
    },
  });
  const canonical = { ...input, ...normalizeRequest(input) };
  const hash = requestDigest(digests, 1, identity, canonical);
  expect(
    equalDigest(
      hash,
      requestDigest(digests, 1, identity, {
        ...canonical,
        input: { style: "calm", voice_id: "narrator", text: "Café\nline" },
      }),
    ),
  ).toBe(true);
  for (const changed of [
    { ...canonical, project_id: "a-project" },
    { ...canonical, max_authorized_credits: "11" },
    { ...canonical, model: "other" },
    { ...canonical, input: { ...canonical.input, voice_id: "other" } },
  ])
    expect(requestDigest(digests, 1, identity, changed)).not.toBe(hash);
  expect(
    requestDigest(digests, 1, { ...identity, org: "other" }, canonical),
  ).not.toBe(hash);
  expect(
    requestDigest(digests, 1, { ...identity, user: "other" }, canonical),
  ).not.toBe(hash);
  expect(requestDigest(digests, 2, identity, canonical)).not.toBe(hash);
  expect(() =>
    requestDigest({ current: 2, keys: new Map() }, 1, identity, canonical),
  ).toThrow("Request verification is unavailable");
  expect(equalDigest("invalid", hash)).toBe(false);
});

test("credit strings and creative input reject values PostgreSQL cannot store", () => {
  for (const value of ["0", "-1", "01", "1.1", "9223372036854775808", 10])
    expect(positiveDecimal.safeParse(value).success).toBe(false);
  expect(positiveDecimal.parse("9223372036854775807")).toBe(
    "9223372036854775807",
  );
  for (const text of [" ", "bad\u0000text", "\uD800"])
    expect(
      estimateRequest.safeParse({
        service: "tts",
        model: "mock",
        input: { text, voice_id: "narrator" },
      }).success,
    ).toBe(false);
  expect(
    estimateRequest.safeParse({
      service: "tts",
      model: "mock",
      input: { text: "🎬", voice_id: "narrator" },
    }).success,
  ).toBe(true);
});

const designedPrice = () =>
  checkedPrice({
    id: "00000000-0000-4000-8000-000000000002",
    model: "gemini-3.8-flash-tts",
    provider: "gemini",
    version: 5,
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
  });
const designed = {
  id: "00000000-0000-4000-8000-0000000000d1",
  voice_id: "voice_abc123",
  scope: "GLOBAL" as const,
};

test("a resolved designed voice prices like Kore and is recorded in the snapshot", () => {
  const price = designedPrice();
  const kore = estimateCredits({ text: "Hello", voice_id: "Kore" }, price);
  expect(kore.snapshot).not.toHaveProperty("designed_voices");
  const voice = estimateCredits(
    { text: "Hello", voice_id: "voice_abc123" },
    price,
    designed,
  );
  expect(voice.quote).toEqual(kore.quote);
  expect(voice.snapshot).toEqual({
    ...kore.snapshot,
    designed_voices: [designed],
  });
});

test("an unresolved, mismatched or mock designed voice is refused", () => {
  const price = designedPrice();
  expect(() =>
    estimateCredits({ text: "Hello", voice_id: "voice_abc123" }, price),
  ).toThrow("Voice is unavailable");
  expect(() =>
    estimateCredits(
      { text: "Hello", voice_id: "voice_other" },
      price,
      designed,
    ),
  ).toThrow("Voice is unavailable");
  const mock = checkedPrice({
    ...price,
    provider: "mock",
    model: "mock-tts",
    estimation_policy: { ...price.estimation_policy, gemini: undefined },
  });
  expect(() =>
    estimateCredits(
      { text: "Hello", voice_id: "voice_abc123" },
      mock,
      designed,
    ),
  ).toThrow("Voice is unavailable");
});
