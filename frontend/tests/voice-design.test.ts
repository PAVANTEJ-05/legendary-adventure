// Voice design in the UI (docs/plans/phase-6-voice-design.md): the pure rules in lib/design.ts, the voice routes
// and list in lib/voices.ts, the pick confirmation, and the mock API's voice design job and voice routes.
// Mock mode (the default), so the mock can be driven directly.
import assert from "node:assert/strict";
import test from "node:test";
import type { DesignForm, PickState, ServerVoice } from "../lib/design";

process.env.NEXT_PUBLIC_AUTH_MODE = "";

const design = await import("../lib/design");
const voices = await import("../lib/voices");
const { catalogPath } = await import("../lib/catalog");
const { currentDialog } = await import("../lib/dialogs");
const mock = await import("../lib/mock");
const { ApiError, errorText } = await import("../lib/api");

const RAVI = "10000000-0000-4000-8000-000000000002";
const ASHA = "10000000-0000-4000-8000-000000000001";
const RAVI_ORG = "20000000-0000-4000-8000-000000000002";
const V = (n: number) =>
  `60000000-0000-4000-8000-0000000000${String(n).padStart(2, "0")}`;
const DAY = 86400e3;

// The mock moves jobs and voices along by Date.now(); tests skip ahead instead of waiting.
const realNow = Date.now;
let skew = 0;
Date.now = () => realNow() + skew;
const skip = (ms: number) => {
  skew += ms;
};
const fresh = () => {
  skew = 0;
  mock.resetMock();
};

async function call(
  method: string,
  path: string,
  { body, user = RAVI, key }: { body?: any; user?: string; key?: string } = {},
) {
  const headers: Record<string, string> = { "x-dev-user": user };
  if (key) headers["Idempotency-Key"] = key;
  return mock.handle({ method, path, headers, body });
}
const org = (path: string) => `/v1/orgs/${RAVI_ORG}${path}`;

const MODEL = {
  id: "mock-voice-design",
  billing_unit: "voice",
  credits_per_unit: "1200",
  limits: {
    max_variants: 3,
    description: { min: 20, max: 1000 },
    name: { min: 1, max: 60 },
    org_voice_cap: 50,
  },
};
const LIMITS = design.designLimits(MODEL)!;
const n = (x: number) => x.toLocaleString();

const sv = (o: Partial<ServerVoice> = {}): ServerVoice => ({
  id: "v-1",
  voice_id: "voice_abc",
  scope: "org",
  status: "candidate",
  name: "Ember",
  description: "A warm voice",
  gender: null,
  language_code: "en-US",
  base_voice: null,
  job_id: "job-1",
  ordinal: 1,
  created_at: "2026-12-01T00:00:00.000Z",
  picked_at: null,
  candidate_until: null,
  last_used_at: null,
  expires_at: null,
  expiry_notified_at: null,
  keepalive_requested_at: null,
  purge_after: null,
  has_preview: true,
  ...o,
});

const form = (o: Partial<DesignForm> = {}): DesignForm => ({
  name: "Ember",
  description: "A warm, low voice with a soft Irish lilt.",
  gender: "",
  language_code: "en-US",
  base_voice: null,
  variants: 2,
  ...o,
});

// ---------------------------------------------------------------------------
// Catalog limits and the form

test("designLimits reads the price and every limit from the catalog model", () => {
  assert.deepEqual(LIMITS, {
    creditsPerUnit: "1200",
    maxVariants: 3,
    name: { min: 1, max: 60 },
    description: { min: 20, max: 1000 },
    orgVoiceCap: 50,
  });
  assert.equal(design.designLimits(null), null);
  assert.equal(design.designLimits({ credits_per_unit: "12.5" }), null);
  // A limit the catalog leaves out is the strictest choice: one variant.
  const bare = design.designLimits({ credits_per_unit: "900" })!;
  assert.equal(bare.maxVariants, 1);
  assert.equal(bare.orgVoiceCap, null);
  assert.deepEqual(design.variantChoices(bare), [1]);
});

test("variants: 1 to max, default 2 clamped to the catalog's max", () => {
  assert.deepEqual(design.variantChoices(LIMITS), [1, 2, 3]);
  assert.equal(design.defaultVariants(LIMITS), 2);
  assert.equal(design.defaultVariants({ ...LIMITS, maxVariants: 1 }), 1);
});

