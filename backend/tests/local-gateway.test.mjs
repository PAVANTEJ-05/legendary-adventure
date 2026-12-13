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
