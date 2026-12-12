/* eslint-disable @typescript-eslint/no-explicit-any -- test fakes and spec-shaped fixtures */
// The voices API (services/voice-design/routes.ts): list, get, preview-url,
// rename, pick, trash, restore and keep under /v1/orgs/:orgId/voices.
import { beforeEach, expect, test, vi } from "vitest";
import { V, orgPath, voiceWorld } from "../helpers/voices.helpers.js";
import { sqlError } from "../helpers/fake-pool.js";

beforeEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const ids = (body: any) => body.voices.map((v: any) => v.id).sort();
const VOICE_FIELDS = [
  "base_voice",
  "candidate_until",
  "created_at",
  "description",
  "expires_at",
  "expiry_notified_at",
  "gender",
  "has_preview",
  "id",
  "job_id",
  "keepalive_requested_at",
  "language_code",
  "last_used_at",
  "name",
  "ordinal",
  "picked_at",
  "purge_after",
  "scope",
  "status",
  "voice_id",
];

// ---- List ---------------------------------------------------------------------

test("the list shows the org's own voices and active global voices, with the count and cap", async () => {
  const w = voiceWorld();
  const res = await w.call({ path: orgPath("/voices") });
  expect(res.status).toBe(200);
  expect(ids(res.body)).toEqual(
    [
      V.CAND1,
      V.CAND2,
      V.ACTIVE,
      V.TRASHED,
      V.NOTIFIED,
      V.NO_PREVIEW,
      V.GLOBAL,
    ].sort(),
  );
  expect(res.body.org_voice_count).toBe(6);
  expect(res.body.org_voice_cap).toBe(50);
  expect(Object.keys(res.body.voices[0]).sort()).toEqual(VOICE_FIELDS);
  const read = w.voiceReads().find((c) => /ORDER BY/.test(c.text))!;
  expect(read.values?.[0]).toBe(V.ORG);
  expect(read.text).toMatch(/scope = 'GLOBAL' AND status = 'ACTIVE'/);
});

test("the list filters by scope, status and job", async () => {
  const w = voiceWorld();
  const own = await w.call({
    path: orgPath("/voices"),
    query: { scope: "org" },
  });
  expect(own.body.voices.every((v: any) => v.scope === "org")).toBe(true);
  expect(own.body.voices).toHaveLength(6);
  const global = await w.call({
    path: orgPath("/voices"),
    query: { scope: "global" },
  });
  expect(ids(global.body)).toEqual([V.GLOBAL]);
  const trashed = await w.call({
    path: orgPath("/voices"),
    query: { status: "trashed" },
  });
  expect(ids(trashed.body)).toEqual([V.TRASHED]);
  const byJob = await w.call({
    path: orgPath("/voices"),
    query: { job_id: V.JOB },
  });
  expect(ids(byJob.body)).toEqual([V.CAND1, V.CAND2].sort());
});

test("a bad list filter is rejected with INVALID_REQUEST", async () => {
  const w = voiceWorld();
  const queries: Record<string, string>[] = [
    { scope: "everyone" },
    { status: "deleted" },
    { job_id: "not-a-uuid" },
  ];
  for (const query of queries) {
    const res = await w.call({ path: orgPath("/voices"), query });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("INVALID_REQUEST");
  }
});

test("another org's voices path is refused before any voice is read", async () => {
  const w = voiceWorld();
  for (const path of [
    orgPath("/voices", V.OTHER_ORG),
    orgPath(`/voices/${V.FOREIGN}`, V.OTHER_ORG),
    orgPath(`/voices/${V.FOREIGN}/preview-url`, V.OTHER_ORG),
  ]) {
    const res = await w.call({ path });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("FORBIDDEN");
  }
  const trash = await w.call({
    method: "POST",
    path: orgPath(`/voices/${V.FOREIGN}/trash`, V.OTHER_ORG),
  });
  expect(trash.status).toBe(403);
  expect(w.voiceReads()).toHaveLength(0);
  expect(w.functionCalls()).toHaveLength(0);
});

test("a caller without a valid token gets 401", async () => {
  const w = voiceWorld({ claims: { sub: "x" } });
  const res = await w.call({ path: orgPath("/voices") });
  expect(res.status).toBe(401);
  expect(res.body.error.code).toBe("UNAUTHENTICATED");
});

// ---- Get ----------------------------------------------------------------------

