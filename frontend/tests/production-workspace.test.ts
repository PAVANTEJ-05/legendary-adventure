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
