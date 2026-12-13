// services/registry.ts: registered service modules are routed first; TTS and
// dialogue bodies fall through to the existing API code unchanged.
import { beforeEach, expect, test, vi } from "vitest";
import {
  findServiceModule,
  serviceModules,
} from "../../../src/services/registry.js";
import { voiceDesignModule } from "../../../src/services/voice-design/index.js";
import {
  buildRoute,
  is,
  vBody,
  seededPool,
} from "../helpers/submit-job.helpers.js";
import { vd, vdBody, vdJob, vdRoute } from "../helpers/voice-design.helpers.js";

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(console, "log").mockImplementation(() => {});
});

const dialogueBody = {
  schema_version: 2,
  service: "tts",
  model: "gemini-3.8-flash-tts",
  input: {
    speakers: [{ id: "a", voice_id: "Kore" }],
    turns: [{ speaker: "a", text: "Hello." }],
  },
};

test("REG-01 serviceModules holds voice_design, keyed by its service", () => {
  // SFX and Music (phase 8) are registered after it.
  expect([...serviceModules.keys()]).toEqual(["voice_design", "sfx", "bgm"]);
  expect(serviceModules.get("voice_design")).toBe(voiceDesignModule);
  expect(voiceDesignModule.schemaVersion).toBe(3);
  // The Worker hooks are left for slice 4.
  expect(voiceDesignModule.execute).toBeUndefined();
  expect(voiceDesignModule.deadLetter).toBeUndefined();
});

test("REG-02 findServiceModule matches a voice_design body", () => {
  expect(findServiceModule(vdBody())).toBe(voiceDesignModule);
  expect(findServiceModule({ service: "voice_design" })).toBe(
    voiceDesignModule,
  );
});

test.each([
  ["a TTS body", vBody()],
  ["a dialogue body", dialogueBody],
  ["an unregistered service", { service: "dubbing" }],
  ["a prototype key", { service: "constructor" }],
  ["a non-string service", { service: 1 }],
  ["no service", {}],
  ["an array", [{ service: "voice_design" }]],
  ["null", null],
  ["undefined", undefined],
  ["a string", "voice_design"],
])("REG-03 findServiceModule leaves %s to the existing code", (_name, body) => {
  expect(findServiceModule(body)).toBeUndefined();
});

test("REG-04 a TTS job body still takes the legacy admission path", async () => {
  const fake = seededPool();
  const { call, DISPATCH } = buildRoute({ fake });

  const res = await call();

  expect(res.status).toBe(202);
  expect(res.body).not.toHaveProperty("service");
  expect(fake.calls.some(is.provider)).toBe(true);
  expect(fake.calls.some(vd.capacity)).toBe(false);
  expect(DISPATCH).toHaveBeenCalledTimes(1);
});

test("REG-05 a voice_design job body is admitted by the module and dispatched as an item job", async () => {
  const { fake, post, dispatch } = vdRoute();

  const res = await post("jobs", vdJob());

  expect(res.status).toBe(202);
  expect(res.body.service).toBe("voice_design");
  expect(fake.calls.some(vd.capacity)).toBe(true);
  expect(fake.calls.some(is.provider)).toBe(false); // lock_mock_provider
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect((dispatch.mock.calls[0] as unknown[])[3]).toBe("item");
});

test("REG-06 a voice_design estimate body is estimated by the module", async () => {
  const { fake, post } = vdRoute();

  const res = await post("estimates", vdBody(), {});

  expect(res.status).toBe(200);
  expect(res.body.per_item_credits).toBe("1200");
  expect(fake.calls.some(vd.pricing)).toBe(true);
  expect(fake.calls.find(vd.pricing)?.values?.includes("voice_design")).toBe(
    true,
  );
});

test("REG-07 a voice_design body with a TTS field is refused, not routed to TTS", async () => {
  const { fake, post } = vdRoute();

  const res = await post("jobs", vdJob({ model: "mock-tts-v1" }));

  expect(res.status).toBe(400);
  expect(res.body.error.code).toBe("INVALID_REQUEST");
  expect(fake.calls.some(is.insertJob)).toBe(false);
});
