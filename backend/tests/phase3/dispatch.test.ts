import { readFile } from "node:fs/promises";
import { get } from "node:https";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import {
  CreateQueueCommand,
  DeleteMessageCommand,
  DeleteQueueCommand,
  GetQueueAttributesCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
  type SQSClient,
} from "@aws-sdk/client-sqs";
import {
  CreateBucketCommand,
  DeleteBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import type { Pool } from "pg";
import request from "supertest";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { disposablePool } from "../../scripts/local-target.js";
import { createApp } from "../../src/app.js";
import { createPool } from "../../src/database/client.js";
import {
  generationSender,
  localEmulatorConnection,
  localSqs,
} from "../../src/integrations/aws/local-generation-queue.js";
import {
  dispatchAcceptedJob,
  repairAcceptedJobs,
  type SendGeneration,
} from "../../src/modules/jobs/dispatch.js";

import {
  mockExecutionSettings,
  mockProvider,
  processMockGeneration,
  recoverMockExecutions,
  type MockProvider,
} from "../../src/modules/jobs/mock-execution.js";

import { pollLocalQueue } from "../../local/queue-poll.mts";
import { grantLocalRuntime } from "../../scripts/local-runtime-grants.js";
import { enableLocalGemini } from "../../scripts/local-gemini-pricing.js";
import { geminiTts } from "../../src/integrations/gemini/tts.js";

import { s3OutputStore } from "../../src/integrations/aws/local-output-store.js";
import {
  processMockOutput,
  type OutputStore,
} from "../../src/modules/jobs/mock-output.js";
import { mockWav } from "../../src/modules/audio/mock-wav.js";
import { maxNativeWavBytes } from "../../src/modules/audio/native-wav.js";

import {
  checkWorkspaceInvariants,
  cleanJobStorage,
  purgeWorkspaceStorage,
  type PurgeStore,
} from "../../src/modules/jobs/verified-purge.js";

import {
  inspectStorageInventory,
  type InventoryStore,
} from "../../src/modules/jobs/storage-inventory.js";

const database = "dispatch_test_" + randomBytes(8).toString("hex");
const queueName = "dispatch-test-" + randomUUID();
const issuer = "http://127.0.0.1:5001";
const scope = "film-assets/access";
const month = "date_trunc('month', now() AT TIME ZONE 'UTC')::date";
const pricing = {
  schema_version: 1,
  voices: ["mock-narrator"],
  max_input_bytes: 4096,
  max_output_ms: 120_000,
  input_credits_per_thousand: "3",
  input_micro_usd_per_thousand: "7",
  fixed_fee_credits: "0",
  fixed_fee_micro_usd: "2",
  reservation_buffer_bps: 2_500,
};

let marker: Pool;
let db: Pool;
let runtime: Pool;
let queueArn: string;
let s3: S3Client;
let outputStore: OutputStore & InventoryStore;
let bucket: string | undefined;
let sqs: SQSClient;
let queueUrl: string | undefined;
let createdDatabase = false;
let admin: ReturnType<typeof appFor>;

function appFor(sub: string, send?: SendGeneration) {
  return request(
    createApp(() => {}, {
      pool: runtime,
      signWav: async (key) =>
        getSignedUrl(s3, new GetObjectCommand({ Bucket: bucket, Key: key }), {
          expiresIn: 60,
        }),
      issuer,
      clientId: "film-local",
      scope,
      currentClaims: () => ({
        iss: issuer,
        sub,
        client_id: "film-local",
        token_use: "access",
        scope,
      }),
      admission: async () => ({
        settings: {
          JOB_DISPATCH_DEADLINE_MINUTES: 30,
          MAX_RECONCILING_JOBS_PER_ORG: 2,
        },
        digests: { current: 1, keys: new Map([[1, Buffer.alloc(32, 3)]]) },
      }),
      dispatch:
        send &&
        (async (pool, org_id, job_id) => {
          const outcome = await dispatchAcceptedJob(
            pool,
            { org_id, job_id },
            send,
            60,
          );
          if (outcome === "deferred")
            throw new Error("Generation send deferred");
        }),
    }),
  );
}

beforeAll(async () => {
  marker = await disposablePool();
  expect(
    (await marker.query("SHOW server_version_num")).rows[0].server_version_num,
  ).toBe("170007");
  await marker.query(`CREATE DATABASE "${database}" TEMPLATE template0`);
  createdDatabase = true;
  db = createPool(
    "postgres://film_local:film_local@127.0.0.1:55433/" + database,
  );
  await migrate(drizzle(db), {
    migrationsFolder: fileURLToPath(new URL("../../drizzle/", import.meta.url)),
  });
  await db.query(
    "INSERT INTO provider_controls(provider,enabled) VALUES ('mock',true)",
  );
  const rule = (
    await db.query(
      `INSERT INTO pricing_rules(service,provider,model,billing_unit,enabled)
     VALUES ('tts','mock','mock-dispatch','PER_OUTPUT_MINUTE',true) RETURNING id`,
    )
  ).rows[0].id;
  await db.query(
    `INSERT INTO pricing_rule_ledger(pricing_rule_id,version,credits_per_unit,
        output_ms_per_input_token,provider_cost_micro_usd_per_unit,estimation_policy)
      VALUES ($1,1,60,20,300,$2)`,
    [rule, pricing],
  );
  await db.query(
    `INSERT INTO platform_budgets(month,limit_micro_usd) VALUES (${month},5000000)`,
  );
  await grantLocalRuntime(db);
  runtime = createPool(
    "postgres://film_runtime:film_runtime@127.0.0.1:55433/" + database,
  );
  admin = appFor("dispatch-admin");
  const profile = await admin.get("/v1/me").expect(200);
  await db.query("INSERT INTO platform_admins(user_id) VALUES ($1)", [
    profile.body.id,
  ]);
  sqs = await localSqs(
    "host",
    fileURLToPath(new URL("../../../.phase1b/emulator-home/", import.meta.url)),
  );
  queueUrl = (
    await sqs.send(
      new CreateQueueCommand({
        QueueName: queueName,
        Attributes: { VisibilityTimeout: "0" },
      }),
    )
  ).QueueUrl;
  expect(queueUrl).toMatch(/^https:\/\/127\.0\.0\.1:9297\//);
  const attributes = await sqs.send(
    new GetQueueAttributesCommand({
      QueueUrl: queueUrl,
      AttributeNames: ["QueueArn"],
    }),
  );
  queueArn = attributes.Attributes?.QueueArn ?? "";
  expect(queueArn).toContain(queueName);
  s3 = new S3Client({
    ...(await localEmulatorConnection(
      "host",
      fileURLToPath(
        new URL("../../../.phase1b/emulator-home/", import.meta.url),
      ),
    )),
    forcePathStyle: true,
  });
  const outputBucket = "wav-test-" + randomUUID();
  await s3.send(
    new CreateBucketCommand({
      Bucket: outputBucket,
      CreateBucketConfiguration: { LocationConstraint: "ap-southeast-2" },
    }),
  );
  bucket = outputBucket;
  outputStore = s3OutputStore(s3, outputBucket);
}, 15_000);

afterAll(async () => {
  try {
    if (queueUrl)
      await sqs.send(new DeleteQueueCommand({ QueueUrl: queueUrl }));
    if (bucket) {
      const listing = await s3.send(
        new ListObjectsV2Command({ Bucket: bucket }),
      );
      for (const entry of listing.Contents ?? [])
        await s3.send(
          new DeleteObjectCommand({ Bucket: bucket, Key: entry.Key }),
        );
      await s3.send(new DeleteBucketCommand({ Bucket: bucket }));
    }
  } finally {
    sqs?.destroy();
    s3?.destroy();
    await runtime?.end();
    await db?.end();
    try {
      if (createdDatabase) await marker.query(`DROP DATABASE "${database}"`);
    } finally {
      await marker?.end();
    }
  }
});

const send = generationSender(async () => sqs, queueName);
const payload = {
  service: "tts",
  model: "mock-dispatch",
  input: { text: "Dispatch fixture", voice_id: "mock-narrator" },
  max_authorized_credits: "3",
};

async function fixture(sendForRequest?: SendGeneration) {
  const app = appFor(randomUUID(), sendForRequest);
  const org = (await app.get("/v1/me").expect(200)).body.org_id as string;
  await admin
    .post("/v1/admin/orgs/" + org + "/credits/grants")
    .set("Idempotency-Key", "fund")
    .send({ credits: "10", reason: "Dispatch fixture" })
    .expect(200);
  const submit = (
    body: typeof payload & { project_id?: string } = payload,
    key = "dispatch-job",
  ) =>
    app
      .post("/v1/orgs/" + org + "/jobs")
      .set("Idempotency-Key", key)
      .send(body)
      .expect(202);
  return { app, org, submit };
}

async function state(job: string) {
  return (
    await db.query(
      `SELECT j.status,j.last_dispatch_at,j.dispatch_retry_after,r.status AS hold,
            a.available::text,a.reserved::text
       FROM jobs j JOIN credit_reservations r ON r.job_id=j.id
       JOIN credit_accounts a ON a.org_id=j.org_id WHERE j.id=$1`,
      [job],
    )
  ).rows[0];
}

async function receive(job: string) {
  const { Messages } = await sqs.send(
    new ReceiveMessageCommand({
      QueueUrl: queueUrl,
      WaitTimeSeconds: 1,
      MaxNumberOfMessages: 1,
    }),
  );
  expect(Messages).toHaveLength(1);
  const [message] = Messages!;
  expect(JSON.parse(message.Body!)).toEqual({ schema_version: 1, job_id: job });
  await sqs.send(
    new DeleteMessageCommand({
      QueueUrl: queueUrl,
      ReceiptHandle: message.ReceiptHandle,
    }),
  );
}

async function elapsedCooldown(job: string) {
  await db.query(
    "UPDATE jobs SET dispatch_retry_after=now()-interval '1 second' WHERE id=$1",
    [job],
  );
}

test("sends after commit and leaves matching replays without side effects", async () => {
  const initial = vi.fn<SendGeneration>(async (job) => {
    expect(await state(job)).toMatchObject({
      status: "ACCEPTED",
      last_dispatch_at: null,
      hold: "RESERVED",
      available: "7",
      reserved: "3",
    });
    await send(job);
    await receive(job);
  });
  const account = await fixture(initial);
  const first = (await account.submit()).body;
  expect((await state(first.job_id)).last_dispatch_at).toBeInstanceOf(Date);
  expect((await account.submit()).body).toEqual(first);
  expect(initial).toHaveBeenCalledTimes(1);
});

test("failed send retains 202 and overlapping repairs deliver once per cooldown", async () => {
  const down = vi
    .fn<SendGeneration>()
    .mockRejectedValue(new Error("Injected transport failure"));
  const account = await fixture(down);
  const { job_id } = (await account.submit()).body;
  expect(await state(job_id)).toMatchObject({
    last_dispatch_at: null,
    hold: "RESERVED",
  });
  expect(await repairAcceptedJobs(db, send, 60, 5)).toMatchObject({ sent: 0 });
  await elapsedCooldown(job_id);
  expect(await repairAcceptedJobs(db, undefined, 60, 5)).toMatchObject({
    sent: 0,
  });
  await db.query(
    "UPDATE provider_controls SET enabled=false WHERE provider='mock'",
  );
  try {
    expect(await repairAcceptedJobs(db, send, 60, 5)).toMatchObject({
      sent: 0,
    });
  } finally {
    await db.query(
      "UPDATE provider_controls SET enabled=true WHERE provider='mock'",
    );
  }
  const attempts = await Promise.all(
    Array.from({ length: 4 }, () => repairAcceptedJobs(db, send, 60, 5)),
  );
  expect(attempts.reduce((count, run) => count + run.sent, 0)).toBe(1);
  await receive(job_id);
  expect((await state(job_id)).last_dispatch_at).toBeInstanceOf(Date);
  expect(down).toHaveBeenCalledTimes(1);
});

test("a sent message with unrecorded success can be delivered again and a stale acknowledgment is fenced", async () => {
  const account = await fixture(async (job) => {
    await send(job);
    throw new Error("Injected loss of the send result");
  });
  const { job_id } = (await account.submit()).body;
  await receive(job_id);
  const { ticket } = (
    await db.query(
      "SELECT dispatch_retry_after::text AS ticket FROM jobs WHERE id=$1",
      [job_id],
    )
  ).rows[0];
  expect((await state(job_id)).last_dispatch_at).toBeNull();
  await elapsedCooldown(job_id);
  expect(await repairAcceptedJobs(db, send, 60, 5)).toMatchObject({ sent: 1 });
  await receive(job_id);
  expect(
    (
      await db.query("SELECT record_mock_dispatch($1,$2,$3,60) AS recorded", [
        account.org,
        job_id,
        ticket,
      ])
    ).rows[0].recorded,
  ).toBe(false);
});

test("a release write failure rolls back and concurrent paused sweeps refund once", async () => {
  const account = await fixture();
  const { job_id } = (await account.submit()).body;
  await db.query(
    "UPDATE jobs SET dispatch_deadline=now()-interval '1 second' WHERE id=$1",
    [job_id],
  );
  await db.query(`
    CREATE FUNCTION reject_release() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'Injected release failure'; END; $$;
    CREATE TRIGGER inject_release_error BEFORE INSERT ON credit_ledger
      FOR EACH ROW WHEN (NEW.kind='RELEASE') EXECUTE FUNCTION reject_release();
  `);
  try {
    await expect(repairAcceptedJobs(db, undefined, 60, 5)).rejects.toThrow(
      "Dispatch maintenance database operation failed",
    );
    expect(await state(job_id)).toMatchObject({
      status: "ACCEPTED",
      hold: "RESERVED",
      available: "7",
      reserved: "3",
    });
  } finally {
    await db.query("DROP TRIGGER inject_release_error ON credit_ledger");
  }

  const runs = await Promise.all(
    Array.from({ length: 4 }, () => repairAcceptedJobs(db, undefined, 60, 5)),
  );
  expect(runs.reduce((count, run) => count + run.expired, 0)).toBe(1);
  expect(await state(job_id)).toMatchObject({
    status: "FAILED",
    hold: "RELEASED",
    available: "10",
    reserved: "0",
  });
  expect(
    (
      await db.query(
        "SELECT kind,reason_code FROM credit_ledger WHERE job_id=$1 ORDER BY id",
        [job_id],
      )
    ).rows,
  ).toEqual([
    { kind: "RESERVE", reason_code: null },
    { kind: "RELEASE", reason_code: "DISPATCH_DEADLINE_EXCEEDED" },
  ]);
  expect((await account.submit()).body).toMatchObject({
    job_id,
    status: "FAILED",
    settlement_status: "RELEASED",
  });
});

const execution = mockExecutionSettings({});
async function budget() {
  return (
    await db.query(
      `SELECT committed_micro_usd::text,reserved_micro_usd::text FROM platform_budgets WHERE month=${month}`,
    )
  ).rows[0] as { committed_micro_usd: string; reserved_micro_usd: string };
}
async function executionState(job: string) {
  return (
    await db.query(
      `SELECT j.status,j.execution_token,j.lease_expires_at,j.resolution_deadline,
      j.internal_error_code,a.id AS attempt_id,a.phase,a.cost_status,a.actual_cost_micro_usd::text,
      a.exposure_micro_usd::text,a.budget_month::text,a.usage
     FROM jobs j LEFT JOIN job_attempts a ON a.id=j.current_attempt_id WHERE j.id=$1`,
      [job],
    )
  ).rows[0];
}
async function admitForWorker(sendDuringAdmission?: SendGeneration) {
  const account = await fixture(sendDuringAdmission);
  return (await account.submit()).body.job_id as string;
}
async function recover(job: string) {
  return (
    await db.query("SELECT recover_mock_execution($1,15) AS disposition", [job])
  ).rows[0].disposition;
}
async function claim(job: string) {
  return (
    await db.query<{ attempt_id: string; token: string }>(
      "SELECT * FROM claim_mock_execution($1,180)",
      [job],
    )
  ).rows[0];
}
async function start(job: string, owner: Awaited<ReturnType<typeof claim>>) {
  return (
    await db.query("SELECT begin_mock_submission($1,$2,$3) AS snapshot", [
      job,
      owner.attempt_id,
      owner.token,
    ])
  ).rows[0].snapshot;
}

test("an early delivery and its duplicates claim once and record confirmed cost independently of credits", async () => {
  const provider = vi.fn<MockProvider>(async (snapshot) => {
    const row = await executionState(jobId);
    expect(row).toMatchObject({
      status: "PROCESSING",
      phase: "SUBMITTING",
      cost_status: "EXPOSED",
    });
    expect((await budget()).reserved_micro_usd).toBe(row.exposure_micro_usd);
    return mockProvider(snapshot);
  });
  let jobId = "";
  const delivery = async (job: string) => {
    jobId = job;
    await send(job);
    await receive(job);
    const outcomes = await Promise.all(
      Array.from({ length: 5 }, () =>
        processMockGeneration(runtime, job, provider, execution),
      ),
    );
    expect(outcomes.filter((outcome) => outcome === "recorded")).toHaveLength(
      1,
    );
  };
  await admitForWorker(delivery);
  expect(provider).toHaveBeenCalledTimes(1);
  const confirmed = await executionState(jobId);
  expect(confirmed).toMatchObject({
    status: "RECONCILING",
    phase: "SUCCEEDED",
    cost_status: "CONFIRMED",
    exposure_micro_usd: "0",
    usage: { input_units: "16", output_ms: "320" },
  });
  expect((await budget()).committed_micro_usd).toBe(
    confirmed.actual_cost_micro_usd,
  );
  expect(await state(jobId)).toMatchObject({
    available: "7",
    reserved: "3",
    hold: "RESERVED",
  });
  expect(await recover(jobId)).toBe("skipped");
  await db.query(
    "UPDATE jobs SET resolution_deadline=now()-interval '1 second' WHERE id=$1",
    [jobId],
  );
  expect(await recoverMockExecutions(runtime, 15, 5)).toMatchObject({
    refunded: 1,
  });
  expect(await state(jobId)).toMatchObject({
    status: "FAILED",
    available: "10",
    reserved: "0",
    hold: "RELEASED",
  });
  expect((await budget()).committed_micro_usd).toBe(
    confirmed.actual_cost_micro_usd,
  );
});

test("expired prepared owners cannot submit and repair gives a new attempt and token", async () => {
  const id = await admitForWorker();
  const original = await claim(id);
  expect(await recover(id)).toBe("skipped");
  await db.query(
    "UPDATE jobs SET lease_expires_at=now()-interval '1 second' WHERE id=$1",
    [id],
  );
  expect(await recoverMockExecutions(runtime, 15, 5)).toMatchObject({
    requeued: 1,
  });
  const replacement = await claim(id);
  expect(original.attempt_id).not.toBe(replacement.attempt_id);
  expect(original.token).not.toBe(replacement.token);
  expect(await start(id, original)).toBeNull();
  expect(await start(id, replacement)).not.toBeNull();
  await db.query(
    "SELECT record_mock_outcome($1,$2,$3,'rejected',NULL,NULL,15)",
    [id, replacement.attempt_id, replacement.token],
  );
  expect(await state(id)).toMatchObject({ status: "FAILED", hold: "RELEASED" });
});

test("a crash after submitting preserves original expense exposure through fixed deadline and customer refund", async () => {
  const id = await admitForWorker();
  const owner = await claim(id);
  const before = await budget();
  expect(await start(id, owner)).not.toBeNull();
  const expired = (
    await db.query<{ lease_expires_at: Date }>(
      "UPDATE jobs SET lease_expires_at=now()-interval '1 minute' WHERE id=$1 RETURNING lease_expires_at",
      [id],
    )
  ).rows[0].lease_expires_at;
  const provider = vi.fn(mockProvider);
  expect(await processMockGeneration(runtime, id, provider, execution)).toBe(
    "skipped",
  );
  expect(provider).not.toHaveBeenCalled();
  expect(await recover(id)).toBe("reconciling");
  const unknown = await executionState(id);
  expect(unknown).toMatchObject({
    phase: "UNKNOWN",
    cost_status: "UNKNOWN",
    actual_cost_micro_usd: null,
  });
  expect(unknown.resolution_deadline.getTime() - expired.getTime()).toBe(
    15 * 60 * 1000,
  );
  expect(await recover(id)).toBe("skipped");
  expect((await executionState(id)).resolution_deadline).toEqual(
    unknown.resolution_deadline,
  );
  expect(
    (
      await db.query(
        "SELECT record_mock_outcome($1,$2,$3,'confirmed',1,NULL,15) AS outcome",
        [id, owner.attempt_id, owner.token],
      )
    ).rows[0].outcome,
  ).toBe("stale");
  await db.query(
    "UPDATE jobs SET resolution_deadline=now()-interval '1 second' WHERE id=$1",
    [id],
  );
  const dispositions = await Promise.all([recover(id), recover(id)]);
  expect(dispositions.sort()).toEqual(["refunded", "skipped"]);
  expect(await state(id)).toMatchObject({
    status: "FAILED",
    hold: "RELEASED",
    available: "10",
    reserved: "0",
  });
  expect((await budget()).reserved_micro_usd).toBe(
    (
      BigInt(before.reserved_micro_usd) + BigInt(unknown.exposure_micro_usd)
    ).toString(),
  );
  expect((await executionState(id)).cost_status).toBe("UNKNOWN");
});

test("concurrent jobs share a monthly cap that includes unresolved prior-month exposure", async () => {
  const [first, second] = await Promise.all([
    admitForWorker(),
    admitForWorker(),
  ]);
  const snapshot = (
    await db.query(
      "SELECT billing_details->>'estimated_provider_micro_usd' AS cost FROM jobs WHERE id=$1",
      [first],
    )
  ).rows[0];
  const balance = await budget();
  const pastMonth = `(${month} - interval '1 month')::date`;
  const prior = 30;
  await db.query(
    `INSERT INTO platform_budgets(month,limit_micro_usd,reserved_micro_usd) VALUES (${pastMonth},100,$1)`,
    [prior],
  );
  const limit =
    BigInt(balance.committed_micro_usd) +
    BigInt(balance.reserved_micro_usd) +
    BigInt(prior) +
    BigInt(snapshot.cost);
  await db.query(
    `UPDATE platform_budgets SET limit_micro_usd=$1 WHERE month=${month}`,
    [limit.toString()],
  );
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  const provider = vi.fn<MockProvider>(async () => {
    await barrier;
    return { kind: "rejected" };
  });
  const workers = [first, second].map((id) =>
    processMockGeneration(runtime, id, provider, execution),
  );
  try {
    expect(
      await Promise.race([
        ...workers,
        delay(2000, "all workers waiting", { ref: false }),
      ]),
    ).toBe("submission_skipped");
    expect(provider).toHaveBeenCalledTimes(1);
  } finally {
    release();
    await Promise.all(workers);
    await db.query(
      `UPDATE platform_budgets SET limit_micro_usd=5000000 WHERE month=${month}`,
    );
    await db.query(`DELETE FROM platform_budgets WHERE month=${pastMonth}`);
  }
  expect(await budget()).toEqual(balance);
  const codes = (
    await Promise.all([executionState(first), executionState(second)])
  ).map((row) => row.internal_error_code);
  expect(codes.sort()).toEqual([
    "PROVIDER_BUDGET_UNAVAILABLE",
    "PROVIDER_REJECTED",
  ]);
});

test("credentials and confirmed overage pause future submissions with audit while preserving evidence", async () => {
  const credential = await admitForWorker();
  const blocked = await admitForWorker();
  const failedProvider: MockProvider = async () => ({
    kind: "credential_error",
  });
  expect(
    await processMockGeneration(runtime, credential, failedProvider, execution),
  ).toBe("provider_paused");
  expect(await executionState(credential)).toMatchObject({
    status: "FAILED",
    cost_status: "NOT_BILLABLE",
    actual_cost_micro_usd: "0",
  });
  const provider = vi.fn(mockProvider);
  expect(
    await processMockGeneration(runtime, blocked, provider, execution),
  ).toBe("submission_skipped");
  expect(provider).not.toHaveBeenCalled();
  expect(await executionState(blocked)).toMatchObject({
    status: "FAILED",
    internal_error_code: "PROVIDER_PAUSED",
  });
  try {
    await db.query(
      "UPDATE provider_controls SET enabled=true WHERE provider='mock'",
    );
    const overage = await admitForWorker();
    const before = await budget();
    expect(
      await processMockGeneration(
        db,
        overage,
        async () => ({
          kind: "confirmed",
          actualMicroUsd: "99",
          usage: { input_units: "16", output_ms: "320" },
        }),
        execution,
      ),
    ).toBe("provider_paused");
    expect((await budget()).committed_micro_usd).toBe(
      (BigInt(before.committed_micro_usd) + 99n).toString(),
    );
    expect(await state(overage)).toMatchObject({ hold: "RESERVED" });
    const audit = await db.query(
      "SELECT reason FROM admin_audit WHERE action='PROVIDER_PAUSE' ORDER BY id",
    );
    expect(audit.rows).toEqual([
      { reason: "PROVIDER_CREDENTIAL_ERROR" },
      { reason: "PROVIDER_COST_OVERAGE" },
    ]);
  } finally {
    await db.query(
      "UPDATE provider_controls SET enabled=true WHERE provider='mock'",
    );
  }
});

test("lost outcome persistence keeps SUBMITTING exposure and prevents a second call", async () => {
  const id = await admitForWorker();
  const provider = vi
    .fn<MockProvider>()
    .mockResolvedValue({ kind: "rejected" });
  const before = await budget();
  await db.query(`
    CREATE FUNCTION reject_outcome_release() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'Injected outcome write failure'; END; $$;
    CREATE TRIGGER inject_outcome_error BEFORE INSERT ON credit_ledger
      FOR EACH ROW WHEN (NEW.reason_code='PROVIDER_REJECTED') EXECUTE FUNCTION reject_outcome_release();
  `);
  try {
    await expect(
      processMockGeneration(runtime, id, provider, execution),
    ).rejects.toThrow("Injected outcome write failure");
  } finally {
    await db.query("DROP TRIGGER inject_outcome_error ON credit_ledger");
  }
  const stranded = await executionState(id);
  expect(stranded).toMatchObject({
    status: "PROCESSING",
    phase: "SUBMITTING",
    cost_status: "EXPOSED",
  });
  expect(await state(id)).toMatchObject({ hold: "RESERVED" });
  expect((await budget()).reserved_micro_usd).toBe(
    (
      BigInt(before.reserved_micro_usd) + BigInt(stranded.exposure_micro_usd)
    ).toString(),
  );
  expect(await processMockGeneration(runtime, id, provider, execution)).toBe(
    "skipped",
  );
  expect(provider).toHaveBeenCalledTimes(1);
});

test("polls the real queue through the opted-in Worker as film_runtime and acknowledges only durable dispositions", async () => {
  const bundle = createRequire(import.meta.url)(
    "../../build/lambda/worker/index.cjs",
  ) as Pick<
    typeof import("../../src/handlers/worker.handler.js"),
    "createWorkerHandler"
  >;
  const worker = bundle.createWorkerHandler(() => runtime);
  const queue = { QueueUrl: queueUrl!, arn: queueArn };
  const poll = () => pollLocalQueue(sqs, queue, worker);
  vi.stubEnv("APP_ENV", "dev");
  vi.stubEnv("PROVIDER_MODE", "mock");
  vi.stubEnv("LIVE_GENERATION_ENABLED", "false");
  vi.stubEnv("LOCAL_MOCK_WORKER_ENABLED", "true");
  vi.stubEnv("AWS_LAMBDA_FUNCTION_NAME", undefined);
  vi.stubEnv("SQS_GENERATION_ARN", queueArn);
  try {
    expect(
      (await runtime.query("SELECT current_user")).rows[0].current_user,
    ).toBe("film_runtime");
    const successful = await admitForWorker(send);
    await expect(poll()).resolves.toBe(true);
    expect(await executionState(successful)).toMatchObject({
      status: "RECONCILING",
      cost_status: "CONFIRMED",
    });
    await expect(poll()).resolves.toBe(false);

    const failed = await admitForWorker(send);
    await db.query(`
      CREATE FUNCTION reject_probe_outcome() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Injected Worker outcome failure'; END; $$;
      CREATE TRIGGER inject_worker_failure BEFORE UPDATE ON job_attempts
        FOR EACH ROW WHEN (NEW.cost_status = 'CONFIRMED')
        EXECUTE FUNCTION reject_probe_outcome();
    `);
    try {
      await expect(poll()).rejects.toThrow("Local mock generation failed");
      expect(await executionState(failed)).toMatchObject({
        status: "PROCESSING",
        phase: "SUBMITTING",
        cost_status: "EXPOSED",
      });
    } finally {
      await db.query("DROP TRIGGER inject_worker_failure ON job_attempts");
    }

    // A successful second poll proves the failing Worker did not delete the message.
    await expect(poll()).resolves.toBe(true);
    await expect(poll()).resolves.toBe(false);
    expect(
      (
        await db.query(
          "SELECT count(*)::int AS attempts FROM job_attempts WHERE job_id=$1",
          [failed],
        )
      ).rows[0].attempts,
    ).toBe(1);
    expect(await executionState(failed)).toMatchObject({
      phase: "SUBMITTING",
      cost_status: "EXPOSED",
    });
  } finally {
    vi.unstubAllEnvs();
  }
});

test("records both in-flight provider incidents even after the first pauses admission", async () => {
  const first = await admitForWorker();
  const second = await admitForWorker();
  const firstOwner = await claim(first);
  const secondOwner = await claim(second);
  expect(await start(first, firstOwner)).not.toBeNull();
  expect(await start(second, secondOwner)).not.toBeNull();

  try {
    const credential = await runtime.query(
      "SELECT record_mock_outcome($1,$2,$3,'credential_error',NULL,NULL,15) AS result",
      [first, firstOwner.attempt_id, firstOwner.token],
    );
    const pause = (
      await db.query(
        "SELECT enabled,paused_at,paused_reason FROM provider_controls WHERE provider='mock'",
      )
    ).rows[0];
    const overageParams = [
      second,
      secondOwner.attempt_id,
      secondOwner.token,
      { input_units: "16", output_ms: "320" },
    ];
    const overage = () =>
      runtime.query(
        "SELECT record_mock_outcome($1,$2,$3,'confirmed',99,$4,15) AS result",
        overageParams,
      );
    expect(credential.rows[0].result).toBe("provider_paused");
    expect((await overage()).rows[0].result).toBe("provider_paused");
    expect((await overage()).rows[0].result).toBe("stale");
    expect(
      (
        await db.query(
          "SELECT enabled,paused_at,paused_reason FROM provider_controls WHERE provider='mock'",
        )
      ).rows[0],
    ).toEqual(pause);
    const incidents = await db.query(
      "SELECT reason FROM admin_audit WHERE details->>'attempt_id' IN ($1,$2) ORDER BY id",
      [firstOwner.attempt_id, secondOwner.attempt_id],
    );
    expect(incidents.rows).toEqual([
      { reason: "PROVIDER_CREDENTIAL_ERROR" },
      { reason: "PROVIDER_COST_OVERAGE" },
    ]);
  } finally {
    await db.query(
      "UPDATE provider_controls SET enabled=true WHERE provider='mock'",
    );
  }
});

test("invalid confirmed usage retains exposure, and a thrown mock outcome is recorded as unknown", async () => {
  const id = await admitForWorker();
  const owner = await claim(id);
  expect(await start(id, owner)).not.toBeNull();
  for (const usage of [
    null,
    { input_units: "16", output_ms: "320", creative_text: "fixture" },
    { input_units: "99999", output_ms: "320" },
  ]) {
    await expect(
      runtime.query(
        "SELECT record_mock_outcome($1,$2,$3,'confirmed',4,$4,15)",
        [id, owner.attempt_id, owner.token, usage],
      ),
    ).rejects.toThrow(/mock usage/);
    expect(await executionState(id)).toMatchObject({
      phase: "SUBMITTING",
      cost_status: "EXPOSED",
      actual_cost_micro_usd: null,
    });
  }

  const thrown = await admitForWorker();
  expect(
    await processMockGeneration(
      runtime,
      thrown,
      async () => {
        throw new Error("Injected provider error");
      },
      execution,
    ),
  ).toBe("recorded");
  expect(await executionState(thrown)).toMatchObject({
    status: "RECONCILING",
    phase: "UNKNOWN",
    cost_status: "UNKNOWN",
    actual_cost_micro_usd: null,
  });
});

test("a prepared job that expires while recovery waits on provider control is refunded", async () => {
  const id = await admitForWorker();
  await claim(id);
  const control = await db.connect();
  const worker = await runtime.connect();
  try {
    await control.query("BEGIN");
    await control.query(
      "SELECT 1 FROM provider_controls WHERE provider='mock' FOR UPDATE",
    );
    const { pid } = (await worker.query("SELECT pg_backend_pid() AS pid"))
      .rows[0];
    const { deadline } = (
      await db.query<{ deadline: string }>(
        `UPDATE jobs SET lease_expires_at=clock_timestamp()-interval '1 second',
           dispatch_deadline=clock_timestamp()+interval '2 seconds'
       WHERE id=$1 RETURNING dispatch_deadline::text AS deadline`,
        [id],
      )
    ).rows[0];
    const recovery = worker.query(
      "SELECT recover_mock_execution($1,15) AS disposition",
      [id],
    );
    try {
      await vi.waitFor(async () => {
        const { blocked } = (
          await db.query(
            "SELECT cardinality(pg_blocking_pids($1)) AS blocked",
            [pid],
          )
        ).rows[0];
        expect(blocked).toBeGreaterThan(0);
      });
      await db.query(
        "SELECT pg_sleep_until($1::timestamptz + interval '10 milliseconds')",
        [deadline],
      );
    } finally {
      await control.query("COMMIT");
    }
    expect((await recovery).rows[0].disposition).toBe("refunded");
    expect(await state(id)).toMatchObject({
      status: "FAILED",
      hold: "RELEASED",
    });
  } finally {
    control.release();
    worker.release();
  }
});

test("rechecks archived project and revoked membership before invoking the mock", async () => {
  const account = await fixture();
  const root = "/v1/orgs/" + account.org;
  const project = (
    await account.app
      .post(root + "/projects")
      .send({ name: "Review Worker project" })
      .expect(201)
  ).body.id;
  const archived = (await account.submit({ ...payload, project_id: project }))
    .body.job_id;
  await account.app
    .post(root + "/projects/" + project + "/archive")
    .expect(204);
  const provider = vi.fn(mockProvider);
  expect(
    await processMockGeneration(runtime, archived, provider, execution),
  ).toBe("submission_skipped");
  expect(await executionState(archived)).toMatchObject({
    status: "FAILED",
    internal_error_code: "GENERATION_ACCESS_REVOKED",
  });
  expect(await state(archived)).toMatchObject({
    hold: "RELEASED",
    available: "10",
    reserved: "0",
  });

  const member = await fixture();
  const revoked = (await member.submit()).body.job_id;
  await db.query("UPDATE memberships SET is_active=false WHERE org_id=$1", [
    member.org,
  ]);
  expect(
    await processMockGeneration(runtime, revoked, provider, execution),
  ).toBe("submission_skipped");
  expect(await executionState(revoked)).toMatchObject({
    status: "FAILED",
    internal_error_code: "GENERATION_ACCESS_REVOKED",
  });
  expect(await state(revoked)).toMatchObject({
    hold: "RELEASED",
    available: "10",
    reserved: "0",
  });
  expect(provider).not.toHaveBeenCalled();
});

async function wavAsset(job: string) {
  return (
    await db.query(
      "SELECT id,project_id,s3_key,attempt_id,checksum_sha256,bytes::text,details FROM assets WHERE job_id=$1",
      [job],
    )
  ).rows[0];
}

function bundledWorker(
  artifacts: () => Promise<OutputStore>,
  purgeStore?: () => Promise<InventoryStore>,
  gemini?: (id: string) => MockProvider | undefined,
) {
  const bundle = createRequire(import.meta.url)(
    "../../build/lambda/worker/index.cjs",
  ) as Pick<
    typeof import("../../src/handlers/worker.handler.js"),
    "createWorkerHandler"
  >;
  vi.stubEnv("APP_ENV", "dev");
  vi.stubEnv("PROVIDER_MODE", "mock");
  vi.stubEnv("LIVE_GENERATION_ENABLED", "false");
  vi.stubEnv("LOCAL_MOCK_WORKER_ENABLED", "true");
  vi.stubEnv("AWS_LAMBDA_FUNCTION_NAME", undefined);
  return bundle.createWorkerHandler(
    () => runtime,
    artifacts,
    purgeStore,
    gemini,
  );
}

test("publishes one verified original WAV after SQS and settles the same hold once", async () => {
  const account = await fixture(send);
  const id = (await account.submit()).body.job_id;
  const worker = bundledWorker(async () => outputStore);
  vi.stubEnv("SQS_GENERATION_ARN", queueArn);
  try {
    await expect(
      pollLocalQueue(sqs, { QueueUrl: queueUrl!, arn: queueArn }, worker),
    ).resolves.toBe(true);
    await send(id);
    await expect(
      pollLocalQueue(sqs, { QueueUrl: queueUrl!, arn: queueArn }, worker),
    ).resolves.toBe(true);
    const asset = await wavAsset(id);
    expect(asset).toMatchObject({
      bytes: "5164",
      details: { duration_ms: 320, sample_rate_hz: 8000 },
    });
    expect(await outputStore.read(asset.s3_key, 6_000)).toEqual(mockWav(320));
    // The library names the speech clip's voice from its job's input.
    const listed = await account.app
      .get("/v1/orgs/" + account.org + "/assets")
      .expect(200);
    expect(
      listed.body.items.find((item: { id: string }) => item.id === asset.id),
    ).toMatchObject({
      service: "tts",
      voices: [{ speaker: null, voice_id: "mock-narrator" }],
    });
    // A dialogue clip names one voice per speaker, in speaker order. Stored
    // input is immutable; skip its trigger to give this job a dialogue input.
    const client = await db.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = replica");
      await client.query("UPDATE jobs SET normalized_input=$2 WHERE id=$1", [
        id,
        {
          turns: [{ text: "Hi", speaker: "host" }],
          speakers: [
            { id: "host", voice_id: "Kore" },
            { id: "guest", voice_id: "voice_abc123" },
          ],
        },
      ]);
      await client.query("COMMIT");
    } finally {
      client.release();
    }
    const dialogue = await account.app
      .get("/v1/orgs/" + account.org + "/assets/" + asset.id)
      .expect(200);
    expect(dialogue.body.voices).toEqual([
      { speaker: "host", voice_id: "Kore" },
      { speaker: "guest", voice_id: "voice_abc123" },
    ]);
    const signed = await account.app
      .get("/v1/orgs/" + account.org + "/assets/" + asset.id + "/url")
      .expect(200);
    const url = new URL(signed.body.url);
    expect(url.origin).toBe("https://127.0.0.1:9297");
    const ca = await readFile(
      new URL(
        "../../../.phase1b/emulator-home/.aws/emulator/9297/ca.pem",
        import.meta.url,
      ),
    );
    const response = await new Promise<import("node:http").IncomingMessage>(
      (resolve, reject) => {
        get(url, { ca, headers: { Range: "bytes=0-5163" } }, resolve).once(
          "error",
          reject,
        );
      },
    );
    expect(response.statusCode).toBe(206);
    const chunks: Buffer[] = [];
    for await (const chunk of response) chunks.push(Buffer.from(chunk));
    expect(response.headers["content-range"]).toBe("bytes 0-5163/5164");
    expect(Buffer.concat(chunks)).toEqual(mockWav(320));
    const manifest = await outputStore.read(
      asset.s3_key.replace("original.wav", "manifest.json"),
      4096,
    );
    expect(JSON.parse(manifest!.toString())).toMatchObject({
      schema_version: 1,
      evidence: {
        job_id: id,
        attempt_id: asset.attempt_id,
        pricing_version: 1,
      },
      wav: {
        bytes: 5164,
        sha256: asset.checksum_sha256,
        duration_ms: 320,
        sample_rate_hz: 8000,
      },
    });
    expect(manifest!.toString()).not.toContain(payload.input.text);
    expect(await state(id)).toMatchObject({
      status: "COMPLETED",
      hold: "SETTLED",
      available: "8",
      reserved: "0",
    });
    expect(
      (
        await db.query("SELECT charged_credits::text FROM jobs WHERE id=$1", [
          id,
        ])
      ).rows[0].charged_credits,
    ).toBe("2");
    expect(
      (
        await db.query(
          "SELECT count(*)::int AS entries FROM credit_ledger WHERE job_id=$1 AND kind='SETTLE'",
          [id],
        )
      ).rows[0].entries,
    ).toBe(1);
  } finally {
    vi.unstubAllEnvs();
  }
});

test("recovers an immutable checkpoint after settlement rollback without resubmitting", async () => {
  const id = await admitForWorker();
  const provider = vi.fn(mockProvider);
  await db.query(`
    CREATE FUNCTION reject_wav_settlement() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'Injected WAV settlement failure'; END; $$;
    CREATE TRIGGER reject_wav_asset BEFORE INSERT ON assets FOR EACH ROW
      EXECUTE FUNCTION reject_wav_settlement();
  `);
  try {
    await expect(
      processMockGeneration(
        runtime,
        id,
        provider,
        execution,
        async (job, attempt) => {
          await processMockOutput(
            runtime,
            async () => outputStore,
            job,
            180,
            attempt,
          );
        },
      ),
    ).rejects.toThrow("Injected WAV settlement failure");
    expect(await wavAsset(id)).toBeUndefined();
    expect(await state(id)).toMatchObject({
      status: "RECONCILING",
      hold: "RESERVED",
      available: "7",
      reserved: "3",
    });
  } finally {
    await db.query("DROP TRIGGER reject_wav_asset ON assets");
  }
  const damaged: OutputStore = {
    put: outputStore.put,
    async read(key, limit) {
      const bytes = await outputStore.read(key, limit);
      if (bytes && key.endsWith("original.wav")) bytes[bytes.length - 1] ^= 1;
      return bytes;
    },
  };
  await expect(
    processMockOutput(runtime, async () => damaged, id, 180),
  ).rejects.toThrow("WAV does not match manifest");
  expect(await wavAsset(id)).toBeUndefined();
  const oldLease = (
    await runtime.query("SELECT claim_mock_output($1,NULL,180) AS claim", [id])
  ).rows[0].claim;
  await db.query(
    "UPDATE jobs SET lease_expires_at=now()-interval '1 second' WHERE id=$1",
    [id],
  );
  const freshLease = (
    await runtime.query("SELECT claim_mock_output($1,NULL,180) AS claim", [id])
  ).rows[0].claim;
  expect(freshLease.token).not.toBe(oldLease.token);
  const stale = await runtime.query(
    "SELECT settle_mock_output($1,$2,$3,5164,$4,320) AS settled",
    [id, oldLease.attempt_id, oldLease.token, "a".repeat(64)],
  );
  expect(stale.rows[0].settled).toBe(false);
  await runtime.query("SELECT release_mock_output_claim($1,$2,$3)", [
    id,
    freshLease.attempt_id,
    freshLease.token,
  ]);
  const worker = bundledWorker(async () => outputStore);
  vi.stubEnv("LOCAL_DISPATCH_MAINTENANCE", "true");
  vi.stubEnv("LOCAL_DISPATCH_ENABLED", "false");
  try {
    const schedule = {
      source: "film-assets.scheduler",
      schema_version: 1,
      environment: "dev",
    };
    const recovered = await Promise.all([worker(schedule), worker(schedule)]);
    const counts = recovered.map((run) => {
      expect(run).toMatchObject({
        status: "dispatch_maintenance",
        output: { deferred: 0 },
      });
      if (
        run.status !== "dispatch_maintenance" ||
        !("output" in run) ||
        !run.output ||
        typeof run.output !== "object" ||
        !("completed" in run.output)
      )
        throw new Error("Expected dispatch maintenance result");
      return run.output.completed;
    });
    expect(counts.sort()).toEqual([0, 1]);
  } finally {
    vi.unstubAllEnvs();
  }
  expect(provider).toHaveBeenCalledTimes(1);
  expect(await state(id)).toMatchObject({
    hold: "SETTLED",
    available: "8",
    reserved: "0",
  });
  const asset = await wavAsset(id);
  await outputStore.put(
    asset.s3_key,
    Buffer.from("must not overwrite"),
    "audio/wav",
  );
  expect(await outputStore.read(asset.s3_key, 6_000)).toEqual(mockWav(320));
});

test("withholds publication when only the WAV exists and refunds at the original deadline", async () => {
  const id = await admitForWorker();
  const incomplete: OutputStore = {
    read: outputStore.read,
    async put(key, bytes, type) {
      if (key.endsWith("manifest.json"))
        throw new Error("Injected missing manifest");
      await outputStore.put(key, bytes, type);
    },
  };
  await expect(
    processMockGeneration(
      runtime,
      id,
      mockProvider,
      execution,
      async (job, attempt) => {
        await processMockOutput(
          runtime,
          async () => incomplete,
          job,
          180,
          attempt,
        );
      },
    ),
  ).rejects.toThrow("Injected missing manifest");
  const before = await executionState(id);
  expect(
    await processMockOutput(runtime, async () => outputStore, id, 180),
  ).toBe("missing");
  expect(await wavAsset(id)).toBeUndefined();
  expect((await executionState(id)).resolution_deadline).toEqual(
    before.resolution_deadline,
  );
  await db.query(
    "UPDATE jobs SET resolution_deadline=now()-interval '1 second' WHERE id=$1",
    [id],
  );
  expect(await recover(id)).toBe("refunded");
  expect(await state(id)).toMatchObject({
    status: "FAILED",
    hold: "RELEASED",
    available: "10",
    reserved: "0",
  });
});

test("caps the customer charge at authorization when verified usage exceeds the estimate", async () => {
  const id = await admitForWorker();
  await processMockGeneration(
    runtime,
    id,
    async () => ({
      kind: "confirmed",
      actualMicroUsd: "1",
      usage: { input_units: "1000", output_ms: "3000" },
    }),
    execution,
    async (job, attempt) => {
      await processMockOutput(
        runtime,
        async () => outputStore,
        job,
        180,
        attempt,
      );
    },
  );
  expect(await state(id)).toMatchObject({
    status: "COMPLETED",
    hold: "SETTLED",
    available: "7",
    reserved: "0",
  });
  expect(
    (await db.query("SELECT charged_credits::text FROM jobs WHERE id=$1", [id]))
      .rows[0].charged_credits,
  ).toBe("3");
  expect((await executionState(id)).actual_cost_micro_usd).toBe("1");
});

test("DLQ retains failed deliveries, respects live leases, preserves exposure, and refunds once", async () => {
  const id = await admitForWorker();
  const owner = await claim(id);
  expect(await start(id, owner)).not.toBeNull();
  const before = await budget();
  const worker = bundledWorker(async () => outputStore);
  vi.stubEnv("SQS_DLQ_ARN", queueArn);
  const poll = () =>
    pollLocalQueue(sqs, { QueueUrl: queueUrl!, arn: queueArn }, worker);
  try {
    await send(id);
    expect(await poll()).toBe(true);
    expect(await state(id)).toMatchObject({
      status: "PROCESSING",
      hold: "RESERVED",
    });
    await db.query(
      "UPDATE jobs SET lease_expires_at=now()-interval '1 second' WHERE id=$1",
      [id],
    );

    await db.query(`
      CREATE FUNCTION fail_dlq_release() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Injected DLQ release error'; END; $$;
      CREATE TRIGGER fail_dlq_ledger BEFORE INSERT ON credit_ledger
        FOR EACH ROW WHEN (NEW.reason_code='DLQ_EXHAUSTED') EXECUTE FUNCTION fail_dlq_release();
    `);
    await send(id);
    try {
      await expect(poll()).rejects.toThrow(
        "Local dead-letter resolution failed",
      );
      expect(await state(id)).toMatchObject({
        status: "PROCESSING",
        hold: "RESERVED",
      });
      expect((await executionState(id)).cost_status).toBe("EXPOSED");
    } finally {
      await db.query("DROP TRIGGER fail_dlq_ledger ON credit_ledger");
    }

    expect(await poll()).toBe(true);
    expect(await poll()).toBe(false);
    await send(id);
    expect(await poll()).toBe(true);
    expect(await state(id)).toMatchObject({
      status: "FAILED",
      hold: "RELEASED",
      available: "10",
      reserved: "0",
    });
    expect((await executionState(id)).cost_status).toBe("UNKNOWN");
    expect(await budget()).toEqual(before);
    await sqs.send(
      new SendMessageCommand({
        QueueUrl: queueUrl,
        MessageBody: "invalid fixture",
      }),
    );
    expect(await poll()).toBe(true);
    expect(
      (
        await db.query(
          "SELECT reason FROM admin_audit WHERE action='JOB_DEAD_LETTER' AND target_id IS NULL",
        )
      ).rows,
    ).toEqual([{ reason: "MALFORMED" }]);
    const audits = await db.query(
      "SELECT reason FROM admin_audit WHERE action='JOB_DEAD_LETTER' AND target_id=$1 ORDER BY id",
      [id],
    );
    expect(audits.rows).toEqual([
      { reason: "ACTIVE_LEASE" },
      { reason: "REFUNDED" },
      { reason: "TERMINAL" },
    ]);
  } finally {
    vi.unstubAllEnvs();
  }
});

async function publishForPurge(id: string) {
  await processMockGeneration(
    runtime,
    id,
    mockProvider,
    execution,
    async (job, attempt) => {
      await processMockOutput(
        runtime,
        async () => outputStore,
        job,
        180,
        attempt,
      );
    },
  );
  expect(await state(id)).toMatchObject({
    status: "COMPLETED",
    hold: "SETTLED",
  });
  return await wavAsset(id);
}
async function eraseTestProject(
  account: Awaited<ReturnType<typeof fixture>>,
  project: string,
) {
  await account.app
    .delete("/v1/orgs/" + account.org + "/projects/" + project)
    .expect(204);
  await db.query(
    "UPDATE projects SET purge_after=now()-interval '1 second' WHERE id=$1",
    [project],
  );
}

test("automatic project purge races restore, handles partial deletion and retains moved or independently trashed assets", async () => {
  const account = await fixture();
  const base = "/v1/orgs/" + account.org;
  const makeProject = async (name: string) =>
    (
      await account.app
        .post(base + "/projects")
        .send({ name })
        .expect(201)
    ).body.id;
  const project = await makeProject("Purge folder");
  const retained = await makeProject("Retained folder");
  const projectInput = { ...payload, project_id: project };

  const first = (await account.submit(projectInput, "erasable")).body.job_id;
  const erased = await publishForPurge(first);
  const movedJob = (await account.submit(projectInput, "moved")).body.job_id;
  const moved = await publishForPurge(movedJob);
  await db.query("UPDATE assets SET project_id=$2 WHERE id=$1", [
    moved.id,
    retained,
  ]);
  const separateJob = (await account.submit(projectInput, "separate")).body
    .job_id;
  const separate = await publishForPurge(separateJob);
  await account.app.delete(base + "/assets/" + separate.id).expect(204);
  const noAsset = (await account.submit(projectInput, "failed-checkpoint")).body
    .job_id;
  await processMockGeneration(runtime, noAsset, mockProvider, execution);
  const failedAttempt = await executionState(noAsset);
  const failedKey = `org/${account.org}/jobs/${noAsset}/attempts/${failedAttempt.attempt_id}/original.wav`;
  await outputStore.put(failedKey, mockWav(320), "audio/wav");
  await runtime.query("SELECT resolve_mock_dead_letter($1)", [noAsset]);
  const preserved = (
    await db.query(
      "SELECT request_digest,digest_key_version FROM jobs WHERE id=$1",
      [first],
    )
  ).rows[0];
  await eraseTestProject(account, project);
  const advance = async () =>
    (
      await runtime.query("SELECT advance_project_purge($1,$2) AS changed", [
        account.org,
        project,
      ])
    ).rows[0].changed as boolean;
  const [advanced, restored] = await Promise.all([
    advance(),
    account.app.post(base + "/projects/" + project + "/restore"),
  ]);
  expect([advanced, restored.status]).toEqual(
    advanced ? [true, 409] : [false, 204],
  );
  if (!advanced) {
    await eraseTestProject(account, project);
    expect(await advance()).toBe(true);
  }
  await account.app
    .post(base + "/assets/" + erased.id + "/restore")
    .expect(409);

  await runtime.query("SELECT advance_asset_purge($1,$2)", [
    account.org,
    erased.id,
  ]);
  const noTimeLeft: PurgeStore = {
    ...outputStore,
    async list(prefix, limit) {
      const objects = await outputStore.list(prefix, limit);
      await delay(150);
      return objects;
    },
    remove: vi.fn(outputStore.remove),
  };
  expect(
    await cleanJobStorage(
      runtime,
      noTimeLeft,
      { id: first, org_id: account.org },
      "erase",
      Date.now() + 100,
    ),
  ).toBe(false);
  expect(noTimeLeft.remove).not.toHaveBeenCalled();
  const failOriginal: PurgeStore = {
    verifyUnversioned: outputStore.verifyUnversioned,
    list: outputStore.list,
    async remove(key) {
      if (key === erased.s3_key)
        throw new Error("Injected physical delete failure");
      await outputStore.remove(key);
    },
  };
  await expect(
    purgeWorkspaceStorage(runtime, async () => failOriginal, 7),
  ).resolves.toMatchObject({ deferred: expect.any(Number) });
  expect(
    (await db.query("SELECT status FROM projects WHERE id=$1", [project]))
      .rows[0].status,
  ).toBe("PURGE_PENDING");
  expect(
    (
      await db.query("SELECT deletion_status FROM assets WHERE id=$1", [
        erased.id,
      ])
    ).rows[0].deletion_status,
  ).toBe("PURGE_PENDING");
  expect(
    await outputStore.read(
      erased.s3_key.replace("original.wav", "manifest.json"),
      4096,
    ),
  ).toBeUndefined();
  expect(await outputStore.read(erased.s3_key, 6000)).not.toBeUndefined();
  expect(
    (
      await db.query(
        "SELECT normalized_input,original_input FROM jobs WHERE id=$1",
        [first],
      )
    ).rows[0],
  ).toMatchObject({
    normalized_input: projectInput.input,
    original_input: projectInput.input,
  });

  const worker = bundledWorker(
    async () => outputStore,
    async () => outputStore,
  );
  vi.stubEnv("LOCAL_DISPATCH_MAINTENANCE", "true");
  vi.stubEnv("LOCAL_DISPATCH_ENABLED", "false");
  try {
    const schedule = {
      source: "film-assets.scheduler",
      schema_version: 1,
      environment: "dev",
    };
    expect(await worker(schedule)).toMatchObject({
      status: "dispatch_maintenance",
      purge: { projects: 1 },
    });
    expect(await worker(schedule)).toMatchObject({
      status: "dispatch_maintenance",
      purge: { projects: 0 },
    });
  } finally {
    vi.unstubAllEnvs();
  }
  expect(await outputStore.read(failedKey, 6000)).toBeUndefined();
  expect(
    (
      await db.query(
        "SELECT normalized_input,original_input FROM jobs WHERE id=$1",
        [noAsset],
      )
    ).rows[0],
  ).toEqual({ normalized_input: null, original_input: null });
  expect((await executionState(noAsset)).cost_status).toBe("CONFIRMED");
  expect(
    (
      await db.query(
        "SELECT status,name,description FROM projects WHERE id=$1",
        [project],
      )
    ).rows[0],
  ).toEqual({ status: "DELETED", name: null, description: null });
  expect(
    (
      await db.query(
        "SELECT deletion_status,s3_key,title,details FROM assets WHERE id=$1",
        [erased.id],
      )
    ).rows[0],
  ).toEqual({
    deletion_status: "DELETED",
    s3_key: null,
    title: null,
    details: {},
  });
  expect(await outputStore.read(erased.s3_key, 6000)).toBeUndefined();
  expect(
    (
      await db.query(
        "SELECT normalized_input,original_input,request_digest,digest_key_version FROM jobs WHERE id=$1",
        [first],
      )
    ).rows[0],
  ).toEqual({ normalized_input: null, original_input: null, ...preserved });
  await expect(
    db.query("UPDATE jobs SET original_input='{}' WHERE id=$1", [first]),
  ).rejects.toThrow("original job input may only be erased");
  expect((await account.submit(projectInput, "erasable")).body).toMatchObject({
    job_id: first,
    status: "COMPLETED",
    settlement_status: "SETTLED",
  });
  await account.app
    .post(base + "/jobs")
    .set("Idempotency-Key", "erasable")
    .send({ ...projectInput, input: { ...payload.input, text: "changed" } })
    .expect(409);

  expect((await wavAsset(movedJob)).project_id).toBe(retained);
  expect(await outputStore.read(moved.s3_key, 6000)).not.toBeUndefined();
  expect(
    (await db.query("SELECT original_input FROM jobs WHERE id=$1", [movedJob]))
      .rows[0].original_input,
  ).toMatchObject(payload.input);
  expect(
    (
      await db.query("SELECT deletion_status FROM assets WHERE id=$1", [
        separate.id,
      ])
    ).rows[0].deletion_status,
  ).toBe("TRASHED");
  expect(await outputStore.read(separate.s3_key, 6000)).not.toBeUndefined();
  await account.app
    .post(base + "/assets/" + separate.id + "/restore")
    .expect(204);
  expect((await wavAsset(separateJob)).project_id).toBeNull();
});

test("orphan sweeps preserve live and recent objects, then revisit terminal prefixes for late arrivals", async () => {
  const account = await fixture();
  const id = (await account.submit()).body.job_id;
  const owner = await claim(id);
  expect(await start(id, owner)).not.toBeNull();
  const key = `org/${account.org}/jobs/${id}/attempts/${owner.attempt_id}/original.wav`;
  await outputStore.put(key, mockWav(320), "audio/wav");
  const age = <T extends { key: string; modified: Date }>(object: T): T =>
    object.key === key ? { ...object, modified: new Date(0) } : object;
  const oldObjectStore: InventoryStore = {
    ...outputStore,
    list: async (prefix, limit) =>
      (await outputStore.list(prefix, limit)).map(age),
    async page(next, limit) {
      const page = await outputStore.page(next, limit);
      return { ...page, objects: page.objects.map(age) };
    },
  };
  const inspect = async (store: InventoryStore) => {
    for (let tick = 0; tick < 20; tick++) {
      if (
        (await inspectStorageInventory(runtime, async () => store, 10)).complete
      )
        return;
    }
    throw new Error("Inventory did not finish");
  };
  await inspect(oldObjectStore);
  expect(await outputStore.read(key, 6000)).not.toBeUndefined();

  await db.query(
    "UPDATE jobs SET lease_expires_at=now()-interval '1 second' WHERE id=$1",
    [id],
  );
  await runtime.query("SELECT resolve_mock_dead_letter($1)", [id]);
  await db.query(
    "UPDATE jobs SET finished_at=now()-interval '2 hours' WHERE id=$1",
    [id],
  );
  await inspect(outputStore);
  expect(await outputStore.read(key, 6000)).not.toBeUndefined();

  const unsupported: InventoryStore = {
    ...oldObjectStore,
    async verifyUnversioned() {
      throw new Error("Versioned test bucket");
    },
  };
  await inspect(unsupported);
  expect(await outputStore.read(key, 6000)).not.toBeUndefined();
  await inspect(oldObjectStore);
  expect(await outputStore.read(key, 6000)).toBeUndefined();

  await outputStore.put(key, mockWav(320), "audio/wav");
  await inspect(oldObjectStore);
  expect(await outputStore.read(key, 6000)).not.toBeUndefined();
  await db.query(
    "UPDATE jobs SET storage_cleared_at=now()-interval '2 hours' WHERE id=$1",
    [id],
  );
  await inspect(oldObjectStore);
  expect(await outputStore.read(key, 6000)).toBeUndefined();
  expect(
    (await db.query("SELECT normalized_input FROM jobs WHERE id=$1", [id]))
      .rows[0].normalized_input,
  ).not.toBeNull();
  expect((await executionState(id)).cost_status).toBe("UNKNOWN");
});

test("compares ledger and reservations without silently changing account balances", async () => {
  const { org } = await fixture();
  const before = await checkWorkspaceInvariants(runtime);
  await db.query(
    "UPDATE credit_accounts SET available=available+1 WHERE org_id=$1",
    [org],
  );
  try {
    const after = await checkWorkspaceInvariants(runtime);
    expect(after.wallet_mismatches).toBe(before.wallet_mismatches + 1);
    expect(
      (
        await db.query(
          "SELECT available::text FROM credit_accounts WHERE org_id=$1",
          [org],
        )
      ).rows[0].available,
    ).toBe("11");
  } finally {
    await db.query(
      "UPDATE credit_accounts SET available=available-1 WHERE org_id=$1",
      [org],
    );
  }
});

test("reports a committed overage even when the subsequent output write fails", async () => {
  const id = await admitForWorker();
  const report = vi.fn();
  try {
    await expect(
      processMockGeneration(
        runtime,
        id,
        async () => ({
          kind: "confirmed",
          actualMicroUsd: "99",
          usage: { input_units: "16", output_ms: "320" },
        }),
        execution,
        async () => {
          throw new Error("Injected output failure");
        },
        report,
      ),
    ).rejects.toThrow("Injected output failure");
    expect(report).toHaveBeenCalledExactlyOnceWith(id, "confirmed");
    expect((await executionState(id)).cost_status).toBe("CONFIRMED");
    expect(
      (
        await db.query(
          "SELECT enabled FROM provider_controls WHERE provider='mock'",
        )
      ).rows[0].enabled,
    ).toBe(false);
    expect(
      await processMockGeneration(
        runtime,
        id,
        mockProvider,
        execution,
        undefined,
        report,
      ),
    ).toBe("skipped");
    expect(report).toHaveBeenCalledTimes(1);
  } finally {
    await db.query(
      "UPDATE provider_controls SET enabled=true WHERE provider='mock'",
    );
  }
});

test("measures paginated bucket bytes and detects a missing retained WAV and an unsupported orphan", async () => {
  const id = await admitForWorker();
  const asset = await publishForPurge(id);
  await outputStore.remove(asset.s3_key);
  const extra = "inventory-test/" + randomUUID();
  await outputStore.put(
    extra,
    Buffer.from("unreferenced"),
    "application/octet-stream",
  );
  await db.query(
    "UPDATE storage_inventory SET state='{}' WHERE id='workspace'",
  );
  const all = await s3.send(new ListObjectsV2Command({ Bucket: bucket }));
  expect(all.IsTruncated).not.toBe(true);
  const observed = all.Contents!;
  const expectedBytes = observed.reduce(
    (sum, object) => sum + BigInt(object.Size!),
    0n,
  );
  let result;
  const scan = () =>
    inspectStorageInventory(runtime, async () => outputStore, 2);
  for (let tick = 0; tick < 40; tick++) {
    const attempts = await Promise.all([scan(), scan()]);
    result = attempts.find((attempt) => attempt.complete);
    if (result) break;
  }
  expect(result?.report).toMatchObject({
    objects: String(observed.length),
    bytes: expectedBytes.toString(),
  });
  expect(BigInt(result!.report!.orphans)).toBeGreaterThanOrEqual(1n);
  expect(BigInt(result!.report!.retained_mismatches)).toBeGreaterThanOrEqual(
    1n,
  );
  expect(await outputStore.read(extra, 1024)).toEqual(
    Buffer.from("unreferenced"),
  );
  expect(await state(id)).toMatchObject({
    status: "COMPLETED",
    hold: "SETTLED",
  });
});

test("an ineligible orphan on a page does not block the next terminal prefix", async () => {
  const accounts = await Promise.all([fixture(), fixture()]);
  accounts.sort((left, right) => left.org.localeCompare(right.org));
  const [retained, eligible] = accounts;
  const retainedId = (await retained.submit()).body.job_id;
  const retainedAsset = await publishForPurge(retainedId);
  const foreignAttemptKey = retainedAsset.s3_key.replace(
    retainedAsset.attempt_id,
    randomUUID(),
  );
  await outputStore.put(foreignAttemptKey, mockWav(320), "audio/wav");

  const eligibleId = (await eligible.submit()).body.job_id;
  const owner = await claim(eligibleId);
  await runtime.query("SELECT resolve_mock_dead_letter($1)", [eligibleId]);
  // Respect the active lease first, then make this terminal fixture old enough.
  await db.query(
    "UPDATE jobs SET lease_expires_at=now()-interval '1 second' WHERE id=$1",
    [eligibleId],
  );
  await runtime.query("SELECT resolve_mock_dead_letter($1)", [eligibleId]);
  await db.query(
    "UPDATE jobs SET finished_at=now()-interval '2 hours' WHERE id=$1",
    [eligibleId],
  );
  const eligibleKey = `org/${eligible.org}/jobs/${eligibleId}/attempts/${owner.attempt_id}/original.wav`;
  await outputStore.put(eligibleKey, mockWav(320), "audio/wav");

  const scopedStore: InventoryStore = {
    ...outputStore,
    async page() {
      const actual = await outputStore.page(undefined, 1000);
      return {
        objects: actual.objects
          .filter(({ key }) => key === foreignAttemptKey || key === eligibleKey)
          .map((object) => ({ ...object, modified: new Date(0) })),
      };
    },
    async list(prefix, limit) {
      return (await outputStore.list(prefix, limit)).map((object) => ({
        ...object,
        modified: new Date(0),
      }));
    },
  };
  expect(
    (await scopedStore.page(undefined, 10)).objects.map(({ key }) => key),
  ).toEqual([foreignAttemptKey, eligibleKey]);
  await db.query(
    "UPDATE storage_inventory SET state='{}' WHERE id='workspace'",
  );
  await inspectStorageInventory(runtime, async () => scopedStore);
  expect(await outputStore.read(eligibleKey, 6000)).toBeUndefined();
  expect(await outputStore.read(foreignAttemptKey, 6000)).not.toBeUndefined();
  expect(
    await outputStore.read(retainedAsset.s3_key, 6000),
  ).not.toBeUndefined();
});

test("routes a Gemini API admission through SQS, meters once and publishes native bytes privately", async () => {
  await enableLocalGemini(db, "2100-01-01T00:00:00Z");
  const account = await fixture(send);
  const other = await fixture();
  const body = {
    ...payload,
    model: "gemini-3.8-flash-tts",
    input: { text: "Dispatch fixture", voice_id: "Kore" },
  };
  const native = Buffer.from(
    "524946463200000057415645666d74201000000001000100c05d000080bb0000020010006461746102000000ff00433250410300000001020300",
    "hex",
  );
  const before = await budget();
  const estimate = await account.app
    .post("/v1/orgs/" + account.org + "/estimates")
    .send({ service: body.service, model: body.model, input: body.input })
    .expect(200);
  expect(estimate.body).toMatchObject({ max_credits: "3", pricing_version: 1 });
  const id = (await account.submit(body)).body.job_id;
  expect(await state(id)).toMatchObject({
    status: "ACCEPTED",
    hold: "RESERVED",
    reserved: "3",
  });
  const provider = vi.fn<MockProvider>().mockResolvedValue({
    kind: "confirmed",
    actualMicroUsd: "436",
    usage: { input_units: "7", output_tokens: "48", output_ms: "1" },
    wav: native,
  });
  const worker = bundledWorker(
    async () => outputStore,
    undefined,
    (job) => (job === id ? provider : undefined),
  );
  vi.stubEnv("APP_ENV", "dev");
  vi.stubEnv("AWS_LAMBDA_FUNCTION_NAME", "film-assets-dev-worker");
  vi.stubEnv("SSM_PARAMETER_PREFIX", "/film-assets/dev");
  vi.stubEnv("PHASE4_DEV_PREVIEW", "true");
  vi.stubEnv("LOCAL_PHASE2", undefined);
  vi.stubEnv("SQS_GENERATION_ARN", queueArn);
  const poll = () =>
    pollLocalQueue(sqs, { QueueUrl: queueUrl!, arn: queueArn }, worker);
  try {
    await db.query(`
      CREATE FUNCTION reject_native_settlement() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Injected native settlement failure'; END; $$;
      CREATE TRIGGER reject_native_asset BEFORE INSERT ON assets FOR EACH ROW
        EXECUTE FUNCTION reject_native_settlement();
    `);
    try {
      await expect(poll()).rejects.toThrow("Deployed generation failed");
      expect(await state(id)).toMatchObject({
        status: "RECONCILING",
        hold: "RESERVED",
      });
      expect(await wavAsset(id)).toBeUndefined();
    } finally {
      await db.query("DROP TRIGGER reject_native_asset ON assets");
    }
    await expect(poll()).resolves.toBe(true);
    await expect(
      processMockOutput(runtime, async () => outputStore, id, 180),
    ).resolves.toBe("completed");
    await send(id);
    await expect(poll()).resolves.toBe(true);
    expect(provider).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        provider: "gemini",
        estimated_provider_micro_usd: "151552",
        input: body.input,
      }),
    );
    expect(await executionState(id)).toMatchObject({
      status: "COMPLETED",
      cost_status: "CONFIRMED",
      actual_cost_micro_usd: "436",
      exposure_micro_usd: "0",
    });
    expect((await budget()).committed_micro_usd).toBe(
      (BigInt(before.committed_micro_usd) + 436n).toString(),
    );
    expect(await state(id)).toMatchObject({
      hold: "SETTLED",
      reserved: "0",
      available: "8",
    });
    const asset = await wavAsset(id);
    expect(asset.details).toMatchObject({
      duration_ms: 1,
      sample_rate_hz: 24000,
    });
    const signed = await account.app
      .get("/v1/orgs/" + account.org + "/assets/" + asset.id + "/url")
      .expect(200);
    await other.app
      .get("/v1/orgs/" + other.org + "/assets/" + asset.id + "/url")
      .expect(404);
    const ca = await readFile(
      new URL(
        "../../../.phase1b/emulator-home/.aws/emulator/9297/ca.pem",
        import.meta.url,
      ),
    );
    const response = await new Promise<import("node:http").IncomingMessage>(
      (resolve, reject) => {
        get(new URL(signed.body.url), { ca }, resolve).once("error", reject);
      },
    );
    expect(response.statusCode).toBe(200);
    const chunks: Buffer[] = [];
    for await (const chunk of response) chunks.push(Buffer.from(chunk));
    expect(Buffer.concat(chunks)).toEqual(native);
    const manifest = await outputStore.read(
      asset.s3_key.replace("original.wav", "manifest.json"),
      4096,
    );
    expect(JSON.parse(manifest!.toString())).toMatchObject({
      evidence: {
        provider: "gemini",
        usage: { input_units: "7", output_tokens: "48", output_ms: "1" },
      },
      wav: {
        bytes: native.length,
        sample_rate_hz: 24000,
        sha256: asset.checksum_sha256,
      },
    });
    expect(manifest!.toString()).not.toContain(body.input.text);
    expect((await account.submit(body)).body).toMatchObject({
      job_id: id,
      settlement_status: "SETTLED",
    });
  } finally {
    vi.unstubAllEnvs();
  }
});

