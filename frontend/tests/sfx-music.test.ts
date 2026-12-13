// Sound effects and Music in the UI (docs/plans/phase-8-sfx-music.md, API contract): catalog gating, the pure
// rules in lib/audio.ts, the request bodies the hosted adapter (lib/backend.ts) sends, the mock API's flow, and
// the production catalog passing sfx and bgm through from the backend.
// The production workspace is configured here (as in production-workspace.test.ts); the mock API does not depend
// on the mode, so it is driven directly.
import assert from "node:assert/strict";
import test from "node:test";

process.env.NEXT_PUBLIC_AUTH_MODE = "cognito";
process.env.NEXT_PUBLIC_API_URL = "https://prod-api.example.com";
process.env.NEXT_PUBLIC_PRODUCTION_WORKSPACE = "true";
process.env.NEXT_PUBLIC_PRODUCTION_ORIGIN = "https://film.example.com";

const audio = await import("../lib/audio");
const { serviceEnabled } = await import("../lib/catalog");
const { handle } = await import("../lib/backend");
const { localCatalog } = await import("../lib/gemini-tts");
const mock = await import("../lib/mock");
const notifications = await import("../lib/notifications");

const ORG = "20000000-0000-4000-8000-000000000001";
const PROJECT = "30000000-0000-4000-8000-000000000001";
const RAVI = "10000000-0000-4000-8000-000000000002";
const RAVI_ORG = "20000000-0000-4000-8000-000000000002";
const SEED = "bytedance-seed/seed-audio-1-5";

const sfxService = (enabled = true) => ({
  service: "sfx",
  enabled,
  models: [
    {
      id: SEED,
      label: "Seed Audio 1.5",
      summary: "Sound effects from a description",
      billing_unit: "minute",
      credits_per_unit: "2200",
      limits: {
        prompt: { min: 3, max: 1000 },
        max_output_ms: 30000,
        duration_seconds: { min: 1, max: 40 },
        padding_seconds: 5,
      },
    },
  ],
});
const bgmService = (enabled = true) => ({
  service: "bgm",
  enabled,
  models: [
    {
      id: SEED,
      label: "Seed Audio 1.5",
      summary: "Music from a description",
      billing_unit: "minute",
      credits_per_unit: "2200",
      limits: {
        prompt: { min: 3, max: 10000 },
        max_output_ms: 45000,
        duration_seconds: { min: 20, max: 180 },
        padding_seconds: 10,
      },
    },
  ],
});

function onProductionOrigin(t: { after: (fn: () => void) => void }) {
  Object.defineProperty(globalThis, "location", {
    value: { protocol: "https:", origin: "https://film.example.com" },
    configurable: true,
  });
  t.after(() => Reflect.deleteProperty(globalThis, "location"));
}

type Sent = { path: string; method?: string; body?: any; headers?: any };

/** lib/backend.ts handle() with a fake backend that records each request and answers `reply`. */
async function hosted(
  method: string,
  path: string,
  body?: any,
  reply: (sent: Sent) => { status: number; data: any } = () => ({
    status: 200,
    data: {},
  }),
) {
  const sent: Sent[] = [];
  const res = await handle({
    method,
    path,
    headers: { Authorization: "Bearer t", "Idempotency-Key": "k-1" },
    body,
    fetchRaw: async (p, opts) => {
      const s = { path: p, ...opts };
      sent.push(s);
      return reply(s);
    },
  });
  return { res, sent };
}

// ---------------------------------------------------------------------------
// Catalog gating

test("pages: /sfx uses the sfx service and /music the backend's bgm", () => {
  assert.equal(audio.AUDIO_PAGES.sfx.service, "sfx");
  assert.equal(audio.AUDIO_PAGES.music.service, "bgm");
  assert.equal(audio.AUDIO_PAGES.sfx.clip, "Sound effect");
  assert.equal(audio.AUDIO_PAGES.music.clip, "Music");
});

test("gating: a page is available only when its catalog entry is enabled and has a model", () => {
  const on = { services: [sfxService(true), bgmService(true)] };
  assert.equal(serviceEnabled(on, "sfx"), true);
  assert.equal(serviceEnabled(on, "bgm"), true);
  const off = { services: [sfxService(false), bgmService(false)] };
  assert.equal(serviceEnabled(off, "sfx"), false);
  assert.equal(serviceEnabled(off, "bgm"), false);
  assert.equal(
    serviceEnabled({ services: [{ ...sfxService(true), models: [] }] }, "sfx"),
    false,
  );
  assert.equal(serviceEnabled({ services: [] }, "sfx"), false);
  assert.equal(serviceEnabled(null, "bgm"), false);
  // "music" is the route, not a service
  assert.equal(serviceEnabled(on, "music"), false);
});

// ---------------------------------------------------------------------------
// Pure rules

test("limits: from the catalog model; none without a price", () => {
  const sfx = audio.audioLimits(sfxService().models[0], audio.AUDIO_PAGES.sfx);
  assert.deepEqual(sfx, {
    creditsPerUnit: "2200",
    prompt: { min: 3, max: 1000 },
    maxOutputMs: 30000,
    duration: { min: 1, max: 40 },
  });
  const bgm = audio.audioLimits(
    bgmService().models[0],
    audio.AUDIO_PAGES.music,
  );
  assert.equal(bgm?.maxOutputMs, 45000);
  // Music prompts take up to 10 000 characters
  assert.deepEqual(bgm?.prompt, { min: 3, max: 10000 });
  // A limit the catalog leaves out falls back to the page's cut
  assert.equal(
    audio.audioLimits({ credits_per_unit: "2200" }, audio.AUDIO_PAGES.music)
      ?.maxOutputMs,
    45000,
  );
  assert.equal(audio.audioLimits(null), null);
  assert.equal(audio.audioLimits({ credits_per_unit: "x" }), null);
});

test("prompt: trimmed length within the catalog's min and max", () => {
  const limits = audio.audioLimits(sfxService().models[0])!;
  assert.equal(audio.promptLength("  rain  "), 4);
  assert.match(audio.promptProblem("", limits)!, /Describe/);
  assert.match(audio.promptProblem("  ab ", limits)!, /at least 3/);
  assert.equal(audio.promptProblem("rain", limits), null);
  assert.equal(audio.promptProblem("x".repeat(1000), limits), null);
  assert.match(
    audio.promptProblem("x".repeat(1001), limits)!,
    /1,000 characters or fewer/,
  );
});

test("request: service, trimmed prompt and the project only when there is one", () => {
  assert.deepEqual(audio.audioRequest("sfx", "  door creak ", PROJECT), {
    service: "sfx",
    prompt: "door creak",
    project_id: PROJECT,
  });
  assert.deepEqual(audio.audioRequest("bgm", "lo-fi", null), {
    service: "bgm",
    prompt: "lo-fi",
  });
});

const fmt = (n: number) => n.toLocaleString();

test("estimate line: the hold, its length, the per-minute price and the maximum; the catalog price before an estimate", () => {
  const limits = audio.audioLimits(sfxService().models[0])!;
  assert.equal(
    audio.audioEstimateLine(limits, {
      estimated_credits: "1100",
      maximum_credits: "13200",
      credits_per_minute: "2200",
      max_output_ms: 30000,
      provider_max_output_ms: 360000,
    }),
    `Reserves ${fmt(1100)} credits for 30 s. Longer clips are charged ${fmt(2200)} credits/min, up to ${fmt(13200)}.`,
  );
  const music = audio.audioLimits(
    bgmService().models[0],
    audio.AUDIO_PAGES.music,
  )!;
  assert.equal(
    audio.audioEstimateLine(music, {
      estimated_credits: "1650",
      maximum_credits: "13200",
      credits_per_minute: "2200",
      max_output_ms: 45000,
    }),
    `Reserves ${fmt(1650)} credits for 45 s. Longer clips are charged ${fmt(2200)} credits/min, up to ${fmt(13200)}.`,
  );
  // The held length falls back to the catalog's
  assert.match(
    audio.audioEstimateLine(music, {
      estimated_credits: "1650",
      maximum_credits: "13200",
    }),
    /for 45 s\./,
  );
  assert.equal(
    audio.audioEstimateLine(limits, null),
    `Charged ${fmt(2200)} credits/min of the clip.`,
  );
});

test("credits: short only when the balance is below the hold", () => {
  assert.equal(audio.shortOfCredits("1099", "1100"), true);
  assert.equal(audio.shortOfCredits("1100", "1100"), false);
  assert.equal(audio.shortOfCredits("99999999999999999999", "1100"), false);
  assert.equal(audio.shortOfCredits(undefined, "1100"), false);
  assert.equal(audio.shortOfCredits("10", null), false);
  // Below zero is short of any hold
  assert.equal(audio.shortOfCredits("-550", "1100"), true);
  assert.equal(audio.shortOfCredits(-1, "1100"), true);
});

