// One-shot probe for Gemini Voice design (POST /v1beta/voices).
// It makes exactly the calls asked for: one create per --count, one list, one get or one delete. It never retries.
// It records the response shape, the sample WAV and any usage fields as evidence for pricing.
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { request } from "node:https";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const base = "https://generativelanguage.googleapis.com/v1beta/voices";
export const spikeModel = "gemini-3.8-flash-tts";
const maxResponseBytes = 4 * 1024 * 1024;
const voiceIdPattern = /^voice_[A-Za-z0-9_-]{1,200}$/;

export class SpikeError extends Error {}

export const defaultDesign = Object.freeze({
  display_name: "vd-spike",
  gender: "female",
  language_code: "en-IN",
  input:
    "A calm, warm documentary narrator in her forties with a clear Indian English accent. Measured pace, low pitch, gentle authority.",
});

/** Sends one HTTPS request and returns {status, body}. No redirects, no retries. */
async function send1({ url, method, apiKey, body, timeoutMs, send }) {
  const payload = body ? Buffer.from(JSON.stringify(body)) : null;
  return new Promise((resolvePromise, reject) => {
    const req = send(
      url,
      {
        method,
        agent: false,
        signal: AbortSignal.timeout(timeoutMs),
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
      async (response) => {
        try {
          let length = 0;
          const chunks = [];
          for await (const chunk of response) {
            length += chunk.length;
            if (length > maxResponseBytes)
              throw new SpikeError("Gemini response exceeded 4 MiB");
            chunks.push(chunk);
          }
          resolvePromise({
            status: response.statusCode,
            text: Buffer.concat(chunks, length).toString("utf8"),
          });
        } catch (error) {
          response.destroy();
          reject(error);
        }
      },
    );
    req.once("error", reject);
    req.end(payload ?? undefined);
  });
}

/** Field names and value types of a JSON value, with strings and audio data left out. */
export function shapeOf(value, depth = 0) {
  if (Array.isArray(value))
    return depth > 4
      ? "array"
      : [value.length ? shapeOf(value[0], depth + 1) : "empty"];
  if (value && typeof value === "object") {
    if (depth > 4) return "object";
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, shapeOf(value[key], depth + 1)]),
    );
  }
  return value === null ? "null" : typeof value;
}

/** Walks RIFF chunks and returns the PCM format and duration, or throws. */
export function inspectWav(wav) {
  if (
    wav.length < 44 ||
    wav.toString("ascii", 0, 4) !== "RIFF" ||
    wav.toString("ascii", 8, 12) !== "WAVE" ||
    wav.readUInt32LE(4) !== wav.length - 8
  )
    throw new SpikeError("Sample is not a valid RIFF/WAVE file");
  const chunks = [];
  let fmt;
  let dataBytes;
  for (let at = 12; at + 8 <= wav.length; ) {
    const id = wav.toString("ascii", at, at + 4);
    const size = wav.readUInt32LE(at + 4);
    if (at + 8 + size > wav.length)
      throw new SpikeError(`WAV chunk ${id} overruns the file`);
    chunks.push({ id, bytes: size });
    if (id === "fmt " && size >= 16)
      fmt = {
        audio_format: wav.readUInt16LE(at + 8),
        channels: wav.readUInt16LE(at + 10),
        sample_rate: wav.readUInt32LE(at + 12),
        byte_rate: wav.readUInt32LE(at + 16),
        bits_per_sample: wav.readUInt16LE(at + 22),
      };
    if (id === "data") dataBytes = size;
    at += 8 + size + (size % 2);
  }
  if (!fmt || dataBytes === undefined || fmt.byte_rate === 0)
    throw new SpikeError("WAV has no usable fmt or data chunk");
  return {
    ...fmt,
    chunks,
    duration_ms: Math.round((dataBytes / fmt.byte_rate) * 1000),
  };
}

/** Numeric fields whose name mentions usage, tokens or billing, at any depth. */
export function usageFields(value, path = "", out = {}) {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    for (const [key, child] of Object.entries(value)) {
      const here = path ? `${path}.${key}` : key;
      if (typeof child === "number" && /usage|token|bill|cost/i.test(here))
        out[here] = child;
      else if (typeof child === "object") usageFields(child, here, out);
    }
  }
  return out;
}