test("settles a maximum-size native WAV through the bundled preview Worker", async () => {
  await enableLocalGemini(db, "2100-01-01T00:00:00Z");
  const account = await fixture(send);
  const id = (
    await account.submit({
      ...payload,
      model: "gemini-3.8-flash-tts",
      input: { text: "Preview memory fixture", voice_id: "Kore" },
    })
  ).body.job_id;

  const pcmBytes = 12_000 * 48;
  const native = Buffer.alloc(maxNativeWavBytes);
  Buffer.from(
    "524946460000000057415645666d74201000000001000100c05d000080bb00000200100064617461",
    "hex",
  ).copy(native);
  native.writeUInt32LE(native.length - 8, 4);
  native.writeUInt32LE(pcmBytes, 40);
  const ancillaryOffset = 44 + pcmBytes;
  native.write("JUNK", ancillaryOffset, "ascii");
  native.writeUInt32LE(
    native.length - ancillaryOffset - 8,
    ancillaryOffset + 4,
  );
  const response = Buffer.from(
    JSON.stringify({
      status: "completed",
      steps: [
        {
          type: "model_output",
          content: [
            {
              type: "audio",
              mime_type: "audio/wav",
              data: native.toString("base64"),
            },
          ],
        },
      ],
      usage: { total_input_tokens: 7, total_output_tokens: 48 },
    }),
  );
  const transport = vi.fn((_url, _options, onResponse) =>
    Object.assign(new EventEmitter(), {
      end() {
        onResponse(
          Object.assign(Readable.from([response]), { statusCode: 200 }),
        );
      },
    }),
  );
  const adapter = geminiTts(
    "fixture",
    transport as unknown as typeof import("node:https").request,
    160_000n,
  );
  const worker = bundledWorker(
    async () => outputStore,
    undefined,
    (job) => (job === id ? adapter : undefined),
  );
  vi.stubEnv("AWS_LAMBDA_FUNCTION_NAME", "film-assets-dev-worker");
  vi.stubEnv("SSM_PARAMETER_PREFIX", "/film-assets/dev");
  vi.stubEnv("PHASE4_DEV_PREVIEW", "true");
  vi.stubEnv("LOCAL_PHASE2", undefined);
  vi.stubEnv("SQS_GENERATION_ARN", queueArn);
  try {
    await expect(
      pollLocalQueue(sqs, { QueueUrl: queueUrl!, arn: queueArn }, worker),
    ).resolves.toBe(true);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(await state(id)).toMatchObject({
      status: "COMPLETED",
      hold: "SETTLED",
      reserved: "0",
      available: "7",
    });
    const asset = await wavAsset(id);
    expect(asset).toMatchObject({
      bytes: native.length.toString(),
      details: { duration_ms: 12_000 },
    });
    const stored = await outputStore.read(asset.s3_key, maxNativeWavBytes);
    expect(stored?.equals(native)).toBe(true);
  } finally {
    vi.unstubAllEnvs();
  }
});

