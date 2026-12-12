/* eslint-disable @typescript-eslint/no-explicit-any -- test fakes and spec-shaped fixtures */
import { vi } from "vitest";

/**
 * Fakes for Function 14 (API Startup). Each call of makeStartupFakes() gives a
 * fresh, independent set of spies; register them with vi.doMock in the test.
 */

export const USER = "10000000-0000-4000-8000-000000000002";
export const ORG = "20000000-0000-4000-8000-000000000002";
export const JOB = "80000000-0000-4000-8000-000000000001";
export const JOB2 = "80000000-0000-4000-8000-000000000002";
export const DB_URL = "postgres://film_app:test-pass@db.example.test:5432/film";
export const QUEUE_URL =
  "https://emulator:9297/000000000000/film-local-generation";
export const KEY_HEX = "ab".repeat(32);
/** Smallest key file localAdmission accepts: one key, marked current. */
export const KEYRING = { current: 1, keys: { "1": KEY_HEX } };
export const KEY_FILE = "/local-job-digests.json";

export const CLAIMS = {
  sub: "local-owner",
  token_use: "access",
  client_id: "film-local",
  scope: "film-assets/access",
  iss: "http://127.0.0.1:5001",
  exp: 1796817900,
};

export const EST_BODY = {
  service: "tts",
  model: "mock-tts-v1",
  input: { text: "Welcome to the Demo Reel.", voice_id: "mock-narrator" },
};

/** Every variable any Startup case names; all are removed before a case sets its own. */
export const STARTUP_VARS = [
  "SSM_PARAMETER_PREFIX",
  "COGNITO_ISSUER",
  "COGNITO_CLIENT_ID",
  "COGNITO_API_SCOPE",
  "S3_BUCKET_NAME",
  "AWS_LAMBDA_FUNCTION_NAME",
  "LOCAL_PHASE2",
  "LOCAL_DISPATCH_ENABLED",
  "DISPATCH_COOLDOWN_SECONDS",
  "DISPATCH_MAINTENANCE_BATCH",
  "JOB_DISPATCH_DEADLINE_MINUTES",
  "MAX_RECONCILING_JOBS_PER_ORG",
  "PORT",
  "PROVIDER_MODE",
  "LIVE_GENERATION_ENABLED",
] as const;

export const E_AWS: Record<string, string> = {
  SSM_PARAMETER_PREFIX: "/film-assets/prod",
  COGNITO_ISSUER: "http://127.0.0.1:5001",
  COGNITO_CLIENT_ID: "film-local",
  S3_BUCKET_NAME: "film-test-assets",
  AWS_LAMBDA_FUNCTION_NAME: "film-assets-prod-api",
};

export const E_LOCAL: Record<string, string> = {
  LOCAL_PHASE2: "true",
  COGNITO_ISSUER: "http://127.0.0.1:5001",
  COGNITO_CLIENT_ID: "film-local",
};

/** Removes every Startup variable, then sets the given ones (undefined = leave unset). */
export function setStartupEnv(env: Record<string, string | undefined>) {
  for (const key of STARTUP_VARS)
    vi.stubEnv(key, undefined as unknown as string);
  for (const [key, value] of Object.entries(env))
    vi.stubEnv(key, value as unknown as string);
}

export type Statement = {
  text: string;
  params: unknown[] | undefined;
  /** The pool instance or the client the statement ran on. */
  on: object;
  via: "pool" | "client";
};

export function makeStartupFakes() {
  const statements: Statement[] = [];

  const answer = (text: string) => {
    // /me's is_admin check: not a platform admin.
    if (/platform_admins/i.test(text)) return [];
    if (/memberships/i.test(text))
      return [{ org_id: ORG, user_id: USER, role: "OWNER", is_active: true }];
    if (/^\s*select/i.test(text) && /\busers\b/i.test(text))
      return [{ id: USER, org_id: ORG, is_active: true }];
    return [];
  };
  const run = (
    on: object,
    via: Statement["via"],
    text: string,
    params?: unknown[],
  ) => {
    statements.push({ text, params, on, via });
    const rows = answer(text);
    return Promise.resolve({ rows, rowCount: rows.length });
  };

  /** A fake pg Pool; making one never connects. */
  class FakePgPool {
    options: unknown;
    clients: object[] = [];
    query = vi.fn((text: string, params?: unknown[]) =>
      run(this, "pool", text, params),
    );
    connect = vi.fn(async () => {
      const client: any = {};
      client.query = vi.fn((text: string, params?: unknown[]) =>
        run(client, "client", text, params),
      );
      client.release = vi.fn();
      this.clients.push(client);
      return client;
    });
    end = vi.fn(async () => {});
    constructor(options: unknown) {
      this.options = options;
    }
  }

  const pools: FakePgPool[] = [];
  /** Stand-in for pg.Pool: a constructor spy that records its options. */
  const Pool = vi.fn(function (options: unknown) {
    const pool = new FakePgPool(options);
    pools.push(pool);
    return pool;
  });
  /** A fake pool made directly (not through the constructor spy). */
  const newPool = () => new FakePgPool({ connectionString: DB_URL });

  // SSM
  const ssmSend = vi.fn(
    async (_command: any): Promise<any> => ({
      Parameter: { Value: DB_URL },
    }),
  );
  const ssmInputs = () => ssmSend.mock.calls.map(([command]) => command.input);
  const SSMClient = vi.fn(function (_config: unknown) {
    return { send: ssmSend, destroy: vi.fn() };
  });

  // SQS
  const sqsSend = vi.fn(async (command: any): Promise<any> => {
    if (command?.constructor?.name === "GetQueueUrlCommand")
      return { QueueUrl: QUEUE_URL };
    if (command?.constructor?.name === "SendMessageCommand")
      return { MessageId: "m-1" };
    return {};
  });
  const sqsCommands = (name: string) =>
    sqsSend.mock.calls
      .filter(([command]) => command?.constructor?.name === name)
      .map(([command]) => command.input);
  const SQSClient = vi.fn(function (_config: unknown) {
    return { send: sqsSend, destroy: vi.fn() };
  });

  // Files
  const readFile = vi.fn(
    async (path: unknown, _encoding?: unknown): Promise<any> => {
      const name = String(path);
      if (name === KEY_FILE) return JSON.stringify(KEYRING);
      if (name.endsWith("/emulator_credentials"))
        return "[default]\naws_access_key_id = test-access-key\naws_secret_access_key = test-secret-key\n";
      if (name.endsWith("/ca.pem")) return Buffer.from("test-certificate");
      throw Object.assign(new Error("ENOENT: " + name), { code: "ENOENT" });
    },
  );
  const keyFileReads = () =>
    readFile.mock.calls.filter(([path]) => String(path) === KEY_FILE).length;

  // Dispatcher
  const dispatchAcceptedJob = vi.fn(
    async (..._args: unknown[]) => "sent" as const,
  );

  return {
    statements,
    pools,
    Pool,
    newPool,
    ssmSend,
    ssmInputs,
    SSMClient,
    sqsSend,
    sqsCommands,
    SQSClient,
    readFile,
    keyFileReads,
    dispatchAcceptedJob,
  };
}

export type StartupFakes = ReturnType<typeof makeStartupFakes>;
