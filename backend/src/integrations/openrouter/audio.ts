/**
 * OpenRouter audio generation (SFX and Music) through the @openrouter/sdk
 * client: POST /api/v1/audio/speech with Seed Audio 1.5 (docs/plans/
 * phase-8-sfx-music.md). The response is raw 16-bit little-endian PCM; the
 * generation id arrives in the X-Generation-Id header, which the SDK does not
 * return, so a per-call HTTPClient response hook reads it.
 *
 * A paid call is never repeated: the SDK's default (retry 5xx and connection
 * errors for up to an hour, no timeout) is replaced by no retries and an
 * explicit deadline covering the request and the body. OpenRouter has no
 * idempotency key, so a timeout or a dropped connection is an unknown outcome.
 */
import { OpenRouter } from "@openrouter/sdk";
import { HTTPClient } from "@openrouter/sdk/lib/http.js";
import {
  OpenRouterError,
  ResponseValidationError,
} from "@openrouter/sdk/models/errors";

export const seedAudioModel = "bytedance-seed/seed-audio-1-5";
/** The longest clip Seed Audio 1.5 makes (OpenRouter's pre-flight bound). */
export const providerMaxOutputMs = 360_000;
/** OpenRouter's credit-purchase fee, applied to costs reported in USD. */
export const openRouterFeeBps = 550;

export type PcmFormat = { sampleRate: number; channels: 1 | 2 };

export type GenerateAudioRequest = {
  model: string;
  prompt: string;
};

export type GenerateAudioOutcome =
  | {
      kind: "generated";
      pcm: Buffer;
      format: PcmFormat;
      generationId: string | null;
    }
  /** OpenRouter refused the request; it is not billed. */
  | { kind: "rejected"; status: number; code: string; message?: string }
  /** Invalid key, spend limit or no credits: provider-wide, pause it. */
  | { kind: "credential"; status: number }
  | { kind: "throttled"; status: number }
  /** The request may have been generated and billed. */
  | {
      kind: "unknown";
      reason: "timeout" | "network" | "server" | "malformed" | "oversize";
      generationId: string | null;
    };

export type GenerationCost = {
  /** total_cost in micro-USD, plus OpenRouter's fee, rounded up. */
  costMicroUsd: bigint;
  billedDurationMs: number | null;
};

export interface AudioProvider {
  generate(request: GenerateAudioRequest): Promise<GenerateAudioOutcome>;
  /** The generation's cost once OpenRouter has it, or null (not yet, or not found). */
  lookupCost(generationId: string): Promise<GenerationCost | null>;
}

/** The PCM layout: Content-Type parameters when present, else the configured default. */
export function pcmFormat(
  contentType: string | null,
  fallback: PcmFormat,
): PcmFormat {
  const params = new Map(
    (contentType ?? "")
      .split(";")
      .slice(1)
      .map((part) => part.trim().toLowerCase().split("="))
      .filter((pair) => pair.length === 2)
      .map(([key, value]) => [key, value] as [string, string]),
  );
  const rate = Number(params.get("rate") ?? params.get("sample_rate") ?? NaN);
  const channels = Number(params.get("channels") ?? NaN);
  return {
    sampleRate:
      Number.isInteger(rate) && rate >= 8000 && rate <= 192_000
        ? rate
        : fallback.sampleRate,
    channels: channels === 1 || channels === 2 ? channels : fallback.channels,
  };
}

/** The largest PCM body worth reading: the provider's maximum length, plus 10%. */
export function maxPcmBytes(format: PcmFormat) {
  // Integer arithmetic: `* 1.1` in floating point overshoots by one byte.
  return Math.ceil(
    (providerMaxOutputMs * format.sampleRate * format.channels * 2 * 11) /
      10_000,
  );
}

/** USD (a float from the API) to micro-USD with the purchase fee, rounded up. */
export function costWithFee(usd: number) {
  const micro = Math.ceil(usd * 1_000_000 * (1 + openRouterFeeBps / 10_000));
  return BigInt(Math.max(0, micro));
}

function errorCode(body: string) {
  try {
    const parsed = JSON.parse(body) as { error?: { code?: unknown } };
    const code = parsed.error?.code;
    return typeof code === "string" || typeof code === "number"
      ? String(code)
      : "UNKNOWN";
  } catch {
    return "UNKNOWN";
  }
}

/**
 * The reason in an OpenRouter error body: error.message, plus the upstream
 * provider's own text (error.metadata.raw) when present, at most 500
 * characters. Null when the body has neither. It never holds the key, which is
 * only ever sent, not echoed.
 */
export function errorMessage(body: string): string | null {
  try {
    const parsed = JSON.parse(body) as {
      error?: { message?: unknown; metadata?: { raw?: unknown } };
    };
    const message = parsed.error?.message;
    const raw = parsed.error?.metadata?.raw;
    const parts = [
      typeof message === "string" ? message : null,
      typeof raw === "string"
        ? raw
        : raw !== undefined && raw !== null
          ? JSON.stringify(raw)
          : null,
    ].filter((part): part is string => Boolean(part && part.trim()));
    return parts.length ? parts.join(" | ").slice(0, 500) : null;
  } catch {
    return null;
  }
}

/**
 * The outcome of an HTTP error status. 401/402/403 (bad key, no credits, spend
 * limit) pause the provider. 429 is throttling. 504 and 524 are timeouts that
 * may still have generated. Other 5xx with an OpenRouter error body are failed
 * generations, which OpenRouter does not bill; without one they are unknown.
 */