test("credits: the hold, not the maximum, is what the balance must cover", () => {
  const est = {
    estimated_credits: "1100",
    maximum_credits: "13200",
  };
  // 5,000 covers the 1,100 hold though not the 13,200 maximum: the job can start
  assert.equal(audio.shortOfCredits("5000", est.estimated_credits), false);
  assert.equal(audio.shortOfCredits("1099", est.estimated_credits), true);
  assert.equal(
    audio.shortText(est.estimated_credits, "1099"),
    `Not enough credits. This needs ${fmt(1100)} to start, you have ${fmt(1099)}.`,
  );
  assert.equal(
    audio.shortText("1650", "-2100"),
    `Not enough credits. This needs ${fmt(1650)} to start, you have ${fmt(-2100)}.`,
  );
});

test("overage: told only when the charge is above the hold, with the extra and the held length", () => {
  assert.equal(
    audio.overageText(
      { reserved_credits: "1100", charged_credits: "1650" },
      30000,
    ),
    "This clip came out longer than the 30 s reserved, so 550 more credits were charged.",
  );
  assert.equal(
    audio.overageText(
      { reserved_credits: "1650", charged_credits: "4650" },
      45000,
    ),
    `This clip came out longer than the 45 s reserved, so ${fmt(3000)} more credits were charged.`,
  );
  // Equal, smaller or not charged yet: nothing extra to say
  assert.equal(
    audio.overageText(
      { reserved_credits: "1100", charged_credits: "1100" },
      30000,
    ),
    null,
  );
  assert.equal(
    audio.overageText(
      { reserved_credits: "1100", charged_credits: "400" },
      30000,
    ),
    null,
  );
  assert.equal(
    audio.overageText(
      { reserved_credits: "1100", charged_credits: null },
      30000,
    ),
    null,
  );
});

test("balance: below zero is recognised and keeps its sign when shown", () => {
  assert.equal(audio.balanceNegative("-550"), true);
  assert.equal(audio.balanceNegative("-99999999999999999999"), true);
  assert.equal(audio.balanceNegative(-1), true);
  assert.equal(audio.balanceNegative("0"), false);
  assert.equal(audio.balanceNegative("-0"), false);
  assert.equal(audio.balanceNegative("5070"), false);
  assert.equal(audio.balanceNegative(undefined), false);
  assert.equal(audio.balanceNegative("x"), false);
  assert.match(
    audio.shortText("1100", "-1234"),
    new RegExp(`you have ${fmt(-1234)}\\.$`),
  );
  assert.ok(fmt(-1234).startsWith("-"));
});

test("balance tooltip: the last extra-length charge and a balance below zero", () => {
  const overage = (service: string, credits = "550") => ({
    job_id: "j-1",
    service,
    credits,
    created_at: "2026-12-12T10:00:00.000Z",
  });
  const ABOVE =
    "A Sound effect clip came out longer than reserved, so 550 more credits were charged.";
  const BELOW = "Your balance is below zero; top up to keep generating.";
  assert.deepEqual(
    audio.balanceNotes({ available: "3000", last_overage: overage("sfx") }),
    [ABOVE],
  );
  assert.deepEqual(
    audio.balanceNotes({
      available: "-2100",
      last_overage: overage("bgm", "3000"),
    }),
    [
      `A Music clip came out longer than reserved, so ${fmt(3000)} more credits were charged.`,
      BELOW,
    ],
  );
  // Below zero without a recent extra charge (older than 30 days)
  assert.deepEqual(
    audio.balanceNotes({ available: "-10", last_overage: null }),
    [BELOW],
  );
  assert.deepEqual(
    audio.balanceNotes({ available: "3000", last_overage: null }),
    [],
  );
  assert.deepEqual(audio.balanceNotes({ available: "3000" }), []);
  assert.deepEqual(audio.balanceNotes(null), []);
});

test("paused: 503 PROVIDER_UNAVAILABLE shows the backend's message, else the fixed one", () => {
  assert.equal(
    audio.AUDIO_PAUSED,
    "Sound effects and Music are temporarily unavailable. Try again in 15 minutes or contact your admin.",
  );
  assert.equal(
    audio.audioPausedText({ message: "Paused for maintenance until 14:00." }),
    "Paused for maintenance until 14:00.",
  );
  assert.equal(audio.audioPausedText({ message: "" }), audio.AUDIO_PAUSED);
  assert.equal(
    audio.audioPausedText({ message: "Request failed with status 503." }),
    audio.AUDIO_PAUSED,
  );
  assert.equal(audio.audioPausedText(null), audio.AUDIO_PAUSED);
});

test("clip: the job's asset_id, else the listed asset with the job's id", () => {
  assert.equal(audio.jobClip({ id: "j1", asset_id: "a0" }, []), "a0");
  const items = [
    { id: "a1", job_id: "j0" },
    { id: "a2", job_id: "j1" },
  ];
  assert.equal(audio.jobClip({ id: "j1", asset_id: null }, items), "a2");
  assert.equal(audio.jobClip({ id: "j9" }, items), null);
});

// ---------------------------------------------------------------------------
// Hosted adapter (lib/backend.ts): request bodies and answers

test("hosted estimate: only the contract's fields; answer in the UI's shape", async () => {
  const { res, sent } = await hosted(
    "POST",
    `/v1/orgs/${ORG}/estimates`,
    {
      service: "sfx",
      prompt: "door creak",
      project_id: PROJECT,
      model: "ignored",
    },
    () => ({
      status: 200,
      data: {
        estimated_credits: "1100",
        max_credits: "13200",
        pricing_version: 1,
        credits_per_minute: "2200",
        max_output_ms: 30000,
        provider_max_output_ms: 360000,
      },
    }),
  );
  assert.equal(sent.length, 1);
  assert.equal(sent[0].path, `/v1/orgs/${ORG}/estimates`);
  assert.deepEqual(sent[0].body, {
    service: "sfx",
    prompt: "door creak",
    project_id: PROJECT,
  });
  assert.equal(sent[0].headers["Idempotency-Key"], undefined);
  assert.equal(res.status, 200);
  assert.deepEqual(res.data, {
    estimated_credits: "1100",
    maximum_credits: "13200",
    estimated_output_ms: null,
    credits_per_minute: "2200",
    max_output_ms: 30000,
    provider_max_output_ms: 360000,
  });
});

test("hosted job: the estimate body plus max_authorized_credits, with the Idempotency-Key", async () => {
  const { res, sent } = await hosted(
    "POST",
    `/v1/orgs/${ORG}/jobs`,
    { service: "bgm", prompt: "lo-fi beat", max_authorized_credits: 13200 },
    () => ({
      status: 202,
      data: {
        job_id: "j-1",
        status: "ACCEPTED",
        reserved_credits: "1650",
        service: "bgm",
      },
    }),
  );
  assert.deepEqual(sent[0].body, {
    service: "bgm",
    prompt: "lo-fi beat",
    max_authorized_credits: "13200",
  });
  assert.equal(sent[0].headers["Idempotency-Key"], "k-1");
  assert.equal(sent[0].headers.Authorization, "Bearer t");
  assert.equal(res.status, 202);
  assert.deepEqual(res.data, {
    job_id: "j-1",
    status: "ACCEPTED",
    reserved_credits: "1650",
    service: "bgm",
  });
});

test("hosted jobs: the status filter is passed on, for the account's active-job count", async () => {
  const { sent } = await hosted(
    "GET",
    `/v1/orgs/${ORG}/jobs?status=ACCEPTED,PROCESSING&limit=20`,
    undefined,
    () => ({ status: 200, data: { items: [], next_cursor: null } }),
  );
  assert.match(sent[0].path, /[?&]status=ACCEPTED%2CPROCESSING(&|$)/);
});

