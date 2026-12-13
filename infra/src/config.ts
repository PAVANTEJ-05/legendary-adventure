import { z } from "zod";

export const region = "ap-southeast-2" as const;

const exactUrl = z.url().refine((value) => {
  const url = new URL(value);
  return (
    !url.username &&
    !url.password &&
    !url.hash &&
    !url.search &&
    (url.protocol === "https:" ||
      (url.protocol === "http:" && url.hostname === "localhost"))
  );
});

const configSchema = z
  .object({
    stage: z.enum(["dev", "prod"]).default("dev"),
    account: z
      .string()
      .regex(/^\d{12}$/)
      .optional(),
    frontendOrigin: exactUrl
      .refine((value) => URL.parse(value)?.origin === value)
      .optional(),
    callbackUrl: exactUrl.optional(),
    logoutUrl: exactUrl.optional(),
    domainPrefix: z
      .string()
      .regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/)
      .optional(),
    googleClientId: z
      .string()
      .regex(/^[a-zA-Z0-9_-]+\.apps\.googleusercontent\.com$/)
      .optional(),
    googleSecretVersion: z
      .string()
      .regex(/^[a-zA-Z0-9-]{32,64}$/)
      .optional(),
    alertEmail: z.email().optional(),
    githubRepo: z
      .string()
      .regex(/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/)
      .optional(),
    maintenanceSmoke: z
      .enum(["true", "false"])
      .default("false")
      .transform((value) => value === "true"),
    phase4DevPreview: z
      .enum(["true", "false"])
      .default("false")
      .transform((value) => value === "true"),
    // The Worker routes voice_design jobs only with this on; new designs also
    // need the config/voice-design-enabled runtime flag.
    voiceDesignWorker: z
      .enum(["true", "false"])
      .default("false")
      .transform((value) => value === "true"),
    // The Worker routes sfx and bgm jobs only with these on; new jobs also
    // need the config/sfx-enabled and config/bgm-enabled runtime flags.
    sfxWorker: z
      .enum(["true", "false"])
      .default("false")
      .transform((value) => value === "true"),
    bgmWorker: z
      .enum(["true", "false"])
      .default("false")
      .transform((value) => value === "true"),
    // Kept more than 20 s under the 150 s Worker timeout so the Worker can
    // record the outcome before Lambda stops it.
    openRouterAudioTimeoutMs: z.coerce
      .number()
      .int()
      .min(1000)
      .lt(130000)
      .default(110000),
    productionAudio: z
      .enum(["true", "false"])
      .default("false")
      .transform((value) => value === "true"),
    workerMemoryMb: z.enum(["512", "1024"]).default("1024").transform(Number),
    workerReservedConcurrency: z.coerce.number().int().min(6).optional(),
  })
  .superRefine((config, ctx) => {
    if (!!config.googleClientId !== !!config.googleSecretVersion) {
      ctx.addIssue({
        code: "custom",
        path: ["googleSecretVersion"],
        message: "Google client ID and secret version are required together",
      });
    }
    if (config.githubRepo && !config.account) {
      ctx.addIssue({
        code: "custom",
        path: ["account"],
        message: "GitHub deployment requires an explicit account",
      });
    }
    if (
      config.phase4DevPreview &&
      (config.stage !== "dev" || !config.account)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["phase4DevPreview"],
        message: "Phase 4 preview requires an explicit dev account",
      });
    }
    if (config.productionAudio && config.stage !== "prod") {
      ctx.addIssue({
        code: "custom",
        path: ["productionAudio"],
        message: "Production audio requires the production stage",
      });
    }
    if (
      config.workerMemoryMb === 512 &&
      (!config.account || config.maintenanceSmoke)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["workerMemoryMb"],
        message:
          "512 MB is only supported for an explicit account without the maintenance wiring smoke",
      });
    }
    if (config.stage === "prod") {
      if (!config.account || config.maintenanceSmoke) {
        ctx.addIssue({
          code: "custom",
          path: ["stage"],
          message:
            "Production needs an explicit account and forbids the maintenance wiring smoke",
        });
      }
      for (const field of [
        "frontendOrigin",
        "callbackUrl",
        "logoutUrl",
      ] as const) {
        if (!config[field]?.startsWith("https://")) {
          ctx.addIssue({
            code: "custom",
            path: [field],
            message: "Production requires an explicit HTTPS URL",
          });
        }
      }
    }
    {
      const frontendOrigin = config.frontendOrigin ?? "http://localhost:3000";
      for (const field of ["callbackUrl", "logoutUrl"] as const) {
        if (
          config[field] &&
          URL.parse(config[field])?.origin !== frontendOrigin
        ) {
          ctx.addIssue({
            code: "custom",
            path: [field],
            message: "URL must match the frontend origin",
          });
        }
      }
    }
  });

export function readConfig(env: NodeJS.ProcessEnv) {
  const config = configSchema.parse({
    stage: env.FILM_ASSETS_STAGE,
    account: env.FILM_ASSETS_ACCOUNT,
    frontendOrigin: env.FILM_ASSETS_FRONTEND_ORIGIN,
    callbackUrl: env.FILM_ASSETS_CALLBACK_URL,
    logoutUrl: env.FILM_ASSETS_LOGOUT_URL,
    domainPrefix: env.FILM_ASSETS_COGNITO_PREFIX,
    googleClientId: env.FILM_ASSETS_GOOGLE_CLIENT_ID,
    googleSecretVersion: env.FILM_ASSETS_GOOGLE_SECRET_VERSION,
    alertEmail: env.FILM_ASSETS_ALERT_EMAIL,
    githubRepo: env.FILM_ASSETS_GITHUB_REPO,
    maintenanceSmoke: env.FILM_ASSETS_MAINTENANCE_SMOKE,
    phase4DevPreview: env.FILM_ASSETS_PHASE4_DEV_PREVIEW,
    voiceDesignWorker: env.FILM_ASSETS_VOICE_DESIGN_WORKER_ENABLED,
    sfxWorker: env.FILM_ASSETS_SFX_WORKER_ENABLED,
    bgmWorker: env.FILM_ASSETS_BGM_WORKER_ENABLED,
    openRouterAudioTimeoutMs: env.FILM_ASSETS_OPENROUTER_AUDIO_TIMEOUT_MS,
    productionAudio: env.FILM_ASSETS_PRODUCTION_AUDIO,
    workerMemoryMb: env.FILM_ASSETS_WORKER_MEMORY_MB,
    workerReservedConcurrency: env.FILM_ASSETS_WORKER_RESERVED_CONCURRENCY,
  });
  const frontendOrigin = config.frontendOrigin ?? "http://localhost:3000";
  return {
    ...config,
    frontendOrigin,
    callbackUrl: config.callbackUrl ?? `${frontendOrigin}/auth/callback`,
    logoutUrl: config.logoutUrl ?? frontendOrigin,
  };
}

export type Config = ReturnType<typeof readConfig>;
