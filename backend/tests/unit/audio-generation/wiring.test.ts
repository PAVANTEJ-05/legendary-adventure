/* eslint-disable @typescript-eslint/no-explicit-any -- fakes */
// SFX and Music wiring: item jobs are routed by service, the Worker's audio
// settings, the local and deployed provider choice, and the deployed API gate.
import { describe, expect, it, vi } from "vitest";
import {
  deployedAudioGeneration,
  deployedAudioProvider,
  localAudioGeneration,
  localAudioProvider,
  voiceDesignItems,
} from "../../../src/handlers/worker.handler.js";
import { deployedAudioServiceEnabled } from "../../../src/integrations/aws/runtime-settings.js";
import {
  audioTiming,
  audioWorkerSettings,
} from "../../../src/services/audio-generation/worker.js";
import {
  itemWorkers,
  type ItemWorker,
} from "../../../src/services/item-worker.js";

const JOB = "50000000-0000-4000-8000-000000000601";
const pool = (service: string | undefined) =>
  ({
    query: vi.fn(async () => ({
      rows: service ? [{ service }] : [],
      rowCount: service ? 1 : 0,
    })),
  }) as any;
const worker = (services: string[], name: string): ItemWorker => ({
  services,
  run: vi.fn(async () => ({ status: name })),
  deadLetter: vi.fn(async () => name),
  maintain: vi.fn(async () => ({ by: name })),
});
const local = {
  APP_ENV: "dev",
  PROVIDER_MODE: "mock",
  LIVE_GENERATION_ENABLED: "false",
};

describe("itemWorkers", () => {
  it("is undefined when no worker is on", () => {
    expect(itemWorkers(undefined, undefined)).toBeUndefined();
  });

  it("routes each job to the worker of its service, even with one worker", async () => {
    const voice = worker(["voice_design"], "voice");
    const audio = worker(["sfx", "bgm"], "audio");
    const both = itemWorkers(voice, audio)!;
    expect(both.services).toEqual(["voice_design", "sfx", "bgm"]);
    await expect(both.run(pool("bgm"), JOB)).resolves.toEqual({
      status: "audio",
    });
    await expect(both.run(pool("voice_design"), JOB, 9)).resolves.toEqual({
      status: "voice",
    });
    expect(voice.run).toHaveBeenCalledWith(expect.anything(), JOB, 9);
    await expect(both.run(pool("dubbing"), JOB)).resolves.toEqual({
      status: "skipped",
    });
    await expect(both.deadLetter(pool("sfx"), JOB)).resolves.toBe("audio");

    // Voice design alone never runs an sfx job.
    const alone = itemWorkers(voice)!;
    await expect(alone.run(pool("sfx"), JOB)).resolves.toEqual({
      status: "skipped",
    });
  });

  it("repairs item jobs once, through the first worker", async () => {
    const voice = worker(["voice_design"], "voice");
    const audio = worker(["sfx"], "audio");
    const options = { deadline: 1 };
    await expect(
      itemWorkers(voice, audio)!.maintain(pool(undefined), options),
    ).resolves.toEqual({ by: "voice" });
    expect(audio.maintain).not.toHaveBeenCalled();
    await expect(
      itemWorkers(undefined, audio)!.maintain(pool(undefined), options),
    ).resolves.toEqual({ by: "audio" });
  });

  it("wraps voice design as the voice_design item worker", () => {
    expect(voiceDesignItems(undefined)).toBeUndefined();
    const wrapped = voiceDesignItems({
      run: vi.fn(),
      deadLetter: vi.fn(),
      maintain: vi.fn(),
    } as any)!;
    expect(wrapped.services).toEqual(["voice_design"]);
  });
});

