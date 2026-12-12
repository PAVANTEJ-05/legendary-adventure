/* eslint-disable @typescript-eslint/no-explicit-any -- test fakes and spec-shaped fixtures */
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  apiEvent,
  lambdaContext,
  parseResponse,
  type EventOptions,
} from "../helpers/apigw.js";
import {
  CLAIMS,
  DB_URL,
  E_AWS,
  E_LOCAL,
  JOB,
  JOB2,
  KEY_HEX,
  ORG,
  QUEUE_URL,
  USER,
  makeStartupFakes,
  setStartupEnv,
  type StartupFakes,
} from "../helpers/startup.helpers.js";

// Reset spies and stubbed env before each test (the unit-test package ran
// with restoreMocks and unstubEnvs switched on).
beforeEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

/*
 * Function 14: Startup (API Lambda).
 * Every case resets the module registry, sets its own environment, registers the
 * fakes with vi.doMock and imports a fresh api.handler.ts. The handler does not
 * export openDatabase, localAdmission, sendGeneration or the dispatch option, so
 * they are taken from the options object handed to createApp (recorded by the
 * createApp spy, which calls the real createApp).
 */

const MOCKED = [
  "@aws-sdk/client-ssm",
  "@aws-sdk/client-sqs",
  "pg",
  "node:fs/promises",
  "../../../src/app.js",
  "../../../src/modules/jobs/dispatch.js",
];

type Loaded = {
  fakes: StartupFakes;
  createApp: ReturnType<typeof vi.fn>;
  handler: (...args: any[]) => Promise<any>;
  call: (options: EventOptions) => Promise<ReturnType<typeof parseResponse>>;
  options: any;
};

async function load(
  env: Record<string, string | undefined>,
  { spyDispatch = false, fakes = makeStartupFakes() } = {},
): Promise<Loaded> {
  setStartupEnv(env);
  vi.resetModules();
  vi.doMock("@aws-sdk/client-ssm", async (importOriginal) => ({
    ...(await importOriginal<object>()),
    SSMClient: fakes.SSMClient,
  }));
  vi.doMock("@aws-sdk/client-sqs", async (importOriginal) => ({
    ...(await importOriginal<object>()),
    SQSClient: fakes.SQSClient,
  }));
  vi.doMock("pg", () => ({ default: { Pool: fakes.Pool }, Pool: fakes.Pool }));
  vi.doMock("node:fs/promises", async (importOriginal) => {
    const real = await importOriginal<any>();
    return {
      ...real,
      default: { ...real.default, readFile: fakes.readFile },
      readFile: fakes.readFile,
    };
  });
  const createApp = vi.fn();
  vi.doMock("../../../src/app.js", async (importOriginal) => {
    const real = await importOriginal<typeof import("../../../src/app.js")>();
    createApp.mockImplementation(real.createApp as any);
    return { ...real, createApp };
  });
  if (spyDispatch)
    vi.doMock(
      "../../../src/modules/jobs/dispatch.js",
      async (importOriginal) => ({
        ...(await importOriginal<object>()),
        dispatchAcceptedJob: fakes.dispatchAcceptedJob,
      }),
    );
  const mod: any = await import("../../../src/handlers/api.handler.js");
  const call = async (options: EventOptions) =>
    parseResponse(await mod.handler(apiEvent(options), lambdaContext));
  return {
    fakes,
    createApp,
    handler: mod.handler,
    call,
    options: createApp.mock.calls.at(-1)?.[1],
  };
}

const me = { path: "/v1/me", claims: CLAIMS };

/** Spec error body: { "error": { "code", "message", "request_id" } }, request_id = X-Request-Id. */
const errorBody = (
  res: { headers: Record<string, string> },
  code: string,
  message: string,
) => ({
  error: { code, message, request_id: res.headers["x-request-id"] },
});

/** "Resolves" in the spec: settles without rejecting; the value is not specified. */
const settle = (p: Promise<unknown>) =>
  p.then(
    () => "resolved",
    () => "rejected",
  );

/** True when any argument, or any value nested inside one, satisfies the test. */
function carries(args: unknown[], test: (v: unknown) => boolean): boolean {
  const seen = new Set<unknown>();
  const walk = (v: unknown): boolean => {
    if (test(v)) return true;
    if (!v || typeof v !== "object" || seen.has(v)) return false;
    seen.add(v);
    return Object.values(v as object).some(walk);
  };
  return args.some(walk);
}

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const name of MOCKED) vi.doUnmock(name);
  vi.resetModules();
});

