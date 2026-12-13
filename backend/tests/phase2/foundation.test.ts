import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import request from "supertest";
import { disposablePool } from "../../scripts/local-target.js";
import { createApp } from "../../src/app.js";
import { createPool, transaction } from "../../src/database/client.js";
import { creditAccounts } from "../../src/database/schema.js";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";

const issuer = "http://127.0.0.1:5001";
const exact = "9007199254740993";

test("concurrent onboarding, bigint API, tenant isolation and recycle-bin lifecycle", async () => {
  const control = await disposablePool();
  const pool = createPool(
    "postgres://film_runtime:film_runtime@127.0.0.1:55433/film_local",
  );
  const appFor = (sub: string) =>
    request(
      createApp(() => {}, {
        pool,
        issuer,
        clientId: "film-local",
        scope: "film-assets/access",
        signWav: async (key) => "https://example.invalid/" + key,
        currentClaims: () => ({
          iss: issuer,
          sub,
          client_id: "film-local",
          token_use: "access",
          scope: "film-assets/access",
        }),
      }),
    );
  const subject = randomUUID();
  const app = appFor(subject);
  try {
    const instances = await Promise.all(
      Array.from({ length: 8 }, () => app.get("/v1/me")),
    );
    for (const reply of instances) {
      expect(reply.status).toBe(200);
      expect(reply.body).toEqual(instances[0].body);
    }
    const { id, org_id: org } = instances[0].body as {
      id: string;
      org_id: string;
    };
    const counts = await control.query(
      `SELECT
      (SELECT count(*)::int FROM users WHERE issuer=$1 AND auth_sub=$2) AS users,
      (SELECT count(*)::int FROM organizations WHERE id=$3 AND kind='PERSONAL') AS organizations,
      (SELECT count(*)::int FROM memberships WHERE org_id=$3 AND user_id=$4 AND role='OWNER') AS memberships,
      (SELECT count(*)::int FROM credit_accounts WHERE org_id=$3 AND available=0 AND reserved=0) AS balances,
      (SELECT count(*)::int FROM projects WHERE org_id=$3) AS projects`,
      [issuer, subject, org, id],
    );
    expect(counts.rows[0]).toEqual({
      users: 1,
      organizations: 1,
      memberships: 1,
      balances: 1,
      projects: 0,
    });
    await control.query(
      "UPDATE credit_accounts SET available=$2 WHERE org_id=$1",
      [org, exact],
    );
    const [wallet] = await drizzle(pool)
      .select()
      .from(creditAccounts)
      .where(eq(creditAccounts.orgId, org));
    expect(wallet.available).toBe(BigInt(exact));
    const credits = await app
      .get(`/v1/orgs/${org}/credits/balance`)
      .expect(200);
    expect(credits.body).toMatchObject({ available: exact, reserved: "0" });
    const root = `/v1/orgs/${org}`;
    const first = await app
      .post(root + "/projects")
      .send({ name: "One" })
      .expect(201);
    const second = await app
      .post(root + "/projects")
      .send({ name: "Two" })
      .expect(201);
    const project = first.body.id as string;
    const other = second.body.id as string;
    const path = root + "/projects/" + project;
    const stranger = appFor(randomUUID());
    const strangerProfile = await stranger.get("/v1/me").expect(200);
    const foreign = await stranger
      .post(`/v1/orgs/${strangerProfile.body.org_id}/projects`)
      .send({ name: "Foreign" })
      .expect(201);
    await stranger.get(path).expect(403);
    await app.get(root + "/projects/" + foreign.body.id).expect(404);
    await app
      .patch(path)
      .send({ name: "Renamed", org_id: strangerProfile.body.org_id })
      .expect(400);
    await app
      .patch("/v1/admin/accounts/users/" + id)
      .send({ active: false, reason: "test" })
      .expect(403);
    const page = await app.get(root + "/projects?limit=1").expect(200);
    const next = await app
      .get(root + "/projects?limit=1&cursor=" + page.body.next_cursor)
      .expect(200);
    expect(next.body.items).toHaveLength(1);
    expect(next.body.items[0].id).not.toBe(page.body.items[0].id);

    const pricing = randomUUID();
    const createJob = async (
      projectId: string | null,
      status: "ACCEPTED" | "COMPLETED",
    ) => {
      const job = randomUUID();
      await control.query(
        `INSERT INTO jobs (id,org_id,project_id,requested_by,service,request_digest,digest_key_version,idempotency_key,pricing_rule_id,pricing_version,reserved_credits,max_authorized_credits,status,charged_credits,finished_at,dispatch_deadline)
        VALUES ($1,$2,$3,$4,'tts','fixture',1,$1::uuid::text,$5,1,1,1,$6,
        CASE WHEN $6='COMPLETED' THEN 1 END,CASE WHEN $6='COMPLETED' THEN now() END,now()+interval '30 minutes')`,
        [job, org, projectId, id, pricing, status],
      );
      return job;
    };
    await control.query(
      "INSERT INTO pricing_rules(id,service,provider,model,billing_unit) VALUES ($1,'tts','mock',$1::uuid::text,'PER_OUTPUT_MINUTE')",
      [pricing],
    );
    await control.query(
      "INSERT INTO pricing_rule_ledger(pricing_rule_id,version,credits_per_unit,output_ms_per_input_token,provider_cost_micro_usd_per_unit) VALUES ($1,1,1,1,1)",
      [pricing],
    );
    await expect(createJob(foreign.body.id, "ACCEPTED")).rejects.toMatchObject({
      code: "23503",
    });
    const active = await createJob(project, "ACCEPTED");
    await app.delete(path).expect(409);
    // Migration 0023: up to 3 active jobs per org; the 4th is refused.
    await createJob(null, "ACCEPTED");
    await createJob(null, "ACCEPTED");
    await expect(createJob(null, "ACCEPTED")).rejects.toMatchObject({
      code: "23505",
      constraint: "jobs_active_per_org_limit",
    });
    await control.query(
      "UPDATE jobs SET status='FAILED',finished_at=now(),safe_error_code='GENERATION_FAILED' WHERE id=$1",
      [active],
    );
    await createJob(null, "ACCEPTED");
    const insertAsset = async (placement: string) => {
      const job = await createJob(project, "COMPLETED");
      const attempt = (
        await control.query(
          "INSERT INTO job_attempts(job_id) VALUES ($1) RETURNING id",
          [job],
        )
      ).rows[0].id;
      const asset = randomUUID();
      const key = `org/${org}/jobs/${job}/attempts/${attempt}/original.wav`;
      await control.query(
        `INSERT INTO assets(id,org_id,job_id,attempt_id,project_id,media_type,s3_key,mime_type,bytes,checksum_sha256,details)
        VALUES ($1,$2,$3,$4,$5,'audio',$6,'audio/wav',10,'fixture','{"duration_ms":100}')`,
        [asset, org, job, attempt, placement, key],
      );
      return { asset, job, attempt, key };
    };
    const child = await insertAsset(project);
    const moved = await insertAsset(other);
    const individual = await insertAsset(project);
    await expect(
      control.query("UPDATE jobs SET current_attempt_id=$2 WHERE id=$1", [
        child.job,
        moved.attempt,
      ]),
    ).rejects.toMatchObject({ code: "23503" });
    await expect(
      control.query("UPDATE assets SET project_id=$2 WHERE id=$1", [
        child.asset,
        foreign.body.id,
      ]),
    ).rejects.toMatchObject({ code: "23503" });
    await expect(
      control.query("UPDATE assets SET s3_key='different' WHERE id=$1", [
        child.asset,
      ]),
    ).rejects.toMatchObject({ code: "P0001" });
    await app.delete(root + "/assets/" + individual.asset).expect(204);
    await app.post(path + "/archive").expect(204);
    await app.delete(path).expect(204);
    const recycle = await app.get(root + "/recycle-bin/projects").expect(200);
    expect(recycle.body.items).toHaveLength(1);
    const ttl = await control.query(
      "SELECT purge_after-trashed_at=interval '15 days' AS correct FROM projects WHERE id=$1",
      [project],
    );
    expect(ttl.rows[0].correct).toBe(true);
    await app.get(root + "/assets/" + child.asset).expect(404);
    await app.get(root + "/assets/" + child.asset + "/url").expect(404);
    await app.get(root + "/assets/" + moved.asset).expect(200);
    await app.post(path + "/restore").expect(204);
    expect((await app.get(path).expect(200)).body.status).toBe("ARCHIVED");
    await app.get(root + "/assets/" + child.asset).expect(200);
    const signed = await app
      .get(root + "/assets/" + child.asset + "/url")
      .expect(200);
    expect(signed.body.url).toBe("https://example.invalid/" + child.key);
    await app.get(root + "/assets/" + individual.asset).expect(404);
    await app.delete(path).expect(204);
    await app.post(path + "/purge").expect(202);
    await app.post(path + "/restore").expect(409);
    await app.get(root + "/assets/" + moved.asset).expect(200);
    const keys = await control.query("SELECT s3_key FROM assets WHERE id=$1", [
      child.asset,
    ]);
    expect(keys.rows[0].s3_key).toBe(child.key);

    await control.query("INSERT INTO platform_admins(user_id) VALUES ($1)", [
      id,
    ]);
    const otherUser = strangerProfile.body.id;
    await app
      .patch("/v1/admin/accounts/users/" + otherUser)
      .send({ active: false, reason: "test suspension" })
      .expect(204);
    await stranger.get("/v1/me").expect(403);
    const audit = await control.query(
      "SELECT action,actor_user_id FROM admin_audit WHERE target_id=$1",
      [otherUser],
    );
    expect(audit.rows).toEqual([{ action: "USER_SUSPEND", actor_user_id: id }]);
    await expect(
      control.query("DELETE FROM admin_audit WHERE target_id=$1", [otherUser]),
    ).rejects.toMatchObject({ code: "P0001" });
    await app
      .patch("/v1/admin/accounts/users/" + otherUser)
      .send({ active: true, reason: "test reactivation" })
      .expect(204);
    await stranger.get("/v1/me").expect(200);
    await control.query(
      "UPDATE memberships SET is_active=false WHERE org_id=$1 AND user_id=$2",
      [org, id],
    );
    await app.get(root + "/assets").expect(403);

    await expect(
      pool.query("UPDATE credit_accounts SET available=0 WHERE org_id=$1", [
        org,
      ]),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      transaction(control, async (db) => {
        await db.query(
          "INSERT INTO organizations(id,kind,name) VALUES ($1,'PERSONAL','Rolled back')",
          [randomUUID()],
        );
        throw Error("rollback proof");
      }),
    ).rejects.toThrow("rollback proof");
    expect(
      (
        await control.query(
          "SELECT 1 FROM organizations WHERE name='Rolled back'",
        )
      ).rowCount,
    ).toBe(0);
  } finally {
    await pool.end();
    await control.end();
  }
}, 20_000);

