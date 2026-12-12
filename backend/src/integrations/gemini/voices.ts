// Gemini Voice design adapter (POST/GET/DELETE /v1beta/voices).
// One HTTPS request per call, no redirects and no automatic retries: create has no idempotency key,
// so an ambiguous create is reported as "unknown" and recovered by findByDisplayName.
import { request } from "node:https";
import { z } from "zod";
import {
  inspectDialogueWav,
  pcmWavByteLimit,
} from "../../modules/audio/native-wav.js";

const apiBase = "https://generativelanguage.googleapis.com/v1beta";
const voiceIdPattern = /^voice_[A-Za-z0-9_-]{1,200}$/;
const callRefPattern = /^[A-Za-z0-9_-]{1,40}$/;
// The provider does not document a display_name limit; this is a conservative bound.
export const maxDisplayNameLength = 63;
export const maxSampleBytes = 8 * 1024 * 1024;
const maxSampleFrames = Math.floor((maxSampleBytes - pcmWavByteLimit(0)) / 2);
const maxSampleBase64 = 4 * Math.ceil(maxSampleBytes / 3);
const maxVoiceResponseBytes = maxSampleBase64 + 65_536;
const maxListResponseBytes = 2 * 1024 * 1024;
const maxSmallResponseBytes = 2 * 1024 * 1024;
const maxErrorBodyBytes = 65_536;
const listPageSize = 50;
const keepAliveText = "Hi.";
const keepAliveMaxOutputTokens = 50;
export const voiceCreateTimeoutMs = 100_000;
const defaultTimeouts = {
  createMs: voiceCreateTimeoutMs,
  readMs: 20_000,
  removeMs: 20_000,
  keepAliveMs: 20_000,
};

export const designVoiceRequest = z.strictObject({
  displayName: z.string().min(1).max(maxDisplayNameLength),
  description: z.string().min(1).max(1000),
  gender: z.enum(["male", "female", "neutral"]).optional(),
  languageCode: z.string().regex(/^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,3}$/),
  // A prebuilt voice name (e.g. "Puck") or a stored voice id.
  baseVoice: z
    .string()
    .regex(/^(?:[A-Z][A-Za-z]{1,40}|voice_[A-Za-z0-9_-]{1,200})$/)
    .optional(),
  model: z.string().regex(/^gemini-[a-z0-9.-]{1,60}-tts$/),
});
export type DesignVoiceRequest = z.infer<typeof designVoiceRequest>;

export type VoiceSample = {
  wav: Buffer;
  mimeType: "audio/wav";
  durationMs: number;
  sha256: string;
};
export type ProviderVoice = {
  voiceId: string;
  /** Normalized, without the "models/" prefix. */
  model: string;
  displayName: string;
  expireTime: string | null;
  type: string;
  description: string | null;
  gender: string | null;
  languageCode: string | null;
  sample?: VoiceSample;
};
export type DesignUsage = {
  inputTokens: number;
  outputTokens: number;
  thoughtTokens: number;
};
export type DesignFailure =
  /** Definite non-retryable 4xx (or local validation, status 0); not billed. */
  | { kind: "rejected"; status: number; code: string; message: string }
  /** 429 / RESOURCE_EXHAUSTED; not billed. */
  | { kind: "throttled"; status: number }
  /** 401 / 403. */
  | { kind: "credential"; status: number }
  /** The voice may or may not exist at Google; recover with findByDisplayName. voiceId is set when a 200 named one. */
  | {
      kind: "unknown";
      reason: "timeout" | "network" | "server" | "malformed";
      /** HTTP status when the provider returned a server error. */
      status?: number;
      voiceId?: string;
    };
export type DesignOutcome =
  | { kind: "created"; voice: ProviderVoice; usage: DesignUsage | null }
  | DesignFailure;

export interface VoiceProvider {
  design(req: DesignVoiceRequest): Promise<DesignOutcome>;
  /** Pages through list (prompted voices only, bounded pages). Null only after a complete scan. */
  findByDisplayName(displayName: string): Promise<ProviderVoice | null>;
  get(voiceId: string): Promise<ProviderVoice | "not_found">;
  remove(voiceId: string): Promise<"deleted" | "not_found">;
  listPrompted(): AsyncIterable<ProviderVoice>;
  /** One tiny synthesis with the voice (resets expire_time), then a get to read it. */
  keepAlive(voiceId: string): Promise<{ expireTime: string | null }>;
}

type FailureKind =
  | DesignFailure["kind"]
  | "not_found"
  | "page_limit"
  | "invalid_request";