// ---------------------------------------------------------------- cold start

test("SU-01 cold start in AWS fetches and opens nothing", async () => {
  // Arrange
  const fakes = makeStartupFakes();

  // Act
  const loading = load(E_AWS, { fakes });

  // Assert
  await expect(loading).resolves.toBeDefined();
  expect(fakes.ssmSend).not.toHaveBeenCalled();
  expect(fakes.Pool).not.toHaveBeenCalled();
  expect(fakes.SQSClient).not.toHaveBeenCalled();
  expect(fakes.readFile).not.toHaveBeenCalled();
});

test("SU-02 cold start on the local stack with dispatch on opens nothing either", async () => {
  // Arrange
  const fakes = makeStartupFakes();

  // Act
  const loading = load(
    { ...E_LOCAL, LOCAL_DISPATCH_ENABLED: "true" },
    { fakes },
  );

  // Assert
  await expect(loading).resolves.toBeDefined();
  expect(fakes.ssmSend).not.toHaveBeenCalled();
  expect(fakes.Pool).not.toHaveBeenCalled();
  expect(fakes.SQSClient).not.toHaveBeenCalled();
  expect(fakes.sqsCommands("GetQueueUrlCommand")).toHaveLength(0);
  expect(fakes.readFile).not.toHaveBeenCalled();
});

test("SU-03 the app is built once per Lambda copy", async () => {
  // Arrange
  const fakes = makeStartupFakes();

  // Act
  const { createApp, call } = await load(E_AWS, { fakes });
  const callsAfterImport = createApp.mock.calls.length;
  const answers = [
    await call({ path: "/health", claims: CLAIMS }),
    await call(me),
    await call(me),
  ];

  // Assert
  expect(callsAfterImport).toBe(1);
  expect(createApp).toHaveBeenCalledTimes(1);
  expect(answers.map((a) => a.status)).toEqual([200, 200, 200]);
});

// ---------------------------------------------------------- Cognito settings

test("SU-05 missing Cognito issuer or client does not stop the Lambda", async () => {
  for (const missing of ["COGNITO_ISSUER", "COGNITO_CLIENT_ID"]) {
    // Arrange
    const fakes = makeStartupFakes();
    const env = { ...E_AWS, [missing]: undefined };

    // Act
    const loaded = await load(env, { fakes });
    const health = await loaded.call({ path: "/health", claims: CLAIMS });
    const res = await loaded.call(me);

    // Assert
    expect(health.status, missing).toBe(200);
    expect(health.body, missing).toEqual({ status: "ok" });
    expect(res.status, missing).toBe(401);
    expect(res.body, missing).toEqual(
      errorBody(res, "UNAUTHENTICATED", "Valid access token required"),
    );
    expect(fakes.ssmSend, missing).not.toHaveBeenCalled();
    expect(fakes.Pool, missing).not.toHaveBeenCalled();
  }
});

test("SU-06 the API scope setting replaces its default film-assets/access", async () => {
  // Arrange
  const other = makeStartupFakes();
  const baseline = makeStartupFakes();

  // Act
  const withSetting = await (
    await load(
      { ...E_AWS, COGNITO_API_SCOPE: "film-assets/other" },
      { fakes: other },
    )
  ).call(me);
  const withDefault = await (await load(E_AWS, { fakes: baseline })).call(me);

  // Assert
  expect(withSetting.status).toBe(403);
  expect(withSetting.body).toEqual(
    errorBody(withSetting, "FORBIDDEN", "Access denied"),
  );
  expect(other.ssmSend).not.toHaveBeenCalled();
  expect(withDefault.status).toBe(200);
});

// ------------------------------------------------------- lazy database open

test("SU-10 GET /health never opens the database", async () => {
  // Arrange
  const fakes = makeStartupFakes();
  fakes.ssmSend.mockRejectedValue(new Error("boom-secret"));
  const { call } = await load(E_AWS, { fakes });

  // Act
  const res = await call({ path: "/health", claims: CLAIMS });

  // Assert
  expect(res.status).toBe(200);
  expect(res.body).toEqual({ status: "ok" });
  expect(fakes.ssmSend).not.toHaveBeenCalled();
  expect(fakes.Pool).not.toHaveBeenCalled();
});