test("hosted clips: a speech clip keeps its voices; sound effects and music have none", async () => {
  const voices = [
    { speaker: "host", voice_id: "Kore" },
    { speaker: "guest", voice_id: "voice_abc123" },
  ];
  const { res } = await hosted(
    "GET",
    `/v1/orgs/${ORG}/assets?service=tts,sfx,bgm&limit=30`,
    undefined,
    () => ({
      status: 200,
      data: {
        items: [
          {
            id: "a-1",
            job_id: "j-1",
            service: "tts",
            duration_ms: "900",
            status: "ACTIVE",
            voices,
          },
          {
            id: "a-2",
            job_id: "j-2",
            service: "sfx",
            duration_ms: "4000",
            status: "ACTIVE",
            voices: null,
          },
          {
            id: "a-3",
            job_id: "j-3",
            service: "bgm",
            duration_ms: "6000",
            status: "ACTIVE",
          },
        ],
        next_cursor: null,
      },
    }),
  );
  assert.deepEqual(
    res.data.items.map((clip: any) => clip.voices),
    [voices, null, null],
  );
  const { describeVoices } = await import("../lib/voices");
  assert.equal(describeVoices([{ speaker: null, voice_id: "Kore" }]), "Kore");
});

test("hosted clips: the service filter is passed on and each clip keeps its job's service", async () => {
  const { res, sent } = await hosted(
    "GET",
    `/v1/orgs/${ORG}/assets?service=tts,sfx,bgm&limit=30`,
    undefined,
    () => ({
      status: 200,
      data: {
        items: [
          {
            id: "a-1",
            job_id: "j-1",
            service: "sfx",
            duration_ms: "6000",
            status: "ACTIVE",
          },
          { id: "a-2", job_id: "j-2", duration_ms: "1000", status: "ACTIVE" },
        ],
        next_cursor: null,
      },
    }),
  );
  assert.match(sent[0].path, /[?&]service=tts%2Csfx%2Cbgm(&|$)/);
  assert.deepEqual(
    res.data.items.map((clip: any) => clip.service),
    ["sfx", "tts"],
  );
});

test("hosted errors: SERVICE_DISABLED passes through, ACTIVE_JOB_LIMIT and INVALID_REQUEST are renamed", async () => {
  const body = {
    service: "sfx",
    prompt: "rain",
    max_authorized_credits: "1100",
  };
  const reply = (status: number, code: string) => () => ({
    status,
    data: { error: { code, message: code, request_id: "r-1" } },
  });
  const disabled = await hosted(
    "POST",
    `/v1/orgs/${ORG}/jobs`,
    body,
    reply(503, "SERVICE_DISABLED"),
  );
  assert.equal(disabled.res.status, 503);
  assert.equal(disabled.res.data.error.code, "SERVICE_DISABLED");
  const busy = await hosted(
    "POST",
    `/v1/orgs/${ORG}/jobs`,
    body,
    reply(409, "ACTIVE_JOB_LIMIT"),
  );
  assert.equal(busy.res.data.error.code, "ACTIVE_JOB_EXISTS");
  const broke = await hosted(
    "POST",
    `/v1/orgs/${ORG}/jobs`,
    body,
    reply(402, "INSUFFICIENT_CREDITS"),
  );
  assert.equal(broke.res.status, 402);
  assert.equal(broke.res.data.error.code, "INSUFFICIENT_CREDITS");
  const bad = await hosted(
    "POST",
    `/v1/orgs/${ORG}/estimates`,
    body,
    reply(400, "INVALID_REQUEST"),
  );
  assert.equal(bad.res.data.error.code, "VALIDATION_FAILED");
  assert.match(bad.res.data.error.message, /description/);
});

test("hosted errors: 503 PROVIDER_UNAVAILABLE keeps its code and the backend's message", async () => {
  const body = {
    service: "bgm",
    prompt: "calm piano",
    max_authorized_credits: "13200",
  };
  const paused = await hosted("POST", `/v1/orgs/${ORG}/jobs`, body, () => ({
    status: 503,
    data: {
      error: {
        code: "PROVIDER_UNAVAILABLE",
        message: audio.AUDIO_PAUSED,
        request_id: "r-2",
      },
    },
  }));
  assert.equal(paused.res.status, 503);
  assert.equal(paused.res.data.error.code, "PROVIDER_UNAVAILABLE");
  assert.equal(
    audio.audioPausedText(paused.res.data.error),
    audio.AUDIO_PAUSED,
  );
  // No message from the backend: the page's fixed text
  const bare = await hosted("POST", `/v1/orgs/${ORG}/jobs`, body, () => ({
    status: 503,
    data: { error: { code: "PROVIDER_UNAVAILABLE" } },
  }));
  assert.equal(bare.res.data.error.code, "PROVIDER_UNAVAILABLE");
  assert.equal(audio.audioPausedText(bare.res.data.error), audio.AUDIO_PAUSED);
});

test("hosted balance: a balance below zero and the last extra-length charge pass through", async () => {
  const balance = {
    available: "-2100",
    reserved: "0",
    last_overage: {
      job_id: "j-9",
      service: "bgm",
      credits: "3000",
      created_at: "2026-12-12T10:00:00.000Z",
    },
  };
  const { res, sent } = await hosted(
    "GET",
    `/v1/orgs/${ORG}/credits/balance`,
    undefined,
    () => ({ status: 200, data: balance }),
  );
  assert.equal(sent[0].path, `/v1/orgs/${ORG}/credits/balance`);
  assert.deepEqual(res.data, balance);
  assert.equal(audio.balanceNegative(res.data.available), true);
  assert.equal(audio.balanceNotes(res.data).length, 2);
});

// ---------------------------------------------------------------------------
// Production catalog

test("production catalog: sfx and bgm pass through from the backend, enabled or not", async (t) => {
  onProductionOrigin(t);
  const services = [
    { service: "tts", enabled: true, models: [{ id: "remote-tts" }] },
    sfxService(true),
    bgmService(false),
  ];
  const { res, sent } = await hosted(
    "GET",
    `/v1/orgs/${ORG}/catalog`,
    undefined,
    () => ({ status: 200, data: { services } }),
  );
  assert.deepEqual(
    sent.map((s) => s.path),
    [`/v1/orgs/${ORG}/catalog`],
  );
  assert.deepEqual(res.data.services, [
    localCatalog().services[0],
    sfxService(true),
    bgmService(false),
  ]);
  assert.equal(serviceEnabled(res.data, "sfx"), true);
  assert.equal(serviceEnabled(res.data, "bgm"), false);
});

// ---------------------------------------------------------------------------
// Mock API flow (local mock mode)

const realNow = Date.now;
let skew = 0;
Date.now = () => realNow() + skew;
const fresh = () => {
  skew = 0;
  mock.resetMock();
};
async function call(
  method: string,
  path: string,
  { body, key }: { body?: any; key?: string } = {},
) {
  const headers: Record<string, string> = { "x-dev-user": RAVI };
  if (key) headers["Idempotency-Key"] = key;
  return mock.handle({ method, path, headers, body });
}
const org = (path: string) => `/v1/orgs/${RAVI_ORG}${path}`;

test("mock catalog: sfx and bgm enabled with the contract's model and limits", async () => {
  fresh();
  const { data } = await call("GET", org("/catalog"));
  const sfx = data.services.find((s: any) => s.service === "sfx");
  const bgm = data.services.find((s: any) => s.service === "bgm");
  assert.deepEqual(sfx, sfxService(true));
  assert.deepEqual(bgm, bgmService(true));
  assert.equal(serviceEnabled(data, "sfx"), true);
});

test("mock estimate: the fixed hold per service and the provider's maximum; prompt limits checked", async () => {
  fresh();
  const sfx = await call("POST", org("/estimates"), {
    body: audio.audioRequest("sfx", "a door creaks open", null),
  });
  assert.equal(sfx.status, 200);
  assert.deepEqual(sfx.data, {
    estimated_credits: "1100",
    maximum_credits: "13200",
    estimated_output_ms: null,
    credits_per_minute: "2200",
    max_output_ms: 30000,
    provider_max_output_ms: 360000,
  });
  const bgm = await call("POST", org("/estimates"), {
    body: audio.audioRequest("bgm", "calm lo-fi", null),
  });
  assert.equal(bgm.data.estimated_credits, "1650");
  assert.equal(bgm.data.maximum_credits, "13200");
  assert.equal(bgm.data.max_output_ms, 45000);
  assert.equal(bgm.data.provider_max_output_ms, 360000);
  const short = await call("POST", org("/estimates"), {
    body: audio.audioRequest("sfx", "ab", null),
  });
  assert.equal(short.status, 400);
  assert.equal(short.data.error.code, "VALIDATION_FAILED");
});