/** Failure of a non-design call. Carries no API key and no audio. */
export class VoiceProviderError extends Error {
  readonly kind: FailureKind;
  readonly status: number | undefined;
  readonly code: string | undefined;
  readonly reason: string | undefined;
  constructor(
    operation: string,
    failure:
      | DesignFailure
      | { kind: "not_found" | "page_limit" | "invalid_request" },
  ) {
    const status = "status" in failure ? failure.status : undefined;
    const code = "code" in failure ? failure.code : undefined;
    const reason = "reason" in failure ? failure.reason : undefined;
    super(
      `Gemini voices ${operation} failed: ${failure.kind}${
        status !== undefined ? ` (HTTP ${status}${code ? ` ${code}` : ""})` : ""
      }${reason ? ` (${reason})` : ""}`,
    );
    this.name = "VoiceProviderError";
    this.kind = failure.kind;
    this.status = status;
    this.code = code;
    this.reason = reason;
  }
}

/** A unique, sanitized display_name for one create call: "<base> #<callRef>". */
export function callDisplayName(baseName: string, callRef: string) {
  if (!callRefPattern.test(callRef))
    throw new Error("Invalid voice call reference");
  const suffix = ` #${callRef}`;
  const base = baseName
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .replace(/[^A-Za-z0-9 ._()-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxDisplayNameLength - suffix.length)
    .trim();
  return `${base || "voice"}${suffix}`;
}

type Exchange =
  | { kind: "response"; status: number; body: Buffer | null }
  | { kind: "timeout" }
  | { kind: "network" }
  | { kind: "oversize" };

/** One request. Never throws; a non-200 body over the error bound is reported as null. */
function exchange(
  send: typeof request,
  apiKey: string,
  method: "GET" | "POST" | "DELETE",
  url: string,
  payload: Buffer | null,
  timeoutMs: number,
  limit: number,
) {
  const signal = AbortSignal.timeout(timeoutMs);
  return new Promise<Exchange>((resolve) => {
    const fail = () =>
      resolve(signal.aborted ? { kind: "timeout" } : { kind: "network" });
    try {
      const req = send(
        url,
        {
          method,
          agent: false,
          signal,
          headers: {
            "x-goog-api-key": apiKey,
            ...(payload
              ? {
                  "content-type": "application/json",
                  "content-length": payload.length,
                }
              : {}),
          },
        },
        async (res) => {
          const status = res.statusCode ?? 0;
          const cap = status === 200 ? limit : maxErrorBodyBytes;
          try {
            const chunks: Buffer[] = [];
            let length = 0;
            for await (const chunk of res) {
              length += chunk.length;
              if (length > cap) {
                res.destroy();
                resolve(
                  status === 200
                    ? { kind: "oversize" }
                    : { kind: "response", status, body: null },
                );
                return;
              }
              chunks.push(chunk);
            }
            resolve({
              kind: "response",
              status,
              body: Buffer.concat(chunks, length),
            });
          } catch {
            res.destroy();
            fail();
          }
        },
      );
      req.once("error", fail);
      req.end(payload ?? undefined);
    } catch {
      fail();
    }
  });
}

function parseJson(body: Buffer | null): unknown {
  if (!body) return undefined;
  try {
    return JSON.parse(body.toString("utf8"));
  } catch {
    return undefined;
  }
}

const googleError = z.object({
  error: z.object({
    message: z.string().optional(),
    status: z.string().optional(),
  }),
});

function classify(exchanged: Exchange, apiKey: string): DesignFailure {
  if (exchanged.kind === "timeout")
    return { kind: "unknown", reason: "timeout" };
  if (exchanged.kind === "network")
    return { kind: "unknown", reason: "network" };
  if (exchanged.kind === "oversize")
    return { kind: "unknown", reason: "malformed" };
  const { status } = exchanged;
  const parsed = googleError.safeParse(parseJson(exchanged.body));
  const providerCode = parsed.success ? parsed.data.error.status : undefined;
  if (status === 401 || status === 403) return { kind: "credential", status };
  if (status === 429 || providerCode === "RESOURCE_EXHAUSTED")
    return { kind: "throttled", status };
  if (status >= 500 && status <= 599)
    return { kind: "unknown", reason: "server", status };
  if (status >= 400 && status <= 499) {
    const message = (parsed.success ? (parsed.data.error.message ?? "") : "")
      .split(apiKey)
      .join("[redacted]")
      .replace(/[\p{Cc}]+/gu, " ")
      .slice(0, 500);
    return {
      kind: "rejected",
      status,
      code:
        providerCode && /^[A-Z_]{1,64}$/.test(providerCode)
          ? providerCode
          : `HTTP_${status}`,
      message,
    };
  }
  // 1xx/3xx/other 2xx: no redirects are followed, so the outcome is not known.
  return { kind: "unknown", reason: "malformed" };
}

const optionalText = z.string().max(10_000).nullish();
const voiceResource = z.object({
  id: z.string().regex(voiceIdPattern),
  model: z.string().min(1).max(200),
  type: z.string().min(1).max(64),
  display_name: z.string().max(1000).nullish(),
  expire_time: z
    .string()
    .max(64)
    .refine((value) => !Number.isNaN(Date.parse(value)))
    .nullish(),
  gender: optionalText,
  language_code: optionalText,
  prompted: z.object({ input: optionalText }).nullish(),
  sample_audio: z
    .object({
      mime_type: z.literal("audio/wav"),
      data: z.string().min(1).max(maxSampleBase64),
    })
    .nullish(),
});

function decodeSample(data: string): VoiceSample | null {
  const wav = Buffer.from(data, "base64");
  if (wav.toString("base64") !== data || wav.length > maxSampleBytes)
    return null;
  try {
    const pcm = inspectDialogueWav(wav, maxSampleFrames);
    return {
      wav,
      mimeType: "audio/wav",
      durationMs: pcm.duration_ms,
      sha256: pcm.sha256,
    };
  } catch {
    return null;
  }
}

/** A validated voice, or null when the resource or its sample is malformed. */
function toProviderVoice(raw: unknown, requireSample: boolean) {
  const parsed = voiceResource.safeParse(raw);
  if (!parsed.success) return null;
  const voice = parsed.data;
  if (requireSample && !voice.sample_audio) return null;
  const sample = voice.sample_audio
    ? decodeSample(voice.sample_audio.data)
    : undefined;
  if (sample === null) return null;
  const result: ProviderVoice = {
    voiceId: voice.id,
    model: voice.model.replace(/^models\//, ""),
    displayName: voice.display_name ?? "",
    expireTime: voice.expire_time ?? null,
    type: voice.type,
    description: voice.prompted?.input ?? null,
    gender: voice.gender ?? null,
    languageCode: voice.language_code ?? null,
  };
  return sample ? { ...result, sample } : result;
}

const tokens = z.number().int().min(0).max(100_000_000);
const usageEnvelope = z.object({
  usage: z.object({
    total_input_tokens: tokens,
    total_output_tokens: tokens,
    total_thought_tokens: tokens.optional(),
  }),
});
const listPage = z.object({
  voices: z.array(z.unknown()).max(1000).optional(),
  next_page_token: z.string().max(4096).optional(),
  nextPageToken: z.string().max(4096).optional(),
});

function assertVoiceId(operation: string, voiceId: string) {
  if (!voiceIdPattern.test(voiceId))
    throw new VoiceProviderError(operation, { kind: "invalid_request" });
}

export function geminiVoiceProvider(opts: {
  apiKey: string;
  send?: typeof request;
  timeouts?: Partial<typeof defaultTimeouts>;
  maxPages?: number;
  keepAliveModel?: string;
}): VoiceProvider {
  const { apiKey } = opts;
  if (!apiKey) throw new Error("Gemini voices adapter needs an API key");
  const send = opts.send ?? request;
  const timeouts = { ...defaultTimeouts, ...opts.timeouts };
  const maxPages = opts.maxPages ?? 10;
  if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > 100)
    throw new Error("Invalid maxPages");
  const keepAliveModel = opts.keepAliveModel ?? "gemini-3.8-flash-tts";
  const call = (
    method: "GET" | "POST" | "DELETE",
    url: string,
    payload: Buffer | null,
    timeoutMs: number,
    limit: number,
  ) => exchange(send, apiKey, method, url, payload, timeoutMs, limit);

  async function* listPrompted() {
    let token: string | undefined;
    for (let page = 0; page < maxPages; page++) {
      const url = new URL(`${apiBase}/voices`);
      url.searchParams.set("type", "prompted");
      url.searchParams.set("page_size", String(listPageSize));
      if (token) url.searchParams.set("page_token", token);
      const exchanged = await call(
        "GET",
        url.href,
        null,
        timeouts.readMs,
        maxListResponseBytes,
      );
      if (exchanged.kind !== "response" || exchanged.status !== 200)
        throw new VoiceProviderError("list", classify(exchanged, apiKey));
      const parsed = listPage.safeParse(parseJson(exchanged.body));
      if (!parsed.success)
        throw new VoiceProviderError("list", {
          kind: "unknown",
          reason: "malformed",
        });
      for (const entry of parsed.data.voices ?? []) {
        if (
          !entry ||
          typeof entry !== "object" ||
          !("type" in entry) ||
          entry.type !== "prompted"
        )
          continue;
        const voice = toProviderVoice(entry, false);
        // A skipped prompted voice could hide a created voice from recovery, so fail loudly.
        if (!voice)
          throw new VoiceProviderError("list", {
            kind: "unknown",
            reason: "malformed",
          });
        yield voice;
      }
      token = parsed.data.next_page_token || parsed.data.nextPageToken;
      if (!token) return;
    }
    throw new VoiceProviderError("list", { kind: "page_limit" });
  }

  async function get(voiceId: string) {
    assertVoiceId("get", voiceId);
    const exchanged = await call(
      "GET",
      `${apiBase}/voices/${voiceId}`,
      null,
      timeouts.readMs,
      maxVoiceResponseBytes,
    );
    if (exchanged.kind === "response" && exchanged.status === 404)
      return "not_found" as const;
    if (exchanged.kind !== "response" || exchanged.status !== 200)
      throw new VoiceProviderError("get", classify(exchanged, apiKey));
    const voice = toProviderVoice(parseJson(exchanged.body), false);
    if (!voice || voice.voiceId !== voiceId)
      throw new VoiceProviderError("get", {
        kind: "unknown",
        reason: "malformed",
      });
    return voice;
  }

  return {
    async design(input) {
      const validated = designVoiceRequest.safeParse(input);
      if (!validated.success)
        return {
          kind: "rejected",
          status: 0,
          code: "LOCAL_VALIDATION",
          message: "Voice design request failed local validation",
        };
      const req = validated.data;
      const payload = Buffer.from(
        JSON.stringify({
          store: true,
          voice: {
            model: req.model,
            type: "prompted",
            display_name: req.displayName,
            ...(req.gender ? { gender: req.gender } : {}),
            language_code: req.languageCode,
            prompted: {
              input: req.description,
              ...(req.baseVoice ? { base_voice: req.baseVoice } : {}),
            },
          },
        }),
      );
      const exchanged = await call(
        "POST",
        `${apiBase}/voices`,
        payload,
        timeouts.createMs,
        maxVoiceResponseBytes,
      );
      if (exchanged.kind !== "response" || exchanged.status !== 200)
        return classify(exchanged, apiKey);
      const raw = parseJson(exchanged.body);
      const voice = toProviderVoice(raw, true);
      if (!voice) {
        const id =
          raw && typeof raw === "object" && "id" in raw ? raw.id : undefined;
        return {
          kind: "unknown",
          reason: "malformed",
          ...(typeof id === "string" && voiceIdPattern.test(id)
            ? { voiceId: id }
            : {}),
        };
      }
      const usage = usageEnvelope.safeParse(raw);
      return {
        kind: "created",
        voice,
        usage: usage.success
          ? {
              inputTokens: usage.data.usage.total_input_tokens,
              outputTokens: usage.data.usage.total_output_tokens,
              thoughtTokens: usage.data.usage.total_thought_tokens ?? 0,
            }
          : null,
      };
    },

    async findByDisplayName(displayName) {
      if (!displayName)
        throw new VoiceProviderError("list", { kind: "invalid_request" });
      for await (const voice of listPrompted())
        if (voice.displayName === displayName) return voice;
      return null;
    },

    get,

    async remove(voiceId) {
      assertVoiceId("delete", voiceId);
      const exchanged = await call(
        "DELETE",
        `${apiBase}/voices/${voiceId}`,
        null,
        timeouts.removeMs,
        maxSmallResponseBytes,
      );
      if (exchanged.kind === "response") {
        if (exchanged.status === 200 || exchanged.status === 204)
          return "deleted";
        if (exchanged.status === 404) return "not_found";
      }
      throw new VoiceProviderError("delete", classify(exchanged, apiKey));
    },

    listPrompted,

    async keepAlive(voiceId) {
      assertVoiceId("keepAlive", voiceId);
      const payload = Buffer.from(
        JSON.stringify({
          model: keepAliveModel,
          input: [
            {
              type: "user_input",
              content: [{ type: "text", text: keepAliveText }],
            },
          ],
          response_format: { type: "audio", mime_type: "audio/wav" },
          generation_config: {
            speech_config: [{ voice: voiceId }],
            max_output_tokens: keepAliveMaxOutputTokens,
          },
          store: false,
          stream: false,
        }),
      );
      const exchanged = await call(
        "POST",
        `${apiBase}/interactions`,
        payload,
        timeouts.keepAliveMs,
        maxSmallResponseBytes,
      );
      if (exchanged.kind !== "response" || exchanged.status !== 200)
        throw new VoiceProviderError("keepAlive", classify(exchanged, apiKey));
      const voice = await get(voiceId);
      if (voice === "not_found")
        throw new VoiceProviderError("keepAlive", { kind: "not_found" });
      return { expireTime: voice.expireTime };
    },
  };
}