test("SU-11 a /v1 request that fails the token checks opens nothing", async () => {
  // Arrange
  const fakes = makeStartupFakes();
  const { call } = await load(E_AWS, { fakes });

  // Act
  const first = await call({ path: "/v1/me", claims: null });
  const ssmAfterFirst = fakes.ssmSend.mock.calls.length;
  const poolsAfterFirst = fakes.Pool.mock.calls.length;
  const second = await call(me);

  // Assert
  expect(first.status).toBe(401);
  expect(first.body).toEqual(
    errorBody(first, "UNAUTHENTICATED", "Valid access token required"),
  );
  expect(ssmAfterFirst).toBe(0);
  expect(poolsAfterFirst).toBe(0);
  expect(second.status).toBe(200);
  expect(fakes.ssmSend).toHaveBeenCalledTimes(1);
});

test("SU-12 the first /v1 request reads the address from SSM, decrypted (worked example)", async () => {
  // Arrange
  const fakes = makeStartupFakes();
  const { call } = await load(E_AWS, { fakes });

  // Act
  const res = await call(me);

  // Assert
  expect(res.status).toBe(200);
  expect(res.body).toEqual({ id: USER, org_id: ORG, is_admin: false });
  expect(fakes.ssmSend).toHaveBeenCalledTimes(1);
  expect(fakes.ssmSend.mock.calls[0][0].constructor.name).toBe(
    "GetParameterCommand",
  );
  expect(fakes.ssmInputs()).toEqual([
    { Name: "/film-assets/prod/secrets/database-url", WithDecryption: true },
  ]);
  expect(fakes.Pool).toHaveBeenCalledTimes(1);
  expect(fakes.Pool.mock.calls[0][0]).toMatchObject({
    connectionString: DB_URL,
  });
  const lookups = fakes.statements.filter(
    (s) =>
      /\busers\b/i.test(s.text) && !/memberships|platform_admins/i.test(s.text),
  );
  expect(lookups).toHaveLength(1);
  expect(lookups[0].on).toBe(fakes.pools[0]);
});

test("SU-13 the dev prefix is the other allowed value", async () => {
  // Arrange
  const fakes = makeStartupFakes();
  const { call } = await load(
    { ...E_AWS, SSM_PARAMETER_PREFIX: "/film-assets/dev" },
    { fakes },
  );

  // Act
  const res = await call(me);

  // Assert
  expect(res.status).toBe(200);
  expect(fakes.ssmSend).toHaveBeenCalledTimes(1);
  expect(fakes.ssmInputs()[0]).toMatchObject({
    Name: "/film-assets/dev/secrets/database-url",
  });
});

test("SU-14 later requests reuse the pool and do not call SSM again", async () => {
  // Arrange
  const fakes = makeStartupFakes();
  const { call } = await load(E_AWS, { fakes });

  // Act
  const answers = [await call(me), await call(me), await call(me)];

  // Assert
  expect(answers.map((a) => a.status)).toEqual([200, 200, 200]);
  expect(fakes.ssmSend).toHaveBeenCalledTimes(1);
  expect(fakes.Pool).toHaveBeenCalledTimes(1);
  const lookups = fakes.statements.filter(
    (s) =>
      /\busers\b/i.test(s.text) && !/memberships|platform_admins/i.test(s.text),
  );
  expect(lookups).toHaveLength(3);
  for (const lookup of lookups) expect(lookup.on).toBe(fakes.pools[0]);
});

test("SU-15 a prefix that is not exactly one of the two values gives 503", async () => {
  for (const prefix of [
    undefined,
    "/film-assets/staging",
    "/film-assets/prod/",
    "/film-assets/PROD",
    "film-assets/prod",
  ]) {
    // Arrange
    const fakes = makeStartupFakes();
    const { call } = await load(
      { ...E_AWS, SSM_PARAMETER_PREFIX: prefix },
      { fakes },
    );

    // Act
    const res = await call(me);

    // Assert
    const label = String(prefix);
    expect(res.status, label).toBe(503);
    expect(res.body, label).toEqual(
      errorBody(res, "UNAVAILABLE", "Database unavailable"),
    );
    expect(fakes.Pool, label).not.toHaveBeenCalled();
    expect(fakes.statements, label).toHaveLength(0);
  }
});

