import { describe, expect, it, vi } from "vitest";
import {
  executeVoiceDesignJob,
  oneYearAfter,
  providerExpiry,
  voiceCallDisplayName,
  voiceCallRef,
} from "../../../src/services/voice-design/execute.js";
import {
  PRICE,
  SETTINGS,
  T0,
  itemJobPool,
  memoryStore,
  scriptedProvider,
  valuesOf,
} from "../helpers/voice-worker.helpers.js";

// Executor: begin_item_job, one call per variant (in parallel), settle_item_job.

function run(
  job: ReturnType<typeof itemJobPool>,
  provider = scriptedProvider(),
  extra: { deadline?: number; now?: () => number } = {},
) {
  const store = memoryStore();
  const log = vi.fn();
  const result = executeVoiceDesignJob(job.pool, job.ids.job, {
    provider,
    store,
    settings: SETTINGS,
    now: extra.now ?? (() => T0),
    log,
    ...(extra.deadline === undefined ? {} : { deadline: extra.deadline }),
  });
  return { result, store, log, provider };
}

const events = (log: ReturnType<typeof vi.fn>) =>
  log.mock.calls.map(([event]) => event as Record<string, unknown>);

/** Wraps design so each call stays in flight for a moment; counts the overlap. */
function trackInFlight(provider: ReturnType<typeof scriptedProvider>) {
  const original = provider.design.getMockImplementation()!;
  const seen = { now: 0, max: 0 };
  provider.design.mockImplementation(async (req) => {
    seen.now++;
    seen.max = Math.max(seen.max, seen.now);
    try {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return await original(req);
    } finally {
      seen.now--;
    }
  });
  return seen;
}

describe("voiceCallRef and voiceCallDisplayName", () => {
  it("are unique per attempt and ordinal and fit the provider's bounds", () => {
    const attempt = "0b0e3f4a-1111-4222-8333-944455556666";
    expect(voiceCallRef(attempt, 2)).toBe("0b0e3f4a111142228333944455556666-2");
    const name = voiceCallDisplayName("Warm narrator", attempt, 0);
    expect(name).toBe("Warm narrator 1 #0b0e3f4a111142228333944455556666-0");
    expect(name.length).toBeLessThanOrEqual(63);
    expect(voiceCallDisplayName("x".repeat(60), attempt, 2)).toMatch(
      / #0b0e3f4a111142228333944455556666-2$/,
    );
  });
});

describe("providerExpiry", () => {
  it("uses Google's later expire_time, else one year from now", () => {
    expect(providerExpiry("2027-12-12T10:00:00Z", T0).toISOString()).toBe(
      "2027-12-12T10:00:00.000Z",
    );
    expect(providerExpiry(null, T0)).toEqual(oneYearAfter(T0));
    expect(providerExpiry("not a date", T0)).toEqual(oneYearAfter(T0));
    expect(providerExpiry("2026-12-12T10:00:00Z", T0)).toEqual(
      oneYearAfter(T0),
    );
  });
});

