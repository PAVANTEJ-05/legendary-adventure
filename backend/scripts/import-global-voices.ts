/**
 * Operator script: imports the designed voices already stored in the Google
 * project as admin-owned GLOBAL voices (docs/plans/phase-6-voice-design.md,
 * "Global voices"). The operator runs it once per environment; Claude never
 * runs it against a deployed environment or Google.
 *
 *   node --import tsx scripts/import-global-voices.ts --admin <user_id> [--dry-run] [--local] [--limit N]
 *
 * Environment: GEMINI_API_KEY (never printed). Without --local, DATABASE_URL
 * and S3_BUCKET_NAME name the target; --local uses the disposable local
 * database and the emulator bucket.
 *
 * Every prompted voice is imported except voices already in `voices`, voices
 * whose display name carries the " #<callRef>" marker of our own design jobs,
 * and voices past their expiry. A voice without a description, gender or
 * language is imported with NULL there (GLOBAL voices allow it).
 *
 * For each prompted voice that is not yet in `voices` it reads the sample
 * (`get`), uploads it to global/voices/{voice_id}/sample.wav and calls
 * import_global_voice as the admin. Idempotent: a voice already in `voices`
 * (GLOBAL, or an organization's own) is skipped, the upload never overwrites,
 * and import_global_voice is idempotent on the provider voice id. Bounded by
 * the adapter's page limit and by --limit imports per run.
 */
import { pathToFileURL } from "node:url";
import type { Pool } from "pg";
import { z } from "zod";
import { createPool } from "../src/database/client.js";
import type {
  ProviderVoice,
  VoiceProvider,
} from "../src/integrations/gemini/voices.js";
import type { OutputStore } from "../src/modules/jobs/mock-output.js";

/** At most the provider's 200 stored voices per Google project. */
export const maxImports = 200;
/** A voice the voice-design executor made carries " #<callRef>" (callDisplayName). */
const callRefSuffix = / #[A-Za-z0-9_-]{1,40}$/;
const languagePattern = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;
const modelPattern = /^[a-z0-9][a-z0-9.-]{0,99}$/;

export type ImportOptions = {
  provider: VoiceProvider;
  /** Provider name recorded in voices.provider. */
  providerName: "gemini" | "mock";
  store: OutputStore;
  pool: Pick<Pool, "query">;
  admin: string;
  dryRun: boolean;
  limit?: number;
  log?: (entry: object) => void;
  now?: () => number;
};

export type ImportOutcome = {
  voice_id: string;
  action: "imported" | "would_import" | "skipped";
  reason?: string;
  id?: string;
};

export const sampleKey = (voiceId: string) =>
  `global/voices/${voiceId}/sample.wav`;

/** Code points, as Postgres length() counts them. */
const length = (value: string) => [...value].length;

/** A GLOBAL voice's description: 1-4000 characters (voices_text_ck). */
export const maxGlobalDescription = 4000;

/**
 * Why a listed voice cannot become a GLOBAL voice, or null. Only voices of our
 * own design jobs, voices past (or without) their expiry and an unexpected
 * model are skipped; a missing or odd description, language or gender is
 * imported as NULL (globalVoiceText).
 */
export function unimportable(voice: ProviderVoice, now: number) {
  if (callRefSuffix.test(voice.displayName))
    return "made by a voice design job";
  if (!modelPattern.test(voice.model)) return "unexpected model";
  if (!voice.expireTime || Date.parse(voice.expireTime) <= now)
    return "expired or no expire time";
  return null;
}

/**
 * The description, gender and language a GLOBAL voice keeps: blank or
 * malformed values become NULL, and a description longer than 4000 characters
 * is cut to 4000.
 */
export function globalVoiceText(voice: ProviderVoice) {
  const description = [...(voice.description?.trim() ?? "")]
    .slice(0, maxGlobalDescription)
    .join("")
    .trim();
  const gender = voice.gender?.trim() ?? "";
  const language = voice.languageCode?.trim() ?? "";
  return {
    description: description || null,
    gender: gender && length(gender) <= 32 ? gender : null,
    languageCode: languagePattern.test(language) ? language : null,
  };
}

/** voices.name: the display name, 1-60 characters. */
export function voiceName(voice: ProviderVoice) {
  const name = [...voice.displayName.trim()].slice(0, 60).join("").trim();
  return name || voice.voiceId.slice(0, 60);
}

