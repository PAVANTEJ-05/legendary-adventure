/* eslint-disable @typescript-eslint/no-explicit-any -- test fakes and spec-shaped fixtures */
/**
 * Fixtures for the voice_design Worker (services/voice-design): a fake pool
 * that keeps the state the per-item SQL functions of migration 0023 keep
 * (job status, one row per call, outputs, settlement), a scripted provider
 * built on the in-memory mock, and a memory store with remove.
 */
import { randomUUID } from "node:crypto";
import { vi } from "vitest";
import type {
  DesignOutcome,
  DesignVoiceRequest,
  VoiceProvider,
} from "../../../src/integrations/gemini/voices.js";
import { mockVoiceProvider } from "../../../src/integrations/gemini/voices-mock.js";
import { createFakePool, type QueryCall } from "./fake-pool.js";
import { memoryStore } from "./dialogue-execution.helpers.js";

export { memoryStore };

export const PRICE = 1200;
export const T0 = Date.parse("2026-12-12T10:00:00Z");
export const INPUT = {
  name: "Warm narrator",
  description: "A warm, calm narrator with a low, steady voice.",
  gender: "female",
  language_code: "en-US",
  base_voice: null as string | null,
};
export const BILLING = {
  schema_version: 3,
  provider: "gemini",
  model: "gemini-3.8-flash-tts",
  items: 2,
  item_exposure_micro_usd: "50000",
  rates: {
    input_micro_usd_per_million: "1000000",
    output_micro_usd_per_million: "18000000",
  },
};

type CallRow = {
  ordinal: number;
  state: "PLANNED" | "SUBMITTED" | "SUCCEEDED" | "FAILED" | "UNKNOWN";
  ref: string | null;
  usage: [unknown, unknown, unknown] | null;
  error: string | null;
};

export type ItemJobState = {
  status: string;
  items: number;
  calls: CallRow[];
  outputs: Map<number, unknown[]>;
  charged: number | null;
  settlement: string | null;
  paused: boolean;
  /** begin_item_call answers "stale" from this ordinal on (a lost lease). */
  loseLeaseAt?: number;
  /** begin_item_call answers "stopped" from this ordinal on (access lost). */
  stopAt?: number;
  baseVoice: { voice_id: string } | null;
};

/**
 * A fake pool answering the per-item functions as 0023 defines them, for one
 * voice_design job. Every query is still recorded in `fake.calls`.
 */