test("get returns the org's own voice and an active global voice", async () => {
  const w = voiceWorld();
  const own = await w.call({ path: orgPath(`/voices/${V.ACTIVE}`) });
  expect(own.status).toBe(200);
  expect(own.body).toMatchObject({ id: V.ACTIVE, scope: "org" });
  expect(Object.keys(own.body).sort()).toEqual(VOICE_FIELDS);
  const global = await w.call({ path: orgPath(`/voices/${V.GLOBAL}`) });
  expect(global.status).toBe(200);
  expect(global.body).toMatchObject({
    id: V.GLOBAL,
    scope: "global",
    job_id: null,
  });
});

test("ordinal is the 1-based variant number: stored 0 and 1 are returned as 1 and 2, GLOBAL as null", async () => {
  const w = voiceWorld();
  expect([w.find(V.CAND1)!.ordinal, w.find(V.CAND2)!.ordinal]).toEqual([0, 1]);
  const ordinals = (body: any) =>
    Object.fromEntries(body.voices.map((v: any) => [v.id, v.ordinal]));
  const byJob = await w.call({
    path: orgPath("/voices"),
    query: { job_id: V.JOB },
  });
  expect(ordinals(byJob.body)).toEqual({ [V.CAND1]: 1, [V.CAND2]: 2 });
  const all = await w.call({ path: orgPath("/voices") });
  expect(ordinals(all.body)[V.GLOBAL]).toBeNull();
  const one = await w.call({ path: orgPath(`/voices/${V.CAND1}`) });
  expect(one.body.ordinal).toBe(1);
  const global = await w.call({ path: orgPath(`/voices/${V.GLOBAL}`) });
  expect(global.body.ordinal).toBeNull();
  // The sample key keeps the stored ordinal: variant 2 is stored ordinal 1.
  await w.call({ path: orgPath(`/voices/${V.CAND2}/preview-url`) });
  expect(w.signWav).toHaveBeenCalledWith(
    `org/${V.ORG}/jobs/${V.JOB}/attempts/${V.ATTEMPT}/variants/2/sample.wav`,
  );
  const pick = await w.call({
    method: "POST",
    path: orgPath(`/voices/${V.CAND1}/pick`),
  });
  expect(pick.body.kept).toMatchObject({ id: V.CAND1, ordinal: 1 });
  expect(pick.body.deleted_ids).toEqual([V.CAND2]);
});

test("get hides another org's voice, a trashed global voice and unknown ids", async () => {
  const w = voiceWorld();
  for (const id of [V.FOREIGN, V.GLOBAL_TRASHED, V.MISSING]) {
    const res = await w.call({ path: orgPath(`/voices/${id}`) });
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe("NOT_FOUND");
  }
  const bad = await w.call({ path: orgPath("/voices/nope") });
  expect(bad.status).toBe(400);
});

// ---- Preview URL --------------------------------------------------------------

test("preview-url signs a short-lived link to the org voice's sample", async () => {
  const w = voiceWorld();
  const before = Date.now();
  const res = await w.call({ path: orgPath(`/voices/${V.CAND2}/preview-url`) });
  expect(res.status).toBe(200);
  const key = `org/${V.ORG}/jobs/${V.JOB}/attempts/${V.ATTEMPT}/variants/2/sample.wav`;
  expect(w.signWav).toHaveBeenCalledWith(key);
  expect(res.body.url).toBe(`https://signer.test/bucket/${key}?sig=1`);
  const expires = Date.parse(res.body.expires_at);
  expect(expires).toBeGreaterThanOrEqual(before + 299_000);
  expect(expires).toBeLessThanOrEqual(Date.now() + 301_000);
  expect(res.headers["cache-control"]).toBe("private, no-store");
});

test("preview-url signs a global voice's sample for any org", async () => {
  const w = voiceWorld();
  const res = await w.call({
    path: orgPath(`/voices/${V.GLOBAL}/preview-url`),
  });
  expect(res.status).toBe(200);
  expect(w.signWav).toHaveBeenCalledWith(
    "global/voices/voice_global1/sample.wav",
  );
});

test("preview-url refuses voices without a playable preview", async () => {
  const w = voiceWorld();
  for (const id of [
    V.NO_PREVIEW,
    V.TRASHED,
    V.FOREIGN,
    V.GLOBAL_TRASHED,
    V.MISSING,
  ]) {
    const res = await w.call({ path: orgPath(`/voices/${id}/preview-url`) });
    expect(res.status).toBe(404);
  }
  expect(w.signWav).not.toHaveBeenCalled();
});

test("preview-url never signs a key outside the voice's own layout", async () => {
  const w = voiceWorld();
  w.find(V.ACTIVE)!.preview_key = `org/${V.OTHER_ORG}/secret.wav`;
  const res = await w.call({
    path: orgPath(`/voices/${V.ACTIVE}/preview-url`),
  });
  expect(res.status).toBe(404);
  expect(w.signWav).not.toHaveBeenCalled();
});

