/* eslint-disable @typescript-eslint/no-explicit-any -- test fakes and spec-shaped fixtures */
/**
 * Helpers for voices.test.ts, admin-voices.test.ts and catalog.test.ts.
 *
 * voiceWorld() builds the phase2 app (assets.helpers phase2Caller) over a fake
 * pool that keeps a small voices table in memory. The fake answers the
 * statements of services/voice-design/routes.ts by their text and applies the
 * same visibility and state rules as migration 0023, so route behaviour can be
 * checked end to end without a database. The SQL itself is exercised against
 * Postgres by tests/phase3/voice-design-api.test.ts.
 */
import { vi } from "vitest";
import { BASE_CLAIMS, type EventOptions } from "./apigw.js";
import { phase2Caller } from "./assets.helpers.js";
import { createFakePool, type QueryCall } from "./fake-pool.js";

export const V = {
  USER: "10000000-0000-4000-8000-0000000000b1",
  ORG: "20000000-0000-4000-8000-0000000000b1",
  OTHER_ORG: "20000000-0000-4000-8000-0000000000b2",
  JOB: "50000000-0000-4000-8000-0000000000b1",
  ATTEMPT: "60000000-0000-4000-8000-0000000000b1",
  OTHER_JOB: "50000000-0000-4000-8000-0000000000b2",
  CAND1: "80000000-0000-4000-8000-000000000001",
  CAND2: "80000000-0000-4000-8000-000000000002",
  ACTIVE: "80000000-0000-4000-8000-000000000003",
  TRASHED: "80000000-0000-4000-8000-000000000004",
  GLOBAL: "80000000-0000-4000-8000-000000000005",
  GLOBAL_TRASHED: "80000000-0000-4000-8000-000000000006",
  FOREIGN: "80000000-0000-4000-8000-000000000007",
  NOTIFIED: "80000000-0000-4000-8000-000000000008",
  NO_PREVIEW: "80000000-0000-4000-8000-000000000009",
  MISSING: "80000000-0000-4000-8000-0000000000ff",
} as const;

export const T0 = "2026-12-01T10:00:00.000000Z";

/**
 * One stored voice: the contract's Voice plus the columns the fake needs.
 * `ordinal` is the stored, 0-based voices.ordinal; `out.ordinal` is the API's
 * 1-based variant number (null for GLOBAL voices).
 */
export type FakeVoice = {
  out: Record<string, any>;
  ordinal: number | null;
  org_id: string | null;
  attempt_id: string | null;
  preview_key: string | null;
  job_finished: boolean;
  restorable: boolean;
};

function voice(
  id: string,
  change: Partial<Record<string, any>> & {
    org?: string | null;
    preview?: string | null;
    job_finished?: boolean;
    restorable?: boolean;
  } = {},
): FakeVoice {
  const scope = change.scope ?? (change.org === null ? "global" : "org");
  const org = scope === "global" ? null : (change.org ?? V.ORG);
  const ordinal = scope === "global" ? null : (change.ordinal ?? 0);
  const job = scope === "global" ? null : (change.job_id ?? V.JOB);
  const providerId = change.voice_id ?? `voice_${id.slice(-4)}`;
  const preview =
    change.preview === null
      ? null
      : (change.preview ??
        (scope === "global"
          ? `global/voices/${providerId}/sample.wav`
          : `org/${org}/jobs/${job}/attempts/${V.ATTEMPT}/variants/${(ordinal ?? 0) + 1}/sample.wav`));
  const out = {
    id,
    voice_id: providerId,
    scope,
    status: change.status ?? "active",
    name: change.name ?? "Warm narrator",
    description:
      change.description ?? "A warm, calm narrator with a low, steady voice.",
    gender: "female",
    language_code: "en-US",
    base_voice: null,
    job_id: job,
    ordinal: ordinal === null ? null : ordinal + 1,
    created_at: T0,
    picked_at: null,
    candidate_until: scope === "global" ? null : "2026-12-08T10:00:00.000000Z",
    last_used_at: null,
    expires_at: "2027-12-01T10:00:00.000000Z",
    expiry_notified_at: change.expiry_notified_at ?? null,
    keepalive_requested_at: null,
    purge_after: change.purge_after ?? null,
    has_preview: preview !== null,
  };
  return {
    out,
    ordinal,
    org_id: org,
    attempt_id: scope === "global" ? null : V.ATTEMPT,
    preview_key: preview,
    job_finished: change.job_finished ?? true,
    restorable: change.restorable ?? true,
  };
}

