// Mock platform API for NEXT_PUBLIC_AUTH_MODE=mock. Implements contract v0 (docs/frontend-migration.md section 3)
// in the browser, seeded with the section 8 fixtures. Data is kept in localStorage so a reload keeps it.
//
// Jobs move ACCEPTED -> PROCESSING -> COMPLETED over a few seconds. To try the other outcomes, put a word in the
// script: "fail" ends the job FAILED (credits returned); "reconcile" leaves it RECONCILING.
// Audio is synthesised in the browser, so nothing is fetched from anywhere.
//
// Voice design (docs/plans/phase-6-voice-design.md, API contract): one job per design, one voice per variant,
// 1200 credits per created voice. Put "fail" in the description to make every variant fail (nothing charged), or
// "partial" to make the last one fail. Candidates are kept automatically after 7 days (lowest variant), Trash
// empties after 15 days, and a voice gets its expiry notice 60 days before it expires.
//
// Sound effects (sfx) and music (bgm) (docs/plans/phase-8-sfx-music.md, API contract): one WAV clip per job. The
// job reserves a hold (Auto: 30 s / 45 s at 2200 credits per minute; with duration_seconds t: t + 5 s / t + 10 s,
// at most 6 min) and is authorized up to the provider's longest clip (6 min, 13200 credits); it is charged on the
// clip's length. Put "fail" in the prompt to make the
// job fail (credits returned), "overage" to get a clip longer than the hold (the extra is charged and the balance
// may go below zero), "paused" to have it refused with 503 PROVIDER_UNAVAILABLE, or "outage" to have it accepted
// and then fail with PROVIDER_UNAVAILABLE (OpenRouter paused while it ran; credits returned).
// Every service shares the limit of MAX_ACTIVE_JOBS active (ACCEPTED or PROCESSING) jobs per org: one more is
// refused with 409 ACTIVE_JOB_EXISTS (the UI's name for the backend's ACTIVE_JOB_LIMIT).

const DB_KEY = "adcuesta-mock:db";
const VERSION = 5;
const MAX_ACTIVE_JOBS = 3; // per org, across services (tts, voice_design, sfx, bgm), as the backend's 409 ACTIVE_JOB_LIMIT
const ACTIVE_LIMIT_MESSAGE =
  "You can run up to 3 generations at a time. Wait for one to finish, then try again.";

const U = (n: number) => `10000000-0000-4000-8000-00000000000${n}`;
const O = (n: number) => `20000000-0000-4000-8000-00000000000${n}`;
const P = (n: number) => `30000000-0000-4000-8000-00000000000${n}`;
const J = (n: number) =>
  `40000000-0000-4000-8000-0000000000${String(n).padStart(2, "0")}`;
const A = (n: number) =>
  `50000000-0000-4000-8000-0000000000${String(n).padStart(2, "0")}`;

