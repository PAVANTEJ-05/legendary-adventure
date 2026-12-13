/* eslint-disable @typescript-eslint/no-explicit-any -- test fakes */
// services/voice-design/admit.ts: one transaction, following admitJob:
// replay, project, room, price, provider and authorization, base voice,
// voice capacity, the schema 3 job row and its credit reservation.
import { beforeEach, expect, test, vi } from "vitest";
import { ApiError } from "../../../src/common/api-error.js";
import {
  admitVoiceDesign,
  requireVoiceCapacity,
  voiceDesignDigest,
} from "../../../src/services/voice-design/admit.js";
import { voiceDesignAdmissionRequest } from "../../../src/services/voice-design/contract.js";
import {
  defaultItemExposureMicroUsd,
  defaultVoiceDesignRates,
} from "../../../src/services/voice-design/estimate.js";
import { sqlError } from "../helpers/fake-pool.js";
import {
  KEYRING1,
  KEYRING2,
  S,
  insertColumns,
  rolledBack,
} from "../helpers/submit-job.helpers.js";
import {
  DESCRIPTION,
  IDENTITY,
  JOB,
  MODEL,
  ORG,
  P1,
  RULE,
  USER,
  VD_PRICE,
  vd,
  vdClient,
  vdJob,
  vdPool,
  vdRoute,
  type VdDefaults,
} from "../helpers/voice-design.helpers.js";

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(console, "log").mockImplementation(() => {});
});

const parsed = (change: Record<string, unknown> = {}) =>
  voiceDesignAdmissionRequest.parse(vdJob(change));
const admit = (
  defaults: VdDefaults = {},
  change: Record<string, unknown> = {},
) => {
  const fake = vdClient(defaults);
  return {
    fake,
    run: () =>
      admitVoiceDesign(fake.client as any, IDENTITY, parsed(change), S()),
  };
};
const refusal = async (run: () => Promise<unknown>) => {
  try {
    await run();
  } catch (error) {
    if (error instanceof ApiError) return [error.status, error.code];
    throw error;
  }
  return "admitted";
};
const ACCEPTED = {
  job_id: JOB,
  status: "ACCEPTED",
  settlement_status: "RESERVED",
  reserved_credits: "2400",
  service: "voice_design",
};

test("VDA-01 happy path: the statements run in admitJob's order", async () => {
  const { fake, run } = admit({}, { base_voice: "voice_base1" });

  expect(await run()).toEqual({ newlyAccepted: true, response: ACCEPTED });

  const order = [
    vd.replay,
    vd.project,
    vd.room,
    vd.pricing,
    vd.provider,
    vd.baseVoice,
    vd.capacity,
    vd.insert,
    vd.reserve,
  ].map((match) => fake.calls.findIndex(match));
  expect(order.every((at) => at >= 0)).toBe(true);
  expect([...order].sort((a, b) => a - b)).toEqual(order);
  expect(fake.find(/lock_generation_provider\(\$1\)/)).toHaveLength(1);
  expect(fake.calls.find(vd.provider)?.values).toEqual(["gemini"]);
  expect(fake.calls.find(vd.capacity)?.values).toEqual([ORG, "gemini", 2]);
  expect(fake.calls.find(vd.reserve)?.values).toEqual([JOB, ORG]);
});

test("VDA-02 the job row carries the schema 3 contract of migration 0023", async () => {
  const { fake, run } = admit(
    {},
    { variants: 3, max_authorized_credits: "5000" },
  );
  await run();

  const row = insertColumns(fake.calls.find(vd.insert)!);
  expect(row).toMatchObject({
    org_id: ORG,
    project_id: P1,
    requested_by: USER,
    service: "voice_design",
    idempotency_key: "gen-9c2f41",
    pricing_rule_id: RULE,
    pricing_version: 1,
    reserved_credits: "3600",
    max_authorized_credits: "5000",
    digest_key_version: 1,
  });
  expect(row.normalized_input).toEqual({
    name: "Warm narrator",
    description: DESCRIPTION,
    gender: "female",
    language_code: "en-US",
    base_voice: null,
  });
  expect(row.billing_details).toEqual({
    schema_version: 3,
    provider: "gemini",
    model: MODEL,
    items: 3,
    item_exposure_micro_usd: defaultItemExposureMicroUsd,
    rates: defaultVoiceDesignRates,
  });
  expect(row.original_input).toMatchObject({
    schema_version: 3,
    model_id: MODEL,
    input: { variants: 3, name: "Warm narrator" },
  });
  expect(row.request_digest).toBe(
    voiceDesignDigest(
      KEYRING1,
      1,
      IDENTITY,
      parsed({ variants: 3, max_authorized_credits: "5000" }),
    ),
  );
});

