/* eslint-disable @typescript-eslint/no-explicit-any -- test fakes */
// services/voice-design/estimate.ts: price read, quote maths and refusals,
// billing_details (schema 3), the base-voice check and the estimate route.
import { beforeEach, expect, test, vi } from "vitest";
import { ApiError } from "../../../src/common/api-error.js";
import {
  defaultItemExposureMicroUsd,
  defaultVoiceDesignRates,
  estimateVoiceDesign,
  quoteVoiceDesign,
  readVoiceDesignPrice,
  requireBaseVoice,
  voiceDesignBilling,
  type VoiceDesignPrice,
} from "../../../src/services/voice-design/estimate.js";
import { voiceDesignRequest } from "../../../src/services/voice-design/contract.js";
import {
  MODEL,
  ORG,
  P1,
  VD_PRICE,
  vd,
  vdBody,
  vdClient,
  vdPool,
  vdRoute,
} from "../helpers/voice-design.helpers.js";

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(console, "log").mockImplementation(() => {});
});

const price = (change: Partial<VoiceDesignPrice> = {}): VoiceDesignPrice => ({
  ...(VD_PRICE as VoiceDesignPrice),
  ...change,
});
const code = async (run: () => Promise<unknown>) => {
  try {
    await run();
  } catch (error) {
    return error instanceof ApiError ? [error.status, error.code] : error;
  }
  return "resolved";
};

test("VDE-01 the quote is credits_per_unit x variants, with the per-item price", () => {
  expect(quoteVoiceDesign(price(), 1)).toEqual({
    estimated_credits: "1200",
    max_credits: "1200",
    pricing_version: 1,
    per_item_credits: "1200",
    variants: 1,
  });
  expect(quoteVoiceDesign(price(), 3)).toMatchObject({
    estimated_credits: "3600",
    max_credits: "3600",
  });
  expect(
    quoteVoiceDesign(price({ credits_per_unit: "7", version: 4 }), 2),
  ).toMatchObject({ max_credits: "14", pricing_version: 4 });
});

test("VDE-02 variants above the policy's max_items are refused with MODEL_INPUT_LIMIT", () => {
  const capped = price({ estimation_policy: { max_items: 2 } });
  expect(quoteVoiceDesign(capped, 2).max_credits).toBe("2400");
  expect(() => quoteVoiceDesign(capped, 3)).toThrow(
    expect.objectContaining({ status: 400, code: "MODEL_INPUT_LIMIT" }),
  );
});

test("VDE-03 a quote beyond bigint is PRICING_UNAVAILABLE", () => {
  expect(() =>
    quoteVoiceDesign(price({ credits_per_unit: "9223372036854775807" }), 2),
  ).toThrow(expect.objectContaining({ code: "PRICING_UNAVAILABLE" }));
});

test("VDE-04 readVoiceDesignPrice reads the enabled PER_ITEM voice_design rule, latest version per rule", async () => {
  const fake = vdClient();
  // Unknown policy keys (voice_provider_slots, read by SQL) are dropped.
  expect(await readVoiceDesignPrice(fake.client as any)).toEqual({
    ...VD_PRICE,
    estimation_policy: { max_items: 3 },
  });
  const [call] = fake.calls.filter(vd.pricing);
  expect(call.values).toEqual(["voice_design"]);
  expect(call.text).toMatch(/r\.enabled/);
  expect(call.text).toMatch(/billing_unit='PER_ITEM'/);
  expect(call.text).toMatch(/DISTINCT ON \(r\.id\)/);
  expect(call.text).toMatch(/ORDER BY r\.id, p\.version DESC/);
  expect(call.text).toMatch(/created_at <= statement_timestamp\(\)/);
});

test.each([
  ["no enabled rule (missing or disabled)", []],
  ["two enabled rules", [VD_PRICE, { ...VD_PRICE, id: P1 }]],
  ["no max_items", [{ ...VD_PRICE, estimation_policy: {} }]],
  [
    "a bad item exposure",
    [
      {
        ...VD_PRICE,
        estimation_policy: { max_items: 3, item_exposure_micro_usd: "0" },
      },
    ],
  ],
  ["a provider other than mock or gemini", [{ ...VD_PRICE, provider: "x" }]],
  [
    "a gemini model that is not a TTS model",
    [{ ...VD_PRICE, model: "gemini-pro" }],
  ],
  ["a zero price", [{ ...VD_PRICE, credits_per_unit: "0" }]],
])("VDE-05 %s is PRICING_UNAVAILABLE", async (_name, rows) => {
  const fake = vdClient({ pricing: rows });
  expect(await code(() => readVoiceDesignPrice(fake.client as any))).toEqual([
    503,
    "PRICING_UNAVAILABLE",
  ]);
});

test("VDE-06 a mock voice_design rule is accepted with any voices-table model", async () => {
  const mock = { ...VD_PRICE, provider: "mock", model: "mock-voice" };
  const fake = vdClient({ pricing: [mock] });
  expect(await readVoiceDesignPrice(fake.client as any)).toMatchObject({
    provider: "mock",
    model: "mock-voice",
  });
});