test("designProblem checks name 1-60, description 20-1000, language and variants", () => {
  assert.equal(design.designProblem(form(), LIMITS), null);
  assert.deepEqual(design.designProblem(form({ name: "   " }), LIMITS), {
    field: "name",
    message: "Give the voice a name.",
  });
  assert.equal(
    design.designProblem(form({ name: "x".repeat(61) }), LIMITS)?.message,
    "Keep the name to 60 characters or fewer (now 61).",
  );
  assert.equal(
    design.designProblem(form({ description: "Too short." }), LIMITS)?.message,
    "Describe the voice in at least 20 characters (now 10).",
  );
  assert.equal(
    design.designProblem(form({ description: "y".repeat(1001) }), LIMITS)
      ?.field,
    "description",
  );
  assert.equal(
    design.designProblem(form({ language_code: "" }), LIMITS)?.field,
    "language",
  );
  assert.equal(
    design.designProblem(form({ variants: 4 }), LIMITS)?.message,
    "Choose 1 to 3 variants.",
  );
  // Characters are code points of the trimmed text, as the server counts them.
  assert.equal(design.textLength("  🎙️ab  "), 4);
  assert.equal(
    design.designProblem(form({ name: "🎙".repeat(60) }), LIMITS),
    null,
  );
});

test("designRequest sends the contract's fields only, trimmed, without empty options", () => {
  assert.deepEqual(design.designRequest(form({ name: " Ember " })), {
    service: "voice_design",
    name: "Ember",
    description: "A warm, low voice with a soft Irish lilt.",
    language_code: "en-US",
    variants: 2,
  });
  assert.deepEqual(
    design.designRequest(form({ gender: "female", base_voice: "Kore" })),
    {
      service: "voice_design",
      name: "Ember",
      description: "A warm, low voice with a soft Irish lilt.",
      gender: "female",
      language_code: "en-US",
      base_voice: "Kore",
      variants: 2,
    },
  );
});

test("estimateLine shows the catalog price times the variants", () => {
  assert.equal(
    design.estimateLine("1200", 2),
    `${n(1200)} credits × 2 = ${n(2400)} credits`,
  );
  assert.equal(
    design.estimateLine("1200", 3),
    `${n(1200)} credits × 3 = ${n(3600)} credits`,
  );
  // Exact for integers beyond Number.MAX_SAFE_INTEGER.
  assert.equal(
    design.multiplyCredits("9007199254740993", 3),
    "27021597764222979",
  );
});

test("Design waits when the balance cannot hold every variant, is below zero, or 3 jobs are active", async () => {
  const audio = await import("../lib/audio");
  const price = design.multiplyCredits("1200", 3); // what a 3-variant design holds
  assert.deepEqual(
    audio.generationBlock({ balance: { available: "3599" }, needed: price }),
    { reason: "short", text: audio.shortText(price, "3599") },
  );
  assert.equal(
    audio.generationBlock({ balance: { available: "3600" }, needed: price }),
    null,
  );
  const below = { available: "-550", reserved: "0", last_overage: null };
  assert.equal(
    audio.generationBlock({ balance: below, needed: price })?.text,
    audio.negativeBalanceText(below),
  );
  assert.equal(
    audio.generationBlock({
      balance: { available: "9000" },
      needed: price,
      activeJobs: 3,
    })?.text,
    audio.ACTIVE_LIMIT_TEXT,
  );
  // The fallback for ACTIVE_JOB_EXISTS is the contract's text too
  assert.equal(
    errorText(new ApiError("x", { code: "ACTIVE_JOB_EXISTS" })),
    audio.ACTIVE_LIMIT_TEXT,
  );
});

// ---------------------------------------------------------------------------
// Results and picking

test("variantSlots places voices by ordinal; a missing one failed once the job is over", () => {
  const voicesOf = [sv({ id: "a", ordinal: 1 }), sv({ id: "c", ordinal: 3 })];
  assert.deepEqual(
    design.variantSlots(3, voicesOf, "COMPLETED").map((s) => s.state),
    ["ready", "failed", "ready"],
  );
  assert.deepEqual(
    design.variantSlots(3, voicesOf, "PROCESSING").map((s) => s.state),
    ["ready", "pending", "ready"],
  );
  const picked = [
    sv({ id: "a", ordinal: 1, status: "purge_pending" }),
    sv({ id: "b", ordinal: 2, status: "active" }),
  ];
  assert.deepEqual(
    design.variantSlots(2, picked, "COMPLETED").map((s) => s.state),
    ["deleted", "kept"],
  );
  // Without the requested count (after a reload), the highest ordinal sets it.
  assert.equal(design.variantSlots(0, voicesOf, "COMPLETED").length, 3);
});

