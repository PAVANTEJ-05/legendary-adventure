/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unused-vars -- test fakes and spec-shaped fixtures */
/**
 * Spec Function 14 (API Startup), cases new or changed at commit f780e6b.
 * Every case imports api.handler.ts (or runtime-settings.ts) fresh, with
 * SSM, SQS, pg and node:fs/promises faked (see api-preview.helpers.ts).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  E_AWS,
  E_DEV,
  E_LOCAL,
  loadHandler,
  makePreviewFakes,
  namedError,
  unmockAll,
} from "../helpers/api-preview.helpers.js";
import {
  DB_URL,
  EST_BODY,
  JOB,
  KEY_FILE,
  KEY_HEX,
  ORG,
  USER,
} from "../helpers/startup.helpers.js";

beforeEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
afterEach(() => {
  unmockAll();
  vi.unstubAllEnvs();
});

const EST = {
  method: "POST",
  path: `/v1/orgs/${ORG}/estimates`,
  body: EST_BODY,
} as const;
const ME = { method: "GET", path: "/v1/me" } as const;
const DB_NAME = "/film-assets/prod/secrets/database-url";

const connectionString = (options: unknown) =>
  String((options as { connectionString?: string })?.connectionString ?? "");
const databaseOf = (url: string) => {
  try {
    return {
      db: new URL(url).pathname.replace(/^\//, ""),
      user: new URL(url).username,
    };
  } catch {
    return { db: "", user: "" };
  }
};
const keyringCalls = (fakes: ReturnType<typeof makePreviewFakes>) =>
  fakes.ssmCalls.filter((c) =>
    String(c.input?.Name ?? "").endsWith("secrets/job-digest/keyring"),
  );
const begins = (fakes: ReturnType<typeof makePreviewFakes>) =>
  fakes.statements.filter((s) => /^\s*begin\b/i.test(s.text));
const quiet = () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
};
/** The key bytes of KEYRING, hex-decoded or as written. */
const isKeyOfKeyring = (key: unknown) =>
  Buffer.isBuffer(key) &&
  (key.toString("hex") === KEY_HEX || key.toString("utf8") === KEY_HEX);

