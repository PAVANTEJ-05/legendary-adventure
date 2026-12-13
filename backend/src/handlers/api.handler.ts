import { configure as serverlessExpress } from "@codegenie/serverless-express";
import { readFile } from "node:fs/promises";
import { AsyncLocalStorage } from "node:async_hooks";
import { z } from "zod";
import { createApp } from "../app.js";
import { cognitoEmail } from "../phase2/cognito-email.js";
import { signWav } from "../phase2/wav.js";
import { createPool } from "../database/client.js";

import type { AdmissionConfig } from "../modules/jobs/admission.js";
import { admissionSettings } from "../modules/jobs/replay.js";
import { dispatchAdmittedJob } from "../modules/jobs/admitted-dispatch.js";
import { dispatchSettings } from "../modules/jobs/dispatch-settings.js";
import {
  localGenerationSender,
  sendDeployedGeneration,
} from "../integrations/aws/local-generation-queue.js";
import {
  deployedAudioRuntime,
  deployedDialogueEnabled,
  deployedPool,
  deployedAudioServiceEnabled,
  deployedVoiceDesignEnabled,
  runtimeParameter,
} from "../integrations/aws/runtime-settings.js";
import {
  approximateSpokenTokens,
  localDialogue,
} from "../integrations/gemini/local-count.js";
import {
  geminiCountRevision,
  geminiCountTokens,
} from "../integrations/gemini/count-tokens.js";
import { tokenCountSettings } from "../modules/pricing/token-counts.js";
import type { Phase2Dependencies } from "../phase2/api.js";

const localKeys = z.object({
  current: z.number().int().positive().max(2_147_483_647),
  keys: z.record(
    z.string().regex(/^[1-9][0-9]{0,9}$/),
    z.string().regex(/^[0-9a-f]{64}$/),
  ),
});

async function openAdmission(): Promise<AdmissionConfig | undefined> {
  const local =
    process.env.LOCAL_PHASE2 === "true" &&
    !process.env.AWS_LAMBDA_FUNCTION_NAME;
  if (!local && !deployedAudioRuntime()) return undefined;
  const settings = admissionSettings.safeParse(process.env);
  if (!settings.success) return undefined;
  try {
    const data = local
      ? await readFile("/local-job-digests.json", "utf8")
      : await runtimeParameter("secrets/job-digest/keyring");
    if (!data) return undefined;
    const { current, keys } = localKeys.parse(JSON.parse(data));
    const versions = new Map(
      Object.entries(keys).map(([version, key]) => [
        Number(version),
        Buffer.from(key, "hex"),
      ]),
    );
    if (versions.has(current))
      return { settings: settings.data, digests: { current, keys: versions } };
  } catch {
    // Missing or invalid digest configuration leaves estimation and admission disabled.
  }
  return undefined;
}

const eventSchema = z.object({
  requestContext: z.object({
    authorizer: z.object({ jwt: z.object({ claims: z.unknown() }) }),
  }),
});
const invocation = new AsyncLocalStorage<unknown>();
let opening: Promise<ReturnType<typeof createPool> | undefined> | undefined;

async function openDatabase() {
  if (
    process.env.LOCAL_PHASE2 === "true" &&
    !process.env.AWS_LAMBDA_FUNCTION_NAME
  ) {
    const localUrl =
      "postgres://film_runtime:film_runtime@postgres:5432/film_local";
    return createPool(localUrl);
  }
  return deployedPool();
}
const sendGeneration = localGenerationSender("container");

const openPreviewDialogue: NonNullable<
  Phase2Dependencies["openDialogue"]
> = async (org) => {
  try {
    if (!(await deployedDialogueEnabled(org))) return undefined;
    const key = await runtimeParameter("secrets/gemini-count-api-key");
    if (!key?.trim()) return undefined;
    return {
      count: geminiCountTokens(key),
      settings: tokenCountSettings.parse({
        timeoutMs: 5_000,
        counterRevision: geminiCountRevision,
      }),
      fallback: approximateSpokenTokens,
      executionReady: true,
      requireFullOutputExposure: true,
    };
  } catch {
    return undefined;
  }
};

/**
 * Deployed (on Lambda, not the local stack): a new voice_design job needs the
 * config/voice-design-enabled flag, and a new sfx or bgm job its
 * config/sfx-enabled or config/bgm-enabled flag; an unreadable flag counts as
 * off. Locally the pricing rule's enabled flag alone decides, so this is
 * undefined there.
 */
export function deployedServiceGate(
  env: NodeJS.ProcessEnv = process.env,
  enabled: () => Promise<boolean> = () => deployedVoiceDesignEnabled(),
  audioEnabled: (service: "sfx" | "bgm") => Promise<boolean> = (service) =>
    deployedAudioServiceEnabled(service),
): Phase2Dependencies["serviceEnabled"] {
  if (!env.AWS_LAMBDA_FUNCTION_NAME || env.LOCAL_PHASE2 === "true")
    return undefined;
  return async (service) => {
    if (service === "voice_design") return enabled().catch(() => false);
    if (service === "sfx" || service === "bgm")
      return audioEnabled(service).catch(() => false);
    return true;
  };
}

const proxy = serverlessExpress({
  app: createApp(undefined, {
    currentClaims: () =>
      eventSchema.safeParse(invocation.getStore()).data?.requestContext
        .authorizer.jwt.claims,
    issuer: process.env.COGNITO_ISSUER ?? "",
    clientId: process.env.COGNITO_CLIENT_ID ?? "",
    scope: process.env.COGNITO_API_SCOPE ?? "film-assets/access",
    signWav,
    resolveEmail: cognitoEmail(process.env.COGNITO_DOMAIN),
    admission: openAdmission,
    dialogue: localDialogue(process.env),
    openDialogue: deployedAudioRuntime() ? openPreviewDialogue : undefined,
    serviceEnabled: deployedServiceGate(),
    dispatch: async (pool, org_id, job_id, kind) => {
      const deployed = deployedAudioRuntime();
      const local =
        process.env.LOCAL_PHASE2 === "true" &&
        !process.env.AWS_LAMBDA_FUNCTION_NAME;
      if (!deployed && !local) return;
      const config = dispatchSettings(process.env);
      if (!deployed && config.LOCAL_DISPATCH_ENABLED !== "true") return;
      const outcome = await dispatchAdmittedJob(
        pool,
        { org_id, job_id },
        deployed ? sendDeployedGeneration : sendGeneration,
        config.DISPATCH_COOLDOWN_SECONDS,
        kind,
      );
      if (outcome === "deferred") throw new Error("Generation send deferred");
    },
    database: async () => {
      opening ??= openDatabase();
      try {
        const pool = await opening;
        if (!pool) opening = undefined;
        return pool;
      } catch {
        opening = undefined;
        return undefined;
      }
    },
  }),
  respondWithErrors: false,
});
export const handler = (...args: Parameters<typeof proxy>) =>
  invocation.run(args[0], () => proxy(...args));
