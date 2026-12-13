import { createHash } from "node:crypto";
import {
  createServer,
  request as localRequest,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { request } from "node:https";
import { afterEach, describe, expect, test } from "vitest";
import {
  callDisplayName,
  geminiVoiceProvider,
  maxDisplayNameLength,
  VoiceProviderError,
  type DesignVoiceRequest,
} from "../../src/integrations/gemini/voices.js";

// 24 kHz mono s16le WAV, one frame, with a trailing C2PA chunk (as Gemini returns).
const native = Buffer.from(
  "524946463200000057415645666d74201000000001000100c05d000080bb0000020010006461746102000000ff00433250410300000001020300",
  "hex",
);
const apiKey = "test-key-123";
const voiceId = "voice_k51uwnhqgsto";
const expire = "2027-12-12T03:20:05.550969428Z";
const designRequest: DesignVoiceRequest = {
  displayName: "Narrator #call1",
  description: "A calm, warm documentary narrator.",
  gender: "female",
  languageCode: "en-IN",
  model: "gemini-3.8-flash-tts",
};
const voiceBody = (overrides: Record<string, unknown> = {}) => ({
  id: voiceId,
  model: "models/gemini-3.8-flash-tts",
  type: "prompted",
  display_name: "Narrator #call1",
  gender: "female",
  language_code: "en-IN",
  prompted: { input: "A calm, warm documentary narrator." },
  expire_time: expire,
  sample_audio: { mime_type: "audio/wav", data: native.toString("base64") },
  usage: {
    total_input_tokens: 191,
    total_output_tokens: 625,
    total_thought_tokens: 79,
    total_tokens: 895,
  },
  ...overrides,
});

type Seen = {
  method: string;
  url: string;
  originalUrl: string;
  key: string | undefined;
  body: string;
};
type Handler = (req: IncomingMessage, res: ServerResponse) => void;
const servers: ReturnType<typeof createServer>[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

/** Loopback server answering each request with the next handler; records every request. */
async function loopback(...handlers: Handler[]) {
  const seen: Seen[] = [];
  const originals: string[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      seen.push({
        method: req.method ?? "",
        url: req.url ?? "",
        originalUrl: originals[seen.length] ?? "",
        key: req.headers["x-goog-api-key"] as string | undefined,
        body: Buffer.concat(chunks).toString("utf8"),
      });
      const handler = handlers[seen.length - 1];
      if (handler) handler(req, res);
      else res.writeHead(599).end();
    });
  });
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Missing test listener");
  const send = ((url: string, options: object, onResponse: () => void) => {
    originals.push(url);
    const target = new URL(url);
    return localRequest(
      `http://127.0.0.1:${address.port}${target.pathname}${target.search}`,
      options,
      onResponse,
    );
  }) as unknown as typeof request;
  return { seen, send };
}

const json =
  (body: unknown, status = 200): Handler =>
  (_req, res) =>
    res
      .writeHead(status, { "content-type": "application/json" })
      .end(JSON.stringify(body));
const raw =
  (text: string, status = 200): Handler =>
  (_req, res) =>
    res.writeHead(status).end(text);
const googleError = (code: number, status: string, message = "nope") => ({
  error: { code, message, status },
});