describe("API Startup (f780e6b)", () => {
  it("SU-25 LOCAL_PHASE2=true inside Lambda still reads the address from SSM", async () => {
    quiet();
    const h = await loadHandler({ ...E_AWS, LOCAL_PHASE2: "true" });

    const res = await h.call(ME);

    expect(res.status).toBe(200);
    expect(h.fakes.ssmCalls.map((c) => c.input)).toEqual([
      expect.objectContaining({ Name: DB_NAME }),
    ]);
    expect(h.fakes.Pool).toHaveBeenCalledTimes(1);
    expect(connectionString(h.fakes.Pool.mock.calls[0][0])).toBe(DB_URL);
    for (const [options] of h.fakes.Pool.mock.calls)
      expect(databaseOf(connectionString(options)).db).not.toBe("film_local");
  });

  it("SU-32 in prod the admission loader gives nothing, so Estimate answers 503", async () => {
    quiet();
    const h = await loadHandler(E_AWS);

    const res = await h.call(EST);

    expect(res.status).toBe(503);
    expect(res.body).toEqual({
      error: {
        code: "UNAVAILABLE",
        message: "Estimation is unavailable",
        request_id: res.headers["x-request-id"],
      },
    });
    expect(h.fakes.fileReads()).toEqual([]);
    expect(keyringCalls(h.fakes)).toEqual([]);
    expect(begins(h.fakes)).toEqual([]);
  });

  it("SU-41 a missing or malformed key file on the local stack makes Estimate answer 503", async () => {
    quiet();
    const missing = makePreviewFakes();
    const malformed = makePreviewFakes();
    const answers = [];
    for (const [fakes, content] of [
      [
        missing,
        Object.assign(
          new Error("ENOENT: no such file, open '/local-job-digests.json'"),
          { code: "ENOENT" },
        ),
      ],
      [malformed, '{"current":1,"keys":{"1":"abc"}}'],
    ] as const) {
      const defaultRead = fakes.readFile.getMockImplementation()!;
      fakes.readFile.mockImplementation(
        async (path: unknown, ...rest: unknown[]) => {
          if (String(path) === KEY_FILE) {
            if (content instanceof Error) throw content;
            return content;
          }
          return defaultRead(path, ...rest);
        },
      );
      const h = await loadHandler(E_LOCAL, { fakes });

      answers.push({ res: await h.call(EST), fakes });
    }

    for (const { res, fakes } of answers) {
      expect(res.status).toBe(503);
      expect(res.body.error).toEqual({
        code: "UNAVAILABLE",
        message: "Estimation is unavailable",
        request_id: res.headers["x-request-id"],
      });
      expect(begins(fakes)).toEqual([]);
      const text = JSON.stringify(res.body);
      expect(text).not.toContain("ENOENT");
      expect(text).not.toContain("local-job-digests");
    }
  });

  it("SU-62 deployedDevPreview is true with all of its conditions", async () => {
    vi.resetModules();
    const { deployedDevPreview } = await import(
      "../../../src/integrations/aws/runtime-settings.js"
    );

    const result = deployedDevPreview({
      AWS_LAMBDA_FUNCTION_NAME: "film-assets-dev-api",
      APP_ENV: "dev",
      SSM_PARAMETER_PREFIX: "/film-assets/dev",
      PHASE4_DEV_PREVIEW: "true",
    });

    expect(result).toBe(true);
  });

  it("SU-63 deployedDevPreview is false when any condition is missing", async () => {
    vi.resetModules();
    const { deployedDevPreview } = await import(
      "../../../src/integrations/aws/runtime-settings.js"
    );
    const full: Record<string, string> = {
      AWS_LAMBDA_FUNCTION_NAME: "film-assets-dev-api",
      APP_ENV: "dev",
      SSM_PARAMETER_PREFIX: "/film-assets/dev",
      PHASE4_DEV_PREVIEW: "true",
    };
    const drop = (key: string) => {
      const { [key]: _gone, ...rest } = full;
      return rest;
    };
    const variants: Record<string, Record<string, string>> = {
      "no AWS_LAMBDA_FUNCTION_NAME": drop("AWS_LAMBDA_FUNCTION_NAME"),
      "APP_ENV prod": { ...full, APP_ENV: "prod" },
      "prefix prod": { ...full, SSM_PARAMETER_PREFIX: "/film-assets/prod" },
      "PHASE4_DEV_PREVIEW false": { ...full, PHASE4_DEV_PREVIEW: "false" },
      "no PHASE4_DEV_PREVIEW": drop("PHASE4_DEV_PREVIEW"),
      "LOCAL_PHASE2 added": { ...full, LOCAL_PHASE2: "true" },
    };

    const results = Object.entries(variants).map(([name, env]) => [
      name,
      deployedDevPreview(env),
    ]);

    for (const [name, result] of results)
      expect(result, String(name)).toBe(false);
  });

  it("SU-65 in the dev preview the admission loader reads the keyring from SSM", async () => {
    const h = await loadHandler(E_DEV);

    const settings: any = await h.deps().admission!();

    expect(h.fakes.ssmCalls.map((c) => c.input)).toEqual([
      expect.objectContaining({
        Name: "/film-assets/dev/secrets/job-digest/keyring",
        WithDecryption: true,
      }),
    ]);
    expect(h.fakes.fileReads()).toEqual([]);
    expect(settings).toBeTruthy();
    expect(settings.digests.current).toBe(1);
    expect(isKeyOfKeyring(settings.digests.keys.get(1))).toBe(true);
    expect(settings.settings).toMatchObject({
      JOB_DISPATCH_DEADLINE_MINUTES: 30,
      MAX_RECONCILING_JOBS_PER_ORG: 2,
    });
  });

  it("SU-66 the dev-preview keyring is read again on every call, with one SSM client", async () => {
    const h = await loadHandler(E_DEV);
    const admission = h.deps().admission!;

    await admission();
    await admission();

    expect(keyringCalls(h.fakes)).toHaveLength(2);
    expect(h.fakes.SSMClient).toHaveBeenCalledTimes(1);
  });

  it("SU-67 a keyring missing from SSM makes Estimate answer 503", async () => {
    quiet();
    const fakes = makePreviewFakes();
    const byName = fakes.ssmAnswer;
    fakes.ssmAnswer = (name) =>
      name.endsWith("secrets/job-digest/keyring")
        ? namedError("ParameterNotFound", `Parameter ${name} not found`)
        : byName(name);
    const h = await loadHandler(E_DEV, { fakes });

    const res = await h.call(EST);

    expect(res.status).toBe(503);
    expect(res.body.error).toEqual({
      code: "UNAVAILABLE",
      message: "Estimation is unavailable",
      request_id: res.headers["x-request-id"],
    });
    expect(begins(h.fakes)).toEqual([]);
    expect(JSON.stringify(res.body)).not.toContain("/film-assets/");
  });

  it("SU-68 a malformed keyring in SSM gives nothing", async () => {
    quiet();
    const results = [];
    for (const value of ["not-json", '{"current":1,"keys":{"1":"ab"}}']) {
      const fakes = makePreviewFakes();
      const byName = fakes.ssmAnswer;
      fakes.ssmAnswer = (name) =>
        name.endsWith("secrets/job-digest/keyring")
          ? { Parameter: { Value: value } }
          : byName(name);
      const h = await loadHandler(E_DEV, { fakes });

      results.push([value, await h.deps().admission!()] as const);
    }

    for (const [value, result] of results)
      expect(result ?? undefined, value).toBeUndefined();
  });

  it("SU-70 each SSM read is one attempt with a time limit", async () => {
    quiet();
    const prod = await loadHandler(E_AWS);
    await prod.call(ME);
    const dev = await loadHandler(E_DEV);

    await dev.deps().admission!();

    for (const fakes of [prod.fakes, dev.fakes]) {
      expect(fakes.SSMClient).toHaveBeenCalled();
      for (const [options] of fakes.SSMClient.mock.calls)
        expect(options).toMatchObject({ maxAttempts: 1 });
      expect(fakes.ssmCalls.length).toBeGreaterThan(0);
      for (const call of fakes.ssmCalls) {
        expect(call.options?.abortSignal).toBeInstanceOf(AbortSignal);
        expect(call.abortedAtCall).toBe(false);
      }
    }
  });

  it("SU-71 an SSM read that is too slow gives 503, is not kept, and the next request tries again", async () => {
    quiet();
    const fakes = makePreviewFakes();
    const byName = fakes.ssmAnswer;
    let first = true;
    fakes.ssmAnswer = (name) => {
      if (first) {
        first = false;
        return namedError(
          "TimeoutError",
          "The operation was aborted due to timeout",
        );
      }
      return byName(name);
    };
    const h = await loadHandler(E_AWS, { fakes });

    const slow = await h.call(ME);
    const poolsAfterSlow = h.fakes.Pool.mock.calls.length;
    const retry = await h.call(ME);

    expect(slow.status).toBe(503);
    expect(slow.body.error).toEqual({
      code: "UNAVAILABLE",
      message: "Database unavailable",
      request_id: slow.headers["x-request-id"],
    });
    expect(poolsAfterSlow).toBe(0);
    expect(retry.status).toBe(200);
    expect(retry.body).toEqual({
      id: USER,
      org_id: ORG,
      is_admin: expect.any(Boolean),
    });
    expect(h.fakes.ssmCalls).toHaveLength(2);
    expect(h.fakes.Pool).toHaveBeenCalledTimes(1);
    expect(h.fakes.SSMClient).toHaveBeenCalledTimes(1);
  });

  it("SU-75 deployedPool reads the address and makes the pool", async () => {
    const h = await loadHandler(E_DEV);
    const { deployedPool } = await import(
      "../../../src/integrations/aws/runtime-settings.js"
    );

    const made = await deployedPool();

    expect(h.fakes.ssmCalls.map((c) => c.input)).toEqual([
      expect.objectContaining({
        Name: "/film-assets/dev/secrets/database-url",
        WithDecryption: true,
      }),
    ]);
    expect(h.fakes.Pool).toHaveBeenCalledTimes(1);
    expect(h.fakes.Pool.mock.calls[0][0]).toMatchObject({
      connectionString: DB_URL,
      max: 4,
      connectionTimeoutMillis: 3000,
      statement_timeout: 5000,
    });
    expect(made).toBe(h.fakes.pools[0]);
    expect(h.fakes.pools[0].connect).not.toHaveBeenCalled();
    expect(h.fakes.pools[0].query).not.toHaveBeenCalled();
  });

  it("SU-77 in the dev preview the dispatcher always sends, through sendDeployedGeneration", async () => {
    const h = await loadHandler(E_DEV, { mockDispatch: true });
    const queue = await import(
      "../../../src/integrations/aws/local-generation-queue.js"
    );
    const pool = h.fakes.newPool();

    await h.deps().dispatch!(pool as any, ORG, JOB);

    const spy = h.fakes.dispatchAcceptedJob;
    expect(spy).toHaveBeenCalledTimes(1);
    const args = spy.mock.calls[0];
    const carries = (value: unknown) =>
      args.some(
        (a) =>
          a === value ||
          (a !== null &&
            typeof a === "object" &&
            Object.values(a as object).includes(value)),
      );
    expect(carries(JOB)).toBe(true);
    expect(carries(60)).toBe(true);
    expect(args).toContain(queue.sendDeployedGeneration);
    expect(h.fakes.SQSClient).not.toHaveBeenCalled();
    expect(
      h.fakes.ssmCalls.filter((c) =>
        String(c.input?.Name ?? "").endsWith("config/live-generation-enabled"),
      ),
    ).toEqual([]);
  });

  it("SU-79 cold start in the dev preview opens nothing", async () => {
    const h = await loadHandler(E_DEV);

    expect(h.mod.handler).toBeTypeOf("function");
    expect(h.fakes.ssmSend).not.toHaveBeenCalled();
    expect(h.fakes.Pool).not.toHaveBeenCalled();
    expect(h.fakes.SQSClient).not.toHaveBeenCalled();
    expect(h.fakes.fileReads()).toEqual([]);
  });
});
