import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  closeServers,
  envelope,
  heldLock,
  ownerPool,
  runtimePool,
  serveApp,
  setWallet,
  teamOrg,
  tenant,
  within,
  type Tenant,
} from "../helpers/api-fixtures.js";

let OWNER: Pool;
let pool: Pool;

beforeAll(async () => {
  OWNER = await ownerPool();
  pool = runtimePool();
});
afterEach(async () => {
  await closeServers();
});
afterAll(async () => {
  await pool?.end();
  await OWNER?.end();
});

async function fixtureA(): Promise<Tenant> {
  const A = await tenant(OWNER);
  await setWallet(OWNER, A.org, "9007199254740993", "8");
  return A;
}

const balance = (org: string) => "/v1/orgs/" + org + "/credits/balance";

describe("membership", () => {
  it("MB-01 an active owner reads their own org, with exact big numbers", async () => {
    const A = await fixtureA();
    const app = await serveApp(pool, A.sub);

    const res = await app.call("GET", balance(A.org));

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      available: "9007199254740993",
      reserved: "8",
    });
    expect(res.text).toContain('"9007199254740993"');
  });

  it("MB-02 a caller cannot read another org", async () => {
    const A = await fixtureA();
    const B = await tenant(OWNER);
    const app = await serveApp(pool, A.sub);

    const res = await app.call("GET", balance(B.org));

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("FORBIDDEN");
    expect(res.body.error.message).toBe("Access denied");
    envelope(res);
  });

  it("MB-03 a missing org looks the same as a foreign org", async () => {
    const A = await fixtureA();
    const B = await tenant(OWNER);
    const app = await serveApp(pool, A.sub);
    const foreign = await app.call("GET", balance(B.org));

    const res = await app.call("GET", balance(randomUUID()));

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe(foreign.body.error.code);
    expect(res.body.error.message).toBe(foreign.body.error.message);
    expect(Object.keys(res.body.error).sort()).toEqual([
      "code",
      "message",
      "request_id",
    ]);
  });

  it("MB-04 a team org is refused even to its owner", async () => {
    const A = await fixtureA();
    const T = await teamOrg(OWNER, A.user);
    const app = await serveApp(pool, A.sub);

    const res = await app.call("GET", balance(T));

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("FORBIDDEN");
  });

  it("MB-05 a switched-off org is refused", async () => {
    const A = await fixtureA();
    await OWNER.query(
      "update organizations set is_active = false where id = $1",
      [A.org],
    );
    const app = await serveApp(pool, A.sub);

    const res = await app.call("GET", balance(A.org));

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("FORBIDDEN");
  });

  it("MB-10 a read does not wait for a write's org lock", async () => {
    const A = await fixtureA();
    const app = await serveApp(pool, A.sub);
    const lock = await heldLock(
      OWNER,
      "select 1 from organizations where id = $1 for update",
      [A.org],
    );
    try {
      const res = await within(app.call("GET", balance(A.org)), 2000);

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        available: "9007199254740993",
        reserved: "8",
      });
    } finally {
      await lock.commit();
    }
  });
});
