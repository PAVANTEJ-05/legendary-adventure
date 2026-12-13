// NEXT_PUBLIC_AUTH_MODE=local. Each test file runs in its own process, so the mode is set before the app's
// modules are loaded.
import assert from "node:assert/strict";
import test from "node:test";

process.env.NEXT_PUBLIC_AUTH_MODE = "local";

const { LOCAL, SUPPORTS, canFilterJobsByStatus } = await import(
  "../lib/config"
);
const { handle } = await import("../lib/backend");
const { setStoreScope } = await import("../lib/store");
const { localCatalog } = await import("../lib/gemini-tts");
const script = await import("../components/speak/script");

const ORG = "20000000-0000-4000-8000-000000000001";
const PROJECT = "30000000-0000-4000-8000-000000000001";
const MODEL = "gemini-3.8-flash-tts";
const LIMITS = localCatalog().services[0].models[0].limits;

type Sent = { path: string; method?: string; body?: any; headers?: any };

/** handle() with a fake backend that records each request and answers `reply`. */
async function call(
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

const conversation = {
  service: "tts",
  model: MODEL,
  input: {
    speakers: [
      { name: "Maya", voice_id: "Kore" },
      { name: "Leo", voice_id: "puck" },
    ],
    turns: [
      { speaker: "Maya", text: "Did you hear that?", style: "" },
      { speaker: "Leo", text: "Hear what?", style: "Dry and sarcastic" },
    ],
  },
};

const scriptOf = (blocks: [string, string][], voices: string[] = []) => {
  const names = [...new Set(blocks.map(([n]) => n))];
  return {
    model: MODEL,
    speakers: names.map((name, i) => ({
      name,
      voice: voices[i] ?? "Kore",
    })),
    blocks: blocks.map(([speaker, text]) => script.newBlock(speaker, text)),
  };
};

test("config: local mode has the catalog, the voice library and dialogue", () => {
  assert.equal(LOCAL, true);
  assert.equal(SUPPORTS.catalog, true);
  assert.equal(SUPPORTS.voiceLibrary, true);
  assert.equal(SUPPORTS.dialogue, true);
  // Still not in the backend
  assert.equal(SUPPORTS.jobAsset, false);
  assert.equal(SUPPORTS.jobDetails, false);
});

test("config: local mode filters jobs by status (the active-job count)", () => {
  assert.equal(canFilterJobsByStatus(), true);
});

test("backend: GET /v1/catalog answers the fixed Gemini catalog without calling the backend", async () => {
  const { res, sent } = await call("GET", "/v1/catalog");
  assert.equal(sent.length, 0);
  assert.equal(res.status, 200);
  assert.deepEqual(res.data, localCatalog());
});

test("backend: GET /v1/catalog/voices answers the Gemini voices without calling the backend", async () => {
  const { res, sent } = await call("GET", "/v1/catalog/voices");
  assert.equal(sent.length, 0);
  assert.equal(res.status, 200);
  assert.ok(res.data.items.some((v: any) => v.id === "Kore"));
});

test("backend: a v2 estimate is sent as the backend's dialogue request", async () => {
  const { res, sent } = await call(
    "POST",
    `/v1/orgs/${ORG}/estimates`,
    { ...conversation, schema_version: 2, project_id: PROJECT },
    () => ({
      status: 200,
      data: { estimated_credits: "15", max_credits: "15", pricing_version: 1 },
    }),
  );
  assert.equal(sent.length, 1);
  assert.equal(sent[0].path, `/v1/orgs/${ORG}/estimates`);
  assert.deepEqual(sent[0].body, {
    schema_version: 2,
    service: "tts",
    model: MODEL,
    project_id: PROJECT,
    input: {
      speakers: [
        { id: "speaker-1", voice_id: "Kore" },
        { id: "speaker-2", voice_id: "Puck" },
      ],
      turns: [
        { speaker: "speaker-1", text: "Did you hear that?" },
        {
          speaker: "speaker-2",
          text: "Hear what?",
          style: "Dry and sarcastic",
        },
      ],
    },
  });
  assert.deepEqual(res.data, {
    estimated_credits: "15",
    maximum_credits: "15",
    estimated_output_ms: null,
  });
});

test("backend: a v2 job carries the credit authorization and idempotency key", async () => {
  const { res, sent } = await call(
    "POST",
    `/v1/orgs/${ORG}/jobs`,
    { ...conversation, schema_version: 2, max_authorized_credits: "15" },
    () => ({
      status: 202,
      data: { job_id: "j-1", status: "ACCEPTED", reserved_credits: "15" },
    }),
  );
  assert.equal(sent[0].body.schema_version, 2);
  assert.equal(sent[0].body.max_authorized_credits, "15");
  assert.equal(sent[0].body.input.turns.length, 2);
  assert.equal(sent[0].headers["Idempotency-Key"], "k-1");
  assert.equal(res.status, 202);
  assert.equal(res.data.job_id, "j-1");
});

test("backend: an oversize or voiceless v2 script is refused before it is sent", async () => {
  const long = {
    ...conversation,
    schema_version: 2,
    input: {
      ...conversation.input,
      turns: [{ speaker: "Maya", text: "x".repeat(16_400) }],
    },
  };
  let { res, sent } = await call("POST", `/v1/orgs/${ORG}/estimates`, long);
  assert.equal(sent.length, 0);
  assert.equal(res.status, 400);
  assert.equal(res.data.error.code, "VALIDATION_FAILED");
  assert.match(res.data.error.message, /too long to send/);

  ({ res, sent } = await call("POST", `/v1/orgs/${ORG}/estimates`, {
    ...conversation,
    schema_version: 2,
    input: { speakers: [], turns: conversation.input.turns },
  }));
  assert.equal(sent.length, 0);
  assert.equal(res.data.error.message, "Choose a voice for each speaker.");
});

test("backend: v2 for another model is not supported; v1 still reads one block", async () => {
  let { res, sent } = await call("POST", `/v1/orgs/${ORG}/estimates`, {
    ...conversation,
    schema_version: 2,
    model: "other",
  });
  assert.equal(sent.length, 0);
  assert.equal(res.data.error.code, "NOT_SUPPORTED");

  ({ res, sent } = await call(
    "POST",
    `/v1/orgs/${ORG}/estimates`,
    conversation,
  ));
  assert.equal(sent.length, 0);
  assert.match(res.data.error.message, /one block with one voice/);
});

test("backend: the backend's MODEL_INPUT_LIMIT reads as a script that is too long", async () => {
  const { res } = await call(
    "POST",
    `/v1/orgs/${ORG}/estimates`,
    { ...conversation, schema_version: 2 },
    () => ({
      status: 400,
      data: { error: { code: "MODEL_INPUT_LIMIT", message: "x" } },
    }),
  );
  assert.equal(res.data.error.code, "VALIDATION_FAILED");
  assert.match(res.data.error.message, /too long for this model/);
});

test("script: estimateInput asks for v2 for Gemini 3.8 Flash TTS, one voice or many", () => {
  const one = script.estimateInput(scriptOf([["A", "Hello"]]), MODEL);
  assert.equal(one?.schema_version, 2);
  assert.deepEqual(one?.input, {
    speakers: [{ name: "A", voice_id: "Kore" }],
    turns: [{ speaker: "A", text: "Hello", style: "" }],
  });
  const two = script.estimateInput(
    scriptOf(
      [
        ["A", "Hello"],
        ["B", "Hi"],
        ["A", " "],
      ],
      ["Kore", "Puck"],
    ),
    MODEL,
  );
  assert.equal(two?.schema_version, 2);
  assert.equal(two?.input.turns.length, 2);
  assert.equal(two?.input.speakers.length, 2);
  assert.equal(
    "schema_version" in script.estimateInput(scriptOf([["A", "x"]]), "m")!,
    false,
  );
  assert.equal(script.estimateInput(scriptOf([["A", " "]]), MODEL), null);
  assert.equal(script.estimateInput(scriptOf([["A", "x"]]), null), null);
});

test("script: voices default to Gemini's official names", () => {
  assert.deepEqual(script.FALLBACK_VOICES.slice(0, 4), [
    "Kore",
    "Puck",
    "Charon",
    "Aoede",
  ]);
  assert.equal(script.FALLBACK_VOICES.length, 30);
  assert.equal(new Set(script.FALLBACK_VOICES).size, 30);
  assert.ok(script.FALLBACK_VOICES.every((v) => /^[A-Z]/.test(v)));
  assert.deepEqual(script.defaultSpeakers(), [
    { name: "Speaker 1", voice: "Kore" },
  ]);
  const n = script.FALLBACK_VOICES.length;
  assert.equal(script.fallbackVoice(1), script.FALLBACK_VOICES[1]);
  assert.equal(script.fallbackVoice(n), "Kore");
  assert.equal(script.fallbackVoice(n + 1), script.FALLBACK_VOICES[1]);
});

test("script: loadState turns saved lowercase voices into official names", () => {
  const data = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => data.set(k, v),
    },
  });
  setStoreScope("u:o");
  try {
    data.set(
      "adcuesta:u:o:speak2",
      JSON.stringify({
        model: MODEL,
        speakers: [
          { name: "Maya", voice: "kore" },
          { name: "Leo", voice: "PUCK" },
          { name: "Sam", voice: "designed-1" },
        ],
        blocks: [{ speaker: "Leo", text: "", style: "" }],
      }),
    );
    const state = script.loadState();
    assert.equal(state.model, MODEL);
    assert.deepEqual(state.speakers, [
      { name: "Maya", voice: "Kore" },
      { name: "Leo", voice: "Puck" },
      { name: "Sam", voice: "designed-1" },
    ]);
    assert.equal(state.blocks.length, 1);
    assert.equal(state.blocks[0].speaker, "Leo");

    data.clear();
    assert.deepEqual(script.loadState().speakers, [
      { name: "Speaker 1", voice: "Kore" },
    ]);
  } finally {
    setStoreScope(null);
  }
});

