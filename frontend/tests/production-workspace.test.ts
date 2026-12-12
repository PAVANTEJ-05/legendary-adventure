import assert from "node:assert/strict";
import test from "node:test";

process.env.NEXT_PUBLIC_AUTH_MODE = "cognito";
process.env.NEXT_PUBLIC_API_URL = "https://prod-api.example.com";
process.env.NEXT_PUBLIC_PRODUCTION_WORKSPACE = "true";
process.env.NEXT_PUBLIC_PRODUCTION_ORIGIN = "https://film.example.com";

const { hostedDialogue, canEditLibrary, canExportMp3 } = await import(
  "../lib/config"
);

test("production audio, library and export are enabled only on the configured origin", (t) => {
  const location = { protocol: "https:", origin: "https://film.example.com" };
  Object.defineProperty(globalThis, "location", {
    value: location,
    configurable: true,
  });
  t.after(() => Reflect.deleteProperty(globalThis, "location"));
  assert.deepEqual(
    [hostedDialogue(), canEditLibrary(), canExportMp3()],
    [true, true, true],
  );
  location.origin = "https://other.example.com";
  assert.deepEqual(
    [hostedDialogue(), canEditLibrary(), canExportMp3()],
    [false, false, false],
  );
});

test("production catalog: the fixed TTS catalog plus the backend's voice design service", async (t) => {
  Object.defineProperty(globalThis, "location", {
    value: { protocol: "https:", origin: "https://film.example.com" },
    configurable: true,
  });
  t.after(() => Reflect.deleteProperty(globalThis, "location"));
  const { handle } = await import("../lib/backend");
  const { localCatalog } = await import("../lib/gemini-tts");
  const org = "20000000-0000-4000-8000-000000000001";
  const designService = {
    service: "voice_design",
    enabled: true,
    models: [{ id: "gemini-3.8-flash-tts", credits_per_unit: "1200" }],
  };
  const sent: string[] = [];
  const catalog = (reply: { status: number; data: any }) =>
    handle({
      method: "GET",
      path: `/v1/orgs/${org}/catalog`,
      headers: { Authorization: "Bearer t" },
      fetchRaw: async (path) => {
        sent.push(path);
        return reply;
      },
    });
  const res = await catalog({
    status: 200,
    data: {
      services: [
        { service: "tts", enabled: true, models: [{ id: "remote-tts" }] },
        designService,
      ],
    },
  });
  assert.deepEqual(sent, [`/v1/orgs/${org}/catalog`]);
  assert.deepEqual(res.data.services, [
    localCatalog().services[0],
    designService,
  ]);
  const without = await catalog({
    status: 404,
    data: { error: { code: "NOT_FOUND", message: "Not found" } },
  });
  assert.deepEqual(without.data, localCatalog());
});