test("variantSlots with 1-based ordinals 1 and 2 gives two ready slots and none failed", () => {
  const slots = design.variantSlots(
    2,
    [
      sv({ id: "a", ordinal: 1, status: "candidate" }),
      sv({ id: "b", ordinal: 2, status: "candidate" }),
    ],
    "COMPLETED",
  );
  assert.deepEqual(
    slots.map((s) => [s.ordinal, s.voice?.id, s.state]),
    [
      [1, "a", "ready"],
      [2, "b", "ready"],
    ],
  );
  assert.equal(slots.filter((s) => s.state === "failed").length, 0);
});

test("variantSlots treats a list with ordinal 0 as 0-based so no variant is hidden", () => {
  const slots = design.variantSlots(
    2,
    [
      sv({ id: "a", ordinal: 0, status: "candidate" }),
      sv({ id: "b", ordinal: 1, status: "candidate" }),
    ],
    "COMPLETED",
  );
  assert.deepEqual(
    slots.map((s) => [s.ordinal, s.voice?.id, s.state]),
    [
      [1, "a", "ready"],
      [2, "b", "ready"],
    ],
  );
  // Without the requested count, the shifted ordinals still set the length.
  assert.equal(
    design.variantSlots(
      0,
      [sv({ ordinal: 0 }), sv({ ordinal: 2 })],
      "COMPLETED",
    ).length,
    3,
  );
});

test("design wait copy names the 30–60 second wait", () => {
  assert.match(design.DESIGN_WAIT_NOTE, /30–60 seconds/);
  assert.match(design.DESIGN_WAIT_HINT, /30–60 seconds/);
});

test("requestedVariants prefers the job's count and falls back to the saved one", () => {
  const saved = { variants: 2 };
  assert.equal(design.requestedVariants({ variants: 3 }, saved), 3);
  assert.equal(design.requestedVariants({ variants: 1 }, saved), 1);
  // Older answers (or the 202 from starting the job) carry no count: the browser's copy is used.
  assert.equal(design.requestedVariants({}, saved), 2);
  assert.equal(design.requestedVariants(null, saved), 2);
  assert.equal(design.requestedVariants({ variants: null }, saved), 2);
  assert.equal(design.requestedVariants({ variants: 0 }, saved), 2);
  assert.equal(design.requestedVariants({ variants: "x" }, saved), 2);
  assert.equal(design.requestedVariants(null, null), 0);
  // The count reaches the slots: three requested, one made, two failed.
  const slots = design.variantSlots(
    design.requestedVariants({ variants: 3 }, saved),
    [sv({ ordinal: 1 })],
    "COMPLETED",
  );
  assert.deepEqual(
    slots.map((s) => s.state),
    ["ready", "failed", "failed"],
  );
});

test("errorText: Studio voices are read-only; voice design can be switched off", () => {
  assert.equal(
    errorText(
      new ApiError("backend text", { code: "VOICE_READ_ONLY", status: 403 }),
    ),
    "Studio voices are read-only.",
  );
  assert.equal(
    errorText(
      new ApiError("backend text", { code: "SERVICE_DISABLED", status: 503 }),
    ),
    "Voice design is turned off right now.",
  );
});

test("outcomeText: only created variants are charged", () => {
  assert.equal(
    design.outcomeText({ requested: 3, created: 0, perUnit: "1200" }),
    "No variant was created. You were not charged.",
  );
  assert.equal(
    design.outcomeText({
      requested: 2,
      created: 2,
      perUnit: "1200",
      charged: "2400",
    }),
    `All 2 variants are ready. Charged ${n(2400)} credits.`,
  );
  assert.equal(
    design.outcomeText({ requested: 3, created: 2, perUnit: "1200" }),
    `2 of 3 variants were created. Charged ${n(2400)} credits; the failed one costs nothing.`,
  );
});

