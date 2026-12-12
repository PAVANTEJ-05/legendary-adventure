/* eslint-disable @typescript-eslint/no-explicit-any -- fake pool */
import { describe, expect, it, vi } from "vitest";
import {
  VoiceProviderError,
  type VoiceProvider,
} from "../../../src/integrations/gemini/voices.js";
import { oneYearAfter } from "../../../src/services/voice-design/execute.js";
import {
  expireDueVoices,
  findOrphanVoices,
  keepVoicesAlive,
  maintainVoices,
  notifyExpiringVoices,
  purgeDueVoices,
  resolveDueCandidates,
  type VoiceMaintenanceDeps,
} from "../../../src/services/voice-design/maintenance.js";
import { createFakePool } from "../helpers/fake-pool.js";
import { T0, memoryStore } from "../helpers/voice-worker.helpers.js";

const ORG = "20000000-0000-4000-8000-000000000002";
const V1 = "70000000-0000-4000-8000-000000000001";
const V2 = "70000000-0000-4000-8000-000000000002";
const J1 = "50000000-0000-4000-8000-000000000401";
const PREVIEW = `org/${ORG}/jobs/${J1}/attempts/a/variants/2/sample.wav`;

function provider(overrides: Partial<VoiceProvider> = {}) {
  return {
    design: vi.fn(),
    findByDisplayName: vi.fn(),
    get: vi.fn(),
    remove: vi.fn(async () => "deleted" as const),
    listPrompted: vi.fn(),
    keepAlive: vi.fn(async () => ({ expireTime: "2027-12-12T10:00:00Z" })),
    ...overrides,
  };
}

function deps(
  gemini: ReturnType<typeof provider> | undefined = provider(),
  extra: Partial<VoiceMaintenanceDeps> = {},
) {
  const store = memoryStore();
  store.objects.set(PREVIEW, Buffer.from("wav"));
  const log = vi.fn();
  const openProvider = vi.fn(async (name: string) =>
    name === "gemini" ? (gemini as unknown as VoiceProvider) : undefined,
  );
  return {
    store,
    log,
    openProvider,
    deps: {
      openProvider,
      openStore: async () => store,
      batch: 5,
      keepAliveLeaseSeconds: 120,
      deadline: T0 + 60_000,
      keepAlive: true,
      now: () => T0,
      log,
      ...extra,
    } satisfies VoiceMaintenanceDeps,
  };
}

const values = (fake: ReturnType<typeof createFakePool>, pattern: RegExp) =>
  fake.find(pattern).map((c) => c.values);

describe("resolveDueCandidates (7-day rule)", () => {
  it("resolves each due finished job once", async () => {
    const fake = createFakePool()
      .respond(/FROM voices v JOIN jobs/, [{ org_id: ORG, job_id: J1 }])
      .respond(/resolve_voice_candidates/, [{ kept: V1 }]);
    const { deps: d } = deps();
    await expect(resolveDueCandidates(fake.pool as any, d)).resolves.toEqual({
      resolved: 1,
      failed: 0,
    });
    expect(fake.find(/FROM voices v JOIN jobs/)[0].text).toMatch(
      /candidate_until<=statement_timestamp\(\) AND j.status='COMPLETED'/,
    );
    expect(values(fake, /resolve_voice_candidates/)).toEqual([[ORG, J1]]);
  });

  it("counts a failed job and goes on", async () => {
    const fake = createFakePool()
      .respond(/FROM voices v JOIN jobs/, [
        { org_id: ORG, job_id: J1 },
        { org_id: ORG, job_id: V2 },
      ])
      .respond(/resolve_voice_candidates/, [{ kept: null }])
      .respondOnce(/resolve_voice_candidates/, new Error("lock timeout"));
    const { deps: d } = deps();
    await expect(resolveDueCandidates(fake.pool as any, d)).resolves.toEqual({
      resolved: 0,
      failed: 1,
    });
  });
});

