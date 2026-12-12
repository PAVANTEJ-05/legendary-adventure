// Audio for the waveform player (components/Player.tsx): signed URLs, downloads, the decoded-waveform cache and
// the one player that is currently playing.
// Clips are played from short-lived signed URLs: the player asks for one when play is pressed, and asks once
// more if the link has expired (403). The waveform cache is keyed by asset id, because signed URLs change.

import { api, ApiError } from "./api";
import { errorToast } from "./toast";
import { orgPath } from "./org";

export type Loaded = {
  blobUrl: string;
  peaks: Float32Array | null;
  duration: number;
};
export type PlayerHandle = { pause: () => void };

let current: PlayerHandle | null = null; // the player that is currently playing
let audioCtx: AudioContext | null = null;
const peakCache = new Map<string, Promise<Loaded>>(); // asset id or sample URL -> Promise<{blobUrl, peaks, duration}>

function ctx() {
  if (!audioCtx)
    audioCtx = new (window.AudioContext ||
      (window as any).webkitAudioContext)();
  return audioCtx;
}

/** A fresh signed URL for an asset. */
export async function assetUrl(assetId: string): Promise<string> {
  const { url } = await api(orgPath(`/assets/${assetId}/url`));
  return url;
}

/** A fresh signed URL for a designed voice's sample (the voice's server id). */
export async function voiceSampleUrl(voiceId: string): Promise<string> {
  const { url } = await api(
    orgPath(`/voices/${encodeURIComponent(voiceId)}/preview-url`),
  );
  return url;
}

/** Fetch a signed file, getting a new signed URL once if the first one has expired. */
async function fetchSigned(signedUrl: () => Promise<string>) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const resp = await fetch(await signedUrl());
    if (resp.ok) return resp;
    if (resp.status !== 403 || attempt)
      throw new ApiError(`Could not load audio (status ${resp.status}).`, {
        status: resp.status,
      });
  }
  throw new ApiError("Could not load audio.");
}

/** Fetch an asset's bytes, getting a new signed URL once if the first one has expired. */
export const fetchAsset = (assetId: string) =>
  fetchSigned(() => assetUrl(assetId));

export function downloadBlob(blob: Blob, filename: string) {
  const href = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.setAttribute("href", href);
  a.setAttribute("download", filename);
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(href), 10000);
}

/** Download an asset under a file name, using a URL fetched at click time. */
export async function downloadAsset(assetId: string, filename: string) {
  try {
    const blob = await (await fetchAsset(assetId)).blob();
    downloadBlob(blob, filename);
  } catch (err) {
    errorToast(err, "Could not download this clip.");
  }
}

/** Fetch and decode a clip (assetId) or a sample (src) once; later calls share the same promise. */
export async function loadAudio({
  assetId,
  src,
  voiceSample,
}: {
  assetId?: string | null;
  src?: string | null;
  voiceSample?: string | null;
}) {
  const key = (assetId ||
    (voiceSample ? `voice:${voiceSample}` : src)) as string;
  if (peakCache.has(key)) return peakCache.get(key)!;
  const promise = (async (): Promise<Loaded> => {
    const resp = assetId
      ? await fetchAsset(assetId)
      : voiceSample
        ? await fetchSigned(() => voiceSampleUrl(voiceSample))
        : await fetch(src as string);
    if (!resp.ok)
      throw new ApiError(`Could not load audio (status ${resp.status}).`, {
        status: resp.status,
      });
    const buf = await resp.arrayBuffer();
    const blobUrl = URL.createObjectURL(
      new Blob([buf], {
        type: resp.headers.get("content-type") || "audio/wav",
      }),
    );
    let peaks: Float32Array | null = null;
    let duration = 0;
    try {
      const audio = await ctx().decodeAudioData(buf.slice(0));
      duration = audio.duration;
      peaks = computePeaks(audio.getChannelData(0), 400);
    } catch {
      /* decoding failed: the player still works without a waveform */
    }
    return { blobUrl, peaks, duration };
  })();
  peakCache.set(key, promise);
  promise.catch(() => peakCache.delete(key));
  return promise;
}

function computePeaks(data: Float32Array, buckets: number) {
  const size = Math.max(1, Math.floor(data.length / buckets));
  const peaks = new Float32Array(buckets);
  let max = 0;
  for (let b = 0; b < buckets; b++) {
    let sum = 0;
    const start = b * size;
    for (let i = start; i < start + size && i < data.length; i++)
      sum += data[i] * data[i];
    peaks[b] = Math.sqrt(sum / size);
    if (peaks[b] > max) max = peaks[b];
  }
  if (max > 0)
    for (let b = 0; b < buckets; b++) peaks[b] = Math.pow(peaks[b] / max, 0.75);
  return peaks;
}

/** One player at a time: pause whichever other player is playing and make this one current. */
export function claimPlayback(handle: PlayerHandle) {
  if (current && current !== handle) current.pause();
  current = handle;
}

/** A player is going away: forget it if it is the current one. */
export function releasePlayback(handle: PlayerHandle) {
  if (current === handle) current = null;
}

export function stopAll() {
  if (current) current.pause();
}
