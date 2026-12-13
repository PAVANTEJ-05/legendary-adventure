/* eslint-disable @typescript-eslint/no-explicit-any -- module mocks */
// handlers/api.handler.ts and voice design: the dispatch option hands kind
// "item" through to dispatchAdmittedJob, and deployedServiceGate refuses new
// voice_design admissions on Lambda while config/voice-design-enabled is off.
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  E_LOCAL,
  JOB,
  ORG,
  setStartupEnv,
} from "../helpers/startup.helpers.js";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.doUnmock("../../../src/modules/jobs/admitted-dispatch.js");
  vi.doUnmock("../../../src/app.js");
  vi.resetModules();
});

async function loadHandler(env: Record<string, string | undefined>) {
  setStartupEnv(env);
  vi.resetModules();
  const dispatchAdmittedJob = vi.fn(async () => "sent");
  vi.doMock("../../../src/modules/jobs/admitted-dispatch.js", () => ({
    dispatchAdmittedJob,
  }));
  const createApp = vi.fn();
  vi.doMock("../../../src/app.js", async (importOriginal) => {
    const real = await importOriginal<typeof import("../../../src/app.js")>();
    createApp.mockImplementation(real.createApp as any);
    return { ...real, createApp };
  });
  const mod = await import("../../../src/handlers/api.handler.js");
  return {
    mod,
    dispatchAdmittedJob,
    options: createApp.mock.calls.at(-1)?.[1],
  };
}

describe("api.handler dispatch", () => {
  it("passes kind item through to dispatchAdmittedJob", async () => {
    const { options, dispatchAdmittedJob } = await loadHandler({
      ...E_LOCAL,
      LOCAL_DISPATCH_ENABLED: "true",
    });
    const pool = {} as any;

    await options.dispatch(pool, ORG, JOB, "item");

    expect(dispatchAdmittedJob).toHaveBeenCalledTimes(1);
    const args = dispatchAdmittedJob.mock.calls[0] as any[];
    expect(args[0]).toBe(pool);
    expect(args[1]).toEqual({ org_id: ORG, job_id: JOB });
    expect(args.at(-1)).toBe("item");
  });

  it("sets no service gate on the local stack", async () => {
    const { options } = await loadHandler(E_LOCAL);
    expect(options.serviceEnabled).toBeUndefined();
  });
});

describe("deployedServiceGate", () => {
  it("is absent off Lambda and on the local stack", async () => {
    const { mod } = await loadHandler(E_LOCAL);
    expect(mod.deployedServiceGate({})).toBeUndefined();
    expect(
      mod.deployedServiceGate({
        AWS_LAMBDA_FUNCTION_NAME: "f",
        LOCAL_PHASE2: "true",
      }),
    ).toBeUndefined();
  });

  it("on Lambda follows the voice design flag for voice_design only", async () => {
    const { mod } = await loadHandler(E_LOCAL);
    const env = { AWS_LAMBDA_FUNCTION_NAME: "film-assets-dev-api" };
    const off = mod.deployedServiceGate(env, async () => false)!;
    const on = mod.deployedServiceGate(env, async () => true)!;
    const broken = mod.deployedServiceGate(env, async () => {
      throw new Error("SSM down");
    })!;
    await expect(off("voice_design")).resolves.toBe(false);
    await expect(on("voice_design")).resolves.toBe(true);
    await expect(broken("voice_design")).resolves.toBe(false);
    // Other services are not gated by this flag.
    await expect(off("tts")).resolves.toBe(true);
  });

  it("on Lambda follows config/sfx-enabled and config/bgm-enabled for sfx and bgm", async () => {
    const { mod } = await loadHandler(E_LOCAL);
    const env = { AWS_LAMBDA_FUNCTION_NAME: "film-assets-dev-api" };
    const audio = vi.fn(async (service: string) => service === "sfx");
    const gate = mod.deployedServiceGate(env, async () => false, audio)!;
    await expect(gate("sfx")).resolves.toBe(true);
    await expect(gate("bgm")).resolves.toBe(false);
    await expect(gate("voice_design")).resolves.toBe(false);
    await expect(gate("tts")).resolves.toBe(true);
    const broken = mod.deployedServiceGate(
      env,
      async () => true,
      async () => {
        throw new Error("SSM down");
      },
    )!;
    await expect(broken("sfx")).resolves.toBe(false);
  });
});