test("VDE-07 billing_details follow the schema 3 contract, with defaults", () => {
  expect(voiceDesignBilling(price(), 2)).toEqual({
    schema_version: 3,
    provider: "gemini",
    model: MODEL,
    items: 2,
    item_exposure_micro_usd: defaultItemExposureMicroUsd,
    rates: defaultVoiceDesignRates,
  });
  const rates = {
    input_micro_usd_per_million: "500000",
    output_micro_usd_per_million: "9000000",
  };
  expect(
    voiceDesignBilling(
      price({
        estimation_policy: {
          max_items: 3,
          item_exposure_micro_usd: "20000",
          rates,
        },
      }),
      1,
    ),
  ).toMatchObject({ items: 1, item_exposure_micro_usd: "20000", rates });
});

test("VDE-08 requireBaseVoice checks only stored voice ids, through find_usable_voice", async () => {
  const fake = vdClient({ baseVoice: null });
  await requireBaseVoice(fake.client as any, ORG, "gemini", null);
  await requireBaseVoice(fake.client as any, ORG, "gemini", "Puck");
  expect(fake.calls.some(vd.baseVoice)).toBe(false);

  expect(
    await code(() =>
      requireBaseVoice(fake.client as any, ORG, "gemini", "voice_gone"),
    ),
  ).toEqual([400, "BASE_VOICE_UNAVAILABLE"]);
  expect(fake.calls.find(vd.baseVoice)?.values).toEqual([
    ORG,
    "gemini",
    "voice_gone",
  ]);

  const usable = vdClient();
  await requireBaseVoice(usable.client as any, ORG, "gemini", "voice_ok");
});

test("VDE-09 estimateVoiceDesign checks the project, prices and checks the base voice", async () => {
  const fake = vdClient();
  const request = voiceDesignRequest.parse(
    vdBody({ variants: 3, base_voice: "voice_ok" }),
  );
  expect(await estimateVoiceDesign(fake.client as any, ORG, request)).toEqual({
    estimated_credits: "3600",
    max_credits: "3600",
    pricing_version: 1,
    per_item_credits: "1200",
    variants: 3,
  });
  expect(fake.find(/FROM projects/)[0].values).toEqual([ORG, P1]);
  expect(fake.calls.some(vd.capacity)).toBe(false);
  expect(fake.calls.some(vd.insert)).toBe(false);
});

test("VDE-10 an inactive project is refused before pricing", async () => {
  const fake = vdClient({ project: [{ status: "ARCHIVED" }] });
  const request = voiceDesignRequest.parse(vdBody());
  expect(
    await code(() => estimateVoiceDesign(fake.client as any, ORG, request)),
  ).toEqual([409, "PROJECT_NOT_ACTIVE"]);
  expect(fake.calls.some(vd.pricing)).toBe(false);
});

test("VDE-11 POST estimates answers 200 with the voice design quote", async () => {
  const { post } = vdRoute();
  const res = await post("estimates", vdBody(), {});
  expect(res.status).toBe(200);
  expect(res.body).toEqual({
    estimated_credits: "2400",
    max_credits: "2400",
    pricing_version: 1,
    per_item_credits: "1200",
    variants: 2,
  });
});

test.each([
  ["a disabled rule", { pricing: [] }, {}, 503, "PRICING_UNAVAILABLE"],
  [
    "too many variants for the policy",
    { pricing: [{ ...VD_PRICE, estimation_policy: { max_items: 1 } }] },
    {},
    400,
    "MODEL_INPUT_LIMIT",
  ],
  [
    "an unusable base voice",
    { baseVoice: null },
    { base_voice: "voice_x" },
    400,
    "BASE_VOICE_UNAVAILABLE",
  ],
  [
    "a description too short",
    {},
    { description: "short" },
    400,
    "INVALID_REQUEST",
  ],
  ["4 variants", {}, { variants: 4 }, 400, "INVALID_REQUEST"],
])(
  "VDE-12 POST estimates refuses %s",
  async (_name, defaults, change, status, errorCode) => {
    const { post } = vdRoute(vdPool(defaults));
    const res = await post("estimates", vdBody(change), {});
    expect(res.status).toBe(status);
    expect(res.body.error.code).toBe(errorCode);
  },
);

test("VDE-13 POST estimates without admission config is 503 UNAVAILABLE", async () => {
  const { createApp } = await import("../../../src/app.js");
  const { configure } = await import("@codegenie/serverless-express");
  const { apiEvent, lambdaContext, parseResponse } = await import(
    "../helpers/apigw.js"
  );
  const { CLAIMS } = await import("../helpers/submit-job.helpers.js");
  const fake = vdPool();
  const app = createApp(() => {}, {
    database: async () => fake.pool as any,
    issuer: CLAIMS.iss,
    clientId: CLAIMS.client_id,
    scope: CLAIMS.scope,
    currentClaims: () => CLAIMS,
    admission: async () => undefined,
  });
  const proxy = configure({ app, respondWithErrors: false });
  const res = parseResponse(
    await (proxy as any)(
      apiEvent({
        method: "POST",
        path: `/v1/orgs/${ORG}/estimates`,
        body: vdBody(),
        claims: CLAIMS,
      }),
      lambdaContext,
    ),
  );
  expect(res.status).toBe(503);
  expect(res.body.error.code).toBe("UNAVAILABLE");
  expect(fake.calls.some(vd.pricing)).toBe(false);
});
