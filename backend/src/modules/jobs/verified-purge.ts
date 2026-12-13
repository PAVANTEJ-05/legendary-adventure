import type { Pool } from "pg";

export type PurgeStore = {
  verifyUnversioned(): Promise<void>;
  list(
    prefix: string,
    limit: number,
  ): Promise<{ key: string; bytes: number; modified: Date }[]>;
  remove(key: string): Promise<void>;
};
export type OpenPurgeStore = () => Promise<PurgeStore>;

export const orphanGraceMs = 60 * 60 * 1000;
const pageSize = 10;
// v1 outputs plus v2 dialogue checkpoints (calls/000.wav-calls/099.wav).
const outputName =
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\/(original\.wav|manifest\.json|calls\/[0-9]{3}\.wav)$/;
// v3 voice previews (variants/1/sample.wav..variants/100/sample.wav). A preview
// still referenced by a voice row belongs to that org-owned voice, which
// outlives the job's project: it is kept, and the voice purge deletes it.
const previewName =
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\/variants\/[1-9][0-9]{0,2}\/sample\.wav$/;

/** Preview keys of the job's voices that have not been purged. */
async function livePreviews(pool: Pool, job: { id: string; org_id: string }) {
  const { rows } = await pool.query<{ preview_key: string }>(
    "SELECT preview_key FROM voices WHERE job_id=$1 AND org_id=$2 AND preview_key IS NOT NULL",
    [job.id, job.org_id],
  );
  return new Set(rows.map((row) => row.preview_key));
}

export async function cleanJobStorage(
  pool: Pool,
  store: PurgeStore,
  job: { id: string; org_id: string },
  expectedMode: "erase" | "orphan",
  deadline: number,
) {
  const { mode } = (
    await pool.query<{ mode: "erase" | "orphan" | null }>(
      "SELECT begin_storage_cleanup($1) AS mode",
      [job.id],
    )
  ).rows[0];
  if (mode !== expectedMode || Date.now() >= deadline) return false;
  const prefix = `org/${job.org_id}/jobs/${job.id}/attempts/`;
  const objects = await store.list(prefix, pageSize);
  const cutoff = Date.now() - orphanGraceMs;
  let kept: Set<string> | undefined;
  for (const object of objects) {
    if (Date.now() >= deadline) return false;
    const name = object.key.startsWith(prefix)
      ? object.key.slice(prefix.length)
      : undefined;
    const preview = name !== undefined && previewName.test(name);
    if (name === undefined || (!preview && !outputName.test(name)))
      throw new Error("Unexpected object on job prefix");
    if (preview) {
      kept ??= await livePreviews(pool, job);
      if (kept.has(object.key)) continue;
    }
    if (mode === "erase" || object.modified.getTime() <= cutoff)
      await store.remove(object.key);
  }
  if (Date.now() >= deadline) return false;
  // Without voice previews this is the original one-object emptiness check.
  const left = await store.list(prefix, kept ? pageSize : 1);
  if (left.some((object) => !kept?.has(object.key))) return false;
  const { finished } = (
    await pool.query<{ finished: boolean }>(
      "SELECT finish_storage_cleanup($1,$2) AS finished",
      [job.id, mode],
    )
  ).rows[0];
  return finished;
}