test("pickPlan warns that the other variants are deleted for good", () => {
  const one = sv({ id: "a", ordinal: 1 });
  const two = sv({ id: "b", ordinal: 2 });
  const three = sv({ id: "c", ordinal: 3 });
  const plan = design.pickPlan(two, [three, one, two]);
  assert.deepEqual(
    plan.others.map((v) => v.id),
    ["a", "c"],
  );
  assert.equal(plan.title, 'Keep Variant 2 of "Ember"?');
  assert.match(plan.text, /deleted permanently/);
  assert.match(plan.text, /cannot be restored/);
  assert.deepEqual(plan.list, [
    "Variant 1: deleted permanently",
    "Variant 3: deleted permanently",
  ]);
  assert.equal(plan.ok, "Keep and delete 2 others");
  // Another job's candidates and voices already gone are not touched.
  const lone = design.pickPlan(one, [
    one,
    sv({ id: "x", job_id: "job-2", ordinal: 2 }),
    sv({ id: "y", ordinal: 3, status: "purge_pending" }),
  ]);
  assert.equal(lone.others.length, 0);
  assert.equal(lone.ok, "Keep this voice");
});

test("pickReducer: ask, confirm, done; cancel; a second click while picking is ignored", () => {
  const r = design.pickReducer;
  // Not assert.deepEqual on `s` itself: its assertion signature would narrow the state's type.
  const same = (a: PickState, b: PickState) => assert.deepEqual(a, b);
  let s: PickState = { phase: "idle" };
  s = r(s, { type: "ask", voiceId: "a" });
  same(s, { phase: "confirming", voiceId: "a" });
  same(r(s, { type: "cancel" }), { phase: "idle" });
  s = r(s, { type: "confirm" });
  same(s, { phase: "picking", voiceId: "a" });
  assert.equal(r(s, { type: "ask", voiceId: "b" }), s);
  assert.equal(r(s, { type: "cancel" }), s);
  const done = r(s, { type: "done", keptId: "a", deletedIds: ["b"] });
  same(done, { phase: "picked", keptId: "a", deletedIds: ["b"] });
  const failed = r(s, { type: "fail", message: "Nope" });
  same(failed, { phase: "error", voiceId: "a", message: "Nope" });
  // After an error the user can try again.
  assert.equal(r(failed, { type: "ask", voiceId: "a" }).phase, "confirming");
  // Out of order: confirm without a question does nothing.
  assert.deepEqual(r({ phase: "idle" }, { type: "confirm" }), {
    phase: "idle",
  });
});

test("confirmPick asks with the list and focuses Cancel; nothing to delete means no question", async () => {
  const one = sv({ id: "a", ordinal: 1 });
  const two = sv({ id: "b", ordinal: 2 });
  assert.equal(await voices.confirmPick(one, [one]), true);
  assert.equal(currentDialog(), null);
  const answer = voices.confirmPick(one, [one, two]);
  const req = currentDialog();
  assert.equal(req?.kind, "confirm");
  if (req?.kind !== "confirm") return;
  assert.deepEqual(req.list, ["Variant 2: deleted permanently"]);
  assert.equal(req.focus, "cancel");
  assert.equal(req.ok, "Keep and delete the other");
  req.resolve(false);
  assert.equal(await answer, false);
  assert.equal(currentDialog(), null);
});

// ---------------------------------------------------------------------------
// Countdowns, expiry and quota

test("timeLeft formats days, hours and minutes", () => {
  const now = Date.parse("2026-12-12T00:00:00Z");
  const at = (ms: number) => new Date(now + ms).toISOString();
  assert.equal(design.timeLeft(at(7 * DAY), now).text, "7 days");
  assert.equal(design.timeLeft(at(DAY + 5 * 3600e3), now).text, "1 day 5 h");
  assert.equal(
    design.timeLeft(at(5 * 3600e3 + 12 * 60e3), now).text,
    "5 h 12 min",
  );
  assert.equal(design.timeLeft(at(12 * 60e3 + 5e3), now).text, "12 min");
  assert.equal(design.timeLeft(at(30e3), now).text, "less than a minute");
  assert.equal(design.timeLeft(at(-1), now).expired, true);
  assert.equal(design.timeLeft(null, now).text, "");
});

test("candidateNote names the deadline and the variant kept automatically", () => {
  const now = Date.parse("2026-12-12T00:00:00Z");
  const until = new Date(now + 6 * DAY + 3600e3).toISOString();
  const group = [
    sv({ id: "b", ordinal: 2, candidate_until: until }),
    sv({ id: "c", ordinal: 3, candidate_until: until }),
  ];
  assert.equal(
    design.candidateNote(group, now),
    "Choose within 6 days. After that, Variant 2 is kept automatically and the others are deleted.",
  );
  assert.equal(
    design.candidateNote([group[0]], now),
    "Keep it within 6 days. After that it is kept automatically.",
  );
  assert.equal(design.candidateNote([], now), null);
});