export function baseVoices(): FakeVoice[] {
  return [
    voice(V.CAND1, { status: "candidate", ordinal: 0 }),
    voice(V.CAND2, { status: "candidate", ordinal: 1 }),
    voice(V.ACTIVE, { job_id: V.OTHER_JOB, name: "Kept voice" }),
    voice(V.TRASHED, {
      job_id: V.OTHER_JOB,
      ordinal: 1,
      status: "trashed",
      purge_after: "2026-12-20T10:00:00.000000Z",
    }),
    voice(V.NOTIFIED, {
      job_id: V.OTHER_JOB,
      ordinal: 2,
      expiry_notified_at: T0,
    }),
    voice(V.NO_PREVIEW, { job_id: V.OTHER_JOB, ordinal: 3, preview: null }),
    voice(V.GLOBAL, { org: null, voice_id: "voice_global1", name: "Ember" }),
    voice(V.GLOBAL_TRASHED, {
      org: null,
      voice_id: "voice_global2",
      status: "trashed",
      purge_after: "2026-12-20T10:00:00.000000Z",
    }),
    voice(V.FOREIGN, { org: V.OTHER_ORG, name: "Not yours" }),
  ];
}

const norm = (text: string) => String(text).replace(/\s+/g, " ").trim();

/**
 * A Voice row as the statement's own projection builds it from the stored
 * ordinal, so a projection that returns the raw 0-based column is caught.
 */
const voiceRow = (v: FakeVoice, text: string) => {
  const t = norm(text);
  const plusOne = t.includes(", ordinal + 1 AS ordinal,");
  if (!plusOne && !t.includes(", ordinal,"))
    throw new Error("the fake does not know this ordinal projection");
  const ordinal =
    v.ordinal === null ? null : plusOne ? v.ordinal + 1 : v.ordinal;
  return { ...v.out, ordinal };
};

/** 0023 visibility: own CANDIDATE/ACTIVE/TRASHED/PURGE_PENDING, or GLOBAL ACTIVE. */
const orgSees = (v: FakeVoice, org: string) =>
  (v.org_id === org &&
    ["candidate", "active", "trashed", "purge_pending"].includes(
      v.out.status,
    )) ||
  (v.out.scope === "global" && v.out.status === "active");
const adminSees = (v: FakeVoice) =>
  v.out.scope === "global" &&
  ["active", "trashed", "purge_pending"].includes(v.out.status);