export async function purgeWorkspaceStorage(
  pool: Pool,
  openStore: OpenPurgeStore,
  limit: number,
  deadline = Infinity,
) {
  const counts = { projects: 0, assetsPending: 0, cleaned: 0, deferred: 0 };
  const projects = await pool.query<{ id: string; org_id: string }>(
    `SELECT id,org_id FROM projects WHERE status='TRASHED' AND purge_after<=statement_timestamp()
     ORDER BY purge_after,id LIMIT $1`,
    [limit],
  );
  for (const { id, org_id } of projects.rows) {
    if (Date.now() >= deadline) return counts;
    await pool.query("SELECT advance_project_purge($1,$2)", [org_id, id]);
  }

  const children = await pool.query<{ id: string; org_id: string }>(
    `SELECT a.id,a.org_id FROM assets a WHERE a.media_type='audio' AND a.deletion_status='TRASHED'
      AND (a.purge_after<=statement_timestamp() OR EXISTS (
        SELECT 1 FROM projects p WHERE p.org_id=a.org_id AND p.id=a.trashed_by_project AND p.status='PURGE_PENDING'))
     ORDER BY a.purge_after,a.id LIMIT $1`,
    [limit],
  );
  for (const { id, org_id } of children.rows) {
    if (Date.now() >= deadline) return counts;
    const { advanced } = (
      await pool.query<{ advanced: boolean }>(
        "SELECT advance_asset_purge($1,$2) AS advanced",
        [org_id, id],
      )
    ).rows[0];
    if (advanced) counts.assetsPending++;
  }

  const jobs = await pool.query<{ id: string; org_id: string }>(
    `SELECT j.id,j.org_id FROM jobs j
     LEFT JOIN assets a ON a.job_id=j.id AND a.org_id=j.org_id
     LEFT JOIN projects p ON p.id=j.project_id AND p.org_id=j.org_id
     WHERE j.status IN ('COMPLETED','FAILED') AND (j.lease_expires_at IS NULL OR j.lease_expires_at<=statement_timestamp())
       AND (a.deletion_status='PURGE_PENDING' AND a.media_type='audio'
         OR a.id IS NULL AND p.status='PURGE_PENDING' AND (j.normalized_input IS NOT NULL OR j.storage_cleared_at IS NULL))
     ORDER BY j.updated_at,j.id LIMIT $1`,
    [limit],
  );
  let store: PurgeStore | undefined;
  for (const job of jobs.rows) {
    if (Date.now() >= deadline) return counts;
    try {
      if (!store) {
        const candidate = await openStore();
        await candidate.verifyUnversioned();
        store = candidate;
      }
      if (await cleanJobStorage(pool, store, job, "erase", deadline))
        counts.cleaned++;
      else counts.deferred++;
    } catch {
      counts.deferred++;
    }
  }

  if (Date.now() >= deadline) return counts;
  const pending = await pool.query<{ id: string; org_id: string }>(
    `SELECT p.id,p.org_id FROM projects p WHERE p.status='PURGE_PENDING'
      AND NOT EXISTS (SELECT 1 FROM assets a WHERE a.org_id=p.org_id AND a.trashed_by_project=p.id AND a.deletion_status<>'DELETED')
      AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.org_id=p.org_id AND j.project_id=p.id
        AND (j.status IN ('ACCEPTED','PROCESSING','RECONCILING') OR
          (NOT EXISTS (SELECT 1 FROM assets a WHERE a.job_id=j.id)
            AND (j.normalized_input IS NOT NULL OR j.storage_cleared_at IS NULL))))
     ORDER BY p.updated_at,p.id LIMIT $1`,
    [limit],
  );
  for (const { id, org_id } of pending.rows) {
    if (Date.now() >= deadline) return counts;
    const { finished } = (
      await pool.query<{ finished: boolean }>(
        "SELECT finish_project_purge($1,$2) AS finished",
        [org_id, id],
      )
    ).rows[0];
    if (finished) counts.projects++;
  }
  return counts;
}

export async function checkWorkspaceInvariants(pool: Pool) {
  // This is a read-only diagnostic for the local milestone. It never adjusts a balance.
  try {
    return await workspaceInvariants(pool, true);
  } catch (error) {
    // provider_budgets arrived with migration 0025; older databases have none.
    if ((error as { code?: unknown })?.code !== "42P01") throw error;
    return workspaceInvariants(pool, false);
  }
}

