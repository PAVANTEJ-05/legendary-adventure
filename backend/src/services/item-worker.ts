/**
 * Per-item (billing_details.schema_version '3') jobs in the Worker: voice
 * design and the audio services (sfx, bgm) each have a worker; this routes a
 * job to the one for its service. Item job repair (recover, redeliver) runs
 * once per maintenance pass whichever workers are on.
 */
import type { Pool } from "pg";
import type { SendGeneration } from "../modules/jobs/dispatch.js";

export type ItemWorker = {
  /** The services this worker runs. */
  services: readonly string[];
  /**
   * The longest this worker's run may take from the moment it is routed. The
   * run's deadline is the sooner of the Worker's and this; a worker whose
   * calls must end inside a short job lease sets it.
   */
  maxRunMs?: number;
  run(
    pool: Pool,
    jobId: string,
    deadline?: number,
  ): Promise<{ status: string }>;
  deadLetter(pool: Pool, jobId: string): Promise<string>;
  /** Item job repair first, then the worker's own maintenance. */
  maintain(
    pool: Pool,
    options: {
      send?: SendGeneration;
      deadline: number;
      /** Voice design is paused: repair and reconcile, send no new design. */
      recoveryOnly?: boolean;
    },
  ): Promise<object>;
};

/**
 * One worker for the Worker handler from those that are on, or undefined.
 * Each job goes to the worker of its service.
 * The first worker's maintenance repairs item jobs (voice design's when it is
 * on); the others' maintenance is not run, since it is the same repair.
 */
export function itemWorkers(
  ...candidates: (ItemWorker | undefined)[]
): ItemWorker | undefined {
  const workers = candidates.filter((worker) => worker !== undefined);
  if (!workers.length) return undefined;
  // Always routed by service, even with one worker: a job of a service that
  // is off here is skipped and closes at its deadline.
  const owner = async (pool: Pool, jobId: string) => {
    const { rows } = await pool.query<{ service: string }>(
      "SELECT service FROM jobs WHERE id=$1 AND billing_details->>'schema_version'='3'",
      [jobId],
    );
    const service = rows[0]?.service;
    return workers.find(
      (worker) => service && worker.services.includes(service),
    );
  };
  return {
    services: workers.flatMap((worker) => worker.services),
    async run(pool, jobId, deadline) {
      const worker = await owner(pool, jobId);
      if (!worker) return { status: "skipped" };
      const cap =
        worker.maxRunMs === undefined
          ? undefined
          : Date.now() + worker.maxRunMs;
      const runDeadline =
        deadline === undefined
          ? cap
          : cap === undefined
            ? deadline
            : Math.min(deadline, cap);
      return worker.run(pool, jobId, runDeadline);
    },
    async deadLetter(pool, jobId) {
      // resolve_item_dead_letter is the same for every item service.
      return ((await owner(pool, jobId)) ?? workers[0]).deadLetter(pool, jobId);
    },
    maintain: (pool, options) => workers[0].maintain(pool, options),
  };
}
