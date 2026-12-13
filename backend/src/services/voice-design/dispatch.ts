/**
 * Queue delivery and repair for per-item jobs (billing_details.schema_version
 * '3'), next to the legacy (dispatch.ts) and dialogue (dialogue-dispatch.ts)
 * paths. claim_item_dispatch hands out a cooldown ticket for an ACCEPTED job
 * (provider enabled, before its dispatch deadline) or a RECONCILING one
 * (before its resolution deadline) whose lease has lapsed;
 * record_item_dispatch acknowledges the send.
 */
import type { Pool } from "pg";
import type { SendGeneration } from "../../modules/jobs/dispatch.js";

/** Sends one generation message for a schema 3 job. */
export async function dispatchItemJob(
  pool: Pool,
  jobId: string,
  send: SendGeneration,
  cooldown: number,
) {
  const { ticket } = (
    await pool.query<{ ticket: string | null }>(
      "SELECT claim_item_dispatch($1,$2)::text AS ticket",
      [jobId, cooldown],
    )
  ).rows[0];
  if (!ticket) return "skipped" as const;
  try {
    await send(jobId);
  } catch {
    return "deferred" as const;
  }
  // A newer ticket or a changed job state makes this acknowledgment stale.
  await pool.query("SELECT record_item_dispatch($1,$2)", [jobId, ticket]);
  return "sent" as const;
}

export type ItemRepairConfig = {
  batch: number;
  cooldown: number;
  reconciliationMinutes: number;
  /** New voice design jobs are paused: they are not sent; other services' are. */
  recoveryOnly?: boolean;
};

const itemJobs = `FROM jobs j WHERE j.billing_details->>'schema_version'='3'
  AND j.status IN ('ACCEPTED','PROCESSING','RECONCILING')
  AND (j.lease_expires_at IS NULL OR j.lease_expires_at<=statement_timestamp())`;

/**
 * Maintenance for schema 3 jobs. First recover_item_job for every job whose
 * lease or deadline has run out: an ACCEPTED job past its dispatch deadline is
 * refunded, a PROCESSING one without a live lease reconciles (or closes when
 * nothing is in doubt), a RECONCILING one past its deadline closes with what
 * was recorded. Then, with a sender, (re)deliver ACCEPTED and RECONCILING
 * jobs. Recovery-only mode wakes RECONCILING jobs while new designs are paused;
 * accepted jobs of the other item services (sfx, bgm) are still sent.
 */
export async function repairItemJobs(
  pool: Pool,
  send: SendGeneration | undefined,
  config: ItemRepairConfig,
  deadline = Infinity,
) {
  const result = {
    refunded: 0,
    reconciling: 0,
    settled: 0,
    sent: 0,
    deferred: 0,
    failed: 0,
  };
  const due = await pool.query<{ id: string }>(
    `SELECT j.id ${itemJobs} AND CASE j.status
       WHEN 'ACCEPTED' THEN j.dispatch_deadline<=statement_timestamp()
       WHEN 'RECONCILING' THEN j.resolution_deadline<=statement_timestamp()
       ELSE true END
     ORDER BY j.updated_at,j.id LIMIT $1`,
    [config.batch],
  );
  for (const { id } of due.rows) {
    if (Date.now() >= deadline) return result;
    try {
      const { status } = (
        await pool.query<{ status: string }>(
          "SELECT recover_item_job($1,$2) AS status",
          [id, config.reconciliationMinutes],
        )
      ).rows[0];
      if (
        status === "refunded" ||
        status === "reconciling" ||
        status === "settled"
      )
        result[status]++;
    } catch {
      result.failed++;
    }
  }
  if (!send || Date.now() >= deadline) return result;
  const ready = await pool.query<{ id: string }>(
    `SELECT j.id ${itemJobs}
       AND (j.dispatch_retry_after IS NULL OR j.dispatch_retry_after<=statement_timestamp())
       AND (((NOT $2::boolean OR j.service<>'voice_design') AND j.status='ACCEPTED' AND j.current_attempt_id IS NULL
             AND j.dispatch_deadline>statement_timestamp()
             AND EXISTS (SELECT 1 FROM provider_controls
               WHERE provider=(j.billing_details->>'provider') AND enabled))
         OR (j.status='RECONCILING' AND j.resolution_deadline>statement_timestamp()))
     ORDER BY j.updated_at,j.id LIMIT $1`,
    [config.batch, config.recoveryOnly ?? false],
  );
  for (const { id } of ready.rows) {
    if (Date.now() >= deadline) return result;
    try {
      const outcome = await dispatchItemJob(pool, id, send, config.cooldown);
      if (outcome !== "skipped") result[outcome]++;
    } catch {
      result.failed++;
    }
  }
  return result;
}
