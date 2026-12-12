// Voice design through lib/backend.ts in local mode: the requests sent to the real API (shared API contract in
// docs/plans/phase-6-voice-design.md) and the answers given back to the pages. Its own process, so the mode is set
// before the app's modules load.
import assert from "node:assert/strict";
import test from "node:test";

process.env.NEXT_PUBLIC_AUTH_MODE = "local";

const { handle, voiceDesignRequest } = await import("../lib/backend");
const { localCatalog } = await import("../lib/gemini-tts");

const ORG = "20000000-0000-4000-8000-000000000001";
const VOICE = "60000000-0000-4000-8000-000000000004";
const JOB = "40000000-0000-4000-8000-000000000020";

type Sent = { path: string; method?: string; body?: any; headers?: any };

async function call(
  method: string,
  path: string,
  body?: any,
  reply: (sent: Sent) => { status: number; data: any } = () => ({
    status: 200,
    data: {},
  }),
) {
  const sent: Sent[] = [];
  const res = await handle({
    method,
    path,
    headers: { Authorization: "Bearer t", "Idempotency-Key": "k-1" },
    body,
    fetchRaw: async (p, opts) => {
      const s = { path: p, ...opts };
      sent.push(s);
      return reply(s);
    },
  });
  return { res, sent };
}

const designBody = {
  service: "voice_design",
  name: "Ember",
  description: "A warm, low voice with a soft Irish lilt.",
  gender: "female",
  language_code: "en-IE",
  base_voice: "kore",
  variants: 2,
  model: "not-sent",
};

const remoteCatalog = {
  services: [
    { service: "tts", enabled: true, models: [{ id: "remote-tts" }] },
    {
      service: "voice_design",
      enabled: true,
      models: [
        {
          id: "gemini-3.8-flash-tts",
          billing_unit: "voice",
          credits_per_unit: "1200",
          limits: { max_variants: 3 },
        },
      ],
    },
  ],
};

test("voiceDesignRequest keeps the contract's fields and spells built-in base voices officially", () => {
  assert.deepEqual(voiceDesignRequest(designBody), {
    service: "voice_design",
    name: "Ember",
    description: "A warm, low voice with a soft Irish lilt.",
    gender: "female",
    language_code: "en-IE",
    base_voice: "Kore",
    variants: 2,
  });
  const designed = voiceDesignRequest({
    ...designBody,
    gender: "",
    base_voice: "voice_abc",
    project_id: "p-1",
  });
  assert.equal(designed.base_voice, "voice_abc");
  assert.equal("gender" in designed, false);
  assert.equal(designed.project_id, "p-1");
});

test("catalog: the fixed TTS catalog plus the backend's voice design service", async () => {
  const { res, sent } = await call(
    "GET",
    `/v1/orgs/${ORG}/catalog`,
    undefined,
    () => ({ status: 200, data: remoteCatalog }),
  );
  assert.equal(sent[0].path, `/v1/orgs/${ORG}/catalog`);
  assert.deepEqual(res.data.services[0], localCatalog().services[0]);
  assert.equal(res.data.services.length, 2);
  assert.equal(res.data.services[1].service, "voice_design");
  assert.equal(res.data.services[1].models[0].credits_per_unit, "1200");
});

test("catalog: without the backend route, the fixed catalog alone", async () => {
  const { res } = await call(
    "GET",
    `/v1/orgs/${ORG}/catalog`,
    undefined,
    () => ({
      status: 404,
      data: { error: { code: "NOT_FOUND", message: "Not found" } },
    }),
  );
  assert.equal(res.status, 200);
  assert.deepEqual(res.data, localCatalog());
});

test("estimate: voice design is sent as the backend's request and answered in the UI's shape", async () => {
  const { res, sent } = await call(
    "POST",
    `/v1/orgs/${ORG}/estimates`,
    designBody,
    () => ({
      status: 200,
      data: {
        estimated_credits: "2400",
        max_credits: "2400",
        pricing_version: 3,
        per_item_credits: "1200",
        variants: 2,
      },
    }),
  );
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].body, voiceDesignRequest(designBody));
  assert.equal(sent[0].headers["Idempotency-Key"], undefined);
  assert.deepEqual(res.data, {
    estimated_credits: "2400",
    maximum_credits: "2400",
    estimated_output_ms: null,
    per_item_credits: "1200",
    variants: 2,
  });
});

