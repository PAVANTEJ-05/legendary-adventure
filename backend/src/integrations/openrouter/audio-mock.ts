// Deterministic in-memory AudioProvider for local no-key mode and tests. It never calls
// OpenRouter and never pretends to be a real generation: every generation id is
// "mock-gen-<n>", which OpenRouter never issues, and the clip is a synthetic decaying tone
// derived from the prompt, not model output. Costs it reports are computed from the clip
// length at the published Seed Audio rate, not read from any billing system.
import { createHash } from "node:crypto";
import {
  costWithFee,
  providerMaxOutputMs,
  type AudioProvider,
  type GenerateAudioOutcome,
  type GenerateAudioRequest,
  type GenerationCost,
  type PcmFormat,
} from "./audio.js";

export const mockGenerationIdPrefix = "mock-gen-";
export const mockDefaultDurationMs = 4_000;
/** Seed Audio 1.5's price: $0.0025 per generated second. */
export const mockMicroUsdPerSecond = 2_500;

export type MockAudioOptions = {
  /** Clip length for a request; default 4000 ms. Clamped to 1..360000. */
  durationMs?: (request: GenerateAudioRequest) => number;
  /** A scripted outcome for a request; undefined generates normally. */
  outcome?: (request: GenerateAudioRequest) => GenerateAudioOutcome | undefined;
  /** PCM layout; default 24 kHz mono. Samples are always 16-bit little-endian. */
  format?: PcmFormat;
};

export type MockAudioCall =
  | { method: "generate"; request: GenerateAudioRequest }
  | { method: "lookupCost"; generationId: string };

export type MockAudioProvider = AudioProvider & {
  /** Every call, in order. */
  readonly calls: MockAudioCall[];
};

function clampDuration(ms: number) {
  if (!Number.isFinite(ms)) return mockDefaultDurationMs;
  return Math.min(providerMaxOutputMs, Math.max(1, Math.round(ms)));
}

/** A decaying tone whose pitch depends on the prompt, as s16le PCM of whole frames. */
export function mockAudioPcm(
  prompt: string,
  durationMs: number,
  format: PcmFormat,
) {
  const digest = createHash("sha256").update(prompt).digest();
  const hz = 110 + (digest.readUInt16LE(0) % 770);
  const frames = Math.max(
    1,
    Math.round((durationMs * format.sampleRate) / 1000),
  );
  const pcm = Buffer.alloc(frames * format.channels * 2);
  const decayFrames = format.sampleRate / 2;
  for (let frame = 0; frame < frames; frame++) {
    const sample = Math.round(
      Math.sin((frame * 2 * Math.PI * hz) / format.sampleRate) *
        6_000 *
        Math.exp(-((frame % decayFrames) / decayFrames) * 4),
    );
    for (let channel = 0; channel < format.channels; channel++)
      pcm.writeInt16LE(sample, (frame * format.channels + channel) * 2);
  }
  return pcm;
}

export function mockAudioProvider(
  options: MockAudioOptions = {},
): MockAudioProvider {
  const format: PcmFormat = options.format ?? {
    sampleRate: 24_000,
    channels: 1,
  };
  const calls: MockAudioCall[] = [];
  const clips = new Map<string, number>();
  let next = 0;

  return {
    calls,

    async generate(request) {
      calls.push({ method: "generate", request: { ...request } });
      const scripted = options.outcome?.(request);
      if (scripted) return scripted;
      const durationMs = clampDuration(
        options.durationMs?.(request) ?? mockDefaultDurationMs,
      );
      const pcm = mockAudioPcm(request.prompt, durationMs, format);
      const generationId = `${mockGenerationIdPrefix}${++next}`;
      const frames = pcm.length / (format.channels * 2);
      clips.set(generationId, Math.round((frames * 1000) / format.sampleRate));
      return { kind: "generated", pcm, format: { ...format }, generationId };
    },

    async lookupCost(generationId): Promise<GenerationCost | null> {
      calls.push({ method: "lookupCost", generationId });
      const billedDurationMs = clips.get(generationId);
      if (billedDurationMs === undefined) return null;
      const microUsd = Math.ceil(
        (billedDurationMs * mockMicroUsdPerSecond) / 1000,
      );
      return {
        costMicroUsd: costWithFee(microUsd / 1_000_000),
        billedDurationMs,
      };
    },
  };
}