test("expiry: a notice asks for a decision until Keep is requested; the countdown is to expires_at", () => {
  const now = Date.parse("2026-12-12T00:00:00Z");
  const notified = sv({
    status: "active",
    expiry_notified_at: "2026-12-10T00:00:00Z",
    expires_at: new Date(now + 26 * DAY).toISOString(),
  });
  assert.equal(design.needsKeepDecision(notified), true);
  assert.equal(
    design.needsKeepDecision({
      ...notified,
      keepalive_requested_at: "2026-12-11T00:00:00Z",
    }),
    false,
  );
  // An older keep does not answer a newer notice.
  assert.equal(
    design.needsKeepDecision({
      ...notified,
      keepalive_requested_at: "2025-12-01T00:00:00Z",
    }),
    true,
  );
  assert.equal(design.needsKeepDecision(sv({ status: "active" })), false);
  assert.deepEqual(design.expiryNote(notified, now), {
    expired: false,
    urgent: false,
    text: "Expires in 26 days unless you keep it.",
  });
  assert.equal(
    design.expiryNote(
      { ...notified, expires_at: new Date(now + 2 * DAY).toISOString() },
      now,
    ).urgent,
    true,
  );
});

test("Studio voices are editable only by admins; quota line and limit", () => {
  assert.equal(design.canEditVoice(sv({ scope: "org" }), false), true);
  assert.equal(design.canEditVoice(sv({ scope: "global" }), false), false);
  assert.equal(design.canEditVoice(sv({ scope: "global" }), null), false);
  assert.equal(design.canEditVoice(sv({ scope: "global" }), true), true);
  assert.equal(design.quotaLine(12, 50), "12 of 50 voices");
  assert.equal(design.overQuota(48, 50, 2), false);
  assert.equal(design.overQuota(49, 50, 2), true);
  assert.equal(design.overQuota(49, null, 3), false);
});

// ---------------------------------------------------------------------------
// lib/voices.ts

test("voiceRoute: org voices use the org routes, Studio voices the admin routes (admins only)", () => {
  const o = { org: RAVI_ORG, admin: false };
  const mine = { id: "v-1", scope: "org" as const };
  assert.deepEqual(voices.voiceRoute(mine, "rename", { ...o, name: "New" }), {
    method: "PATCH",
    path: `/v1/orgs/${RAVI_ORG}/voices/v-1`,
    body: { name: "New" },
  });
  for (const action of ["pick", "trash", "restore", "keep"] as const)
    assert.deepEqual(voices.voiceRoute(mine, action, o), {
      method: "POST",
      path: `/v1/orgs/${RAVI_ORG}/voices/v-1/${action}`,
    });
  assert.deepEqual(voices.voiceRoute(mine, "preview-url", o), {
    method: "GET",
    path: `/v1/orgs/${RAVI_ORG}/voices/v-1/preview-url`,
  });
  const studio = { id: "g-1", scope: "global" as const };
  assert.throws(() => voices.voiceRoute(studio, "trash", o), /admin/);
  assert.deepEqual(
    voices.voiceRoute(studio, "rename", { ...o, admin: true, name: "X" }),
    {
      method: "POST",
      path: "/v1/admin/voices/g-1/rename",
      body: { name: "X" },
    },
  );
  assert.deepEqual(voices.voiceRoute(studio, "keep", { ...o, admin: true }), {
    method: "POST",
    path: "/v1/admin/voices/g-1/keep",
  });
  assert.throws(
    () => voices.voiceRoute(studio, "pick", { ...o, admin: true }),
    /admin/,
  );
  // Anyone may play a Studio voice's sample.
  assert.equal(
    voices.voiceRoute(studio, "preview-url", o).path,
    `/v1/orgs/${RAVI_ORG}/voices/g-1/preview-url`,
  );
});

test("voiceListOf splits by status, orders your voices before Studio voices, keeps the quota", () => {
  const list = voices.voiceListOf([
    {
      voices: [
        sv({
          id: "g",
          scope: "global",
          status: "active",
          created_at: "2026-12-05T00:00:00Z",
        }),
        sv({ id: "o", status: "active", created_at: "2026-12-01T00:00:00Z" }),
      ],
      org_voice_count: 7,
      org_voice_cap: 50,
    },
    { voices: [sv({ id: "c2", ordinal: 2 }), sv({ id: "c1", ordinal: 1 })] },
    { voices: [sv({ id: "t", status: "trashed" })] },
  ]);
  assert.deepEqual(
    list.active.map((v) => v.id),
    ["o", "g"],
  );
  assert.deepEqual(
    list.candidates.map((v) => v.id),
    ["c1", "c2"],
  );
  assert.deepEqual(
    list.trashed.map((v) => v.id),
    ["t"],
  );
  assert.equal(list.count, 7);
  assert.equal(list.cap, 50);
});