/** Text fields that look like lifecycle data (times, expiry, state), at the top level of the voice. */
function lifecycleFields(voice) {
  return Object.fromEntries(
    Object.entries(voice).filter(
      ([key, v]) =>
        typeof v === "string" &&
        /time|expire|ttl|state|status|name|model|type|gender|language/i.test(
          key,
        ),
    ),
  );
}

/** One voices.create call. Returns the WAV and safe evidence. */
export async function createVoice({
  apiKey,
  design = defaultDesign,
  displayName = design.display_name,
  timeoutMs = 60_000,
  send = request,
}) {
  const body = {
    store: true,
    voice: {
      model: spikeModel,
      type: "prompted",
      display_name: displayName,
      gender: design.gender,
      language_code: design.language_code,
      prompted: { input: design.input },
    },
  };
  const started = performance.now();
  const { status, text } = await send1({
    url: base,
    method: "POST",
    apiKey,
    body,
    timeoutMs,
    send,
  });
  const elapsedMs = Math.round(performance.now() - started);
  if (status !== 200)
    throw new SpikeError(
      `Gemini returned HTTP ${status}: ${text.slice(0, 500)}`,
    );
  const result = JSON.parse(text);
  // Some APIs wrap the resource; accept either the voice itself or {voice: ...}.
  const voice = result?.voice && !result.id ? result.voice : result;
  if (typeof voice?.id !== "string" || !voiceIdPattern.test(voice.id))
    throw new SpikeError("Gemini response has no voice id");
  const sample = voice.sample_audio;
  let wav = null;
  let audio = null;
  if (sample && typeof sample.data === "string") {
    wav = Buffer.from(sample.data, "base64");
    if (wav.toString("base64") !== sample.data)
      throw new SpikeError("sample_audio is not canonical base64");
    audio = {
      mime_type: sample.mime_type,
      bytes: wav.length,
      sha256: createHash("sha256").update(wav).digest("hex"),
      ...inspectWav(wav),
    };
  }
  return {
    wav,
    evidence: {
      call: "voices.create",
      model: spikeModel,
      http_status: status,
      elapsed_ms: elapsedMs,
      voice_id: voice.id,
      lifecycle: lifecycleFields(voice),
      sample_audio: audio,
      usage: usageFields(result),
      response_shape: shapeOf(result),
    },
  };
}

/** One voices.delete call. */
export async function deleteVoice({
  apiKey,
  voiceId,
  timeoutMs = 20_000,
  send = request,
}) {
  if (!voiceIdPattern.test(voiceId)) throw new SpikeError("Bad voice id");
  const started = performance.now();
  const { status, text } = await send1({
    url: `${base}/${voiceId}`,
    method: "DELETE",
    apiKey,
    timeoutMs,
    send,
  });
  if (status !== 200 && status !== 204)
    throw new SpikeError(
      `Gemini returned HTTP ${status}: ${text.slice(0, 500)}`,
    );
  return {
    call: "voices.delete",
    http_status: status,
    elapsed_ms: Math.round(performance.now() - started),
    voice_id: voiceId,
    response_body: text.slice(0, 300),
  };
}

/** Safe summary of a stored voice: id, lifecycle strings and sample size, never the audio itself. */
function voiceSummary(voice) {
  const data = voice?.sample_audio?.data;
  return {
    id: voice?.id ?? null,
    display_name: voice?.display_name ?? null,
    lifecycle: voice && typeof voice === "object" ? lifecycleFields(voice) : {},
    sample_audio_present: voice?.sample_audio != null,
    sample_audio_bytes:
      typeof data === "string" ? Buffer.from(data, "base64").length : null,
  };
}

const httpError = (status, text) =>
  new SpikeError(`Gemini returned HTTP ${status}: ${text.slice(0, 300)}`);
const ok2xx = (status) => status >= 200 && status < 300;