describe("purgeDueVoices", () => {
  const claim = (org: string | null, preview: string | null = PREVIEW) => ({
    voice_id: V1,
    org_id: org,
    provider: "gemini",
    provider_voice_id: "voice_abc",
    preview_key: preview,
  });

  it("deletes at the provider, then the preview, then records the purge", async () => {
    const fake = createFakePool()
      .respond(/FROM voices\s+WHERE status='PURGE_PENDING'/, [
        { id: V1, org_id: ORG },
      ])
      .respond(/claim_voice_purge/, [{ claim: claim(ORG) }])
      .respond(/finish_voice_purge/, [{ finished: true }]);
    const gemini = provider();
    const { deps: d, store } = deps(gemini);
    await expect(purgeDueVoices(fake.pool as any, d)).resolves.toEqual({
      purged: 1,
      failed: 0,
    });
    expect(gemini.remove).toHaveBeenCalledWith("voice_abc");
    expect(store.remove).toHaveBeenCalledWith(PREVIEW);
    expect(store.objects.has(PREVIEW)).toBe(false);
    expect(values(fake, /claim_voice_purge/)).toEqual([[ORG, V1]]);
    expect(values(fake, /finish_voice_purge/)).toEqual([[ORG, V1]]);
  });

  it("purges a GLOBAL voice with a null org and counts a 404 as deleted", async () => {
    const fake = createFakePool()
      .respond(/FROM voices\s+WHERE status='PURGE_PENDING'/, [
        { id: V1, org_id: null },
      ])
      .respond(/claim_voice_purge/, [{ claim: claim(null, null) }])
      .respond(/finish_voice_purge/, [{ finished: true }]);
    const gemini = provider({
      remove: vi.fn(async () => "not_found" as const),
    });
    const { deps: d, store } = deps(gemini);
    await expect(purgeDueVoices(fake.pool as any, d)).resolves.toEqual({
      purged: 1,
      failed: 0,
    });
    expect(store.remove).not.toHaveBeenCalled();
    expect(values(fake, /finish_voice_purge/)).toEqual([[null, V1]]);
  });

  it("keeps the voice pending when the provider delete fails", async () => {
    const fake = createFakePool()
      .respond(/FROM voices\s+WHERE status='PURGE_PENDING'/, [
        { id: V1, org_id: ORG },
      ])
      .respond(/claim_voice_purge/, [{ claim: claim(ORG) }]);
    const gemini = provider({
      remove: vi.fn(async () => {
        throw new VoiceProviderError("delete", {
          kind: "unknown",
          reason: "server",
        });
      }),
    });
    const { deps: d, store, log } = deps(gemini);
    await expect(purgeDueVoices(fake.pool as any, d)).resolves.toEqual({
      purged: 0,
      failed: 1,
    });
    expect(store.remove).not.toHaveBeenCalled();
    expect(fake.find(/finish_voice_purge/)).toEqual([]);
    expect(log).toHaveBeenCalledWith({
      event: "voice_purge_failed",
      voice_id: V1,
    });
  });

  it("keeps the voice pending when the preview delete fails or no provider is available", async () => {
    const fake = createFakePool()
      .respond(/FROM voices\s+WHERE status='PURGE_PENDING'/, [
        { id: V1, org_id: ORG },
        { id: V2, org_id: ORG },
      ])
      .respondOnce(/claim_voice_purge/, [{ claim: claim(ORG) }])
      .respondOnce(/claim_voice_purge/, [
        { claim: { ...claim(ORG), provider: "mock" } },
      ]);
    const { deps: d, store } = deps();
    store.remove.mockRejectedValueOnce(new Error("S3 down"));
    await expect(purgeDueVoices(fake.pool as any, d)).resolves.toEqual({
      purged: 0,
      failed: 2,
    });
    expect(fake.find(/finish_voice_purge/)).toEqual([]);
  });

  it("skips a voice the claim refuses and starts no delete without time for it", async () => {
    const fake = createFakePool()
      .respond(/FROM voices\s+WHERE status='PURGE_PENDING'/, [
        { id: V1, org_id: ORG },
      ])
      .respond(/claim_voice_purge/, [{ claim: null }]);
    const gemini = provider();
    const { deps: d } = deps(gemini);
    await expect(purgeDueVoices(fake.pool as any, d)).resolves.toEqual({
      purged: 0,
      failed: 0,
    });
    expect(gemini.remove).not.toHaveBeenCalled();
    const late = deps(gemini, { deadline: T0 + 10_000 }).deps;
    await purgeDueVoices(fake.pool as any, late);
    expect(fake.find(/claim_voice_purge/)).toHaveLength(1);
  });
});

