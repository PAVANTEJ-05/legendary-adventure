import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { z } from "zod";
import { createPool } from "../../database/client.js";
import { geminiTts } from "../gemini/tts.js";

export function deployedDevPreview(env = process.env) {
  return (
    !!env.AWS_LAMBDA_FUNCTION_NAME &&
    env.APP_ENV === "dev" &&
    env.SSM_PARAMETER_PREFIX === "/film-assets/dev" &&
    env.PHASE4_DEV_PREVIEW === "true" &&
    env.LOCAL_PHASE2 !== "true"
  );
}

export function deployedAudioRuntime(env = process.env) {
  return (
    deployedDevPreview(env) ||
    (!!env.AWS_LAMBDA_FUNCTION_NAME &&
      env.APP_ENV === "prod" &&
      env.SSM_PARAMETER_PREFIX === "/film-assets/prod" &&
      env.PRODUCTION_AUDIO === "true" &&
      env.LOCAL_PHASE2 !== "true")
  );
}

type RuntimeParameter =
  | "secrets/database-url"
  | "secrets/job-digest/keyring"
  | "secrets/gemini-api-key"
  | "secrets/gemini-count-api-key"
  | "config/live-generation-enabled"
  | "config/gemini-dialogue-enabled"
  | "config/voice-design-enabled"
  | "secrets/openrouter-api-key"
  | "config/sfx-enabled"
  | "config/bgm-enabled"
  | "config/gemini-preview-job"
  | "config/gemini-dialogue-org";

let client: SSMClient | undefined;
export async function runtimeParameter(path: RuntimeParameter) {
  const prefix = process.env.SSM_PARAMETER_PREFIX;
  if (
    !process.env.AWS_LAMBDA_FUNCTION_NAME ||
    (prefix !== "/film-assets/dev" && prefix !== "/film-assets/prod")
  )
    return undefined;
  client ??= new SSMClient({ maxAttempts: 1 });
  const { Parameter } = await client.send(
    new GetParameterCommand({
      Name: prefix + "/" + path,
      WithDecryption: path.startsWith("secrets/"),
    }),
    { abortSignal: AbortSignal.timeout(3_000) },
  );
  return Parameter?.Value;
}

export async function deployedDialogueEnabled(
  orgId: string,
  read = runtimeParameter,
) {
  if (!deployedAudioRuntime()) return false;
  const [enabled, cohort] = await Promise.all([
    read("config/gemini-dialogue-enabled"),
    read("config/gemini-dialogue-org"),
  ]);
  return enabled === "true" && (cohort === "all" || cohort === orgId);
}

// Voice design ships to dev and prod, so it is not tied to the dev preview.
// Off the deployed Lambda the parameter reads as undefined: disabled.
export async function deployedVoiceDesignEnabled(read = runtimeParameter) {
  return (await read("config/voice-design-enabled")) === "true";
}

/** SFX and Music (phase 8) ship to dev and prod behind their own flags. */
export async function deployedAudioServiceEnabled(
  service: "sfx" | "bgm",
  read = runtimeParameter,
) {
  return (
    (await read(
      service === "sfx" ? "config/sfx-enabled" : "config/bgm-enabled",
    )) === "true"
  );
}

let opening: Promise<ReturnType<typeof createPool> | undefined> | undefined;
export async function deployedPool() {
  opening ??= runtimeParameter("secrets/database-url")
    .then((url) => {
      if (!url) {
        opening = undefined;
        return undefined;
      }
      return createPool(url);
    })
    .catch((error: unknown) => {
      opening = undefined;
      throw error;
    });
  return opening;
}

const paidJob = z.strictObject({
  job_id: z.uuid(),
  max_exposure_micro_usd: z.string().regex(/^[1-9][0-9]{0,18}$/),
});

export async function selectedGeminiExposure(
  jobId: string,
  read = runtimeParameter,
) {
  if (
    !deployedDevPreview() ||
    (await read("config/live-generation-enabled")) !== "true"
  )
    return undefined;
  const raw = await read("config/gemini-preview-job");
  if (!raw || raw === "disabled") return undefined;
  const job = paidJob.parse(JSON.parse(raw));
  if (job.job_id !== jobId) return undefined;
  return BigInt(job.max_exposure_micro_usd);
}

export async function previewGemini(jobId: string, read = runtimeParameter) {
  const exposure = await selectedGeminiExposure(jobId, read);
  if (exposure === undefined) return undefined;
  const key = await read("secrets/gemini-api-key");
  if (!key?.trim()) throw new Error("Gemini credential unavailable");
  return geminiTts(key, undefined, exposure);
}