test("mock job: one WAV clip titled for the service, charged on its length, in the clip library", async () => {
  fresh();
  const body = audio.audioRequest(
    "sfx",
    "thunder rolling in the distance",
    null,
  );
  const est = (await call("POST", org("/estimates"), { body })).data;
  const noKey = await call("POST", org("/jobs"), {
    body: { ...body, max_authorized_credits: est.maximum_credits },
  });
  assert.equal(noKey.status, 400);
  const low = await call("POST", org("/jobs"), {
    body: { ...body, max_authorized_credits: "1000" },
    key: "sfx-low",
  });
  assert.equal(low.data.error.code, "AUTHORIZATION_TOO_LOW");
  // Authorizing only the hold is too low: the job may cost up to the maximum
  const holdOnly = await call("POST", org("/jobs"), {
    body: { ...body, max_authorized_credits: est.estimated_credits },
    key: "sfx-hold",
  });
  assert.equal(holdOnly.data.error.code, "AUTHORIZATION_TOO_LOW");
  assert.equal(holdOnly.data.error.details.required, "13200");
  // 5,070 available covers the hold, not the maximum: accepted, holding 1,100
  const before = (await call("GET", org("/credits/balance"))).data;
  assert.ok(Number(before.available) < 13200);
  const accepted = await call("POST", org("/jobs"), {
    body: { ...body, max_authorized_credits: est.maximum_credits },
    key: "sfx-1",
  });
  assert.equal(accepted.status, 202);
  assert.equal(accepted.data.service, "sfx");
  assert.equal(accepted.data.reserved_credits, "1100");
  // The same key and body give the same job
  const again = await call("POST", org("/jobs"), {
    body: { ...body, max_authorized_credits: est.maximum_credits },
    key: "sfx-1",
  });
  assert.equal(again.data.job_id, accepted.data.job_id);

  skew += 60_000;
  const job = (await call("GET", org(`/jobs/${accepted.data.job_id}`))).data;
  assert.equal(job.status, "COMPLETED");
  assert.equal(job.service, "sfx");
  assert.ok(Number(job.charged_credits) >= 1);
  assert.ok(Number(job.charged_credits) <= 1100);

  const { data: list } = await call("GET", org("/assets?service=tts,sfx,bgm"));
  const clipId = audio.jobClip({ id: job.id }, list.items);
  assert.equal(clipId, job.asset_id);
  const clip = list.items.find((a: any) => a.id === clipId);
  assert.equal(clip.title, "Sound effect");
  assert.equal(clip.service, "sfx");
  assert.equal(clip.summary, "thunder rolling in the distance");
  assert.ok(clip.duration_ms > 0 && clip.duration_ms <= 30000);
  // Not among the Speak page's takes
  const { data: takes } = await call("GET", org("/assets?service=tts"));
  assert.ok(!takes.items.some((a: any) => a.id === clipId));
});

test("mock job: music in a project; 'fail' in the prompt fails it and returns the credits", async () => {
  fresh();
  const { data: projects } = await call("GET", org("/projects"));
  const project = projects.items.find((p: any) => !p.is_archived)?.id ?? null;
  const body = audio.audioRequest("bgm", "this should fail", project);
  const res = await call("POST", org("/jobs"), {
    body: { ...body, max_authorized_credits: "13200" },
    key: "bgm-fail",
  });
  assert.equal(res.status, 202);
  skew += 60_000;
  const job = (await call("GET", org(`/jobs/${res.data.job_id}`))).data;
  assert.equal(job.status, "FAILED");
  assert.equal(job.project_id, project);
  assert.equal(job.charged_credits, null);
  const { data: ledger } = await call("GET", org("/credits/ledger?limit=100"));
  const mine = ledger.items.filter((e: any) => e.job_id === job.id);
  assert.deepEqual(mine.map((e: any) => e.kind).sort(), ["RELEASE", "RESERVE"]);
  assert.equal(
    mine.reduce((n: number, e: any) => n + Number(e.available_delta), 0),
    0,
  );
  // The bell is told, with the credits that came back
  const told = notifications.failedJobNotification(job)!;
  assert.equal(told.id, `failed:${job.id}`);
  assert.equal(
    told.text,
    `Your Music generation failed. Your ${fmt(Number(job.reserved_credits))} credits were returned.`,
  );
});

test("mock job: 'overage' makes a clip longer than the hold; the extra is charged and reported", async () => {
  fresh();
  const body = audio.audioRequest("sfx", "overage: a long storm", null);
  const est = (await call("POST", org("/estimates"), { body })).data;
  const res = await call("POST", org("/jobs"), {
    body: { ...body, max_authorized_credits: est.maximum_credits },
    key: "sfx-long",
  });
  assert.equal(res.status, 202);
  assert.equal(res.data.reserved_credits, "1100");
  skew += 60_000;
  const job = (await call("GET", org(`/jobs/${res.data.job_id}`))).data;
  assert.equal(job.status, "COMPLETED");
  assert.ok(Number(job.charged_credits) > 1100);
  assert.ok(Number(job.charged_credits) <= 13200);
  const extra = Number(job.charged_credits) - 1100;
  assert.equal(
    audio.overageText(job, 30000),
    `This clip came out longer than the 30 s reserved, so ${fmt(extra)} more credits were charged.`,
  );
  const { data: list } = await call("GET", org("/assets?service=sfx"));
  const clip = list.items.find((a: any) => a.id === job.asset_id);
  assert.ok(clip.duration_ms > 30000);
  const { data: ledger } = await call("GET", org("/credits/ledger?limit=100"));
  const mine = ledger.items.filter((e: any) => e.job_id === job.id);
  assert.deepEqual(mine.map((e: any) => e.kind).sort(), [
    "OVERAGE",
    "RESERVE",
    "SETTLE",
  ]);
  assert.equal(
    mine.reduce((n: number, e: any) => n + Number(e.available_delta), 0),
    -Number(job.charged_credits),
  );
  const { data: balance } = await call("GET", org("/credits/balance"));
  assert.deepEqual(balance.last_overage, {
    job_id: job.id,
    service: "sfx",
    credits: String(extra),
    created_at: balance.last_overage.created_at,
  });
  // The bell gets it as a notification (the credit card no longer shows it inline)
  assert.deepEqual(
    notifications.balanceNotifications(balance).map((x) => [x.id, x.text]),
    [
      [
        `overage:${job.id}`,
        `A Sound effect clip came out longer than reserved, so ${fmt(extra)} more credits were charged.`,
      ],
    ],
  );
});

test("mock job: extra charges the org cannot cover take the balance below zero", async () => {
  fresh();
  const start = Number(
    (await call("GET", org("/credits/balance"))).data.available,
  );
  const body = audio.audioRequest("bgm", "overage: an epic score", null);
  const est = (await call("POST", org("/estimates"), { body })).data;
  const ids: string[] = [];
  for (const key of ["bgm-long-1", "bgm-long-2"]) {
    const res = await call("POST", org("/jobs"), {
      body: { ...body, max_authorized_credits: est.maximum_credits },
      key,
    });
    assert.equal(res.status, 202);
    ids.push(res.data.job_id);
  }
  skew += 60_000;
  let charged = 0;
  for (const id of ids) {
    const job = (await call("GET", org(`/jobs/${id}`))).data;
    assert.equal(job.status, "COMPLETED");
    charged += Number(job.charged_credits);
  }
  const { data: balance } = await call("GET", org("/credits/balance"));
  // These two jobs took `charged` from the balance (other seeded jobs may also settle meanwhile)
  const { data: ledger } = await call("GET", org("/credits/ledger?limit=100"));
  assert.equal(
    ledger.items
      .filter((e: any) => ids.includes(e.job_id))
      .reduce((n: number, e: any) => n + Number(e.available_delta), 0),
    -charged,
  );
  assert.ok(start - charged < 0);
  assert.ok(Number(balance.available) < 0);
  assert.match(balance.available, /^-\d+$/);
  assert.equal(balance.last_overage.service, "bgm");
  assert.deepEqual(audio.balanceNotes(balance), [
    `A Music clip came out longer than reserved, so ${fmt(Number(balance.last_overage.credits))} more credits were charged.`,
    "Your balance is below zero; top up to keep generating.",
  ]);
  assert.deepEqual(
    notifications.balanceNotifications(balance).map((x) => [x.id, x.text]),
    [
      [
        `overage:${balance.last_overage.job_id}`,
        audio.balanceNotes(balance)[0],
      ],
      [
        `negative:${balance.last_overage.job_id}`,
        audio.negativeBalanceText(balance),
      ],
    ],
  );
  // Below zero, the next job is refused: the hold is not covered
  assert.equal(
    audio.shortOfCredits(balance.available, est.estimated_credits),
    true,
  );
  const refused = await call("POST", org("/jobs"), {
    body: { ...body, max_authorized_credits: est.maximum_credits },
    key: "bgm-long-3",
  });
  assert.equal(refused.status, 402);
  assert.equal(refused.data.error.code, "INSUFFICIENT_CREDITS");
  assert.equal(refused.data.error.details.required, "1650");
  // Every page blocks Generate and says why, and the refusal is told the same way
  assert.deepEqual(
    audio.generationBlock({ balance, needed: est.estimated_credits }),
    { reason: "negative", text: audio.negativeBalanceText(balance) },
  );
  assert.match(
    audio.negativeBalanceText(balance),
    new RegExp(
      `^Your balance is ${fmt(Number(balance.available))} credits because a Music clip ran longer than reserved and ${fmt(Number(balance.last_overage.credits))} extra credits were charged\\. Top up or contact your admin to keep generating\\.$`,
    ),
  );
  assert.equal(
    audio.sharedSubmitText(refused.data.error, balance),
    audio.negativeBalanceText(balance),
  );
  assert.equal(
    audio.sharedSubmitText(refused.data.error, null),
    audio.negativeBalanceText({ available: balance.available }),
  );
});

