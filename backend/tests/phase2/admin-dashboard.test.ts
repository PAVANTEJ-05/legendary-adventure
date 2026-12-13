import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import request from "supertest";
import { expect, test } from "vitest";
import { disposablePool } from "../../scripts/local-target.js";
import { grantLocalRuntime } from "../../scripts/local-runtime-grants.js";
import { createApp } from "../../src/app.js";
import { createPool } from "../../src/database/client.js";
import {
  adminDirectoryResponse,
  adminOverviewResponse,
} from "../../src/modules/admin/dashboard.js";

test("admin directory, grant replay, account access, and operations use the restricted runtime role", async () => {
  const marker = await disposablePool();
  const database = "admin_test_" + randomUUID().replaceAll("-", "");
  const owner = createPool(
    "postgres://film_local:film_local@127.0.0.1:55433/" + database,
  );
  const runtime = createPool(
    "postgres://film_runtime:film_runtime@127.0.0.1:55433/" + database,
  );
  let created = false;
  const issuer = "http://127.0.0.1:5001";
  const app = (sub?: string) =>
    request(
      createApp(() => {}, {
        pool: runtime,
        issuer,
        clientId: "film-local",
        scope: "film-assets/access",
        currentClaims: () =>
          sub
            ? {
                iss: issuer,
                sub,
                client_id: "film-local",
                token_use: "access",
                scope: "film-assets/access",
              }
            : undefined,
      }),
    );

  try {
    await marker.query(`CREATE DATABASE "${database}" TEMPLATE template0`);
    created = true;
    await migrate(drizzle(owner), {
      migrationsFolder: fileURLToPath(
        new URL("../../drizzle/", import.meta.url),
      ),
    });
    await grantLocalRuntime(owner);

    const admin = app(randomUUID());
    const customer = app(randomUUID());
    const adminUser = (await admin.get("/v1/me").expect(200)).body.id;
    const { id: userId, org_id: orgId } = (
      await customer.get("/v1/me").expect(200)
    ).body;
    await owner.query("INSERT INTO platform_admins(user_id) VALUES($1)", [
      adminUser,
    ]);
    await owner.query(
      "UPDATE users SET email='Owner@example.test' WHERE id=$1",
      [userId],
    );

    await app().get("/v1/admin/orgs").expect(401);
    await customer.get("/v1/admin/orgs").expect(403);
    await customer.get("/v1/admin/overview").expect(403);
    await admin.get("/v1/admin/orgs?limit=101").expect(400);
    const first = await admin.get("/v1/admin/orgs?limit=1").expect(200);
    expect(adminDirectoryResponse.parse(first.body).next_cursor).toBe(
      first.body.items[0].org_id,
    );
    const second = await admin
      .get("/v1/admin/orgs?limit=1&cursor=" + first.body.next_cursor)
      .expect(200);
    expect(second.body.items[0].org_id).not.toBe(first.body.next_cursor);
    expect(second.body.next_cursor).toBeNull();

    const grant = () =>
      admin
        .post(`/v1/admin/orgs/${orgId}/credits/grants`)
        .set("Idempotency-Key", "admin-dashboard-test")
        .send({ credits: "9007199254740993", reason: "Dashboard grant" })
        .expect(200);
    expect((await grant()).body).toEqual((await grant()).body);
    const result = await admin
      .get("/v1/admin/orgs")
      .query({ q: "owner@EXAMPLE.TEST" })
      .expect(200);
    expect(result.headers["cache-control"]).toBe("private, no-store");
    expect(adminDirectoryResponse.parse(result.body).items).toEqual([
      {
        org_id: orgId,
        name: "Personal workspace",
        user_id: userId,
        email: "Owner@example.test",
        available: "9007199254740993",
        reserved: "0",
        org_active: true,
        user_active: true,
      },
    ]);

    await admin
      .patch(`/v1/admin/accounts/users/${userId}`)
      .send({ active: false, reason: "Test suspension" })
      .expect(204);
    const suspended = await admin
      .get("/v1/admin/orgs")
      .query({ q: orgId })
      .expect(200);
    expect(suspended.body.items[0].user_active).toBe(false);

    // OpenRouter (Sound effects and Music) spend is held in provider_budgets:
    // last month still holds $0.05, this month has a $30 cap.
    const empty = adminOverviewResponse.parse(
      (await admin.get("/v1/admin/overview").expect(200)).body,
    );
    expect(empty.provider_budgets).toEqual([]);
    await owner.query(
      `INSERT INTO provider_budgets(provider,month,limit_micro_usd,committed_micro_usd,reserved_micro_usd)
       SELECT 'openrouter', m - interval '1 month', 30000000, 900000, 50000 FROM
         (SELECT date_trunc('month',statement_timestamp() AT TIME ZONE 'UTC')::date AS m) x
       UNION ALL
       SELECT 'openrouter', m, 30000000, 1250000, 160000 FROM
         (SELECT date_trunc('month',statement_timestamp() AT TIME ZONE 'UTC')::date AS m) y`,
    );

    const overview = await admin.get("/v1/admin/overview").expect(200);
    expect(overview.headers["cache-control"]).toBe("private, no-store");
    const snapshot = adminOverviewResponse.parse(overview.body);
    expect(snapshot.spending.limit_micro_usd).toBeNull();
    expect(snapshot.provider_budgets).toEqual([
      {
        provider: "openrouter",
        limit_micro_usd: "30000000",
        committed_micro_usd: "1250000",
        reserved_micro_usd: "160000",
        earlier_reserved_micro_usd: "50000",
      },
    ]);
    // Platform (Gemini) spend is unchanged by the OpenRouter rows.
    expect(snapshot.spending.committed_micro_usd).toBe("0");
    expect(snapshot.audit.map((entry) => entry.action)).toEqual([
      "USER_SUSPEND",
      "CREDIT_GRANT",
    ]);
    expect(overview.body.audit[0]).not.toHaveProperty("details");
  } finally {
    await Promise.all([owner.end(), runtime.end()]);
    try {
      if (created) await marker.query(`DROP DATABASE "${database}"`);
    } finally {
      await marker.end();
    }
  }
});