test("VDA-03 the digest covers every normalized field and ignores trimming", () => {
  const base = voiceDesignDigest(KEYRING1, 1, IDENTITY, parsed());
  expect(
    voiceDesignDigest(
      KEYRING1,
      1,
      IDENTITY,
      parsed({ name: "  Warm narrator ", project_id: P1.toUpperCase() }),
    ),
  ).toBe(base);
  for (const change of [
    { name: "Cold narrator" },
    { description: DESCRIPTION + "!" },
    { gender: "male" },
    { gender: undefined },
    { language_code: "en-GB" },
    { base_voice: "Puck" },
    { variants: 1 },
    { project_id: undefined },
    { max_authorized_credits: "2401" },
  ])
    expect(voiceDesignDigest(KEYRING1, 1, IDENTITY, parsed(change))).not.toBe(
      base,
    );
  expect(
    voiceDesignDigest(KEYRING1, 1, { ...IDENTITY, key: "other" }, parsed()),
  ).not.toBe(base);
  expect(voiceDesignDigest(KEYRING2, 2, IDENTITY, parsed())).not.toBe(base);
  expect(() => voiceDesignDigest(KEYRING1, 2, IDENTITY, parsed())).toThrow(
    expect.objectContaining({ code: "REPLAY_KEY_UNAVAILABLE" }),
  );
});

test("VDA-04 an idempotent replay returns the stored job without admitting again", async () => {
  const stored = {
    job_id: JOB,
    status: "PROCESSING",
    reserved_credits: "2400",
    settlement_status: "RESERVED",
    request_digest: voiceDesignDigest(KEYRING1, 1, IDENTITY, parsed()),
    digest_key_version: 1,
  };
  const { fake, run } = admit({ replay: [stored] });

  expect(await run()).toEqual({
    newlyAccepted: false,
    response: { ...ACCEPTED, status: "PROCESSING" },
  });
  expect(fake.calls).toHaveLength(1);
  expect(fake.calls[0].values).toEqual([ORG, USER, "gen-9c2f41"]);
});

test("VDA-05 the same key with a different request is IDEMPOTENCY_CONFLICT", async () => {
  const stored = {
    job_id: JOB,
    status: "ACCEPTED",
    reserved_credits: "2400",
    settlement_status: "RESERVED",
    request_digest: voiceDesignDigest(KEYRING1, 1, IDENTITY, parsed()),
    digest_key_version: 1,
  };
  const { fake, run } = admit({ replay: [stored] }, { variants: 1 });
  expect(await refusal(run)).toEqual([409, "IDEMPOTENCY_CONFLICT"]);
  expect(fake.calls.some(vd.insert)).toBe(false);
});

test("VDA-06 capacity refusals map to 409 ORG_VOICE_LIMIT and PROVIDER_VOICE_LIMIT", async () => {
  for (const [answer, expected] of [
    ["ORG_VOICE_LIMIT", [409, "ORG_VOICE_LIMIT"]],
    ["PROVIDER_VOICE_LIMIT", [409, "PROVIDER_VOICE_LIMIT"]],
    ["SOMETHING_NEW", [503, "UNAVAILABLE"]],
  ] as const) {
    const { fake, run } = admit({ capacity: answer });
    expect(await refusal(run)).toEqual(expected);
    expect(fake.calls.some(vd.insert)).toBe(false);
    expect(fake.calls.some(vd.reserve)).toBe(false);
  }
});

test("VDA-07 requireVoiceCapacity passes when check_voice_capacity returns NULL", async () => {
  const fake = vdClient();
  await requireVoiceCapacity(fake.client as any, ORG, "mock", 3);
  expect(fake.calls[0].values).toEqual([ORG, "mock", 3]);
});

test("VDA-08 an org with 3 active jobs is refused before pricing (4th job)", async () => {
  const { fake, run } = admit({ room: { active: true, reconciling: 0 } });
  expect(await refusal(run)).toEqual([409, "ACTIVE_JOB_LIMIT"]);
  const room = fake.calls.find(vd.room)!;
  expect(room.values).toEqual([ORG, 2, 3]);
  expect(fake.calls.some(vd.pricing)).toBe(false);
  expect(fake.calls.some(vd.insert)).toBe(false);
});

test("VDA-09 too many reconciling jobs is RECONCILING_JOB_LIMIT", async () => {
  const { run } = admit({ room: { active: false, reconciling: 2 } });
  expect(await refusal(run)).toEqual([409, "RECONCILING_JOB_LIMIT"]);
});

test("VDA-10 an unusable stored base voice is refused before capacity", async () => {
  const { fake, run } = admit(
    { baseVoice: null },
    { base_voice: "voice_gone" },
  );
  expect(await refusal(run)).toEqual([400, "BASE_VOICE_UNAVAILABLE"]);
  expect(fake.calls.find(vd.baseVoice)?.values).toEqual([
    ORG,
    "gemini",
    "voice_gone",
  ]);
  expect(fake.calls.some(vd.capacity)).toBe(false);
});

