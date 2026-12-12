import { randomBytes, randomUUID } from "node:crypto";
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
import { ApiError } from "../../../src/common/api-error.js";
import { transaction } from "../../../src/database/client.js";
import {
  admitJob,
  MAX_ACTIVE_JOBS_PER_ORG,
  type AdmissionConfig,
} from "../../../src/modules/jobs/admission.js";
import type { AdmissionRequest } from "../../../src/modules/jobs/contracts.js";
import type { JobIdentity } from "../../../src/modules/jobs/replay.js";
import {
  barrier,
  closeServers,
  envelope,
  estimateRequestV,
  jobRow,
  mockRule,
  money,
  ownerPool,
  project,
  runtimePool,
  serveApp,
  tenant,
  type Tenant,
} from "../helpers/api-fixtures.js";

let OWNER: Pool;
let pool: Pool;
let MOCK_V: number;

const KEY1 = randomBytes(32);
const CONFIG: AdmissionConfig = {
  settings: {
    JOB_DISPATCH_DEADLINE_MINUTES: 30,
    MAX_RECONCILING_JOBS_PER_ORG: 2,
  },
  digests: { current: 1, keys: new Map([[1, KEY1]]) },
};

beforeAll(async () => {
  OWNER = await ownerPool();
  pool = runtimePool();
  MOCK_V = (await mockRule(OWNER)).version;
  const mock = await OWNER.query(
    "select enabled from provider_controls where provider = 'mock'",
  );
  expect(mock.rows[0]?.enabled).toBe(true);
});
afterEach(async () => {
  await closeServers();
});
afterAll(async () => {
  await pool?.end();
  await OWNER?.end();
});

async function baseline() {
  const A = await tenant(OWNER, { available: 10n });
  const P = await project(OWNER, A, { status: "ACTIVE" });
  const identity: JobIdentity = {
    org: A.org,
    user: A.user,
    key: "it-" + randomUUID(),
  };
  const request: AdmissionRequest = {
    ...estimateRequestV(),
    project_id: P,
    max_authorized_credits: "4",
  } as AdmissionRequest;
  return { A, P, identity, request };
}

const admit = (identity: JobIdentity, request: AdmissionRequest) =>
  transaction(pool, (c) => admitJob(c, identity, request, CONFIG));

async function rejection(promise: Promise<unknown>) {
  return promise.then(
    () => undefined,
    (e: unknown) => e as ApiError & { status: number; code: string },
  );
}

function routeApp(t: Tenant) {
  const dispatchSpy = vi.fn(async () => {});
  return serveApp(pool, t.sub, {
    admission: async () => CONFIG,
    dispatch: dispatchSpy,
  }).then((app) => ({ app, dispatchSpy }));
}

const submit = (
  app: Awaited<ReturnType<typeof routeApp>>["app"],
  t: Tenant,
  key: string,
  body: unknown,
) =>
  app.call("POST", "/v1/orgs/" + t.org + "/jobs", {
    headers: { "Idempotency-Key": key },
    body,
  });

/** The state AJ-01 describes, for one admitted job. */
async function expectAdmitted(A: Tenant, P: string) {
  const state = await money(OWNER, A.org);
  expect(state.wallet).toBe("6 / 4");
  expect(state.jobs).toHaveLength(1);
  const job = state.jobs[0];
  expect(job.status).toBe("ACCEPTED");
  expect(String(job.reserved_credits)).toBe("4");
  expect(String(job.max_authorized_credits)).toBe("4");
  expect(job.digest_key_version).toBe(1);
  expect(job.pricing_version).toBe(MOCK_V);
  expect(job.project_id).toBe(P);
  expect(job.billing_details.provider).toBe("mock");
  expect(job.billing_details.estimated_credits).toBe("3");
  expect(job.billing_details.max_credits).toBe("4");
  const skew = (
    await OWNER.query<{ s: number }>(
      "select abs(extract(epoch from ($1::timestamptz - (now() + interval '30 minutes'))))::float8 as s",
      [job.dispatch_deadline],
    )
  ).rows[0].s;
  expect(skew).toBeLessThanOrEqual(5);
  expect(state.reservations).toEqual([
    {
      job_id: job.id,
      org_id: A.org,
      authorized_amount: "4",
      settled_amount: null,
      status: "RESERVED",
    },
  ]);
  expect(state.ledger).toHaveLength(1);
  expect(state.ledger[0]).toMatchObject({
    kind: "RESERVE",
    job_id: job.id,
    available_delta: "-4",
    reserved_delta: "4",
    operation_key: "reserve:" + job.id,
    actor_type: "USER",
    actor_user_id: A.user,
  });
  return job;
}

