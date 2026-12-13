import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { readFile } from "node:fs/promises";
import { parseEnv } from "node:util";
import { Client } from "pg";
import { GetObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { clients, seed, queues, localUrl, Bucket } from "./services.mjs";
import { gateway } from "./gateway.mjs";
import { pollLocalQueue } from "./queue-poll.mts";
import {
  audioEnvironment,
  geminiKeyFrom,
  openRouterKeyFrom,
  runWorkerLoop,
  voiceDesignEnvironment,
  workerEnvironment,
  workerProvider,
} from "./worker-loop.mts";
import { checkEncoding, generateMockAudio } from "./audio.mjs";

// The bundle reads its local dialogue switches when it loads, so it is loaded
// on first use, after each command has set its environment.
let loading;
const worker = async (event) => {
  loading ??= import("../build/lambda/worker/index.cjs");
  const bundle = await loading;
  return (bundle.handler ?? bundle.default.handler)(event);
};
const tick = () =>
  worker({
    source: "film-assets.scheduler",
    schema_version: 1,
    environment: "dev",
  });
async function identityTest() {
  const g = await gateway();
  try {
    assert.deepEqual(await (await fetch(g.issuer + "/health")).json(), {
      status: "ok",
    });
    for (const [claims, status] of [
      [{ iss: "https://wrong.invalid" }, 401],
      [{ exp: 1 }, 401],
      [{ client_id: "other" }, 401],
      [{ token_use: "id" }, 401],
      [{ scope: "other" }, 403],
    ]) {
      const response = await fetch(g.issuer + "/v1/me", {
        headers: { Authorization: "Bearer " + (await g.sign(claims)) },
      });
      assert.equal(response.status, status);
    }
    const token = await g.sign();
    assert.equal(
      (
        await fetch(g.issuer + "/v1/me", {
          headers: {
            Authorization:
              "Bearer " +
              token.slice(0, token.lastIndexOf(".") + 1) +
              "invalid",
          },
        })
      ).status,
      401,
    );
    const preflight = await fetch(g.issuer + "/v1/me", {
      method: "OPTIONS",
      headers: { Origin: "http://localhost:3000" },
    });
    assert.equal(
      preflight.headers.get("access-control-allow-origin"),
      "http://localhost:3000",
    );
  } finally {
    await g.close();
  }
}

async function bundledApiTest() {
  const endpoint = "http://127.0.0.1:5001";
  const token = await (
    await fetch(endpoint + "/local/token", {
      method: "POST",
      headers: { "X-Local-Test": "1" },
    })
  ).text();
  const headers = {
    Authorization: "Bearer " + token,
    "Content-Type": "application/json",
  };
  const me = await fetch(endpoint + "/v1/me", { headers });
  assert.equal(me.status, 200);
  const { org_id } = await me.json();
  const projects = endpoint + "/v1/orgs/" + org_id + "/projects";
  const created = await fetch(projects, {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "Gateway " + randomUUID() }),
  });
  assert.equal(created.status, 201);
  const page = await fetch(projects + "?limit=1", { headers });
  assert.equal(page.status, 200);
  assert.equal((await page.json()).items.length, 1);
  const org = endpoint + "/v1/orgs/" + org_id;
  const input = {
    service: "tts",
    model: "mock-tts-v1",
    input: { text: "Local gateway estimate", voice_id: "mock-narrator" },
    project_id: (await created.json()).id,
  };
  const estimate = await fetch(org + "/estimates", {
    method: "POST",
    headers,
    body: JSON.stringify(input),
  });
  assert.equal(estimate.status, 200);
  assert.deepEqual(await estimate.json(), {
    estimated_credits: "2",
    max_credits: "3",
    pricing_version: 1,
  });
  const stale = await fetch(org + "/jobs", {
    method: "POST",
    headers: { ...headers, "Idempotency-Key": randomUUID() },
    body: JSON.stringify({ ...input, max_authorized_credits: "1" }),
  });
  // Historical scenarios can already occupy this account's active slot.
  assert.equal(stale.status, 409);
  assert.ok(
    ["ESTIMATE_CHANGED", "ACTIVE_JOB_LIMIT"].includes(
      (await stale.json()).error.code,
    ),
  );
}