test("mock job: 'paused' is refused with 503 PROVIDER_UNAVAILABLE and its message", async () => {
  fresh();
  const body = audio.audioRequest("sfx", "paused rain", null);
  const res = await call("POST", org("/jobs"), {
    body: { ...body, max_authorized_credits: "13200" },
    key: "sfx-paused",
  });
  assert.equal(res.status, 503);
  assert.equal(res.data.error.code, "PROVIDER_UNAVAILABLE");
  assert.equal(audio.audioPausedText(res.data.error), audio.AUDIO_PAUSED);
});

// ---------------------------------------------------------------------------
// Starting a generation: rules every page shares (lib/audio.ts generationBlock and friends)

const OVER = (service: string, credits = "550") => ({
  job_id: "j-1",
  service,
  credits,
  created_at: "2026-12-12T10:00:00.000Z",
});

test("negative balance: says how far below zero, why (the last extra-length charge) and what to do", () => {
  assert.equal(
    audio.negativeBalanceText({
      available: "-550",
      reserved: "0",
      last_overage: OVER("sfx"),
    }),
    "Your balance is -550 credits because a Sound effect clip ran longer than reserved and 550 extra credits were charged. Top up or contact your admin to keep generating.",
  );
  assert.equal(
    audio.negativeBalanceText({
      available: "-2100",
      last_overage: OVER("bgm", "3000"),
    }),
    `Your balance is ${fmt(-2100)} credits because a Music clip ran longer than reserved and ${fmt(3000)} extra credits were charged. Top up or contact your admin to keep generating.`,
  );
  // No recent extra-length charge reported: the reason without the amount
  assert.equal(
    audio.negativeBalanceText({ available: "-10", last_overage: null }),
    "Your balance is -10 credits because a Sound effect or Music clip ran longer than reserved and was charged extra. Top up or contact your admin to keep generating.",
  );
});

test("generation block: a balance at or below zero, or below what the job needs, blocks every page", () => {
  const negative = {
    available: "-550",
    reserved: "0",
    last_overage: OVER("sfx"),
  };
  // Below zero blocks whatever the price, known or not, and comes before the job limit
  for (const needed of [undefined, null, "1", "1100", "13200"]) {
    assert.deepEqual(audio.generationBlock({ balance: negative, needed }), {
      reason: "negative",
      text: audio.negativeBalanceText(negative),
    });
  }
  assert.equal(
    audio.generationBlock({ balance: negative, activeJobs: 3 })?.reason,
    "negative",
  );
  // Zero with nothing held: no credits yet
  assert.deepEqual(
    audio.generationBlock({ balance: { available: "0", reserved: "0" } }),
    { reason: "empty", text: audio.NO_CREDITS },
  );
  assert.deepEqual(audio.generationBlock({ balance: { available: 0 } }), {
    reason: "empty",
    text: audio.NO_CREDITS,
  });
  // Zero while running jobs hold the rest: still short (Speak used to let this through)
  assert.deepEqual(
    audio.generationBlock({
      balance: { available: "0", reserved: "1650" },
      needed: "1100",
    }),
    { reason: "empty", text: audio.shortText("1100", "0") },
  );
  assert.equal(
    audio.generationBlock({ balance: { available: "0", reserved: "1650" } })
      ?.reason,
    "empty",
  );
  // Below what this job needs (the hold, or the design price)
  assert.deepEqual(
    audio.generationBlock({
      balance: { available: "1099", reserved: "0" },
      needed: "1100",
    }),
    { reason: "short", text: audio.shortText("1100", "1099") },
  );
  // Enough, or the price is not known yet: nothing blocks
  assert.equal(
    audio.generationBlock({
      balance: { available: "1100", reserved: "0" },
      needed: "1100",
    }),
    null,
  );
  assert.equal(
    audio.generationBlock({ balance: { available: "5", reserved: "0" } }),
    null,
  );
  // An unknown balance blocks nothing: the server still checks
  assert.equal(audio.generationBlock({ balance: null, needed: "1100" }), null);
  assert.equal(audio.generationBlock({}), null);
});

test("generation block: 3 active jobs in the org, of any service, block the next one", () => {
  const ok = { available: "5000", reserved: "3000" };
  assert.equal(audio.ACTIVE_JOB_LIMIT, 3);
  assert.deepEqual(
    audio.generationBlock({ balance: ok, needed: "1100", activeJobs: 3 }),
    { reason: "busy", text: audio.ACTIVE_LIMIT_TEXT },
  );
  assert.equal(
    audio.generationBlock({ balance: ok, activeJobs: 4 })?.reason,
    "busy",
  );
  assert.equal(audio.generationBlock({ balance: ok, activeJobs: 2 }), null);
  assert.equal(audio.generationBlock({ balance: ok, activeJobs: null }), null);
  // Credits are said first: topping up is needed whatever the jobs do
  assert.equal(
    audio.generationBlock({
      balance: { available: "100" },
      needed: "1100",
      activeJobs: 3,
    })?.reason,
    "short",
  );
  assert.equal(
    audio.ACTIVE_LIMIT_TEXT,
    "You can run up to 3 generations at a time. Wait for one to finish, then try again.",
  );
});

test("active jobs: ACCEPTED and PROCESSING count, across services; a page follows only its own services", () => {
  const jobs = [
    { id: "1", service: "tts", status: "ACCEPTED" },
    { id: "2", service: "sfx", status: "PROCESSING" },
    { id: "3", service: "voice_design", status: "PROCESSING" },
    { id: "4", service: "bgm", status: "RECONCILING" },
    { id: "5", service: "tts", status: "COMPLETED" },
    { id: "6", service: "bgm", status: "FAILED" },
  ];
  assert.equal(audio.countActive(jobs), 3);
  assert.equal(audio.countActive([]), 0);
  assert.equal(audio.countActive(null), 0);
  assert.deepEqual(
    audio.jobsOf(jobs, ["tts"]).map((j) => j.id),
    ["1", "5"],
  );
  assert.deepEqual(
    audio.jobsOf(jobs, ["bgm"]).map((j) => j.id),
    ["4", "6"],
  );
  assert.deepEqual(audio.jobsOf(null, ["tts"]), []);
});

test("submit errors: the job limit says the backend's message; INSUFFICIENT_CREDITS below zero says why", () => {
  assert.equal(
    audio.sharedSubmitText({
      code: "ACTIVE_JOB_EXISTS",
      message: "Only 3 at a time here.",
    }),
    "Only 3 at a time here.",
  );
  // No message, or the client's generic one: the contract's text
  for (const message of [undefined, "", "Request failed with status 409."])
    assert.equal(
      audio.sharedSubmitText({ code: "ACTIVE_JOB_EXISTS", message }),
      audio.ACTIVE_LIMIT_TEXT,
    );
  assert.equal(
    audio.activeLimitText({ message: "Request failed with status 409" }),
    audio.ACTIVE_LIMIT_TEXT,
  );
  assert.equal(audio.activeLimitText(null), audio.ACTIVE_LIMIT_TEXT);

  const err = {
    code: "INSUFFICIENT_CREDITS",
    message: "Insufficient available credits",
  };
  const below = { available: "-550", reserved: "0", last_overage: OVER("bgm") };
  assert.equal(
    audio.sharedSubmitText(err, below),
    audio.negativeBalanceText(below),
  );
  // The balance not loaded yet, the error's details say it
  assert.equal(
    audio.sharedSubmitText(
      { ...err, details: { required: "1100", available: "-20" } },
      null,
    ),
    audio.negativeBalanceText({ available: "-20" }),
  );
  // Above zero, or another error: the page's own text
  assert.equal(audio.sharedSubmitText(err, { available: "100" }), null);
  assert.equal(audio.sharedSubmitText(err), null);
  assert.equal(
    audio.sharedSubmitText({ code: "SERVICE_DISABLED" }, below),
    null,
  );
  assert.equal(audio.sharedSubmitText(null), null);
});