test("installed schema preserves migration-only guards and nullable tenant placement", async () => {
  const control = await disposablePool();
  try {
    const guards =
      await control.query(`SELECT conname, condeferrable FROM pg_constraint
      WHERE conname IN ('users_home_membership_fk','jobs_current_attempt_fk','jobs_project_fk','assets_project_fk','assets_attempt_fk')`);
    expect(guards.rows).toHaveLength(5);
    expect(
      guards.rows.find((row) => row.conname === "users_home_membership_fk")
        ?.condeferrable,
    ).toBe(true);
    const indexed =
      await control.query(`SELECT indexname,indexdef FROM pg_indexes WHERE schemaname='public'
      AND indexname IN ('jobs_active_per_org_idx','credit_ledger_one_terminal_uq','assets_purge_due_idx','projects_purge_due_idx')`);
    expect(indexed.rows).toHaveLength(3);
    // 0023 replaced the one-active-job index with a trigger (3 per org) and
    // the two pricing_rules service CHECKs with a foreign key to services.
    expect(
      indexed.rows.find((row) => row.indexname === "jobs_active_per_org_idx"),
    ).toBeUndefined();
    const replaced =
      await control.query(`SELECT conname AS name FROM pg_constraint
      WHERE conname IN ('pricing_rules_service_unit_fk','pricing_rules_service_check','pricing_rules_unit_matches_service_ck')
      UNION ALL SELECT tgname FROM pg_trigger WHERE NOT tgisinternal AND tgname='jobs_active_per_org_limit'
      ORDER BY 1`);
    expect(replaced.rows.map((row) => row.name)).toEqual([
      "jobs_active_per_org_limit",
      "pricing_rules_service_unit_fk",
    ]);
    const lifecycle =
      await control.query(`SELECT tgname FROM pg_trigger WHERE NOT tgisinternal
      AND tgname IN ('projects_integrity','assets_integrity','jobs_identity','credit_ledger_append_only','admin_audit_append_only')`);
    expect(lifecycle.rows).toHaveLength(5);
    const columns =
      await control.query(`SELECT is_nullable FROM information_schema.columns
      WHERE table_schema='public' AND table_name IN ('jobs','assets') AND column_name='project_id'`);
    expect(columns.rows).toEqual([
      { is_nullable: "YES" },
      { is_nullable: "YES" },
    ]);
  } finally {
    await control.end();
  }
});

