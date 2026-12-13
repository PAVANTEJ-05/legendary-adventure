// The audio worker's maintenance runs item repair for every item service when
// it is the first worker (voice design off on that Worker). Voice design's
// pause must still reach the repair, as it does through voice design's own.
import { beforeEach, describe, expect, it, vi } from "vitest";

const repair = vi.hoisted(() => vi.fn(async () => ({ sent: 0 })));
vi.mock("../../../src/services/voice-design/dispatch.js", () => ({
  repairItemJobs: repair,
}));

const { audioGenerationWorker, audioWorkerSettings } = await import(
  "../../../src/services/audio-generation/worker.js"
);

const worker = () =>
  audioGenerationWorker({
    services: ["sfx", "bgm"],
    openProvider: vi.fn() as never,
    openStore: vi.fn() as never,
    settings: () => audioWorkerSettings({}),
  });

describe("audio worker maintenance", () => {
  beforeEach(() => repair.mockClear());

  it.each([true, false, undefined])(
    "passes recoveryOnly=%s to item repair",
    async (recoveryOnly) => {
      const send = vi.fn();
      await worker().maintain({} as never, {
        send,
        deadline: 123,
        recoveryOnly,
      });
      expect(repair).toHaveBeenCalledExactlyOnceWith(
        {},
        send,
        expect.objectContaining({ recoveryOnly }),
        123,
      );
    },
  );
});