test("paused job: a failed sfx or bgm job with PROVIDER_UNAVAILABLE says AUDIO_PAUSED; others say their own", () => {
  for (const service of ["sfx", "bgm"])
    assert.equal(
      audio.audioFailureText({
        service,
        status: "FAILED",
        error_code: "PROVIDER_UNAVAILABLE",
      }),
      audio.AUDIO_PAUSED,
    );
  assert.equal(
    audio.AUDIO_PAUSED,
    "Sound effects and Music are temporarily unavailable. Try again in 15 minutes or contact your admin.",
  );
  assert.equal(
    audio.audioFailureText({
      service: "sfx",
      status: "FAILED",
      error_code: "GENERATION_FAILED",
    }),
    null,
  );
  assert.equal(
    audio.audioFailureText({
      service: "tts",
      status: "FAILED",
      error_code: "PROVIDER_UNAVAILABLE",
    }),
    null,
  );
});

test("overage on jobs: the job's own held_output_ms wins over the catalog's hold", () => {
  const job = {
    service: "bgm",
    reserved_credits: "1650",
    charged_credits: "2200",
    held_output_ms: 45000,
  };
  // The catalog now holds 30 s, but this job reserved 45 s
  assert.equal(
    audio.overageText(job, 30000),
    "This clip came out longer than the 45 s reserved, so 550 more credits were charged.",
  );
  // No held_output_ms: the catalog's hold, else the service's default
  const old = { ...job, held_output_ms: undefined };
  assert.match(audio.overageText(old, 60000)!, /the 60 s reserved/);
  assert.match(audio.overageText(old)!, /the 45 s reserved/);
  assert.match(
    audio.overageText({ ...old, service: "sfx", held_output_ms: null })!,
    /the 30 s reserved/,
  );
  assert.equal(
    audio.holdMsOf({ service: "sfx", held_output_ms: 12000 }),
    12000,
  );
  assert.equal(
    audio.holdMsOf({ service: "sfx", held_output_ms: 0 }, 20000),
    20000,
  );
  assert.equal(audio.holdMsOf({ service: "bgm" }, null), 45000);
});

test("overage on clips: sfx and bgm clips with overage_credits, with the clip's held length", () => {
  assert.equal(
    audio.clipOverageText({
      service: "sfx",
      overage_credits: "550",
      held_output_ms: 30000,
    }),
    "This clip came out longer than the 30 s reserved, so 550 more credits were charged.",
  );
  assert.equal(
    audio.clipOverageText(
      { service: "bgm", overage_credits: "3000", held_output_ms: 45000 },
      30000,
    ),
    `This clip came out longer than the 45 s reserved, so ${fmt(3000)} more credits were charged.`,
  );
  // No held length on the clip: the catalog's, else the service's default
  assert.match(
    audio.clipOverageText({ service: "bgm", overage_credits: "10" }, 60000)!,
    /the 60 s reserved/,
  );
  assert.match(
    audio.clipOverageText({
      service: "bgm",
      overage_credits: "10",
      held_output_ms: null,
    })!,
    /the 45 s reserved/,
  );
  // Nothing extra, or not a Sound effect or Music clip
  for (const overage_credits of [null, undefined, "0", "x"])
    assert.equal(
      audio.clipOverageText({
        service: "sfx",
        overage_credits,
        held_output_ms: 30000,
      }),
      null,
    );
  assert.equal(
    audio.clipOverageText({ service: "tts", overage_credits: "550" }),
    null,
  );
});

// ---------------------------------------------------------------------------
// Hosted adapter: the new job and asset fields

test("hosted jobs: held_output_ms passes through on sfx and bgm jobs, and PROVIDER_UNAVAILABLE is the job's error", async () => {
  const backendJob = {
    id: "j-1",
    service: "sfx",
    status: "FAILED",
    project_id: null,
    reserved_credits: "1100",
    charged_credits: null,
    safe_error_code: "PROVIDER_UNAVAILABLE",
    created_at: "2026-12-12T10:00:00.000Z",
    held_output_ms: 30000,
  };
  const { res } = await hosted(
    "GET",
    `/v1/orgs/${ORG}/jobs/j-1`,
    undefined,
    () => ({
      status: 200,
      data: backendJob,
    }),
  );
  assert.equal(res.data.held_output_ms, 30000);
  assert.equal(res.data.error_code, "PROVIDER_UNAVAILABLE");
  assert.equal(audio.audioFailureText(res.data), audio.AUDIO_PAUSED);
  // Other services have no held length
  const ttsJob: Record<string, unknown> = { ...backendJob };
  delete ttsJob.held_output_ms;
  const tts = await hosted(
    "GET",
    `/v1/orgs/${ORG}/jobs?limit=20`,
    undefined,
    () => ({
      status: 200,
      data: {
        items: [
          { ...ttsJob, id: "j-2", service: "tts", status: "PROCESSING" },
          { ...backendJob, id: "j-3", status: "ACCEPTED" },
        ],
        next_cursor: null,
      },
    }),
  );
  assert.equal("held_output_ms" in tts.res.data.items[0], false);
  assert.equal(tts.res.data.items[1].held_output_ms, 30000);
  // The page counts the org's active jobs from this list
  assert.equal(audio.countActive(tts.res.data.items), 2);
});

test("hosted jobs: the service filter is passed on to the jobs list", async () => {
  const { sent } = await hosted(
    "GET",
    `/v1/orgs/${ORG}/jobs?service=tts&limit=20`,
    undefined,
    () => ({ status: 200, data: { items: [], next_cursor: null } }),
  );
  assert.match(sent[0].path, /[?&]service=tts(&|$)/);
});

test("hosted clips: overage_credits and held_output_ms pass through, null when absent", async () => {
  const items = [
    {
      id: "a-1",
      job_id: "j-1",
      service: "bgm",
      duration_ms: "60000",
      status: "ACTIVE",
      overage_credits: "550",
      held_output_ms: 45000,
    },
    {
      id: "a-2",
      job_id: "j-2",
      service: "tts",
      duration_ms: "1000",
      status: "ACTIVE",
    },
  ];
  const list = await hosted(
    "GET",
    `/v1/orgs/${ORG}/assets?limit=30`,
    undefined,
    () => ({
      status: 200,
      data: { items, next_cursor: null },
    }),
  );
  const [music, speech] = list.res.data.items;
  assert.equal(music.overage_credits, "550");
  assert.equal(music.held_output_ms, 45000);
  assert.equal(
    audio.clipOverageText(music),
    "This clip came out longer than the 45 s reserved, so 550 more credits were charged.",
  );
  assert.equal(speech.overage_credits, null);
  assert.equal(speech.held_output_ms, null);
  const one = await hosted(
    "GET",
    `/v1/orgs/${ORG}/assets/a-1`,
    undefined,
    () => ({
      status: 200,
      data: items[0],
    }),
  );
  assert.equal(one.res.data.overage_credits, "550");
  assert.equal(one.res.data.held_output_ms, 45000);
});

test("hosted errors: 409 ACTIVE_JOB_LIMIT keeps the backend's message for the page", async () => {
  const { res } = await hosted(
    "POST",
    `/v1/orgs/${ORG}/jobs`,
    { service: "sfx", prompt: "rain", max_authorized_credits: "13200" },
    () => ({
      status: 409,
      data: {
        error: {
          code: "ACTIVE_JOB_LIMIT",
          message: audio.ACTIVE_LIMIT_TEXT,
          request_id: "r-3",
        },
      },
    }),
  );
  assert.equal(res.status, 409);
  assert.equal(res.data.error.code, "ACTIVE_JOB_EXISTS");
  assert.equal(audio.sharedSubmitText(res.data.error), audio.ACTIVE_LIMIT_TEXT);
});

// ---------------------------------------------------------------------------
// Mock API: the shared job limit, held lengths, extra charges on clips and the paused failure

const activeIn = async () =>
  (await call("GET", org("/jobs?status=ACCEPTED,PROCESSING&limit=20"))).data
    .items.length;

