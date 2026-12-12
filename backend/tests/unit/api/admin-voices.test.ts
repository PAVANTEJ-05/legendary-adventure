/* eslint-disable @typescript-eslint/no-explicit-any -- test fakes and spec-shaped fixtures */
// Admin management of GLOBAL voices (services/voice-design/routes.ts):
// GET /v1/admin/voices and POST /v1/admin/voices/:id/{rename,trash,restore,keep,purge}.
import { beforeEach, expect, test, vi } from "vitest";
import { V, voiceWorld } from "../helpers/voices.helpers.js";
import { sqlError } from "../helpers/fake-pool.js";

beforeEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const post = (id: string, action: string, body?: unknown) => ({
  method: "POST",
  path: `/v1/admin/voices/${id}/${action}`,
  ...(body === undefined ? {} : { body }),
});

test("a non-admin cannot list or change global voices", async () => {
  const w = voiceWorld({ admin: false });
  const list = await w.call({ path: "/v1/admin/voices" });
  expect(list.status).toBe(403);
  expect(list.body.error.code).toBe("FORBIDDEN");
  for (const action of ["trash", "restore", "keep", "purge"]) {
    const res = await w.call(post(V.GLOBAL, action));
    expect(res.status).toBe(403);
  }
  const rename = await w.call(post(V.GLOBAL, "rename", { name: "Mine" }));
  expect(rename.status).toBe(403);
  expect(w.functionCalls()).toHaveLength(0);
  expect(w.voiceReads()).toHaveLength(0);
});

test("an admin lists global voices in every manageable state, and only those", async () => {
  const w = voiceWorld({ admin: true });
  const res = await w.call({ path: "/v1/admin/voices" });
  expect(res.status).toBe(200);
  expect(res.body.voices.map((v: any) => v.id).sort()).toEqual(
    [V.GLOBAL, V.GLOBAL_TRASHED].sort(),
  );
  expect(res.body.voices.every((v: any) => v.scope === "global")).toBe(true);
  const trashed = await w.call({
    path: "/v1/admin/voices",
    query: { status: "trashed" },
  });
  expect(trashed.body.voices.map((v: any) => v.id)).toEqual([V.GLOBAL_TRASHED]);
  const bad = await w.call({
    path: "/v1/admin/voices",
    query: { status: "deleted" },
  });
  expect(bad.status).toBe(400);
});

test("an admin renames a global voice as themselves", async () => {
  const w = voiceWorld({ admin: true });
  const res = await w.call(post(V.GLOBAL, "rename", { name: " Ember 2 " }));
  expect(res.status).toBe(200);
  expect(res.body).toMatchObject({ id: V.GLOBAL, name: "Ember 2" });
  const [fn] = w.functionCalls();
  expect(fn.text).toMatch(/^SELECT rename_global_voice\(/);
  expect(fn.values).toEqual([V.USER, V.GLOBAL, "Ember 2"]);
  const bad = await w.call(post(V.GLOBAL, "rename", { name: "" }));
  expect(bad.status).toBe(400);
});

test("an admin trashes, restores, trashes again and purges a global voice", async () => {
  const w = voiceWorld({ admin: true });
  const steps: [string, string][] = [
    ["trash", "trashed"],
    ["restore", "active"],
    ["trash", "trashed"],
    ["purge", "purge_pending"],
  ];
  for (const [action, status] of steps) {
    const res = await w.call(post(V.GLOBAL, action));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: V.GLOBAL, status });
  }
  expect(w.functionCalls().map((c) => c.values?.[0])).toEqual([
    V.USER,
    V.USER,
    V.USER,
    V.USER,
  ]);
});

test("an admin keep needs an expiry notice", async () => {
  const w = voiceWorld({ admin: true });
  const res = await w.call(post(V.GLOBAL, "keep"));
  expect(res.status).toBe(409);
  expect(res.body.error.code).toBe("NO_EXPIRY_NOTICE");
  w.find(V.GLOBAL)!.out.expiry_notified_at = "2026-12-01T10:00:00.000000Z";
  const ok = await w.call(post(V.GLOBAL, "keep"));
  expect(ok.status).toBe(200);
});

test("admin routes reach only global voices", async () => {
  const w = voiceWorld({ admin: true });
  for (const id of [V.ACTIVE, V.FOREIGN, V.MISSING]) {
    const res = await w.call(post(id, "trash"));
    expect(res.status).toBe(404);
  }
  expect(w.find(V.ACTIVE)!.out.status).toBe("active");
});

test("an admin action in the wrong state answers INVALID_STATE", async () => {
  const w = voiceWorld({ admin: true });
  const purge = await w.call(post(V.GLOBAL, "purge"));
  expect(purge.status).toBe(409);
  expect(purge.body.error.code).toBe("INVALID_STATE");
  const restore = await w.call(post(V.GLOBAL, "restore"));
  expect(restore.status).toBe(409);
});

test("the database's admin check maps to FORBIDDEN", async () => {
  const w = voiceWorld({ admin: true });
  w.fake.respond(
    /^SELECT trash_global_voice\(/,
    sqlError("active platform administrator required"),
  );
  const res = await w.call(post(V.GLOBAL, "trash"));
  expect(res.status).toBe(403);
  expect(res.body.error.code).toBe("FORBIDDEN");
});

test("an org-scoped path cannot reach the admin routes", async () => {
  const w = voiceWorld({ admin: false });
  const res = await w.call({
    method: "POST",
    path: `/v1/orgs/${V.ORG}/voices/${V.GLOBAL}/purge`,
  });
  expect(res.status).toBe(404);
  expect(w.find(V.GLOBAL)!.out.status).toBe("active");
});