/** One voices.list call (a single page). */
export async function listVoices({
  apiKey,
  pageSize,
  pageToken,
  timeoutMs = 20_000,
  send = request,
}) {
  const url = new URL(base);
  if (pageSize !== undefined)
    url.searchParams.set("pageSize", String(pageSize));
  if (pageToken !== undefined) url.searchParams.set("pageToken", pageToken);
  const started = performance.now();
  const { status, text } = await send1({
    url: url.href,
    method: "GET",
    apiKey,
    timeoutMs,
    send,
  });
  const elapsedMs = Math.round(performance.now() - started);
  if (!ok2xx(status)) throw httpError(status, text);
  const result = text.trim() ? JSON.parse(text) : {};
  const voices = Array.isArray(result.voices) ? result.voices : [];
  const nextPageToken = result.nextPageToken ?? result.next_page_token;
  return {
    call: "voices.list",
    http_status: status,
    elapsed_ms: elapsedMs,
    count: voices.length,
    voices: voices.map(voiceSummary),
    ...(nextPageToken !== undefined ? { next_page_token: nextPageToken } : {}),
    response_shape: shapeOf(result),
  };
}

/** One voices.get call. */
export async function getVoice({
  apiKey,
  voiceId,
  timeoutMs = 20_000,
  send = request,
}) {
  if (!voiceIdPattern.test(voiceId)) throw new SpikeError("Bad voice id");
  const started = performance.now();
  const { status, text } = await send1({
    url: `${base}/${voiceId}`,
    method: "GET",
    apiKey,
    timeoutMs,
    send,
  });
  const elapsedMs = Math.round(performance.now() - started);
  if (!ok2xx(status)) throw httpError(status, text);
  const result = JSON.parse(text);
  const voice = result?.voice && !result.id ? result.voice : result;
  return {
    call: "voices.get",
    http_status: status,
    elapsed_ms: elapsedMs,
    ...voiceSummary(voice),
    response_shape: shapeOf(result),
  };
}

export function parseArgs(argv) {
  const [mode, value, ...rest] = argv;
  if (mode === "--live" && value) {
    let count = 1;
    if (rest.length === 2 && rest[0] === "--count") count = Number(rest[1]);
    else if (rest.length) return null;
    if (!Number.isInteger(count) || count < 1 || count > 4) return null;
    return { mode: "create", outDir: value, count };
  }
  if (mode === "--delete" && value && !rest.length)
    return { mode: "delete", voiceId: value };
  if (mode === "--get" && value && !rest.length)
    return { mode: "get", voiceId: value };
  if (mode === "--list" && value === undefined) return { mode: "list" };
  return null;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const apiKey = process.env.GEMINI_API_KEY;
  if (!args || !apiKey)
    throw new SpikeError(
      "Set GEMINI_API_KEY, then pass --live <new private dir> [--count N], --list, --get <voice_id> or --delete <voice_id>",
    );
  if (args.mode === "delete") {
    console.log(
      JSON.stringify(await deleteVoice({ apiKey, voiceId: args.voiceId })),
    );
    return;
  }
  if (args.mode === "list") {
    console.log(JSON.stringify(await listVoices({ apiKey }), null, 2));
    return;
  }
  if (args.mode === "get") {
    console.log(
      JSON.stringify(
        await getVoice({ apiKey, voiceId: args.voiceId }),
        null,
        2,
      ),
    );
    return;
  }
  // The directory must be new, so a rerun cannot silently overwrite evidence.
  await mkdir(args.outDir, { recursive: false, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/[-:.]/g, "").slice(0, 15);
  const all = [];
  for (let i = 1; i <= args.count; i += 1) {
    const { wav, evidence } = await createVoice({
      apiKey,
      displayName: `vd-spike-${stamp}-${i}`,
    });
    if (wav)
      await writeFile(join(args.outDir, `variant-${i}.wav`), wav, {
        mode: 0o600,
      });
    all.push(evidence);
    await writeFile(
      join(args.outDir, "evidence.json"),
      JSON.stringify(all, null, 2),
      { mode: 0o600 },
    );
  }
  console.log(JSON.stringify(all, null, 2));
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  main().catch((error) => {
    if (error instanceof SpikeError) console.error(error.message);
    else if (error?.name === "AbortError" || error?.name === "TimeoutError")
      console.error("Gemini request timed out");
    else console.error(error?.message ?? error);
    const creating = process.argv.includes("--live");
    console.error(
      creating
        ? "Voice design spike failed. Check the AI Studio dashboard (a voice may still have been created) before authorizing another call."
        : "Voice design spike call failed. No voice was created by this command.",
    );
    process.exitCode = 1;
  });
}
