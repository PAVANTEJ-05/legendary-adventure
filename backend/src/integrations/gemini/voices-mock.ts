// Deterministic in-memory VoiceProvider for local no-key mode and tests. It never calls Google.
// Every voice it makes is marked as mock: id prefix "voice_mock_", model "mock-voice-design",
// and a "MOCK" chunk in the sample WAV.
// Scripted failures by a marker in the description:
//   [mock:throttle]   -> throttled 429, nothing stored
//   [mock:reject]     -> rejected 400 INVALID_ARGUMENT, nothing stored
//   [mock:credential] -> credential 403, nothing stored
//   [mock:unknown]    -> the voice IS stored but the call reports unknown/timeout (recoverable by display name)
//   [mock:lost]       -> unknown/network, nothing stored
import { createHash } from "node:crypto";
import { dialogueWavHeader } from "../../modules/audio/native-wav.js";
import {
  designVoiceRequest,
  VoiceProviderError,
  type ProviderVoice,
  type VoiceProvider,
} from "./voices.js";

export const mockVoiceModel = "mock-voice-design";
const sampleFrames = 24_000; // 1 s at 24 kHz
const mockChunkBody = Buffer.from("not a real voice", "latin1");

function oneYearAfter(ms: number) {
  const at = new Date(ms);
  at.setUTCFullYear(at.getUTCFullYear() + 1);
  return at.toISOString();
}

/** A 1 s 24 kHz mono s16le WAV whose tone depends on the seed, with a trailing MOCK chunk. */
export function mockVoiceSample(seed: string) {
  const digest = createHash("sha256").update(seed).digest();
  const hz = 180 + (digest.readUInt16LE(0) % 240);
  const header = dialogueWavHeader(sampleFrames);
  const pcm = Buffer.alloc(sampleFrames * 2);
  for (let frame = 0; frame < sampleFrames; frame++)
    pcm.writeInt16LE(
      Math.round(Math.sin((frame * 2 * Math.PI * hz) / 24_000) * 4_000),
      frame * 2,
    );
  const chunk = Buffer.alloc(8 + mockChunkBody.length);
  chunk.write("MOCK", 0, "latin1");
  chunk.writeUInt32LE(mockChunkBody.length, 4);
  mockChunkBody.copy(chunk, 8);
  const wav = Buffer.concat([header, pcm, chunk]);
  wav.writeUInt32LE(wav.length - 8, 4);
  return wav;
}

export function mockVoiceProvider(
  opts: { now?: () => number; capacity?: number } = {},
): VoiceProvider {
  const now = opts.now ?? Date.now;
  const capacity = opts.capacity ?? 200;
  const voices = new Map<string, ProviderVoice>();
  const listed = (voice: ProviderVoice): ProviderVoice => {
    const copy = { ...voice };
    delete copy.sample;
    return copy;
  };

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
      const marker = /\[mock:(throttle|reject|credential|unknown|lost)\]/.exec(
        req.description,
      )?.[1];
      if (marker === "throttle") return { kind: "throttled", status: 429 };
      if (marker === "credential") return { kind: "credential", status: 403 };
      if (marker === "lost") return { kind: "unknown", reason: "network" };
      if (marker === "reject")
        return {
          kind: "rejected",
          status: 400,
          code: "INVALID_ARGUMENT",
          message: "mock: scripted rejection",
        };
      const voiceId = `voice_mock_${createHash("sha256")
        .update(req.displayName)
        .digest("hex")
        .slice(0, 16)}`;
      // Google would create a duplicate; the mock refuses so retries without recovery show up in tests.
      if (voices.has(voiceId))
        return {
          kind: "rejected",
          status: 409,
          code: "ALREADY_EXISTS",
          message: "mock: display name already used",
        };
      if (voices.size >= capacity) return { kind: "throttled", status: 429 };
      const wav = mockVoiceSample(req.displayName);
      const voice: ProviderVoice = {
        voiceId,
        model: mockVoiceModel,
        displayName: req.displayName,
        expireTime: oneYearAfter(now()),
        type: "prompted",
        description: req.description,
        gender: req.gender ?? null,
        languageCode: req.languageCode,
        sample: {
          wav,
          mimeType: "audio/wav",
          durationMs: 1000,
          sha256: createHash("sha256").update(wav).digest("hex"),
        },
      };
      voices.set(voiceId, voice);
      if (marker === "unknown") return { kind: "unknown", reason: "timeout" };
      return { kind: "created", voice, usage: null };
    },

    async findByDisplayName(displayName) {
      for (const voice of voices.values())
        if (voice.displayName === displayName) return listed(voice);
      return null;
    },

    async get(voiceId) {
      const voice = voices.get(voiceId);
      return voice ? { ...voice } : "not_found";
    },

    async remove(voiceId) {
      return voices.delete(voiceId) ? "deleted" : "not_found";
    },

    async *listPrompted() {
      for (const voice of [...voices.values()]) yield listed(voice);
    },

    async keepAlive(voiceId) {
      const voice = voices.get(voiceId);
      if (!voice)
        throw new VoiceProviderError("keepAlive", { kind: "not_found" });
      voice.expireTime = oneYearAfter(now());
      return { expireTime: voice.expireTime };
    },
  };
}