test.each(["unknown", "metered without WAV"] as const)(
  "refunds a Gemini job with %s while retaining separate provider expense",
  async (outcome) => {
    await enableLocalGemini(db, "2100-01-01T00:00:00Z");
    const account = await fixture();
    const id = (
      await account.submit({
        ...payload,
        model: "gemini-3.8-flash-tts",
        input: { text: "Failure fixture", voice_id: "Kore" },
      })
    ).body.job_id;
    const before = await budget();
    const provider = vi.fn<MockProvider>().mockResolvedValue(
      outcome === "unknown"
        ? { kind: "unknown" }
        : {
            kind: "confirmed",
            actualMicroUsd: "436",
            usage: { input_units: "7", output_tokens: "48", output_ms: "0" },
          },
    );
    const publish = vi.fn();
    await expect(
      processMockGeneration(runtime, id, provider, execution, publish),
    ).resolves.toBe("recorded");
    expect(publish).not.toHaveBeenCalled();
    expect(await state(id)).toMatchObject({
      status: "RECONCILING",
      hold: "RESERVED",
    });
    await db.query(
      "UPDATE jobs SET resolution_deadline=clock_timestamp()-interval '1 second' WHERE id=$1",
      [id],
    );
    await recoverMockExecutions(runtime, 15, 100);
    expect(await state(id)).toMatchObject({
      status: "FAILED",
      hold: "RELEASED",
      reserved: "0",
      available: "10",
    });
    expect(await executionState(id)).toMatchObject(
      outcome === "unknown"
        ? {
            cost_status: "UNKNOWN",
            actual_cost_micro_usd: null,
            exposure_micro_usd: "151552",
          }
        : {
            cost_status: "CONFIRMED",
            actual_cost_micro_usd: "436",
            exposure_micro_usd: "0",
          },
    );
    const after = await budget();
    expect(
      BigInt(after.reserved_micro_usd) - BigInt(before.reserved_micro_usd),
    ).toBe(outcome === "unknown" ? 151552n : 0n);
    expect(
      BigInt(after.committed_micro_usd) - BigInt(before.committed_micro_usd),
    ).toBe(outcome === "unknown" ? 0n : 436n);
    expect(await wavAsset(id)).toBeUndefined();
    expect(provider).toHaveBeenCalledTimes(1);
  },
);

