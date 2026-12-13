import type { Pool } from "pg";
import { z } from "zod";
import { jobResponse } from "../../phase2/contracts.js";

const amount = z.string().regex(/^\d+$/);
const dateTime = z.iso.datetime();

export const makeAdminDirectoryQuery = () =>
  z.object({
    q: z.string().trim().min(1).max(254).optional(),
    cursor: z.uuid().optional(),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  });

const adminDirectoryQuery = makeAdminDirectoryQuery();
export const adminDirectoryResponse = z.object({
  items: z.array(
    z.object({
      org_id: z.uuid(),
      name: z.string(),
      org_active: z.boolean(),
      user_id: z.uuid(),
      email: z.string().nullable(),
      user_active: z.boolean(),
      // A longer Sound effect or Music clip can take the balance below zero.
      available: z.string().regex(/^-?\d+$/),
      reserved: amount,
    }),
  ),
  next_cursor: z.uuid().nullable(),
});

export const adminOverviewResponse = z.object({
  spending: z.object({
    month: z.iso.date(),
    limit_micro_usd: amount.nullable(),
    committed_micro_usd: amount,
    reserved_micro_usd: amount,
    earlier_reserved_micro_usd: amount,
    unknown_attempts: amount,
  }),
  /**
   * Budgets held per provider instead of in platform_budgets: OpenRouter for
   * Sound effects and Music. One row per provider that has any budget; a null
   * limit means no budget for this month, so its jobs are refused.
   */
  provider_budgets: z.array(
    z.object({
      provider: z.string(),
      limit_micro_usd: amount.nullable(),
      committed_micro_usd: amount,
      reserved_micro_usd: amount,
      earlier_reserved_micro_usd: amount,
    }),
  ),
  providers: z.array(z.object({ provider: z.string(), enabled: z.boolean() })),
  prices: z.array(
    z.object({
      service: z.string(),
      provider: z.string(),
      model: z.string(),
      billing_unit: z.string(),
      enabled: z.boolean(),
      version: z.number().int(),
      credits_per_unit: amount,
    }),
  ),
  jobs: z.array(
    jobResponse
      .pick({
        id: true,
        service: true,
        status: true,
        safe_error_code: true,
        charged_credits: true,
        created_at: true,
      })
      .extend({ org_id: z.uuid() }),
  ),
  audit: z.array(
    z.object({
      id: amount,
      action: z.string(),
      actor_user_id: z.uuid().nullable(),
      target_type: z.string(),
      target_id: z.string().nullable(),
      reason: z.string().nullable(),
      created_at: dateTime,
    }),
  ),
});

export async function listAdminOrganizations(
  db: Pick<Pool, "query">,
  query: unknown,
): Promise<z.infer<typeof adminDirectoryResponse>> {
  const { q, cursor, limit } = adminDirectoryQuery.parse(query);
  const { rows } = await db.query<
    z.infer<typeof adminDirectoryResponse>["items"][number]
  >(
    `SELECT o.id AS org_id,o.name,o.is_active AS org_active,
            u.id AS user_id,u.email,u.is_active AS user_active,
            c.available::text,c.reserved::text
       FROM organizations o JOIN users u ON u.org_id=o.id
       JOIN credit_accounts c ON c.org_id=o.id
      WHERE o.kind='PERSONAL'
        AND ($1::text IS NULL OR lower(u.email)=$1 OR o.id::text=$1 OR u.id::text=$1)
        AND ($2::uuid IS NULL OR o.id>$2)
      ORDER BY o.id LIMIT $3`,
    [q?.toLowerCase() ?? null, cursor ?? null, limit + 1],
  );
  return {
    items: rows.slice(0, limit),
    next_cursor: rows.length > limit ? rows[limit - 1].org_id : null,
  };
}

type Overview = z.infer<typeof adminOverviewResponse>;
const utcTimestamp =
  "to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"')";

export async function readAdminOverview(
  db: Pick<Pool, "query">,
): Promise<Overview> {
  const [spending, providerBudgets, providers, prices, jobs, audit] =
    await Promise.all([
      db.query<Overview["spending"]>(`
      WITH current_month AS (SELECT date_trunc('month',statement_timestamp() AT TIME ZONE 'UTC')::date AS month)
      SELECT m.month::text,b.limit_micro_usd::text,
             coalesce(b.committed_micro_usd,0)::text AS committed_micro_usd,
             coalesce(b.reserved_micro_usd,0)::text AS reserved_micro_usd,
             (SELECT coalesce(sum(reserved_micro_usd),0)::text FROM platform_budgets WHERE month<m.month) AS earlier_reserved_micro_usd,
             (SELECT count(*)::text FROM job_attempts WHERE cost_status='UNKNOWN') AS unknown_attempts
        FROM current_month m LEFT JOIN platform_budgets b ON b.month=m.month`),
      db.query<Overview["provider_budgets"][number]>(`
      WITH current_month AS (SELECT date_trunc('month',statement_timestamp() AT TIME ZONE 'UTC')::date AS month)
      SELECT p.provider,b.limit_micro_usd::text,
             coalesce(b.committed_micro_usd,0)::text AS committed_micro_usd,
             coalesce(b.reserved_micro_usd,0)::text AS reserved_micro_usd,
             (SELECT coalesce(sum(e.reserved_micro_usd),0)::text FROM provider_budgets e
               WHERE e.provider=p.provider AND e.month<m.month) AS earlier_reserved_micro_usd
        FROM (SELECT DISTINCT provider FROM provider_budgets) p CROSS JOIN current_month m
        LEFT JOIN provider_budgets b ON b.provider=p.provider AND b.month=m.month
       ORDER BY p.provider`),
      db.query<Overview["providers"][number]>(
        "SELECT provider,enabled FROM provider_controls ORDER BY provider",
      ),
      db.query<Overview["prices"][number]>(`
      SELECT r.service,r.provider,r.model,r.billing_unit,r.enabled,p.version,p.credits_per_unit::text
        FROM pricing_rules r JOIN LATERAL (
          SELECT version,credits_per_unit FROM pricing_rule_ledger
           WHERE pricing_rule_id=r.id AND created_at<=statement_timestamp()
           ORDER BY version DESC LIMIT 1
        ) p ON true
       ORDER BY r.service,r.provider,r.model`),
      db.query<Overview["jobs"][number]>(`
      SELECT id,org_id,service,status,safe_error_code,charged_credits::text, ${utcTimestamp} AS created_at
        FROM jobs ORDER BY jobs.created_at DESC,id DESC LIMIT 20`),
      db.query<Overview["audit"][number]>(`
      SELECT id::text,actor_user_id,action,target_type,target_id,reason, ${utcTimestamp} AS created_at
        FROM admin_audit ORDER BY admin_audit.id DESC LIMIT 20`),
    ]);
  return {
    spending: spending.rows[0],
    provider_budgets: providerBudgets.rows,
    providers: providers.rows,
    prices: prices.rows,
    jobs: jobs.rows,
    audit: audit.rows,
  };
}
