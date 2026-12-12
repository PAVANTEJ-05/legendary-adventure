// The TTS (processMockOutput) and dialogue (finalize) settlement paths record
// each designed voice's use after the job settled, and only then. A failure
// to record never fails the job or settles it twice.
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { beforeEach, expect, test, vi } from "vitest";
import { processMockOutput } from "../../../src/modules/jobs/mock-output.js";
import { createFakePool } from "../helpers/fake-pool.js";
import {
  dialogueFixture,
  memoryStore,
  pcm,
  segmentWav,
} from "../helpers/dialogue-execution.helpers.js";

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(console, "log").mockImplementation(() => {});
});

const VOICE = randomUUID();
const GLOBAL = randomUUID();
const designed = [
  { id: VOICE, voice_id: "voice_own", scope: "ORG" },
  { id: GLOBAL, voice_id: "voice_global", scope: "GLOBAL" },
];

function ttsOutput(
  options: {
    voices?: unknown;
    settled?: boolean;
    record?: Error;
  } = {},
) {
  const ids = {
    job: randomUUID(),
    org: randomUUID(),
    attempt: randomUUID(),
    token: randomUUID(),
  };
  const fake = createFakePool();
  fake
    .respond(/claim_mock_output/, [
      {
        claim: {
          job_id: ids.job,
          org_id: ids.org,
          attempt_id: ids.attempt,
          pricing_rule_id: randomUUID(),
          pricing_version: 1,
          model: "mock-tts",
          usage: { input_units: "5", output_ms: "1000" },
          provider_micro_usd: "0",
          token: ids.token,
        },
        reserved: "3",
        designed_voices: options.voices ?? null,
      },
    ])
    .respond(/settle_mock_output/, [{ settled: options.settled ?? true }])
    .respond(
      /record_voice_use/,
      options.record ?? [{ used: true, expiry: true }],
    );
  const store = memoryStore();
  const run = () =>
    processMockOutput(
      fake.pool as unknown as Pool,
      async () => store,
      ids.job,
      180,
      ids.attempt,
    );
  return { ids, fake, run };
}

test("TTS: a settled job records each designed voice once, after settlement", async () => {
  const h = ttsOutput({ voices: designed });
  await expect(h.run()).resolves.toBe("completed");
  const records = h.fake.find(/record_voice_use/);
  expect(records.map((c) => c.values)).toEqual([
    [h.ids.org, VOICE],
    [h.ids.org, GLOBAL],
  ]);
  const texts = h.fake.texts();
  expect(texts.findIndex((t) => /record_voice_use/.test(t))).toBeGreaterThan(
    texts.findIndex((t) => /settle_mock_output/.test(t)),
  );
  expect(h.fake.find(/settle_mock_output/)).toHaveLength(1);
});

test("TTS: a built-in voice job records nothing and sends no extra statement", async () => {
  const h = ttsOutput();
  await expect(h.run()).resolves.toBe("completed");
  expect(h.fake.find(/record_voice_use|record_voice_expiry/)).toHaveLength(0);
  expect(h.fake.calls).toHaveLength(3);
});

test("TTS: a job that did not settle records no use", async () => {
  const h = ttsOutput({ voices: designed, settled: false });
  await expect(h.run()).resolves.toBe("skipped");
  expect(h.fake.find(/record_voice_use/)).toHaveLength(0);
});

test("TTS: a recording error is logged and the job still completes once", async () => {
  const h = ttsOutput({
    voices: designed,
    record: new Error("connection reset"),
  });
  await expect(h.run()).resolves.toBe("completed");
  expect(h.fake.find(/settle_mock_output/)).toHaveLength(1);
  expect(h.fake.find(/release_mock_output_claim/)).toHaveLength(1);
  expect(console.log).toHaveBeenCalledWith(
    expect.stringContaining("voice_use_record_failed"),
  );
});

function dialogueOutput(
  options: { voices?: unknown; settled?: boolean; record?: Error } = {},
) {
  const fixture = dialogueFixture();
  const samples = [pcm(5, 1), pcm(7, 2)];
  const segments = samples.map((bytes) => segmentWav(bytes));
  segments.forEach((wav, ordinal) =>
    fixture.store.objects.set(fixture.key(ordinal), wav),
  );
  fixture.finalizeWith(
    segments,
    samples.map((bytes) => bytes.length / 2),
  );
  fixture.fake
    .respond(/settle_dialogue_output/, [{ settled: options.settled ?? true }])
    .respond(/designed_voices/, [
      { org_id: fixture.ids.org, voices: options.voices ?? null },
    ])
    .respond(
      /record_voice_use/,
      options.record ?? [{ used: true, expiry: true }],
    );
  return fixture;
}

test("dialogue: a settled job records every designed speaker voice", async () => {
  const fixture = dialogueOutput({ voices: designed });
  await expect(fixture.run()).resolves.toEqual({ status: "completed" });
  expect(fixture.fake.find(/designed_voices/)[0].values).toEqual([
    fixture.ids.job,
  ]);
  expect(fixture.fake.find(/record_voice_use/).map((c) => c.values)).toEqual([
    [fixture.ids.org, VOICE],
    [fixture.ids.org, GLOBAL],
  ]);
});

test("dialogue: built-in voices only record nothing", async () => {
  const fixture = dialogueOutput();
  await expect(fixture.run()).resolves.toEqual({ status: "completed" });
  expect(fixture.fake.find(/record_voice_use/)).toHaveLength(0);
});

test("dialogue: a stale settlement records no use", async () => {
  const fixture = dialogueOutput({ voices: designed, settled: false });
  await expect(fixture.run()).resolves.toEqual({ status: "stale" });
  expect(fixture.fake.find(/designed_voices|record_voice_use/)).toHaveLength(0);
});

test("dialogue: a recording error leaves the job completed and settled once", async () => {
  const fixture = dialogueOutput({
    voices: designed,
    record: new Error("connection reset"),
  });
  await expect(fixture.run()).resolves.toEqual({ status: "completed" });
  expect(fixture.fake.find(/settle_dialogue_output/)).toHaveLength(1);
  expect(console.log).toHaveBeenCalledWith(
    expect.stringContaining("voice_use_record_failed"),
  );
});
