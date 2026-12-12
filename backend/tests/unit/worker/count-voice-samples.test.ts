/* eslint-disable @typescript-eslint/no-explicit-any -- test fakes */
// Storage inventory and voice previews: an org variant's
// variants/{n}/sample.wav under its attempt and a GLOBAL voice's
// global/voices/{voice_id}/sample.wav are known keys. They count as orphans
// only when no voices row points at them and their job is finished, and the
// inventory never removes them (the voice purge owns them).
import { afterEach, describe, expect, it, vi } from "vitest";
import { inspectStorageInventory } from "../../../src/modules/jobs/storage-inventory.js";
import { createFakePool, type QueryCall } from "../helpers/fake-pool.js";
import {
  A2,
  J2,
  ORG,
  freezeClock,
  makeStore,
  type Listed,
} from "../helpers/worker-dlq.helpers.js";

const T0 = 1796817601000; // 2026-12-09 12:00:01 UTC
const OLD = new Date("2026-12-09T09:55:00Z");
const PFX = `org/${ORG}/jobs/${J2}/attempts/${A2}/`;
const object = (key: string, bytes = 1000): Listed => ({
  key,
  bytes,
  modified: OLD,
});
const V1 = object(`${PFX}variants/1/sample.wav`);
const V2 = object(`${PFX}variants/2/sample.wav`);
const G1 = object("global/voices/voice_k51uwnhqgsto/sample.wav");
const STRAY = object(`org/${ORG}/elsewhere/sample.wav`);

const isSamples = (c: QueryCall) => /unnest\(\$1::text\[\]/.test(c.text);

function arrange(objects: Listed[], kept: string[]) {
  freezeClock(T0);
  const fake = createFakePool();
  fake.respond(/^INSERT INTO storage_inventory/, []);
  fake.respond(/^SELECT revision,state FROM storage_inventory/, [
    { revision: "r-1", state: { assetsDone: true } },
  ]);
  fake.respond(/jsonb_to_recordset/, []);
  fake.respond(isSamples, (c: QueryCall) =>
    (c.values?.[0] as string[])
      .filter((key) => kept.includes(key))
      .map((key) => ({ key })),
  );
  fake.respond(/^UPDATE storage_inventory/, { rows: [], rowCount: 1 });
  const { store, openStore } = makeStore(fake.calls, {
    pages: [{ objects }],
  });
  const run = () =>
    inspectStorageInventory(
      fake.pool as any,
      openStore as any,
      10,
      T0 + 115_000,
    );
  return { fake, store, run };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("Storage inventory and voice previews", () => {
  it("counts referenced variant and GLOBAL samples as known, not orphans", async () => {
    const h = arrange([V1, V2, G1], [V1.key, V2.key, G1.key]);

    const { report } = await h.run();

    expect(report).toMatchObject({
      objects: "3",
      bytes: "3000",
      orphans: "0",
    });
    const lookup = h.fake.calls.find(isSamples)!;
    expect(lookup.values).toEqual([
      [V1.key, V2.key, G1.key],
      [ORG, ORG, null],
      [J2, J2, null],
    ]);
    expect(lookup.text).toMatch(/v\.preview_key=k\.key/);
    expect(lookup.text).toMatch(/'ACCEPTED','PROCESSING','RECONCILING'/);
    // Voice samples never reach the job-output lookup or a cleanup.
    const outputs = h.fake.calls.find((c) => /jsonb_to_recordset/.test(c.text));
    expect(JSON.parse(String(outputs?.values?.[0]))).toEqual([]);
    expect(h.store.remove).not.toHaveBeenCalled();
    expect(h.store.verifyUnversioned).not.toHaveBeenCalled();
    expect(h.fake.find(/begin_storage_cleanup/)).toEqual([]);
  });

  it("counts an unreferenced sample of a finished job as an orphan but leaves it in place", async () => {
    const h = arrange([V1, V2, G1], [V1.key]);

    const { report } = await h.run();

    expect(report).toMatchObject({ objects: "3", orphans: "2" });
    expect(h.store.remove).not.toHaveBeenCalled();
    expect(h.fake.find(/begin_storage_cleanup/)).toEqual([]);
  });

  it("still counts unknown keys as orphans and asks nothing about voices without samples", async () => {
    const h = arrange([STRAY], []);

    const { report } = await h.run();

    expect(report).toMatchObject({ objects: "1", orphans: "1" });
    expect(h.fake.calls.some(isSamples)).toBe(false);
  });

  it("does not treat look-alike keys as voice samples", async () => {
    const odd = [
      object(`${PFX}variants/one/sample.wav`),
      object(`${PFX}variants/1/sample.mp3`),
      object("global/voices/not-a-voice/sample.wav"),
      object("global/voices/voice_x/extra/sample.wav"),
    ];
    const h = arrange(
      odd,
      odd.map((o) => o.key),
    );

    const { report } = await h.run();

    expect(report).toMatchObject({ objects: "4", orphans: "4" });
    expect(h.fake.calls.some(isSamples)).toBe(false);
  });
});
