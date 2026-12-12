// services/voice-design/contract.ts: request limits (operator decisions and
// the voices table checks of migration 0023) and normalization.
import { expect, test } from "vitest";
import {
  baseVoicePattern,
  normalizeVoiceDesign,
  voiceDesignAdmissionRequest,
  voiceDesignAdmissionResponse,
  voiceDesignEstimateResponse,
  voiceDesignRequest,
} from "../../../src/services/voice-design/contract.js";
import {
  DESCRIPTION,
  P1,
  vdBody,
  vdJob,
} from "../helpers/voice-design.helpers.js";

const ok = (body: unknown) => voiceDesignRequest.safeParse(body).success;
const bad = (change: Record<string, unknown>) => !ok(vdBody(change));

test("VDC-01 a full body parses; variants defaults to 2", () => {
  expect(voiceDesignRequest.parse(vdBody())).toMatchObject({ variants: 2 });
  const minimal = vdBody({
    variants: undefined,
    project_id: undefined,
    gender: undefined,
  });
  expect(voiceDesignRequest.parse(minimal).variants).toBe(2);
});

test("VDC-02 variants is an integer 1..3", () => {
  for (const variants of [1, 2, 3]) expect(bad({ variants })).toBe(false);
  for (const variants of [0, 4, 1.5, "2", -1, null])
    expect(bad({ variants })).toBe(true);
});

test("VDC-03 name is 1..60 characters after trimming", () => {
  expect(bad({ name: "A" })).toBe(false);
  expect(bad({ name: "x".repeat(60) })).toBe(false);
  expect(bad({ name: "x".repeat(61) })).toBe(true);
  expect(bad({ name: "" })).toBe(true);
  expect(bad({ name: "   " })).toBe(true);
  // 60 characters plus surrounding space: the stored name is 60.
  expect(bad({ name: `  ${"x".repeat(60)}  ` })).toBe(false);
});

test("VDC-04 description is 20..1000 characters, counted as code points", () => {
  expect(bad({ description: "x".repeat(20) })).toBe(false);
  expect(bad({ description: "x".repeat(19) })).toBe(true);
  expect(bad({ description: "x".repeat(1000) })).toBe(false);
  expect(bad({ description: "x".repeat(1001) })).toBe(true);
  // 1000 emoji are 2000 UTF-16 units but 1000 characters, as Postgres counts.
  expect(bad({ description: "\u{1F600}".repeat(1000) })).toBe(false);
  expect(bad({ description: "\u{1F600}".repeat(1001) })).toBe(true);
  // 19 visible characters padded with spaces stay too short.
  expect(bad({ description: ` ${"x".repeat(19)}    ` })).toBe(true);
});

test("VDC-05 text with NUL or a lone surrogate is refused", () => {
  expect(bad({ name: "A\u0000B" })).toBe(true);
  expect(bad({ description: DESCRIPTION + "\uD800" })).toBe(true);
});

test("VDC-06 gender is male, female or neutral, and optional", () => {
  for (const gender of ["male", "female", "neutral", undefined])
    expect(bad({ gender })).toBe(false);
  for (const gender of ["other", "", "Female"])
    expect(bad({ gender })).toBe(true);
});

test("VDC-07 language_code is a BCP-47-style tag", () => {
  for (const language_code of ["en", "en-US", "hi-IN", "yue-Hant-HK"])
    expect(bad({ language_code })).toBe(false);
  for (const language_code of ["EN", "english", "en_US", "e", "", undefined])
    expect(bad({ language_code })).toBe(true);
});

test("VDC-08 base_voice is a prebuilt name or a voice_ id, as voices_base_voice_check allows", () => {
  for (const base_voice of ["Puck", "Kore", "voice_abc-DEF_1", undefined])
    expect(bad({ base_voice })).toBe(false);
  for (const base_voice of [
    "puck",
    "PUCK",
    "K",
    "voice_",
    "voice_a b",
    "voice_" + "a".repeat(191),
    "",
  ])
    expect(bad({ base_voice })).toBe(true);
  expect(baseVoicePattern.test("voice_" + "a".repeat(190))).toBe(true);
});

test("VDC-09 service must be voice_design; unknown keys are refused", () => {
  expect(bad({ service: "tts" })).toBe(true);
  expect(bad({ schema_version: 3 })).toBe(true);
  expect(bad({ project_id: "not-a-uuid" })).toBe(true);
  expect(bad({ max_authorized_credits: "2400" })).toBe(true); // estimates only
});

test("VDC-10 the jobs body needs max_authorized_credits as a positive decimal string", () => {
  expect(voiceDesignAdmissionRequest.safeParse(vdJob()).success).toBe(true);
  for (const max_authorized_credits of ["0", "-1", "1.5", 2400, undefined])
    expect(
      voiceDesignAdmissionRequest.safeParse(vdJob({ max_authorized_credits }))
        .success,
    ).toBe(false);
});

test("VDC-11 normalizeVoiceDesign trims text, lowercases the project and fills nulls", () => {
  const request = voiceDesignRequest.parse(
    vdBody({
      project_id: P1.toUpperCase(),
      name: "  Warm\r\nnarrator ",
      description: `  ${DESCRIPTION}\r\n`,
      gender: undefined,
      base_voice: undefined,
      variants: 3,
    }),
  );
  expect(normalizeVoiceDesign(request)).toEqual({
    project_id: P1,
    variants: 3,
    input: {
      name: "Warm\nnarrator",
      description: DESCRIPTION,
      gender: null,
      language_code: "en-US",
      base_voice: null,
    },
  });
  const noProject = vdBody({ project_id: undefined });
  expect(
    normalizeVoiceDesign(voiceDesignRequest.parse(noProject)),
  ).not.toHaveProperty("project_id");
});

test("VDC-12 the response schemas carry per_item_credits, variants and service", () => {
  expect(
    voiceDesignEstimateResponse.safeParse({
      estimated_credits: "2400",
      max_credits: "2400",
      pricing_version: 1,
      per_item_credits: "1200",
      variants: 2,
    }).success,
  ).toBe(true);
  expect(
    voiceDesignAdmissionResponse.safeParse({
      job_id: P1,
      status: "ACCEPTED",
      settlement_status: "RESERVED",
      reserved_credits: "2400",
      service: "voice_design",
    }).success,
  ).toBe(true);
});