export async function importGlobalVoices(
  options: ImportOptions,
): Promise<ImportOutcome[]> {
  const { provider, providerName, store, pool, admin, dryRun } = options;
  const limit = options.limit ?? maxImports;
  const log = options.log ?? ((entry) => console.log(JSON.stringify(entry)));
  const now = options.now ?? Date.now;
  if (!Number.isInteger(limit) || limit < 1 || limit > maxImports)
    throw new Error(`--limit must be 1-${maxImports}`);
  z.uuid().parse(admin);
  const isAdmin = await pool.query(
    `SELECT 1 FROM platform_admins a JOIN users u ON u.id = a.user_id
     WHERE a.user_id = $1 AND a.is_active AND u.is_active`,
    [admin],
  );
  if (!isAdmin.rowCount)
    throw new Error("--admin must be an active platform administrator");

  const listed: ProviderVoice[] = [];
  for await (const voice of provider.listPrompted()) listed.push(voice);
  const known = new Set(
    (
      await pool.query<{ provider_voice_id: string }>(
        "SELECT provider_voice_id FROM voices WHERE provider = $1 AND provider_voice_id = ANY($2::text[])",
        [providerName, listed.map((voice) => voice.voiceId)],
      )
    ).rows.map((row) => row.provider_voice_id),
  );

  const outcomes: ImportOutcome[] = [];
  let imported = 0;
  for (const voice of listed) {
    const report = (outcome: ImportOutcome) => {
      outcomes.push(outcome);
      log({ event: "global_voice_import", ...outcome });
    };
    if (known.has(voice.voiceId)) {
      report({
        voice_id: voice.voiceId,
        action: "skipped",
        reason: "already imported",
      });
      continue;
    }
    const reason = unimportable(voice, now());
    if (reason) {
      report({ voice_id: voice.voiceId, action: "skipped", reason });
      continue;
    }
    if (imported >= limit) {
      report({
        voice_id: voice.voiceId,
        action: "skipped",
        reason: "limit reached",
      });
      continue;
    }
    imported++;
    if (dryRun) {
      report({ voice_id: voice.voiceId, action: "would_import" });
      continue;
    }
    const full = await provider.get(voice.voiceId);
    if (full === "not_found") {
      report({
        voice_id: voice.voiceId,
        action: "skipped",
        reason: "deleted at the provider",
      });
      continue;
    }
    const sample = full.sample;
    const key = sample ? sampleKey(voice.voiceId) : null;
    const text = globalVoiceText({
      ...full,
      description: full.description ?? voice.description,
      gender: full.gender ?? voice.gender,
      languageCode: full.languageCode ?? voice.languageCode,
    });
    if (sample && key) await store.put(key, sample.wav, sample.mimeType);
    const result = await pool.query<{ id: string }>(
      "SELECT import_global_voice($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) AS id",
      [
        admin,
        providerName,
        voice.voiceId,
        full.model,
        voiceName(full),
        text.description,
        text.gender,
        text.languageCode,
        full.expireTime ?? voice.expireTime,
        key,
        sample ? sample.wav.length : null,
        sample ? sample.sha256 : null,
        sample ? sample.durationMs : null,
      ],
    );
    report({
      voice_id: voice.voiceId,
      action: "imported",
      id: result.rows[0]?.id,
    });
  }
  return outcomes;
}

export const cliArguments = z.object({
  admin: z.uuid(),
  dryRun: z.boolean(),
  local: z.boolean(),
  limit: z.coerce.number().int().min(1).max(maxImports).default(maxImports),
});

export function parseArguments(argv: string[]) {
  const value = (flag: string) => {
    const at = argv.indexOf(flag);
    return at >= 0 ? argv[at + 1] : undefined;
  };
  return cliArguments.parse({
    admin: value("--admin"),
    dryRun: argv.includes("--dry-run"),
    local: argv.includes("--local"),
    limit: value("--limit"),
  });
}

async function main() {
  const args = parseArguments(process.argv.slice(2));
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) throw new Error("GEMINI_API_KEY is required");
  const { geminiVoiceProvider } = await import(
    "../src/integrations/gemini/voices.js"
  );
  const aws = await import("../src/integrations/aws/local-output-store.js");
  let pool: Pool;
  if (args.local) {
    const { disposablePool } = await import("./local-target.js");
    pool = await disposablePool();
  } else {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error("DATABASE_URL is required without --local");
    pool = createPool(url);
  }
  try {
    const outcomes = await importGlobalVoices({
      provider: geminiVoiceProvider({ apiKey }),
      providerName: "gemini",
      store: args.local
        ? await aws.localOutputStore()
        : await aws.deployedOutputStore(),
      pool,
      admin: args.admin,
      dryRun: args.dryRun,
      limit: args.limit,
    });
    const count = (action: ImportOutcome["action"]) =>
      outcomes.filter((outcome) => outcome.action === action).length;
    console.log(
      JSON.stringify({
        event: "global_voice_import_done",
        dry_run: args.dryRun,
        imported: count("imported"),
        would_import: count("would_import"),
        skipped: count("skipped"),
      }),
    );
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await main();
