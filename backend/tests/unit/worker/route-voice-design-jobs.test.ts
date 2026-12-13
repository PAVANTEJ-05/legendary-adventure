/* eslint-disable @typescript-eslint/no-explicit-any -- fake pool and fake modules */
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createWorkerHandler,
  deployedVoiceDesign,
  deployedVoiceProvider,
  localMockVoiceDesign,
  localVoiceProvider,
  voiceDesignItems,
} from "../../../src/handlers/worker.handler.js";
import { sendDeployedGeneration } from "../../../src/integrations/aws/local-generation-queue.js";
import type { VoiceProvider } from "../../../src/integrations/gemini/voices.js";
import type { VoiceDesignWorker } from "../../../src/services/voice-design/worker.js";
import {
  voiceDesignWorker,
  voiceWorkerSettings,
} from "../../../src/services/voice-design/worker.js";
import { createFakePool } from "../helpers/fake-pool.js";
import {
  DLQ_ARN,
  GEN_ARN,
  SCHED,
  record,
  spyConsole,
} from "../helpers/worker.helpers.js";
import { memoryStore } from "../helpers/voice-worker.helpers.js";

// Worker routing: schema 3 (voice_design) jobs go to the voice executor before
// the dialogue and legacy branches; everything else is unchanged.

const JOB = "50000000-0000-4000-8000-000000000501";
const event = (arn: string) => ({
  Records: [
    record(arn, { body: JSON.stringify({ schema_version: 1, job_id: JOB }) }),
  ],
});
const isItem = /billing_details->>'schema_version'='3'/;
const isDialogue = /billing_details->>'schema_version'='2'/;

function voiceWorker(): VoiceDesignWorker & {
  run: ReturnType<typeof vi.fn>;
  deadLetter: ReturnType<typeof vi.fn>;
  maintain: ReturnType<typeof vi.fn>;
} {
  return {
    run: vi.fn(async () => ({ status: "completed" })),
    deadLetter: vi.fn(async () => "SETTLED"),
    maintain: vi.fn(async () => ({ jobs: { sent: 0 }, voices: {} })),
  };
}

function handlerWith(
  fake: ReturnType<typeof createFakePool>,
  voice?: VoiceDesignWorker,
  dialogueRun = vi.fn(async () => ({ status: "dialogue" })),
  tts = vi.fn(async () => ({ kind: "unknown" as const })),
) {
  return {
    dialogueRun,
    tts,
    handler: createWorkerHandler(
      async () => fake.pool as never,
      undefined,
      undefined,
      () => tts,
      { run: dialogueRun, send: vi.fn() },
      voiceDesignItems(voice),
    ),
  };
}

