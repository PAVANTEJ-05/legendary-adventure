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
  title: z.string().nullable(),
  media_type: z.string(),
  bytes: decimal,
  duration_ms: decimal,
  status: z.enum(["ACTIVE", "TRASHED", "PURGE_PENDING"]),
  created_at: time,
  trashed_at: time.nullable(),
  purge_after: time.nullable(),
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
});
export const balanceResponse = z.object({
  available: decimal,
  reserved: decimal,
});
export const errorResponse = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    request_id: idValue,
  }),
});