test("job: max_authorized_credits as a string and the Idempotency-Key are sent", async () => {
  const { res, sent } = await call(
    "POST",
    `/v1/orgs/${ORG}/jobs`,
    { ...designBody, max_authorized_credits: 2400 },
    () => ({
      status: 202,
      data: {
        job_id: JOB,
        status: "ACCEPTED",
        reserved_credits: "2400",
        service: "voice_design",
      },
    }),
  );
  assert.equal(sent[0].path, `/v1/orgs/${ORG}/jobs`);
  assert.deepEqual(sent[0].body, {
    ...voiceDesignRequest(designBody),
    max_authorized_credits: "2400",
  });
  assert.equal(sent[0].headers["Idempotency-Key"], "k-1");
  assert.equal(res.status, 202);
  assert.deepEqual(res.data, {
    job_id: JOB,
    status: "ACCEPTED",
    reserved_credits: "2400",
    service: "voice_design",
  });
});

test("errors: voice design gets its own wording; voice limits keep their codes", async () => {
  const fails =
    (code: string, status = 400) =>
    async () =>
      call("POST", `/v1/orgs/${ORG}/estimates`, designBody, () => ({
        status,
        data: { error: { code, message: "backend text", request_id: "r-1" } },
      }));
  const invalid = (await fails("INVALID_REQUEST")()).res.data.error;
  assert.equal(invalid.code, "VALIDATION_FAILED");
  assert.match(invalid.message, /name, the description and the language/);
  assert.doesNotMatch(invalid.message, /voice and style/);
  const base = (await fails("BASE_VOICE_UNAVAILABLE")()).res.data.error;
  assert.equal(base.code, "VALIDATION_FAILED");
  assert.match(base.message, /base voice/);
  const cap = (await fails("ORG_VOICE_LIMIT", 409)()).res;
  assert.equal(cap.status, 409);
  assert.equal(cap.data.error.code, "ORG_VOICE_LIMIT");
  const busy = (await fails("ACTIVE_JOB_LIMIT", 409)()).res.data.error;
  assert.equal(busy.code, "ACTIVE_JOB_EXISTS");
});

test("voices: the list passes scope, status and job_id through", async () => {
  const listed = {
    voices: [{ id: VOICE, voice_id: "voice_x", status: "candidate" }],
    org_voice_count: 4,
    org_voice_cap: 50,
  };
  const { res, sent } = await call(
    "GET",
    `/v1/orgs/${ORG}/voices?scope=org&job_id=${JOB}&ignored=1`,
    undefined,
    () => ({ status: 200, data: listed }),
  );
  assert.equal(sent[0].path, `/v1/orgs/${ORG}/voices?scope=org&job_id=${JOB}`);
  assert.deepEqual(res.data, listed);
  const status = await call("GET", `/v1/orgs/${ORG}/voices?status=trashed`);
  assert.equal(status.sent[0].path, `/v1/orgs/${ORG}/voices?status=trashed`);
});

test("voices: preview links are made playable in local mode", async () => {
  const { res, sent } = await call(
    "GET",
    `/v1/orgs/${ORG}/voices/${VOICE}/preview-url`,
    undefined,
    () => ({
      status: 200,
      data: {
        url: "https://127.0.0.1:9297/bucket/sample.wav?X-Amz-Signature=s",
        expires_at: "2026-12-12T00:15:00Z",
      },
    }),
  );
  assert.equal(sent[0].path, `/v1/orgs/${ORG}/voices/${VOICE}/preview-url`);
  assert.equal(res.data.url, "/s3-local/bucket/sample.wav?X-Amz-Signature=s");
});