describe("design", () => {
  test("posts one create with base_voice under prompted and keeps the C2PA WAV bytes", async () => {
    const { seen, send } = await loopback(json(voiceBody()));
    const provider = geminiVoiceProvider({ apiKey, send });
    const outcome = await provider.design({
      ...designRequest,
      baseVoice: "Puck",
    });
    expect(outcome).toEqual({
      kind: "created",
      voice: {
        voiceId,
        model: "gemini-3.8-flash-tts",
        displayName: "Narrator #call1",
        expireTime: expire,
        type: "prompted",
        description: "A calm, warm documentary narrator.",
        gender: "female",
        languageCode: "en-IN",
        sample: {
          wav: native,
          mimeType: "audio/wav",
          durationMs: 1,
          sha256: createHash("sha256").update(native).digest("hex"),
        },
      },
      usage: { inputTokens: 191, outputTokens: 625, thoughtTokens: 79 },
    });
    if (outcome.kind === "created")
      expect(outcome.voice.sample?.wav.equals(native)).toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      method: "POST",
      url: "/v1beta/voices",
      originalUrl: "https://generativelanguage.googleapis.com/v1beta/voices",
      key: apiKey,
    });
    expect(JSON.parse(seen[0]!.body)).toEqual({
      store: true,
      voice: {
        model: "gemini-3.8-flash-tts",
        type: "prompted",
        display_name: "Narrator #call1",
        gender: "female",
        language_code: "en-IN",
        prompted: {
          input: "A calm, warm documentary narrator.",
          base_voice: "Puck",
        },
      },
    });
  });

  test("omits optional fields and reports null usage when absent", async () => {
    const { seen, send } = await loopback(
      json(voiceBody({ usage: undefined })),
    );
    const outcome = await geminiVoiceProvider({ apiKey, send }).design({
      ...designRequest,
      gender: undefined,
    });
    expect(outcome).toMatchObject({ kind: "created", usage: null });
    const body = JSON.parse(seen[0]!.body);
    expect(body.voice).not.toHaveProperty("gender");
    expect(body.voice.prompted).toEqual({
      input: "A calm, warm documentary narrator.",
    });
  });

  test.each([
    [
      "400",
      json(googleError(400, "INVALID_ARGUMENT", "bad prompt"), 400),
      {
        kind: "rejected",
        status: 400,
        code: "INVALID_ARGUMENT",
        message: "bad prompt",
      },
    ],
    [
      "404",
      json(googleError(404, "NOT_FOUND"), 404),
      { kind: "rejected", status: 404, code: "NOT_FOUND", message: "nope" },
    ],
    [
      "400 without a Google body",
      raw("<html>", 400),
      { kind: "rejected", status: 400, code: "HTTP_400", message: "" },
    ],
    ["401", raw("", 401), { kind: "credential", status: 401 }],
    [
      "403",
      json(googleError(403, "PERMISSION_DENIED"), 403),
      { kind: "credential", status: 403 },
    ],
    [
      "429",
      json(googleError(429, "RESOURCE_EXHAUSTED"), 429),
      { kind: "throttled", status: 429 },
    ],
    [
      "RESOURCE_EXHAUSTED on another status",
      json(googleError(400, "RESOURCE_EXHAUSTED"), 400),
      { kind: "throttled", status: 400 },
    ],
    [
      "500",
      json(googleError(500, "INTERNAL"), 500),
      { kind: "unknown", reason: "server", status: 500 },
    ],
    ["503", raw("", 503), { kind: "unknown", reason: "server", status: 503 }],
    [
      "504",
      json(googleError(504, "DEADLINE_EXCEEDED"), 504),
      { kind: "unknown", reason: "server", status: 504 },
    ],
    ["302", raw("", 302), { kind: "unknown", reason: "malformed" }],
    ["malformed JSON", raw("{"), { kind: "unknown", reason: "malformed" }],
    [
      "missing id",
      json(voiceBody({ id: "nope" })),
      { kind: "unknown", reason: "malformed" },
    ],
    [
      "missing sample",
      json(voiceBody({ sample_audio: undefined })),
      { kind: "unknown", reason: "malformed", voiceId },
    ],
    [
      "bad WAV",
      json(
        voiceBody({ sample_audio: { mime_type: "audio/wav", data: "YmFk" } }),
      ),
      { kind: "unknown", reason: "malformed", voiceId },
    ],
    [
      "non-canonical base64",
      json(
        voiceBody({
          sample_audio: {
            mime_type: "audio/wav",
            data: native.toString("base64").replace(/=*$/, ""),
          },
        }),
      ),
      { kind: "unknown", reason: "malformed", voiceId },
    ],
    [
      "wrong mime type",
      json(
        voiceBody({
          sample_audio: {
            mime_type: "audio/mpeg",
            data: native.toString("base64"),
          },
        }),
      ),
      { kind: "unknown", reason: "malformed", voiceId },
    ],
  ] as const)(
    "maps %s after exactly one request",
    async (_name, handler, expected) => {
      const { seen, send } = await loopback(handler);
      await expect(
        geminiVoiceProvider({ apiKey, send }).design(designRequest),
      ).resolves.toEqual(expected);
      expect(seen).toHaveLength(1);
    },
  );

  test("reports a timeout as unknown and does not retry", async () => {
    const { seen, send } = await loopback(() => {});
    await expect(
      geminiVoiceProvider({
        apiKey,
        send,
        timeouts: { createMs: 150 },
      }).design(designRequest),
    ).resolves.toEqual({ kind: "unknown", reason: "timeout" });
    expect(seen).toHaveLength(1);
  });

  test("reports a timeout mid-body as unknown timeout", async () => {
    const { seen, send } = await loopback((_req, res) => {
      res.writeHead(200);
      res.write("{");
    });
    await expect(
      geminiVoiceProvider({
        apiKey,
        send,
        timeouts: { createMs: 150 },
      }).design(designRequest),
    ).resolves.toEqual({ kind: "unknown", reason: "timeout" });
    expect(seen).toHaveLength(1);
  });

  test("reports a dropped connection as unknown network", async () => {
    const { seen, send } = await loopback((req) => req.socket.destroy());
    await expect(
      geminiVoiceProvider({ apiKey, send }).design(designRequest),
    ).resolves.toEqual({ kind: "unknown", reason: "network" });
    expect(seen).toHaveLength(1);
  });

  test("stops reading an oversized 200 and reports it as malformed", async () => {
    const { seen, send } = await loopback((_req, res) => {
      res.writeHead(200);
      res.end(Buffer.alloc(12 * 1024 * 1024, 0x20));
    });
    await expect(
      geminiVoiceProvider({ apiKey, send }).design(designRequest),
    ).resolves.toEqual({ kind: "unknown", reason: "malformed" });
    expect(seen).toHaveLength(1);
  });

  test("rejects an invalid request locally without a call", async () => {
    const { seen, send } = await loopback();
    const provider = geminiVoiceProvider({ apiKey, send });
    for (const bad of [
      { ...designRequest, displayName: "" },
      { ...designRequest, displayName: "x".repeat(maxDisplayNameLength + 1) },
      { ...designRequest, description: "" },
      { ...designRequest, languageCode: "English" },
      { ...designRequest, baseVoice: "../etc" },
      { ...designRequest, model: "gpt" },
    ])
      await expect(provider.design(bad)).resolves.toMatchObject({
        kind: "rejected",
        status: 0,
        code: "LOCAL_VALIDATION",
      });
    expect(seen).toHaveLength(0);
  });

  test("never returns the API key, even when Google echoes it", async () => {
    const { send } = await loopback(
      json(googleError(400, "INVALID_ARGUMENT", `key ${apiKey} bad`), 400),
    );
    const outcome = await geminiVoiceProvider({ apiKey, send }).design(
      designRequest,
    );
    expect(outcome).toMatchObject({ message: "key [redacted] bad" });
    expect(JSON.stringify(outcome)).not.toContain(apiKey);
  });
});