describe("admitJob", () => {
  it("AJ-01 a new job, its hold and its ledger row are committed together", async () => {
    const { A, P, identity, request } = await baseline();

    await admit(identity, request);

    await expectAdmitted(A, P);
  });

  it("AJ-02 too few credits leaves no job and no hold", async () => {
    const { A, identity, request } = await baseline();
    await OWNER.query(
      "update credit_accounts set available = 3 where org_id = $1",
      [A.org],
    );

    const error = await rejection(admit(identity, request));

    expect(error).toBeInstanceOf(ApiError);
    expect(error?.status).toBe(409);
    expect(error?.code).toBe("INSUFFICIENT_CREDITS");
    const state = await money(OWNER, A.org);
    expect(state.wallet).toBe("3 / 0");
    expect(state.jobs).toHaveLength(0);
    expect(state.reservations).toHaveLength(0);
    expect(state.ledger).toHaveLength(0);
  });

  it("AJ-04 a price above the authorisation is refused with the fresh estimate", async () => {
    const { A, request } = await baseline();
    const { app, dispatchSpy } = await routeApp(A);

    const res = await submit(app, A, "it-" + randomUUID(), {
      ...request,
      max_authorized_credits: "3",
    });

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("ESTIMATE_CHANGED");
    expect(res.body.error.estimate).toMatchObject({
      estimated_credits: "3",
      max_credits: "4",
    });
    expect(res.body.error.estimate).toHaveProperty("pricing_version");
    envelope(res);
    const state = await money(OWNER, A.org);
    expect(state.wallet).toBe("10 / 0");
    expect(state.jobs).toHaveLength(0);
    expect(dispatchSpy).not.toHaveBeenCalled();
  });

  it("AJ-05 a fourth job waits for the first three", async () => {
    const { A, identity, request } = await baseline();
    // Migration 0023: up to MAX_ACTIVE_JOBS_PER_ORG (3) active jobs per org.
    for (let i = 1; i < MAX_ACTIVE_JOBS_PER_ORG; i++)
      await jobRow(OWNER, A, { status: "ACCEPTED" });
    await admit(identity, request);

    const error = await rejection(
      admit({ ...identity, key: "it-" + randomUUID() }, request),
    );

    expect(error).toBeInstanceOf(ApiError);
    expect(error?.status).toBe(409);
    expect(error?.code).toBe("ACTIVE_JOB_LIMIT");
    const state = await money(OWNER, A.org);
    expect(state.wallet).toBe("6 / 4");
    expect(state.jobs).toHaveLength(MAX_ACTIVE_JOBS_PER_ORG);
  });

  it("AJ-06 two simultaneous submissions for the last active slot admit one", async () => {
    const { A, request } = await baseline();
    for (let i = 1; i < MAX_ACTIVE_JOBS_PER_ORG; i++)
      await jobRow(OWNER, A, { status: "ACCEPTED" });
    const { app, dispatchSpy } = await routeApp(A);

    const results = await Promise.all([
      submit(app, A, "k1-" + randomUUID(), request),
      submit(app, A, "k2-" + randomUUID(), request),
    ]);

    expect(results.map((r) => r.status).sort()).toEqual([202, 409]);
    expect(results.find((r) => r.status === 409)!.body.error.code).toBe(
      "ACTIVE_JOB_LIMIT",
    );
    const state = await money(OWNER, A.org);
    expect(state.jobs).toHaveLength(MAX_ACTIVE_JOBS_PER_ORG);
    expect(state.wallet).toBe("6 / 4");
    expect(state.ledger.filter((l) => l.kind === "RESERVE")).toHaveLength(1);
    expect(dispatchSpy).toHaveBeenCalledTimes(1);
  });

  it("AJ-08 two unresolved jobs block a new one", async () => {
    const { A, identity, request } = await baseline();
    await jobRow(OWNER, A, { status: "RECONCILING" });
    await jobRow(OWNER, A, { status: "RECONCILING" });

    const error = await rejection(admit(identity, request));

    expect(error).toBeInstanceOf(ApiError);
    expect(error?.status).toBe(409);
    expect(error?.code).toBe("RECONCILING_JOB_LIMIT");
    expect((await money(OWNER, A.org)).wallet).toBe("10 / 0");
  });

  it("AJ-12 the switch row stays share-locked until admission commits", async () => {
    const { A, P, identity, request } = await baseline();
    const returned = barrier();
    const gate = barrier();
    const call = transaction(pool, async (c) => {
      const value = await admitJob(c, identity, request, CONFIG);
      returned.open();
      await gate.promise;
      return value;
    });
    await returned.promise;
    let ownerError: { code?: string } | undefined;
    try {
      ownerError = await transaction(OWNER, (c) =>
        c.query(
          "select 1 from provider_controls where provider = 'mock' for update nowait",
        ),
      ).then(
        () => undefined,
        (e: unknown) => e as { code?: string },
      );
    } finally {
      gate.open();
    }
    await call;

    expect(ownerError?.code).toBe("55P03");
    await expectAdmitted(A, P);
  });

  it("AJ-13 a replay returns the same job, holds nothing new and does not dispatch", async () => {
    const { A, request } = await baseline();
    const { app, dispatchSpy } = await routeApp(A);
    const key = "it-" + randomUUID();

    const first = await submit(app, A, key, request);
    const second = await submit(app, A, key, request);

    for (const res of [first, second]) {
      expect(res.status).toBe(202);
      expect(res.body).toMatchObject({
        status: "ACCEPTED",
        settlement_status: "RESERVED",
        reserved_credits: "4",
      });
    }
    expect(second.body.job_id).toBe(first.body.job_id);
    const state = await money(OWNER, A.org);
    expect(state.wallet).toBe("6 / 4");
    expect(state.jobs).toHaveLength(1);
    expect(state.reservations).toHaveLength(1);
    expect(state.ledger.filter((l) => l.kind === "RESERVE")).toHaveLength(1);
    expect(dispatchSpy).toHaveBeenCalledTimes(1);
  });

  it("AJ-15 simultaneous identical submissions make one job", async () => {
    const { A, request } = await baseline();
    const { app } = await routeApp(A);
    const key = "it-" + randomUUID();

    const results = await Promise.all(
      Array.from({ length: 8 }, () => submit(app, A, key, request)),
    );

    expect(results.map((r) => r.status)).toEqual(Array(8).fill(202));
    expect(new Set(results.map((r) => r.body.job_id)).size).toBe(1);
    const state = await money(OWNER, A.org);
    expect(state.jobs).toHaveLength(1);
    expect(state.ledger.filter((l) => l.kind === "RESERVE")).toHaveLength(1);
    expect(state.wallet).toBe("6 / 4");
  });

  it("AJ-19 a failure after the hold rolls everything back", async () => {
    const { A, identity, request } = await baseline();
    const boom = new Error("boom");

    const error = await rejection(
      transaction(pool, async (c) => {
        await admitJob(c, identity, request, CONFIG);
        throw boom;
      }),
    );

    expect(error).toBe(boom);
    const state = await money(OWNER, A.org);
    expect(state.wallet).toBe("10 / 0");
    expect(state.jobs).toHaveLength(0);
    expect(state.reservations).toHaveLength(0);
    expect(state.ledger).toHaveLength(0);
  });
});

describe.sequential("admitJob (serial)", () => {
  it("AJ-10 a switched-off provider admits nothing (serial)", async () => {
    const { A, identity, request } = await baseline();
    const before = (
      await OWNER.query(
        "select enabled from provider_controls where provider = 'mock'",
      )
    ).rows[0].enabled;
    try {
      await OWNER.query(
        "update provider_controls set enabled = false where provider = 'mock'",
      );

      const error = await rejection(admit(identity, request));

      expect(error).toBeInstanceOf(ApiError);
      expect(error?.status).toBe(503);
      expect(error?.code).toBe("PROVIDER_UNAVAILABLE");
      const state = await money(OWNER, A.org);
      expect(state.wallet).toBe("10 / 0");
      expect(state.jobs).toHaveLength(0);
    } finally {
      await OWNER.query(
        "update provider_controls set enabled = $1 where provider = 'mock'",
        [before],
      );
    }
  });
});
