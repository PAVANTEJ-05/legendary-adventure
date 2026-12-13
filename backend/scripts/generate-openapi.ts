import {
  OpenAPIRegistry,
  OpenApiGeneratorV31,
  extendZodWithOpenApi,
} from "@asteasolutions/zod-to-openapi";
import { z } from "zod";
import { writeFile } from "node:fs/promises";
import { stringify } from "yaml";
import { healthSchema } from "../src/health.js";
import {
  adminDirectoryResponse,
  adminOverviewResponse,
  makeAdminDirectoryQuery,
} from "../src/modules/admin/dashboard.js";
import {
  adminAccount,
  assetResponse,
  assetTitle,
  balanceResponse,
  errorResponse,
  jobResponse,
  makeListQuery,
  profileResponse,
  projectName,
  projectResponse,
} from "../src/phase2/contracts.js";

import {
  admissionRequest,
  admissionResponse,
  estimateRequest,
  estimateResponse,
  creditGrantRequest,
  creditGrantResponse,
  makeIdempotencyKey,
  positiveDecimal,
} from "../src/modules/jobs/contracts.js";

import { dialogueRequest } from "../src/modules/jobs/dialogue.js";
import {
  voiceDesignAdmissionRequest,
  voiceDesignAdmissionResponse,
  voiceDesignEstimateResponse,
  voiceDesignRequest,
} from "../src/services/voice-design/contract.js";
import {
  audioAdmissionRequest,
  audioAdmissionResponse,
  audioEstimateResponse,
  audioRequest,
} from "../src/services/audio-generation/contract.js";
import {
  adminVoiceListResponse,
  catalogResponse,
  makeAdminVoiceListQuery,
  makeVoiceListQuery,
  pickResponse,
  previewUrlResponse,
  voiceListResponse,
  voiceRenameRequest,
  voiceResponse,
} from "../src/services/voice-design/routes.js";