export function classifyStatus(
  status: number,
  body: string,
  generationId: string | null,
): GenerateAudioOutcome {
  if (status === 401 || status === 402 || status === 403)
    return { kind: "credential", status };
  if (status === 429) return { kind: "throttled", status };
  if (status === 504 || status === 524)
    return { kind: "unknown", reason: "timeout", generationId };
  const code = errorCode(body);
  if (status >= 500 && code === "UNKNOWN")
    return { kind: "unknown", reason: "server", generationId };
  const message = errorMessage(body);
  return { kind: "rejected", status, code, ...(message ? { message } : {}) };
}

async function readCapped(
  stream: ReadableStream<Uint8Array>,
  limit: number,
): Promise<Buffer | "oversize"> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => {});
      return "oversize";
    }
    chunks.push(value);
  }
  // One allocation of the final size; the chunks are then released.
  const pcm = Buffer.allocUnsafe(total);
  let offset = 0;
  for (const chunk of chunks) {
    pcm.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return pcm;
}

export type OpenRouterAudioOptions = {
  apiKey: string;
  /** Request and body deadline of one generation. */
  timeoutMs: number;
  /** PCM layout when the response does not state it. */
  defaultFormat: PcmFormat;
  /** Tests only: a loopback server. */
  serverURL?: string;
  /** Shown in the OpenRouter dashboard. */
  appTitle?: string;
};

export function openRouterAudioProvider(
  options: OpenRouterAudioOptions,
): AudioProvider {
  function client(http?: HTTPClient) {
    return new OpenRouter({
      apiKey: options.apiKey,
      retryConfig: { strategy: "none" },
      timeoutMs: options.timeoutMs,
      ...(options.serverURL ? { serverURL: options.serverURL } : {}),
      ...(options.appTitle ? { appTitle: options.appTitle } : {}),
      ...(http ? { httpClient: http } : {}),
    });
  }

  return {
    async generate(request) {
      let response: Response | undefined;
      const http = new HTTPClient();
      http.addHook("response", (res) => {
        response = res;
      });
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), options.timeoutMs);
      const generationId = () =>
        response?.headers.get("x-generation-id") ?? null;
      try {
        let stream: ReadableStream<Uint8Array>;
        try {
          stream = await client(http).tts.createSpeech(
            {
              speechRequest: {
                model: request.model,
                input: request.prompt,
                responseFormat: "pcm",
                provider: { allowFallbacks: false },
              },
            },
            {
              retries: { strategy: "none" },
              timeoutMs: options.timeoutMs,
              fetchOptions: { signal: controller.signal },
            },
          );
        } catch (error) {
          if (error instanceof OpenRouterError) {
            // A 2xx the SDK could not read (an unexpected content type surfaces
            // as an OpenRouterDefaultError with status 200) was generated and
            // billed: unknown, never a rejection.
            if (error.statusCode < 300)
              return {
                kind: "unknown",
                reason: "malformed",
                generationId: generationId(),
              };
            // An error status, including an error body the SDK's schema
            // refused (a ResponseValidationError), is classified by status.
            return classifyStatus(error.statusCode, error.body, generationId());
          }
          // Sent or not, the outcome is unknown: never resubmitted.
          return {
            kind: "unknown",
            reason: controller.signal.aborted ? "timeout" : "network",
            generationId: generationId(),
          };
        }
        const format = pcmFormat(
          response?.headers.get("content-type") ?? null,
          options.defaultFormat,
        );
        let pcm: Buffer | "oversize";
        try {
          pcm = await readCapped(stream, maxPcmBytes(format));
        } catch {
          return {
            kind: "unknown",
            reason: controller.signal.aborted ? "timeout" : "network",
            generationId: generationId(),
          };
        }
        if (pcm === "oversize")
          return {
            kind: "unknown",
            reason: "oversize",
            generationId: generationId(),
          };
        const frameBytes = format.channels * 2;
        if (pcm.length < frameBytes || pcm.length % frameBytes !== 0)
          return {
            kind: "unknown",
            reason: "malformed",
            generationId: generationId(),
          };
        return { kind: "generated", pcm, format, generationId: generationId() };
      } finally {
        clearTimeout(timer);
      }
    },

    async lookupCost(generationId) {
      let totalCost: unknown;
      let billed: unknown;
      try {
        const { data } = await client().generations.getGeneration(
          { id: generationId },
          { retries: { strategy: "none" }, timeoutMs: 10_000 },
        );
        totalCost = data.totalCost;
        billed = data.billedDurationMs;
      } catch (error) {
        // The SDK's response schema is strict (dozens of required fields); a
        // response missing one still carries the two fields read here.
        if (!(error instanceof ResponseValidationError)) return null;
        const raw = error.rawValue as {
          data?: { total_cost?: unknown; billed_duration_ms?: unknown };
        } | null;
        totalCost = raw?.data?.total_cost;
        billed = raw?.data?.billed_duration_ms;
      }
      if (typeof totalCost !== "number" || !Number.isFinite(totalCost))
        return null;
      if (totalCost < 0) return null;
      return {
        costMicroUsd: costWithFee(totalCost),
        billedDurationMs:
          typeof billed === "number" && Number.isInteger(billed) && billed >= 0
            ? billed
            : null,
      };
    },
  };
}