describe("list and recovery", () => {
  const prompted = (id: string, name: string) => ({
    id,
    model: "models/gemini-3.8-flash-tts",
    type: "prompted",
    display_name: name,
    expire_time: expire,
    gender: "male",
    language_code: "en-US",
    prompted: { input: "desc" },
  });
  const prebuilt = (id: string, name: string) => ({
    id,
    model: "models/gemini-3.8-flash-tts",
    type: "prebuilt",
    display_name: name,
  });

  test("findByDisplayName pages through list and ignores prebuilt voices", async () => {
    const { seen, send } = await loopback(
      json({
        voices: [
          prompted("voice_a1", "Other #x"),
          prebuilt("voice_p1", "Narrator #call1"),
        ],
        next_page_token: "t2",
      }),
      json({ voices: [prompted("voice_b2", "Narrator #call1")] }),
    );
    await expect(
      geminiVoiceProvider({ apiKey, send }).findByDisplayName(
        "Narrator #call1",
      ),
    ).resolves.toEqual({
      voiceId: "voice_b2",
      model: "gemini-3.8-flash-tts",
      displayName: "Narrator #call1",
      expireTime: expire,
      type: "prompted",
      description: "desc",
      gender: "male",
      languageCode: "en-US",
    });
    expect(seen.map((s) => [s.method, s.url])).toEqual([
      ["GET", "/v1beta/voices?type=prompted&page_size=50"],
      ["GET", "/v1beta/voices?type=prompted&page_size=50&page_token=t2"],
    ]);
  });

  test("findByDisplayName stops at the first match and returns null only after a full scan", async () => {
    const found = await loopback(
      json({
        voices: [prompted("voice_a1", "Narrator #call1")],
        next_page_token: "t2",
      }),
    );
    await expect(
      geminiVoiceProvider({ apiKey, send: found.send }).findByDisplayName(
        "Narrator #call1",
      ),
    ).resolves.toMatchObject({ voiceId: "voice_a1" });
    expect(found.seen).toHaveLength(1);

    const missing = await loopback(
      json({ voices: [prompted("voice_a1", "A")], next_page_token: "t2" }),
      json({ voices: [], next_page_token: "" }),
    );
    await expect(
      geminiVoiceProvider({ apiKey, send: missing.send }).findByDisplayName(
        "Narrator #call1",
      ),
    ).resolves.toBeNull();
    expect(missing.seen).toHaveLength(2);
  });

  test("listPrompted throws instead of returning a partial scan at the page limit", async () => {
    const { seen, send } = await loopback(
      json({ voices: [], next_page_token: "t2" }),
      json({ voices: [], next_page_token: "t3" }),
    );
    const provider = geminiVoiceProvider({ apiKey, send, maxPages: 2 });
    await expect(provider.findByDisplayName("x")).rejects.toMatchObject({
      kind: "page_limit",
    });
    expect(seen).toHaveLength(2);
    expect(() => geminiVoiceProvider({ apiKey, send, maxPages: 0 })).toThrow(
      "Invalid maxPages",
    );
  });

  test("listPrompted yields prompted voices across pages", async () => {
    const { send } = await loopback(
      json({
        voices: [prompted("voice_a1", "A"), prebuilt("voice_p1", "Kore")],
        nextPageToken: "t2",
      }),
      json({ voices: [prompted("voice_b2", "B")] }),
    );
    const ids: string[] = [];
    for await (const voice of geminiVoiceProvider({
      apiKey,
      send,
    }).listPrompted())
      ids.push(voice.voiceId);
    expect(ids).toEqual(["voice_a1", "voice_b2"]);
  });

  test.each([
    ["a malformed prompted entry", json({ voices: [{ type: "prompted" }] })],
    ["a malformed page", json({ voices: "x" })],
    ["a 500", raw("", 500)],
  ])("listPrompted fails loudly on %s", async (_name, handler) => {
    const { seen, send } = await loopback(handler);
    await expect(
      geminiVoiceProvider({ apiKey, send }).findByDisplayName("A"),
    ).rejects.toBeInstanceOf(VoiceProviderError);
    expect(seen).toHaveLength(1);
  });
});