async function queueTest(sqs) {
  const { main, dlq } = await queues(sqs, "probe-" + randomUUID());
  process.env.SQS_GENERATION_ARN = main.arn;
  process.env.SQS_DLQ_ARN = dlq.arn;
  try {
    await sqs.sendMessage({
      QueueUrl: main.QueueUrl,
      MessageBody: JSON.stringify({ schema_version: 1, job_id: randomUUID() }),
    });
    let failures = 0,
      deadLetters = 0;
    for (let i = 0; i < 16 && deadLetters < 2; i++) {
      try {
        await pollLocalQueue(sqs, main, worker);
      } catch (e) {
        assert.match(e.message, /Generation handling is disabled/);
        failures++;
      }
      try {
        await pollLocalQueue(sqs, dlq, worker);
      } catch (e) {
        assert.match(e.message, /Dead-letter handling is disabled/);
        deadLetters++;
      }
      await delay(1100);
    }
    assert.ok(failures >= 2, "expected queue redelivery");
    assert.equal(deadLetters, 2, "failed DLQ handler must retain its message");
  } finally {
    for (const q of [main, dlq])
      await sqs.deleteQueue({ QueueUrl: q.QueueUrl });
  }
}
async function storageTest(s3) {
  const Key = "probe/" + randomUUID() + "/original.wav",
    Body = generateMockAudio();
  const checksum = createHash("sha256").update(Body).digest("base64");
  const put = { Bucket, Key, Body, IfNoneMatch: "*", ChecksumSHA256: checksum };
  await s3.putObject(put);
  try {
    await assert.rejects(
      s3.putObject(put),
      (e) => e.$metadata?.httpStatusCode === 412,
    );
    assert.equal(
      (await s3.headObject({ Bucket, Key })).ContentLength,
      Body.length,
    );
    assert.ok(
      (
        await s3.listObjectsV2({ Bucket, Prefix: Key, MaxKeys: 1 })
      ).Contents.some((obj) => obj.Key === Key),
    );
    const url = localUrl(
      await getSignedUrl(s3, new GetObjectCommand({ Bucket, Key }), {
        expiresIn: 60,
      }),
    );
    const response = await fetch(url, {
      headers: { Range: "bytes=0-3" },
      redirect: "error",
    });
    assert.equal(response.status, 206);
    assert.equal(await response.text(), "RIFF");
    const all = await s3.getObject({ Bucket, Key });
    assert.equal(
      createHash("sha256")
        .update(await all.Body.transformToByteArray())
        .digest("base64"),
      checksum,
    );
  } finally {
    await s3.deleteObject({ Bucket, Key });
  }
  await assert.rejects(
    s3.headObject({ Bucket, Key }),
    (e) => e.$metadata?.httpStatusCode === 404,
  );
}
async function notifications(c) {
  const { TopicArn } = await c.sns.createTopic({
    Name: "probe-" + randomUUID(),
  });
  const { QueueUrl } = await c.sqs.createQueue({
    QueueName: "probe-" + randomUUID(),
  });
  localUrl(QueueUrl);
  try {
    const { Attributes } = await c.sqs.getQueueAttributes({
      QueueUrl,
      AttributeNames: ["QueueArn"],
    });
    await c.sqs.setQueueAttributes({
      QueueUrl,
      Attributes: {
        Policy: JSON.stringify({
          Version: "2012-10-17",
          Statement: [
            {
              Effect: "Allow",
              Principal: { Service: "sns.amazonaws.com" },
              Action: "sqs:SendMessage",
              Resource: Attributes.QueueArn,
              Condition: { ArnEquals: { "aws:SourceArn": TopicArn } },
            },
          ],
        }),
      },
    });
    await c.sns.subscribe({
      TopicArn,
      Protocol: "sqs",
      Endpoint: Attributes.QueueArn,
      Attributes: { RawMessageDelivery: "true" },
    });
    await c.sns.publish({ TopicArn, Message: "local-alert" });
    for (let i = 0; i < 10; i++) {
      if (
        (await c.sqs.receiveMessage({ QueueUrl })).Messages?.some(
          (m) =>
            m.Body === "local-alert" ||
            (m.Body.startsWith("{") &&
              JSON.parse(m.Body).Message === "local-alert"),
        )
      )
        return;
      await delay(250);
    }
    throw Error("SNS delivery missing");
  } finally {
    await c.sns.deleteTopic({ TopicArn });
    await c.sqs.deleteQueue({ QueueUrl });
  }
}
async function test() {
  for (const url of [
    undefined,
    "https://sqs.ap-southeast-2.amazonaws.com",
    "https://user@127.0.0.1:9297",
  ])
    assert.throws(() => localUrl(url));
  process.env.AWS_PROFILE = "synthetic-canary";
  await assert.rejects(clients(), /Unsafe/);
  delete process.env.AWS_PROFILE;
  const c = await clients();
  await seed(c);
  await seed(c);
  const pg = new Client({
    host: "127.0.0.1",
    port: 55433,
    user: "film_local",
    password: "film_local",
    database: "film_local",
  });
  await pg.connect();
  try {
    assert.match(
      (await pg.query("SHOW server_version")).rows[0].server_version,
      /^17\./,
    );
  } finally {
    await pg.end();
  }
  assert.deepEqual(await (await fetch("http://127.0.0.1:5001/health")).json(), {
    status: "ok",
  });
  await identityTest();
  await bundledApiTest();
  checkEncoding();
  await tick();
  assert.equal(
    (
      await c.ssm.getParameter({
        Name: "/film-assets/local/secrets/example",
        WithDecryption: true,
      })
    ).Parameter.Value,
    "dummy",
  );
  assert.equal(
    (
      await c.secrets.getSecretValue({
        SecretId: "film-assets-local/cognito/google",
      })
    ).SecretString,
    "dummy",
  );
  await storageTest(c.s3);
  await queueTest(c.sqs);
  await notifications(c);
  console.log("Phase 1B local integration passed");
}
// Runs the local Worker until Ctrl-C. A dialogue job needs one message per
// provider call plus one for its output, so a single poll cannot finish it.
async function runWorker() {
  const provider = workerProvider(process.argv, process.env);
  const voiceDesign = voiceDesignEnvironment(process.env);
  const audio = audioEnvironment(process.env);
  if (audio.LOCAL_AUDIO_PROVIDER === "openrouter")
    process.env.OPENROUTER_API_KEY = openRouterKeyFrom(
      await readFile(new URL("../.env", import.meta.url), "utf8").catch(
        () => undefined,
      ),
    );
  else delete process.env.OPENROUTER_API_KEY;
  if (
    provider === "gemini" ||
    voiceDesign.LOCAL_VOICE_DESIGN_PROVIDER === "gemini"
  )
    process.env.GEMINI_API_KEY = geminiKeyFrom(
      await readFile(new URL("../.env", import.meta.url), "utf8").catch(
        () => undefined,
      ),
    );
  else delete process.env.GEMINI_API_KEY;
  Object.assign(process.env, workerEnvironment(provider), voiceDesign, audio);
  const { sqs } = await clients();
  const { main, dlq } = await queues(sqs, "film-local");
  process.env.SQS_GENERATION_ARN = main.arn;
  process.env.SQS_DLQ_ARN = dlq.arn;
  let stopping = false;
  const stop = () => {
    stopping = true;
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  const log = (entry) => console.log(JSON.stringify(entry));
  log({
    event: "local_worker_started",
    provider,
    ceiling_micro_usd: process.env.LOCAL_DIALOGUE_MAX_MICRO_USD ?? "5000000",
    voice_design: voiceDesign.LOCAL_VOICE_DESIGN_WORKER_ENABLED === "true",
    voice_provider: voiceDesign.LOCAL_VOICE_DESIGN_PROVIDER,
    sfx: audio.LOCAL_SFX_WORKER_ENABLED === "true",
    bgm: audio.LOCAL_BGM_WORKER_ENABLED === "true",
    audio_provider: audio.LOCAL_AUDIO_PROVIDER,
  });
  try {
    await runWorkerLoop({
      tick,
      pollMain: () => pollLocalQueue(sqs, main, worker),
      pollDeadLetters: () => pollLocalQueue(sqs, dlq, worker),
      stopped: () => stopping,
      wait: delay,
      log,
    });
  } finally {
    delete process.env.GEMINI_API_KEY;
    delete process.env.OPENROUTER_API_KEY;
    sqs.destroy();
    log({ event: "local_worker_stopped" });
  }
}

switch (process.argv[2]) {
  case "seed":
    await seed(await clients());
    break;
  case "tick":
    process.env.LOCAL_DISPATCH_MAINTENANCE = "true";
    await tick();
    break;
  case "gemini-queue": {
    const port = process.argv[3];
    if (!/^[0-9]{4,5}$/.test(port ?? ""))
      throw Error("Expected the Gemini scratch gateway port");
    const { sqs } = await clients();
    await queues(sqs, "film-local-gemini-" + port);
    sqs.destroy();
    break;
  }
  case "poll-gemini": {
    const [port, job, ceiling] = process.argv.slice(3);
    if (
      !/^[0-9]{4,5}$/.test(port ?? "") ||
      !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(job ?? "") ||
      !/^[1-9][0-9]{0,18}$/.test(ceiling ?? "")
    )
      throw Error(
        "Expected the Gemini scratch port, authorized job ID and ceiling in micro-USD",
      );
    const key = parseEnv(
      await readFile(new URL("../.env", import.meta.url), "utf8"),
    ).GEMINI_API_KEY;
    if (!key) throw Error("Gemini key is unavailable");
    const { sqs } = await clients();
    const { main } = await queues(sqs, "film-local-gemini-" + port);
    process.env.SQS_GENERATION_ARN = main.arn;
    process.env.LOCAL_MOCK_WORKER_ENABLED = "true";
    process.env.LOCAL_GEMINI_JOB_ID = job;
    process.env.LOCAL_GEMINI_MAX_MICRO_USD = ceiling;
    process.env.GEMINI_API_KEY = key;
    try {
      const received = await pollLocalQueue(sqs, main, (event) => {
        if (JSON.parse(event.Records[0].body).job_id !== job)
          throw Error(
            "Queue delivery does not match the authorized Gemini job",
          );
        return worker(event);
      });
      if (!received) throw Error("The scratch generation queue is empty");
    } finally {
      delete process.env.GEMINI_API_KEY;
      delete process.env.LOCAL_GEMINI_JOB_ID;
      delete process.env.LOCAL_GEMINI_MAX_MICRO_USD;
      sqs.destroy();
    }
    break;
  }
  case "poll": {
    const { sqs } = await clients();
    const { main, dlq } = await queues(sqs, "film-local");
    process.env.SQS_GENERATION_ARN = main.arn;
    process.env.SQS_DLQ_ARN = dlq.arn;
    const results = await Promise.allSettled([
      pollLocalQueue(sqs, main, worker),
      pollLocalQueue(sqs, dlq, worker),
    ]);
    for (const result of results)
      if (result.status === "rejected") throw result.reason;
    break;
  }
  case "worker":
    await runWorker();
    break;
  case "test":
    await test();
    break;
  default:
    throw Error("Unknown harness command");
}
