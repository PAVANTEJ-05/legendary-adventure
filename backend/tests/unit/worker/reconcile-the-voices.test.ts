import { describe, expect, it, vi } from "vitest";
import { mockVoiceProvider } from "../../../src/integrations/gemini/voices-mock.js";
import {
  executeVoiceDesignJob,
  voiceCallDisplayName,
} from "../../../src/services/voice-design/execute.js";
import {
  BILLING,
  INPUT,
  PRICE,
  SETTINGS,
  T0,
  itemJobPool,
  memoryStore,
  scriptedProvider,
  valuesOf,
} from "../helpers/voice-worker.helpers.js";

// Reconciliation of a RECONCILING job (lease lost): resolve calls in doubt by
// the provider's list, record created voices, settle. No new design call.

const unknownCall = (ordinal: number) => ({
  ordinal,
  state: "UNKNOWN" as const,
  ref: null,
  usage: null,
  error: null,
});
const cancelled = (ordinal: number) => ({
  ordinal,
  state: "FAILED" as const,
  ref: null,
  usage: null,
  error: "CALL_NOT_SUBMITTED",
});

async function reconcile(
  job: ReturnType<typeof itemJobPool>,
  provider = scriptedProvider(),
) {
  const store = memoryStore();
  const log = vi.fn();
  const result = await executeVoiceDesignJob(job.pool, job.ids.job, {
    provider,
    store,
    settings: SETTINGS,
    now: () => T0,
    log,
  });
  return { result, store, log, provider };
}

/** A mock provider that already holds the voice a call created. */
async function providerHolding(attempt: string, ordinal: number) {
  const base = mockVoiceProvider({ now: () => T0 });
  const created = await base.design({
    displayName: voiceCallDisplayName(INPUT.name, attempt, ordinal),
    description: INPUT.description,
    languageCode: INPUT.language_code,
    model: BILLING.model,
  });
  if (created.kind !== "created") throw new Error("fixture");
  return {
    provider: scriptedProvider({}, base),
    voiceId: created.voice.voiceId,
  };
}

describe("executeVoiceDesignJob (RECONCILING)", () => {
  it("finds an unknown call's voice by display name, records it and charges once", async () => {
    const job = itemJobPool({
      status: "RECONCILING",
      calls: [unknownCall(0), cancelled(1)],
    });
    const { provider, voiceId } = await providerHolding(job.ids.attempt, 0);
    const { result, store } = await reconcile(job, provider);
    expect(result).toEqual({ status: "completed" });
    expect(provider.design).not.toHaveBeenCalled();
    expect(job.state.calls[0]).toMatchObject({
      state: "SUCCEEDED",
      ref: voiceId,
    });
    expect(job.state.charged).toBe(PRICE);
    expect(store.objects.size).toBe(1);
    expect(valuesOf(job.fake.calls, /claim_item_reconciliation/)).toEqual([
      [job.ids.job, 180],
    ]);
  });

  it("records an unknown call that is still not listed as failed, and does not charge", async () => {
    const job = itemJobPool({
      status: "RECONCILING",
      calls: [unknownCall(0), cancelled(1)],
    });
    const { result, log, provider } = await reconcile(job);
    expect(result).toEqual({ status: "refunded" });
    expect(provider.design).not.toHaveBeenCalled();
    expect(job.state.calls[0]).toMatchObject({
      state: "FAILED",
      error: "PROVIDER_CALL_LOST",
    });
    expect(job.state.charged).toBe(0);
    expect(log.mock.calls.map(([event]) => event)).toContainEqual(
      expect.objectContaining({
        event: "voice_design_call_failed",
        outcome: "lost",
      }),
    );
  });

  it("keeps the job pending when the list fails, to try again", async () => {
    const job = itemJobPool({
      status: "RECONCILING",
      calls: [unknownCall(0)],
    });
    const provider = scriptedProvider();
    provider.findByDisplayName.mockRejectedValue(new Error("unavailable"));
    const { result } = await reconcile(job, provider);
    expect(result).toEqual({ status: "pending" });
    expect(job.state.calls[0].state).toBe("UNKNOWN");
    expect(job.fake.find(/record_item_call/)).toEqual([]);
  });

  it("fetches and records a created voice that has no row yet, without recording the call again", async () => {
    const job = itemJobPool({ status: "RECONCILING" });
    const { provider, voiceId } = await providerHolding(job.ids.attempt, 0);
    job.state.calls = [
      {
        ordinal: 0,
        state: "SUCCEEDED",
        ref: voiceId,
        usage: [191, 625, 79],
        error: null,
      },
    ];
    const { result, store } = await reconcile(job, provider);
    expect(result).toEqual({ status: "completed" });
    expect(provider.get).toHaveBeenCalledWith(voiceId);
    expect(job.fake.find(/record_item_call/)).toEqual([]);
    expect(job.state.outputs.get(0)![6]).toBe(
      `org/${job.ids.org}/jobs/${job.ids.job}/attempts/${job.ids.attempt}/variants/1/sample.wav`,
    );
    expect(store.objects.size).toBe(1);
    expect(job.state.charged).toBe(PRICE);
  });

  it("leaves a created voice that the provider no longer has for the deadline", async () => {
    const job = itemJobPool({ status: "RECONCILING" });
    job.state.calls = [
      {
        ordinal: 0,
        state: "SUCCEEDED",
        ref: "voice_gone",
        usage: [0, 0, 0],
        error: null,
      },
    ];
    const { result } = await reconcile(job);
    expect(result).toEqual({ status: "pending" });
    expect(job.fake.find(/record_item_voice/)).toEqual([]);
  });

  it("skips when the reconciliation lease is not granted", async () => {
    const job = itemJobPool({ status: "RECONCILING" });
    job.fake.respond(/claim_item_reconciliation/, [{ claim: null }]);
    const { result } = await reconcile(job);
    expect(result).toEqual({ status: "skipped" });
    expect(job.fake.find(/settle_item_job/)).toEqual([]);
  });
});