async function workspaceInvariants(pool: Pool, providerBudgets: boolean) {
  const providerBudgetMismatches = providerBudgets
    ? `(SELECT count(*)::int FROM provider_budgets b LEFT JOIN expenses e
          ON b.month=e.budget_month AND e.budget_provider=b.provider
        WHERE b.committed_micro_usd<>coalesce(e.committed,0)
          OR b.reserved_micro_usd<>coalesce(e.reserved,0)) +`
    : "";
  // Dialogue and per-item calls commit cost before their attempt is complete.
  const { rows } = await pool.query(`
    WITH ledger AS (
      SELECT org_id, sum(available_delta) AS available, sum(reserved_delta) AS reserved
      FROM credit_ledger GROUP BY org_id
    ), holds AS (
      SELECT org_id, sum(authorized_amount) AS reserved FROM credit_reservations
      WHERE status='RESERVED' GROUP BY org_id
    ), expenses AS (
      -- budget_provider: the provider_budgets row the attempt is held in
      -- (migration 0025, item_budget_is_provider), or NULL for platform_budgets.
      SELECT a.budget_month,
        CASE WHEN j.billing_details->>'provider'='openrouter' THEN 'openrouter' END AS budget_provider,
        sum(a.actual_cost_micro_usd) FILTER (WHERE a.cost_status='CONFIRMED'
          OR j.billing_details->>'schema_version' IN ('2','3')) AS committed,
        sum(a.exposure_micro_usd) FILTER (WHERE a.cost_status IN ('EXPOSED','UNKNOWN')) AS reserved
      FROM job_attempts a JOIN jobs j ON j.id=a.job_id
      WHERE a.budget_month IS NOT NULL GROUP BY 1, 2
    ), dialogue_expenses AS (
      SELECT attempt_id, count(*) AS calls, sum(hold_micro_usd) AS planned,
        sum(actual_micro_usd) AS committed,
        sum(hold_micro_usd) FILTER (WHERE state IN ('PLANNED','SUBMITTING','UNKNOWN')) AS reserved
      FROM dialogue_calls GROUP BY attempt_id
    )
    SELECT
      (SELECT count(*)::int FROM credit_accounts a
        LEFT JOIN ledger l USING(org_id) LEFT JOIN holds h USING(org_id)
        WHERE a.available<>coalesce(l.available,0) OR a.reserved<>coalesce(l.reserved,0)
          OR a.reserved<>coalesce(h.reserved,0)) AS wallet_mismatches,
      (SELECT count(*)::int FROM platform_budgets b LEFT JOIN expenses e
          ON b.month=e.budget_month AND e.budget_provider IS NULL
        WHERE b.committed_micro_usd<>coalesce(e.committed,0)
          OR b.reserved_micro_usd<>coalesce(e.reserved,0)) +
      ${providerBudgetMismatches}
      (SELECT count(*)::int FROM job_attempts a JOIN jobs j ON j.id=a.job_id
        LEFT JOIN dialogue_expenses d ON d.attempt_id=a.id
        WHERE j.billing_details->>'schema_version'='2' AND (
          d.calls IS DISTINCT FROM jsonb_array_length(j.billing_details->'calls')
          OR d.planned IS DISTINCT FROM (j.billing_details->>'estimated_provider_micro_usd')::numeric
          OR a.estimated_cost_micro_usd IS DISTINCT FROM (j.billing_details->>'estimated_provider_micro_usd')::bigint
          OR coalesce(a.actual_cost_micro_usd,0)<>coalesce(d.committed,0)
          OR a.exposure_micro_usd<>coalesce(d.reserved,0))) AS budget_mismatches,
      (SELECT count(*)::int FROM job_attempts WHERE cost_status='UNKNOWN') AS unknown_attempts,
      (SELECT count(*)::int FROM assets WHERE deletion_status='PURGE_PENDING') AS pending_assets,
      (SELECT count(*)::int FROM projects WHERE status='PURGE_PENDING') AS pending_projects
  `);
  return rows[0];
}