const LIMITS = {
  max_chars: 20000,
  max_turns: 200,
  max_speakers: 4,
  max_style_chars: 300,
};
const AUDIO_MODEL = "bytedance-seed/seed-audio-1-5"; // sfx and bgm (docs/plans/phase-8-sfx-music.md)
const AUDIO_PROVIDER_MAX_MS = 360000; // the longest clip Seed Audio returns
const OVERAGE_DAYS = 30; // how long GET /credits/balance reports the last extra-length charge
const AUDIO_TITLES: Record<string, string> = {
  sfx: "Sound effect",
  bgm: "Music",
};
const CATALOG: any = {
  services: [
    {
      service: "tts",
      enabled: true,
      models: [
        {
          id: "mock-tts",
          label: "Standard",
          summary: "Natural, expressive speech in 100+ languages.",
          billing_unit: "minute",
          credits_per_unit: "5",
          limits: LIMITS,
        },
      ],
    },
    {
      service: "voice_design",
      enabled: true,
      models: [
        {
          id: "mock-voice-design",
          label: "Voice design",
          summary: "A new voice from a description.",
          billing_unit: "voice",
          credits_per_unit: "1200",
          limits: {
            max_variants: 3,
            description: { min: 20, max: 1000 },
            name: { min: 1, max: 60 },
            org_voice_cap: 50,
          },
        },
      ],
    },
    {
      service: "sfx",
      enabled: true,
      models: [
        {
          id: AUDIO_MODEL,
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
    },
    {
      service: "bgm", // the backend's name for music
      enabled: true,
      models: [
        {
          id: AUDIO_MODEL,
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
    },
  ],
};
const RATE: Record<string, number> = { "mock-tts": 5, [AUDIO_MODEL]: 2200 };

const VOICES = [
  ["kore", "Kore", "en-US", "female", "General American", "Firm and confident"],
  ["puck", "Puck", "en-US", "male", "General American", "Upbeat and playful"],
  [
    "charon",
    "Charon",
    "en-US",
    "male",
    "General American",
    "Informative and calm",
  ],
  [
    "aoede",
    "Aoede",
    "en-US",
    "female",
    "General American",
    "Breezy and relaxed",
  ],
  [
    "fenrir",
    "Fenrir",
    "en-GB",
    "male",
    "Southern British",
    "Excitable storyteller",
  ],
  [
    "leda",
    "Leda",
    "en-GB",
    "female",
    "Southern British",
    "Youthful and bright",
  ],
  ["orus", "Orus", "en-IN", "male", "Indian English", "Firm narrator"],
  ["zephyr", "Zephyr", "en-IN", "female", "Indian English", "Bright presenter"],
  [
    "sadaltager",
    "Sadaltager",
    "hi-IN",
    "male",
    "Hindi",
    "Knowledgeable advisor",
  ],
  [
    "vindemiatrix",
    "Vindemiatrix",
    "hi-IN",
    "female",
    "Hindi",
    "Gentle and warm",
  ],
].map(([id, name, language_code, gender, accent, persona]) => ({
  id,
  name,
  language_code,
  gender,
  accent,
  persona,
  collection: "classic",
}));

// ---------------------------------------------------------------------------
// Seed

const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const ahead = (ms: number) => new Date(Date.now() + ms).toISOString();
const V = (n: number) =>
  `60000000-0000-4000-8000-0000000000${String(n).padStart(2, "0")}`;
const MIN = 60e3,
  HOUR = 3600e3,
  DAY = 86400e3;

function seed() {
  const users = [
    { id: U(1), email: "asha@example.com", is_admin: true, suspended: false },
    { id: U(2), email: "ravi@example.com", is_admin: false, suspended: false },
    { id: U(3), email: "meena@example.com", is_admin: false, suspended: false },
    { id: U(4), email: "dev@example.com", is_admin: false, suspended: false },
    { id: U(5), email: "kiran@example.com", is_admin: false, suspended: true },
  ];
  const orgs = [
    {
      id: O(1),
      name: "Asha's workspace",
      kind: "personal",
      suspended: false,
      available: 49,
      reserved: 1,
      members: { [U(1)]: "owner" },
    },
    {
      id: O(2),
      name: "Ravi's workspace",
      kind: "personal",
      suspended: false,
      available: 5070,
      reserved: 8,
      members: { [U(2)]: "owner" },
    },
    {
      id: O(3),
      name: "Meena's workspace",
      kind: "personal",
      suspended: false,
      available: 0,
      reserved: 0,
      members: { [U(3)]: "owner" },
    },
    {
      id: O(4),
      name: "Dev's workspace",
      kind: "personal",
      suspended: false,
      available: 25,
      reserved: 0,
      members: { [U(4)]: "owner" },
    },
    {
      id: O(5),
      name: "Kiran's workspace",
      kind: "personal",
      suspended: true,
      available: 10,
      reserved: 0,
      members: { [U(5)]: "owner" },
    },
    {
      id: O(7),
      name: "Studio Team",
      kind: "team",
      suspended: false,
      available: 5169,
      reserved: 7,
      members: { [U(2)]: "owner", [U(3)]: "member" },
    },
  ];
  const projects = [
    {
      id: P(1),
      org_id: O(2),
      name: "Demo Reel",
      description: "",
      is_archived: false,
      created_at: ago(9 * DAY),
    },
    {
      id: P(2),
      org_id: O(2),
      name: "Old Pilot",
      description: "",
      is_archived: true,
      created_at: ago(30 * DAY),
    },
    {
      id: P(3),
      org_id: O(7),
      name: "Short Film A",
      description: "",
      is_archived: false,
      created_at: ago(6 * DAY),
    },
    {
      id: P(4),
      org_id: O(7),
      name: "Trailer",
      description: "",
      is_archived: false,
      created_at: ago(2 * DAY),
    },
  ];
  const tts = (speakers: string[][], turns: string[][]) => ({
    speakers: speakers.map(([name, voice_id]) => ({ name, voice_id })),
    turns: turns.map(([speaker, text, style = ""]) => ({
      speaker,
      text,
      style,
    })),
  });
  const jobs: any[] = [];
  const assets: any[] = [];
  const ledger: any[] = [];
  let n = 0;
  const addJob = (org: string, user: string, status: string, opts: any) => {
    const id = J(++n);
    const job: any = {
      id,
      org_id: org,
      user_id: user,
      service: "tts",
      model: "mock-tts",
      status,
      project_id: opts.project ?? null,
      input: opts.input,
      reserved_credits: String(opts.reserved),
      charged_credits: opts.charged != null ? String(opts.charged) : null,
      error_code: opts.error ?? null,
      asset_id: null,
      created_at: opts.at,
      finished_at: opts.finished ?? null,
      sim: opts.sim || { frozen: true },
    };
    jobs.push(job);
    ledger.push({
      id: crypto.randomUUID(),
      org_id: org,
      kind: "RESERVE",
      available_delta: String(-opts.reserved),
      reserved_delta: String(opts.reserved),
      job_id: id,
      reason_code: "JOB_ACCEPTED",
      created_at: opts.at,
    });
    if (status === "COMPLETED") {
      const aid = A(n);
      job.asset_id = aid;
      assets.push({
        id: aid,
        org_id: org,
        job_id: id,
        project_id: job.project_id,
        service: "tts",
        duration_ms: opts.ms,
        mime_type: "audio/wav",
        deletion_status: "ACTIVE",
        created_at: opts.finished,
      });
      ledger.push({
        id: crypto.randomUUID(),
        org_id: org,
        kind: "SETTLE",
        available_delta: "0",
        reserved_delta: String(-opts.charged),
        job_id: id,
        reason_code: "JOB_COMPLETED",
        created_at: opts.finished,
      });
      if (opts.reserved > opts.charged)
        ledger.push({
          id: crypto.randomUUID(),
          org_id: org,
          kind: "RELEASE",
          available_delta: String(opts.reserved - opts.charged),
          reserved_delta: String(opts.charged - opts.reserved),
          job_id: id,
          reason_code: "UNUSED_HOLD",
          created_at: opts.finished,
        });
    }
    if (status === "FAILED")
      ledger.push({
        id: crypto.randomUUID(),
        org_id: org,
        kind: "RELEASE",
        available_delta: String(opts.reserved),
        reserved_delta: String(-opts.reserved),
        job_id: id,
        reason_code: "JOB_FAILED",
        created_at: opts.finished,
      });
    return job;
  };
  for (const o of orgs) {
    if (o.available || o.reserved)
      ledger.push({
        id: crypto.randomUUID(),
        org_id: o.id,
        kind: "GRANT",
        available_delta: "100",
        reserved_delta: "0",
        job_id: null,
        reason_code: "WELCOME_GRANT",
        created_at: ago(14 * DAY),
      });
    if (o.id === O(2) || o.id === O(7))
      ledger.push({
        id: crypto.randomUUID(),
        org_id: o.id,
        kind: "GRANT",
        available_delta: "5000",
        reserved_delta: "0",
        job_id: null,
        reason_code: "TOP_UP",
        created_at: ago(13 * DAY),
      });
  }

  // Ravi: every status.
  addJob(O(2), U(2), "COMPLETED", {
    project: P(1),
    reserved: 6,
    charged: 5,
    ms: 52000,
    at: ago(2 * DAY),
    finished: ago(2 * DAY - 40e3),
    input: tts(
      [
        ["Maya", "kore"],
        ["Leo", "puck"],
      ],
      [
        ["Maya", "Did you hear that?"],
        ["Leo", "Hear what?"],
        [
          "Maya",
          "Exactly. <short pause> It's too quiet.",
          "Whispered, intimate",
        ],
      ],
    ),
  });
  addJob(O(2), U(2), "COMPLETED", {
    project: null,
    reserved: 4,
    charged: 4,
    ms: 61000,
    at: ago(1 * DAY),
    finished: ago(1 * DAY - 30e3),
    input: tts(
      [["Narrator", "charon"]],
      [
        [
          "Narrator",
          "In a city that never sleeps, one detective still dreams. <sigh> Tonight, the dream ends.",
          "Slow and dramatic",
        ],
      ],
    ),
  });
  addJob(O(2), U(2), "COMPLETED", {
    project: P(2),
    reserved: 3,
    charged: 2,
    ms: 20000,
    at: ago(20 * DAY),
    finished: ago(20 * DAY - 20e3),
    input: tts(
      [["Speaker 1", "aoede"]],
      [["Speaker 1", "Previously, on the pilot that never aired."]],
    ),
  });
  addJob(O(2), U(2), "FAILED", {
    reserved: 5,
    error: "GENERATION_FAILED",
    at: ago(5 * HOUR),
    finished: ago(5 * HOUR - 20e3),
    input: tts(
      [["Speaker 1", "kore"]],
      [["Speaker 1", "This take failed and the credits came back."]],
    ),
  });
  addJob(O(2), U(2), "RECONCILING", {
    reserved: 3,
    at: ago(8 * MIN),
    input: tts(
      [["Speaker 1", "puck"]],
      [["Speaker 1", "We are double-checking how long this one ran."]],
    ),
  });
  // Ravi's running job really runs: it blocks Generate for about 30 s after the demo data is made, then completes.
  addJob(O(2), U(2), "ACCEPTED", {
    project: P(1),
    reserved: 5,
    at: ago(1 * MIN),
    sim: { runMs: 90e3, outputMs: 6000 },
    input: tts(
      [
        ["Maya", "kore"],
        ["Leo", "puck"],
      ],
      [
        ["Maya", "Roll camera."],
        ["Leo", "<laugh> We never stopped rolling."],
      ],
    ),
  });
  // Asha: one clip and one job being checked.
  addJob(O(1), U(1), "COMPLETED", {
    reserved: 2,
    charged: 1,
    ms: 9000,
    at: ago(3 * DAY),
    finished: ago(3 * DAY - 10e3),
    input: tts(
      [["Speaker 1", "leda"]],
      [["Speaker 1", "Welcome to the admin demo."]],
    ),
  });
  addJob(O(1), U(1), "RECONCILING", {
    reserved: 1,
    at: ago(4 * MIN),
    input: tts([["Speaker 1", "leda"]], [["Speaker 1", "Checking this one."]]),
  });
  // Studio Team.
  addJob(O(7), U(2), "COMPLETED", {
    project: P(3),
    reserved: 8,
    charged: 7,
    ms: 80000,
    at: ago(1 * DAY),
    finished: ago(1 * DAY - 50e3),
    input: tts(
      [
        ["Asha", "zephyr"],
        ["Dev", "orus"],
      ],
      [
        ["Asha", "Scene one. The rooftop."],
        ["Dev", "Where is everyone? <gasp> Behind you!", "Excited and upbeat"],
      ],
    ),
  });
  addJob(O(7), U(2), "RECONCILING", {
    reserved: 7,
    at: ago(10 * MIN),
    input: tts(
      [["Speaker 1", "orus"]],
      [["Speaker 1", "Trailer voice-over, take two."]],
    ),
  });

  // Voice design: a finished design of Ravi's still waiting for a pick (2 variants, 2400 credits).
  const designJob = J(++n);
  jobs.push({
    id: designJob,
    org_id: O(2),
    user_id: U(2),
    service: "voice_design",
    model: "mock-voice-design",
    status: "COMPLETED",
    project_id: null,
    input: {
      name: "Hard-boiled detective",
      description:
        "A weary male private detective in his late 50s. Deep, gravelly voice, slow and deliberate.",
      gender: "male",
      language_code: "en-US",
      base_voice: null,
    },
    variants: 2,
    reserved_credits: "2400",
    charged_credits: "2400",
    error_code: null,
    asset_id: null,
    created_at: ago(2 * DAY),
    finished_at: ago(2 * DAY - 20e3),
    sim: { frozen: true },
  });
  ledger.push(
    {
      id: crypto.randomUUID(),
      org_id: O(2),
      kind: "RESERVE",
      available_delta: "-2400",
      reserved_delta: "2400",
      job_id: designJob,
      reason_code: "JOB_ACCEPTED",
      created_at: ago(2 * DAY),
    },
    {
      id: crypto.randomUUID(),
      org_id: O(2),
      kind: "SETTLE",
      available_delta: "0",
      reserved_delta: "-2400",
      job_id: designJob,
      reason_code: "JOB_COMPLETED",
      created_at: ago(2 * DAY - 20e3),
    },
  );
  const voice = (no: number, o: any) =>
    mockVoice({ id: V(no), voice_id: `voice_mock${no}`, ...o });
  const voices = [
    // Studio voices: global, usable by every org, managed by admins (Asha).
    voice(1, {
      org_id: null,
      scope: "global",
      name: "Studio Narrator",
      description: "A deep, calm male narrator for documentaries and trailers.",
      gender: "male",
      language_code: "en-US",
      created_at: ago(60 * DAY),
      expires_at: ahead(300 * DAY),
    }),
    voice(2, {
      org_id: null,
      scope: "global",
      name: "Studio Storyteller",
      description: "A warm British woman reading stories with gentle pacing.",
      gender: "female",
      language_code: "en-GB",
      created_at: ago(59 * DAY),
      expires_at: ahead(300 * DAY),
    }),
    voice(3, {
      org_id: null,
      scope: "global",
      name: "Studio Hindi Anchor",
      description: "A confident Hindi news anchor, clear and measured.",
      gender: "female",
      language_code: "hi-IN",
      created_at: ago(58 * DAY),
      expires_at: ahead(300 * DAY),
    }),
    // Ravi: one voice in use, one about to expire, a design waiting for a pick, one in Trash.
    voice(4, {
      org_id: O(2),
      name: "Late-night radio host",
      description:
        "A woman in her early 40s hosting a late-night jazz radio show. Low, smoky and velvety.",
      gender: "female",
      language_code: "en-US",
      created_at: ago(20 * DAY),
      picked_at: ago(20 * DAY),
      last_used_at: ago(1 * DAY),
      expires_at: ahead(364 * DAY),
    }),
    voice(5, {
      org_id: O(2),
      name: "Pilot narrator",
      description:
        "A friendly man in his late 20s narrating a product explainer. Bright and clear.",
      gender: "male",
      language_code: "en-US",
      created_at: ago(330 * DAY),
      picked_at: ago(330 * DAY),
      last_used_at: ago(330 * DAY),
      expires_at: ahead(26 * DAY),
      expiry_notified_at: ago(4 * DAY),
    }),
    voice(6, {
      org_id: O(2),
      status: "candidate",
      name: "Hard-boiled detective",
      description:
        "A weary male private detective in his late 50s. Deep, gravelly voice, slow and deliberate.",
      gender: "male",
      language_code: "en-US",
      job_id: designJob,
      ordinal: 1,
      created_at: ago(2 * DAY),
      candidate_until: ahead(5 * DAY),
      expires_at: ahead(363 * DAY),
    }),
    voice(7, {
      org_id: O(2),
      status: "candidate",
      name: "Hard-boiled detective",
      description:
        "A weary male private detective in his late 50s. Deep, gravelly voice, slow and deliberate.",
      gender: "male",
      language_code: "en-US",
      job_id: designJob,
      ordinal: 2,
      created_at: ago(2 * DAY),
      candidate_until: ahead(5 * DAY),
      expires_at: ahead(363 * DAY),
    }),
    voice(8, {
      org_id: O(2),
      status: "trashed",
      name: "Test voice",
      description: "A quick test of a cheerful young presenter.",
      gender: "female",
      language_code: "en-IN",
      created_at: ago(10 * DAY),
      picked_at: ago(10 * DAY),
      expires_at: ahead(355 * DAY),
      purge_after: ahead(12 * DAY),
    }),
    // Studio Team: one voice.
    voice(9, {
      org_id: O(7),
      name: "Trailer voice",
      description:
        "A gravelly, intense trailer voice with long dramatic pauses.",
      gender: "male",
      language_code: "en-US",
      created_at: ago(6 * DAY),
      picked_at: ago(6 * DAY),
      expires_at: ahead(359 * DAY),
    }),
  ];

  return {
    version: VERSION,
    users,
    orgs,
    projects,
    jobs,
    assets,
    ledger,
    voices,
    idem: {} as Record<string, any>,
  };
}

/** A stored voice: the contract's Voice plus the owning org (null for Studio voices). */
function mockVoice(o: any) {
  return {
    id: o.id ?? crypto.randomUUID(),
    voice_id:
      o.voice_id ?? `voice_mock${Math.random().toString(36).slice(2, 12)}`,
    org_id: null,
    scope: "org",
    status: "active",
    name: "",
    description: null,
    gender: null,
    language_code: null,
    base_voice: null,
    job_id: null,
    ordinal: null,
    created_at: new Date().toISOString(),
    picked_at: null,
    candidate_until: null,
    last_used_at: null,
    expires_at: null,
    expiry_notified_at: null,
    keepalive_requested_at: null,
    purge_after: null,
    has_preview: true,
    ...o,
  };
}

let db: any = null;
function load() {
  if (db) return db;
  try {
    db = JSON.parse(localStorage.getItem(DB_KEY) as string);
  } catch {
    db = null;
  }
  if (!db || db.version !== VERSION) db = seed();
  return db;
}
const persist = () => {
  try {
    localStorage.setItem(DB_KEY, JSON.stringify(db));
  } catch {
    /* full */
  }
};
export function resetMock() {
  db = seed();
  persist();
}

// ---------------------------------------------------------------------------
// Helpers

class Fail {
  status: number;
  code: string;
  message: string;
  details: any;
  constructor(status: number, code: string, message: string, details?: any) {
    this.status = status;
    this.code = code;
    this.message = message;
    this.details = details;
  }
}
const fail = (
  status: number,
  code: string,
  message: string,
  details?: any,
): never => {
  throw new Fail(status, code, message, details);
};
/** 409: the org already has MAX_ACTIVE_JOBS jobs active, of any service. */
const activeLimit = () => fail(409, "ACTIVE_JOB_EXISTS", ACTIVE_LIMIT_MESSAGE);
const now = () => new Date().toISOString();
const plain = (text: any) => String(text || "").replace(/<[^>]{1,30}>/g, " ");

function summary(input: any) {
  if (input?.prompt != null)
    return plain(input.prompt).replace(/\s+/g, " ").trim().slice(0, 300);
  const turns = input?.turns || [];
  const many = new Set(turns.map((t: any) => t.speaker)).size > 1;
  return turns
    .map((t: any) =>
      (many ? `${t.speaker}: ${plain(t.text)}` : plain(t.text))
        .replace(/\s+/g, " ")
        .trim(),
    )
    .join(" / ")
    .slice(0, 300);
}
const voicesOf = (input: any) =>
  (input?.turns || []).reduce((out: any[], t: any) => {
    if (!out.some((v) => v.speaker === t.speaker)) {
      out.push({
        speaker: t.speaker,
        voice_id:
          (input.speakers || []).find((s: any) => s.name === t.speaker)
            ?.voice_id || null,
      });
    }
    return out;
  }, []);

function estimate(model: string, input: any) {
  const words = plain((input.turns || []).map((t: any) => t.text).join(" "))
    .trim()
    .split(/\s+/)
    .filter(Boolean).length;
  const ms = Math.max(
    1500,
    Math.round((words / 2.6) * 1000 + (input.turns || []).length * 400),
  );
  const rate = RATE[model] || 5;
  const est = Math.max(1, Math.ceil((ms / 60000) * rate));
  const max = Math.max(1, Math.ceil(((ms * 1.5) / 60000) * rate));
  return {
    estimated_credits: String(est),
    maximum_credits: String(max),
    estimated_output_ms: ms,
  };
}

function validateTts(model: string, input: any) {
  const svc = CATALOG.services.find((s: any) => s.service === "tts");
  const m = svc.models.find((x: any) => x.id === model);
  if (!svc.enabled || !m)
    fail(409, "MODEL_DISABLED", "This model is unavailable.");
  const turns = (input?.turns || []).filter((t: any) =>
    String(t.text || "").trim(),
  );
  if (!turns.length)
    fail(400, "VALIDATION_FAILED", "Write something for the voice to say.");
  const speakers = input?.speakers || [];
  if (speakers.length > m.limits.max_speakers)
    fail(
      400,
      "VALIDATION_FAILED",
      `Use at most ${m.limits.max_speakers} speakers.`,
    );
  if (turns.length > m.limits.max_turns)
    fail(400, "VALIDATION_FAILED", `Use at most ${m.limits.max_turns} blocks.`);
  const chars = turns.reduce((n: number, t: any) => n + t.text.length, 0);
  if (chars > m.limits.max_chars)
    fail(
      400,
      "VALIDATION_FAILED",
      `The script is ${chars.toLocaleString()} characters. The limit is ${m.limits.max_chars.toLocaleString()}.`,
    );
  if (turns.some((t: any) => (t.style || "").length > m.limits.max_style_chars))
    fail(
      400,
      "VALIDATION_FAILED",
      `Keep each style under ${m.limits.max_style_chars} characters.`,
    );
  for (const t of turns)
    if (!speakers.some((s: any) => s.name === t.speaker))
      fail(400, "VALIDATION_FAILED", `"${t.speaker}" has no voice.`);
}

function ledgerAdd(
  org: any,
  kind: string,
  avail: number,
  reserved: number,
  job_id: string,
  reason: string,
) {
  db.ledger.push({
    id: crypto.randomUUID(),
    org_id: org.id,
    kind,
    available_delta: String(avail),
    reserved_delta: String(reserved),
    job_id,
    reason_code: reason,
    created_at: now(),
  });
  org.available += avail;
  org.reserved += reserved;
}

// ---------------------------------------------------------------------------
// Sound effects and music

/** The org's latest extra-length charge in the last 30 days, as GET /credits/balance reports it, or null. */
function lastOverage(org: any) {
  const since = Date.now() - OVERAGE_DAYS * 86400000;
  const e = db.ledger
    .filter(
      (x: any) =>
        x.org_id === org.id &&
        x.kind === "OVERAGE" &&
        Date.parse(x.created_at) >= since,
    )
    .sort(newest)[0];
  if (!e) return null;
  const job = db.jobs.find((j: any) => j.id === e.job_id);
  return {
    job_id: e.job_id,
    service: job?.service ?? "sfx",
    credits: String(-Number(e.available_delta)),
    created_at: e.created_at,
  };
}

/**
 * Checks a sound effect or music request; its estimate is the hold and the provider's longest clip. The hold is
 * the catalog's max_output_ms (Auto), or the length asked for (duration_seconds) plus the service's padding, at
 * most the provider's longest clip.
 */
function validateAudio(body: any, org: any) {
  const svc = CATALOG.services.find((s: any) => s.service === body.service);
  const m = svc?.models[0];
  if (!svc?.enabled || !m)
    fail(503, "SERVICE_DISABLED", "This service is turned off right now.");
  const prompt = String(body.prompt ?? "").trim();
  const len = [...prompt].length;
  const { min, max } = m.limits.prompt;
  if (len < min || len > max)
    fail(
      400,
      "VALIDATION_FAILED",
      `Describe it in ${min} to ${max.toLocaleString()} characters.`,
    );
  if (
    body.project_id &&
    !db.projects.some(
      (p: any) =>
        p.id === body.project_id &&
        p.org_id === org.id &&
        !p.is_archived &&
        !p.status,
    )
  )
    fail(404, "NOT_FOUND", "That project does not exist.");
  const range = m.limits.duration_seconds;
  const asked = body.duration_seconds;
  if (
    asked != null &&
    !(Number.isInteger(asked) && asked >= range.min && asked <= range.max)
  )
    fail(
      400,
      "VALIDATION_FAILED",
      `duration_seconds must be a whole number from ${range.min} to ${range.max}.`,
    );
  const durationSeconds: number | null = asked ?? null;
  const maxMs =
    durationSeconds == null
      ? m.limits.max_output_ms
      : Math.min(
          (durationSeconds + m.limits.padding_seconds) * 1000,
          AUDIO_PROVIDER_MAX_MS,
        );
  const price = (ms: number) =>
    String(Math.ceil((ms * Number(m.credits_per_unit)) / 60000));
  return {
    prompt,
    maxMs,
    durationSeconds,
    est: {
      estimated_credits: price(maxMs), // the hold
      maximum_credits: price(AUDIO_PROVIDER_MAX_MS), // the most a job can cost
      estimated_output_ms: null,
      credits_per_minute: m.credits_per_unit,
      max_output_ms: maxMs,
      provider_max_output_ms: AUDIO_PROVIDER_MAX_MS,
    },
  };
}

// ---------------------------------------------------------------------------
// Voice design

const designModel = () =>
  CATALOG.services.find((s: any) => s.service === "voice_design");
const ALIVE = ["candidate", "active", "trashed", "purge_pending"];

/** Voices this org may see: its own, and the Studio voices (all of them for an admin, active ones otherwise). */
const canSee = (v: any, org: any, user: any) =>
  ALIVE.includes(v.status) &&
  (v.org_id === org.id ||
    (v.scope === "global" && (v.status === "active" || user.is_admin)));

/** Stored voices that count toward the org's cap, plus variants still being made. */
function orgVoiceCount(org: any) {
  const stored = db.voices.filter(
    (v: any) => v.org_id === org.id && ALIVE.includes(v.status),
  ).length;
  const making = db.jobs
    .filter(
      (j: any) =>
        j.org_id === org.id &&
        j.service === "voice_design" &&
        ["ACCEPTED", "PROCESSING"].includes(j.status),
    )
    .reduce((sum: number, j: any) => sum + (j.variants || 0), 0);
  return { stored, making };
}

/** Checks a voice design request as the backend's contract does. Returns the variants and the unit price. */
function validateDesign(body: any, org: any, user: any) {
  const svc = designModel();
  const m = svc?.models?.[0];
  if (!svc?.enabled || !m)
    fail(409, "MODEL_DISABLED", "Voice design is unavailable.");
  const L = m.limits;
  const len = (x: any) => [...String(x ?? "").trim()].length;
  const name = len(body.name);
  if (name < L.name.min || name > L.name.max)
    fail(
      400,
      "VALIDATION_FAILED",
      `Give the voice a name of ${L.name.min} to ${L.name.max} characters.`,
    );
  const desc = len(body.description);
  if (desc < L.description.min || desc > L.description.max)
    fail(
      400,
      "VALIDATION_FAILED",
      `Describe the voice in ${L.description.min} to ${L.description.max.toLocaleString()} characters.`,
    );
  const variants = body.variants ?? 2;
  if (!Number.isInteger(variants) || variants < 1 || variants > L.max_variants)
    fail(400, "VALIDATION_FAILED", `Choose 1 to ${L.max_variants} variants.`);
  if (!/^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,3}$/.test(body.language_code || ""))
    fail(400, "VALIDATION_FAILED", "Choose a language.");
  if (body.gender && !["male", "female", "neutral"].includes(body.gender))
    fail(400, "VALIDATION_FAILED", "Choose female, male or neutral.");
  if (body.base_voice) {
    const base = String(body.base_voice);
    const builtIn = VOICES.some((v) => v.id === base.toLowerCase());
    const usable = db.voices.some(
      (v: any) =>
        v.voice_id === base &&
        v.status === "active" &&
        (v.org_id === org.id || v.scope === "global"),
    );
    if (!builtIn && !usable)
      fail(
        400,
        "VALIDATION_FAILED",
        "The base voice is not available. Choose another voice or remove it.",
      );
  }
  void user;
  return { variants, per: Number(m.credits_per_unit), model: m.id };
}

const designEstimate = (per: number, variants: number) => ({
  estimated_credits: String(per * variants),
  maximum_credits: String(per * variants),
  estimated_output_ms: null,
  per_item_credits: String(per),
  variants,
});

/** A design job has run: one voice per variant that worked; charge only those. */
function finishDesign(job: any, org: any) {
  const n = job.variants;
  const failed = new Set<number>(
    job.sim.outcome === "fail"
      ? Array.from({ length: n }, (_, i) => i + 1)
      : job.sim.outcome === "partial" && n > 1
        ? [n]
        : [],
  );
  let created = 0;
  for (let ordinal = 1; ordinal <= n; ordinal++) {
    if (failed.has(ordinal)) continue;
    created++;
    db.voices.push(
      mockVoice({
        org_id: job.org_id,
        status: "candidate",
        ...job.input,
        job_id: job.id,
        ordinal,
        created_at: now(),
        candidate_until: new Date(Date.now() + 7 * DAY).toISOString(),
        expires_at: new Date(Date.now() + 365 * DAY).toISOString(),
      }),
    );
  }
  const reserved = Number(job.reserved_credits);
  if (!created) {
    Object.assign(job, {
      status: "FAILED",
      error_code: "GENERATION_FAILED",
      finished_at: now(),
    });
    ledgerAdd(org, "RELEASE", reserved, -reserved, job.id, "JOB_FAILED");
    return;
  }
  const charged = Math.min(reserved, job.sim.per * created);
  Object.assign(job, {
    status: "COMPLETED",
    charged_credits: String(charged),
    finished_at: now(),
  });
  ledgerAdd(org, "SETTLE", 0, -charged, job.id, "JOB_COMPLETED");
  if (reserved > charged)
    ledgerAdd(
      org,
      "RELEASE",
      reserved - charged,
      charged - reserved,
      job.id,
      "UNUSED_HOLD",
    );
}

/** Voice lifecycle by elapsed time. Returns true when something changed. */
function tickVoices(t: number) {
  let changed = false;
  // 7 days without a pick: keep the lowest variant, delete the rest.
  const lapsed = new Set<string>(
    db.voices
      .filter(
        (v: any) =>
          v.status === "candidate" &&
          v.candidate_until &&
          t >= Date.parse(v.candidate_until),
      )
      .map((v: any) => v.job_id),
  );
  for (const jobId of lapsed) {
    const group = db.voices
      .filter((v: any) => v.job_id === jobId && v.status === "candidate")
      .sort((a: any, b: any) => a.ordinal - b.ordinal);
    group.forEach((v: any, i: number) => pickOutcome(v, i === 0));
    changed = true;
  }
  for (const v of db.voices) {
    if (
      (v.status === "purge_pending" && t - Date.parse(v.purge_after) > 3000) ||
      (v.status === "trashed" && t >= Date.parse(v.purge_after))
    ) {
      v.status = "deleted";
      changed = true;
    }
    if (v.status !== "active") continue;
    // Keep: the hidden synthesis runs a few seconds later and resets Google's clock to a full year.
    if (
      v.expiry_notified_at &&
      v.keepalive_requested_at &&
      Date.parse(v.keepalive_requested_at) >=
        Date.parse(v.expiry_notified_at) &&
      t - Date.parse(v.keepalive_requested_at) > 4000
    ) {
      v.expires_at = new Date(t + 365 * DAY).toISOString();
      v.last_used_at = new Date(t).toISOString();
      v.expiry_notified_at = null;
      changed = true;
    }
    if (v.expires_at && t >= Date.parse(v.expires_at)) {
      v.status = "expired";
      changed = true;
    } else if (
      v.expires_at &&
      !v.expiry_notified_at &&
      Date.parse(v.expires_at) - t < 60 * DAY
    ) {
      v.expiry_notified_at = new Date(t).toISOString();
      changed = true;
    }
  }
  return changed;
}

/** Keep one variant (active) or send it to deletion. */
function pickOutcome(v: any, keep: boolean) {
  if (keep) {
    v.status = "active";
    v.picked_at = now();
    v.candidate_until = null;
  } else {
    v.status = "purge_pending";
    v.purge_after = now();
    v.candidate_until = null;
  }
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars
const voiceView = ({ org_id, ...v }: any) => v;

/** One action on a voice, for the org routes and the admin routes. */
function voiceAction(v: any, action: string, body: any, scopeOk: boolean) {
  // As the backend: a Studio (global) voice is read-only on the org routes; admins use /v1/admin/voices.
  if (!scopeOk) fail(403, "VOICE_READ_ONLY", "Studio voices are read-only.");
  if (action === "rename") {
    const name = String(body?.name ?? "").trim();
    const L = designModel().models[0].limits.name;
    if ([...name].length < L.min || [...name].length > L.max)
      fail(
        400,
        "VALIDATION_FAILED",
        `Give the voice a name of ${L.min} to ${L.max} characters.`,
      );
    v.name = name;
  } else if (action === "pick") {
    if (v.status !== "candidate")
      fail(409, "INVALID_STATE", "This variant can no longer be picked.");
    const others = db.voices.filter(
      (x: any) =>
        x.job_id === v.job_id && x.id !== v.id && x.status === "candidate",
    );
    pickOutcome(v, true);
    others.forEach((x: any) => pickOutcome(x, false));
    persist();
    return {
      kept: voiceView(v),
      deleted_ids: others.map((x: any) => x.id),
    };
  } else if (action === "trash") {
    if (v.status !== "active")
      fail(409, "INVALID_STATE", "Only a voice in use can go to Trash.");
    v.status = "trashed";
    v.purge_after = new Date(Date.now() + 15 * DAY).toISOString();
  } else if (action === "restore") {
    if (v.status !== "trashed")
      fail(409, "INVALID_STATE", "This voice is not in Trash.");
    v.status = "active";
    v.purge_after = null;
  } else if (action === "keep") {
    if (v.status !== "active")
      fail(409, "INVALID_STATE", "Only a voice in use can be kept.");
    v.keepalive_requested_at = now();
  } else if (action === "purge") {
    v.status = "purge_pending";
    v.purge_after = now();
  } else {
    fail(404, "NOT_FOUND", "No such endpoint.");
  }
  persist();
  return voiceView(v);
}

/** Move running jobs along by elapsed time. */
function tick() {
  const t = Date.now();
  let changed = false;
  for (const job of db.jobs) {
    if (job.sim?.frozen || ["COMPLETED", "FAILED"].includes(job.status))
      continue;
    const age = t - Date.parse(job.created_at);
    const org = db.orgs.find((o: any) => o.id === job.org_id);
    if (job.status === "ACCEPTED" && age > 1500) {
      job.status = "PROCESSING";
      changed = true;
    }
    if (job.status === "PROCESSING" && age > job.sim.runMs) {
      const reserved = Number(job.reserved_credits);
      changed = true;
      if (job.service === "voice_design") {
        finishDesign(job, org);
        continue;
      }
      if (job.sim.outcome === "fail" || job.sim.outcome === "outage") {
        Object.assign(job, {
          status: "FAILED",
          // "outage": OpenRouter was paused while the job ran (the backend's safe_error_code)
          error_code:
            job.sim.outcome === "outage"
              ? "PROVIDER_UNAVAILABLE"
              : "GENERATION_FAILED",
          finished_at: now(),
        });
        ledgerAdd(org, "RELEASE", reserved, -reserved, job.id, "JOB_FAILED");
      } else if (job.sim.outcome === "reconcile") {
        job.status = "RECONCILING";
      } else {
        const ms = Math.min(
          job.sim.maxMs ?? Infinity,
          Math.round(job.sim.outputMs * (0.85 + Math.random() * 0.3)),
        );
        const price = Math.max(
          1,
          Math.ceil((ms / 60000) * (RATE[job.model] || 5)),
        );
        // A sound effect or music clip longer than its hold is charged in full; other jobs are capped at the hold.
        const charged = AUDIO_TITLES[job.service]
          ? price
          : Math.min(reserved, price);
        const asset = {
          id: crypto.randomUUID(),
          org_id: job.org_id,
          job_id: job.id,
          project_id: job.project_id,
          service: job.service,
          ...(AUDIO_TITLES[job.service]
            ? {
                title: AUDIO_TITLES[job.service],
                held_output_ms: job.held_output_ms ?? null,
                overage_credits:
                  charged > reserved ? String(charged - reserved) : null,
              }
            : {}),
          duration_ms: ms,
          mime_type: "audio/wav",
          deletion_status: "ACTIVE",
          created_at: now(),
        };
        db.assets.push(asset);
        Object.assign(job, {
          status: "COMPLETED",
          charged_credits: String(charged),
          asset_id: asset.id,
          finished_at: now(),
        });
        ledgerAdd(
          org,
          "SETTLE",
          0,
          -Math.min(charged, reserved),
          job.id,
          "JOB_COMPLETED",
        );
        if (charged > reserved)
          ledgerAdd(org, "OVERAGE", reserved - charged, 0, job.id, "LONG_CLIP");
        if (reserved > charged)
          ledgerAdd(
            org,
            "RELEASE",
            reserved - charged,
            charged - reserved,
            job.id,
            "UNUSED_HOLD",
          );
      }
    }
  }
  for (const a of db.assets) {
    if (
      (a.deletion_status === "DELETION_PENDING" &&
        t - Date.parse(a.deleting_at) > 3000) ||
      (a.deletion_status === "TRASHED" && t >= Date.parse(a.purge_after))
    ) {
      a.deletion_status = "DELETED";
      changed = true;
    }
  }
  for (const project of db.projects) {
    if (project.status === "TRASHED" && t >= Date.parse(project.purge_after)) {
      project.status = "DELETED";
      changed = true;
    }
  }
  if (tickVoices(t)) changed = true;
  if (changed) persist();
}

const jobView = (j: any, full = false) => {
  const out: any = {
    id: j.id,
    service: j.service,
    model: j.model,
    status: j.status,
    project_id: j.project_id,
    summary:
      j.service === "voice_design"
        ? `${j.input?.name} (${j.variants} variant${j.variants === 1 ? "" : "s"})`
        : summary(j.input),
    voices: voicesOf(j.input),
    reserved_credits: j.reserved_credits,
    charged_credits: j.charged_credits,
    error_code: j.error_code,
    asset_id: j.asset_id,
    created_at: j.created_at,
    finished_at: j.finished_at,
  };
  if (j.service === "voice_design") out.variants = j.variants;
  if (AUDIO_TITLES[j.service]) out.held_output_ms = j.held_output_ms ?? null;
  if (full) out.input = j.input;
  return out;
};
const assetView = (a: any) => {
  const job = db.jobs.find((j: any) => j.id === a.job_id);
  return {
    id: a.id,
    job_id: a.job_id,
    project_id: a.project_id,
    service: a.service,
    title: a.title ?? null,
    purge_after: a.purge_after ?? null,
    summary: summary(job?.input),
    voices: voicesOf(job?.input),
    duration_ms: a.duration_ms,
    mime_type: a.mime_type,
    deletion_status: a.deletion_status,
    created_at: a.created_at,
    // Extra credits charged because the clip ran longer than its hold, and the held length (sfx and bgm only)
    overage_credits: a.overage_credits ?? null,
    held_output_ms: a.held_output_ms ?? null,
  };
};
const projectView = (p: any) => ({
  id: p.id,
  name: p.name,
  description: p.description,
  is_archived: p.is_archived,
  status: p.status ?? (p.is_archived ? "ARCHIVED" : "ACTIVE"),
  purge_after: p.purge_after ?? null,
  asset_count: db.assets.filter(
    (a: any) => a.project_id === p.id && a.deletion_status === "ACTIVE",
  ).length,
});

function pageOf(items: any[], qs: URLSearchParams) {
  const limit = Math.min(100, Math.max(1, Number(qs.get("limit")) || 20));
  const offset =
    Number(qs.get("cursor") ? atob(qs.get("cursor") as string) : 0) || 0;
  const slice = items.slice(offset, offset + limit);
  return {
    items: slice,
    next_cursor:
      offset + limit < items.length ? btoa(String(offset + limit)) : null,
  };
}
const newest = (a: any, b: any) =>
  Date.parse(b.created_at) - Date.parse(a.created_at);

// ---------------------------------------------------------------------------
// Audio: a speech-like synthetic clip, made in the browser.

const audioCache = new Map<string, string>();
function synthUrl(key: string, ms: number) {
  if (audioCache.has(key)) return audioCache.get(key)!;
  const rate = 16000;
  const len = Math.round((Math.min(ms, 90000) / 1000) * rate);
  const buf = new ArrayBuffer(44 + len * 2);
  const v = new DataView(buf);
  const str = (o: number, s: string) => {
    for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i));
  };
  str(0, "RIFF");
  v.setUint32(4, 36 + len * 2, true);
  str(8, "WAVE");
  str(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  str(36, "data");
  v.setUint32(40, len * 2, true);
  let seed = [...key].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7);
  const rnd = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
  const base = 110 + rnd() * 120;
  let syl = 0,
    sylLen = 0,
    gap = false,
    pitch = base;
  for (let i = 0; i < len; i++) {
    if (syl >= sylLen) {
      syl = 0;
      gap = rnd() < 0.18;
      sylLen = Math.round(
        rate * (gap ? 0.08 + rnd() * 0.25 : 0.12 + rnd() * 0.16),
      );
      pitch = base * (0.85 + rnd() * 0.35);
    }
    const env = gap ? 0 : Math.sin((Math.PI * syl) / sylLen);
    const t = i / rate;
    const s =
      env *
      (0.5 * Math.sin(2 * Math.PI * pitch * t) +
        0.25 * Math.sin(4 * Math.PI * pitch * t) +
        0.12 * Math.sin(6 * Math.PI * pitch * t) +
        0.05 * (rnd() - 0.5));
    v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, s * 0.6)) * 32767, true);
    syl++;
  }
  const url = URL.createObjectURL(new Blob([buf], { type: "audio/wav" }));
  audioCache.set(key, url);
  return url;
}

