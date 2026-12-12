import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  ISSUER,
  closeServers,
  dbNow,
  envelope,
  identityCount,
  orphanOrgs,
  ownerPool,
  runtimePool,
  serveApp,
  stillPending,
  tenant,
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

const serve = (sub: string, deps = {}) => serveApp(pool, sub, deps);

describe("onboard", () => {
  it("OB-01 a first login creates exactly the four rows and no project", async () => {
    const SUB = "it-ob-" + randomUUID();
    const app = await serve(SUB);

    const res = await app.call("GET", "/v1/me");

    expect(res.status).toBe(200);
    const { id, org_id } = res.body;
    // A first login has no stored email yet (backup-main added email to Me).
    expect(res.body).toEqual({ id, org_id, email: null, is_admin: false });
    const user = (await OWNER.query("select * from users where id = $1", [id]))
      .rows[0];
    expect(user).toMatchObject({
      issuer: ISSUER,
      auth_sub: SUB,
      email: null,
      is_active: true,
      org_id,
    });
    const org = (
      await OWNER.query("select * from organizations where id = $1", [org_id])
    ).rows[0];
    expect(org).toMatchObject({
      kind: "PERSONAL",
      name: "Personal workspace",
      is_active: true,
    });
    const memberships = (
      await OWNER.query("select * from memberships where org_id = $1", [org_id])
    ).rows;
    expect(memberships).toHaveLength(1);
    expect(memberships[0]).toMatchObject({
      user_id: id,
      role: "OWNER",
      is_active: true,
    });
    const accounts = (
      await OWNER.query(
        "select available::text, reserved::text from credit_accounts where org_id = $1",
        [org_id],
      )
    ).rows;
    expect(accounts).toEqual([{ available: "0", reserved: "0" }]);
    const projects = await OWNER.query(
      "select count(*)::int as n from projects where org_id = $1",
      [org_id],
    );
    expect(projects.rows[0].n).toBe(0);
  });

  it("OB-03 eight simultaneous first logins create one user and one set of rows", async () => {
    const SUB = "it-ob-" + randomUUID();
    const testStart = await dbNow(OWNER);
    const app = await serve(SUB);

    const results = await Promise.all(
      Array.from({ length: 8 }, () => app.call("GET", "/v1/me")),
    );

    expect(results.map((r) => r.status)).toEqual(Array(8).fill(200));
    const first = results[0].body;
    for (const r of results) expect(r.body).toEqual(first);
    expect(await identityCount(OWNER, SUB)).toBe(1);
    const counts = (
      await OWNER.query(
        `select (select count(*)::int from memberships where org_id = $1) as memberships,
                (select count(*)::int from credit_accounts where org_id = $1) as accounts`,
        [first.org_id],
      )
    ).rows[0];
    expect(counts).toEqual({ memberships: 1, accounts: 1 });
    expect(await orphanOrgs(OWNER, testStart)).toBe(0);
  });

  it("OB-04 a first login that loses the race returns the winner's row", async () => {
    const SUB = "it-ob-" + randomUUID();
    const testStart = await dbNow(OWNER);
    const org = randomUUID();
    const user = randomUUID();
    const held = await OWNER.connect();
    let committed = false;
    try {
      await held.query("BEGIN");
      await held.query(
        "insert into organizations (id, kind, name) values ($1, 'PERSONAL', 'Personal workspace')",
        [org],
      );
      await held.query(
        "insert into users (id, org_id, issuer, auth_sub) values ($1, $2, $3, $4)",
        [user, org, ISSUER, SUB],
      );
      await held.query(
        "insert into memberships (org_id, user_id, role) values ($1, $2, 'OWNER')",
        [org, user],
      );
      await held.query(
        "insert into credit_accounts (org_id, available, reserved) values ($1, 0, 0)",
        [org],
      );
      const app = await serve(SUB);

      const call = app.call("GET", "/v1/me");
      const pendingAt300 = await stillPending(call);
      await held.query("COMMIT");
      committed = true;
      const res = await call;

      expect(pendingAt300).toBe(true);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        id: user,
        org_id: org,
        email: null,
        is_admin: false,
      });
      expect(await identityCount(OWNER, SUB)).toBe(1);
      expect(await orphanOrgs(OWNER, testStart)).toBe(0);
    } finally {
      if (!committed) await held.query("ROLLBACK").catch(() => {});
      held.release();
    }
  });

  it("OB-05 a suspended user is stopped", async () => {
    const t = await tenant(OWNER, { active: false });
    const before = (
      await OWNER.query(
        `select u.updated_at,
                (select count(*)::int from organizations o join users x on x.org_id = o.id where x.auth_sub = $2) as orgs,
                (select count(*)::int from projects where org_id = $3) as projects
           from users u where u.id = $1`,
        [t.user, t.sub, t.org],
      )
    ).rows[0];
    const app = await serve(t.sub);

    const res = await app.call("GET", "/v1/me");

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("FORBIDDEN");
    expect(res.body.error.message).toBe("Access denied");
    envelope(res);
    const after = (
      await OWNER.query(
        `select u.updated_at,
                (select count(*)::int from organizations o join users x on x.org_id = o.id where x.auth_sub = $2) as orgs,
                (select count(*)::int from projects where org_id = $3) as projects
           from users u where u.id = $1`,
        [t.user, t.sub, t.org],
      )
    ).rows[0];
    expect(after).toEqual(before);
    expect(await identityCount(OWNER, t.sub)).toBe(1);
  });

  it("OB-07 no database means 503 and no partial work", async () => {
    const SUB = "it-ob-" + randomUUID();
    const app = await serveApp(undefined, SUB, {
      database: async () => undefined,
    });

    const res = await app.call("GET", "/v1/me");

    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe("UNAVAILABLE");
    expect(res.body.error.message).toBe("Database unavailable");
    expect(await identityCount(OWNER, SUB)).toBe(0);
  });
});

describe.sequential("onboard (serial)", () => {
  it("OB-09 a failure in the last insert rolls back the first three (serial)", async () => {
    const SUB = "it-ob-fault-" + randomUUID();
    const testStart = await dbNow(OWNER);
    try {
      await OWNER.query(`create or replace function it_ob_fault_fn() returns trigger
        language plpgsql as $$
        begin
          if exists (select 1 from users u where u.org_id = new.org_id and u.auth_sub like 'it-ob-fault-%') then
            raise exception 'it-ob-fault-secret';
          end if;
          return new;
        end $$`);
      await OWNER.query(
        "create trigger it_ob_fault before insert on credit_accounts for each row execute function it_ob_fault_fn()",
      );
      const app = await serve(SUB);

      const res = await app.call("GET", "/v1/me");

      expect(res.status).toBe(500);
      expect(res.body.error.code).toBe("INTERNAL_ERROR");
      envelope(res);
      expect(res.text).not.toContain("it-ob-fault-secret");
      expect(await identityCount(OWNER, SUB)).toBe(0);
      expect(await orphanOrgs(OWNER, testStart)).toBe(0);
    } finally {
      await OWNER.query(
        "drop trigger if exists it_ob_fault on credit_accounts",
      );
      await OWNER.query("drop function if exists it_ob_fault_fn()");
    }
  });
});