test("fromServer: the picker's id is the provider voice id that TTS sends", () => {
  const v = voices.fromServer(sv({ id: "uuid-1", voice_id: "voice_xyz" }));
  assert.equal(v.id, "voice_xyz");
  assert.equal(v.designed, true);
  assert.equal(v.server?.id, "uuid-1");
  assert.match(voices.voiceMeta(v), /^Designed voice/);
  assert.match(
    voices.voiceMeta(voices.fromServer(sv({ scope: "global" }))),
    /^Studio voice/,
  );
});

test("a Studio voice with no description or language (imported) shows without them", async () => {
  const { languageName } = await import("../lib/format");
  const raw = sv({
    id: "g-null",
    voice_id: "voice_imported",
    scope: "global",
    status: "active",
    description: null,
    language_code: null,
  });
  const v = voices.fromServer(raw);
  assert.equal(v.description, "");
  assert.equal(v.lang, "");
  assert.equal(voices.voiceMeta(v), "Studio voice");
  assert.equal(languageName(raw.language_code), "");
  const list = voices.voiceListOf([
    {
      voices: [raw, sv({ id: "o", status: "active", language_code: "en-US" })],
    },
  ]);
  assert.deepEqual(list.active.map((x) => x.id).sort(), ["g-null", "o"]);
  assert.equal(design.canEditVoice(raw, false), false);
  assert.equal(design.canEditVoice(raw, true), true);
});

test("catalogPath is per organization once one is chosen", () => {
  assert.equal(catalogPath(null), "/v1/catalog");
  assert.equal(catalogPath(RAVI_ORG), `/v1/orgs/${RAVI_ORG}/catalog`);
});

// ---------------------------------------------------------------------------
// Mock API

test("mock catalog: voice_design at 1200 credits per voice with the contract's limits; bgm, not music", async () => {
  fresh();
  const { status, data } = await call("GET", org("/catalog"));
  assert.equal(status, 200);
  const vd = data.services.find((s: any) => s.service === "voice_design");
  assert.equal(vd.enabled, true);
  assert.equal(vd.models[0].credits_per_unit, "1200");
  assert.equal(vd.models[0].billing_unit, "voice");
  assert.deepEqual(vd.models[0].limits, MODEL.limits);
  const names = data.services.map((s: any) => s.service);
  assert.ok(names.includes("bgm"));
  assert.ok(!names.includes("music"));
});

test("mock estimate: 1200 × variants; checks the limits and the base voice", async () => {
  fresh();
  const body = design.designRequest(form({ variants: 3 }));
  const est = await call("POST", org("/estimates"), { body });
  assert.equal(est.status, 200);
  assert.deepEqual(est.data, {
    estimated_credits: "3600",
    maximum_credits: "3600",
    estimated_output_ms: null,
    per_item_credits: "1200",
    variants: 3,
  });
  const short = await call("POST", org("/estimates"), {
    body: { ...body, description: "Too short" },
  });
  assert.equal(short.status, 400);
  assert.equal(short.data.error.code, "VALIDATION_FAILED");
  const builtIn = await call("POST", org("/estimates"), {
    body: { ...body, base_voice: "kore" },
  });
  assert.equal(builtIn.status, 200);
  const designed = await call("POST", org("/estimates"), {
    body: { ...body, base_voice: "voice_mock4" },
  });
  assert.equal(designed.status, 200);
  const unknown = await call("POST", org("/estimates"), {
    body: { ...body, base_voice: "voice_nope" },
  });
  assert.equal(unknown.status, 400);
  assert.match(unknown.data.error.message, /base voice/);
});

async function startDesign(description: string, variants: number) {
  const body = design.designRequest(form({ description, variants }));
  const est = await call("POST", org("/estimates"), { body });
  return call("POST", org("/jobs"), {
    body: { ...body, max_authorized_credits: est.data.maximum_credits },
    key: crypto.randomUUID(),
  });
}
const balance = async () =>
  Number((await call("GET", org("/credits/balance"))).data.available);