// ---------------------------------------------------------------------------
// Router

function whoAmI(headers: Record<string, string>) {
  const user = db.users.find((u: any) => u.id === headers["x-dev-user"]);
  if (!user) fail(401, "UNAUTHENTICATED", "Sign in to continue.");
  if (user.suspended) fail(403, "USER_SUSPENDED", "This account is suspended.");
  return user;
}
function orgFor(user: any, orgId: string) {
  const org = db.orgs.find((o: any) => o.id === orgId);
  if (!org || !org.members[user.id])
    fail(403, "FORBIDDEN", "You do not have access to this organization.");
  if (org.suspended)
    fail(403, "ORG_SUSPENDED", "This organization is suspended.");
  return org;
}

function adminDashboard(
  method: string,
  parts: string[],
  qs: URLSearchParams,
  user: { id: string; is_admin: boolean },
  headers: Record<string, string>,
  body: any,
) {
  if (!user.is_admin) fail(403, "FORBIDDEN", "Admins only.");
  const [resource, id, field, action] = parts.slice(2);
  const audit = (db.admin_audit ??= []);
  if (method === "GET" && resource === "overview" && !id) {
    return {
      spending: {
        month: now().slice(0, 8) + "01",
        limit_micro_usd: "25000000",
        committed_micro_usd: "3184500",
        reserved_micro_usd: "240000",
        earlier_reserved_micro_usd: "0",
        unknown_attempts: "0",
      },
      provider_budgets: [
        {
          provider: "openrouter",
          limit_micro_usd: "30000000",
          committed_micro_usd: "1250000",
          reserved_micro_usd: "160000",
          earlier_reserved_micro_usd: "0",
        },
      ],
      providers: [{ provider: "mock", enabled: true }],
      prices: CATALOG.services.flatMap((service: any) =>
        service.models.map((model: any) => ({
          service: service.service,
          provider: "mock",
          model: model.id,
          enabled: service.enabled,
          billing_unit:
            model.billing_unit === "minute" ? "PER_OUTPUT_MINUTE" : "PER_ITEM",
          version: 1,
          credits_per_unit: model.credits_per_unit,
        })),
      ),
      jobs: [...db.jobs]
        .sort(newest)
        .slice(0, 20)
        .map((job: any) => ({
          id: job.id,
          org_id: job.org_id,
          service: job.service,
          status: job.status,
          safe_error_code: job.error_code ?? null,
          charged_credits: job.charged_credits ?? null,
          created_at: job.created_at,
        })),
      audit: audit
        .slice(-20)
        .reverse()
        .map(
          ({
            id,
            action,
            actor_user_id,
            target_type,
            target_id,
            reason,
            created_at,
          }: any) => ({
            id,
            action,
            actor_user_id,
            target_type,
            target_id,
            reason,
            created_at,
          }),
        ),
    };
  }
  if (method === "GET" && resource === "orgs" && !id) {
    const q = qs.get("q")?.trim().toLowerCase();
    const cursor = qs.get("cursor") ?? "";
    const limit = Number(qs.get("limit") ?? 20);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100)
      fail(400, "INVALID_REQUEST", "Invalid page size.");
    const rows = db.orgs
      .filter((org: any) => org.kind === "personal" && org.id > cursor)
      .flatMap((org: any) => {
        const owner = db.users.find((u: any) => org.members[u.id] === "owner");
        if (
          !owner ||
          (q && ![owner.email.toLowerCase(), owner.id, org.id].includes(q))
        )
          return [];
        return [
          {
            org_id: org.id,
            name: org.name,
            org_active: !org.suspended,
            user_id: owner.id,
            email: owner.email,
            user_active: !owner.suspended,
            available: String(org.available),
            reserved: String(org.reserved),
          },
        ];
      })
      .sort((a: any, b: any) => a.org_id.localeCompare(b.org_id));
    return {
      items: rows.slice(0, limit),
      next_cursor: rows.length > limit ? rows[limit - 1].org_id : null,
    };
  }
  const reason = typeof body?.reason === "string" ? body.reason.trim() : "";
  const recordAudit = (kind: string, targetType: string, target: string) => ({
    id: String(audit.length + 1),
    actor_user_id: user.id,
    action: kind,
    target_type: targetType,
    target_id: target,
    reason,
    created_at: now(),
  });
  if (
    method === "POST" &&
    resource === "orgs" &&
    field === "credits" &&
    action === "grants"
  ) {
    const key = headers["Idempotency-Key"];
    const credits = body?.credits;
    if (
      !key ||
      !reason ||
      reason.length > 500 ||
      typeof credits !== "string" ||
      !/^[1-9][0-9]{0,18}$/.test(credits)
    )
      fail(400, "INVALID_REQUEST", "Enter credits and an audit reason.");
    const org =
      db.orgs.find((o: any) => o.id === id && o.kind === "personal") ??
      fail(404, "NOT_FOUND", "Workspace not found.");
    const prior = audit.find(
      (entry: any) =>
        entry.org_id === id &&
        entry.actor_user_id === user.id &&
        entry.key === key,
    );
    if (prior) {
      if (prior.credits !== credits || prior.reason !== reason)
        fail(409, "IDEMPOTENCY_CONFLICT", "Grant already submitted.");
      return { grant_id: prior.id, credits };
    }
    if (org.suspended)
      fail(409, "ORGANIZATION_INACTIVE", "Workspace must be active.");
    if (!Number.isSafeInteger(org.available + Number(credits)))
      fail(409, "CREDIT_LIMIT", "Grant exceeds the mock balance limit.");
    const entry = recordAudit(
      "CREDIT_GRANT",
      "credit_grant",
      String(audit.length + 1),
    );
    org.available += Number(credits);
    audit.push({ ...entry, org_id: id, credits, key });
    db.ledger.push({
      id: crypto.randomUUID(),
      org_id: id,
      kind: "GRANT",
      available_delta: credits,
      reserved_delta: "0",
      reason_code: "ADMIN_GRANT",
      created_at: entry.created_at,
      job_id: null,
    });
    persist();
    return { grant_id: entry.id, credits };
  }
  if (
    method === "PATCH" &&
    resource === "accounts" &&
    (id === "users" || id === "organizations")
  ) {
    if (typeof body?.active !== "boolean" || !reason || reason.length > 500)
      fail(400, "INVALID_REQUEST", "Enter an audit reason.");
    const isUser = id === "users";
    if (isUser && field === user.id)
      fail(409, "INVALID_STATE", "Cannot change your own account state.");
    const account =
      (isUser ? db.users : db.orgs).find((entry: any) => entry.id === field) ??
      fail(404, "NOT_FOUND", "Account not found.");
    account.suspended = !body.active;
    const kind =
      (isUser ? "USER_" : "ORG_") + (body.active ? "REACTIVATE" : "SUSPEND");
    audit.push(recordAudit(kind, isUser ? "user" : "organization", field));
    persist();
    return { __status: 204 };
  }
  return fail(404, "NOT_FOUND", "No such endpoint.");
}