test("VDA-11 a prebuilt base voice is stored without a lookup", async () => {
  const { fake, run } = admit({ baseVoice: null }, { base_voice: "Puck" });
  await run();
  expect(fake.calls.some(vd.baseVoice)).toBe(false);
  expect(
    insertColumns(fake.calls.find(vd.insert)!).normalized_input.base_voice,
  ).toBe("Puck");
});

test("VDA-12 a disabled or missing rule is PRICING_UNAVAILABLE", async () => {
  const { fake, run } = admit({ pricing: [] });
  expect(await refusal(run)).toEqual([503, "PRICING_UNAVAILABLE"]);
  expect(fake.calls.some(vd.provider)).toBe(false);
});

test("VDA-13 a paused provider is PROVIDER_UNAVAILABLE", async () => {
  const { run } = admit({ provider: false });
  expect(await refusal(run)).toEqual([503, "PROVIDER_UNAVAILABLE"]);
});

test("VDA-14 a mock rule locks the mock provider", async () => {
  const { fake, run } = admit({
    pricing: [{ ...VD_PRICE, provider: "mock", model: "mock-voice" }],
  });
  await run();
  expect(fake.find(/lock_mock_provider\(\)/)).toHaveLength(1);
  expect(fake.calls.find(vd.capacity)?.values).toEqual([ORG, "mock", 2]);
});

test("VDA-15 an authorization below the quote is ESTIMATE_CHANGED with the quote", async () => {
  const fake = vdClient();
  try {
    await admitVoiceDesign(
      fake.client as any,
      IDENTITY,
      parsed({ max_authorized_credits: "2399" }),
      S(),
    );
    throw new Error("admitted");
  } catch (error) {
    expect(error).toMatchObject({
      status: 409,
      code: "ESTIMATE_CHANGED",
      details: {
        estimate: {
          max_credits: "2400",
          per_item_credits: "1200",
          variants: 2,
        },
      },
    });
  }
  expect(fake.calls.some(vd.insert)).toBe(false);
});

test("VDA-16 too few credits is INSUFFICIENT_CREDITS", async () => {
  const { run } = admit({ reserved: false });
  expect(await refusal(run)).toEqual([409, "INSUFFICIENT_CREDITS"]);
});

test("VDA-17 an inactive project is refused before the room check", async () => {
  const { fake, run } = admit({ project: [] });
  expect(await refusal(run)).toEqual([404, "NOT_FOUND"]);
  expect(fake.calls.some(vd.room)).toBe(false);
});

test("VDA-18 POST jobs: 202 with the job response and service, in one transaction", async () => {
  const { fake, post, dispatch } = vdRoute();
  const res = await post("jobs", vdJob());
  expect(res.status).toBe(202);
  expect(res.body).toEqual(ACCEPTED);
  expect(fake.find(/^BEGIN/)).toHaveLength(1);
  expect(fake.find(/^COMMIT/)).toHaveLength(1);
  // Dispatched once after the commit, as a per-item job.
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect((dispatch.mock.calls[0] as unknown[])[3]).toBe("item");
});

test("VDA-19 POST jobs: the 4th active job hits the trigger and is 409 ACTIVE_JOB_LIMIT", async () => {
  const fake = vdPool();
  fake.respond(
    vd.insert,
    sqlError("an organization may have at most 3 active jobs", {
      code: "23505",
      constraint: "jobs_active_per_org_limit",
    }),
  );
  const { post } = vdRoute(fake);
  const res = await post("jobs", vdJob());
  expect(res.status).toBe(409);
  expect(res.body.error.code).toBe("ACTIVE_JOB_LIMIT");
  expect(rolledBack(fake)).toBe(true);
});

test.each([
  [
    "a capacity refusal",
    { capacity: "ORG_VOICE_LIMIT" },
    {},
    409,
    "ORG_VOICE_LIMIT",
  ],
  ["a disabled rule", { pricing: [] }, {}, 503, "PRICING_UNAVAILABLE"],
  [
    "a bad base voice",
    { baseVoice: null },
    { base_voice: "voice_x" },
    400,
    "BASE_VOICE_UNAVAILABLE",
  ],
  [
    "a missing authorization",
    {},
    { max_authorized_credits: undefined },
    400,
    "INVALID_REQUEST",
  ],
])(
  "VDA-20 POST jobs refuses %s and rolls back",
  async (_name, defaults, change, status, errorCode) => {
    const fake = vdPool(defaults as VdDefaults);
    const { post } = vdRoute(fake);
    const res = await post("jobs", vdJob(change));
    expect(res.status).toBe(status);
    expect(res.body.error.code).toBe(errorCode);
    expect(fake.calls.some(vd.insert)).toBe(false);
  },
);

test("VDA-21 POST jobs without an Idempotency-Key is 400", async () => {
  const { fake, post } = vdRoute();
  const res = await post("jobs", vdJob(), {});
  expect(res.status).toBe(400);
  expect(fake.calls.some(vd.insert)).toBe(false);
});