describe("executeVoiceDesignJob", () => {
  it.each([1, 2, 3])(
    "designs %i variant(s), stores each sample and charges 1200 each",
    async (items) => {
      const job = itemJobPool({ items });
      const { result, store, provider } = run(job);
      await expect(result).resolves.toEqual({ status: "completed" });
      expect(job.state.charged).toBe(PRICE * items);
      expect(provider.design).toHaveBeenCalledTimes(items);
      for (let ordinal = 0; ordinal < items; ordinal++) {
        const request = provider.design.mock.calls[ordinal][0];
        expect(request).toEqual({
          displayName: voiceCallDisplayName(
            "Warm narrator",
            job.ids.attempt,
            ordinal,
          ),
          description: job.input.description,
          gender: "female",
          languageCode: "en-US",
          model: "gemini-3.8-flash-tts",
        });
        const key = `org/${job.ids.org}/jobs/${job.ids.job}/attempts/${job.ids.attempt}/variants/${ordinal + 1}/sample.wav`;
        const voice = job.state.outputs.get(ordinal)!;
        expect(voice[6]).toBe(key);
        expect(voice[7]).toBe(store.objects.get(key)!.length);
        expect(voice[9]).toBe(1000);
        expect(voice[4]).toBe("mock-voice-design");
        expect(voice[5]).toBe(oneYearAfter(T0).toISOString());
      }
      // Every call is begun first, then all are made; settle comes last.
      const order = job.fake
        .texts()
        .filter((text) =>
          /begin_item_call|record_item_call|settle_item_job/.test(text),
        )
        .map((text) =>
          /begin/.test(text)
            ? "begin"
            : /settle/.test(text)
              ? "settle"
              : "record",
        );
      expect(order).toEqual([
        ...Array.from({ length: items }, () => "begin"),
        ...Array.from({ length: items }, () => "record"),
        "settle",
      ]);
    },
  );

  it.each([2, 3])(
    "makes the %i variant calls at the same time",
    async (items) => {
      const job = itemJobPool({ items });
      const provider = scriptedProvider();
      const inFlight = trackInFlight(provider);
      const { result } = run(job, provider);
      await expect(result).resolves.toEqual({ status: "completed" });
      expect(inFlight.max).toBe(items);
      expect(job.state.charged).toBe(PRICE * items);
    },
  );

  it("lets the other calls finish when one fails, and charges only the created ones", async () => {
    const job = itemJobPool({ items: 3 });
    const provider = scriptedProvider({
      0: { kind: "throttled", status: 429 },
      2: {
        kind: "rejected",
        status: 400,
        code: "INVALID_ARGUMENT",
        message: "refused",
      },
    });
    const inFlight = trackInFlight(provider);
    const { result, log } = run(job, provider);
    await expect(result).resolves.toEqual({ status: "completed" });
    expect(inFlight.max).toBe(3);
    expect(job.state.calls.map((row) => [row.state, row.error])).toEqual([
      ["FAILED", "PROVIDER_THROTTLED"],
      ["SUCCEEDED", null],
      ["FAILED", "PROVIDER_REJECTED"],
    ]);
    expect(job.state.outputs.size).toBe(1);
    expect(job.state.charged).toBe(PRICE);
    expect(
      events(log)
        .map((e) => e.outcome)
        .sort(),
    ).toEqual(["rejected", "throttled"]);
  });

  it("finishes every call before a database error fails the run, and does not settle", async () => {
    const job = itemJobPool({ items: 3 });
    job.fake.respond(
      ({ text, values }) => /record_item_voice/.test(text) && values![3] === 0,
      new Error("connection reset"),
    );
    const { result, provider } = run(job);
    await expect(result).rejects.toThrow("connection reset");
    expect(provider.design).toHaveBeenCalledTimes(3);
    expect([...job.state.outputs.keys()].sort()).toEqual([1, 2]);
    expect(job.fake.find(/settle_item_job/)).toEqual([]);
  });

  it("stores the sample bytes exactly as the provider returned them", async () => {
    const job = itemJobPool({ items: 1 });
    const provider = scriptedProvider();
    const original = provider.design.getMockImplementation()!;
    let wav: Buffer | undefined;
    provider.design.mockImplementation(async (req) => {
      const outcome = await original(req);
      if (outcome.kind === "created") wav = outcome.voice.sample!.wav;
      return outcome;
    });
    const { result, store } = run(job, provider);
    await result;
    expect([...store.objects.values()]).toEqual([wav]);
  });

  it("records the reported usage of a created voice", async () => {
    const job = itemJobPool({ items: 1 });
    const base = scriptedProvider();
    const provider = scriptedProvider();
    provider.design.mockImplementationOnce(async (req) => {
      const outcome = await base.design(req);
      return outcome.kind === "created"
        ? {
            ...outcome,
            usage: { inputTokens: 191, outputTokens: 625, thoughtTokens: 79 },
          }
        : outcome;
    });
    const { result } = run(job, provider);
    await result;
    expect(valuesOf(job.fake.calls, /record_item_call/)[0]!.slice(4)).toEqual([
      "succeeded",
      job.state.calls[0].ref,
      191,
      625,
      79,
      null,
    ]);
  });

  it("charges only the created variants when one is refused", async () => {
    const job = itemJobPool({ items: 3 });
    const provider = scriptedProvider({
      1: {
        kind: "rejected",
        status: 400,
        code: "INVALID_ARGUMENT",
        message: "refused",
      },
    });
    const { result, log } = run(job, provider);
    await expect(result).resolves.toEqual({ status: "completed" });
    expect(job.state.calls.map((row) => row.state)).toEqual([
      "SUCCEEDED",
      "FAILED",
      "SUCCEEDED",
    ]);
    expect(job.state.calls[1].error).toBe("PROVIDER_REJECTED");
    expect(job.state.charged).toBe(2 * PRICE);
    expect(events(log)).toContainEqual({
      event: "voice_design_call_failed",
      job_id: job.ids.job,
      attempt_id: job.ids.attempt,
      ordinal: 1,
      outcome: "rejected",
      code: "INVALID_ARGUMENT",
      status: 400,
    });
  });

  it("does not stop the other calls after a throttle; the throttled one is not charged", async () => {
    const job = itemJobPool({ items: 3 });
    const provider = scriptedProvider({
      1: { kind: "throttled", status: 429 },
    });
    const { result, log } = run(job, provider);
    await expect(result).resolves.toEqual({ status: "completed" });
    expect(provider.design).toHaveBeenCalledTimes(3);
    expect(job.state.calls.map((row) => row.error)).toEqual([
      null,
      "PROVIDER_THROTTLED",
      null,
    ]);
    expect(job.state.charged).toBe(2 * PRICE);
    expect(events(log).map((e) => e.outcome)).toEqual(["throttled"]);
  });

  it("refunds a job whose only call hits a credential error", async () => {
    const job = itemJobPool({ items: 1 });
    const provider = scriptedProvider({
      0: { kind: "credential", status: 403 },
    });
    const { result, log } = run(job, provider);
    await expect(result).resolves.toEqual({ status: "refunded" });
    expect(valuesOf(job.fake.calls, /record_item_call/)[0]!.slice(4)).toEqual([
      "credential_error",
      null,
      null,
      null,
      null,
      null,
    ]);
    expect(provider.design).toHaveBeenCalledTimes(1);
    expect(job.state.charged).toBe(0);
    expect(events(log)[0]).toMatchObject({
      event: "voice_design_call_failed",
      outcome: "credential",
    });
  });

  it("keeps the other call when one hits a credential error", async () => {
    const job = itemJobPool({ items: 2 });
    const provider = scriptedProvider({
      0: { kind: "credential", status: 403 },
    });
    const { result } = run(job, provider);
    await expect(result).resolves.toEqual({ status: "completed" });
    expect(provider.design).toHaveBeenCalledTimes(2);
    expect(job.state.calls.map((row) => row.error)).toEqual([
      "PROVIDER_CREDENTIAL_ERROR",
      null,
    ]);
    expect(job.state.charged).toBe(PRICE);
  });

  it("recovers an unknown outcome by display name and charges it once", async () => {
    const job = itemJobPool({ items: 2 });
    const provider = scriptedProvider({ 0: "store-then-unknown" });
    const { result, store } = run(job, provider);
    await expect(result).resolves.toEqual({ status: "completed" });
    expect(provider.findByDisplayName).toHaveBeenCalledWith(
      voiceCallDisplayName("Warm narrator", job.ids.attempt, 0),
    );
    // The listed voice has no sample, so it is read with a get.
    expect(provider.get).toHaveBeenCalledWith(job.state.calls[0].ref);
    expect(provider.design).toHaveBeenCalledTimes(2);
    expect(job.state.charged).toBe(2 * PRICE);
    // Recovery has no usage evidence to report.
    expect(
      valuesOf(job.fake.calls, /record_item_call/)
        .find((values) => values![3] === 0)!
        .slice(6, 9),
    ).toEqual([null, null, null]);
    expect(store.objects.size).toBe(2);
  });

  it("treats a thrown design call as unknown and looks it up", async () => {
    const job = itemJobPool({ items: 1 });
    const provider = scriptedProvider({ 0: "throw" });
    const { result } = run(job, provider);
    await expect(result).resolves.toEqual({ status: "pending" });
    expect(provider.findByDisplayName).toHaveBeenCalledTimes(1);
    expect(job.state.calls[0].state).toBe("UNKNOWN");
  });

  it("leaves an unknown call that is not listed yet in doubt, keeps the others and does not settle yet", async () => {
    const job = itemJobPool({ items: 3 });
    const provider = scriptedProvider({
      0: { kind: "unknown", reason: "server", status: 504 },
    });
    const { result, log } = run(job, provider);
    await expect(result).resolves.toEqual({ status: "pending" });
    expect(provider.design).toHaveBeenCalledTimes(3);
    expect(job.state.calls.map((row) => row.state)).toEqual([
      "UNKNOWN",
      "SUCCEEDED",
      "SUCCEEDED",
    ]);
    expect(job.state.outputs.size).toBe(2);
    expect(job.state.charged).toBeNull();
    expect(events(log)).toContainEqual(
      expect.objectContaining({
        event: "voice_design_call_failed",
        outcome: "unknown",
        reason: "server",
        status: 504,
        ordinal: 0,
      }),
    );
  });

  it("leaves the call in doubt when the list itself fails", async () => {
    const job = itemJobPool({ items: 1 });
    const provider = scriptedProvider({
      0: { kind: "unknown", reason: "timeout" },
    });
    provider.findByDisplayName.mockRejectedValueOnce(new Error("page limit"));
    const { result } = run(job, provider);
    await expect(result).resolves.toEqual({ status: "pending" });
    expect(job.state.calls[0].state).toBe("UNKNOWN");
  });

  it("records a slow timeout for scheduled recovery without a second network call", async () => {
    const job = itemJobPool({ items: 1 });
    const provider = scriptedProvider();
    let clock = T0;
    provider.design.mockImplementationOnce(async () => {
      clock += 100_000;
      return { kind: "unknown", reason: "timeout" };
    });
    const { result, log } = run(job, provider, {
      now: () => clock,
      deadline: T0 + 140_000,
    });
    await expect(result).resolves.toEqual({ status: "pending" });
    expect(provider.design).toHaveBeenCalledTimes(1);
    expect(provider.findByDisplayName).not.toHaveBeenCalled();
    expect(job.state.calls[0].state).toBe("UNKNOWN");
    expect(job.state.charged).toBeNull();
    expect(events(log)[0]).toMatchObject({
      event: "voice_design_call_failed",
      outcome: "unknown",
      reason: "timeout",
    });
  });

  it("never creates twice for the same call reference", async () => {
    const job = itemJobPool({ items: 3 });
    const provider = scriptedProvider({ 1: "store-then-unknown" });
    const { result } = run(job, provider);
    await expect(result).resolves.toEqual({ status: "completed" });
    const names = provider.design.mock.calls.map(([req]) => req.displayName);
    expect(new Set(names).size).toBe(3);
    expect(names).toHaveLength(3);
    // A second delivery of the same job begins nothing and calls nothing.
    const again = run(job, provider);
    await expect(again.result).resolves.toEqual({ status: "skipped" });
    expect(provider.design).toHaveBeenCalledTimes(3);
  });

  it("stops at a lost lease without calling the provider or settling", async () => {
    const job = itemJobPool({ items: 3 });
    job.state.loseLeaseAt = 1;
    const { result, provider } = run(job);
    await expect(result).resolves.toEqual({ status: "stale" });
    expect(provider.design).not.toHaveBeenCalled();
    expect(job.fake.find(/settle_item_job/)).toHaveLength(0);
  });

  it("returns stale without settling when a call's record finds the lease lost", async () => {
    const job = itemJobPool({ items: 2 });
    job.fake.respond(
      ({ text, values }) => /record_item_call/.test(text) && values![3] === 1,
      [{ status: "stale" }],
    );
    const { result, provider } = run(job);
    await expect(result).resolves.toEqual({ status: "stale" });
    expect(provider.design).toHaveBeenCalledTimes(2);
    expect(job.state.outputs.has(0)).toBe(true);
    expect(job.fake.find(/settle_item_job/)).toHaveLength(0);
  });

  it("settles what was made when begin_item_call stops the job", async () => {
    const job = itemJobPool({ items: 3 });
    job.state.stopAt = 1;
    const { result, provider } = run(job);
    await expect(result).resolves.toEqual({ status: "completed" });
    expect(provider.design).toHaveBeenCalledTimes(1);
    expect(job.state.charged).toBe(PRICE);
  });

  it("starts no call without the 125 s reserve; all are cancelled and refunded", async () => {
    const job = itemJobPool({ items: 3 });
    const { result, log, provider } = run(job, scriptedProvider(), {
      deadline: T0 + 124_999,
    });
    await expect(result).resolves.toEqual({ status: "refunded" });
    expect(provider.design).not.toHaveBeenCalled();
    expect(job.fake.find(/begin_item_call/)).toEqual([]);
    expect(job.state.calls.map((row) => row.error)).toEqual([
      "CALL_NOT_SUBMITTED",
      "CALL_NOT_SUBMITTED",
      "CALL_NOT_SUBMITTED",
    ]);
    expect(job.state.charged).toBe(0);
    expect(events(log)).toContainEqual({
      event: "voice_design_out_of_time",
      job_id: job.ids.job,
      attempt_id: job.ids.attempt,
      ordinal: 0,
    });
  });

  it("checks the reserve once: with time at the start, every call runs together", async () => {
    const job = itemJobPool({ items: 3 });
    let clock = T0;
    const provider = scriptedProvider();
    const inFlight = trackInFlight(provider);
    const original = provider.design.getMockImplementation()!;
    provider.design.mockImplementation(async (req) => {
      clock += 40_000;
      return original(req);
    });
    const { result, log } = run(job, provider, {
      now: () => clock,
      deadline: T0 + 125_000,
    });
    await expect(result).resolves.toEqual({ status: "completed" });
    expect(provider.design).toHaveBeenCalledTimes(3);
    expect(inFlight.max).toBe(3);
    expect(job.state.charged).toBe(3 * PRICE);
    expect(events(log)).toEqual([]);
  });

  it("records a voice whose sample cannot be stored once its preview is retried by reconciliation", async () => {
    const job = itemJobPool({ items: 1 });
    const store = memoryStore();
    store.put.mockRejectedValueOnce(new Error("S3 unavailable"));
    const result = await executeVoiceDesignJob(job.pool, job.ids.job, {
      provider: scriptedProvider(),
      store,
      settings: SETTINGS,
      now: () => T0,
      log: vi.fn(),
    });
    // The call is SUCCEEDED (owed) but its voice waits for the preview.
    expect(result).toEqual({ status: "pending" });
    expect(job.state.calls[0].state).toBe("SUCCEEDED");
    expect(job.state.outputs.size).toBe(0);
  });

  it("records a voice without a preview when the sample is not a valid WAV", async () => {
    const job = itemJobPool({ items: 1 });
    const base = scriptedProvider();
    const provider = scriptedProvider();
    provider.design.mockImplementationOnce(async (req) => {
      const outcome = await base.design(req);
      if (outcome.kind !== "created") return outcome;
      return {
        ...outcome,
        voice: {
          ...outcome.voice,
          sample: { ...outcome.voice.sample!, wav: Buffer.from("not a wav") },
        },
      };
    });
    const { result, store } = run(job, provider);
    await expect(result).resolves.toEqual({ status: "completed" });
    expect(job.state.outputs.get(0)!.slice(6)).toEqual([
      null,
      null,
      null,
      null,
    ]);
    expect(store.objects.size).toBe(0);
  });

  it("refreshes a stored base voice's expiry after success", async () => {
    const job = itemJobPool({
      items: 1,
      input: { base_voice: "voice_base_1" },
    });
    job.state.baseVoice = { voice_id: "base-row" };
    const provider = scriptedProvider();
    provider.get.mockImplementation(async (id: string) =>
      id === "voice_base_1"
        ? {
            voiceId: id,
            model: "gemini-3.8-flash-tts",
            displayName: "base",
            expireTime: "2027-12-12T10:00:16Z",
            type: "prompted",
            description: null,
            gender: null,
            languageCode: null,
          }
        : "not_found",
    );
    const { result } = run(job, provider);
    await expect(result).resolves.toEqual({ status: "completed" });
    expect(provider.design.mock.calls[0][0].baseVoice).toBe("voice_base_1");
    expect(valuesOf(job.fake.calls, /find_usable_voice/)).toEqual([
      [job.ids.org, "gemini", "voice_base_1"],
    ]);
    expect(valuesOf(job.fake.calls, /record_voice_expiry/)).toEqual([
      [job.ids.org, "base-row", "2027-12-12T10:00:16.000Z"],
    ]);
  });

  it("uses one year from now for the base voice when the get fails", async () => {
    const job = itemJobPool({
      items: 1,
      input: { base_voice: "voice_base_1" },
    });
    job.state.baseVoice = { voice_id: "base-row" };
    const provider = scriptedProvider();
    provider.get.mockRejectedValue(new Error("timeout"));
    const { result } = run(job, provider);
    await expect(result).resolves.toEqual({ status: "completed" });
    expect(valuesOf(job.fake.calls, /record_voice_expiry/)).toEqual([
      [job.ids.org, "base-row", oneYearAfter(T0).toISOString()],
    ]);
  });

  it("does not touch a prebuilt base voice or a refunded job's base voice", async () => {
    const prebuilt = itemJobPool({ items: 1, input: { base_voice: "Kore" } });
    await run(prebuilt).result;
    expect(prebuilt.fake.find(/record_voice_expiry|find_usable_voice/)).toEqual(
      [],
    );
    const refused = itemJobPool({
      items: 1,
      input: { base_voice: "voice_base_1" },
    });
    refused.state.baseVoice = { voice_id: "base-row" };
    await run(
      refused,
      scriptedProvider({
        0: { kind: "rejected", status: 400, code: "X_Y", message: "" },
      }),
    ).result;
    expect(refused.fake.find(/record_voice_expiry/)).toEqual([]);
  });

  it("skips a job that is not ACCEPTED or RECONCILING, or that begin_item_job refuses", async () => {
    const done = itemJobPool({ status: "COMPLETED" });
    await expect(run(done).result).resolves.toEqual({ status: "skipped" });
    expect(done.fake.find(/begin_item_job/)).toEqual([]);
    const refused = itemJobPool();
    refused.fake.respond(/begin_item_job/, [{ claim: null }]);
    await expect(run(refused).result).resolves.toEqual({ status: "skipped" });
    expect(refused.fake.find(/begin_item_call/)).toEqual([]);
  });

  it("passes the lease and the exposure ceiling to begin_item_job", async () => {
    const job = itemJobPool({ items: 1 });
    await run(job).result;
    expect(valuesOf(job.fake.calls, /begin_item_job/)).toEqual([
      [job.ids.job, 180, "1000000"],
    ]);
    expect(valuesOf(job.fake.calls, /begin_item_call/)).toEqual([
      [job.ids.job, job.ids.attempt, job.ids.token, 0, 180],
    ]);
  });
});
