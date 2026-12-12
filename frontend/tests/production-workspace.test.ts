import assert from "node:assert/strict";
import test from "node:test";

process.env.NEXT_PUBLIC_AUTH_MODE = "cognito";
process.env.NEXT_PUBLIC_API_URL = "https://prod-api.example.com";
process.env.NEXT_PUBLIC_PRODUCTION_WORKSPACE = "true";
process.env.NEXT_PUBLIC_PRODUCTION_ORIGIN = "https://film.example.com";
process.env.NEXT_PUBLIC_AWS_REGION = "ap-southeast-2";
process.env.NEXT_PUBLIC_COGNITO_USER_POOL_ID = "ap-southeast-2_example";
process.env.NEXT_PUBLIC_COGNITO_CLIENT_ID = "test-client";
process.env.NEXT_PUBLIC_COGNITO_DOMAIN = "auth.example.com";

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

test("production can keep a candidate and estimate speech with its saved voice", async (t) => {
  const location = new URL("https://film.example.com/design");
  const expiresAt = Math.floor(Date.now() / 1000) + 300;
  const token = `fixture.${Buffer.from(JSON.stringify({ exp: expiresAt })).toString("base64url")}.signature`;
  const session = new Map([
    [
      "oidc.user:https://cognito-idp.ap-southeast-2.amazonaws.com/ap-southeast-2_example:test-client",
      JSON.stringify({
        access_token: token,
        token_type: "Bearer",
        scope: "openid film-assets/access",
        profile: { sub: "test-user" },
        expires_at: expiresAt,
      }),
    ],
  ]);
  Object.defineProperty(globalThis, "location", {
    value: location,
    configurable: true,
  });
  Object.defineProperty(globalThis, "sessionStorage", {
    value: {
      getItem: (key: string) => session.get(key) ?? null,
      removeItem: (key: string) => session.delete(key),
    },
    configurable: true,
  });
  const { clearSession, initAuth } = await import("../lib/auth");
  t.after(async () => {
    await clearSession();
    Reflect.deleteProperty(globalThis, "location");
    Reflect.deleteProperty(globalThis, "sessionStorage");
  });
  assert.equal(await initAuth(), true);
  const { api } = await import("../lib/api");
  const { estimateInput, newBlock } = await import(
    "../components/speak/script"
  );
  const orgPath = "/v1/orgs/20000000-0000-4000-8000-000000000001";
  const voicePath = `${orgPath}/voices/20000000-0000-4000-8000-000000000002`;
  const kept = {
    id: voicePath.split("/").at(-1),
    voice_id: "voice_custom_test",
    status: "active",
  };
  const fetch = t.mock.method(
    globalThis,
    "fetch",
    async (url: RequestInfo | URL, req?: RequestInit) => {
      assert.equal(
        new Headers(req?.headers).get("authorization"),
        `Bearer ${token}`,
      );
      if (url === `https://prod-api.example.com${voicePath}/pick`) {
        assert.equal(req?.method, "POST");
        return Response.json({ kept, deleted_ids: [] });
      }
      assert.equal(url, `https://prod-api.example.com${orgPath}/estimates`);
      assert.equal(req?.method, "POST");
      assert.deepEqual(JSON.parse(String(req?.body)), {
        schema_version: 2,
        service: "tts",
        model: "gemini-3.8-flash-tts",
        input: {
          speakers: [{ id: "speaker-1", voice_id: kept.voice_id }],
          turns: [{ speaker: "speaker-1", text: "Hello." }],
        },
      });
      return Response.json({ estimated_credits: "10", max_credits: "10" });
    },
  );

  const saved = await api(`${voicePath}/pick`, { method: "POST" });
  assert.deepEqual(saved, { kept, deleted_ids: [] });
  const model = "gemini-3.8-flash-tts";
  const body = estimateInput(
    {
      model,
      speakers: [{ name: "Narrator", voice: saved.kept.voice_id }],
      blocks: [newBlock("Narrator", "Hello.")],
    },
    model,
  );
  assert.equal(
    (await api(`${orgPath}/estimates`, { method: "POST", body }))
      .estimated_credits,
    "10",
  );

  await assert.rejects(api(`${voicePath}/pick`, { method: "PATCH" }), {
    code: "NOT_SUPPORTED",
  });
  location.hostname = "unrelated.example.com";
  await assert.rejects(api(`${voicePath}/pick`, { method: "POST" }), {
    code: "NOT_SUPPORTED",
  });
  assert.equal(fetch.mock.callCount(), 2);
});