describe("audioWorkerSettings", () => {
  it("defaults to a 110 s call, 24 kHz mono and a 1 000 000 micro-USD ceiling", () => {
    expect(audioWorkerSettings({})).toMatchObject({
      timeoutMs: 110_000,
      callReserveMs: 125_000,
      musicTimeoutMs: 180_000,
      musicCallReserveMs: 195_000,
      leaseSeconds: 300,
      sampleRate: 24_000,
      channels: 1,
      ceilingMicroUsd: 1_000_000n,
      batch: 5,
    });
    expect(
      audioWorkerSettings({
        OPENROUTER_AUDIO_TIMEOUT_MS: "90000",
        OPENROUTER_PCM_SAMPLE_RATE: "48000",
        OPENROUTER_PCM_CHANNELS: "2",
      }),
    ).toMatchObject({ timeoutMs: 90_000, sampleRate: 48_000, channels: 2 });
  });

  it("refuses a timeout the 150 s Worker cannot hold, or a bad layout", () => {
    for (const env of [
      { OPENROUTER_AUDIO_TIMEOUT_MS: "130000" },
      { OPENROUTER_AUDIO_TIMEOUT_MS: "x" },
      { OPENROUTER_PCM_CHANNELS: "3" },
      { OPENROUTER_PCM_SAMPLE_RATE: "4000" },
      { AUDIO_GENERATION_MAX_MICRO_USD: "0" },
      { OPENROUTER_MUSIC_TIMEOUT_MS: "4999" },
      // Longer, and no run of the 240 s Worker could start a Music call.
      { OPENROUTER_MUSIC_TIMEOUT_MS: "200001" },
      // Shorter than the 240 s Worker run: recovery could take a running job.
      { AUDIO_LEASE_SECONDS: "240" },
    ])
      expect(() => audioWorkerSettings(env), JSON.stringify(env)).toThrow();
  });

  it("takes the longest Music call and the shortest lease that still fit the 240 s Worker", () => {
    const edge = audioWorkerSettings({
      AUDIO_LEASE_SECONDS: "241",
      OPENROUTER_MUSIC_TIMEOUT_MS: "200000",
    });
    expect(edge.leaseSeconds).toBe(241);
    expect(edge.musicTimeoutMs).toBe(200_000);
    // The lease must also end inside the reconciliation window.
    expect(() =>
      audioWorkerSettings({ TTS_RECONCILIATION_MINUTES: "4" }),
    ).toThrow("The audio lease must end within the reconciliation window");
  });

  it("gives Music its own call timeout and run reserve; Sound effects keep 110 s", () => {
    const settings = audioWorkerSettings({
      OPENROUTER_MUSIC_TIMEOUT_MS: "200000",
    });
    expect(audioTiming(settings, "bgm")).toEqual({
      timeoutMs: 200_000,
      callReserveMs: 215_000,
    });
    expect(audioTiming(settings, "sfx")).toEqual({
      timeoutMs: 110_000,
      callReserveMs: 125_000,
    });
  });
});

