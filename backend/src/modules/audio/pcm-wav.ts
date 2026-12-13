/**
 * 16-bit PCM <-> canonical WAV for SFX and Music clips (phase 8). Wrapping is
 * a 44-byte header in front of the samples, written with the samples into one
 * buffer of the final size; a clip longer than its hold is cut at a frame
 * boundary first. Nothing is re-encoded.
 */
import { createHash } from "node:crypto";

export const wavHeaderBytes = 44;

export type PcmLayout = { sampleRate: number; channels: 1 | 2 };

function validLayout({ sampleRate, channels }: PcmLayout) {
  return (
    Number.isInteger(sampleRate) &&
    sampleRate >= 8000 &&
    sampleRate <= 192_000 &&
    (channels === 1 || channels === 2)
  );
}

/** Frames held by `ms` milliseconds at `sampleRate`, rounded down. */
export const framesIn = (ms: number, sampleRate: number) =>
  Math.floor((ms * sampleRate) / 1000);

/** ceil(frames x 1000 / sampleRate), as record_item_asset measures. */
export const durationMs = (frames: number, sampleRate: number) =>
  Math.ceil((frames * 1000) / sampleRate);

/**
 * The WAV of `pcm` (16-bit little-endian, interleaved), cut to at most
 * `maxFrames` frames. Returns the WAV, its frame count and the frames the
 * provider sent before the cut.
 */
export function pcmToWav(pcm: Buffer, layout: PcmLayout, maxFrames: number) {
  if (!validLayout(layout)) throw new Error("Invalid PCM layout");
  const frameBytes = layout.channels * 2;
  if (pcm.length < frameBytes || pcm.length % frameBytes !== 0)
    throw new Error("Invalid PCM length");
  const sentFrames = pcm.length / frameBytes;
  const frames = Math.min(sentFrames, Math.max(0, Math.floor(maxFrames)));
  if (frames < 1) throw new Error("Empty PCM clip");
  const dataBytes = frames * frameBytes;
  const wav = Buffer.allocUnsafe(wavHeaderBytes + dataBytes);
  wav.write("RIFF", 0, "latin1");
  wav.writeUInt32LE(36 + dataBytes, 4);
  wav.write("WAVE", 8, "latin1");
  wav.write("fmt ", 12, "latin1");
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); // PCM
  wav.writeUInt16LE(layout.channels, 22);
  wav.writeUInt32LE(layout.sampleRate, 24);
  wav.writeUInt32LE(layout.sampleRate * frameBytes, 28);
  wav.writeUInt16LE(frameBytes, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36, "latin1");
  wav.writeUInt32LE(dataBytes, 40);
  pcm.copy(wav, wavHeaderBytes, 0, dataBytes);
  return { wav, frames, sentFrames };
}

/**
 * The layout, frames and SHA-256 of a canonical 16-bit PCM WAV as pcmToWav
 * writes it; throws on anything else.
 */
export function inspectPcmWav(wav: Buffer) {
  const invalid = () => new Error("Invalid PCM WAV");
  if (
    wav.length < wavHeaderBytes + 2 ||
    wav.toString("latin1", 0, 4) !== "RIFF" ||
    wav.readUInt32LE(4) !== wav.length - 8 ||
    wav.toString("latin1", 8, 16) !== "WAVEfmt " ||
    wav.readUInt32LE(16) !== 16 ||
    wav.readUInt16LE(20) !== 1 ||
    wav.readUInt16LE(34) !== 16 ||
    wav.toString("latin1", 36, 40) !== "data" ||
    wav.readUInt32LE(40) !== wav.length - wavHeaderBytes
  )
    throw invalid();
  const channels = wav.readUInt16LE(22);
  const sampleRate = wav.readUInt32LE(24);
  const layout = { sampleRate, channels } as PcmLayout;
  const frameBytes = channels * 2;
  if (
    !validLayout(layout) ||
    wav.readUInt32LE(28) !== sampleRate * frameBytes ||
    wav.readUInt16LE(32) !== frameBytes ||
    (wav.length - wavHeaderBytes) % frameBytes !== 0
  )
    throw invalid();
  const frames = (wav.length - wavHeaderBytes) / frameBytes;
  return {
    ...layout,
    frames,
    durationMs: durationMs(frames, sampleRate),
    bytes: wav.length,
    sha256: createHash("sha256").update(wav).digest("hex"),
  };
}