test.each(["ceiling", "throttled"] as const)(
  "releases Gemini customer credits immediately on %s with truthful provider exposure",
  async (mode) => {
    await enableLocalGemini(db, "2100-01-01T00:00:00Z");
    const account = await fixture();
    const id = (
      await account.submit({
        ...payload,
        model: "gemini-3.8-flash-tts",
        input: { text: "Preflight fixture", voice_id: "Kore" },
      })
    ).body.job_id;
    const before = await budget();
    const transport = vi.fn();
    const provider: MockProvider =
      mode === "ceiling"
        ? geminiTts("fixture", transport, 50_000n)
        : async () => ({ kind: "throttled" });
    const result = await processMockGeneration(
      runtime,
      id,
      provider,
      execution,
    );
    expect(result).toBe(mode === "ceiling" ? "recorded" : "provider_throttled");
    expect(transport).not.toHaveBeenCalled();
    expect(await state(id)).toMatchObject({
      status: "FAILED",
      hold: "RELEASED",
      available: "10",
      reserved: "0",
    });
    expect(await executionState(id)).toMatchObject(
      mode === "ceiling"
        ? {
            cost_status: "NOT_BILLABLE",
            actual_cost_micro_usd: "0",
            exposure_micro_usd: "0",
          }
        : {
            cost_status: "UNKNOWN",
            actual_cost_micro_usd: null,
            exposure_micro_usd: "151552",
          },
    );
    expect((await budget()).committed_micro_usd).toBe(
      before.committed_micro_usd,
    );
    expect(
      BigInt((await budget()).reserved_micro_usd) -
        BigInt(before.reserved_micro_usd),
    ).toBe(mode === "ceiling" ? 0n : 151552n);
    expect(await processMockGeneration(runtime, id, provider, execution)).toBe(
      "skipped",
    );
    expect(
      (
        await db.query(
          "SELECT kind FROM credit_ledger WHERE job_id=$1 ORDER BY id",
          [id],
        )
      ).rows,
    ).toEqual([{ kind: "RESERVE" }, { kind: "RELEASE" }]);
  },
);

