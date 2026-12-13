import { request } from "node:https";
import { z } from "zod";
import {
  inspectDialogueWav,
  inspectNativeWav,
  maxDialogueWavFrames,
  maxNativeWavBytes,
  pcmWavByteLimit,
} from "../../modules/audio/native-wav.js";
import type { geminiDialoguePayload } from "../../modules/jobs/dialogue.js";
import {
  maxProviderInputTokens,
  maxProviderOutputTokens,
  maxProviderPayloadBytes,
} from "../../modules/pricing/dialogue-estimate.js";
import {
  geminiExpense,
  geminiModel,
  geminiRateCard,
  geminiVoices,
  isDesignedVoiceId,
} from "../../modules/pricing/estimate.js";
import type { MockProvider } from "../../modules/jobs/mock-execution.js";
import { ttsWavMimeType, voiceId } from "../../modules/jobs/contracts.js";
import { ttsDiagnostic, type ReportTtsDiagnostic } from "./tts-diagnostics.js";

const endpoint =
  "https://generativelanguage.googleapis.com/v1beta/interactions";
const maxEncodedBytes = 4 * Math.ceil(maxNativeWavBytes / 3);
const maxResponseBytes = maxEncodedBytes + 65_536;
const authorizationRejected = Symbol();
const providerThrottled = Symbol();
const snapshot = z.object({
  provider: z.literal("gemini"),
  model: z.literal(geminiModel),
  estimation_policy: z.object({
    gemini: geminiRateCard,
    voices: z.array(z.string()),
    max_input_bytes: z.number().int().min(1).max(16_384),
    max_output_ms: z.number().int().min(1).max(120_000),
  }),
  input: z.object({
    text: z.string().min(1).max(8000),
    voice_id: voiceId,
    style: z.string().max(500).optional(),
  }),
  // Designed voices authorized at admission (find_usable_voice).
  designed_voices: z
    .array(z.object({ id: z.uuid(), voice_id: voiceId }))
    .max(100)
    .optional(),
});
const envelope = z.object({
  status: z.string().optional(),
  steps: z
    .array(
      z.object({
        type: z.string(),
        content: z.array(z.unknown()).optional(),
      }),
    )
    .optional(),
  usage: z.object({
    total_input_tokens: z.number().int().min(0).max(8192),
    total_output_tokens: z.number().int().min(0).max(16384),
    total_thought_tokens: z.literal(0).optional(),
  }),
});
const audioPart = z.object({
  type: z.literal("audio"),
  mime_type: z.literal(ttsWavMimeType),
  data: z.string().min(1),
});
const audio = audioPart.extend({
  data: z.string().min(1).max(maxEncodedBytes),
});
const meteredTokens = z.number().int().min(0).max(100_000_000);
const dialogueEnvelope = envelope.omit({ usage: true }).extend({
  error: z.unknown().optional(),
  incomplete_details: z.unknown().optional(),
});
const dialogueUsage = z.object({
  usage: envelope.shape.usage.extend({
    total_input_tokens: meteredTokens,
    total_output_tokens: meteredTokens,
  }),
});

function postAudio(
  apiKey: string,
  send: typeof request,
  payload: Buffer,
  timeoutMs: number,
  responseLimit: number,
  report?: ReportTtsDiagnostic,
) {
  return new Promise<unknown>((resolve, reject) => {
    let failureStatus: number | undefined;
    let reported = false;
    const finishFailure = (status: number, body = "") => {
      if (reported) return;
      reported = true;
      try {
        report?.(ttsDiagnostic(status, body));
      } catch {
        // Observability must not change settlement or trigger a retry.
      }
      resolve(
        status === 429
          ? providerThrottled
          : status === 401 || status === 403
            ? authorizationRejected
            : undefined,
      );
    };
    const req = send(
      endpoint,
      {
        method: "POST",
        agent: false,
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          "x-goog-api-key": apiKey,
          "content-type": "application/json",
          "content-length": payload.length,
        },
      },
      async (res) => {
        try {
          if (res.statusCode !== 200) {
            const status = res.statusCode ?? 0;
            failureStatus = status;
            let body = "";
            try {
              const chunks: Buffer[] = [];
              let length = 0;
              for await (const chunk of res) {
                length += chunk.length;
                if (length > 65_536) break;
                chunks.push(Buffer.from(chunk));
              }
              if (length <= 65_536)
                body = Buffer.concat(chunks, length).toString("utf8");
            } catch {
              // Preserve the received status if reading its error body fails.
            }
            res.destroy();
            finishFailure(status, body);
            return;
          }
          const chunks: Buffer[] = [];
          let length = 0;
          for await (const chunk of res) {
            length += chunk.length;
            if (length > responseLimit)
              throw new Error("Gemini response exceeded bound");
            chunks.push(chunk);
          }
          resolve(JSON.parse(Buffer.concat(chunks, length).toString("utf8")));
        } catch (error) {
          res.destroy();
          reject(error);
        }
      },
    );
    req.once("error", (error) => {
      if (failureStatus !== undefined) finishFailure(failureStatus);
      else reject(error);
    });
    req.end(payload);
  });
}

function audioParts(steps: z.infer<typeof envelope>["steps"]) {
  return steps
    ?.filter((step) => step.type === "model_output")
    .flatMap((step) => step.content ?? [])
    .filter(
      (part) =>
        part !== null &&
        typeof part === "object" &&
        "type" in part &&
        part.type === "audio",
    );
}

