import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { Phase2Dependencies } from "../../../src/phase2/api.js";
import {
  ISSUER,
  admin,
  claimsFor,
  closeServers,
  envelope,
  identityCount,
  ownerPool,
  runtimePool,
  serveApp,
  tenant,
  within,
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

/** createApp with an injected claims reader; claims may be undefined or any object. */
function appWith(
  claims: unknown | (() => unknown),
  deps: Partial<Phase2Dependencies> = {},
  logSpy = vi.fn(),
) {
  const reader =
    typeof claims === "function" ? (claims as () => unknown) : () => claims;
  return serveApp(pool, reader, deps, logSpy);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

describe("request chain", () => {
  it("RQ-01 health needs no token and no database", async () => {
    let resolveLog!: (entry: object) => void;
    const firstLog = new Promise<object>((resolve) => {
      resolveLog = resolve;
    });
    const logSpy = vi.fn((entry: object) => resolveLog(entry));
    const dbSpy = vi.fn(async () => pool);
    const app = await appWith(
      undefined,
      { pool: undefined, database: dbSpy },
      logSpy,
    );

    const res = await app.call("GET", "/health");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "ok" });
    const requestId = res.headers.get("x-request-id");
    expect(requestId).toMatch(UUID);
    expect(dbSpy).not.toHaveBeenCalled();
    const entry = await within(firstLog, 2000);
    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(Object.keys(entry)).toHaveLength(2);
    expect(Object.values(entry)).toEqual(
      expect.arrayContaining([requestId, 200]),
    );
  });

  it("RQ-02 no claims means 401 and no database work", async () => {
    const dbSpy = vi.fn(async () => pool);
    const app = await appWith(undefined, { pool: undefined, database: dbSpy });

    const res = await app.call("GET", "/v1/me");

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe("UNAUTHENTICATED");
    expect(res.body.error.message).toBe("Valid access token required");
    envelope(res);
    expect(dbSpy).not.toHaveBeenCalled();
  });

  it("RQ-03 a token from another issuer creates nobody", async () => {
    const sub = "it-rq-" + randomUUID();
    const other = "http://127.0.0.1:5999";
    const app = await appWith(claimsFor(sub, { iss: other }));

    const res = await app.call("GET", "/v1/me");

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe("UNAUTHENTICATED");
    expect(await identityCount(OWNER, sub, other)).toBe(0);
    expect(await identityCount(OWNER, sub, ISSUER)).toBe(0);
  });

  it("RQ-07 a token without the API scope is forbidden, and nobody is created", async () => {
    const sub = "it-rq-" + randomUUID();
    let claims: unknown = claimsFor(sub, { scope: "openid" });
    const app = await appWith(() => claims);

    const first = await app.call("GET", "/v1/me");
    const countAfterFirst = await identityCount(OWNER, sub);
    claims = claimsFor(sub, { scope: "openid film-assets/access" });
    const second = await app.call("GET", "/v1/me");

    expect(first.status).toBe(403);
    expect(first.body.error.code).toBe("FORBIDDEN");
    expect(countAfterFirst).toBe(0);
    expect(second.status).toBe(200);
    expect(await identityCount(OWNER, sub)).toBe(1);
  });

  it("RQ-09 admin paths need an admin and no membership", async () => {
    const A = await tenant(OWNER);
    const M = await admin(OWNER);
    const U = await tenant(OWNER);
    const fromA = await appWith(claimsFor(A.sub));
    const fromM = await appWith(claimsFor(M.sub));
    const path = "/v1/admin/accounts/users/" + U.user;
    const body = { body: { active: false, reason: "x" } };

    const resA = await fromA.call("PATCH", path, body);
    const activeAfterA = (
      await OWNER.query("select is_active from users where id = $1", [U.user])
    ).rows[0].is_active;
    const resM = await fromM.call("PATCH", path, body);

    expect(resA.status).toBe(403);
    expect(resA.body.error.code).toBe("FORBIDDEN");
    expect(activeAfterA).toBe(true);
    expect(resM.status).toBe(204);
  });

  it("RQ-11 bad bodies are refused before the user step", async () => {
    const A = await tenant(OWNER);
    const sub = "it-rq-" + randomUUID();
    const app = await appWith(claimsFor(sub));
    const path = "/v1/orgs/" + A.org + "/projects";

    const broken = await app.call("POST", path, {
      rawBody: '{"name":',
      headers: { "content-type": "application/json" },
    });
    const large = await app.call("POST", path, {
      rawBody: JSON.stringify({ name: "x", pad: "a".repeat(17 * 1024) }),
      headers: { "content-type": "application/json" },
    });

    expect(broken.status).toBe(400);
    expect(broken.body.error.code).toBe("INVALID_REQUEST");
    envelope(broken);
    expect(large.status).toBe(413);
    expect(large.body.error.code).toBe("INVALID_REQUEST");
    envelope(large);
    expect(await identityCount(OWNER, sub)).toBe(0);
  });
});

describe.sequential("request chain (serial)", () => {
  it("RQ-12 an unexpected database error gives a bare 500 and rolls back (serial)", async () => {
    const A = await tenant(OWNER);
    const app = await appWith(claimsFor(A.sub));
    try {
      await OWNER.query(`create or replace function it_rq_fault_fn() returns trigger
        language plpgsql as $$
        begin
          if new.org_id = '${A.org}'::uuid then
            raise exception 'it-rq-secret';
          end if;
          return new;
        end $$`);
      await OWNER.query(
        "create trigger it_rq_fault before insert on projects for each row execute function it_rq_fault_fn()",
      );

      const res = await app.call("POST", "/v1/orgs/" + A.org + "/projects", {
        body: { name: "x" },
      });
      const next = await app.call("GET", "/v1/me");

      expect(res.status).toBe(500);
      expect(res.body.error.code).toBe("INTERNAL_ERROR");
      expect(res.body.error.message).toBe("Internal server error");
      expect(res.text).not.toContain("it-rq-secret");
      const n = await OWNER.query(
        "select count(*)::int as n from projects where org_id = $1",
        [A.org],
      );
      expect(n.rows[0].n).toBe(0);
      expect(next.status).toBe(200);
      expect(next.body).toEqual({
        id: A.user,
        org_id: A.org,
        email: null,
        is_admin: false,
      });
    } finally {
      await OWNER.query("drop trigger if exists it_rq_fault on projects");
      await OWNER.query("drop function if exists it_rq_fault_fn()");
    }
  });
});