extendZodWithOpenApi(z);
const listQuery = makeListQuery();
const registry = new OpenAPIRegistry();
registry.registerPath({
  method: "get",
  path: "/health",
  operationId: "getHealth",
  responses: {
    200: {
      description: "Process is live",
      content: { "application/json": { schema: healthSchema } },
    },
  },
});
registry.registerComponent("securitySchemes", "accessToken", {
  type: "http",
  scheme: "bearer",
  bearerFormat: "JWT",
});
const json = (schema: z.ZodType) => ({ "application/json": { schema } });
const errors = Object.fromEntries(
  [400, 401, 403, 404, 409, 503].map((status) => [
    status,
    { description: "Request rejected", content: json(errorResponse) },
  ]),
);
const add = (
  method: "get" | "post" | "delete" | "patch",
  path: string,
  operationId: string,
  code: number,
  options: {
    out?: z.ZodType;
    body?: z.ZodType;
    query?: z.ZodObject;
    idempotent?: boolean;
    description?: string;
    conflict?: z.ZodType;
    rateLimited?: boolean;
  } = {},
) => {
  const identifiers = [...path.matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
  registry.registerPath({
    method,
    path,
    operationId,
    security: [{ accessToken: [] }],
    request: {
      params: identifiers.length
        ? z.object(
            Object.fromEntries(
              identifiers.map((id) => [
                id,
                id === "kind" ? z.enum(["users", "organizations"]) : z.uuid(),
              ]),
            ),
          )
        : undefined,
      body: options.body
        ? { required: true, content: json(options.body) }
        : undefined,
      query: options.query,
      headers: options.idempotent
        ? z.object({ "Idempotency-Key": makeIdempotencyKey() })
        : undefined,
    },
    responses: {
      ...errors,
      ...(options.rateLimited
        ? {
            429: {
              description: "Token counting rate limited",
              content: json(errorResponse),
            },
          }
        : {}),
      ...(options.conflict
        ? {
            409: {
              description: "Admission conflict",
              content: json(options.conflict),
            },
          }
        : {}),
      [code]: {
        description:
          options.description ??
          (code === 202 ? "Durable purge requested" : "Success"),
        content: options.out ? json(options.out) : undefined,
      },
    },
  });
};
const org = "/v1/orgs/{orgId}";
add("get", "/v1/me", "getProfile", 200, { out: profileResponse });
add("get", "/v1/orgs", "listOrganizations", 200, {
  out: z.object({
    items: z.array(
      z.object({ id: z.uuid(), name: z.string(), role: z.string() }),
    ),
  }),
});
add("get", org + "/assets/{assetId}/url", "signOriginalWav", 200, {
  out: z.object({ url: z.url(), expires_at: z.iso.datetime() }),
});
add("get", org + "/credits/balance", "creditBalance", 200, {
  out: balanceResponse,
});
for (const [type, id, schema] of [
  ["projects", "projectId", projectResponse],
  ["assets", "assetId", assetResponse],
  ["jobs", "jobId", jobResponse],
] as const) {
  const page = z.object({
    items: z.array(schema),
    next_cursor: z.uuid().nullable(),
  });
  add("get", org + "/" + type, "list_" + type, 200, {
    out: page,
    query: listQuery,
  });
  add("get", org + "/" + type + "/{" + id + "}", "get_" + type, 200, {
    out: schema,
  });
  if (type !== "jobs") {
    add("get", org + "/recycle-bin/" + type, "listTrashed_" + type, 200, {
      out: page,
      query: listQuery,
    });
    add("delete", org + "/" + type + "/{" + id + "}", "trash_" + type, 204);
    add(
      "post",
      org + "/" + type + "/{" + id + "}/restore",
      "restore_" + type,
      204,
    );
    add("post", org + "/" + type + "/{" + id + "}/purge", "purge_" + type, 202);
  }
}
add("post", org + "/projects", "createProject", 201, {
  body: projectName,
  out: projectResponse,
});
add("patch", org + "/projects/{projectId}", "renameProject", 200, {
  body: projectName,
  out: projectResponse,
});
add("patch", org + "/assets/{assetId}", "renameAsset", 200, {
  body: assetTitle,
  out: assetResponse,
});
add("post", org + "/projects/{projectId}/archive", "archiveProject", 204);
add("post", org + "/projects/{projectId}/unarchive", "unarchiveProject", 204);
add("get", "/v1/admin/orgs", "listAdminOrganizations", 200, {
  query: makeAdminDirectoryQuery(),
  out: adminDirectoryResponse,
});
add("get", "/v1/admin/overview", "getAdminOverview", 200, {
  out: adminOverviewResponse,
});
add("patch", "/v1/admin/accounts/{kind}/{id}", "updateAccountState", 204, {
  body: adminAccount,
});
add("post", org + "/estimates", "estimateGeneration", 200, {
  body: z.union([
    estimateRequest,
    dialogueRequest,
    voiceDesignRequest,
    audioRequest("sfx"),
    audioRequest("bgm"),
  ]),
  rateLimited: true,
  out: z.union([
    estimateResponse,
    voiceDesignEstimateResponse,
    audioEstimateResponse,
  ]),
});
add("post", org + "/jobs", "admitGeneration", 202, {
  body: z.union([
    admissionRequest,
    dialogueRequest.extend({ max_authorized_credits: positiveDecimal }),
    voiceDesignAdmissionRequest,
    audioAdmissionRequest("sfx"),
    audioAdmissionRequest("bgm"),
  ]),
  out: z.union([
    admissionResponse,
    voiceDesignAdmissionResponse,
    audioAdmissionResponse,
  ]),
  rateLimited: true,
  idempotent: true,
  description: "Durable admission or authorized replay",
  conflict: errorResponse.extend({
    error: errorResponse.shape.error.extend({
      estimate: z
        .union([
          estimateResponse,
          voiceDesignEstimateResponse,
          audioEstimateResponse,
        ])
        .optional(),
    }),
  }),
});
add("post", "/v1/admin/orgs/{orgId}/credits/grants", "grantCredits", 200, {
  body: creditGrantRequest,
  out: creditGrantResponse,
  idempotent: true,
  description: "Audited credit grant or authorized replay",
});
// Voices, catalog and admin voice routes (services/voice-design/routes.ts).
add("get", org + "/catalog", "getCatalog", 200, { out: catalogResponse });
add("get", org + "/voices", "listVoices", 200, {
  out: voiceListResponse,
  query: makeVoiceListQuery(),
});
add("get", org + "/voices/{voiceId}", "getVoice", 200, { out: voiceResponse });
add("get", org + "/voices/{voiceId}/preview-url", "signVoicePreview", 200, {
  out: previewUrlResponse,
});
add("patch", org + "/voices/{voiceId}", "renameVoice", 200, {
  body: voiceRenameRequest,
  out: voiceResponse,
});
add("post", org + "/voices/{voiceId}/pick", "pickVoice", 200, {
  out: pickResponse,
});
for (const action of ["trash", "restore", "keep"] as const)
  add("post", org + "/voices/{voiceId}/" + action, action + "Voice", 200, {
    out: voiceResponse,
  });
add("get", "/v1/admin/voices", "listGlobalVoices", 200, {
  out: adminVoiceListResponse,
  query: makeAdminVoiceListQuery(),
});
add("post", "/v1/admin/voices/{voiceId}/rename", "renameGlobalVoice", 200, {
  body: voiceRenameRequest,
  out: voiceResponse,
});
for (const action of ["trash", "restore", "keep", "purge"] as const)
  add(
    "post",
    "/v1/admin/voices/{voiceId}/" + action,
    action + "GlobalVoice",
    200,
    { out: voiceResponse },
  );
const document = new OpenApiGeneratorV31(registry.definitions).generateDocument(
  {
    openapi: "3.1.0",
    info: { title: "Film Assets API", version: "0.1.0" },
  },
);
await writeFile(
  new URL("../../docs/openapi.yaml", import.meta.url),
  stringify(document),
);