test("serializes budget authorization across providers before choosing the UTC month", async () => {
  await enableLocalGemini(db, "2100-01-01T00:00:00Z");
  const mockId = await admitForWorker();
  const account = await fixture();
  const geminiId = (
    await account.submit({
      ...payload,
      model: "gemini-3.8-flash-tts",
      input: { text: "Budget fixture", voice_id: "Kore" },
    })
  ).body.job_id;
  const ids = [mockId, geminiId];
  const claims = await Promise.all(ids.map(claim));
  const held = await db.connect();
  const contender = await runtime.connect();
  try {
    await held.query("BEGIN");
    await held.query(
      "SELECT pg_advisory_xact_lock(hashtextextended('film-assets:platform-budget-submission', 0))",
    );
    for (const [index, id] of ids.entries()) {
      await contender.query("BEGIN");
      await contender.query("SET LOCAL lock_timeout = '120ms'");
      await expect(
        contender.query("SELECT begin_mock_submission($1,$2,$3)", [
          id,
          claims[index].attempt_id,
          claims[index].token,
        ]),
      ).rejects.toMatchObject({ code: "55P03" });
      await contender.query("ROLLBACK");
      expect(await executionState(id)).toMatchObject({
        phase: "PREPARED",
        cost_status: "NONE",
      });
    }
  } finally {
    await contender.query("ROLLBACK");
    contender.release();
    await held.query("ROLLBACK");
    held.release();
  }
  for (const [index, id] of ids.entries()) {
    const attempt = claims[index];
    const result = await runtime.query(
      "SELECT begin_mock_submission($1,$2,$3) AS snapshot",
      [id, attempt.attempt_id, attempt.token],
    );
    expect(result.rows[0].snapshot).toBeTruthy();
    await runtime.query(
      "SELECT record_mock_outcome($1,$2,$3,'rejected',NULL,NULL,15)",
      [id, attempt.attempt_id, attempt.token],
    );
  }
});

