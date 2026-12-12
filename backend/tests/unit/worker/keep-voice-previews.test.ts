/* eslint-disable @typescript-eslint/no-explicit-any -- fake pool and store */
import { describe, expect, it, vi } from "vitest";
import {
  cleanJobStorage,
  type PurgeStore,
} from "../../../src/modules/jobs/verified-purge.js";
import { createFakePool } from "../helpers/fake-pool.js";

// cleanJobStorage on a voice_design job prefix: previews still held by a voice
// row are kept (the voice outlives the job's project and the voice purge
// deletes them); unreferenced previews are deleted like other job files.

const ORG = "20000000-0000-4000-8000-000000000002";
const JOB = "50000000-0000-4000-8000-000000000601";
const ATTEMPT = "60000000-0000-4000-8000-000000000601";
const PREFIX = `org/${ORG}/jobs/${JOB}/attempts/`;
const preview = (n: number) => `${PREFIX}${ATTEMPT}/variants/${n}/sample.wav`;
const OLD = new Date("2026-11-01T00:00:00Z");

function store(keys: string[]) {
  const objects = new Set(keys);
  return {
    objects,
    verifyUnversioned: vi.fn(async () => undefined),
    list: vi.fn(async (prefix: string, limit: number) =>
      [...objects]
        .filter((key) => key.startsWith(prefix))
        .slice(0, limit)
        .map((key) => ({ key, bytes: 3, modified: OLD })),
    ),
    remove: vi.fn(async (key: string) => {
      objects.delete(key);
    }),
  } satisfies PurgeStore & { objects: Set<string> };
}

function pool(mode: "erase" | "orphan", live: string[]) {
  return createFakePool()
    .respond(/begin_storage_cleanup/, [{ mode }])
    .respond(
      /FROM voices WHERE job_id/,
      live.map((preview_key) => ({ preview_key })),
    )
    .respond(/finish_storage_cleanup/, [{ finished: true }]);
}

const job = { id: JOB, org_id: ORG };

describe("cleanJobStorage with voice previews", () => {
  it("erases a purged project's design job but keeps the previews of live voices", async () => {
    const fake = pool("erase", [preview(1), preview(2)]);
    const s = store([preview(1), preview(2), preview(3)]);
    await expect(
      cleanJobStorage(fake.pool as any, s, job, "erase", Infinity),
    ).resolves.toBe(true);
    expect(s.remove.mock.calls).toEqual([[preview(3)]]);
    expect([...s.objects]).toEqual([preview(1), preview(2)]);
    expect(fake.find(/FROM voices WHERE job_id/)[0].values).toEqual([JOB, ORG]);
    expect(fake.find(/finish_storage_cleanup/)[0].values).toEqual([
      JOB,
      "erase",
    ]);
  });

  it("deletes unreferenced previews of a failed job (orphan mode)", async () => {
    const fake = pool("orphan", []);
    const s = store([preview(1)]);
    await expect(
      cleanJobStorage(fake.pool as any, s, job, "orphan", Infinity),
    ).resolves.toBe(true);
    expect(s.objects.size).toBe(0);
  });

  it("does not finish while an unexpected object remains", async () => {
    const fake = pool("erase", [preview(1)]);
    const s = store([preview(1)]);
    // An object written after the first listing.
    s.list.mockImplementationOnce(async () => [
      { key: preview(1), bytes: 3, modified: OLD },
    ]);
    s.objects.add(`${PREFIX}${ATTEMPT}/original.wav`);
    s.remove.mockImplementation(async () => undefined);
    await expect(
      cleanJobStorage(fake.pool as any, s, job, "erase", Infinity),
    ).resolves.toBe(false);
    expect(fake.find(/finish_storage_cleanup/)).toEqual([]);
  });

  it("still refuses a malformed key under the job prefix", async () => {
    const fake = pool("erase", []);
    const s = store([`${PREFIX}${ATTEMPT}/variants/0/sample.wav`]);
    await expect(
      cleanJobStorage(fake.pool as any, s, job, "erase", Infinity),
    ).rejects.toThrow("Unexpected object on job prefix");
    expect(s.remove).not.toHaveBeenCalled();
  });

  it("keeps the audio-job path unchanged: no voice lookup, one-object emptiness check", async () => {
    const fake = pool("erase", []);
    const s = store([`${PREFIX}${ATTEMPT}/original.wav`]);
    await cleanJobStorage(fake.pool as any, s, job, "erase", Infinity);
    expect(fake.find(/FROM voices/)).toEqual([]);
    expect(s.list.mock.calls).toEqual([
      [PREFIX, 10],
      [PREFIX, 1],
    ]);
  });
});
