/**
 * One paid Seed Audio 1.5 call through the production adapter, run by the
 * operator before go-live (docs/plans/phase-8-sfx-music.md, slice 9). It prints
 * what the Worker depends on: the PCM layout OpenRouter sends, the clip
 * length, latency, the generation id and its billed cost. The key is read from
 * OPENROUTER_API_KEY and never printed. Costs about $0.01-0.03.
 *
 *   OPENROUTER_API_KEY=... node --import tsx scripts/openrouter-audio-probe.ts \
 *     --spend --out /path/to/probe.wav ["prompt"]
 */
import { writeFile } from "node:fs/promises";
import {
  openRouterAudioProvider,
  seedAudioModel,
} from "../src/integrations/openrouter/audio.js";
import {
  durationMs,
  framesIn,
  pcmToWav,
} from "../src/modules/audio/pcm-wav.js";

export type ProbeArgs = { out: string; prompt: string };

/** --spend is required; --out names the WAV; the rest is the prompt. */
export function probeArgs(argv: readonly string[]): ProbeArgs {
  if (!argv.includes("--spend"))
    throw new Error("This makes one paid call; pass --spend to confirm");
  const at = argv.indexOf("--out");
  const out = at >= 0 ? argv[at + 1] : undefined;
  if (!out || out.startsWith("--"))
    throw new Error("Pass --out <file.wav> for the probe clip");
  const words = argv.filter(
    (arg, index) => arg !== "--spend" && arg !== "--out" && index !== at + 1,
  );
  const prompt =
    words.join(" ").trim() ||
    "A single wooden door knock, dry room.\n\nLength: about 3 seconds at most, no longer.";
  return { out, prompt };
}

async function main() {
  const args = probeArgs(process.argv.slice(2));
  const apiKey = process.env.OPENROUTER_API_KEY?.trim();
  if (!apiKey) throw new Error("OPENROUTER_API_KEY is not set");
  const provider = openRouterAudioProvider({
    apiKey,
    timeoutMs: 110_000,
    defaultFormat: { sampleRate: 24_000, channels: 1 },
  });
  const started = Date.now();
  const outcome = await provider.generate({
    model: seedAudioModel,
    prompt: args.prompt,
  });
  const latencyMs = Date.now() - started;
  if (outcome.kind !== "generated") {
    console.log(JSON.stringify({ outcome, latency_ms: latencyMs }));
    process.exitCode = 1;
    return;
  }
  const { format, pcm, generationId } = outcome;
  const sent = pcm.length / (format.channels * 2);
  const { wav } = pcmToWav(pcm, format, framesIn(360_000, format.sampleRate));
  await writeFile(args.out, wav);
  // OpenRouter's stats can lag the response by a few seconds.
  let cost = null;
  for (let attempt = 0; attempt < 5 && generationId && !cost; attempt++) {
    if (attempt) await new Promise((resolve) => setTimeout(resolve, 2_000));
    cost = await provider.lookupCost(generationId);
  }
  console.log(
    JSON.stringify(
      {
        generation_id: generationId,
        sample_rate_hz: format.sampleRate,
        channels: format.channels,
        pcm_bytes: pcm.length,
        clip_ms: durationMs(sent, format.sampleRate),
        latency_ms: latencyMs,
        cost_micro_usd_with_fee: cost?.costMicroUsd.toString() ?? null,
        billed_duration_ms: cost?.billedDurationMs ?? null,
        wav: args.out,
      },
      null,
      2,
    ),
  );
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