describe("notifyExpiringVoices", () => {
  it("notifies ACTIVE voices within 60 days of Google's expiry", async () => {
    const fake = createFakePool()
      .respond(/expiry_notified_at IS NULL/, [
        { id: V1, org_id: ORG },
        { id: V2, org_id: null },
      ])
      .respond(/notify_voice_expiry/, [{ notified: true }]);
    const { deps: d } = deps();
    await expect(notifyExpiringVoices(fake.pool as any, d)).resolves.toEqual({
      notified: 2,
      failed: 0,
    });
    expect(fake.find(/expiry_notified_at IS NULL/)[0].text).toMatch(
      /interval '60 days'/,
    );
    expect(values(fake, /notify_voice_expiry/)).toEqual([
      [ORG, V1],
      [null, V2],
    ]);
  });
});

describe("keepVoicesAlive", () => {
  const keep = {
    voice_id: V1,
    org_id: ORG,
    scope: "ORG",
    provider: "gemini",
    provider_voice_id: "voice_abc",
  };

  it("synthesizes at platform cost and records Google's new expiry", async () => {
    const fake = createFakePool()
      .respond(/keepalive_requested_at IS NOT NULL/, [{ id: V1, org_id: ORG }])
      .respond(/claim_voice_keepalive/, [{ claim: keep }])
      .respond(/record_voice_expiry/, [{ recorded: true }]);
    const gemini = provider();
    const { deps: d } = deps(gemini);
    await expect(keepVoicesAlive(fake.pool as any, d)).resolves.toEqual({
      kept: 1,
      failed: 0,
    });
    expect(gemini.keepAlive).toHaveBeenCalledWith("voice_abc");
    expect(values(fake, /claim_voice_keepalive/)).toEqual([[ORG, V1, 120]]);
    expect(values(fake, /record_voice_expiry/)).toEqual([
      [ORG, V1, "2027-12-12T10:00:00.000Z"],
    ]);
    // Nothing is charged: no credit or job function is called.
    expect(fake.find(/credit|settle|record_item/)).toEqual([]);
  });

  it("uses one year from now when Google reports no expiry", async () => {
    const fake = createFakePool()
      .respond(/keepalive_requested_at IS NOT NULL/, [{ id: V1, org_id: ORG }])
      .respond(/claim_voice_keepalive/, [{ claim: keep }])
      .respond(/record_voice_expiry/, [{ recorded: true }]);
    const { deps: d } = deps(
      provider({ keepAlive: vi.fn(async () => ({ expireTime: null })) }),
    );
    await keepVoicesAlive(fake.pool as any, d);
    expect(values(fake, /record_voice_expiry/)[0]![2]).toBe(
      oneYearAfter(T0).toISOString(),
    );
  });

  it("leaves a failed keep-alive for its lease to lapse", async () => {
    const fake = createFakePool()
      .respond(/keepalive_requested_at IS NOT NULL/, [{ id: V1, org_id: ORG }])
      .respond(/claim_voice_keepalive/, [{ claim: keep }]);
    const { deps: d, log } = deps(
      provider({
        keepAlive: vi.fn(async () => {
          throw new Error("429");
        }),
      }),
    );
    await expect(keepVoicesAlive(fake.pool as any, d)).resolves.toEqual({
      kept: 0,
      failed: 1,
    });
    expect(fake.find(/record_voice_expiry/)).toEqual([]);
    expect(log).toHaveBeenCalledWith({
      event: "voice_keepalive_failed",
      voice_id: V1,
    });
  });
});

