import assert from "node:assert/strict";
import test from "node:test";
import { gateway } from "../local/gateway.mjs";

test("local gateway lets the browser request a sign-in token", async (t) => {
  const local = await gateway();
  t.after(() => local.close());
  const origin = "http://localhost:3000";
  const preflight = await fetch(local.issuer + "/local/token", {
    method: "OPTIONS",
    headers: {
      origin,
      "access-control-request-method": "POST",
      "access-control-request-headers": "x-local-test",
    },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), origin);
  const allowed = preflight.headers
    .get("access-control-allow-headers")
    .toLowerCase()
    .split(/\s*,\s*/);
  assert.ok(allowed.includes("x-local-test"));
  const token = await fetch(local.issuer + "/local/token", {
    method: "POST",
    headers: { origin, "x-local-test": "1" },
  });
  assert.equal(token.status, 200);
  assert.equal(token.headers.get("access-control-allow-origin"), origin);
  assert.equal((await token.text()).split(".").length, 3);
});

test("local gateway passes bodies up to 128 KB to the API and refuses larger ones", async (t) => {
  const local = await gateway();
  t.after(() => local.close());
  const token = await (
    await fetch(local.issuer + "/local/token", {
      method: "POST",
      headers: { "x-local-test": "1" },
    })
  ).text();
  const send = (bytes) =>
    fetch(local.issuer + "/nope", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      // {"pad":""} is 10 bytes: the body is exactly `bytes` long.
      body: JSON.stringify({ pad: "x".repeat(bytes - 10) }),
    });
  // A 30 KB body (a 10 000-character Music prompt) passes the gateway: the
  // API answers, here with its own 16 KB limit for a route other than
  // estimates and jobs (a JSON error body).
  const passed = await send(30 * 1024);
  assert.equal(passed.status, 413);
  assert.equal((await passed.json()).error.code, "INVALID_REQUEST");
  // Past 128 KB the gateway refuses it itself, with no body.
  const refused = await send(128 * 1024 + 1);
  assert.equal(refused.status, 413);
  assert.equal(await refused.text(), "");
});