test("script: scriptProblem enforces the v2 character, per-block and request size limits", () => {
  const check = (s: ReturnType<typeof scriptOf>) =>
    script.scriptProblem(s, LIMITS, script.estimateInput(s, MODEL));
  assert.equal(check(scriptOf([["A", "Hello"]])), null);
  assert.equal(check(scriptOf([["A", "x".repeat(8000)]])), null);
  assert.equal(
    check(
      scriptOf([
        ["A", "Hi"],
        ["A", "x".repeat(8001)],
      ]),
    ),
    "Block 2 is longer than 8,000 characters. Split it into two blocks.",
  );
  assert.equal(
    check(
      scriptOf([
        ["A", "x".repeat(8000)],
        ["B", "x".repeat(8000)],
        ["A", "x".repeat(300)],
      ]),
    ),
    "The script is too long to send in one request. Shorten it.",
  );
  // Multi-byte text reaches the byte limit before the character limit.
  assert.equal(
    check(
      scriptOf([
        ["A", "é".repeat(4500)],
        ["B", "é".repeat(4500)],
      ]),
    ),
    "The script is too long to send in one request. Shorten it.",
  );
  const many = scriptOf(
    Array.from({ length: 3 }, (): [string, string] => ["A", "x".repeat(6000)]),
  );
  assert.equal(check(many), "18,000 / 16,384 characters. Shorten the script.");
  // A speaker without a voice is left for the estimate to report.
  const voiceless = scriptOf([["A", "Hi"]]);
  voiceless.speakers[0].voice = "";
  assert.equal(check(voiceless), null);
});