export function voiceWorld(
  options: {
    role?: string;
    admin?: boolean;
    claims?: unknown;
    signWav?: ((key: string) => Promise<string>) | null;
    voices?: FakeVoice[];
    priceRows?: any[];
  } = {},
) {
  const fake = createFakePool();
  const voices = options.voices ?? baseVoices();
  const state = { role: options.role ?? "OWNER", admin: options.admin };
  const find = (id: unknown) => voices.find((v) => v.out.id === id);
  const signWav =
    options.signWav === null
      ? undefined
      : vi.fn(
          options.signWav ??
            (async (key: string) => `https://signer.test/bucket/${key}?sig=1`),
        );

  fake.respond(/FROM users WHERE issuer/, [
    { id: V.USER, org_id: V.ORG, is_active: true, email: null },
  ]);
  fake.respond(/FROM memberships m JOIN organizations/, (c: QueryCall) =>
    c.values?.[0] === V.ORG && c.values?.[1] === V.USER
      ? [{ role: state.role }]
      : [],
  );
  fake.respond(/FROM platform_admins/, () =>
    state.admin ? [{ "?column?": 1 }] : [],
  );
  fake.respond(/FROM pricing_rules r/, () => options.priceRows ?? []);

  // Reads.
  fake.respond(/count\(\*\)::int AS n FROM voices/, (c: QueryCall) => [
    {
      n: voices.filter(
        (v) =>
          v.org_id === c.values?.[0] &&
          ["candidate", "active", "trashed", "purge_pending"].includes(
            v.out.status,
          ),
      ).length,
    },
  ]);
  fake.respond(
    (c) =>
      /^SELECT id, provider_voice_id AS voice_id/.test(norm(c.text)) &&
      /ORDER BY created_at DESC/.test(c.text),
    (c: QueryCall) => {
      const t = norm(c.text);
      if (t.includes("WHERE scope = 'GLOBAL' AND status IN")) {
        const [status] = c.values as any[];
        return voices
          .filter(adminSees)
          .filter((v) => status === null || v.out.status === status)
          .map((v) => voiceRow(v, c.text));
      }
      const [org, status, job] = c.values as any[];
      const scope = t.includes("AND org_id = $1 AND")
        ? "org"
        : t.includes("AND scope = 'GLOBAL' AND ($2")
          ? "global"
          : "all";
      return voices
        .filter((v) => orgSees(v, org))
        .filter(
          (v) =>
            scope === "all" ||
            (scope === "org" ? v.org_id === org : v.out.scope === "global"),
        )
        .filter((v) => status === null || v.out.status === status)
        .filter((v) => job === null || v.out.job_id === job)
        .map((v) => voiceRow(v, c.text));
    },
  );
  fake.respond(
    (c) =>
      /^SELECT id, provider_voice_id AS voice_id/.test(norm(c.text)) &&
      !/ORDER BY/.test(c.text),
    (c: QueryCall) => {
      const global = /WHERE id = \$1 AND scope = 'GLOBAL'/.test(norm(c.text));
      const v = global ? find(c.values?.[0]) : find(c.values?.[1]);
      if (!v) return [];
      if (global) return adminSees(v) ? [voiceRow(v, c.text)] : [];
      return orgSees(v, c.values?.[0] as string) ? [voiceRow(v, c.text)] : [];
    },
  );
  fake.respond(/^SELECT scope, preview_key/, (c: QueryCall) => {
    const [org, id] = c.values as any[];
    const v = find(id);
    if (
      !v ||
      !(
        (v.org_id === org && ["candidate", "active"].includes(v.out.status)) ||
        (v.out.scope === "global" && v.out.status === "active")
      )
    )
      return [];
    return [
      {
        scope: v.out.scope.toUpperCase(),
        preview_key: v.preview_key,
        job_id: v.out.job_id,
        attempt_id: v.attempt_id,
        ordinal: v.ordinal,
        provider_voice_id: v.out.voice_id,
      },
    ];
  });
  fake.respond(/^SELECT scope, status,/, (c: QueryCall) => {
    const admin = c.values?.length === 1;
    const v = find(admin ? c.values?.[0] : c.values?.[1]);
    if (!v || !(admin ? adminSees(v) : orgSees(v, c.values?.[0] as string)))
      return [];
    return [
      {
        scope: v.out.scope.toUpperCase(),
        status: v.out.status.toUpperCase(),
        restorable: v.restorable,
        notified: v.out.expiry_notified_at !== null,
        expired: false,
        job_finished: v.job_finished,
      },
    ];
  });
  fake.respond(/^SELECT s\.id FROM voices s JOIN voices v/, (c: QueryCall) => {
    const [org, id] = c.values as any[];
    const v = find(id);
    if (!v || v.org_id !== org || v.out.status !== "candidate") return [];
    return voices
      .filter(
        (s) =>
          s.org_id === org &&
          s.out.job_id === v.out.job_id &&
          s.out.status === "candidate" &&
          s !== v,
      )
      .map((s) => ({ id: s.out.id }));
  });

  // The 0023 voice functions, reduced to their state rules.
  const own = (org: unknown, id: unknown) => {
    const v = find(id);
    return v && v.org_id === org ? v : undefined;
  };
  const global = (id: unknown) => {
    const v = find(id);
    return v && v.out.scope === "global" ? v : undefined;
  };
  const ok = (value: boolean) => [{ ok: value }];
  const fns: Record<string, (values: any[]) => boolean> = {
    rename_voice: ([org, id, name]) => {
      const v = own(org, id);
      if (!v || !["candidate", "active"].includes(v.out.status)) return false;
      v.out.name = name;
      return true;
    },
    pick_voice: ([org, id]) => {
      const v = own(org, id);
      if (!v || v.out.status !== "candidate" || !v.job_finished) return false;
      for (const s of voices)
        if (
          s.org_id === org &&
          s.out.job_id === v.out.job_id &&
          s.out.status === "candidate"
        )
          s.out.status = "purge_pending";
      v.out.status = "active";
      v.out.picked_at = "2026-12-02T10:00:00.000000Z";
      return true;
    },
    trash_voice: ([org, id]) => {
      const v = own(org, id);
      if (!v || v.out.status !== "active") return false;
      v.out.status = "trashed";
      v.out.purge_after = "2026-12-17T10:00:00.000000Z";
      return true;
    },
    restore_voice: ([org, id]) => {
      const v = own(org, id);
      if (!v || v.out.status !== "trashed" || !v.restorable) return false;
      v.out.status = "active";
      v.out.purge_after = null;
      return true;
    },
    keep_voice: ([org, id]) => {
      const v = own(org, id);
      if (!v || v.out.status !== "active" || !v.out.expiry_notified_at)
        return false;
      v.out.keepalive_requested_at ??= "2026-12-02T10:00:00.000000Z";
      return true;
    },
    rename_global_voice: ([, id, name]) => {
      const v = global(id);
      if (!v || v.out.status !== "active") return false;
      v.out.name = name;
      return true;
    },
    trash_global_voice: ([, id]) => {
      const v = global(id);
      if (!v || v.out.status !== "active") return false;
      v.out.status = "trashed";
      return true;
    },
    restore_global_voice: ([, id]) => {
      const v = global(id);
      if (!v || v.out.status !== "trashed") return false;
      v.out.status = "active";
      return true;
    },
    keep_global_voice: ([, id]) => {
      const v = global(id);
      return !!v && v.out.status === "active" && !!v.out.expiry_notified_at;
    },
    purge_global_voice: ([, id]) => {
      const v = global(id);
      if (!v || v.out.status !== "trashed") return false;
      v.out.status = "purge_pending";
      return true;
    },
  };
  for (const [name, run] of Object.entries(fns))
    fake.respond(new RegExp(`^SELECT ${name}\\(`), (c: QueryCall) =>
      ok(run(c.values as any[])),
    );

  const call = phase2Caller({
    pool: fake.pool as any,
    signWav,
    ...(options.claims !== undefined
      ? { currentClaims: () => options.claims }
      : { currentClaims: () => BASE_CLAIMS }),
  });
  return {
    fake,
    voices,
    state,
    signWav,
    find,
    call: (o: EventOptions) => call(o),
    /** Statements that call a 0023 voice function. */
    functionCalls: () =>
      fake.calls.filter((c) => /^SELECT \w+_voice\(/.test(norm(c.text))),
    voiceReads: () => fake.calls.filter((c) => /\bFROM voices\b/.test(c.text)),
  };
}

export const orgPath = (rest: string, org: string = V.ORG) =>
  `/v1/orgs/${org}${rest}`;