test("mock: at most 3 active jobs per org across tts, voice design, sfx and bgm", async () => {
  fresh();
  const design = await import("../lib/design");
  const starts: Record<string, () => Promise<any>> = {
    sfx: () =>
      call("POST", org("/jobs"), {
        body: {
          ...audio.audioRequest("sfx", "rain on a tin roof", null),
          max_authorized_credits: "13200",
        },
        key: crypto.randomUUID(),
      }),
    bgm: () =>
      call("POST", org("/jobs"), {
        body: {
          ...audio.audioRequest("bgm", "calm lo-fi beat", null),
          max_authorized_credits: "13200",
        },
        key: crypto.randomUUID(),
      }),
    voice_design: () =>
      call("POST", org("/jobs"), {
        body: {
          ...design.designRequest({
            name: "Ember",
            description: "A warm, low voice with a soft Irish lilt.",
            gender: "",
            language_code: "en-US",
            base_voice: null,
            variants: 1,
          }),
          max_authorized_credits: "1200",
        },
        key: crypto.randomUUID(),
      }),
    tts: () =>
      call("POST", org("/jobs"), {
        body: {
          service: "tts",
          model: "mock-tts",
          input: {
            speakers: [{ name: "Maya", voice_id: "kore" }],
            turns: [{ speaker: "Maya", text: "Hello there." }],
          },
          max_authorized_credits: "100",
        },
        key: crypto.randomUUID(),
      }),
  };
  const already = await activeIn();
  assert.ok(already < 3);
  const order = ["sfx", "voice_design", "bgm", "tts"];
  const results: Record<string, any> = {};
  for (const service of order.slice(0, 3 - already))
    results[service] = await starts[service]();
  for (const r of Object.values(results)) assert.equal(r.status, 202);
  assert.equal(await activeIn(), 3);
  // Every service is refused the 4th, with the contract's message
  for (const service of order) {
    if (results[service]) continue;
    const refused = await starts[service]();
    assert.equal(refused.status, 409, service);
    assert.equal(refused.data.error.code, "ACTIVE_JOB_EXISTS");
    assert.equal(refused.data.error.message, audio.ACTIVE_LIMIT_TEXT);
    assert.equal(
      audio.sharedSubmitText(refused.data.error),
      audio.ACTIVE_LIMIT_TEXT,
    );
  }
  // Once they finish, the next one starts
  skew += 60_000;
  assert.equal(await activeIn(), 0);
  assert.equal((await starts.tts()).status, 202);
});

test("mock: Speak's pick-up list (unfinished, service=tts) leaves out sound effects and music", async () => {
  fresh();
  const sfx = await call("POST", org("/jobs"), {
    body: {
      ...audio.audioRequest("sfx", "a door creaks", null),
      max_authorized_credits: "13200",
    },
    key: "sfx-unfinished",
  });
  assert.equal(sfx.status, 202);
  const all = (
    await call(
      "GET",
      org("/jobs?status=ACCEPTED,PROCESSING,RECONCILING&limit=20"),
    )
  ).data.items;
  assert.ok(all.some((j: any) => j.id === sfx.data.job_id));
  const speech = (
    await call(
      "GET",
      org("/jobs?status=ACCEPTED,PROCESSING,RECONCILING&service=tts&limit=20"),
    )
  ).data.items;
  assert.ok(!speech.some((j: any) => j.id === sfx.data.job_id));
  assert.ok(speech.every((j: any) => j.service === "tts"));
  assert.deepEqual(audio.jobsOf(all, ["tts"]), speech);
  const music = (await call("GET", org("/jobs?service=sfx,bgm"))).data.items;
  assert.ok(music.length >= 1);
  assert.ok(music.every((j: any) => ["sfx", "bgm"].includes(j.service)));
});

test("mock: sfx and bgm jobs carry held_output_ms; a long clip carries overage_credits and its hold", async () => {
  fresh();
  const start = (service: "sfx" | "bgm", prompt: string, key: string) =>
    call("POST", org("/jobs"), {
      body: {
        ...audio.audioRequest(service, prompt, null),
        max_authorized_credits: "13200",
      },
      key,
    });
  const long = await start("bgm", "overage: an epic score", "bgm-held-1");
  const short = await start("sfx", "a single knock", "sfx-held-1");
  const running = (await call("GET", org(`/jobs/${long.data.job_id}`))).data;
  assert.equal(running.held_output_ms, 45000);
  skew += 60_000;
  const job = (await call("GET", org(`/jobs/${long.data.job_id}`))).data;
  const other = (await call("GET", org(`/jobs/${short.data.job_id}`))).data;
  assert.equal(job.held_output_ms, 45000);
  assert.equal(other.held_output_ms, 30000);
  const extra = Number(job.charged_credits) - Number(job.reserved_credits);
  assert.ok(extra > 0);
  // Not for other services
  const { data: jobs } = await call("GET", org("/jobs?limit=100"));
  assert.ok(
    jobs.items
      .filter((j: any) => !["sfx", "bgm"].includes(j.service))
      .every((j: any) => !("held_output_ms" in j)),
  );
  const { data: list } = await call("GET", org("/assets?service=tts,sfx,bgm"));
  const clip = list.items.find((a: any) => a.id === job.asset_id);
  assert.equal(clip.overage_credits, String(extra));
  assert.equal(clip.held_output_ms, 45000);
  // The clip says what the job said
  assert.equal(audio.clipOverageText(clip), audio.overageText(job));
  const plain = list.items.find((a: any) => a.id === other.asset_id);
  assert.equal(plain.overage_credits, null);
  assert.equal(plain.held_output_ms, 30000);
  assert.equal(audio.clipOverageText(plain), null);
  const one = (await call("GET", org(`/assets/${job.asset_id}`))).data;
  assert.equal(one.overage_credits, String(extra));
  // Speech clips have neither
  const tts = list.items.find((a: any) => a.service === "tts");
  if (tts) {
    assert.equal(tts.overage_credits, null);
    assert.equal(tts.held_output_ms, null);
  }
});

test("mock job: 'outage' is accepted, then fails with PROVIDER_UNAVAILABLE and returns the credits", async () => {
  fresh();
  const body = audio.audioRequest("bgm", "outage: a calm piano", null);
  const res = await call("POST", org("/jobs"), {
    body: { ...body, max_authorized_credits: "13200" },
    key: "bgm-outage",
  });
  assert.equal(res.status, 202);
  skew += 60_000;
  const job = (await call("GET", org(`/jobs/${res.data.job_id}`))).data;
  assert.equal(job.status, "FAILED");
  assert.equal(job.error_code, "PROVIDER_UNAVAILABLE");
  assert.equal(job.charged_credits, null);
  assert.equal(audio.audioFailureText(job), audio.AUDIO_PAUSED);
  const { data: ledger } = await call("GET", org("/credits/ledger?limit=100"));
  const mine = ledger.items.filter((e: any) => e.job_id === job.id);
  assert.deepEqual(mine.map((e: any) => e.kind).sort(), ["RELEASE", "RESERVE"]);
  assert.equal(
    mine.reduce((n: number, e: any) => n + Number(e.available_delta), 0),
    0,
  );
});

// ---------------------------------------------------------------------------
// Length (duration_seconds): Auto sends none; a chosen length is sent and held with its padding

test("length request: Auto leaves duration_seconds out; a chosen length is sent", () => {
  assert.deepEqual(audio.audioRequest("sfx", " rain ", null), {
    service: "sfx",
    prompt: "rain",
  });
  assert.deepEqual(audio.audioRequest("sfx", "rain", null, null), {
    service: "sfx",
    prompt: "rain",
  });
  assert.ok(
    !("duration_seconds" in audio.audioRequest("bgm", "lo-fi", PROJECT, null)),
  );
  assert.deepEqual(audio.audioRequest("sfx", "rain", PROJECT, 5), {
    service: "sfx",
    prompt: "rain",
    project_id: PROJECT,
    duration_seconds: 5,
  });
  assert.deepEqual(audio.audioRequest("bgm", "lo-fi", null, 90), {
    service: "bgm",
    prompt: "lo-fi",
    duration_seconds: 90,
  });
});