describe("item worker run windows", () => {
  it("caps voice design's run at its old 140 s window; audio runs to the Worker's deadline", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    try {
      const voice = { ...worker(["voice_design"], "voice"), maxRunMs: 140_000 };
      const audio = worker(["sfx", "bgm"], "audio");
      const both = itemWorkers(voice, audio)!;
      const workerDeadline = 1_000_000 + 230_000;
      await both.run(pool("voice_design"), JOB, workerDeadline);
      expect(voice.run).toHaveBeenCalledWith(
        expect.anything(),
        JOB,
        1_000_000 + 140_000,
      );
      await both.run(pool("bgm"), JOB, workerDeadline);
      expect(audio.run).toHaveBeenCalledWith(
        expect.anything(),
        JOB,
        workerDeadline,
      );
      // A sooner Worker deadline still wins over the cap.
      await both.run(pool("voice_design"), JOB, 1_000_000 + 60_000);
      expect(voice.run).toHaveBeenLastCalledWith(
        expect.anything(),
        JOB,
        1_000_000 + 60_000,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("voice design's item worker carries the 140 s cap", async () => {
    const { voiceDesignRunMs } = await import(
      "../../../src/handlers/worker.handler.js"
    );
    expect(voiceDesignRunMs).toBe(140_000);
    const wrapped = voiceDesignItems({
      run: vi.fn(),
      deadLetter: vi.fn(),
      maintain: vi.fn(),
    } as any)!;
    expect(wrapped.maxRunMs).toBe(140_000);
  });
});

describe("local audio generation", () => {
  it("is on only in the local mock stack with a service opted in", () => {
    expect(localAudioGeneration(local)).toBeUndefined();
    expect(
      localAudioGeneration({ ...local, LOCAL_SFX_WORKER_ENABLED: "true" })
        ?.services,
    ).toEqual(["sfx"]);
    expect(
      localAudioGeneration({
        ...local,
        LOCAL_SFX_WORKER_ENABLED: "true",
        LOCAL_BGM_WORKER_ENABLED: "true",
      })?.services,
    ).toEqual(["sfx", "bgm"]);
    expect(
      localAudioGeneration({
        ...local,
        LOCAL_BGM_WORKER_ENABLED: "true",
        AWS_LAMBDA_FUNCTION_NAME: "f",
      }),
    ).toBeUndefined();
    expect(
      localAudioGeneration({
        ...local,
        LOCAL_BGM_WORKER_ENABLED: "true",
        LIVE_GENERATION_ENABLED: "true",
      }),
    ).toBeUndefined();
  });

  it("uses the mock unless OpenRouter is opted into with a key", async () => {
    const settings = audioWorkerSettings({});
    const real = vi.fn(() => ({ generate: vi.fn(), lookupCost: vi.fn() }));
    const mock = await localAudioProvider({}, real)("sfx", settings);
    expect(real).not.toHaveBeenCalled();
    const generated = await mock!.generate({ model: "m", prompt: "p" });
    expect(generated).toMatchObject({ kind: "generated" });
    await localAudioProvider({ LOCAL_AUDIO_PROVIDER: "openrouter" }, real)(
      "sfx",
      settings,
    );
    expect(real).not.toHaveBeenCalled();
    await localAudioProvider(
      { LOCAL_AUDIO_PROVIDER: "openrouter", OPENROUTER_API_KEY: " k " },
      real,
    )("bgm", settings);
    // Music gets its own, longer call timeout; Sound effects keep 110 s.
    expect(real).toHaveBeenCalledWith("k", 180_000);
    await localAudioProvider(
      { LOCAL_AUDIO_PROVIDER: "openrouter", OPENROUTER_API_KEY: " k " },
      real,
    )("sfx", settings);
    expect(real).toHaveBeenLastCalledWith("k", 110_000);
  });
});

describe("deployed audio generation", () => {
  it("runs the services its environment turns on", () => {
    expect(deployedAudioGeneration({})).toBeUndefined();
    expect(
      deployedAudioGeneration({ BGM_WORKER_ENABLED: "true" })?.services,
    ).toEqual(["bgm"]);
  });

  it("opens OpenRouter for a new call only with the flag on and a key", async () => {
    const settings = audioWorkerSettings({});
    const open = vi.fn(() => ({ generate: vi.fn(), lookupCost: vi.fn() }));
    const read = vi.fn(async (path: string) =>
      path === "secrets/openrouter-api-key" ? "key-1\n" : undefined,
    );
    const off = deployedAudioProvider(read as any, async () => false, open);
    await expect(off("sfx", settings)).resolves.toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    const broken = deployedAudioProvider(
      read as any,
      async () => {
        throw new Error("SSM down");
      },
      open,
    );
    await expect(broken("sfx", settings)).resolves.toBeUndefined();
    const on = deployedAudioProvider(read as any, async () => true, open);
    await expect(on("bgm", settings)).resolves.toBeDefined();
    expect(open).toHaveBeenCalledWith("key-1", 180_000, {
      sampleRate: 24_000,
      channels: 1,
    });
    await expect(on("sfx", settings)).resolves.toBeDefined();
    expect(open).toHaveBeenLastCalledWith("key-1", 110_000, {
      sampleRate: 24_000,
      channels: 1,
    });
    const keyless = deployedAudioProvider(
      (async () => "  ") as any,
      async () => true,
      open,
    );
    await expect(keyless("sfx", settings)).resolves.toBeUndefined();
  });

  it("reads each service's own flag", async () => {
    const read = vi.fn(async (path: string) =>
      path === "config/sfx-enabled" ? "true" : "false",
    );
    await expect(deployedAudioServiceEnabled("sfx", read as any)).resolves.toBe(
      true,
    );
    await expect(deployedAudioServiceEnabled("bgm", read as any)).resolves.toBe(
      false,
    );
  });
});