export function geminiTts(
  apiKey: string,
  send = request,
  ceiling?: bigint,
  timeoutMs = 20_000,
  report?: ReportTtsDiagnostic,
): MockProvider {
  return async (input) => {
    const validated = snapshot.safeParse(input);
    if (!validated.success) return { kind: "rejected" };
    const selected = validated.data;
    const policy = selected.estimation_policy;
    if (
      Date.parse(policy.gemini.valid_until) <= Date.now() ||
      (ceiling !== undefined &&
        geminiExpense(policy.gemini, 8192, 16384) > ceiling)
    )
      return { kind: "rejected" };
    const voice = selected.input.voice_id;
    const usable = isDesignedVoiceId(voice)
      ? !!selected.designed_voices?.some((entry) => entry.voice_id === voice)
      : policy.voices.includes(voice) && geminiVoices.includes(voice);
    if (
      !usable ||
      Buffer.byteLength(selected.input.text + (selected.input.style ?? "")) >
        policy.max_input_bytes
    )
      return { kind: "rejected" };
    const payload = Buffer.from(
      JSON.stringify({
        model: selected.model,
        input: [
          {
            type: "user_input",
            content: [
              {
                type: "text",
                text: selected.input.text,
                ...(selected.input.style
                  ? {
                      annotations: [
                        {
                          type: "speech_metadata",
                          style: selected.input.style,
                        },
                      ],
                    }
                  : {}),
              },
            ],
          },
        ],
        response_format: { type: "audio", mime_type: ttsWavMimeType },
        generation_config: {
          speech_config: [{ voice: selected.input.voice_id }],
          max_output_tokens: policy.gemini.max_output_tokens,
        },
        store: false,
        stream: false,
      }),
    );

    const response = await postAudio(
      apiKey,
      send,
      payload,
      timeoutMs,
      maxResponseBytes,
      report,
    );
    if (response === authorizationRejected) return { kind: "credential_error" };
    if (response === providerThrottled) return { kind: "throttled" };
    const parsed = envelope.safeParse(response);
    if (!parsed.success) return { kind: "unknown" };

    const { status, steps, usage } = parsed.data;
    const parts = audioParts(steps);
    let wav: Buffer | undefined;
    let duration = 0;
    if (
      status === "completed" &&
      parts?.length === 1 &&
      usage.total_output_tokens > 0
    ) {
      const sound = audio.safeParse(parts[0]);
      if (sound.success) {
        const bytes = Buffer.from(sound.data.data, "base64");
        if (bytes.toString("base64") === sound.data.data) {
          try {
            const measured = inspectNativeWav(bytes).duration_ms;
            if (measured <= policy.max_output_ms) {
              duration = measured;
              wav = bytes;
            }
          } catch {
            // Report valid metering even when unusable audio cannot be published.
          }
        }
      }
    }
    return {
      kind: "confirmed",
      actualMicroUsd: geminiExpense(
        policy.gemini,
        usage.total_input_tokens,
        usage.total_output_tokens,
      ).toString(),
      usage: {
        input_units: String(usage.total_input_tokens),
        output_tokens: String(usage.total_output_tokens),
        output_ms: String(duration),
      },
      ...(wav ? { wav } : {}),
    };
  };
}

export const geminiDialogueTimeoutMs = 20_000;

export function geminiDialogueTts(
  apiKey: string,
  send = request,
  timeoutMs = geminiDialogueTimeoutMs,
  report?: ReportTtsDiagnostic,
) {
  return async (
    planned: ReturnType<typeof geminiDialoguePayload>,
    remainingFrames: number,
  ) => {
    const cap = planned.generation_config.max_output_tokens;
    const payload = Buffer.from(JSON.stringify(planned));
    if (
      !Number.isInteger(cap) ||
      cap < 1 ||
      cap > maxProviderOutputTokens ||
      payload.length > maxProviderPayloadBytes ||
      !Number.isInteger(remainingFrames) ||
      remainingFrames < 1 ||
      remainingFrames > maxDialogueWavFrames
    )
      return { kind: "non_billable" as const };

    const maxDialogueEncodedBytes =
      4 * Math.ceil(pcmWavByteLimit(remainingFrames) / 3);
    const response = await postAudio(
      apiKey,
      send,
      payload,
      timeoutMs,
      maxDialogueEncodedBytes + 65_536,
      report,
    ).catch(() => undefined);
    if (response === authorizationRejected)
      return { kind: "credential_error" as const };
    const metering = dialogueUsage.safeParse(response);
    if (!metering.success) return { kind: "unknown" as const };
    const inputTokens = metering.data.usage.total_input_tokens;
    const outputTokens = metering.data.usage.total_output_tokens;
    const unusable = { kind: "unusable" as const, inputTokens, outputTokens };

    const parsed = dialogueEnvelope.safeParse(response);
    if (!parsed.success) return unusable;
    const {
      status,
      steps,
      error,
      incomplete_details: incomplete,
    } = parsed.data;
    // Preserve metering, even where the generation may have stopped mid-turn.
    if (
      status !== "completed" ||
      error != null ||
      incomplete != null ||
      inputTokens > maxProviderInputTokens ||
      outputTokens < 1 ||
      outputTokens >= cap
    )
      return unusable;

    const parts = audioParts(steps);
    if (parts?.length !== 1) return unusable;
    const sound = audioPart.safeParse(parts[0]);
    if (!sound.success || sound.data.data.length > maxDialogueEncodedBytes)
      return unusable;
    const wav = Buffer.from(sound.data.data, "base64");
    if (wav.toString("base64") !== sound.data.data) return unusable;
    try {
      return {
        kind: "usable" as const,
        inputTokens,
        outputTokens,
        wav,
        pcm: inspectDialogueWav(wav, remainingFrames),
      };
    } catch {
      return unusable;
    }
  };
}