function route(
  method: string,
  url: URL,
  headers: Record<string, string>,
  body: any,
): any {
  load();
  tick();
  const qs = url.searchParams;
  const parts = url.pathname.split("/").filter(Boolean); // v1, ...
  const user = whoAmI(headers);

  if (method === "GET" && url.pathname === "/v1/me") {
    return {
      user: { id: user.id, email: user.email, is_admin: user.is_admin },
      organizations: db.orgs
        .filter((o: any) => o.members[user.id])
        .map((o: any) => ({
          id: o.id,
          name: o.name,
          kind: o.kind,
          role: o.members[user.id],
        })),
    };
  }
  if (method === "GET" && url.pathname === "/v1/catalog")
    return structuredClone(CATALOG);
  if (method === "GET" && url.pathname === "/v1/catalog/voices") {
    return {
      items: VOICES.map((v) => ({
        ...v,
        sample_url: synthUrl(`voice:${v.id}`, 4200),
      })),
    };
  }
  if (parts[1] === "admin" && parts[2] === "voices") {
    if (!user.is_admin) fail(403, "FORBIDDEN", "Admins only.");
    const [voiceId, action] = parts.slice(3);
    const globals = db.voices.filter(
      (v: any) => v.scope === "global" && ALIVE.includes(v.status),
    );
    if (!voiceId && method === "GET")
      return { voices: globals.sort(newest).map(voiceView) };
    const v =
      globals.find((x: any) => x.id === voiceId) ||
      fail(404, "NOT_FOUND", "No such voice.");
    if (method === "POST" && action && action !== "pick")
      return voiceAction(v, action, body, true);
  }
  if (parts[1] === "admin" && parts[2] !== "voices")
    return adminDashboard(method, parts, qs, user, headers, body);
  if (parts[1] !== "orgs" || !parts[2])
    fail(404, "NOT_FOUND", "No such endpoint.");
  const org = orgFor(user, parts[2]);
  const [res, id, sub] = parts.slice(3);
  const mine = (list: any[]) => list.filter((x) => x.org_id === org.id);

  if (res === "catalog" && !id && method === "GET")
    return structuredClone(CATALOG);

  if (res === "voices") {
    if (!id && method === "GET") {
      const scope = qs.get("scope") || "all";
      const status = qs.get("status");
      const jobId = qs.get("job_id");
      const list = db.voices
        .filter((v: any) => canSee(v, org, user))
        .filter((v: any) => scope === "all" || v.scope === scope)
        .filter((v: any) => (status ? v.status === status : true))
        .filter((v: any) => !jobId || v.job_id === jobId)
        .sort(newest);
      return {
        voices: list.map(voiceView),
        org_voice_count: orgVoiceCount(org).stored,
        org_voice_cap: designModel().models[0].limits.org_voice_cap,
      };
    }
    const v =
      db.voices.find((x: any) => x.id === id && canSee(x, org, user)) ||
      fail(404, "NOT_FOUND", "No such voice.");
    if (!sub && method === "GET") return voiceView(v);
    if (sub === "preview-url" && method === "GET") {
      if (!v.has_preview) fail(404, "NOT_FOUND", "This voice has no sample.");
      return {
        url: synthUrl(`voice:${v.id}`, 5200),
        expires_at: new Date(Date.now() + 15 * MIN).toISOString(),
      };
    }
    const own = v.org_id === org.id;
    if (!sub && method === "PATCH") return voiceAction(v, "rename", body, own);
    if (method === "POST" && ["pick", "trash", "restore", "keep"].includes(sub))
      return voiceAction(v, sub, body, own);
    fail(404, "NOT_FOUND", "No such endpoint.");
  }

  if (
    res === "estimates" &&
    method === "POST" &&
    body?.service === "voice_design"
  ) {
    const { variants, per } = validateDesign(body, org, user);
    return designEstimate(per, variants);
  }

  if (res === "estimates" && method === "POST" && AUDIO_TITLES[body?.service]) {
    const { est } = validateAudio(body, org);
    return est;
  }

  if (res === "estimates" && method === "POST") {
    if (body?.service !== "tts")
      fail(409, "MODEL_DISABLED", "This service is unavailable.");
    validateTts(body.model, body.input);
    return estimate(body.model, body.input);
  }

  if (res === "jobs" && !id && method === "POST") {
    const key = headers["Idempotency-Key"];
    if (!key) fail(400, "VALIDATION_FAILED", "Missing Idempotency-Key.");
    const prev = db.idem[key];
    if (prev) {
      if (prev.body !== JSON.stringify(body))
        fail(
          409,
          "IDEMPOTENCY_CONFLICT",
          "This key was used for a different request.",
        );
      const j = db.jobs.find((x: any) => x.id === prev.job_id);
      return {
        __status: 202,
        job_id: j.id,
        status: j.status,
        reserved_credits: j.reserved_credits,
        service: j.service,
      };
    }
    const running = mine(db.jobs).filter((j) =>
      ["ACCEPTED", "PROCESSING"].includes(j.status),
    ).length;
    if (body?.service === "voice_design") {
      const { variants, per, model } = validateDesign(body, org, user);
      if (running >= MAX_ACTIVE_JOBS) activeLimit();
      const { stored, making } = orgVoiceCount(org);
      const cap = designModel().models[0].limits.org_voice_cap;
      if (stored + making + variants > cap)
        fail(
          409,
          "ORG_VOICE_LIMIT",
          "Your organization has reached its voice limit.",
        );
      const est = designEstimate(per, variants);
      const max = Number(est.maximum_credits);
      if (Number(body.max_authorized_credits) < max)
        fail(409, "AUTHORIZATION_TOO_LOW", "The price changed.", {
          required: est.maximum_credits,
        });
      if (org.available < max)
        fail(402, "INSUFFICIENT_CREDITS", "Not enough credits.", {
          required: est.maximum_credits,
          available: String(org.available),
        });
      const text = String(body.description).toLowerCase();
      const job = {
        id: crypto.randomUUID(),
        org_id: org.id,
        user_id: user.id,
        service: "voice_design",
        model,
        status: "ACCEPTED",
        project_id: body.project_id || null,
        input: {
          name: String(body.name).trim(),
          description: String(body.description).trim(),
          gender: body.gender || null,
          language_code: body.language_code,
          base_voice: body.base_voice || null,
        },
        variants,
        reserved_credits: String(max),
        charged_credits: null,
        error_code: null,
        asset_id: null,
        created_at: now(),
        finished_at: null,
        sim: {
          per,
          runMs: 4000 + 1500 * variants,
          outcome: /\bfail\b/.test(text)
            ? "fail"
            : /\bpartial\b/.test(text)
              ? "partial"
              : "ok",
        },
      };
      db.jobs.push(job);
      ledgerAdd(org, "RESERVE", -max, max, job.id, "JOB_ACCEPTED");
      db.idem[key] = { job_id: job.id, body: JSON.stringify(body) };
      persist();
      return {
        __status: 202,
        job_id: job.id,
        status: job.status,
        reserved_credits: job.reserved_credits,
        service: job.service,
      };
    }
    if (AUDIO_TITLES[body?.service]) {
      const { est, prompt, maxMs, durationSeconds } = validateAudio(body, org);
      if (/\bpaused\b/i.test(prompt))
        fail(
          503,
          "PROVIDER_UNAVAILABLE",
          "Sound effects and Music are temporarily unavailable. Try again in 15 minutes or contact your admin.",
        );
      if (running >= MAX_ACTIVE_JOBS) activeLimit();
      // Authorized up to the longest clip; only the hold is reserved, so only the hold must be available.
      if (Number(body.max_authorized_credits) < Number(est.maximum_credits))
        fail(409, "AUTHORIZATION_TOO_LOW", "The price changed.", {
          required: est.maximum_credits,
        });
      const max = Number(est.estimated_credits);
      if (org.available < max)
        fail(402, "INSUFFICIENT_CREDITS", "Not enough credits.", {
          required: est.estimated_credits,
          available: String(org.available),
        });
      const overage = /\boverage\b/i.test(prompt);
      const job = {
        id: crypto.randomUUID(),
        org_id: org.id,
        user_id: user.id,
        service: body.service,
        model: AUDIO_MODEL,
        status: "ACCEPTED",
        project_id: body.project_id || null,
        input: {
          prompt,
          ...(durationSeconds != null
            ? { duration_seconds: durationSeconds }
            : {}),
        },
        reserved_credits: String(max),
        held_output_ms: maxMs, // the length the hold pays for
        charged_credits: null,
        error_code: null,
        asset_id: null,
        created_at: now(),
        finished_at: null,
        sim: {
          maxMs: overage ? AUDIO_PROVIDER_MAX_MS : maxMs,
          // About the length asked for; without one, somewhere inside the hold
          outputMs: Math.round(
            overage
              ? maxMs * 3
              : durationSeconds != null
                ? durationSeconds * 1000
                : maxMs * (0.3 + Math.random() * 0.6),
          ),
          runMs: 5000,
          outcome: /\bfail\b/i.test(prompt)
            ? "fail"
            : /\boutage\b/i.test(prompt)
              ? "outage"
              : "ok",
        },
      };
      db.jobs.push(job);
      ledgerAdd(org, "RESERVE", -max, max, job.id, "JOB_ACCEPTED");
      db.idem[key] = { job_id: job.id, body: JSON.stringify(body) };
      persist();
      return {
        __status: 202,
        job_id: job.id,
        status: job.status,
        reserved_credits: job.reserved_credits,
        service: job.service,
      };
    }
    if (body?.service !== "tts")
      fail(409, "MODEL_DISABLED", "This service is unavailable.");
    validateTts(body.model, body.input);
    if (
      body.project_id &&
      !db.projects.some(
        (p: any) =>
          p.id === body.project_id &&
          p.org_id === org.id &&
          !p.is_archived &&
          !p.status,
      )
    )
      fail(404, "NOT_FOUND", "That project does not exist.");
    if (running >= MAX_ACTIVE_JOBS) activeLimit();
    const est = estimate(body.model, body.input);
    const max = Number(est.maximum_credits);
    if (Number(body.max_authorized_credits) < max)
      fail(409, "AUTHORIZATION_TOO_LOW", "The price changed.", {
        required: est.maximum_credits,
      });
    if (org.available < max)
      fail(402, "INSUFFICIENT_CREDITS", "Not enough credits.", {
        required: est.maximum_credits,
        available: String(org.available),
      });
    const text = (body.input.turns || [])
      .map((t: any) => t.text)
      .join(" ")
      .toLowerCase();
    const job = {
      id: crypto.randomUUID(),
      org_id: org.id,
      user_id: user.id,
      service: "tts",
      model: body.model,
      status: "ACCEPTED",
      project_id: body.project_id || null,
      input: body.input,
      reserved_credits: String(max),
      charged_credits: null,
      error_code: null,
      asset_id: null,
      created_at: now(),
      finished_at: null,
      sim: {
        outputMs: est.estimated_output_ms,
        runMs: 4000 + Math.min(4000, est.estimated_output_ms / 20),
        outcome: /\bfail\b/.test(text)
          ? "fail"
          : /\breconcile\b/.test(text)
            ? "reconcile"
            : "ok",
      },
    };
    db.jobs.push(job);
    ledgerAdd(org, "RESERVE", -max, max, job.id, "JOB_ACCEPTED");
    db.idem[key] = { job_id: job.id, body: JSON.stringify(body) };
    persist();
    return {
      __status: 202,
      job_id: job.id,
      status: job.status,
      reserved_credits: job.reserved_credits,
    };
  }
  if (res === "jobs" && !id && method === "GET") {
    const statuses = (qs.get("status") || "").split(",").filter(Boolean);
    const services = (qs.get("service") || "").split(",").filter(Boolean);
    const pid = qs.get("project_id");
    const list = mine(db.jobs)
      .filter(
        (j) =>
          (!statuses.length || statuses.includes(j.status)) &&
          (!services.length || services.includes(j.service)) &&
          (!pid || j.project_id === pid),
      )
      .sort(newest);
    const out = pageOf(list, qs);
    return { ...out, items: out.items.map((j) => jobView(j)) };
  }
  if (res === "jobs" && id && method === "GET") {
    const j =
      mine(db.jobs).find((x) => x.id === id) ||
      fail(404, "NOT_FOUND", "No such job.");
    return jobView(j, true);
  }

  if (res === "recycle-bin" && method === "GET") {
    if (id === "projects")
      return pageOf(
        mine(db.projects)
          .filter((p) => p.status === "TRASHED")
          .sort(newest)
          .map(projectView),
        qs,
      );
    if (id === "assets")
      return pageOf(
        mine(db.assets)
          .filter((a) => a.deletion_status === "TRASHED")
          .sort(newest)
          .map(assetView),
        qs,
      );
  }

  if (res === "assets") {
    const asset = id
      ? mine(db.assets).find(
          (a) => a.id === id && a.deletion_status !== "DELETED",
        ) || fail(404, "NOT_FOUND", "No such clip.")
      : null;
    if (!id && method === "GET") {
      const pid = qs.get("project_id");
      const q = (qs.get("q") || "").toLowerCase();
      const svc = qs.get("service");
      const list = mine(db.assets)
        .filter((a) => a.deletion_status === "ACTIVE")
        .filter(
          (a) =>
            !pid || (pid === "none" ? !a.project_id : a.project_id === pid),
        )
        .filter((a) => !svc || svc.split(",").includes(a.service))
        .map(assetView)
        .filter(
          (a) =>
            !q ||
            `${a.title ?? ""} ${a.summary} ${a.voices.map((v: any) => `${v.speaker} ${v.voice_id}`).join(" ")}`
              .toLowerCase()
              .includes(q),
        )
        .sort(newest);
      return pageOf(list, qs);
    }
    if (!sub && method === "GET") return assetView(asset);
    if (sub === "url" && method === "GET") {
      if (asset.deletion_status !== "ACTIVE")
        fail(404, "NOT_FOUND", "This clip was deleted.");
      return {
        url: synthUrl(`asset:${asset.id}`, asset.duration_ms),
        expires_at: new Date(Date.now() + 15 * MIN).toISOString(),
      };
    }
    if (sub === "restore" && method === "POST") {
      if (asset.deletion_status !== "TRASHED")
        fail(409, "INVALID_STATE", "This clip cannot be restored.");
      if (mine(db.projects).some((p) => p.id === asset.project_id && p.status))
        asset.project_id = null;
      asset.deletion_status = "ACTIVE";
      asset.purge_after = null;
      asset.trashed_by_project = null;
      persist();
      return {};
    }
    if (method === "PATCH") {
      if (asset.deletion_status !== "ACTIVE")
        fail(409, "INVALID_STATE", "This clip is in the recycle bin.");
      if (body?.title !== undefined) {
        const title = String(body.title).trim();
        if (!title || title.length > 200)
          fail(
            400,
            "VALIDATION_FAILED",
            "Give the clip a title of up to 200 characters.",
          );
        asset.title = title;
        persist();
        return assetView(asset);
      }
      const pid = body?.project_id ?? null;
      if (
        pid &&
        !db.projects.some(
          (p: any) =>
            p.id === pid && p.org_id === org.id && !p.status && !p.is_archived,
        )
      )
        fail(404, "NOT_FOUND", "That project does not exist.");
      asset.project_id = pid;
      persist();
      return assetView(asset);
    }
    if (method === "DELETE") {
      if (asset.deletion_status === "ACTIVE") {
        asset.deletion_status = "TRASHED";
        asset.purge_after = new Date(
          Date.now() + 15 * 24 * 60 * MIN,
        ).toISOString();
        persist();
      }
      return { __status: 202, deletion_status: "TRASHED" };
    }
  }

  if (res === "projects") {
    const list = mine(db.projects).filter((p) => !p.status);
    const nameTaken = (name: string, except?: string) =>
      list.some(
        (p) => p.id !== except && p.name.toLowerCase() === name.toLowerCase(),
      );
    if (!id && method === "GET") {
      return {
        items: list.sort(newest).map(projectView),
        unfiled_count: mine(db.assets).filter(
          (a) => !a.project_id && a.deletion_status === "ACTIVE",
        ).length,
      };
    }
    if (!id && method === "POST") {
      const name = String(body?.name || "")
        .replace(/\s+/g, " ")
        .trim();
      if (!name || name.length > 80)
        fail(
          400,
          "VALIDATION_FAILED",
          "Give the project a name of up to 80 characters.",
        );
      if (nameTaken(name))
        fail(
          409,
          "PROJECT_NAME_TAKEN",
          "A project with this name already exists.",
        );
      const p = {
        id: crypto.randomUUID(),
        org_id: org.id,
        name,
        description: "",
        is_archived: false,
        created_at: now(),
      };
      db.projects.push(p);
      persist();
      return projectView(p);
    }
    if (
      id &&
      (method === "DELETE" || (sub === "restore" && method === "POST"))
    ) {
      const p =
        mine(db.projects).find(
          (project) => project.id === id && project.status !== "DELETED",
        ) || fail(404, "NOT_FOUND", "No such project.");
      if (method === "DELETE") {
        if (p.status === "TRASHED") return {};
        if (
          mine(db.jobs).some(
            (j) =>
              j.project_id === id &&
              ["ACCEPTED", "PROCESSING", "RECONCILING"].includes(j.status),
          )
        )
          fail(409, "PROJECT_HAS_ACTIVE_JOBS", "This project has active jobs.");
        p.status = "TRASHED";
        p.purge_after = new Date(Date.now() + 15 * 24 * 60 * MIN).toISOString();
        for (const clip of mine(db.assets)) {
          if (clip.project_id !== id || clip.deletion_status !== "ACTIVE")
            continue;
          clip.deletion_status = "TRASHED";
          clip.trashed_by_project = id;
          clip.purge_after = p.purge_after;
        }
      } else {
        if (p.status !== "TRASHED")
          fail(409, "INVALID_STATE", "This project cannot be restored.");
        if (nameTaken(p.name))
          fail(
            409,
            "PROJECT_NAME_TAKEN",
            "A project with this name already exists.",
          );
        delete p.status;
        p.purge_after = null;
        for (const clip of mine(db.assets)) {
          if (
            clip.trashed_by_project !== id ||
            clip.deletion_status !== "TRASHED"
          )
            continue;
          clip.deletion_status = "ACTIVE";
          clip.trashed_by_project = null;
          clip.purge_after = null;
        }
      }
      persist();
      return {};
    }
    if (id && method === "PATCH") {
      const p =
        list.find((x) => x.id === id) ||
        fail(404, "NOT_FOUND", "No such project.");
      if (body?.name !== undefined) {
        const name = String(body.name).replace(/\s+/g, " ").trim();
        if (!name || name.length > 80)
          fail(
            400,
            "VALIDATION_FAILED",
            "Give the project a name of up to 80 characters.",
          );
        if (nameTaken(name, p.id))
          fail(
            409,
            "PROJECT_NAME_TAKEN",
            "A project with this name already exists.",
          );
        p.name = name;
      }
      if (body?.is_archived !== undefined)
        p.is_archived = Boolean(body.is_archived);
      persist();
      return projectView(p);
    }
  }

  if (res === "credits" && id === "balance" && method === "GET")
    return {
      available: String(org.available),
      reserved: String(org.reserved),
      last_overage: lastOverage(org),
    };
  if (res === "credits" && id === "ledger" && method === "GET") {
    const out = pageOf(mine(db.ledger).sort(newest), qs);
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    return { ...out, items: out.items.map(({ org_id, ...e }) => e) };
  }

  fail(404, "NOT_FOUND", "No such endpoint.");
}

/** Called by lib/api.ts in mock mode. Resolves to { status, data } like a real response. */
export async function handle({
  method,
  path,
  headers,
  body,
}: {
  method: string;
  path: string;
  headers: Record<string, string>;
  body?: any;
}): Promise<{ status: number; data: any }> {
  await new Promise((r) => setTimeout(r, 120 + Math.random() * 180));
  const requestId = `mock-${Math.random().toString(36).slice(2, 10)}`;
  try {
    const data = route(
      method,
      new URL(path, "http://mock.local"),
      headers,
      body === undefined ? undefined : structuredClone(body),
    );
    const status = data?.__status || 200;
    if (data) delete data.__status;
    return { status, data };
  } catch (err) {
    if (!(err instanceof Fail)) throw err;
    return {
      status: err.status,
      data: {
        error: {
          code: err.code,
          message: err.message,
          request_id: requestId,
          details: err.details,
        },
      },
    };
  }
}
