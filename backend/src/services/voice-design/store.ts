/**
 * Voice preview storage: the sample WAV of one designed voice, stored once at
 * org/{org}/jobs/{job}/attempts/{attempt}/variants/{ordinal+1}/sample.wav with
 * its original bytes. record_item_voice accepts only this key.
 */
import { maxSampleBytes } from "../../integrations/gemini/voices.js";
import {
  inspectDialogueWav,
  maxDialogueWavFrames,
  pcmWavByteLimit,
} from "../../modules/audio/native-wav.js";
import type { OutputStore } from "../../modules/jobs/mock-output.js";

/** Object storage with the delete the voice purge needs. */
export type VoiceStore = OutputStore & { remove(key: string): Promise<void> };
export type OpenVoiceStore = () => Promise<VoiceStore>;

/** voices_preview_ck bounds. */
const minPreviewBytes = 45;
const maxPreviewDurationMs = 600_000;
const maxPreviewFrames = Math.min(
  maxDialogueWavFrames,
  Math.floor((maxSampleBytes - pcmWavByteLimit(0)) / 2),
);

export type StoredPreview = {
  key: string;
  bytes: number;
  sha256: string;
  durationMs: number;
};

export const voicePreviewKey = (
  orgId: string,
  jobId: string,
  attemptId: string,
  ordinal: number,
) =>
  `org/${orgId}/jobs/${jobId}/attempts/${attemptId}/variants/${ordinal + 1}/sample.wav`;

/** The checks voices_preview_ck makes, on bytes that are a 24 kHz mono 16-bit WAV. */
export function inspectPreview(wav: Buffer) {
  if (wav.length < minPreviewBytes || wav.length > maxSampleBytes)
    throw new Error("Voice preview size is out of bounds");
  const pcm = inspectDialogueWav(wav, maxPreviewFrames);
  if (pcm.duration_ms < 1 || pcm.duration_ms > maxPreviewDurationMs)
    throw new Error("Voice preview duration is out of bounds");
  return { bytes: wav.length, sha256: pcm.sha256, durationMs: pcm.duration_ms };
}

/** Thrown when the sample itself is unusable; a store failure is any other error. */
export class InvalidPreviewError extends Error {
  constructor() {
    super("Voice sample is not a valid preview");
    this.name = "InvalidPreviewError";
  }
}

/**
 * Validates the sample, stores it unchanged (write-once: an existing object is
 * kept) and reads it back. The stored object is the authority for the
 * recorded size, hash and duration.
 */
export async function storeVoicePreview(
  store: OutputStore,
  key: string,
  wav: Buffer,
): Promise<StoredPreview> {
  try {
    inspectPreview(wav);
  } catch {
    throw new InvalidPreviewError();
  }
  await store.put(key, wav, "audio/wav");
  const stored = await store.read(key, maxSampleBytes);
  if (!stored) throw new Error("Stored voice preview is missing");
  return { key, ...inspectPreview(stored) };
}
