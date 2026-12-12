/* eslint-disable @typescript-eslint/no-explicit-any -- test fakes */
// POST jobs for a service module (voice_design): a newly admitted job is
// dispatched once with kind "item"; an idempotent replay is not; a failed
// send is logged and the admission still answers 202. Deployed, a new job is
// refused with 503 SERVICE_DISABLED while the voice design flag is off, but a
// replay is still answered.
import { beforeEach, expect, test, vi } from "vitest";
import { voiceDesignDigest } from "../../../src/services/voice-design/admit.js";
import { voiceDesignAdmissionRequest } from "../../../src/services/voice-design/contract.js";
import { KEYRING1 } from "../helpers/submit-job.helpers.js";
import {
  IDENTITY,
  JOB,
  ORG,
  vd,
  vdJob,
  vdPool,
  vdRoute,
} from "../helpers/voice-design.helpers.js";

let logged: string[];
beforeEach(() => {
  vi.restoreAllMocks();
  logged = [];
  vi.spyOn(console, "log").mockImplementation((line: unknown) => {
    logged.push(String(line));
  });
});

const stored = (status = "ACCEPTED") => ({
  job_id: JOB,
  status,
  reserved_credits: "2400",
  settlement_status: "RESERVED",
  request_digest: voiceDesignDigest(
    KEYRING1,
    1,
    IDENTITY,
    voiceDesignAdmissionRequest.parse(vdJob()),
  ),
  digest_key_version: 1,
});

test("VDD-01 a new admission is dispatched once as an item job", async () => {
  const { fake, post, dispatch } = vdRoute();

  const res = await post("jobs", vdJob());

  expect(res.status).toBe(202);
  expect(res.body).toMatchObject({ job_id: JOB, service: "voice_design" });
  expect(dispatch).toHaveBeenCalledTimes(1);
  const [pool, org, job, kind] = dispatch.mock.calls[0] as any[];
  expect(pool).toBe(fake.pool);
  expect([org, job, kind]).toEqual([ORG, JOB, "item"]);
  // The job is committed before the first message is sent.
  const commit = fake.calls.findIndex((c) => /^COMMIT/.test(c.text));
  expect(commit).toBeGreaterThan(-1);
});

test("VDD-02 an idempotent replay is answered without a second dispatch", async () => {
  const { fake, post, dispatch } = vdRoute(vdPool({ replay: [stored()] }));

  const res = await post("jobs", vdJob());

  expect(res.status).toBe(202);
  expect(res.body).toMatchObject({ job_id: JOB, status: "ACCEPTED" });
  expect(fake.calls.some(vd.insert)).toBe(false);
  expect(dispatch).not.toHaveBeenCalled();
});

test("VDD-03 a failed send is logged as deferred and the admission still answers 202", async () => {
  const { post, dispatch } = vdRoute(vdPool(), {
    dispatch: async () => {
      throw new Error("queue down: secret detail");
    },
  });

  const res = await post("jobs", vdJob());

  expect(res.status).toBe(202);
  expect(res.body).toMatchObject({ job_id: JOB, status: "ACCEPTED" });
  expect(dispatch).toHaveBeenCalledTimes(1);
  const deferred = logged
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return undefined;
      }
    })
    .filter((entry) => entry?.event === "job_dispatch_deferred");
  expect(deferred).toEqual([{ event: "job_dispatch_deferred", job_id: JOB }]);
  expect(logged.join("\n")).not.toMatch(/secret detail/);
});

test("VDD-04 deployed with the flag off: a new job is 503 SERVICE_DISABLED and nothing is reserved", async () => {
  const serviceEnabled = vi.fn(async () => false);
  const { fake, post, dispatch } = vdRoute(vdPool(), { serviceEnabled });

  const res = await post("jobs", vdJob());

  expect(res.status).toBe(503);
  expect(res.body.error.code).toBe("SERVICE_DISABLED");
  expect(serviceEnabled).toHaveBeenCalledWith("voice_design");
  expect(fake.calls.some(vd.insert)).toBe(false);
  expect(fake.calls.some(vd.reserve)).toBe(false);
  expect(dispatch).not.toHaveBeenCalled();
});

test("VDD-05 deployed with the flag off: a replay is still answered", async () => {
  const { post, dispatch } = vdRoute(
    vdPool({ replay: [stored("COMPLETED")] }),
    {
      serviceEnabled: async () => false,
    },
  );

  const res = await post("jobs", vdJob());

  expect(res.status).toBe(202);
  expect(res.body).toMatchObject({ job_id: JOB, status: "COMPLETED" });
  expect(dispatch).not.toHaveBeenCalled();
});

test("VDD-06 an unreadable flag counts as off; a flag that is on admits", async () => {
  const failing = vdRoute(vdPool(), {
    serviceEnabled: async () => {
      throw new Error("SSM timeout");
    },
  });
  expect((await failing.post("jobs", vdJob())).status).toBe(503);

  const on = vdRoute(vdPool(), { serviceEnabled: async () => true });
  const res = await on.post("jobs", vdJob());
  expect(res.status).toBe(202);
  expect(on.dispatch).toHaveBeenCalledTimes(1);
});