test("mock job: one voice per variant, charged 1200 each, candidates for 7 days", async () => {
  fresh();
  const before = await balance();
  const job = await startDesign("A warm, low voice with a soft lilt.", 3);
  assert.equal(job.status, 202);
  assert.equal(job.data.service, "voice_design");
  assert.equal(job.data.reserved_credits, "3600");
  assert.equal(await balance(), before - 3600);
  skip(10e3);
  const done = (await call("GET", org(`/jobs/${job.data.job_id}`))).data;
  assert.equal(done.status, "COMPLETED");
  assert.equal(done.charged_credits, "3600");
  assert.equal(done.variants, 3); // as the backend: voice_design jobs carry the requested count
  const listed = (await call("GET", org("/jobs"))).data.items;
  assert.equal(listed.find((j: any) => j.id === job.data.job_id).variants, 3);
  assert.ok(
    listed
      .filter((j: any) => j.service !== "voice_design")
      .every((j: any) => !("variants" in j)),
  );
  const list = (
    await call("GET", org(`/voices?scope=org&job_id=${job.data.job_id}`))
  ).data;
  assert.deepEqual(list.voices.map((v: any) => [v.ordinal, v.status]).sort(), [
    [1, "candidate"],
    [2, "candidate"],
    [3, "candidate"],
  ]);
  const v = list.voices[0];
  assert.match(v.voice_id, /^voice_/);
  assert.equal(v.scope, "org");
  assert.ok(Date.parse(v.candidate_until) - Date.now() > 6.9 * DAY);
  assert.equal("org_id" in v, false);
  assert.equal(await balance(), before - 3600);
  const url = await call("GET", org(`/voices/${v.id}/preview-url`));
  assert.match(url.data.url, /^blob:/);
});

test("mock job: a failed variant is not charged; all failed releases everything", async () => {
  fresh();
  const before = await balance();
  const partial = await startDesign("A partial test voice, deep and slow.", 3);
  skip(10e3);
  const p = (await call("GET", org(`/jobs/${partial.data.job_id}`))).data;
  assert.equal(p.status, "COMPLETED");
  assert.equal(p.charged_credits, "2400");
  assert.equal(await balance(), before - 2400);
  const failed = await startDesign("This one should fail, every time.", 2);
  skip(10e3);
  const f = (await call("GET", org(`/jobs/${failed.data.job_id}`))).data;
  assert.equal(f.status, "FAILED");
  assert.equal(f.charged_credits, null);
  assert.equal(await balance(), before - 2400);
  const none = (await call("GET", org(`/voices?job_id=${failed.data.job_id}`)))
    .data;
  assert.equal(none.voices.length, 0);
});

test("mock job: max_authorized_credits below the estimate and a missing key are refused", async () => {
  fresh();
  const body = design.designRequest(form());
  const low = await call("POST", org("/jobs"), {
    body: { ...body, max_authorized_credits: "1200" },
    key: "k-low",
  });
  assert.equal(low.status, 409);
  assert.equal(low.data.error.code, "AUTHORIZATION_TOO_LOW");
  assert.equal(low.data.error.details.required, "2400");
  const nokey = await call("POST", org("/jobs"), {
    body: { ...body, max_authorized_credits: "2400" },
  });
  assert.equal(nokey.status, 400);
});

test("mock: up to 3 active jobs per org across services", async () => {
  fresh(); // Ravi's seeded TTS job is still running
  const a = await startDesign("A first voice for the concurrency test.", 1);
  const b = await startDesign("A second voice for the concurrency test.", 1);
  assert.equal(a.status, 202);
  assert.equal(b.status, 202);
  const c = await startDesign("A third voice for the concurrency test.", 1);
  assert.equal(c.status, 409);
  assert.equal(c.data.error.code, "ACTIVE_JOB_EXISTS");
});

test("mock pick: keeps one, the job's other candidates are deleted for good", async () => {
  fresh();
  const pick = await call("POST", org(`/voices/${V(7)}/pick`));
  assert.equal(pick.status, 200);
  assert.equal(pick.data.kept.id, V(7));
  assert.equal(pick.data.kept.status, "active");
  assert.ok(pick.data.kept.picked_at);
  assert.deepEqual(pick.data.deleted_ids, [V(6)]);
  const again = await call("POST", org(`/voices/${V(6)}/pick`));
  assert.equal(again.data.error.code, "INVALID_STATE");
  skip(5e3);
  const candidates = (await call("GET", org("/voices?status=candidate"))).data;
  assert.equal(candidates.voices.length, 0);
  const gone = await call("GET", org(`/voices/${V(6)}`));
  assert.equal(gone.status, 404);
});