test("SU-17 a missing parameter gives 503, is not kept, and the next request tries again", async () => {
  // Arrange
  const fakes = makeStartupFakes();
  const notFound = Object.assign(new Error("boom-secret"), {
    name: "ParameterNotFound",
  });
  fakes.ssmSend.mockRejectedValueOnce(notFound);
  const { call } = await load(E_AWS, { fakes });

  // Act
  const first = await call(me);
  const poolsAfterFirst = fakes.Pool.mock.calls.length;
  const second = await call(me);

  // Assert
  expect(first.status).toBe(503);
  expect(first.body).toEqual(
    errorBody(first, "UNAVAILABLE", "Database unavailable"),
  );
  expect(first.headers["x-request-id"]).toBeTruthy();
  const raw = JSON.stringify(first.body);
  expect(raw).not.toContain("boom-secret");
  expect(raw).not.toContain("/film-assets/");
  expect(poolsAfterFirst).toBe(0);
  expect(second.status).toBe(200);
  expect(fakes.ssmSend).toHaveBeenCalledTimes(2);
  expect(fakes.Pool).toHaveBeenCalledTimes(1);
});

test("SU-23 on the local stack the fixed address is used and SSM is not", async () => {
  // Arrange
  const fakes = makeStartupFakes();
  const { call } = await load(
    { ...E_LOCAL, SSM_PARAMETER_PREFIX: "/film-assets/staging" },
    { fakes },
  );

  // Act
  const res = await call(me);

  // Assert
  expect(res.status).toBe(200);
  expect(fakes.ssmSend).not.toHaveBeenCalled();
  expect(fakes.Pool).toHaveBeenCalledTimes(1);
  const address = new URL(
    (fakes.Pool.mock.calls[0][0] as any).connectionString,
  );
  expect(address.pathname).toBe("/film_local");
  expect(address.username).toBe("film_runtime");
  // Spec: "(report the host and port)". Reported, not asserted.
  console.info(
    `[SU-23] local address host ${address.hostname}, port ${address.port}`,
  );
});

// ------------------------------------------------------ pool and transaction

test("SU-27 createPool uses the documented limits and does not connect", async () => {
  // Arrange
  const fakes = makeStartupFakes();
  vi.resetModules();
  vi.doMock("pg", () => ({ default: { Pool: fakes.Pool }, Pool: fakes.Pool }));
  const { createPool } = await import("../../../src/database/client.js");

  // Act
  const pool = createPool(DB_URL);

  // Assert
  expect(fakes.Pool).toHaveBeenCalledTimes(1);
  expect(fakes.Pool.mock.calls[0][0]).toMatchObject({
    connectionString: DB_URL,
    max: 4,
    connectionTimeoutMillis: 3000,
    statement_timeout: 5000,
  });
  expect(pool).toBe(fakes.pools[0]);
  expect(fakes.pools[0].connect).not.toHaveBeenCalled();
  expect(fakes.pools[0].query).not.toHaveBeenCalled();
});

test("SU-28 transaction commits when the callback succeeds", async () => {
  // Arrange
  const fakes = makeStartupFakes();
  const pool = fakes.newPool();
  vi.resetModules();
  vi.doMock("pg", () => ({ default: { Pool: fakes.Pool }, Pool: fakes.Pool }));
  const { transaction } = await import("../../../src/database/client.js");

  // Act
  const result = await transaction(pool as any, async (client: any) => {
    await client.query("select 1");
    return "done";
  });

  // Assert
  expect(result).toBe("done");
  expect(pool.connect).toHaveBeenCalledTimes(1);
  const client = pool.clients[0];
  const onClient = fakes.statements
    .filter((s) => s.on === client)
    .map((s) => s.text.trim().toUpperCase());
  expect(onClient).toEqual(["BEGIN", "SELECT 1", "COMMIT"]);
  expect(onClient).not.toContain("ROLLBACK");
});

test("SU-29 transaction rolls back and passes the error on", async () => {
  // Arrange
  const fakes = makeStartupFakes();
  const pool = fakes.newPool();
  const boom = new Error("boom");
  vi.resetModules();
  vi.doMock("pg", () => ({ default: { Pool: fakes.Pool }, Pool: fakes.Pool }));
  const { transaction } = await import("../../../src/database/client.js");

  // Act
  const running = transaction(pool as any, async (client: any) => {
    await client.query("select 1");
    throw boom;
  });

  // Assert
  await expect(running).rejects.toBe(boom);
  const client = pool.clients[0];
  const onClient = fakes.statements
    .filter((s) => s.on === client)
    .map((s) => s.text.trim().toUpperCase());
  expect(onClient).toEqual(["BEGIN", "SELECT 1", "ROLLBACK"]);
  expect(onClient).not.toContain("COMMIT");
});