test("retains the admitted Gemini rate and parameters when a new pricing version becomes effective", async () => {
  await enableLocalGemini(db, "2100-01-01T00:00:00Z");
  const account = await fixture();
  const body = {
    ...payload,
    model: "gemini-3.8-flash-tts",
    input: { text: "Price fixture", voice_id: "Kore" },
  };
  const oldId = (await account.submit(body)).body.job_id;
  await db.query(`
    INSERT INTO pricing_rule_ledger (pricing_rule_id,version,credits_per_unit,
      output_ms_per_input_token,provider_cost_micro_usd_per_unit,estimation_policy,reason)
    SELECT p.pricing_rule_id,2,p.credits_per_unit,p.output_ms_per_input_token,
      p.provider_cost_micro_usd_per_unit,
      jsonb_set(
        jsonb_set(p.estimation_policy,'{gemini,output_micro_usd_per_million}','"18000000"'),
        '{gemini,max_output_tokens}','350'
      ),
      'Test pricing transition'
    FROM pricing_rule_ledger p JOIN pricing_rules r ON r.id=p.pricing_rule_id
    WHERE r.model='gemini-3.8-flash-tts' AND p.version=1
  `);
  const newAccount = await fixture();
  const newId = (await newAccount.submit(body)).body.job_id;
  const rows = (
    await db.query(
      `SELECT pricing_version,billing_details->>'estimated_provider_micro_usd' AS estimate,
        original_input FROM jobs WHERE id=ANY($1) ORDER BY pricing_version`,
      [[oldId, newId]],
    )
  ).rows;
  expect(rows).toEqual([
    {
      pricing_version: 1,
      estimate: "151552",
      original_input: {
        schema_version: 1,
        ...body.input,
        style: null,
        model_id: body.model,
        parameters: { response_mime_type: "audio/wav", max_output_tokens: 250 },
      },
    },
    {
      pricing_version: 2,
      estimate: "299008",
      original_input: {
        schema_version: 1,
        ...body.input,
        style: null,
        model_id: body.model,
        parameters: { response_mime_type: "audio/wav", max_output_tokens: 350 },
      },
    },
  ]);
  const observed = vi.fn<MockProvider>().mockResolvedValue({
    kind: "confirmed",
    actualMicroUsd: "436",
    usage: { input_units: "7", output_tokens: "48", output_ms: "0" },
  });
  await processMockGeneration(runtime, oldId, observed, execution);
  expect(observed).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      pricing_version: 1,
      estimation_policy: expect.objectContaining({
        gemini: expect.objectContaining({ max_output_tokens: 250 }),
      }),
    }),
  );
  expect(await executionState(oldId)).toMatchObject({
    cost_status: "CONFIRMED",
    actual_cost_micro_usd: "436",
  });
});