test("voices: rename is a PATCH with the name; pick, trash, restore and keep are POSTs", async () => {
  const rename = await call("PATCH", `/v1/orgs/${ORG}/voices/${VOICE}`, {
    name: "Radio host",
    status: "ignored",
  });
  assert.equal(rename.sent[0].method, "PATCH");
  assert.deepEqual(rename.sent[0].body, { name: "Radio host" });
  for (const action of ["pick", "trash", "restore", "keep"]) {
    const { sent, res } = await call(
      "POST",
      `/v1/orgs/${ORG}/voices/${VOICE}/${action}`,
      undefined,
      () => ({ status: 200, data: { id: VOICE } }),
    );
    assert.equal(sent[0].path, `/v1/orgs/${ORG}/voices/${VOICE}/${action}`);
    assert.equal(sent[0].method, "POST");
    assert.equal(sent[0].body, undefined);
    assert.deepEqual(res.data, { id: VOICE });
  }
  const unknown = await call("POST", `/v1/orgs/${ORG}/voices/${VOICE}/explode`);
  assert.equal(unknown.sent.length, 0);
  assert.equal(unknown.res.status, 404);
});

test("admin: Studio voice actions use /v1/admin/voices", async () => {
  const rename = await call("POST", `/v1/admin/voices/${VOICE}/rename`, {
    name: "Studio Narrator",
  });
  assert.equal(rename.sent[0].path, `/v1/admin/voices/${VOICE}/rename`);
  assert.deepEqual(rename.sent[0].body, { name: "Studio Narrator" });
  const keep = await call("POST", `/v1/admin/voices/${VOICE}/keep`);
  assert.equal(keep.sent[0].body, undefined);
  const list = await call("GET", "/v1/admin/voices?status=trashed");
  assert.equal(list.sent[0].path, "/v1/admin/voices?status=trashed");
});

test("me: is_admin from /v1/me reaches the session, so admins can manage Studio voices", async () => {
  const me = (isAdmin: unknown) =>
    call("GET", "/v1/me", undefined, (sent) =>
      sent.path === "/v1/me"
        ? {
            status: 200,
            data: {
              id: "u-1",
              org_id: ORG,
              email: "a@example.com",
              is_admin: isAdmin,
            },
          }
        : {
            status: 200,
            data: { items: [{ id: ORG, name: "Mine", role: "OWNER" }] },
          },
    );
  const admin = (await me(true)).res.data;
  assert.deepEqual(admin.user, {
    id: "u-1",
    email: "a@example.com",
    is_admin: true,
  });
  assert.equal(admin.organizations[0].kind, "personal");
  assert.equal((await me(false)).res.data.user.is_admin, false);
  assert.equal((await me(undefined)).res.data.user.is_admin, false);
});

test("jobs: a voice design job's variants pass through; other jobs have none", async () => {
  const job = (o: any = {}) => ({
    id: JOB,
    service: "voice_design",
    status: "COMPLETED",
    project_id: null,
    reserved_credits: "3600",
    charged_credits: "2400",
    safe_error_code: null,
    created_at: "2026-12-12T00:00:00Z",
    ...o,
  });
  const one = await call(
    "GET",
    `/v1/orgs/${ORG}/jobs/${JOB}`,
    undefined,
    () => ({
      status: 200,
      data: job({ variants: 3 }),
    }),
  );
  assert.equal(one.sent[0].path, `/v1/orgs/${ORG}/jobs/${JOB}`);
  assert.equal(one.res.data.variants, 3);
  const list = await call("GET", `/v1/orgs/${ORG}/jobs`, undefined, () => ({
    status: 200,
    data: {
      items: [job({ variants: 2 }), job({ id: "tts-1", service: "tts" })],
      next_cursor: null,
    },
  }));
  assert.equal(list.res.data.items[0].variants, 2);
  assert.equal("variants" in list.res.data.items[1], false);
});

test("errors: a Studio voice through the org routes is read-only", async () => {
  const { res } = await call(
    "POST",
    `/v1/orgs/${ORG}/voices/${VOICE}/trash`,
    undefined,
    () => ({
      status: 403,
      data: {
        error: {
          code: "VOICE_READ_ONLY",
          message: "Global voices are managed by administrators",
          request_id: "r-1",
        },
      },
    }),
  );
  assert.equal(res.status, 403);
  assert.equal(res.data.error.code, "VOICE_READ_ONLY");
  assert.equal(res.data.error.message, "Studio voices are read-only.");
});
