import express, { type ErrorRequestHandler } from "express";
import { randomUUID } from "node:crypto";
import { healthResponse } from "./health.js";
import { ZodError } from "zod";
import { phase2, type Phase2Dependencies } from "./phase2/api.js";
import { ApiError } from "./common/api-error.js";
import { activeJobLimitMessage } from "./modules/jobs/admission.js";

export function createApp(
  log: (entry: object) => void = (entry) => console.log(JSON.stringify(entry)),
  phase2Dependencies?: Phase2Dependencies,
) {
  const app = express();
  app.disable("x-powered-by");
  app.use((_req, res, next) => {
    const requestId = randomUUID();
    res.locals.requestId = requestId;
    res.setHeader("X-Request-Id", requestId);
    res.on("finish", () =>
      log({ request_id: requestId, status: res.statusCode }),
    );
    next();
  });
  // 16 KB bodies, except estimates and jobs: a Music prompt may be 10 000
  // characters, 40 000 bytes of UTF-8 or 120 000 as \u-escaped JSON.
  const json = express.json({ limit: "16kb" });
  const largeJson = express.json({ limit: "128kb" });
  const largeBody = /^\/v1\/orgs\/[^/]+\/(estimates|jobs)\/?$/;
  app.use((req, res, next) =>
    (req.method === "POST" && largeBody.test(req.path) ? largeJson : json)(
      req,
      res,
      next,
    ),
  );
  app.get("/", (_req, res) => res.send("Hello World!"));
  app.get("/health", (_req, res) => res.json(healthResponse));
  app.options("/v1/*preflight", (_req, res) => res.status(204).end());
  if (phase2Dependencies) app.use("/v1", phase2(phase2Dependencies));
  app.use((_req, res) =>
    res.status(404).json({
      error: {
        code: "NOT_FOUND",
        message: "Resource not found",
        request_id: res.locals.requestId,
      },
    }),
  );
  const onError: ErrorRequestHandler = (err, _req, res, _next) => {
    if (
      err instanceof ApiError ||
      err instanceof ZodError ||
      err.constraint === "projects_active_name_uq" ||
      err.constraint === "jobs_active_per_org_limit"
    ) {
      const safe =
        err instanceof ApiError
          ? err
          : err instanceof ZodError
            ? new ApiError(400, "INVALID_REQUEST", "Invalid request")
            : err.constraint === "jobs_active_per_org_limit"
              ? // The jobs trigger of migration 0023 (at most 3 active jobs).
                new ApiError(409, "ACTIVE_JOB_LIMIT", activeJobLimitMessage)
              : new ApiError(
                  409,
                  "PROJECT_NAME_TAKEN",
                  "An active project has that name",
                );
      res.status(safe.status).json({
        error: {
          ...safe.details,
          code: safe.code,
          message: safe.message,
          request_id: res.locals.requestId,
        },
      });
      return;
    }
    const status = err.status === 413 ? 413 : err.status === 400 ? 400 : 500;
    res.status(status).json({
      error: {
        code: status === 500 ? "INTERNAL_ERROR" : "INVALID_REQUEST",
        message: status === 500 ? "Internal server error" : "Invalid request",
        request_id: res.locals.requestId,
      },
    });
  };
  app.use(onError);
  return app;
}