describe("get and remove", () => {
  test("get returns the voice with its sample, or not_found on 404", async () => {
    const { seen, send } = await loopback(
      json(voiceBody({ usage: undefined })),
      json(googleError(404, "NOT_FOUND"), 404),
    );
    const provider = geminiVoiceProvider({ apiKey, send });
    const voice = await provider.get(voiceId);
    expect(voice).toMatchObject({
      voiceId,
      expireTime: expire,
      sample: { durationMs: 1 },
    });
    expect(voice !== "not_found" && voice.sample?.wav.equals(native)).toBe(
      true,
    );
    await expect(provider.get(voiceId)).resolves.toBe("not_found");
    expect(seen.map((s) => [s.method, s.url, s.key])).toEqual([
      ["GET", `/v1beta/voices/${voiceId}`, apiKey],
      ["GET", `/v1beta/voices/${voiceId}`, apiKey],
    ]);
  });

  test("get throws on errors, a different id, and an invalid id without a call", async () => {
    const { seen, send } = await loopback(
      raw("", 500),
      json(voiceBody({ id: "voice_other" })),
      raw("", 403),
    );
    const provider = geminiVoiceProvider({ apiKey, send });
    await expect(provider.get(voiceId)).rejects.toMatchObject({
      kind: "unknown",
      reason: "server",
      status: 500,
    });
    await expect(provider.get(voiceId)).rejects.toMatchObject({
      kind: "unknown",
      reason: "malformed",
    });
    await expect(provider.get(voiceId)).rejects.toMatchObject({
      kind: "credential",
      status: 403,
    });
    await expect(provider.get("voice_../x")).rejects.toMatchObject({
      kind: "invalid_request",
    });
    expect(seen).toHaveLength(3);
  });

  test("remove treats 404 as already deleted and throws on other errors", async () => {
    const { seen, send } = await loopback(
      json({}),
      json(googleError(404, "NOT_FOUND"), 404),
      json(googleError(429, "RESOURCE_EXHAUSTED"), 429),
    );
    const provider = geminiVoiceProvider({ apiKey, send });
    await expect(provider.remove(voiceId)).resolves.toBe("deleted");
    await expect(provider.remove(voiceId)).resolves.toBe("not_found");
    await expect(provider.remove(voiceId)).rejects.toMatchObject({
      kind: "throttled",
    });
    await expect(provider.remove("bad")).rejects.toMatchObject({
      kind: "invalid_request",
    });
    expect(seen.map((s) => [s.method, s.url])).toEqual([
      ["DELETE", `/v1beta/voices/${voiceId}`],
      ["DELETE", `/v1beta/voices/${voiceId}`],
      ["DELETE", `/v1beta/voices/${voiceId}`],
    ]);
  });
});