test("preview-url answers 503 when no signer is configured", async () => {
  const w = voiceWorld({ signWav: null });
  const res = await w.call({ path: orgPath(`/voices/${V.CAND1}/preview-url`) });
  expect(res.status).toBe(503);
  expect(res.body.error.code).toBe("UNAVAILABLE");
});

// ---- Rename -------------------------------------------------------------------

test("rename trims the name and returns the renamed voice", async () => {
  const w = voiceWorld();
  const res = await w.call({
    method: "PATCH",
    path: orgPath(`/voices/${V.ACTIVE}`),
    body: { name: "  Night reader  " },
  });
  expect(res.status).toBe(200);
  expect(res.body).toMatchObject({ id: V.ACTIVE, name: "Night reader" });
  const [fn] = w.functionCalls();
  expect(fn.text).toMatch(/rename_voice/);
  expect(fn.values).toEqual([V.ORG, V.ACTIVE, "Night reader"]);
  expect(fn.via).toBe("client");
});

test("rename rejects an empty, too long or extra-field body", async () => {
  const w = voiceWorld();
  for (const body of [
    { name: "   " },
    { name: "x".repeat(61) },
    { name: "ok", extra: 1 },
    {},
  ]) {
    const res = await w.call({
      method: "PATCH",
      path: orgPath(`/voices/${V.ACTIVE}`),
      body,
    });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("INVALID_REQUEST");
  }
  expect(w.functionCalls()).toHaveLength(0);
});

test("a global voice cannot be renamed by an org", async () => {
  const w = voiceWorld();
  const res = await w.call({
    method: "PATCH",
    path: orgPath(`/voices/${V.GLOBAL}`),
    body: { name: "Mine now" },
  });
  expect(res.status).toBe(403);
  expect(res.body.error.code).toBe("VOICE_READ_ONLY");
  expect(w.find(V.GLOBAL)!.out.name).toBe("Ember");
});

test("renaming another org's voice through your own org answers 404", async () => {
  const w = voiceWorld();
  const res = await w.call({
    method: "PATCH",
    path: orgPath(`/voices/${V.FOREIGN}`),
    body: { name: "Mine now" },
  });
  expect(res.status).toBe(404);
  expect(w.find(V.FOREIGN)!.out.name).toBe("Not yours");
});