describe("expireDueVoices", () => {
  it("expires ACTIVE voices past Google's date", async () => {
    const fake = createFakePool()
      .respond(/provider_expires_at<=statement_timestamp\(\)\s+ORDER/, [
        { id: V1, org_id: ORG },
      ])
      .respond(/expire_voice/, [{ expired: true }]);
    const { deps: d } = deps();
    await expect(expireDueVoices(fake.pool as any, d)).resolves.toEqual({
      expired: 1,
      failed: 0,
    });
    expect(values(fake, /SELECT expire_voice/)).toEqual([[ORG, V1]]);
  });
});

describe("maintainVoices", () => {
  it("runs the steps in order and bounds each by the batch", async () => {
    const fake = createFakePool().respond(/claim_voice_orphan_scan/, [
      { claimed: false },
    ]);
    const { deps: d } = deps(provider(), { batch: 3 });
    const result = await maintainVoices(fake.pool as any, d);
    expect(result).toEqual({
      candidates: { resolved: 0, failed: 0 },
      expired: { expired: 0, failed: 0 },
      purge: { purged: 0, failed: 0 },
      notices: { notified: 0, failed: 0 },
      keepalive: { kept: 0, failed: 0 },
      orphans: { scanned: false },
    });
    const selects = fake.calls.filter((c) => /LIMIT \$1/.test(c.text));
    expect(selects).toHaveLength(5);
    expect(selects.every((c) => c.values?.[0] === 3)).toBe(true);
    expect(
      selects.map(
        (c) =>
          c.text
            .match(
              /v.status='CANDIDATE'|provider_expires_at<=statement_timestamp\(\)\s+ORDER|PURGE_PENDING|expiry_notified_at IS NULL|keepalive_requested_at IS NOT NULL/,
            )?.[0]
            .split(/\s/)[0],
      ),
    ).toEqual([
      "v.status='CANDIDATE'",
      "provider_expires_at<=statement_timestamp()",
      "PURGE_PENDING",
      "expiry_notified_at",
      "keepalive_requested_at",
    ]);
  });

  it("skips paid keep-alives while generation is paused, and a failed step does not stop the rest", async () => {
    const fake = createFakePool().respond(
      /FROM voices v JOIN jobs/,
      new Error("boom"),
    );
    const { deps: d } = deps(provider(), { keepAlive: false });
    const result = await maintainVoices(fake.pool as any, d);
    expect(result.candidates).toEqual({ error: true });
    expect(result.purge).toEqual({ purged: 0, failed: 0 });
    expect(result.keepalive).toBeUndefined();
    expect(fake.find(/keepalive_requested_at IS NOT NULL/)).toEqual([]);
  });

  it("does nothing past the deadline", async () => {
    const fake = createFakePool();
    const { deps: d } = deps(provider(), { deadline: T0 });
    const result = await maintainVoices(fake.pool as any, d);
    expect(Object.values(result).every((v) => v === undefined)).toBe(true);
    expect(fake.calls).toEqual([]);
  });
});