describe("keepAlive", () => {
  const renewed = "2027-12-13T00:00:00Z";

  test("makes exactly one tiny synthesis then one get and returns the new expiry", async () => {
    const { seen, send } = await loopback(
      json({ status: "completed", steps: [] }),
      json(voiceBody({ expire_time: renewed, usage: undefined })),
    );
    await expect(
      geminiVoiceProvider({ apiKey, send }).keepAlive(voiceId),
    ).resolves.toEqual({ expireTime: renewed });
    expect(seen.map((s) => [s.method, s.url])).toEqual([
      ["POST", "/v1beta/interactions"],
      ["GET", `/v1beta/voices/${voiceId}`],
    ]);
    expect(JSON.parse(seen[0]!.body)).toEqual({
      model: "gemini-3.8-flash-tts",
      input: [{ type: "user_input", content: [{ type: "text", text: "Hi." }] }],
      response_format: { type: "audio", mime_type: "audio/wav" },
      generation_config: {
        speech_config: [{ voice: voiceId }],
        max_output_tokens: 50,
      },
      store: false,
      stream: false,
    });
  });

  test("does not read the voice when synthesis fails, and reports a vanished voice", async () => {
    const throttled = await loopback(
      json(googleError(429, "RESOURCE_EXHAUSTED"), 429),
    );
    await expect(
      geminiVoiceProvider({ apiKey, send: throttled.send }).keepAlive(voiceId),
    ).rejects.toMatchObject({ kind: "throttled", status: 429 });
    expect(throttled.seen).toHaveLength(1);

    const vanished = await loopback(
      json({}),
      json(googleError(404, "NOT_FOUND"), 404),
    );
    await expect(
      geminiVoiceProvider({ apiKey, send: vanished.send }).keepAlive(voiceId),
    ).rejects.toMatchObject({ kind: "not_found" });
    expect(vanished.seen).toHaveLength(2);
  });
});

describe("callDisplayName and construction", () => {
  test("sanitizes, bounds and keeps the call reference unique", () => {
    expect(callDisplayName("  Café   naïve\nvoice  ", "job1-2")).toBe(
      "Cafe naive voice #job1-2",
    );
    expect(callDisplayName("आवाज़", "r1")).toBe("voice #r1");
    const ref = "0f8fad5b-d9cb-469f-a165-70867728950e-3";
    const long = callDisplayName("x".repeat(200), ref);
    expect(long.length).toBeLessThanOrEqual(maxDisplayNameLength);
    expect(long.endsWith(` #${ref}`)).toBe(true);
    expect(callDisplayName("Same", "a")).not.toBe(callDisplayName("Same", "b"));
    for (const bad of ["", "has space", "x".repeat(41), "a/b"])
      expect(() => callDisplayName("Name", bad)).toThrow(
        "Invalid voice call reference",
      );
  });

  test("requires an API key and never puts it in error messages", async () => {
    expect(() => geminiVoiceProvider({ apiKey: "" })).toThrow(
      "Gemini voices adapter needs an API key",
    );
    const { send } = await loopback(raw("", 500));
    const error = await geminiVoiceProvider({ apiKey, send })
      .get(voiceId)
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(VoiceProviderError);
    expect(String((error as Error).message)).not.toContain(apiKey);
  });
});