// ---------------------------------------------------------- admission loader

test("SU-34 inside Lambda the loader gives nothing even with LOCAL_PHASE2=true", async () => {
  // Arrange
  const fakes = makeStartupFakes();
  const { options } = await load(
    { ...E_LOCAL, AWS_LAMBDA_FUNCTION_NAME: "film-assets-dev-api" },
    { fakes },
  );

  // Act
  const settings = await options.admission();

  // Assert
  expect(settings == null).toBe(true);
  expect(fakes.keyFileReads()).toBe(0);
});

test("SU-35 outside Lambda the loader gives nothing unless LOCAL_PHASE2 is true", async () => {
  for (const localPhase2 of [undefined, "false"]) {
    // Arrange
    const fakes = makeStartupFakes();
    const { options } = await load(
      { ...E_LOCAL, LOCAL_PHASE2: localPhase2 },
      { fakes },
    );

    // Act
    const settings = await options.admission();

    // Assert
    expect(settings == null, String(localPhase2)).toBe(true);
    expect(fakes.keyFileReads(), String(localPhase2)).toBe(0);
  }
});

test("SU-36 on the local stack the loader reads the key file and uses the defaults", async () => {
  // Arrange
  const fakes = makeStartupFakes();
  const { options } = await load(E_LOCAL, { fakes });

  // Act
  const config = await options.admission();

  // Assert
  expect(fakes.keyFileReads()).toBe(1);
  expect(config.digests.current).toBe(1);
  expect([...config.digests.keys.keys()]).toEqual([1]);
  expect(Buffer.from(config.digests.keys.get(1)).toString("hex")).toBe(KEY_HEX);
  expect(config.settings).toEqual({
    JOB_DISPATCH_DEADLINE_MINUTES: 30,
    MAX_RECONCILING_JOBS_PER_ORG: 2,
  });
});

test("SU-37 on the local stack the two settings come from the environment", async () => {
  // Arrange
  const fakes = makeStartupFakes();
  const { options } = await load(
    {
      ...E_LOCAL,
      JOB_DISPATCH_DEADLINE_MINUTES: "45",
      MAX_RECONCILING_JOBS_PER_ORG: "3",
    },
    { fakes },
  );

  // Act
  const config = await options.admission();

  // Assert
  expect(fakes.keyFileReads()).toBe(1);
  expect(config.settings).toEqual({
    JOB_DISPATCH_DEADLINE_MINUTES: 45,
    MAX_RECONCILING_JOBS_PER_ORG: 3,
  });
});

// ------------------------------------------------ dispatch switch and sender

test("SU-42 with all three switches on, a submitted job goes to the dispatcher", async () => {
  // Arrange
  const fakes = makeStartupFakes();
  const { options } = await load(
    { ...E_LOCAL, LOCAL_DISPATCH_ENABLED: "true" },
    { fakes, spyDispatch: true },
  );
  const pool = fakes.newPool();

  // Act
  await options.dispatch(pool, ORG, JOB);

  // Assert
  expect(fakes.dispatchAcceptedJob).toHaveBeenCalledTimes(1);
  const args = fakes.dispatchAcceptedJob.mock.calls[0];
  expect(carries(args, (v) => v === JOB)).toBe(true);
  expect(carries(args, (v) => v === 60)).toBe(true);
  expect(args.some((v) => typeof v === "function")).toBe(true);
  expect(fakes.SQSClient).not.toHaveBeenCalled();
});

test("SU-43 local dispatch is off by default", async () => {
  for (const enabled of [undefined, "false"]) {
    // Arrange
    const fakes = makeStartupFakes();
    const { options } = await load(
      { ...E_LOCAL, LOCAL_DISPATCH_ENABLED: enabled },
      { fakes, spyDispatch: true },
    );
    const pool = fakes.newPool();

    // Act
    const dispatching = options.dispatch(pool, ORG, JOB);

    // Assert
    await expect(settle(dispatching), String(enabled)).resolves.toBe(
      "resolved",
    );
    expect(fakes.dispatchAcceptedJob, String(enabled)).not.toHaveBeenCalled();
    expect(fakes.SQSClient, String(enabled)).not.toHaveBeenCalled();
    expect(fakes.statements, String(enabled)).toHaveLength(0);
  }
});

