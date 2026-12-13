import { z } from "zod";

export const uuid = z.uuid();
export const projectName = z.strictObject({
  name: z.string().trim().min(1).max(200),
});
export const makeListQuery = () =>
  z.object({
    limit: z.coerce.number().int().min(1).max(100).default(30),
    cursor: uuid.optional(),
    project_id: z.union([uuid, z.literal("unfiled")]).optional(),
    /** Jobs and clips only: comma-separated services, e.g. "sfx,bgm". */
    service: z
      .string()
      .regex(/^[a-z_]{2,32}(,[a-z_]{2,32}){0,9}$/)
      .optional(),
    /** Jobs only: comma-separated statuses, e.g. "ACCEPTED,PROCESSING". */
    status: z
      .string()
      .regex(
        /^(ACCEPTED|PROCESSING|RECONCILING|COMPLETED|FAILED)(,(ACCEPTED|PROCESSING|RECONCILING|COMPLETED|FAILED)){0,4}$/,
      )
      .optional(),
  });
export const listQuery = makeListQuery();
export const claims = z.object({
  iss: z.string().min(1).max(512),
  sub: z.string().min(1).max(512),
  token_use: z.literal("access"),
  client_id: z.string(),
  scope: z.string(),
});

export const assetTitle = z.strictObject({
  title: z.string().trim().min(1).max(200),
});
export const adminAccount = z.strictObject({
  active: z.boolean(),
  reason: z.string().trim().min(1).max(500),
});

const idValue = z.uuid();
const time = z.iso.datetime();
const decimal = z.string().regex(/^\d+$/);
export const profileResponse = z.object({
  id: idValue,
  org_id: idValue,
  email: z.email().nullable().optional(),
  is_admin: z
    .boolean()
    .describe("An active platform admin (the same check as the /admin routes)"),
});
export const projectResponse = z.object({
  id: idValue,
  name: z.string(),
  status: z.enum(["ACTIVE", "ARCHIVED", "TRASHED", "PURGE_PENDING"]),
  created_at: time,
  trashed_at: time.nullable(),
  purge_after: time.nullable(),
});
export const assetResponse = z.object({
  id: idValue,
  job_id: idValue,
  project_id: idValue.nullable(),
  /** The service of the job that made the clip (tts, sfx, bgm). */
  service: z.string(),
  title: z.string().nullable(),
  media_type: z.string(),
  bytes: decimal,
  duration_ms: decimal,
  status: z.enum(["ACTIVE", "TRASHED", "PURGE_PENDING"]),
  created_at: time,
  trashed_at: time.nullable(),
  purge_after: time.nullable(),
  overage_credits: decimal
    .nullable()
    .describe(
      "Extra credits charged because the clip ran longer than its hold (sfx, bgm)",
    ),
  voices: z
    .array(
      z.object({
        speaker: z.string().nullable(),
        voice_id: z.string(),
      }),
    )
    .nullable()
    .describe(
      "A speech clip's voices, one per speaker for dialogue; null for other services",
    ),
  held_output_ms: z
    .number()
    .int()
    .nullable()
    .describe("The clip length the job reserved (sfx, bgm)"),
});
export const jobResponse = z.object({
  id: idValue,
  project_id: idValue.nullable(),
  service: z.string(),
  status: z.enum([
    "ACCEPTED",
    "PROCESSING",
    "RECONCILING",
    "COMPLETED",
    "FAILED",
  ]),
  reserved_credits: decimal,
  charged_credits: decimal.nullable(),
  safe_error_code: z.string().nullable(),
  created_at: time,
  variants: z
    .number()
    .int()
    .min(1)
    .max(100)
    .optional()
    .describe("voice_design jobs only: the requested number of variants"),
  held_output_ms: z
    .number()
    .int()
    .optional()
    .describe(
      "sfx and bgm jobs only: the clip length reserved; longer is charged extra",
    ),
});
export const balanceResponse = z.object({
  available: z
    .string()
    .regex(/^-?\d+$/)
    .describe(
      "Below zero only after a Sound effect or Music clip ran longer than its hold",
    ),
  reserved: decimal,
  last_overage: z
    .object({
      job_id: idValue,
      service: z.string(),
      credits: decimal,
      created_at: z.string(),
    })
    .nullable()
    .describe(
      "The latest extra charge for a clip longer than its hold, in the last 30 days",
    ),
});
export const errorResponse = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    request_id: idValue,
  }),
});