test("the database's invalid voice name maps to INVALID_REQUEST", async () => {
  const w = voiceWorld();
  w.fake.respond(/^SELECT rename_voice\(/, sqlError("invalid voice name"));
  const res = await w.call({
    method: "PATCH",
    path: orgPath(`/voices/${V.ACTIVE}`),
    body: { name: "Fine" },
  });
  expect(res.status).toBe(400);
  expect(res.body.error.code).toBe("INVALID_REQUEST");
});

test("an unexpected database error is a 500 without details", async () => {
  const w = voiceWorld();
  w.fake.respond(/^SELECT trash_voice\(/, sqlError("deadlock detected"));
  const res = await w.call({
    method: "POST",
    path: orgPath(`/voices/${V.ACTIVE}/trash`),
  });
  expect(res.status).toBe(500);
  expect(res.body.error.code).toBe("INTERNAL_ERROR");
  expect(JSON.stringify(res.body)).not.toMatch(/deadlock/);
});

test("only an OWNER may change voices", async () => {
  const w = voiceWorld({ role: "MEMBER" });
  const res = await w.call({
    method: "POST",
    path: orgPath(`/voices/${V.ACTIVE}/trash`),
  });
  expect(res.status).toBe(403);
  expect(w.functionCalls()).toHaveLength(0);
});

// ---- Pick ---------------------------------------------------------------------

test("pick keeps one candidate and reports the others as deleted", async () => {
  const w = voiceWorld();
  const res = await w.call({
    method: "POST",
    path: orgPath(`/voices/${V.CAND2}/pick`),
  });
  expect(res.status).toBe(200);
  expect(res.body.kept).toMatchObject({ id: V.CAND2, status: "active" });
  expect(res.body.deleted_ids).toEqual([V.CAND1]);
  expect(w.find(V.CAND1)!.out.status).toBe("purge_pending");
  expect(w.functionCalls()[0].values).toEqual([V.ORG, V.CAND2]);
});

test("pick before the design job finishes answers DESIGN_NOT_FINISHED", async () => {
  const w = voiceWorld();
  w.find(V.CAND1)!.job_finished = false;
  const res = await w.call({
    method: "POST",
    path: orgPath(`/voices/${V.CAND1}/pick`),
  });
  expect(res.status).toBe(409);
  expect(res.body.error.code).toBe("DESIGN_NOT_FINISHED");
});

test("pick of a voice that is not a candidate answers INVALID_STATE", async () => {
  const w = voiceWorld();
  const res = await w.call({
    method: "POST",
    path: orgPath(`/voices/${V.ACTIVE}/pick`),
  });
  expect(res.status).toBe(409);
  expect(res.body.error.code).toBe("INVALID_STATE");
});

test("pick of a global or foreign voice is refused", async () => {
  const w = voiceWorld();
  const global = await w.call({
    method: "POST",
    path: orgPath(`/voices/${V.GLOBAL}/pick`),
  });
  expect(global.status).toBe(403);
  expect(global.body.error.code).toBe("VOICE_READ_ONLY");
  const foreign = await w.call({
    method: "POST",
    path: orgPath(`/voices/${V.FOREIGN}/pick`),
  });
  expect(foreign.status).toBe(404);
});

// ---- Trash, restore, keep -----------------------------------------------------

test("trash moves an active voice to the trash and returns it", async () => {
  const w = voiceWorld();
  const res = await w.call({
    method: "POST",
    path: orgPath(`/voices/${V.ACTIVE}/trash`),
  });
  expect(res.status).toBe(200);
  expect(res.body).toMatchObject({ id: V.ACTIVE, status: "trashed" });
  expect(res.body.purge_after).not.toBeNull();
});

test("trashing a voice already in the trash changes nothing", async () => {
  const w = voiceWorld();
  const res = await w.call({
    method: "POST",
    path: orgPath(`/voices/${V.TRASHED}/trash`),
  });
  expect(res.status).toBe(200);
  expect(res.body.status).toBe("trashed");
  expect(w.functionCalls()).toHaveLength(0);
});

test("trash of a candidate answers INVALID_STATE; of a global voice VOICE_READ_ONLY", async () => {
  const w = voiceWorld();
  const cand = await w.call({
    method: "POST",
    path: orgPath(`/voices/${V.CAND1}/trash`),
  });
  expect(cand.status).toBe(409);
  expect(cand.body.error.code).toBe("INVALID_STATE");
  const global = await w.call({
    method: "POST",
    path: orgPath(`/voices/${V.GLOBAL}/trash`),
  });
  expect(global.status).toBe(403);
  expect(global.body.error.code).toBe("VOICE_READ_ONLY");
  expect(w.find(V.GLOBAL)!.out.status).toBe("active");
});

test("restore brings a trashed voice back", async () => {
  const w = voiceWorld();
  const res = await w.call({
    method: "POST",
    path: orgPath(`/voices/${V.TRASHED}/restore`),
  });
  expect(res.status).toBe(200);
  expect(res.body).toMatchObject({
    id: V.TRASHED,
    status: "active",
    purge_after: null,
  });
});

test("restore after the window answers RESTORE_WINDOW_CLOSED; of an active voice INVALID_STATE", async () => {
  const w = voiceWorld();
  w.find(V.TRASHED)!.restorable = false;
  const late = await w.call({
    method: "POST",
    path: orgPath(`/voices/${V.TRASHED}/restore`),
  });
  expect(late.status).toBe(409);
  expect(late.body.error.code).toBe("RESTORE_WINDOW_CLOSED");
  const active = await w.call({
    method: "POST",
    path: orgPath(`/voices/${V.ACTIVE}/restore`),
  });
  expect(active.status).toBe(409);
  expect(active.body.error.code).toBe("INVALID_STATE");
});

test("keep records a keep-alive for a voice with an expiry notice", async () => {
  const w = voiceWorld();
  const res = await w.call({
    method: "POST",
    path: orgPath(`/voices/${V.NOTIFIED}/keep`),
  });
  expect(res.status).toBe(200);
  expect(res.body.keepalive_requested_at).not.toBeNull();
  expect(w.functionCalls()[0].text).toMatch(/^SELECT keep_voice\(/);
});

test("keep without an expiry notice answers NO_EXPIRY_NOTICE", async () => {
  const w = voiceWorld();
  const res = await w.call({
    method: "POST",
    path: orgPath(`/voices/${V.ACTIVE}/keep`),
  });
  expect(res.status).toBe(409);
  expect(res.body.error.code).toBe("NO_EXPIRY_NOTICE");
});

test("keep of a global voice is refused for an org", async () => {
  const w = voiceWorld();
  const res = await w.call({
    method: "POST",
    path: orgPath(`/voices/${V.GLOBAL}/keep`),
  });
  expect(res.status).toBe(403);
  expect(res.body.error.code).toBe("VOICE_READ_ONLY");
});