test("mock: 7 days without a pick keeps the lowest variant", async () => {
  fresh();
  skip(6 * DAY);
  const six = (await call("GET", org(`/voices/${V(6)}`))).data;
  assert.equal(six.status, "active");
  const seven = await call("GET", org(`/voices/${V(7)}`));
  assert.ok(seven.status === 404 || seven.data.status === "purge_pending");
});

test("mock voices: list, quota, trash and restore, rename", async () => {
  fresh();
  const all = (await call("GET", org("/voices"))).data;
  assert.equal(all.org_voice_cap, 50);
  assert.equal(all.org_voice_count, 5); // 2 active, 2 candidates, 1 in Trash
  assert.ok(all.voices.some((v: any) => v.scope === "global"));
  const studio = (await call("GET", org("/voices?scope=global"))).data;
  assert.ok(studio.voices.every((v: any) => v.scope === "global"));

  const trashed = await call("POST", org(`/voices/${V(4)}/trash`));
  assert.equal(trashed.data.status, "trashed");
  assert.ok(Date.parse(trashed.data.purge_after) - Date.now() > 14.9 * DAY);
  const restored = await call("POST", org(`/voices/${V(4)}/restore`));
  assert.equal(restored.data.status, "active");
  assert.equal(restored.data.purge_after, null);

  const renamed = await call("PATCH", org(`/voices/${V(4)}`), {
    body: { name: "Radio host" },
  });
  assert.equal(renamed.data.name, "Radio host");
  const long = await call("PATCH", org(`/voices/${V(4)}`), {
    body: { name: "x".repeat(61) },
  });
  assert.equal(long.status, 400);

  // Trash empties after 15 days.
  skip(13 * DAY);
  const left = (await call("GET", org("/voices?status=trashed"))).data;
  assert.equal(left.voices.length, 0);
});

test("mock Studio voices: members cannot change them; admins use the admin routes", async () => {
  fresh();
  // As the backend: 403 VOICE_READ_ONLY on the org routes, for every action.
  for (const action of ["trash", "restore", "keep", "pick"]) {
    const denied = await call("POST", org(`/voices/${V(1)}/${action}`));
    assert.equal(denied.status, 403, action);
    assert.equal(denied.data.error.code, "VOICE_READ_ONLY", action);
  }
  const rename = await call("PATCH", org(`/voices/${V(1)}`), {
    body: { name: "Mine now" },
  });
  assert.equal(rename.status, 403);
  assert.equal(rename.data.error.code, "VOICE_READ_ONLY");
  const unchanged = (await call("GET", org(`/voices/${V(1)}`))).data;
  assert.notEqual(unchanged.name, "Mine now");
  const notAdmin = await call("GET", "/v1/admin/voices");
  assert.equal(notAdmin.status, 403);
  const admin = await call("POST", `/v1/admin/voices/${V(1)}/rename`, {
    user: ASHA,
    body: { name: "Studio Narrator Two" },
  });
  assert.equal(admin.status, 200);
  assert.equal(admin.data.name, "Studio Narrator Two");
  const list = await call("GET", "/v1/admin/voices", { user: ASHA });
  assert.equal(list.data.voices.length, 3);
});

test("mock expiry: Keep is requested, then the clock resets to a year and the question goes away", async () => {
  fresh();
  const before = (await call("GET", org(`/voices/${V(5)}`))).data;
  assert.ok(design.needsKeepDecision(before));
  const kept = await call("POST", org(`/voices/${V(5)}/keep`));
  assert.ok(kept.data.keepalive_requested_at);
  assert.equal(design.needsKeepDecision(kept.data), false);
  skip(5e3);
  const after = (await call("GET", org(`/voices/${V(5)}`))).data;
  assert.equal(after.expiry_notified_at, null);
  assert.ok(Date.parse(after.expires_at) - Date.now() > 364 * DAY);
});

test("mock expiry: a voice 60 days from expiry gets its notice", async () => {
  fresh();
  skip(310 * DAY); // the radio host expires in 364 days
  const v = (await call("GET", org(`/voices/${V(4)}`))).data;
  assert.ok(v.expiry_notified_at);
  assert.ok(design.needsKeepDecision(v));
});