describe("findOrphanVoices (untracked provider voices)", () => {
  const created = (hoursAgo: number) =>
    oneYearAfter(T0 - hoursAgo * 3_600_000).toISOString();
  const listed = (voiceId: string, displayName: string, hoursAgo = 48) => ({
    voiceId,
    model: "gemini-3.8-flash-tts",
    displayName,
    expireTime: created(hoursAgo),
    type: "prompted",
    description: null,
    gender: null,
    languageCode: null,
  });
  const ref = "0123456789abcdef0123456789abcdef-0";
  const voices = [
    listed("voice_orphan", `Warm narrator 1 #${ref}`),
    listed("voice_tracked", `Warm narrator 2 #${ref.replace(/0$/, "1")}`),
    listed("voice_fresh", `Warm narrator 3 #${ref.replace(/0$/, "2")}`, 2),
    listed("voice_studio", "Ember 2"),
    { ...listed("voice_noexpiry", `Old one #${ref}`), expireTime: null },
  ];
  const scanning = (claimed = true, tracked = ["voice_tracked"]) =>
    createFakePool()
      .respond(/claim_voice_orphan_scan/, [{ claimed }])
      .respond(/FROM voices WHERE provider_voice_id = ANY/, (c) =>
        (c.values?.[0] as string[])
          .filter((id) => tracked.includes(id))
          .map((id) => ({ provider_voice_id: id })),
      );
  const gemini = () =>
    provider({
      listPrompted: vi.fn(async function* () {
        yield* voices;
      }) as any,
    });

  it("logs marked voices without a voices row that are older than 24 h, and deletes nothing", async () => {
    const fake = scanning();
    const g = gemini();
    const { deps: d, log, store } = deps(g);

    const result = await findOrphanVoices(fake.pool as any, d);

    expect(result).toEqual({ scanned: true, listed: 5, orphans: 2 });
    expect(values(fake, /claim_voice_orphan_scan/)).toEqual([["gemini", 3600]]);
    // Only the marked voices are looked up.
    expect(values(fake, /provider_voice_id = ANY/)).toEqual([
      [["voice_orphan", "voice_tracked", "voice_fresh", "voice_noexpiry"]],
    ]);
    expect(log.mock.calls.map(([line]) => line)).toEqual([
      {
        event: "voice_orphan_found",
        voice_id: "voice_orphan",
        display_name: `Warm narrator 1 #${ref}`,
      },
      {
        event: "voice_orphan_found",
        voice_id: "voice_noexpiry",
        display_name: `Old one #${ref}`,
      },
    ]);
    expect(g.remove).not.toHaveBeenCalled();
    expect(g.get).not.toHaveBeenCalled();
    expect(store.objects.size).toBe(1);
    expect(
      fake.find(/claim_voice_purge|finish_voice_purge|UPDATE|DELETE/),
    ).toEqual([]);
  });

  it("does not list the provider while another scan holds the lease", async () => {
    const fake = scanning(false);
    const g = gemini();
    const { deps: d, log, openProvider } = deps(g);

    await expect(findOrphanVoices(fake.pool as any, d)).resolves.toEqual({
      scanned: false,
    });

    expect(openProvider).not.toHaveBeenCalled();
    expect(g.listPrompted).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it("starts no scan it cannot finish before the deadline", async () => {
    const fake = scanning();
    const { deps: d } = deps(gemini(), { deadline: T0 + 10_000 });

    await expect(findOrphanVoices(fake.pool as any, d)).resolves.toEqual({
      scanned: false,
    });
    expect(fake.calls).toEqual([]);
  });

  it("is bounded by the voices it inspects", async () => {
    const many = Array.from({ length: 600 }, (_, n) =>
      listed(`voice_m${n}`, `Many ${n} #${ref}`),
    );
    const listing = vi.fn(async function* () {
      yield* many;
    });
    const fake = scanning(true, []);
    const { deps: d, log } = deps(provider({ listPrompted: listing as any }));

    const result = await findOrphanVoices(fake.pool as any, d);

    expect(result).toEqual({ scanned: true, listed: 501, orphans: 500 });
    expect(log).toHaveBeenCalledTimes(500);
  });

  it("fails the step, not the run, when the provider list fails", async () => {
    const fake = scanning().respond(/LIMIT \$1/, []);
    const failing = provider({
      listPrompted: vi.fn(async function* () {
        yield* [];
        throw new VoiceProviderError("list", { kind: "page_limit" });
      }) as any,
    });
    const { deps: d } = deps(failing);

    const result = await maintainVoices(fake.pool as any, d);

    expect(result.orphans).toEqual({ error: true });
    expect(result.purge).toEqual({ purged: 0, failed: 0 });
  });

  it("finds nothing to report without a provider adapter", async () => {
    const fake = scanning();
    const { deps: d } = deps(provider(), {
      openProvider: vi.fn(async () => undefined),
    });

    await expect(findOrphanVoices(fake.pool as any, d)).resolves.toEqual({
      scanned: false,
    });
  });
});