export function itemJobPool(
  options: {
    status?: string;
    items?: number;
    input?: Partial<typeof INPUT>;
    calls?: CallRow[];
  } = {},
) {
  const ids = {
    job: randomUUID(),
    org: randomUUID(),
    attempt: randomUUID(),
    token: randomUUID(),
  };
  const items = options.items ?? BILLING.items;
  const input = { ...INPUT, ...options.input };
  const state: ItemJobState = {
    status: options.status ?? "ACCEPTED",
    items,
    calls: options.calls ?? [],
    outputs: new Map(),
    charged: null,
    settlement: null,
    paused: false,
    baseVoice: null,
  };
  const fake = createFakePool();
  const call = (ordinal: unknown) =>
    state.calls.find((row) => row.ordinal === ordinal);
  const billing = { ...BILLING, items };
  fake
    .respond(/SELECT status FROM jobs/, () => [{ status: state.status }])
    .respond(/begin_item_job/, () => {
      if (state.status !== "ACCEPTED") return [{ claim: null }];
      state.status = "PROCESSING";
      state.calls = Array.from({ length: items }, (_, ordinal) => ({
        ordinal,
        state: "PLANNED" as const,
        ref: null,
        usage: null,
        error: null,
      }));
      return [
        {
          claim: {
            attempt_id: ids.attempt,
            token: ids.token,
            org_id: ids.org,
            service: "voice_design",
            items,
            input,
            billing,
          },
        },
      ];
    })
    .respond(/begin_item_call/, ({ values }) => {
      const ordinal = values![3] as number;
      if (state.loseLeaseAt !== undefined && ordinal >= state.loseLeaseAt)
        return [{ step: "stale" }];
      // Calls may be in flight together; none begins while one is in doubt.
      if (state.calls.some((row) => row.state === "UNKNOWN"))
        return [{ step: "stale" }];
      if (
        state.paused ||
        (state.stopAt !== undefined && ordinal >= state.stopAt)
      ) {
        cancelPlanned();
        return [{ step: "stopped" }];
      }
      const row = call(ordinal);
      if (!row || row.state !== "PLANNED") return [{ step: "stale" }];
      row.state = "SUBMITTED";
      return [{ step: "submit" }];
    })
    .respond(/record_item_call/, ({ values }) => {
      const [, , , ordinal, result, ref, input, output, thought, code] =
        values!;
      const row = call(ordinal);
      if (!row || !["SUBMITTED", "UNKNOWN"].includes(row.state))
        return [{ status: "stale" }];
      if (result === "unknown") {
        if (row.state !== "SUBMITTED") return [{ status: "stale" }];
        row.state = "UNKNOWN";
        return [{ status: "recorded" }];
      }
      if (result === "succeeded") {
        const hasUsage = [input, output, thought].some(
          (value) => value !== null,
        );
        if (!ref || (hasUsage && (input === null || output === null)))
          throw new Error("invalid item call outcome");
        row.state = "SUCCEEDED";
        row.ref = ref as string;
        row.usage = hasUsage ? [input, output, thought] : null;
        return [{ status: "recorded" }];
      }
      row.state = "FAILED";
      row.error =
        result === "credential_error"
          ? "PROVIDER_CREDENTIAL_ERROR"
          : (code as string);
      if (result === "credential_error") {
        state.paused = true;
        return [{ status: "provider_paused" }];
      }
      return [{ status: "recorded" }];
    })
    .respond(/record_item_voice/, ({ values }) => {
      const ordinal = values![3] as number;
      const row = call(ordinal);
      if (!row || row.state !== "SUCCEEDED") return [{ voice: null }];
      if (!state.outputs.has(ordinal)) state.outputs.set(ordinal, values!);
      return [{ voice: `voice-row-${ordinal}` }];
    })
    .respond(/settle_item_job/, () => {
      if (
        state.calls.some(
          (row) =>
            ["SUBMITTED", "UNKNOWN"].includes(row.state) ||
            (row.state === "SUCCEEDED" && !state.outputs.has(row.ordinal)),
        )
      )
        return [{ status: "pending" }];
      cancelPlanned();
      const created = state.calls.filter(
        (row) => row.state === "SUCCEEDED" && state.outputs.has(row.ordinal),
      ).length;
      state.charged = PRICE * created;
      state.status = created ? "COMPLETED" : "FAILED";
      state.settlement = created ? "settled" : "refunded";
      return [{ status: state.settlement }];
    })
    .respond(/claim_item_reconciliation/, () => {
      if (state.status !== "RECONCILING") return [{ claim: null }];
      return [
        {
          claim: {
            attempt_id: ids.attempt,
            token: ids.token,
            org_id: ids.org,
            service: "voice_design",
            input,
            billing,
            calls: state.calls.map((row) => ({
              ordinal: row.ordinal,
              state: row.state,
              provider_ref: row.ref,
              has_output: state.outputs.has(row.ordinal),
            })),
          },
        },
      ];
    })
    .respond(/find_usable_voice/, () => [{ voice: state.baseVoice }])
    .respond(/record_voice_expiry/, () => [{ record_voice_expiry: true }])
    .respond(/resolve_item_dead_letter/, () => [{ disposition: "REFUNDED" }]);

  function cancelPlanned() {
    for (const row of state.calls)
      if (row.state === "PLANNED") {
        row.state = "FAILED";
        row.error = "CALL_NOT_SUBMITTED";
      }
  }

  return { fake, pool: fake.pool as any, ids, state, input };
}

/** Values of every recorded call whose SQL matches. */
export const valuesOf = (calls: QueryCall[], pattern: RegExp) =>
  calls.filter((c) => pattern.test(c.text)).map((c) => c.values);

/**
 * The in-memory mock provider with per-call scripts: the n-th design call
 * (0-based) gets scripts[n] when given. "store" scripts create the voice at
 * the mock first (as a timed-out create Google finished).
 */
export function scriptedProvider(
  scripts: Record<
    number,
    DesignOutcome | "store-then-unknown" | "throw" | undefined
  > = {},
  base: VoiceProvider = mockVoiceProvider({ now: () => T0 }),
) {
  let n = 0;
  const design = vi.fn(async (req: DesignVoiceRequest) => {
    const script = scripts[n++];
    if (script === "throw") throw new Error("socket hang up");
    if (script === "store-then-unknown") {
      await base.design(req);
      return { kind: "unknown", reason: "timeout" } as DesignOutcome;
    }
    if (script) return script;
    return base.design(req);
  });
  const provider = {
    design,
    findByDisplayName: vi.fn((name: string) => base.findByDisplayName(name)),
    get: vi.fn((id: string) => base.get(id)),
    remove: vi.fn((id: string) => base.remove(id)),
    listPrompted: () => base.listPrompted(),
    keepAlive: vi.fn((id: string) => base.keepAlive(id)),
  } satisfies VoiceProvider;
  return provider;
}

export const SETTINGS = {
  leaseSeconds: 180,
  ceilingMicroUsd: 1_000_000n,
};
