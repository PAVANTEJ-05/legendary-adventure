import { parseEnv } from "node:util";

/** Reads GEMINI_API_KEY from the text of backend/.env without echoing it. */
export function geminiKeyFrom(text: string | undefined) {
  if (text === undefined)
    throw new Error(
      "backend/.env with GEMINI_API_KEY is required for --gemini",
    );
  const key = parseEnv(text).GEMINI_API_KEY;
  if (!key) throw new Error("Gemini key is unavailable");
  return key;
}

/** Real Gemini only with --gemini or LOCAL_DIALOGUE_PROVIDER=gemini. */
export function workerProvider(
  argv: readonly string[],
  env: Record<string, string | undefined>,
) {
  return argv.includes("--gemini") || env.LOCAL_DIALOGUE_PROVIDER === "gemini"
    ? "gemini"
    : "mock";
}

/** The switches the long-running local Worker always sets. */
export function workerEnvironment(provider: "gemini" | "mock") {
  return {
    LOCAL_DIALOGUE_PROVIDER: provider,
    LOCAL_DIALOGUE_WORKER_ENABLED: "true",
    LOCAL_MOCK_WORKER_ENABLED: "true",
    LOCAL_DISPATCH_ENABLED: "true",
    LOCAL_DISPATCH_MAINTENANCE: "true",
  };
}

/**
 * Voice design in the long-running local Worker: off unless
 * LOCAL_VOICE_DESIGN_WORKER_ENABLED=true, and the network-free mock voice
 * provider unless LOCAL_VOICE_DESIGN_PROVIDER=gemini (which also needs
 * GEMINI_API_KEY in backend/.env).
 */
export function voiceDesignEnvironment(
  env: Record<string, string | undefined>,
) {
  const enabled = env.LOCAL_VOICE_DESIGN_WORKER_ENABLED === "true";
  return {
    LOCAL_VOICE_DESIGN_WORKER_ENABLED: enabled ? "true" : "false",
    LOCAL_VOICE_DESIGN_PROVIDER:
      enabled && env.LOCAL_VOICE_DESIGN_PROVIDER === "gemini"
        ? "gemini"
        : "mock",
  } as const;
}

/**
 * Sound effects and Music in the long-running local Worker: each is off
 * unless LOCAL_SFX_WORKER_ENABLED / LOCAL_BGM_WORKER_ENABLED=true, and the
 * network-free mock audio provider unless LOCAL_AUDIO_PROVIDER=openrouter
 * (which also needs OPENROUTER_API_KEY in backend/.env).
 */
export function audioEnvironment(env: Record<string, string | undefined>) {
  const sfx = env.LOCAL_SFX_WORKER_ENABLED === "true";
  const bgm = env.LOCAL_BGM_WORKER_ENABLED === "true";
  return {
    LOCAL_SFX_WORKER_ENABLED: sfx ? "true" : "false",
    LOCAL_BGM_WORKER_ENABLED: bgm ? "true" : "false",
    LOCAL_AUDIO_PROVIDER:
      (sfx || bgm) && env.LOCAL_AUDIO_PROVIDER === "openrouter"
        ? "openrouter"
        : "mock",
  } as const;
}

/** Reads OPENROUTER_API_KEY from the text of backend/.env without echoing it. */
export function openRouterKeyFrom(text: string | undefined) {
  if (text === undefined)
    throw new Error(
      "backend/.env with OPENROUTER_API_KEY is required for LOCAL_AUDIO_PROVIDER=openrouter",
    );
  const key = parseEnv(text).OPENROUTER_API_KEY?.trim();
  if (!key) throw new Error("OpenRouter key is unavailable");
  return key;
}

export type WorkerLoopSteps = {
  tick: () => Promise<unknown>;
  pollMain: () => Promise<boolean>;
  pollDeadLetters: () => Promise<boolean>;
  stopped: () => boolean;
  wait: (ms: number) => Promise<unknown>;
  log: (entry: object) => void;
  now?: () => number;
  tickEveryMs?: number;
  idleMs?: number;
};

/**
 * Drains the generation queue and its DLQ and runs maintenance on a timer
 * until stopped. A failed step is logged with fixed text only, because errors
 * can carry provider or queue details, and the loop carries on: the queue
 * redelivers the message and maintenance repairs the job.
 */
export async function runWorkerLoop({
  tick,
  pollMain,
  pollDeadLetters,
  stopped,
  wait,
  log,
  now = Date.now,
  tickEveryMs = 30_000,
  idleMs = 1_000,
}: WorkerLoopSteps) {
  const attempt = async (step: string, run: () => Promise<unknown>) => {
    try {
      return await run();
    } catch {
      log({ event: "local_worker_error", step });
      return false;
    }
  };
  let nextTick = 0;
  let handled = 0;
  while (!stopped()) {
    if (now() >= nextTick) {
      await attempt("maintenance", tick);
      nextTick = now() + tickEveryMs;
    }
    const busy = (await attempt("generation", pollMain)) === true;
    const dead = (await attempt("dead_letter", pollDeadLetters)) === true;
    handled += Number(busy) + Number(dead);
    if (!busy && !dead && !stopped()) await wait(idleMs);
  }
  return handled;
}
