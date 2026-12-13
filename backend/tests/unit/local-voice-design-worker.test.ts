// Local voice design opt-ins: LOCAL_VOICE_DESIGN_WORKER_ENABLED and
// LOCAL_VOICE_DESIGN_PROVIDER reach the local Worker from scripts/local, off
// and mock by default, and the long-running Worker normalizes them.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  audioEnvironment,
  openRouterKeyFrom,
  voiceDesignEnvironment,
} from "../../local/worker-loop.mts";
import { localMockVoiceDesign } from "../../src/handlers/worker.handler.js";

const script = fileURLToPath(
  new URL("../../../scripts/local", import.meta.url),
);

/**
 * Runs scripts/local's run() with a fake `node` first on PATH that prints the
 * voice design variables it was given.
 */
function runEnvironment(env: Record<string, string>) {
  const text = readFileSync(script, "utf8");
  const start = text.indexOf("run() {");
  const end = text.indexOf("\n}\n", start) + 2;
  expect(start).toBeGreaterThan(0);
  const bin = mkdtempSync(join(tmpdir(), "local-run-"));
  const node = join(bin, "node");
  writeFileSync(
    node,
    '#!/bin/sh\necho "enabled=$LOCAL_VOICE_DESIGN_WORKER_ENABLED provider=$LOCAL_VOICE_DESIGN_PROVIDER"\n',
  );
  chmodSync(node, 0o755);
  const result = spawnSync(
    "bash",
    [
      "--noprofile",
      "--norc",
      "-c",
      `set -euo pipefail; state=/nonexistent; ${text.slice(start, end)}
       run worker`,
    ],
    {
      encoding: "utf8",
      env: {
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        BASH_ENV: "/dev/null",
        ...env,
      },
    },
  );
  expect(result.status).toBe(0);
  return result.stdout.trim();
}

describe("scripts/local voice design flags", () => {
  it("passes voice design off and mock by default", () => {
    expect(runEnvironment({})).toBe("enabled=false provider=mock");
  });

  it("passes the developer's opt-in through", () => {
    expect(
      runEnvironment({
        LOCAL_VOICE_DESIGN_WORKER_ENABLED: "true",
        LOCAL_VOICE_DESIGN_PROVIDER: "gemini",
      }),
    ).toBe("enabled=true provider=gemini");
  });
});

describe("voiceDesignEnvironment (long-running local Worker)", () => {
  it("is off and mock unless opted in", () => {
    expect(voiceDesignEnvironment({})).toEqual({
      LOCAL_VOICE_DESIGN_WORKER_ENABLED: "false",
      LOCAL_VOICE_DESIGN_PROVIDER: "mock",
    });
    for (const value of ["TRUE", "1", "yes", ""])
      expect(
        voiceDesignEnvironment({ LOCAL_VOICE_DESIGN_WORKER_ENABLED: value })
          .LOCAL_VOICE_DESIGN_WORKER_ENABLED,
        value,
      ).toBe("false");
  });

  it("uses Gemini only when enabled and asked for", () => {
    expect(
      voiceDesignEnvironment({
        LOCAL_VOICE_DESIGN_WORKER_ENABLED: "true",
        LOCAL_VOICE_DESIGN_PROVIDER: "gemini",
      }),
    ).toEqual({
      LOCAL_VOICE_DESIGN_WORKER_ENABLED: "true",
      LOCAL_VOICE_DESIGN_PROVIDER: "gemini",
    });
    expect(
      voiceDesignEnvironment({ LOCAL_VOICE_DESIGN_PROVIDER: "gemini" })
        .LOCAL_VOICE_DESIGN_PROVIDER,
    ).toBe("mock");
    expect(
      voiceDesignEnvironment({
        LOCAL_VOICE_DESIGN_WORKER_ENABLED: "true",
        LOCAL_VOICE_DESIGN_PROVIDER: "openai",
      }).LOCAL_VOICE_DESIGN_PROVIDER,
    ).toBe("mock");
  });

  it("is what the local mock Worker reads to route voice design jobs", () => {
    const base = {
      APP_ENV: "dev",
      PROVIDER_MODE: "mock",
      LIVE_GENERATION_ENABLED: "false",
    };
    expect(
      localMockVoiceDesign({ ...base, ...voiceDesignEnvironment({}) }),
    ).toBeUndefined();
    expect(
      localMockVoiceDesign({
        ...base,
        ...voiceDesignEnvironment({
          LOCAL_VOICE_DESIGN_WORKER_ENABLED: "true",
        }),
      }),
    ).toBeDefined();
  });
});

describe("audioEnvironment (long-running local Worker)", () => {
  it("is off and mock unless a service is opted in", () => {
    expect(audioEnvironment({})).toEqual({
      LOCAL_SFX_WORKER_ENABLED: "false",
      LOCAL_BGM_WORKER_ENABLED: "false",
      LOCAL_AUDIO_PROVIDER: "mock",
    });
    // OpenRouter alone, with no service on, stays the mock.
    expect(
      audioEnvironment({ LOCAL_AUDIO_PROVIDER: "openrouter" })
        .LOCAL_AUDIO_PROVIDER,
    ).toBe("mock");
    expect(
      audioEnvironment({
        LOCAL_SFX_WORKER_ENABLED: "TRUE",
        LOCAL_AUDIO_PROVIDER: "openrouter",
      }),
    ).toEqual({
      LOCAL_SFX_WORKER_ENABLED: "false",
      LOCAL_BGM_WORKER_ENABLED: "false",
      LOCAL_AUDIO_PROVIDER: "mock",
    });
  });

  it("uses OpenRouter only when asked and a service is on", () => {
    expect(
      audioEnvironment({
        LOCAL_BGM_WORKER_ENABLED: "true",
        LOCAL_AUDIO_PROVIDER: "openrouter",
      }),
    ).toEqual({
      LOCAL_SFX_WORKER_ENABLED: "false",
      LOCAL_BGM_WORKER_ENABLED: "true",
      LOCAL_AUDIO_PROVIDER: "openrouter",
    });
    expect(
      audioEnvironment({
        LOCAL_SFX_WORKER_ENABLED: "true",
        LOCAL_AUDIO_PROVIDER: "gemini",
      }).LOCAL_AUDIO_PROVIDER,
    ).toBe("mock");
  });
});

describe("openRouterKeyFrom", () => {
  it("reads the key from backend/.env text and refuses a missing one", () => {
    expect(openRouterKeyFrom("A=1\nOPENROUTER_API_KEY= k-1 \n")).toBe("k-1");
    expect(() => openRouterKeyFrom(undefined)).toThrow(/backend\/.env/);
    expect(() => openRouterKeyFrom("OPENROUTER_API_KEY=\n")).toThrow(
      "OpenRouter key is unavailable",
    );
  });
});