test("SU-44 inside Lambda the dispatcher returns at once", async () => {
  // Arrange
  const fakes = makeStartupFakes();
  const { options } = await load(
    {
      ...E_LOCAL,
      LOCAL_DISPATCH_ENABLED: "true",
      AWS_LAMBDA_FUNCTION_NAME: "film-assets-dev-api",
    },
    { fakes, spyDispatch: true },
  );
  const pool = fakes.newPool();

  // Act
  const dispatching = options.dispatch(pool, ORG, JOB);

  // Assert
  await expect(settle(dispatching)).resolves.toBe("resolved");
  expect(fakes.dispatchAcceptedJob).not.toHaveBeenCalled();
  expect(fakes.SQSClient).not.toHaveBeenCalled();
  expect(fakes.statements).toHaveLength(0);
});

test("SU-45 without LOCAL_PHASE2 the dispatcher does nothing", async () => {
  // Arrange
  const fakes = makeStartupFakes();
  const { options } = await load(
    { ...E_LOCAL, LOCAL_PHASE2: undefined, LOCAL_DISPATCH_ENABLED: "true" },
    { fakes, spyDispatch: true },
  );
  const pool = fakes.newPool();

  // Act
  const dispatching = options.dispatch(pool, ORG, JOB);

  // Assert
  await expect(settle(dispatching)).resolves.toBe("resolved");
  expect(fakes.dispatchAcceptedJob).not.toHaveBeenCalled();
  expect(fakes.SQSClient).not.toHaveBeenCalled();
  expect(fakes.statements).toHaveLength(0);
});

test("SU-51 the queue client and queue address are made on the first send and kept", async () => {
  // Arrange
  const fakes = makeStartupFakes();
  const { options } = await load(
    { ...E_LOCAL, LOCAL_DISPATCH_ENABLED: "true" },
    { fakes, spyDispatch: true },
  );
  await options.dispatch(fakes.newPool(), ORG, JOB);
  const send = (fakes.dispatchAcceptedJob.mock.calls[0] as unknown[]).find(
    (v) => typeof v === "function",
  ) as (jobId: string) => Promise<void>;
  const clientsBeforeSend = fakes.SQSClient.mock.calls.length;

  // Act
  await send(JOB);
  await send(JOB2);

  // Assert
  expect(clientsBeforeSend).toBe(0);
  expect(fakes.SQSClient).toHaveBeenCalledTimes(1);
  expect(fakes.SQSClient.mock.invocationCallOrder[0]).toBeLessThan(
    fakes.sqsSend.mock.invocationCallOrder[0],
  );
  expect(fakes.sqsCommands("GetQueueUrlCommand")).toEqual([
    { QueueName: "film-local-generation" },
  ]);
  const sends = fakes.sqsCommands("SendMessageCommand");
  expect(sends).toHaveLength(2);
  for (const message of sends) expect(message.QueueUrl).toBe(QUEUE_URL);
});

// ------------------------------------------------- development server settings

test("SU-55 readConfig accepts the development settings", async () => {
  // Arrange
  vi.resetModules();
  const { readConfig } = await import("../../../src/config/env.js");

  // Act
  const config = readConfig({
    PORT: "3000",
    PROVIDER_MODE: "mock",
    LIVE_GENERATION_ENABLED: "false",
  });

  // Assert
  expect(config.PORT).toBe(3000);
});

test("SU-56 readConfig refuses a provider mode other than mock", async () => {
  // Arrange
  vi.resetModules();
  const { readConfig } = await import("../../../src/config/env.js");

  // Act
  const reading = () =>
    readConfig({
      PORT: "3000",
      PROVIDER_MODE: "live",
      LIVE_GENERATION_ENABLED: "false",
    });

  // Assert
  expect(reading).toThrow(/^Invalid configuration: /);
});

test("SU-57 readConfig refuses live generation", async () => {
  // Arrange
  vi.resetModules();
  const { readConfig } = await import("../../../src/config/env.js");

  // Act
  const reading = () =>
    readConfig({
      PORT: "3000",
      PROVIDER_MODE: "mock",
      LIVE_GENERATION_ENABLED: "true",
    });

  // Assert
  expect(reading).toThrow(/^Invalid configuration: /);
});