beforeEach(() => {
  for (const [key, value] of Object.entries({
    APP_ENV: "dev",
    PROVIDER_MODE: "mock",
    LIVE_GENERATION_ENABLED: "false",
    LOCAL_MOCK_WORKER_ENABLED: "true",
    LOCAL_DISPATCH_MAINTENANCE: "true",
    SQS_GENERATION_ARN: GEN_ARN,
    SQS_DLQ_ARN: DLQ_ARN,
    AWS_LAMBDA_FUNCTION_NAME: undefined,
    PHASE4_DEV_PREVIEW: undefined,
  }))
    vi.stubEnv(key, value as string);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("generation messages", () => {
  it("send a schema 3 job to the voice executor with the run's deadline", async () => {
    const fake = createFakePool().respond(isItem, [{ "?column?": 1 }]);
    const voice = voiceWorker();
    const { handler, dialogueRun } = handlerWith(fake, voice);
    const before = Date.now();
    await expect(
      handler(event(GEN_ARN), { getRemainingTimeInMillis: () => 100_000 }),
    ).resolves.toEqual({ status: "completed" });
    expect(voice.run).toHaveBeenCalledTimes(1);
    const [, id, deadline] = voice.run.mock.calls[0];
    expect(id).toBe(JOB);
    expect(deadline).toBeGreaterThanOrEqual(before + 90_000);
    expect(deadline).toBeLessThanOrEqual(Date.now() + 90_000);
    expect(dialogueRun).not.toHaveBeenCalled();
    expect(fake.texts()).toHaveLength(1);
  });

  it("use the 150 s Worker timeout without a Lambda context", async () => {
    const fake = createFakePool().respond(isItem, [{ "?column?": 1 }]);
    const voice = voiceWorker();
    const before = Date.now();
    await handlerWith(fake, voice).handler(event(GEN_ARN));
    expect(voice.run.mock.calls[0][2]).toBeGreaterThanOrEqual(before + 140_000);
  });

  it("leave a dialogue job to the dialogue executor", async () => {
    const fake = createFakePool().respond(isDialogue, [{ "?column?": 1 }]);
    const voice = voiceWorker();
    const { handler, dialogueRun } = handlerWith(fake, voice);
    await expect(handler(event(GEN_ARN))).resolves.toEqual({
      status: "dialogue",
    });
    expect(voice.run).not.toHaveBeenCalled();
    expect(dialogueRun).toHaveBeenCalledWith(fake.pool, JOB);
  });

  it("leave TTS and dialogue queries exactly as without voice design, after one lookup", async () => {
    const run = async (voice?: VoiceDesignWorker) => {
      const fake = createFakePool().respond(/status='ACCEPTED'/, [
        { provider: "gemini" },
      ]);
      const { handler, tts } = handlerWith(fake, voice);
      const result = await handler(event(GEN_ARN)).catch((e: Error) => e);
      return { texts: fake.calls.map((c) => [c.text, c.values]), result, tts };
    };
    const without = await run();
    const withVoice = await run(voiceWorker());
    expect(withVoice.texts[0][0]).toMatch(isItem);
    expect(withVoice.texts.slice(1)).toEqual(without.texts);
    expect(withVoice.result).toEqual(without.result);
    expect(withVoice.tts.mock.calls).toEqual(without.tts.mock.calls);
  });
});

describe("dead letters", () => {
  it("resolve a schema 3 job with resolve_item_dead_letter and report the metric", async () => {
    const console = spyConsole();
    const fake = createFakePool().respond(isItem, [{ "?column?": 1 }]);
    const voice = voiceWorker();
    const { handler } = handlerWith(fake, voice);
    await expect(handler(event(DLQ_ARN))).resolves.toEqual({
      status: "SETTLED",
    });
    expect(voice.deadLetter).toHaveBeenCalledWith(fake.pool, JOB);
    expect(fake.find(/resolve_mock_dead_letter|resolve_dialogue/)).toEqual([]);
    expect(console.lines().find((line) => line.JobDeadLettered)).toMatchObject({
      JobDeadLettered: 1,
      DlqHandlerErrors: 0,
    });
  });

  it("leave other jobs on the existing dead-letter paths", async () => {
    spyConsole();
    const fake = createFakePool().respond(/resolve_mock_dead_letter/, [
      { disposition: "REFUNDED" },
    ]);
    const voice = voiceWorker();
    await expect(
      handlerWith(fake, voice).handler(event(DLQ_ARN)),
    ).resolves.toEqual({ status: "REFUNDED" });
    expect(voice.deadLetter).not.toHaveBeenCalled();
    expect(fake.texts().slice(1)).toEqual([
      "SELECT 1 FROM jobs WHERE id=$1 AND billing_details->>'schema_version'='2' AND billing_details->>'provider'='gemini'",
      "SELECT resolve_mock_dead_letter($1) AS disposition",
    ]);
  });

  it("count a failed voice resolution as a handler error", async () => {
    const console = spyConsole();
    const fake = createFakePool().respond(isItem, [{ "?column?": 1 }]);
    const voice = voiceWorker();
    voice.deadLetter.mockRejectedValueOnce(new Error("db"));
    await expect(
      handlerWith(fake, voice).handler(event(DLQ_ARN)),
    ).rejects.toThrow("Local dead-letter resolution failed");
    expect(console.lines().find((line) => line.JobDeadLettered)).toMatchObject({
      DlqHandlerErrors: 1,
    });
  });
});

describe("maintenance", () => {
  it.each([
    { flag: "true", recoveryOnly: false },
    { flag: "false", recoveryOnly: true },
    { flag: "unreadable", recoveryOnly: true },
  ])(
    "uses the deployed sender with legacy off and Voice Design $flag",
    async ({ flag, recoveryOnly }) => {
      spyConsole();
      vi.stubEnv("APP_ENV", "prod");
      vi.stubEnv("AWS_LAMBDA_FUNCTION_NAME", "film-assets-prod-worker");
      vi.stubEnv("SSM_PARAMETER_PREFIX", "/film-assets/prod");
      vi.stubEnv("PRODUCTION_AUDIO", "true");
      vi.stubEnv("LOCAL_PHASE2", undefined);
      const read = vi
        .spyOn(SSMClient.prototype, "send")
        .mockImplementation(async (command) => {
          if (!(command instanceof GetParameterCommand))
            throw new Error("Unexpected SSM operation");
          if (
            command.input.Name ===
            "/film-assets/prod/config/voice-design-enabled"
          ) {
            if (flag === "unreadable") throw new Error("SSM unavailable");
            return { Parameter: { Value: flag } };
          }
          return { Parameter: { Value: "false" } };
        });
      const fake = createFakePool();
      const voice = voiceWorker();
      await expect(
        handlerWith(fake, voice).handler({ ...SCHED, environment: "prod" }),
      ).resolves.toMatchObject({ status: "dispatch_maintenance" });
      expect(voice.maintain).toHaveBeenCalledExactlyOnceWith(
        fake.pool,
        expect.objectContaining({ send: sendDeployedGeneration, recoveryOnly }),
      );
      expect(
        read.mock.calls.map(
          ([command]) => (command as GetParameterCommand).input.Name,
        ),
      ).toEqual([
        "/film-assets/prod/config/live-generation-enabled",
        "/film-assets/prod/config/gemini-dialogue-enabled",
        "/film-assets/prod/config/voice-design-enabled",
      ]);
    },
  );

  it("runs voice maintenance with a bounded deadline and reports it", async () => {
    const console = spyConsole();
    const fake = createFakePool();
    const voice = voiceWorker();
    const before = Date.now();
    const result = (await handlerWith(fake, voice).handler(SCHED)) as Record<
      string,
      unknown
    >;
    expect(result.voice).toEqual({ jobs: { sent: 0 }, voices: {} });
    const [pool, options] = voice.maintain.mock.calls[0];
    expect(pool).toBe(fake.pool);
    // LOCAL_DISPATCH_ENABLED is off: recovery only, no sender.
    expect(options.send).toBeUndefined();
    expect(options.deadline).toBeLessThanOrEqual(Date.now() + 60_000);
    expect(options.deadline).toBeGreaterThanOrEqual(before);
    expect(
      console.lines().find((line) => line.event === "dispatch_maintenance"),
    ).toMatchObject({ voice: { jobs: { sent: 0 } } });
  });

  it("reports a failed voice maintenance without failing the run", async () => {
    spyConsole();
    const voice = voiceWorker();
    voice.maintain.mockRejectedValueOnce(new Error("db"));
    const result = (await handlerWith(createFakePool(), voice).handler(
      SCHED,
    )) as Record<string, unknown>;
    expect(result.status).toBe("dispatch_maintenance");
    expect(result.voice).toEqual({ error: true });
  });

  it("adds nothing without voice design", async () => {
    spyConsole();
    const result = (await handlerWith(createFakePool()).handler(
      SCHED,
    )) as Record<string, unknown>;
    expect(result).not.toHaveProperty("voice");
  });
});

describe("environment switches", () => {
  const local: NodeJS.ProcessEnv = {
    APP_ENV: "dev",
    PROVIDER_MODE: "mock",
    LIVE_GENERATION_ENABLED: "false",
    LOCAL_VOICE_DESIGN_WORKER_ENABLED: "true",
  };

  it("builds the local voice worker only with every local switch", () => {
    expect(localMockVoiceDesign({ ...local })).toBeDefined();
    for (const change of [
      { AWS_LAMBDA_FUNCTION_NAME: "worker" },
      { APP_ENV: "prod" },
      { PROVIDER_MODE: "gemini" },
      { LIVE_GENERATION_ENABLED: "true" },
      { LOCAL_VOICE_DESIGN_WORKER_ENABLED: undefined },
      { LOCAL_VOICE_DESIGN_WORKER_ENABLED: "1" },
    ])
      expect(localMockVoiceDesign({ ...local, ...change })).toBeUndefined();
  });

  it("builds the deployed voice worker only with VOICE_DESIGN_WORKER_ENABLED=true", () => {
    expect(deployedVoiceDesign({})).toBeUndefined();
    expect(
      deployedVoiceDesign({ VOICE_DESIGN_WORKER_ENABLED: "TRUE" }),
    ).toBeUndefined();
    expect(
      deployedVoiceDesign({ VOICE_DESIGN_WORKER_ENABLED: "true" }),
    ).toBeDefined();
  });

  it("uses the mock locally unless Gemini is opted into with a key", async () => {
    const gemini = { tag: "gemini" } as unknown as VoiceProvider;
    const factory = vi.fn(() => gemini);
    const mock = await localVoiceProvider({}, factory)("gemini", "design");
    expect(mock).toBeDefined();
    expect(mock).not.toBe(gemini);
    expect(
      await localVoiceProvider({ GEMINI_API_KEY: "k" }, factory)(
        "gemini",
        "design",
      ),
    ).toBe(mock);
    const opted = localVoiceProvider(
      { GEMINI_API_KEY: "k", LOCAL_VOICE_DESIGN_PROVIDER: "gemini" },
      factory,
    );
    expect(await opted("gemini", "design")).toBe(gemini);
    expect(await opted("mock", "design")).toBe(mock);
    expect(factory).toHaveBeenCalledExactlyOnceWith("k");
  });

  it("gates deployed designs on the flag and the key; maintenance needs only the key", async () => {
    const gemini = { tag: "gemini" } as unknown as VoiceProvider;
    const factory = vi.fn(() => gemini);
    const read = vi.fn(async () => "secret-key");
    const off = deployedVoiceProvider(read as any, async () => false, factory);
    expect(await off("gemini", "design")).toBeUndefined();
    expect(await off("gemini", "maintain")).toBe(gemini);
    expect(read).toHaveBeenCalledWith("secrets/gemini-api-key");
    const on = deployedVoiceProvider(read as any, async () => true, factory);
    expect(await on("gemini", "design")).toBe(gemini);
    const failing = deployedVoiceProvider(
      read as any,
      async () => {
        throw new Error("ssm");
      },
      factory,
    );
    expect(await failing("gemini", "design")).toBeUndefined();
    const keyless = deployedVoiceProvider(
      vi.fn(async () => " ") as any,
      async () => true,
      factory,
    );
    expect(await keyless("gemini", "maintain")).toBeUndefined();
    expect(await on("other", "maintain")).toBeUndefined();
    expect(await on("mock", "design")).toBeDefined();
  });
});

describe("voiceWorkerSettings", () => {
  it("has safe defaults", () => {
    expect(voiceWorkerSettings({})).toEqual({
      leaseSeconds: 180,
      reconciliationMinutes: 15,
      cooldownSeconds: 60,
      ceilingMicroUsd: 1_000_000n,
      batch: 5,
      keepAliveLeaseSeconds: 120,
    });
  });

  it("reads overrides and refuses malformed values", () => {
    expect(
      voiceWorkerSettings({
        VOICE_DESIGN_MAX_MICRO_USD: "150000",
        VOICE_MAINTENANCE_BATCH: "10",
        VOICE_KEEPALIVE_LEASE_SECONDS: "60",
      }),
    ).toMatchObject({
      ceilingMicroUsd: 150_000n,
      batch: 10,
      keepAliveLeaseSeconds: 60,
    });
    for (const env of [
      { VOICE_DESIGN_MAX_MICRO_USD: "0" },
      { VOICE_DESIGN_MAX_MICRO_USD: "10000000000000000000" },
      { VOICE_MAINTENANCE_BATCH: "26" },
      { VOICE_KEEPALIVE_LEASE_SECONDS: "29" },
    ])
      expect(() => voiceWorkerSettings(env)).toThrow(
        "Invalid voice design configuration",
      );
  });
});

describe("voiceDesignWorker.run", () => {
  const settings = () => voiceWorkerSettings({});

  it("opens the provider for a design or a reconciliation", async () => {
    const openProvider = vi.fn(async () => undefined);
    const worker = voiceDesignWorker({
      openProvider,
      openStore: async () => memoryStore(),
      settings,
    });
    const accepted = createFakePool().respond(/SELECT status, billing/, [
      { status: "ACCEPTED", provider: "gemini" },
    ]);
    await expect(worker.run(accepted.pool as any, JOB)).resolves.toEqual({
      status: "provider_disabled",
    });
    const reconciling = createFakePool().respond(/SELECT status, billing/, [
      { status: "RECONCILING", provider: "gemini" },
    ]);
    await worker.run(reconciling.pool as any, JOB);
    expect(openProvider.mock.calls).toEqual([
      ["gemini", "design"],
      ["gemini", "maintain"],
    ]);
    // Without a provider the job is left alone.
    expect(accepted.find(/begin_item_job/)).toEqual([]);
  });

  it("skips a job that is missing or past processing", async () => {
    const openProvider = vi.fn();
    const worker = voiceDesignWorker({
      openProvider,
      openStore: async () => memoryStore(),
      settings,
    });
    const fake = createFakePool().respond(/SELECT status, billing/, [
      { status: "PROCESSING", provider: "gemini" },
    ]);
    await expect(worker.run(fake.pool as any, JOB)).resolves.toEqual({
      status: "skipped",
    });
    await expect(
      worker.run(createFakePool().pool as any, JOB),
    ).resolves.toEqual({ status: "skipped" });
    expect(openProvider).not.toHaveBeenCalled();
  });

  it("resolves dead letters and runs maintenance with keep-alives only when sending", async () => {
    const worker = voiceDesignWorker({
      openProvider: vi.fn(async () => undefined),
      openStore: async () => memoryStore(),
      settings,
      now: () => 0,
    });
    const fake = createFakePool().respond(/resolve_item_dead_letter/, [
      { disposition: "REFUNDED" },
    ]);
    await expect(worker.deadLetter(fake.pool as any, JOB)).resolves.toBe(
      "REFUNDED",
    );
    const deadline = Date.now() + 60_000;
    const paused = (await worker.maintain(fake.pool as any, {
      deadline,
    })) as any;
    expect(paused.voices.keepalive).toBeUndefined();
    expect(paused.jobs).toMatchObject({ sent: 0, failed: 0 });
    const sending = (await worker.maintain(fake.pool as any, {
      send: vi.fn(),
      recoveryOnly: true,
      deadline,
    })) as any;
    expect(sending.voices.keepalive).toEqual({ kept: 0, failed: 0 });
    expect(fake.find(/NOT \$2::boolean/)[0].values).toEqual([5, true]);
  });
});