test("length range: from the catalog's duration_seconds, else the page's (sfx 1-40, bgm 20-180)", () => {
  assert.deepEqual(audio.audioLimits(sfxService().models[0])?.duration, {
    min: 1,
    max: 40,
  });
  assert.deepEqual(
    audio.audioLimits(bgmService().models[0], audio.AUDIO_PAGES.music)
      ?.duration,
    { min: 20, max: 180 },
  );
  // The catalog's own range wins
  const narrow = {
    credits_per_unit: "2200",
    limits: { duration_seconds: { min: 2, max: 12 } },
  };
  assert.deepEqual(audio.audioLimits(narrow, audio.AUDIO_PAGES.sfx)?.duration, {
    min: 2,
    max: 12,
  });
  // Missing or unusable: the page's fallback
  for (const bad of [
    undefined,
    {},
    { min: 10, max: 5 },
    { min: 0, max: 40 },
    { min: "a", max: 40 },
  ]) {
    assert.deepEqual(
      audio.audioLimits(
        { credits_per_unit: "2200", limits: { duration_seconds: bad } },
        audio.AUDIO_PAGES.sfx,
      )?.duration,
      { min: 1, max: 40 },
    );
    assert.deepEqual(
      audio.audioLimits(
        { credits_per_unit: "2200", limits: { duration_seconds: bad } },
        audio.AUDIO_PAGES.music,
      )?.duration,
      { min: 20, max: 180 },
    );
  }
  // The slider's value stays inside the range, in whole seconds
  assert.equal(audio.clampDuration(30, { min: 1, max: 40 }), 30);
  assert.equal(audio.clampDuration(45, { min: 1, max: 40 }), 40);
  assert.equal(audio.clampDuration(5, { min: 20, max: 360 }), 20);
  assert.equal(audio.clampDuration(12.6, { min: 1, max: 40 }), 13);
});

test("length text: seconds up to a minute, m:ss above", () => {
  assert.equal(audio.lengthText(5), "5 s");
  assert.equal(audio.lengthText(40), "40 s");
  assert.equal(audio.lengthText(60), "60 s");
  assert.equal(audio.lengthText(61), "1:01");
  assert.equal(audio.lengthText(130), "2:10");
  assert.equal(audio.lengthText(360), "6:00");
});

test("length hold line: the estimate's hold and held length for the chosen length", () => {
  const sfx = audio.audioLimits(sfxService().models[0])!;
  // 10 s asked: 15 s held (10 s plus a 5 s margin)
  assert.equal(
    audio.audioEstimateLine(
      sfx,
      {
        estimated_credits: "550",
        maximum_credits: "13200",
        credits_per_minute: "2200",
        max_output_ms: 15000,
      },
      10,
    ),
    `Reserves 550 credits for 15 s (10 s plus a 5 s margin). Longer clips are charged ${fmt(2200)} credits/min, up to ${fmt(13200)}.`,
  );
  const bgm = audio.audioLimits(
    bgmService().models[0],
    audio.AUDIO_PAGES.music,
  )!;
  assert.equal(
    audio.audioEstimateLine(
      bgm,
      {
        estimated_credits: "4767",
        maximum_credits: "13200",
        credits_per_minute: "2200",
        max_output_ms: 130000,
      },
      120,
    ),
    `Reserves ${fmt(4767)} credits for 2:10 (2:00 plus a 10 s margin). Longer clips are charged ${fmt(2200)} credits/min, up to ${fmt(13200)}.`,
  );
  // Capped at the provider's longest clip: no margin left to tell
  assert.match(
    audio.audioEstimateLine(
      bgm,
      {
        estimated_credits: "13200",
        maximum_credits: "13200",
        max_output_ms: 360000,
      },
      360,
    ),
    /^Reserves 13,200 credits for 6:00\. Longer/,
  );
  // Auto: as before
  assert.match(
    audio.audioEstimateLine(
      sfx,
      {
        estimated_credits: "1100",
        maximum_credits: "13200",
        max_output_ms: 30000,
      },
      null,
    ),
    /^Reserves 1,100 credits for 30 s\. Longer/,
  );
});

test("hosted length: duration_seconds is forwarded on estimates and jobs, and left out on Auto", async () => {
  const est = await hosted(
    "POST",
    `/v1/orgs/${ORG}/estimates`,
    audio.audioRequest("sfx", "door creak", null, 12),
    () => ({
      status: 200,
      data: {
        estimated_credits: "624",
        max_credits: "13200",
        credits_per_minute: "2200",
        max_output_ms: 17000,
        provider_max_output_ms: 360000,
      },
    }),
  );
  assert.deepEqual(est.sent[0].body, {
    service: "sfx",
    prompt: "door creak",
    duration_seconds: 12,
  });
  assert.equal(est.res.data.estimated_credits, "624");
  assert.equal(est.res.data.max_output_ms, 17000);

  const job = await hosted(
    "POST",
    `/v1/orgs/${ORG}/jobs`,
    {
      ...audio.audioRequest("bgm", "lo-fi beat", PROJECT, 90),
      max_authorized_credits: "13200",
    },
    () => ({
      status: 202,
      data: { job_id: "j-2", status: "ACCEPTED", reserved_credits: "3667" },
    }),
  );
  assert.deepEqual(job.sent[0].body, {
    service: "bgm",
    prompt: "lo-fi beat",
    project_id: PROJECT,
    duration_seconds: 90,
    max_authorized_credits: "13200",
  });

  const auto = await hosted(
    "POST",
    `/v1/orgs/${ORG}/estimates`,
    audio.audioRequest("bgm", "lo-fi beat", null, null),
  );
  assert.ok(!("duration_seconds" in auto.sent[0].body));
});

test("mock length: sfx holds t + 5 s, bgm t + 10 s up to its 3 min maximum; Auto keeps the catalog hold", async () => {
  fresh();
  const estimate = async (service: "sfx" | "bgm", t: number | null) =>
    (
      await call("POST", org("/estimates"), {
        body: audio.audioRequest(service, "a door creaks open", null, t),
      })
    ).data;
  const price = (ms: number) => String(Math.ceil((ms * 2200) / 60000));
  for (const [t, ms] of [
    [1, 6000],
    [10, 15000],
    [40, 45000],
  ]) {
    const e = await estimate("sfx", t);
    assert.equal(e.max_output_ms, ms, `sfx ${t} s`);
    assert.equal(e.estimated_credits, price(ms), `sfx ${t} s`);
    assert.equal(e.maximum_credits, "13200");
    assert.equal(e.provider_max_output_ms, 360000);
  }
  for (const [t, ms] of [
    [20, 30000],
    [120, 130000],
    [180, 190000],
  ]) {
    const e = await estimate("bgm", t);
    assert.equal(e.max_output_ms, ms, `bgm ${t} s`);
    assert.equal(e.estimated_credits, price(ms), `bgm ${t} s`);
  }
  assert.equal((await estimate("bgm", 120)).estimated_credits, "4767");
  assert.equal((await estimate("sfx", null)).max_output_ms, 30000);
  assert.equal((await estimate("sfx", null)).estimated_credits, "1100");
  assert.equal((await estimate("bgm", null)).max_output_ms, 45000);
  assert.equal((await estimate("bgm", null)).estimated_credits, "1650");
});

test("mock length: out of range or not a whole number is refused with 400", async () => {
  fresh();
  const bad: [string, unknown][] = [
    ["sfx", 0],
    ["sfx", 41],
    ["sfx", 2.5],
    ["sfx", "10"],
    ["bgm", 19],
    ["bgm", 181],
  ];
  for (const [service, t] of bad) {
    const res = await call("POST", org("/estimates"), {
      body: { service, prompt: "a door creaks open", duration_seconds: t },
    });
    assert.equal(res.status, 400, `${service} ${t}`);
    assert.equal(res.data.error.code, "VALIDATION_FAILED");
    const job = await call("POST", org("/jobs"), {
      body: {
        service,
        prompt: "a door creaks open",
        duration_seconds: t,
        max_authorized_credits: "13200",
      },
      key: `bad-${service}-${t}`,
    });
    assert.equal(job.status, 400, `job ${service} ${t}`);
  }
});

test("mock length: a job with a length reserves its hold, carries it as held_output_ms and fits in it", async () => {
  fresh();
  const body = audio.audioRequest("sfx", "a single knock", null, 8);
  const est = (await call("POST", org("/estimates"), { body })).data;
  assert.equal(est.max_output_ms, 13000);
  const res = await call("POST", org("/jobs"), {
    body: { ...body, max_authorized_credits: est.maximum_credits },
    key: "sfx-len-8",
  });
  assert.equal(res.status, 202);
  assert.equal(res.data.reserved_credits, est.estimated_credits);
  skew += 60_000;
  const job = (await call("GET", org(`/jobs/${res.data.job_id}`))).data;
  assert.equal(job.status, "COMPLETED");
  assert.equal(job.held_output_ms, 13000);
  assert.ok(Number(job.charged_credits) <= Number(est.estimated_credits));
  assert.equal(audio.overageText(job), null);
  const clip = (await call("GET", org(`/assets/${job.asset_id}`))).data;
  assert.ok(clip.duration_ms > 0 && clip.duration_ms <= 13000);
  assert.equal(clip.held_output_ms, 13000);
});
