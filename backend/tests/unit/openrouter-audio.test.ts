// Loopback tests of the OpenRouter Seed Audio adapter: a local node:http server stands in for
// openrouter.ai, reached through the SDK's serverURL. No request leaves the machine.
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { afterEach, describe, expect, test } from "vitest";
import {
  classifyStatus,
  errorMessage,
  costWithFee,
  maxPcmBytes,
  openRouterAudioProvider,
  pcmFormat,
  providerMaxOutputMs,
  seedAudioModel,
  type OpenRouterAudioOptions,
  type PcmFormat,
} from "../../src/integrations/openrouter/audio.js";

const apiKey = "sk-or-test-123";
const mono24k: PcmFormat = { sampleRate: 24_000, channels: 1 };
const request = { model: seedAudioModel, prompt: "Rain on a tin roof" };

type Seen = {
  method: string;
  url: string;
  authorization: string | undefined;
  headers: IncomingMessage["headers"];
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
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      seen.push({
        method: req.method ?? "",
        url: req.url ?? "",
        authorization: req.headers.authorization,
        headers: req.headers,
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
  return { seen, serverURL: `http://127.0.0.1:${address.port}/api/v1` };
}

function provider(
  serverURL: string,
  overrides: Partial<OpenRouterAudioOptions> = {},
) {
  return openRouterAudioProvider({
    apiKey,
    timeoutMs: 5_000,
    defaultFormat: mono24k,
    serverURL,
    ...overrides,
  });
}

const pcmBytes = (length: number) =>
  Buffer.from(Array.from({ length }, (_, i) => (i * 37) % 256));
const audio =
  (
    body: Buffer,
    contentType = "audio/pcm;rate=24000;channels=1",
    generationId: string | null = "gen-1765500000-abc",
  ): Handler =>
  (_req, res) =>
    res
      .writeHead(200, {
        "content-type": contentType,
        ...(generationId ? { "x-generation-id": generationId } : {}),
      })
      .end(body);
const json =
  (
    body: unknown,
    status = 200,
    headers: Record<string, string> = {},
  ): Handler =>
  (_req, res) =>
    res
      .writeHead(status, { "content-type": "application/json", ...headers })
      .end(JSON.stringify(body));
const html =
  (status: number): Handler =>
  (_req, res) =>
    res
      .writeHead(status, { "content-type": "text/html" })
      .end("<html><body>Bad gateway</body></html>");
const openRouterError = (code: number, message = "nope") => ({
  error: { code, message },
});
const drop: Handler = (req) => req.socket.destroy();
const stall: Handler = () => {};

describe("generate", () => {
  test("posts one speech request and returns the exact PCM bytes, format and generation id", async () => {
    const pcm = pcmBytes(4_800);
    const { seen, serverURL } = await loopback(audio(pcm));
    const outcome = await provider(serverURL, {
      appTitle: "Adcuesta Test",
    }).generate(request);

    expect(outcome).toEqual({
      kind: "generated",
      pcm,
      format: mono24k,
      generationId: "gen-1765500000-abc",
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.method).toBe("POST");
    expect(seen[0]?.url).toBe("/api/v1/audio/speech");
    expect(seen[0]?.authorization).toBe(`Bearer ${apiKey}`);
    expect(seen[0]?.headers["content-type"]).toBe("application/json");
    expect(seen[0]?.headers["x-openrouter-title"]).toBe("Adcuesta Test");
    expect(JSON.parse(seen[0]?.body ?? "")).toEqual({
      model: "bytedance-seed/seed-audio-1-5",
      input: "Rain on a tin roof",
      response_format: "pcm",
      provider: { allow_fallbacks: false },
    });
  });

  test("reads the layout from Content-Type parameters", async () => {
    const pcm = pcmBytes(8);
    const { serverURL } = await loopback(
      audio(pcm, "audio/pcm; rate=48000; channels=2"),
    );
    const outcome = await provider(serverURL).generate(request);
    expect(outcome).toMatchObject({
      kind: "generated",
      format: { sampleRate: 48_000, channels: 2 },
    });
  });

  test("plain audio/pcm falls back to the configured default format", async () => {
    const pcm = pcmBytes(12);
    const fallback: PcmFormat = { sampleRate: 16_000, channels: 2 };
    const { serverURL } = await loopback(audio(pcm, "audio/pcm"));
    const outcome = await provider(serverURL, {
      defaultFormat: fallback,
    }).generate(request);
    expect(outcome).toEqual({
      kind: "generated",
      pcm,
      format: fallback,
      generationId: "gen-1765500000-abc",
    });
  });

  test("a response without X-Generation-Id still succeeds with a null id", async () => {
    const pcm = pcmBytes(4);
    const { serverURL } = await loopback(audio(pcm, "audio/pcm", null));
    const outcome = await provider(serverURL).generate(request);
    expect(outcome).toMatchObject({ kind: "generated", generationId: null });
  });
});

describe("status classification", () => {
  test.each([
    {
      name: "400 with an OpenRouter error body",
      handler: json(openRouterError(400, "Invalid prompt"), 400),
      expected: {
        kind: "rejected",
        status: 400,
        code: "400",
        message: "Invalid prompt",
      },
    },
    {
      name: "401",
      handler: json(openRouterError(401, "No auth"), 401),
      expected: { kind: "credential", status: 401 },
    },
    {
      name: "402",
      handler: json(openRouterError(402, "Insufficient credits"), 402),
      expected: { kind: "credential", status: 402 },
    },
    {
      name: "403",
      handler: json(openRouterError(403, "Key limit exceeded"), 403),
      expected: { kind: "credential", status: 403 },
    },
    {
      name: "429",
      handler: json(openRouterError(429, "Rate limited"), 429),
      expected: { kind: "throttled", status: 429 },
    },
    {
      name: "500 with an OpenRouter error body",
      handler: json(openRouterError(500, "Generation failed"), 500),
      expected: {
        kind: "rejected",
        status: 500,
        code: "500",
        message: "Generation failed",
      },
    },
    {
      name: "502 with an OpenRouter error body",
      handler: json(openRouterError(502, "Provider error"), 502),
      expected: {
        kind: "rejected",
        status: 502,
        code: "502",
        message: "Provider error",
      },
    },
    {
      name: "502 with an HTML body",
      handler: html(502),
      expected: {
        kind: "unknown",
        reason: "server",
        generationId: "gen-err-1",
      },
    },
    {
      name: "504",
      handler: json(openRouterError(504, "Timed out"), 504),
      expected: {
        kind: "unknown",
        reason: "timeout",
        generationId: "gen-err-1",
      },
    },
    {
      name: "524",
      handler: html(524),
      expected: {
        kind: "unknown",
        reason: "timeout",
        generationId: "gen-err-1",
      },
    },
    {
      name: "400 whose error body misses a field the SDK requires",
      handler: json({ error: { code: "bad_prompt" } }, 400),
      expected: { kind: "rejected", status: 400, code: "bad_prompt" },
    },
    {
      name: "401 whose error body misses a field the SDK requires",
      handler: json({ error: { message: "No auth" } }, 401),
      expected: { kind: "credential", status: 401 },
    },
  ])("$name", async ({ handler, expected }) => {
    // Every error response carries a generation id; only unknown outcomes keep it.
    const withId: Handler = (req, res) => {
      res.setHeader("x-generation-id", "gen-err-1");
      handler(req, res);
    };
    const { seen, serverURL } = await loopback(withId);
    expect(await provider(serverURL).generate(request)).toEqual(expected);
    expect(seen).toHaveLength(1);
  });

  test("a 200 with a non-audio content type is unknown, never rejected", async () => {
    const { seen, serverURL } = await loopback(
      json({ url: "https://example.invalid/clip" }, 200, {
        "x-generation-id": "gen-json-1",
      }),
    );
    expect(await provider(serverURL).generate(request)).toEqual({
      kind: "unknown",
      reason: "malformed",
      generationId: "gen-json-1",
    });
    expect(seen).toHaveLength(1);
  });
});

describe("no retries", () => {
  test.each([
    {
      name: "500",
      handler: json(openRouterError(500, "Generation failed"), 500),
      kind: "rejected",
    },
    { name: "503 HTML", handler: html(503), kind: "unknown" },
    {
      name: "503 with an error body",
      handler: json(openRouterError(503, "No provider"), 503),
      kind: "rejected",
    },
  ])("$name reaches the server exactly once", async ({ handler, kind }) => {
    const { seen, serverURL } = await loopback(handler, handler, handler);
    const outcome = await provider(serverURL).generate(request);
    expect(outcome.kind).toBe(kind);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(seen).toHaveLength(1);
  });

  test("a dropped connection is unknown/network and is not retried", async () => {
    const { seen, serverURL } = await loopback(drop, drop, drop);
    const outcome = await provider(serverURL).generate(request);
    expect(outcome).toEqual({
      kind: "unknown",
      reason: "network",
      generationId: null,
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(seen).toHaveLength(1);
  });

  test("a connection dropped mid-body is unknown/network and keeps the generation id", async () => {
    const { seen, serverURL } = await loopback((_req, res) => {
      res.writeHead(200, {
        "content-type": "audio/pcm",
        "x-generation-id": "gen-mid-1",
      });
      res.write(pcmBytes(1_000), () => res.socket?.destroy());
    });
    const outcome = await provider(serverURL).generate(request);
    expect(outcome).toEqual({
      kind: "unknown",
      reason: "network",
      generationId: "gen-mid-1",
    });
    expect(seen).toHaveLength(1);
  });
});

describe("timeout", () => {
  test("a server that never answers is unknown/timeout within the deadline", async () => {
    const { seen, serverURL } = await loopback(stall, stall);
    const started = Date.now();
    const outcome = await provider(serverURL, { timeoutMs: 300 }).generate(
      request,
    );
    const elapsed = Date.now() - started;
    expect(outcome).toEqual({
      kind: "unknown",
      reason: "timeout",
      generationId: null,
    });
    expect(elapsed).toBeGreaterThanOrEqual(250);
    expect(elapsed).toBeLessThan(1_500);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(seen).toHaveLength(1);
  });

  test("a body that stalls midway is unknown/timeout and keeps the generation id", async () => {
    const { seen, serverURL } = await loopback((_req, res) => {
      res.writeHead(200, {
        "content-type": "audio/pcm",
        "x-generation-id": "gen-stall-1",
      });
      res.write(pcmBytes(2_000));
    });
    const started = Date.now();
    const outcome = await provider(serverURL, { timeoutMs: 300 }).generate(
      request,
    );
    expect(Date.now() - started).toBeLessThan(1_500);
    expect(outcome).toEqual({
      kind: "unknown",
      reason: "timeout",
      generationId: "gen-stall-1",
    });
    expect(seen).toHaveLength(1);
  });
});

describe("body checks", () => {
  test.each([
    { name: "odd byte count for mono", bytes: 3, format: mono24k },
    {
      name: "byte count not a multiple of a stereo frame",
      bytes: 6,
      format: { sampleRate: 24_000, channels: 2 } as PcmFormat,
    },
    { name: "empty body", bytes: 0, format: mono24k },
  ])("$name is unknown/malformed", async ({ bytes, format }) => {
    const { serverURL } = await loopback(
      audio(pcmBytes(bytes), "audio/pcm", "gen-odd-1"),
    );
    const outcome = await provider(serverURL, {
      defaultFormat: format,
    }).generate(request);
    expect(outcome).toEqual({
      kind: "unknown",
      reason: "malformed",
      generationId: "gen-odd-1",
    });
  });

  const small: PcmFormat = { sampleRate: 8_000, channels: 1 };
  const streamed =
    (total: number): Handler =>
    (_req, res) => {
      res.writeHead(200, {
        "content-type": "audio/pcm",
        "x-generation-id": "gen-big-1",
      });
      const chunk = Buffer.alloc(64 * 1024, 1);
      let left = total;
      const pump = () => {
        while (left > 0) {
          const part = chunk.subarray(0, Math.min(left, chunk.length));
          left -= part.length;
          if (!res.write(part)) return void res.once("drain", pump);
        }
        res.end();
      };
      res.on("error", () => {});
      pump();
    };

  test("a body over the cap is unknown/oversize", async () => {
    const cap = maxPcmBytes(small);
    const { serverURL } = await loopback(streamed(cap + 2));
    const outcome = await provider(serverURL, {
      defaultFormat: small,
    }).generate(request);
    expect(outcome).toEqual({
      kind: "unknown",
      reason: "oversize",
      generationId: "gen-big-1",
    });
  });

  test("a body exactly at the cap is generated", async () => {
    const cap = maxPcmBytes(small);
    const { serverURL } = await loopback(streamed(cap));
    const outcome = await provider(serverURL, {
      defaultFormat: small,
    }).generate(request);
    expect(outcome.kind).toBe("generated");
    if (outcome.kind === "generated") expect(outcome.pcm.length).toBe(cap);
  });
});

/** A generation lookup body with every field the SDK schema requires. */
const generationData = (overrides: Record<string, unknown> = {}) => ({
  api_type: "tts",
  app_id: null,
  billed_duration_ms: 4_900,
  cache_discount: null,
  cancelled: false,
  created_at: "2026-12-12T10:00:00Z",
  data_region: "global",
  external_user: null,
  finish_reason: "stop",
  generation_time: 3_200,
  http_referer: null,
  id: "gen-1765500000-abc",
  is_byok: false,
  latency: 3_300,
  model: seedAudioModel,
  moderation_latency: null,
  native_finish_reason: null,
  native_tokens_cached: null,
  native_tokens_completion: null,
  native_tokens_completion_images: null,
  native_tokens_prompt: null,
  native_tokens_reasoning: null,
  num_fetches: null,
  num_input_audio_prompt: null,
  num_media_completion: null,
  num_media_prompt: null,
  num_search_results: null,
  origin: "",
  preset_id: null,
  provider_name: "Seed",
  provider_responses: null,
  router: null,
  service_tier: null,
  streamed: false,
  tokens_completion: null,
  tokens_prompt: null,
  total_cost: 0.0123,
  upstream_id: null,
  upstream_inference_cost: null,
  usage: 0.0123,
  user_agent: null,
  web_search_engine: null,
  workspace_id: null,
  ...overrides,
});

describe("lookupCost", () => {
  test("reads total_cost and billed_duration_ms from a full generation response", async () => {
    const { seen, serverURL } = await loopback(
      json({ data: generationData() }),
    );
    const cost = await provider(serverURL).lookupCost("gen-1765500000-abc");
    expect(cost).toEqual({
      costMicroUsd: costWithFee(0.0123),
      billedDurationMs: 4_900,
    });
    expect(cost?.costMicroUsd).toBe(12_977n);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.method).toBe("GET");
    expect(seen[0]?.url).toBe("/api/v1/generation?id=gen-1765500000-abc");
    expect(seen[0]?.authorization).toBe(`Bearer ${apiKey}`);
  });

  test("a sparse response that fails the SDK schema still yields the cost", async () => {
    const { serverURL } = await loopback(
      json({
        data: { id: "gen-1", total_cost: 0.0123, billed_duration_ms: 4_900 },
      }),
    );
    expect(await provider(serverURL).lookupCost("gen-1")).toEqual({
      costMicroUsd: 12_977n,
      billedDurationMs: 4_900,
    });
  });

  test("a missing or invalid billed duration is null, the cost is kept", async () => {
    const { serverURL } = await loopback(
      json({ data: generationData({ billed_duration_ms: null }) }),
      json({ data: { total_cost: 0.0025, billed_duration_ms: -5 } }),
    );
    const lookup = provider(serverURL);
    expect(await lookup.lookupCost("gen-1")).toEqual({
      costMicroUsd: 12_977n,
      billedDurationMs: null,
    });
    expect(await lookup.lookupCost("gen-2")).toEqual({
      costMicroUsd: 2_638n,
      billedDurationMs: null,
    });
  });

  test.each([
    {
      name: "404",
      handler: json(openRouterError(404, "Generation not found"), 404),
    },
    { name: "404 HTML", handler: html(404) },
    { name: "500", handler: json(openRouterError(500, "boom"), 500) },
    {
      name: "a non-number total_cost",
      handler: json({ data: { id: "gen-1", total_cost: "0.0123" } }),
    },
    {
      name: "a negative total_cost",
      handler: json({ data: { id: "gen-1", total_cost: -1 } }),
    },
    { name: "no data", handler: json({}) },
    { name: "a dropped connection", handler: drop },
  ])("$name is null", async ({ handler }) => {
    const { seen, serverURL } = await loopback(handler, handler);
    expect(await provider(serverURL).lookupCost("gen-1")).toBeNull();
    expect(seen).toHaveLength(1);
  });
});

describe("pure helpers", () => {
  test("pcmFormat reads rate and channels, falling back per field", () => {
    expect(pcmFormat("audio/pcm;rate=24000;channels=1", mono24k)).toEqual(
      mono24k,
    );
    expect(
      pcmFormat("audio/pcm; sample_rate=48000; channels=2", mono24k),
    ).toEqual({
      sampleRate: 48_000,
      channels: 2,
    });
    expect(pcmFormat("audio/pcm; RATE=16000", mono24k)).toEqual({
      sampleRate: 16_000,
      channels: 1,
    });
    expect(pcmFormat("audio/pcm", mono24k)).toEqual(mono24k);
    expect(pcmFormat(null, mono24k)).toEqual(mono24k);
    expect(pcmFormat("audio/pcm;rate=abc;channels=3", mono24k)).toEqual(
      mono24k,
    );
    expect(pcmFormat("audio/pcm;rate=4000", mono24k)).toEqual(mono24k);
    expect(pcmFormat("audio/pcm;rate=200000", mono24k)).toEqual(mono24k);
    expect(pcmFormat("audio/pcm;rate=22050.5", mono24k)).toEqual(mono24k);
  });

  test("maxPcmBytes is the longest clip plus 10%", () => {
    expect(providerMaxOutputMs).toBe(360_000);
    expect(maxPcmBytes({ sampleRate: 8_000, channels: 1 })).toBe(6_336_000);
    expect(maxPcmBytes(mono24k)).toBe(19_008_000);
    expect(maxPcmBytes({ sampleRate: 48_000, channels: 2 })).toBe(76_032_000);
  });

  test("costWithFee adds 5.5% and rounds up to a micro-USD", () => {
    expect(costWithFee(0)).toBe(0n);
    expect(costWithFee(1)).toBe(1_055_000n);
    expect(costWithFee(0.15)).toBe(158_250n);
    expect(costWithFee(0.0025)).toBe(2_638n);
    expect(costWithFee(0.0123)).toBe(12_977n);
    expect(costWithFee(0.0001)).toBe(106n);
    expect(costWithFee(-1)).toBe(0n);
  });

  test("errorMessage keeps OpenRouter's reason and the provider's own text, capped at 500 characters", () => {
    expect(
      errorMessage(
        JSON.stringify({
          error: {
            code: 400,
            message: "Provider returned error",
            metadata: {
              raw: '{"code":"InvalidParameter"}',
              provider_name: "Seed",
            },
          },
        }),
      ),
    ).toBe('Provider returned error | {"code":"InvalidParameter"}');
    expect(
      errorMessage(
        JSON.stringify({
          error: { message: "x", metadata: { raw: { a: 1 } } },
        }),
      ),
    ).toBe('x | {"a":1}');
    expect(
      errorMessage(JSON.stringify({ error: { message: "y".repeat(900) } })),
    ).toHaveLength(500);
    expect(errorMessage(JSON.stringify({ error: { code: 400 } }))).toBeNull();
    expect(errorMessage("not json")).toBeNull();
  });

  test("classifyStatus", () => {
    const body = (code: unknown) => JSON.stringify({ error: { code } });
    expect(classifyStatus(400, body(400), "g")).toEqual({
      kind: "rejected",
      status: 400,
      code: "400",
    });
    expect(classifyStatus(400, body("bad_prompt"), null)).toEqual({
      kind: "rejected",
      status: 400,
      code: "bad_prompt",
    });
    expect(classifyStatus(413, "not json", null)).toEqual({
      kind: "rejected",
      status: 413,
      code: "UNKNOWN",
    });
    for (const status of [401, 402, 403])
      expect(classifyStatus(status, "", "g")).toEqual({
        kind: "credential",
        status,
      });
    expect(classifyStatus(429, "", "g")).toEqual({
      kind: "throttled",
      status: 429,
    });
    for (const status of [504, 524])
      expect(classifyStatus(status, body(status), "g")).toEqual({
        kind: "unknown",
        reason: "timeout",
        generationId: "g",
      });
    expect(classifyStatus(500, body(500), "g")).toEqual({
      kind: "rejected",
      status: 500,
      code: "500",
    });
    expect(classifyStatus(502, "<html></html>", "g")).toEqual({
      kind: "unknown",
      reason: "server",
      generationId: "g",
    });
    expect(classifyStatus(503, JSON.stringify({ error: {} }), null)).toEqual({
      kind: "unknown",
      reason: "server",
      generationId: null,
    });
  });
});