test("verified email fills new and existing profiles once under the runtime role", async () => {
  const control = await disposablePool();
  const pool = createPool(
    "postgres://film_runtime:film_runtime@127.0.0.1:55433/film_local",
  );
  const subject = randomUUID();
  const scopes = "openid email film-assets/access";
  const email = "customer@example.test";
  let resolvedEmail: string | null = email;
  let resolutionCount = 0;
  const profile = (scope = scopes, tokenUse = "access") =>
    request(
      createApp(() => {}, {
        pool,
        issuer,
        clientId: "film-local",
        scope: "film-assets/access",
        currentClaims: () => ({
          iss: issuer,
          sub: subject,
          client_id: "film-local",
          scope,
          token_use: tokenUse,
        }),
        resolveEmail: async (token, sub) => {
          expect(token).toBe("fixture-token");
          expect(sub).toBe(subject);
          resolutionCount++;
          return resolvedEmail;
        },
      }),
    )
      .get("/v1/me")
      .set("Authorization", "Bearer fixture-token");
  try {
    await profile(scopes, "id").expect(401);
    expect(resolutionCount).toBe(0);
    const concurrent = await Promise.all(
      Array.from({ length: 4 }, () => profile()),
    );
    expect(concurrent[0].body.email).toBe(email);
    expect(concurrent[0].headers["cache-control"]).toBe("private, no-store");
    for (const response of concurrent) {
      expect(response.status).toBe(200);
      expect(response.body).toEqual(concurrent[0].body);
    }
    const id = concurrent[0].body.id;
    const before = resolutionCount;
    await profile().expect(200, concurrent[0].body);
    expect(resolutionCount).toBe(before);
    await control.query("UPDATE users SET email=NULL WHERE id=$1", [id]);
    await profile("film-assets/access").expect(200, {
      ...concurrent[0].body,
      email: null,
    });
    expect(resolutionCount).toBe(before);
    resolvedEmail = null;
    await profile().expect(200, { ...concurrent[0].body, email: null });
    resolvedEmail = email;
    await profile().expect(200, concurrent[0].body);
    const row = await control.query("SELECT email FROM users WHERE id=$1", [
      id,
    ]);
    expect(row.rows).toEqual([{ email }]);
    await expect(
      pool.query("UPDATE users SET auth_sub=$2 WHERE id=$1", [
        id,
        randomUUID(),
      ]),
    ).rejects.toMatchObject({ code: "42501" });
  } finally {
    await pool.end();
    await control.end();
  }
});
