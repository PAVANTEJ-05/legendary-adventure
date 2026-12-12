/* eslint-disable @typescript-eslint/no-explicit-any -- fake pool */
import { describe, expect, it, vi } from "vitest";
import { dispatchAdmittedJob } from "../../../src/modules/jobs/admitted-dispatch.js";
import {
  dispatchItemJob,
  repairItemJobs,
} from "../../../src/services/voice-design/dispatch.js";
import { createFakePool } from "../helpers/fake-pool.js";

const JOB = "50000000-0000-4000-8000-000000000301";
const JOB2 = "50000000-0000-4000-8000-000000000302";
const ORG = "20000000-0000-4000-8000-000000000002";
const TICKET = "2026-12-12 10:00:00.123456+00";
const config = { batch: 5, cooldown: 60, reconciliationMinutes: 15 };

describe("dispatchItemJob", () => {
  it("claims a ticket, sends, then records the ticket", async () => {
    const fake = createFakePool().respond(/claim_item_dispatch/, [
      { ticket: TICKET },
    ]);
    const send = vi.fn(async () => undefined);
    await expect(
      dispatchItemJob(fake.pool as any, JOB, send, 60),
    ).resolves.toBe("sent");
    expect(fake.calls.map((c) => [c.text, c.values])).toEqual([
      ["SELECT claim_item_dispatch($1,$2)::text AS ticket", [JOB, 60]],
      ["SELECT record_item_dispatch($1,$2)", [JOB, TICKET]],
    ]);
    expect(send).toHaveBeenCalledWith(JOB);
  });

  it("sends nothing without a ticket", async () => {
    const fake = createFakePool().respond(/claim_item_dispatch/, [
      { ticket: null },
    ]);
    const send = vi.fn();
    await expect(
      dispatchItemJob(fake.pool as any, JOB, send, 60),
    ).resolves.toBe("skipped");
    expect(send).not.toHaveBeenCalled();
  });

  it("defers when the send fails, leaving the ticket's cooldown", async () => {
    const fake = createFakePool().respond(/claim_item_dispatch/, [
      { ticket: TICKET },
    ]);
    const send = vi.fn(async () => {
      throw new Error("queue down");
    });
    await expect(
      dispatchItemJob(fake.pool as any, JOB, send, 60),
    ).resolves.toBe("deferred");
    expect(fake.find(/record_item_dispatch/)).toEqual([]);
  });
});

describe("dispatchAdmittedJob (item)", () => {
  it("routes a schema 3 admission through claim_item_dispatch", async () => {
    const fake = createFakePool().respond(/claim_item_dispatch/, [
      { ticket: TICKET },
    ]);
    const send = vi.fn(async () => undefined);
    await expect(
      dispatchAdmittedJob(
        fake.pool as any,
        { org_id: ORG, job_id: JOB },
        send,
        30,
        "item",
      ),
    ).resolves.toBe("sent");
    expect(fake.find(/claim_mock_dispatch|claim_dialogue_wake/)).toEqual([]);
    expect(fake.find(/claim_item_dispatch/)[0].values).toEqual([JOB, 30]);
  });

  it("keeps the legacy and dialogue paths", async () => {
    const fake = createFakePool().respond(/claim_/, [{ ticket: null }]);
    const send = vi.fn();
    await dispatchAdmittedJob(
      fake.pool as any,
      { org_id: ORG, job_id: JOB },
      send,
      30,
    );
    await dispatchAdmittedJob(
      fake.pool as any,
      { org_id: ORG, job_id: JOB },
      send,
      30,
      "dialogue",
    );
    expect(fake.texts().map((t) => t.match(/claim_\w+/)?.[0])).toEqual([
      "claim_mock_dispatch",
      "claim_dialogue_wake",
    ]);
  });
});

describe("repairItemJobs", () => {
  it("recovers due jobs, then resends ready ones", async () => {
    const fake = createFakePool()
      .respond(/CASE j.status/, [{ id: JOB }, { id: JOB2 }])
      .respondOnce(/recover_item_job/, [{ status: "reconciling" }])
      .respondOnce(/recover_item_job/, [{ status: "refunded" }])
      .respond(/dispatch_retry_after IS NULL/, [{ id: JOB }])
      .respond(/claim_item_dispatch/, [{ ticket: TICKET }]);
    const send = vi.fn(async () => undefined);
    const result = await repairItemJobs(fake.pool as any, send, config);
    expect(result).toEqual({
      refunded: 1,
      reconciling: 1,
      settled: 0,
      sent: 1,
      deferred: 0,
      failed: 0,
    });
    expect(valuesOf(fake, /recover_item_job/)).toEqual([
      [JOB, 15],
      [JOB2, 15],
    ]);
    const due = fake.find(/CASE j.status/)[0];
    expect(due.text).toMatch(/schema_version'='3'/);
    expect(due.values).toEqual([5]);
    expect(send).toHaveBeenCalledWith(JOB);
  });

  it("only recovers without a sender", async () => {
    const fake = createFakePool()
      .respond(/CASE j.status/, [{ id: JOB }])
      .respond(/recover_item_job/, [{ status: "settled" }]);
    const result = await repairItemJobs(fake.pool as any, undefined, config);
    expect(result.settled).toBe(1);
    expect(fake.find(/dispatch_retry_after IS NULL/)).toEqual([]);
  });

  it("counts failures and goes on to the next job", async () => {
    const fake = createFakePool()
      .respond(/CASE j.status/, [{ id: JOB }, { id: JOB2 }])
      .respondOnce(/recover_item_job/, new Error("deadlock"))
      .respondOnce(/recover_item_job/, [{ status: "skipped" }])
      .respond(/dispatch_retry_after IS NULL/, [{ id: JOB }, { id: JOB2 }])
      .respondOnce(/claim_item_dispatch/, new Error("timeout"))
      .respondOnce(/claim_item_dispatch/, [{ ticket: null }]);
    const result = await repairItemJobs(fake.pool as any, vi.fn(), config);
    expect(result).toMatchObject({ failed: 2, sent: 0, refunded: 0 });
    expect(fake.find(/recover_item_job/)).toHaveLength(2);
  });

  it("stops at the deadline", async () => {
    const fake = createFakePool().respond(/CASE j.status/, [{ id: JOB }]);
    const result = await repairItemJobs(fake.pool as any, vi.fn(), config, 0);
    expect(result.failed).toBe(0);
    expect(fake.find(/recover_item_job/)).toEqual([]);
  });
});

function valuesOf(fake: ReturnType<typeof createFakePool>, pattern: RegExp) {
  return fake.find(pattern).map((c) => c.values);
}
