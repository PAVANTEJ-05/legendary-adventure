import {
  pgTable,
  check,
  uuid,
  text,
  boolean,
  timestamp,
  foreignKey,
  unique,
  index,
  uniqueIndex,
  date,
  bigint,
  jsonb,
  integer,
  primaryKey,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import type { DialogueRequest } from "../modules/jobs/dialogue.js";
import type { OriginalGenerationInput } from "../modules/jobs/contracts.js";

export const organizations = pgTable(
  "organizations",
  {
    id: uuid().defaultRandom().primaryKey().notNull(),
    kind: text().notNull(),
    name: text().notNull(),
    isActive: boolean("is_active").default(true).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (_table) => [
    check(
      "organizations_kind_check",
      sql`kind = ANY (ARRAY['PERSONAL'::text, 'TEAM'::text])`,
    ),
    check(
      "organizations_name_check",
      sql`(length(name) >= 1) AND (length(name) <= 200)`,
    ),
  ],
);

export const users = pgTable(
  "users",
  {
    id: uuid().defaultRandom().primaryKey().notNull(),
    orgId: uuid("org_id").notNull(),
    issuer: text().notNull(),
    authSub: text("auth_sub").notNull(),
    email: text(),
    isActive: boolean("is_active").default(true).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.orgId],
      foreignColumns: [organizations.id],
      name: "users_org_id_fkey",
    }),
    unique("users_org_uq").on(table.orgId),
    unique("users_identity_uq").on(table.issuer, table.authSub),
  ],
);

export const platformAdmins = pgTable(
  "platform_admins",
  {
    userId: uuid("user_id").primaryKey().notNull(),
    isActive: boolean("is_active").default(true).notNull(),
    grantedBy: uuid("granted_by"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.userId],
      foreignColumns: [users.id],
      name: "platform_admins_user_id_fkey",
    }),
    foreignKey({
      columns: [table.grantedBy],
      foreignColumns: [users.id],
      name: "platform_admins_granted_by_fkey",
    }),
  ],
);

// Billable services and their billing units (migration 0023). A pricing rule
// must name a registered (service, billing_unit) pair.
export const services = pgTable(
  "services",
  {
    service: text().primaryKey().notNull(),
    billingUnit: text("billing_unit").notNull(),
    outputKind: text("output_kind").notNull(),
  },
  (table) => [
    unique("services_service_unit_uq").on(table.service, table.billingUnit),
    check("services_service_check", sql`service ~ '^[a-z][a-z0-9_]{1,63}$'`),
    check(
      "services_billing_unit_check",
      sql`billing_unit IN ('PER_OUTPUT_MINUTE','PER_ITEM')`,
    ),
    check("services_output_kind_check", sql`output_kind IN ('audio','voice')`),
  ],
);

export const pricingRules = pgTable(
  "pricing_rules",
  {
    id: uuid().defaultRandom().primaryKey().notNull(),
    service: text().notNull(),
    provider: text().notNull(),
    model: text().notNull(),
    billingUnit: text("billing_unit").notNull(),
    enabled: boolean().default(false).notNull(),
    createdBy: uuid("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("pricing_rules_provider_idx").using(
      "btree",
      table.provider.asc().nullsLast(),
    ),
    foreignKey({
      columns: [table.createdBy],
      foreignColumns: [users.id],
      name: "pricing_rules_created_by_fkey",
    }),
    unique("pricing_rules_id_service_uq").on(table.id, table.service),
    unique("pricing_rules_model_uq").on(table.service, table.model),
    foreignKey({
      columns: [table.service, table.billingUnit],
      foreignColumns: [services.service, services.billingUnit],
      name: "pricing_rules_service_unit_fk",
    }),
    check(
      "pricing_rules_provider_check",
      sql`provider = ANY (ARRAY['mock'::text, 'gemini'::text, 'openrouter'::text])`,
    ),
    check(
      "pricing_rules_billing_unit_check",
      sql`billing_unit = ANY (ARRAY['PER_OUTPUT_MINUTE'::text, 'PER_ITEM'::text])`,
    ),
  ],
);

export const projects = pgTable(
  "projects",
  {
    id: uuid().defaultRandom().primaryKey().notNull(),
    orgId: uuid("org_id").notNull(),
    name: text(),
    description: text(),
    status: text().default("ACTIVE").notNull(),
    priorStatus: text("prior_status"),
    trashedAt: timestamp("trashed_at", { withTimezone: true, mode: "string" }),
    purgeAfter: timestamp("purge_after", {
      withTimezone: true,
      mode: "string",
    }),
    deletedAt: timestamp("deleted_at", { withTimezone: true, mode: "string" }),
    createdBy: uuid("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("projects_active_name_uq")
      .using("btree", sql`org_id`, sql`lower(name)`)
      .where(sql`(status = 'ACTIVE')`),
    index("projects_org_idx").using(
      "btree",
      table.orgId.asc().nullsLast(),
      table.createdAt.desc().nullsFirst(),
      table.id.desc(),
    ),
    foreignKey({
      columns: [table.orgId],
      foreignColumns: [organizations.id],
      name: "projects_org_id_fkey",
    }),
    foreignKey({
      columns: [table.orgId, table.createdBy],
      foreignColumns: [memberships.orgId, memberships.userId],
      name: "projects_creator_member_fk",
    }),
    unique("projects_id_org_uq").on(table.id, table.orgId),
    check(
      "projects_name_check",
      sql`(status = 'DELETED' AND name IS NULL) OR (status <> 'DELETED' AND name IS NOT NULL AND length(name) BETWEEN 1 AND 200)`,
    ),
    check(
      "projects_lifecycle",
      sql`status IN ('ACTIVE','ARCHIVED','TRASHED','PURGE_PENDING','DELETED')
    AND ((status IN ('TRASHED','PURGE_PENDING','DELETED')) = (trashed_at IS NOT NULL AND purge_after IS NOT NULL))
    AND ((status = 'DELETED') = (deleted_at IS NOT NULL))
    AND (status <> 'TRASHED' OR (prior_status IS NOT NULL AND prior_status IN ('ACTIVE','ARCHIVED')))`,
    ),
    index("projects_purge_due_idx")
      .on(table.purgeAfter)
      .where(sql`status = 'TRASHED'`),
    check(
      "projects_description_check",
      sql`(description IS NULL) OR (length(description) <= 2000)`,
    ),
  ],
);

export const platformBudgets = pgTable(
  "platform_budgets",
  {
    month: date().primaryKey().notNull(),

    limitMicroUsd: bigint("limit_micro_usd", { mode: "bigint" }).notNull(),

    committedMicroUsd: bigint("committed_micro_usd", { mode: "bigint" })
      .default(sql`0`)
      .notNull(),

    reservedMicroUsd: bigint("reserved_micro_usd", { mode: "bigint" })
      .default(sql`0`)
      .notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (_table) => [
    check(
      "platform_budgets_month_check",
      sql`EXTRACT(day FROM month) = (1)::numeric`,
    ),
    check("platform_budgets_limit_micro_usd_check", sql`limit_micro_usd >= 0`),
    check(
      "platform_budgets_committed_micro_usd_check",
      sql`committed_micro_usd >= 0`,
    ),
    check(
      "platform_budgets_reserved_micro_usd_check",
      sql`reserved_micro_usd >= 0`,
    ),
  ],
);

// A monthly spending cap per provider, separate from platform_budgets
// (migration 0025): OpenRouter SFX/Music spend is held and committed here.
export const providerBudgets = pgTable(
  "provider_budgets",
  {
    provider: text().notNull(),
    month: date().notNull(),
    limitMicroUsd: bigint("limit_micro_usd", { mode: "bigint" }).notNull(),
    committedMicroUsd: bigint("committed_micro_usd", { mode: "bigint" })
      .default(sql`0`)
      .notNull(),
    reservedMicroUsd: bigint("reserved_micro_usd", { mode: "bigint" })
      .default(sql`0`)
      .notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.provider, table.month],
      name: "provider_budgets_provider_month_pk",
    }),
    check("provider_budgets_provider_check", sql`provider IN ('openrouter')`),
    check("provider_budgets_month_check", sql`EXTRACT(day FROM month) = 1`),
    check("provider_budgets_limit_check", sql`limit_micro_usd >= 0`),
    check("provider_budgets_committed_check", sql`committed_micro_usd >= 0`),
    check("provider_budgets_reserved_check", sql`reserved_micro_usd >= 0`),
  ],
);

export const creditAccounts = pgTable(
  "credit_accounts",
  {
    orgId: uuid("org_id").primaryKey().notNull(),

    available: bigint({ mode: "bigint" })
      .default(sql`0`)
      .notNull(),

    reserved: bigint({ mode: "bigint" })
      .default(sql`0`)
      .notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.orgId],
      foreignColumns: [organizations.id],
      name: "credit_accounts_org_id_fkey",
    }),
    check("credit_accounts_reserved_check", sql`reserved >= 0`),
    // available may go below zero only in an sfx/bgm overage settlement:
    // trigger credit_accounts_available_guard (0025).
  ],
);

export const jobs = pgTable(
  "jobs",
  {
    id: uuid().defaultRandom().primaryKey().notNull(),
    orgId: uuid("org_id").notNull(),
    projectId: uuid("project_id"),
    requestedBy: uuid("requested_by").notNull(),
    service: text().notNull(),
    normalizedInput: jsonb("normalized_input"),
    dialogueContinueUntil: timestamp("dialogue_continue_until", {
      withTimezone: true,
    }),
    originalInput: jsonb("original_input").$type<
      | OriginalGenerationInput
      | { schema_version: 2; input: DialogueRequest["input"]; model_id: string }
    >(),
    requestDigest: text("request_digest").notNull(),
    digestKeyVersion: integer("digest_key_version").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    pricingRuleId: uuid("pricing_rule_id").notNull(),
    pricingVersion: integer("pricing_version").notNull(),

    reservedCredits: bigint("reserved_credits", { mode: "bigint" }).notNull(),

    chargedCredits: bigint("charged_credits", { mode: "bigint" }),

    maxAuthorizedCredits: bigint("max_authorized_credits", {
      mode: "bigint",
    }).notNull(),
    billingDetails: jsonb("billing_details").default({}).notNull(),
    status: text().default("ACCEPTED").notNull(),
    currentAttemptId: uuid("current_attempt_id"),
    executionToken: uuid("execution_token"),
    leaseExpiresAt: timestamp("lease_expires_at", {
      withTimezone: true,
      mode: "string",
    }),
    lastDispatchAt: timestamp("last_dispatch_at", {
      withTimezone: true,
      mode: "string",
    }),
    dispatchRetryAfter: timestamp("dispatch_retry_after", {
      withTimezone: true,
      mode: "string",
    }),
    dispatchDeadline: timestamp("dispatch_deadline", {
      withTimezone: true,
      mode: "string",
    }).notNull(),
    resolutionDeadline: timestamp("resolution_deadline", {
      withTimezone: true,
      mode: "string",
    }),
    safeErrorCode: text("safe_error_code"),
    internalErrorCode: text("internal_error_code"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
    storageClearedAt: timestamp("storage_cleared_at", {
      withTimezone: true,
      mode: "string",
    }),
    finishedAt: timestamp("finished_at", {
      withTimezone: true,
      mode: "string",
    }),
  },
  (table) => [
    index("jobs_accepted_scan_idx")
      .using("btree", table.dispatchDeadline.asc().nullsLast())
      .where(sql`(status = 'ACCEPTED'::text)`),
    // At most 3 active jobs per org: trigger jobs_active_per_org_limit (0023).
    index("jobs_active_org_idx")
      .using("btree", table.orgId.asc().nullsLast())
      .where(sql`(status = ANY (ARRAY['ACCEPTED'::text, 'PROCESSING'::text]))`),
    index("jobs_org_history_idx").using(
      "btree",
      table.orgId.asc().nullsLast(),
      table.createdAt.desc().nullsFirst(),
      table.id.desc().nullsFirst(),
    ),
    index("jobs_processing_scan_idx")
      .using("btree", table.leaseExpiresAt.asc().nullsLast())
      .where(sql`(status = 'PROCESSING'::text)`),
    index("jobs_project_idx")
      .using(
        "btree",
        table.projectId.asc().nullsLast(),
        table.createdAt.desc().nullsFirst(),
      )
      .where(sql`(project_id IS NOT NULL)`),
    index("jobs_reconciling_scan_idx")
      .using("btree", table.resolutionDeadline.asc().nullsLast())
      .where(sql`(status = 'RECONCILING'::text)`),
    foreignKey({
      columns: [table.orgId],
      foreignColumns: [organizations.id],
      name: "jobs_org_id_fkey",
    }),
    foreignKey({
      columns: [table.orgId, table.requestedBy],
      foreignColumns: [memberships.orgId, memberships.userId],
      name: "jobs_requester_member_fk",
    }),
    foreignKey({
      columns: [table.projectId, table.orgId],
      foreignColumns: [projects.id, projects.orgId],
      name: "jobs_project_fk",
    }),
    foreignKey({
      columns: [table.pricingRuleId, table.service],
      foreignColumns: [pricingRules.id, pricingRules.service],
      name: "jobs_pricing_rule_fk",
    }),
    foreignKey({
      columns: [table.pricingRuleId, table.pricingVersion],
      foreignColumns: [
        pricingRuleLedger.pricingRuleId,
        pricingRuleLedger.version,
      ],
      name: "jobs_pricing_version_fk",
    }),
    unique("jobs_id_org_uq").on(table.id, table.orgId),
    unique("jobs_idempotency_uq").on(
      table.orgId,
      table.requestedBy,
      table.idempotencyKey,
    ),
    check(
      "jobs_idempotency_key_check",
      sql`(length(idempotency_key) >= 1) AND (length(idempotency_key) <= 200)`,
    ),
    check("jobs_reserved_credits_check", sql`reserved_credits > 0`),
    check("jobs_charged_credits_check", sql`charged_credits >= 0`),
    check("jobs_max_authorized_credits_check", sql`max_authorized_credits > 0`),
    check(
      "jobs_billing_details_check",
      sql`jsonb_typeof(billing_details) = 'object'::text`,
    ),
    check(
      "jobs_original_input_check",
      sql`original_input IS NULL OR (normalized_input IS NOT NULL AND jsonb_typeof(original_input) = 'object')`,
    ),
    check(
      "jobs_status_check",
      sql`status = ANY (ARRAY['ACCEPTED'::text, 'PROCESSING'::text, 'RECONCILING'::text, 'COMPLETED'::text, 'FAILED'::text])`,
    ),
    check(
      "jobs_safe_error_code_check",
      sql`safe_error_code ~ '^[A-Z][A-Z0-9_]{1,63}$'::text`,
    ),
    check(
      "jobs_internal_error_code_check",
      sql`internal_error_code ~ '^[A-Z][A-Z0-9_]{1,63}$'::text`,
    ),
    check(
      "jobs_reserved_within_auth_ck",
      sql`reserved_credits <= max_authorized_credits`,
    ),
    check(
      "jobs_charge_within_reserved_ck",
      sql`(charged_credits IS NULL) OR (charged_credits <= reserved_credits) OR ((service = ANY (ARRAY['sfx'::text, 'bgm'::text])) AND (charged_credits <= max_authorized_credits))`,
    ),
    check(
      "jobs_charged_iff_completed_ck",
      sql`(status = 'COMPLETED'::text) = (charged_credits IS NOT NULL)`,
    ),
    check(
      "jobs_processing_has_owner_ck",
      sql`(status <> 'PROCESSING'::text) OR ((execution_token IS NOT NULL) AND (lease_expires_at IS NOT NULL))`,
    ),
    check(
      "jobs_reconciling_has_deadline_ck",
      sql`(status <> 'RECONCILING'::text) OR (resolution_deadline IS NOT NULL)`,
    ),
    check(
      "jobs_terminal_finished_ck",
      sql`(status = ANY (ARRAY['COMPLETED'::text, 'FAILED'::text])) = (finished_at IS NOT NULL)`,
    ),
    check(
      "jobs_failed_has_error_ck",
      sql`(status <> 'FAILED'::text) OR (safe_error_code IS NOT NULL)`,
    ),
  ],
);

export const jobAttempts = pgTable(
  "job_attempts",
  {
    id: uuid().defaultRandom().primaryKey().notNull(),
    jobId: uuid("job_id").notNull(),
    phase: text().default("PREPARED").notNull(),
    providerRequestId: text("provider_request_id"),
    resultS3Key: text("result_s3_key"),
    manifestS3Key: text("manifest_s3_key"),
    usage: jsonb(),

    estimatedCostMicroUsd: bigint("estimated_cost_micro_usd", {
      mode: "bigint",
    }),

    actualCostMicroUsd: bigint("actual_cost_micro_usd", { mode: "bigint" }),
    costStatus: text("cost_status").default("NONE").notNull(),
    budgetMonth: date("budget_month"),

    exposureMicroUsd: bigint("exposure_micro_usd", { mode: "bigint" })
      .default(sql`0`)
      .notNull(),
    failureCode: text("failure_code"),
    submittedAt: timestamp("submitted_at", {
      withTimezone: true,
      mode: "string",
    }),
    finishedAt: timestamp("finished_at", {
      withTimezone: true,
      mode: "string",
    }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("job_attempts_job_idx").using("btree", table.jobId.asc().nullsLast()),
    index("job_attempts_open_cost_idx")
      .using("btree", table.budgetMonth.asc().nullsLast())
      .where(
        sql`(cost_status = ANY (ARRAY['EXPOSED'::text, 'UNKNOWN'::text]))`,
      ),
    foreignKey({
      columns: [table.jobId],
      foreignColumns: [jobs.id],
      name: "job_attempts_job_id_fkey",
    }),
    // budget_month: checked by the job_attempts_budget_month_guard trigger
    // (migration 0025) against platform_budgets or provider_budgets.
    unique("job_attempts_id_job_uq").on(table.id, table.jobId),
    check(
      "job_attempts_phase_check",
      sql`phase = ANY (ARRAY['PREPARED'::text, 'SUBMITTING'::text, 'SUCCEEDED'::text, 'REJECTED'::text, 'UNKNOWN'::text])`,
    ),
    check(
      "job_attempts_estimated_cost_micro_usd_check",
      sql`estimated_cost_micro_usd >= 0`,
    ),
    check(
      "job_attempts_actual_cost_micro_usd_check",
      sql`actual_cost_micro_usd >= 0`,
    ),
    check(
      "job_attempts_cost_status_check",
      sql`cost_status = ANY (ARRAY['NONE'::text, 'EXPOSED'::text, 'CONFIRMED'::text, 'NOT_BILLABLE'::text, 'UNKNOWN'::text])`,
    ),
    check(
      "job_attempts_exposure_micro_usd_check",
      sql`exposure_micro_usd >= 0`,
    ),
    check(
      "job_attempts_failure_code_check",
      sql`failure_code ~ '^[A-Z][A-Z0-9_]{1,63}$'::text`,
    ),
    check(
      "job_attempts_budget_before_submit_ck",
      sql`(phase = 'PREPARED'::text) OR ((budget_month IS NOT NULL) AND (submitted_at IS NOT NULL))`,
    ),
  ],
);

export const creditReservations = pgTable(
  "credit_reservations",
  {
    jobId: uuid("job_id").primaryKey(),
    orgId: uuid("org_id").notNull(),
    authorizedAmount: bigint("authorized_amount", { mode: "bigint" }).notNull(),
    settledAmount: bigint("settled_amount", { mode: "bigint" }),
    status: text().default("RESERVED").notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.jobId, table.orgId],
      foreignColumns: [jobs.id, jobs.orgId],
      name: "credit_reservations_job_fk",
    }),
    check("credit_reservations_amount_ck", sql`authorized_amount > 0`),
    check(
      "credit_reservations_status_ck",
      sql`
      (status IN ('RESERVED', 'RELEASED') AND settled_amount IS NULL)
      OR (status = 'SETTLED' AND settled_amount IS NOT NULL
          AND settled_amount BETWEEN 0 AND authorized_amount)`,
    ),
  ],
);

export const creditLedger = pgTable(
  "credit_ledger",
  {
    id: bigint({ mode: "bigint" }).primaryKey().generatedAlwaysAsIdentity({
      name: "credit_ledger_id_seq",
      startWith: 1,
      increment: 1,
      minValue: 1,
      cache: 1,
    }),
    orgId: uuid("org_id").notNull(),
    jobId: uuid("job_id"),
    kind: text().notNull(),

    availableDelta: bigint("available_delta", { mode: "bigint" }).notNull(),

    reservedDelta: bigint("reserved_delta", { mode: "bigint" }).notNull(),
    operationKey: text("operation_key").notNull(),
    actorType: text("actor_type").notNull(),
    actorUserId: uuid("actor_user_id"),
    reasonCode: text("reason_code"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("credit_ledger_one_reserve_uq")
      .using("btree", table.jobId.asc().nullsLast())
      .where(sql`(kind = 'RESERVE'::text)`),
    uniqueIndex("credit_ledger_one_terminal_uq")
      .using("btree", table.jobId.asc().nullsLast())
      .where(sql`(kind = ANY (ARRAY['SETTLE'::text, 'RELEASE'::text]))`),
    index("credit_ledger_org_history_idx").using(
      "btree",
      table.orgId.asc().nullsLast(),
      table.id.desc().nullsFirst(),
    ),
    index("credit_ledger_org_overage_idx")
      .using(
        "btree",
        table.orgId.asc().nullsLast(),
        table.id.desc().nullsFirst(),
      )
      .where(sql`(kind = 'OVERAGE'::text)`),
    foreignKey({
      columns: [table.orgId],
      foreignColumns: [creditAccounts.orgId],
      name: "credit_ledger_org_id_fkey",
    }),
    foreignKey({
      columns: [table.actorUserId],
      foreignColumns: [users.id],
      name: "credit_ledger_actor_user_id_fkey",
    }),
    foreignKey({
      columns: [table.jobId, table.orgId],
      foreignColumns: [jobs.id, jobs.orgId],
      name: "credit_ledger_job_fk",
    }),
    unique("credit_ledger_operation_uq").on(table.operationKey),
    check(
      "credit_ledger_kind_check",
      sql`kind = ANY (ARRAY['GRANT'::text, 'RESERVE'::text, 'SETTLE'::text, 'RELEASE'::text, 'ADJUST'::text, 'OVERAGE'::text])`,
    ),
    check(
      "credit_ledger_actor_type_check",
      sql`actor_type = ANY (ARRAY['ADMIN'::text, 'USER'::text, 'SYSTEM'::text])`,
    ),
    check(
      "credit_ledger_reason_code_check",
      sql`reason_code ~ '^[A-Z][A-Z0-9_]{1,63}$'::text`,
    ),
    check(
      "credit_ledger_nonzero_ck",
      sql`(available_delta <> 0) OR (reserved_delta <> 0)`,
    ),
    check(
      "credit_ledger_shape_ck",
      sql`((kind = 'GRANT'::text) AND (available_delta > 0) AND (reserved_delta = 0) AND (job_id IS NULL)) OR ((kind = 'RESERVE'::text) AND (available_delta < 0) AND (reserved_delta = (- available_delta)) AND (job_id IS NOT NULL)) OR ((kind = 'SETTLE'::text) AND (reserved_delta < 0) AND (available_delta >= 0) AND (available_delta <= (- reserved_delta)) AND (job_id IS NOT NULL)) OR ((kind = 'RELEASE'::text) AND (reserved_delta < 0) AND (available_delta = (- reserved_delta)) AND (job_id IS NOT NULL)) OR ((kind = 'ADJUST'::text) AND (reserved_delta = 0) AND (job_id IS NULL)) OR ((kind = 'OVERAGE'::text) AND (available_delta < 0) AND (reserved_delta = 0) AND (job_id IS NOT NULL))`,
    ),
    check(
      "credit_ledger_admin_actions_ck",
      sql`(kind <> ALL (ARRAY['GRANT'::text, 'ADJUST'::text])) OR ((actor_type = 'ADMIN'::text) AND (actor_user_id IS NOT NULL) AND (reason_code IS NOT NULL))`,
    ),
  ],
);

export const assets = pgTable(
  "assets",
  {
    id: uuid().defaultRandom().primaryKey().notNull(),
    orgId: uuid("org_id").notNull(),
    jobId: uuid("job_id").notNull(),
    attemptId: uuid("attempt_id").notNull(),
    projectId: uuid("project_id"),
    mediaType: text("media_type").notNull(),
    s3Key: text("s3_key"),
    title: text(),
    mimeType: text("mime_type"),

    bytes: bigint({ mode: "bigint" }),
    checksumSha256: text("checksum_sha256"),
    deletionStatus: text("deletion_status").default("ACTIVE").notNull(),
    deletionRequestedAt: timestamp("deletion_requested_at", {
      withTimezone: true,
      mode: "string",
    }),
    purgeAfter: timestamp("purge_after", {
      withTimezone: true,
      mode: "string",
    }),
    trashedByProject: uuid("trashed_by_project"),
    deletedAt: timestamp("deleted_at", { withTimezone: true, mode: "string" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
    details: jsonb().default({}).notNull(),
  },
  (table) => [
    index("assets_deletion_pending_idx")
      .using("btree", table.deletionRequestedAt.asc().nullsLast())
      .where(sql`(deletion_status IN ('TRASHED','PURGE_PENDING'))`),
    index("assets_library_idx")
      .using(
        "btree",
        table.orgId.asc().nullsLast(),
        table.createdAt.desc().nullsFirst(),
        table.id.desc().nullsFirst(),
      )
      .where(sql`(deletion_status = 'ACTIVE'::text)`),
    index("assets_project_idx")
      .using(
        "btree",
        table.orgId,
        table.projectId.asc().nullsLast(),
        table.createdAt.desc().nullsFirst(),
        table.id.desc().nullsFirst(),
      )
      .where(
        sql`((project_id IS NOT NULL) AND (deletion_status = 'ACTIVE'::text))`,
      ),
    uniqueIndex("assets_provider_voice_uq")
      .using("btree", sql`((details ->> 'provider_voice_id'::text))`)
      .where(sql`(media_type = 'voice'::text)`),
    index("assets_voices_idx")
      .using(
        "btree",
        table.orgId.asc().nullsLast(),
        table.createdAt.desc().nullsFirst(),
        table.id.desc().nullsFirst(),
      )
      .where(
        sql`((media_type = 'voice'::text) AND (deletion_status = 'ACTIVE'::text))`,
      ),
    foreignKey({
      columns: [table.jobId, table.orgId],
      foreignColumns: [jobs.id, jobs.orgId],
      name: "assets_job_fk",
    }),
    foreignKey({
      columns: [table.projectId, table.orgId],
      foreignColumns: [projects.id, projects.orgId],
      name: "assets_project_fk",
    }),
    foreignKey({
      columns: [table.attemptId, table.jobId],
      foreignColumns: [jobAttempts.id, jobAttempts.jobId],
      name: "assets_attempt_fk",
    }),
    unique("assets_one_per_job_uq").on(table.jobId),
    unique("assets_s3_key_uq").on(table.s3Key),
    check(
      "assets_bytes_check",
      sql`deletion_status = 'DELETED' OR
    (bytes IS NOT NULL AND bytes > 0 AND s3_key IS NOT NULL AND checksum_sha256 IS NOT NULL
      AND mime_type IS NOT NULL AND mime_type = 'audio/wav')`,
    ),
    foreignKey({
      columns: [table.trashedByProject, table.orgId],
      foreignColumns: [projects.id, projects.orgId],
      name: "assets_trashed_by_project_fk",
    }),
    check(
      "assets_trash_origin",
      sql`trashed_by_project IS NULL OR (deletion_status <> 'ACTIVE' AND project_id IS NOT NULL AND project_id = trashed_by_project)`,
    ),
    check(
      "assets_purge_after",
      sql`(deletion_status = 'ACTIVE') = (purge_after IS NULL)`,
    ),
    index("assets_purge_due_idx")
      .on(table.purgeAfter)
      .where(sql`deletion_status = 'TRASHED'`),
    check(
      "assets_deletion_status_check",
      sql`deletion_status = ANY (ARRAY['ACTIVE'::text, 'TRASHED'::text, 'PURGE_PENDING'::text, 'DELETED'::text])`,
    ),
    check(
      "assets_deletion_requested_ck",
      sql`(deletion_status = 'ACTIVE'::text) = (deletion_requested_at IS NULL)`,
    ),
    check(
      "assets_deleted_ck",
      sql`(deletion_status = 'DELETED'::text) = (deleted_at IS NOT NULL)`,
    ),
    check(
      "assets_details_object_ck",
      sql`jsonb_typeof(details) = 'object'::text`,
    ),
    check(
      "assets_media_type_ck",
      sql`media_type = ANY (ARRAY['audio'::text, 'voice'::text])`,
    ),
    check(
      "assets_details_duration_ck",
      sql`deletion_status = 'DELETED' OR (media_type <> ALL (ARRAY['audio'::text, 'voice'::text])) OR
CASE
    WHEN (jsonb_typeof((details -> 'duration_ms'::text)) = 'number'::text) THEN ((((details ->> 'duration_ms'::text))::numeric > (0)::numeric) AND (((details ->> 'duration_ms'::text))::numeric = trunc(((details ->> 'duration_ms'::text))::numeric)))
    ELSE false
END`,
    ),
    check(
      "assets_details_voice_ck",
      sql`deletion_status = 'DELETED' OR (media_type <> 'voice'::text) OR (((jsonb_typeof((details -> 'provider_voice_id'::text)) = 'string'::text) AND (length((details ->> 'provider_voice_id'::text)) > 0) AND (jsonb_typeof((details -> 'name'::text)) = 'string'::text) AND ((length((details ->> 'name'::text)) >= 1) AND (length((details ->> 'name'::text)) <= 200))) IS TRUE)`,
    ),
    check(
      "assets_details_voices_ck",
      sql`(NOT (details ? 'voices'::text)) OR (jsonb_typeof((details -> 'voices'::text)) = 'array'::text)`,
    ),
  ],
);

export const adminAudit = pgTable(
  "admin_audit",
  {
    id: bigint({ mode: "bigint" }).primaryKey().generatedAlwaysAsIdentity({
      name: "admin_audit_id_seq",
      startWith: 1,
      increment: 1,
      minValue: 1,
      cache: 1,
    }),
    actorUserId: uuid("actor_user_id"),
    action: text().notNull(),
    targetType: text("target_type").notNull(),
    targetId: text("target_id"),
    reason: text(),
    correlationId: text("correlation_id"),
    details: jsonb().default({}).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("admin_audit_target_idx").using(
      "btree",
      table.targetType.asc().nullsLast(),
      table.targetId.asc().nullsLast(),
      table.createdAt.desc().nullsFirst(),
    ),
    index("admin_audit_time_idx").using(
      "btree",
      table.createdAt.desc().nullsFirst(),
    ),
    foreignKey({
      columns: [table.actorUserId],
      foreignColumns: [users.id],
      name: "admin_audit_actor_user_id_fkey",
    }),
  ],
);

export const memberships = pgTable(
  "memberships",
  {
    orgId: uuid("org_id").notNull(),
    userId: uuid("user_id").notNull(),
    role: text().notNull(),
    isActive: boolean("is_active").default(true).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("memberships_user_idx").using(
      "btree",
      table.userId.asc().nullsLast(),
    ),
    foreignKey({
      columns: [table.orgId],
      foreignColumns: [organizations.id],
      name: "memberships_org_id_fkey",
    }),
    foreignKey({
      columns: [table.userId],
      foreignColumns: [users.id],
      name: "memberships_user_id_fkey",
    }),
    primaryKey({
      columns: [table.orgId, table.userId],
      name: "memberships_pkey",
    }),
    check(
      "memberships_role_check",
      sql`role = ANY (ARRAY['OWNER'::text, 'MEMBER'::text])`,
    ),
  ],
);

export const pricingRuleLedger = pgTable(
  "pricing_rule_ledger",
  {
    pricingRuleId: uuid("pricing_rule_id").notNull(),
    version: integer().notNull(),

    creditsPerUnit: bigint("credits_per_unit", { mode: "bigint" }).notNull(),
    outputMsPerInputToken: integer("output_ms_per_input_token"),
    estimationPolicy: jsonb("estimation_policy"),

    providerCostMicroUsdPerUnit: bigint("provider_cost_micro_usd_per_unit", {
      mode: "bigint",
    }).notNull(),
    reason: text(),
    createdBy: uuid("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.pricingRuleId],
      foreignColumns: [pricingRules.id],
      name: "pricing_rule_ledger_pricing_rule_id_fkey",
    }),
    foreignKey({
      columns: [table.createdBy],
      foreignColumns: [users.id],
      name: "pricing_rule_ledger_created_by_fkey",
    }),
    primaryKey({
      columns: [table.pricingRuleId, table.version],
      name: "pricing_rule_ledger_pkey",
    }),
    check("pricing_rule_ledger_version_check", sql`version > 0`),
    check(
      "pricing_rule_ledger_credits_per_unit_check",
      sql`credits_per_unit > 0`,
    ),
    check(
      "pricing_rule_ledger_output_ms_per_input_token_check",
      sql`output_ms_per_input_token > 0`,
    ),
    check(
      "pricing_rule_ledger_provider_cost_micro_usd_per_unit_check",
      sql`provider_cost_micro_usd_per_unit >= 0`,
    ),
  ],
);

export const providerControls = pgTable("provider_controls", {
  provider: text().primaryKey(),
  enabled: boolean().default(false).notNull(),
  pausedReason: text("paused_reason"),
  pausedAt: timestamp("paused_at", { withTimezone: true, mode: "string" }),
  updatedBy: uuid("updated_by").references(() => users.id),
});

// Observational cursor only. This record never authorizes storage or spending.
export const storageInventory = pgTable(
  "storage_inventory",
  {
    id: text().primaryKey().notNull(),
    revision: uuid().defaultRandom().notNull(),
    state: jsonb().default({}).notNull(),
  },
  () => [check("storage_inventory_singleton_ck", sql`id = 'workspace'`)],
);

export const ttsTokenCounts = pgTable(
  "tts_token_counts",
  {
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    digest: text().notNull(),
    tokens: integer().notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.orgId, table.digest] }),
    index("tts_token_counts_expiry_idx").on(table.expiresAt),
    check("tts_token_counts_digest_check", sql`digest ~ '^[0-9a-f]{64}$'`),
    check("tts_token_counts_tokens_check", sql`tokens BETWEEN 1 AND 8192`),
  ],
);

export const ttsTokenRateLimits = pgTable(
  "tts_token_rate_limits",
  {
    orgId: uuid("org_id")
      .primaryKey()
      .references(() => organizations.id),
    windowStart: timestamp("window_start", { withTimezone: true }).notNull(),
    requests: integer().notNull(),
  },
  () => [check("tts_token_rate_limits_requests_check", sql`requests > 0`)],
);

export const dialogueCalls = pgTable(
  "dialogue_calls",
  {
    attemptId: uuid("attempt_id").notNull(),
    jobId: uuid("job_id").notNull(),
    ordinal: integer().notNull(),
    state: text().default("PLANNED").notNull(),
    holdMicroUsd: bigint("hold_micro_usd", { mode: "bigint" }).notNull(),
    actualMicroUsd: bigint("actual_micro_usd", { mode: "bigint" }),
    inputTokens: integer("input_tokens"),
    outputTokens: integer("output_tokens"),
    frames: integer(),
    sha256: text(),
  },
  (table) => [
    primaryKey({ columns: [table.attemptId, table.ordinal] }),
    foreignKey({
      columns: [table.attemptId, table.jobId],
      foreignColumns: [jobAttempts.id, jobAttempts.jobId],
    }),
    check("dialogue_calls_ordinal_check", sql`ordinal BETWEEN 0 AND 99`),
    check("dialogue_calls_hold_check", sql`hold_micro_usd > 0`),
    check("dialogue_calls_actual_check", sql`actual_micro_usd >= 0`),
    check(
      "dialogue_calls_state_check",
      sql`state IN ('PLANNED','SUBMITTING','METERED','READY','REJECTED','UNKNOWN','CANCELLED')`,
    ),
    check(
      "dialogue_calls_checkpoint_check",
      sql`
      (state = 'READY' AND frames IS NOT NULL AND frames BETWEEN 1 AND 12960000 AND sha256 IS NOT NULL AND sha256 ~ '^[0-9a-f]{64}$')
      OR (state <> 'READY' AND frames IS NULL AND sha256 IS NULL)
    `,
    ),
  ],
);

// One provider call of a per-item job (migration 0023). Guarded transitions
// and the SQL functions live in the migration.
export const jobCalls = pgTable(
  "job_calls",
  {
    attemptId: uuid("attempt_id").notNull(),
    jobId: uuid("job_id").notNull(),
    ordinal: integer().notNull(),
    state: text().default("PLANNED").notNull(),
    holdMicroUsd: bigint("hold_micro_usd", { mode: "bigint" }).notNull(),
    actualMicroUsd: bigint("actual_micro_usd", { mode: "bigint" }),
    providerRef: text("provider_ref"),
    usage: jsonb(),
    errorCode: text("error_code"),
    submittedAt: timestamp("submitted_at", {
      withTimezone: true,
      mode: "string",
    }),
    finishedAt: timestamp("finished_at", {
      withTimezone: true,
      mode: "string",
    }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.attemptId, table.ordinal] }),
    foreignKey({
      columns: [table.attemptId, table.jobId],
      foreignColumns: [jobAttempts.id, jobAttempts.jobId],
    }),
    index("job_calls_job_idx").using("btree", table.jobId.asc().nullsLast()),
    index("job_calls_open_idx")
      .using("btree", table.jobId.asc().nullsLast())
      .where(sql`(state IN ('PLANNED','SUBMITTED','UNKNOWN','SUCCEEDED'))`),
    check("job_calls_ordinal_check", sql`ordinal BETWEEN 0 AND 99`),
    check("job_calls_hold_check", sql`hold_micro_usd > 0`),
    check("job_calls_actual_check", sql`actual_micro_usd >= 0`),
    check(
      "job_calls_state_check",
      sql`state IN ('PLANNED','SUBMITTED','SUCCEEDED','FAILED','UNKNOWN')`,
    ),
    check(
      "job_calls_provider_ref_check",
      sql`provider_ref IS NULL OR length(provider_ref) BETWEEN 1 AND 200`,
    ),
    check(
      "job_calls_usage_check",
      sql`usage IS NULL OR jsonb_typeof(usage) = 'object'`,
    ),
    check(
      "job_calls_error_code_check",
      sql`error_code ~ '^[A-Z][A-Z0-9_]{1,63}$'`,
    ),
    check(
      "job_calls_lifecycle_ck",
      sql`
      ((state = 'PLANNED') <= (submitted_at IS NULL))
      AND ((state IN ('SUBMITTED','SUCCEEDED','UNKNOWN')) <= (submitted_at IS NOT NULL))
      AND ((state IN ('SUCCEEDED','FAILED')) = (finished_at IS NOT NULL))
      AND ((actual_micro_usd IS NOT NULL) <= (state IN ('SUCCEEDED','FAILED')))
      AND ((state = 'FAILED') <= (actual_micro_usd IS NOT NULL))
      AND ((state = 'SUCCEEDED' AND usage IS NOT NULL) <= (actual_micro_usd IS NOT NULL))
      AND ((state = 'SUCCEEDED') = (provider_ref IS NOT NULL))
      AND ((state = 'FAILED') = (error_code IS NOT NULL))`,
    ),
  ],
);

// Designed voices (migration 0023), separate from audio assets: ORG voices are
// owned by one organization; GLOBAL voices are imported by a platform admin and
// usable by every organization.
export const voices = pgTable(
  "voices",
  {
    id: uuid().defaultRandom().primaryKey().notNull(),
    scope: text().default("ORG").notNull(),
    orgId: uuid("org_id"),
    createdBy: uuid("created_by"),
    jobId: uuid("job_id"),
    attemptId: uuid("attempt_id"),
    ordinal: integer(),
    projectId: uuid("project_id"),
    provider: text().notNull(),
    providerVoiceId: text("provider_voice_id").notNull(),
    model: text().notNull(),
    name: text(),
    description: text(),
    gender: text(),
    languageCode: text("language_code"),
    baseVoice: text("base_voice"),
    previewKey: text("preview_key"),
    previewBytes: bigint("preview_bytes", { mode: "bigint" }),
    previewSha256: text("preview_sha256"),
    previewDurationMs: integer("preview_duration_ms"),
    pickedAt: timestamp("picked_at", { withTimezone: true, mode: "string" }),
    candidateUntil: timestamp("candidate_until", {
      withTimezone: true,
      mode: "string",
    }),
    status: text().default("CANDIDATE").notNull(),
    trashedAt: timestamp("trashed_at", { withTimezone: true, mode: "string" }),
    purgeAfter: timestamp("purge_after", {
      withTimezone: true,
      mode: "string",
    }),
    purgeRequestedAt: timestamp("purge_requested_at", {
      withTimezone: true,
      mode: "string",
    }),
    expiredAt: timestamp("expired_at", { withTimezone: true, mode: "string" }),
    purgedAt: timestamp("purged_at", { withTimezone: true, mode: "string" }),
    lastUsedAt: timestamp("last_used_at", {
      withTimezone: true,
      mode: "string",
    }),
    providerExpiresAt: timestamp("provider_expires_at", {
      withTimezone: true,
      mode: "string",
    }).notNull(),
    expiryNotifiedAt: timestamp("expiry_notified_at", {
      withTimezone: true,
      mode: "string",
    }),
    keepaliveRequestedAt: timestamp("keepalive_requested_at", {
      withTimezone: true,
      mode: "string",
    }),
    keepaliveLeaseUntil: timestamp("keepalive_lease_until", {
      withTimezone: true,
      mode: "string",
    }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.orgId],
      foreignColumns: [organizations.id],
    }),
    foreignKey({
      columns: [table.createdBy],
      foreignColumns: [users.id],
    }),
    foreignKey({
      columns: [table.jobId, table.orgId],
      foreignColumns: [jobs.id, jobs.orgId],
      name: "voices_job_fk",
    }),
    foreignKey({
      columns: [table.attemptId, table.jobId],
      foreignColumns: [jobAttempts.id, jobAttempts.jobId],
      name: "voices_attempt_fk",
    }),
    foreignKey({
      columns: [table.attemptId, table.ordinal],
      foreignColumns: [jobCalls.attemptId, jobCalls.ordinal],
      name: "voices_call_fk",
    }),
    foreignKey({
      columns: [table.projectId, table.orgId],
      foreignColumns: [projects.id, projects.orgId],
      name: "voices_project_fk",
    }),
    unique("voices_id_org_uq").on(table.id, table.orgId),
    unique("voices_call_uq").on(table.attemptId, table.ordinal),
    unique("voices_provider_voice_uq").on(
      table.provider,
      table.providerVoiceId,
    ),
    unique("voices_preview_key_uq").on(table.previewKey),
    index("voices_library_idx")
      .using(
        "btree",
        table.orgId.asc().nullsLast(),
        table.createdAt.desc().nullsFirst(),
        table.id.desc().nullsFirst(),
      )
      .where(sql`(status IN ('CANDIDATE','ACTIVE'))`),
    index("voices_trash_idx")
      .using(
        "btree",
        table.orgId.asc().nullsLast(),
        table.trashedAt.desc().nullsFirst(),
        table.id.desc().nullsFirst(),
      )
      .where(sql`(status = 'TRASHED')`),
    index("voices_job_idx").using("btree", table.jobId.asc().nullsLast()),
    index("voices_candidate_due_idx")
      .using("btree", table.candidateUntil.asc().nullsLast())
      .where(sql`(status = 'CANDIDATE')`),
    index("voices_purge_due_idx")
      .using("btree", table.purgeAfter.asc().nullsLast())
      .where(sql`(status = 'TRASHED')`),
    index("voices_purge_pending_idx")
      .using("btree", table.updatedAt.asc().nullsLast())
      .where(
        sql`(status = 'PURGE_PENDING' OR (status = 'EXPIRED' AND purged_at IS NULL))`,
      ),
    index("voices_expiry_idx")
      .using("btree", table.providerExpiresAt.asc().nullsLast())
      .where(sql`(status = 'ACTIVE')`),
    index("voices_global_idx")
      .using(
        "btree",
        table.createdAt.desc().nullsFirst(),
        table.id.desc().nullsFirst(),
      )
      .where(sql`(scope = 'GLOBAL' AND status = 'ACTIVE')`),
    index("voices_keepalive_idx")
      .using("btree", table.keepaliveRequestedAt.asc().nullsLast())
      .where(sql`(keepalive_requested_at IS NOT NULL)`),
    index("voices_stored_idx")
      .using(
        "btree",
        table.provider.asc().nullsLast(),
        table.orgId.asc().nullsLast(),
      )
      .where(
        sql`(status IN ('CANDIDATE','ACTIVE','TRASHED','PURGE_PENDING') OR (status = 'EXPIRED' AND purged_at IS NULL))`,
      ),
    check("voices_scope_check", sql`scope IN ('ORG','GLOBAL')`),
    check(
      "voices_scope_ck",
      sql`
      (scope = 'ORG' AND org_id IS NOT NULL AND job_id IS NOT NULL AND attempt_id IS NOT NULL
        AND ordinal IS NOT NULL AND candidate_until IS NOT NULL
        AND (preview_key IS NULL OR preview_key LIKE 'org/%'))
      OR (scope = 'GLOBAL' AND org_id IS NULL AND created_by IS NOT NULL AND job_id IS NULL
        AND attempt_id IS NULL AND ordinal IS NULL AND project_id IS NULL AND candidate_until IS NULL
        AND status <> 'CANDIDATE' AND (preview_key IS NULL OR preview_key LIKE 'global/%'))`,
    ),
    check(
      "voices_base_voice_check",
      sql`base_voice ~ '^([A-Z][a-z]{1,31}|voice_[A-Za-z0-9_-]{1,190})$'`,
    ),
    check(
      "voices_keepalive_ck",
      sql`
      (keepalive_requested_at IS NULL OR (status = 'ACTIVE' AND expiry_notified_at IS NOT NULL))
      AND (keepalive_lease_until IS NULL OR keepalive_requested_at IS NOT NULL)`,
    ),
    check(
      "voices_status_check",
      sql`status IN ('CANDIDATE','ACTIVE','TRASHED','PURGE_PENDING','DELETED','EXPIRED')`,
    ),
    check("voices_ordinal_check", sql`ordinal BETWEEN 0 AND 99`),
    check("voices_provider_check", sql`provider IN ('mock','gemini')`),
    check(
      "voices_provider_voice_id_check",
      sql`length(provider_voice_id) BETWEEN 1 AND 200`,
    ),
    check("voices_model_check", sql`model ~ '^[a-z0-9][a-z0-9.-]{0,99}$'`),
    check(
      "voices_text_ck",
      sql`
      (status = 'DELETED' AND name IS NULL AND description IS NULL)
      OR (status <> 'DELETED' AND name IS NOT NULL AND length(name) BETWEEN 1 AND 60
          AND ((scope = 'ORG' AND description IS NOT NULL AND length(description) BETWEEN 20 AND 1000)
            OR (scope = 'GLOBAL' AND (description IS NULL OR length(description) BETWEEN 1 AND 4000))))`,
    ),
    check(
      "voices_gender_check",
      sql`gender IS NULL OR length(gender) BETWEEN 1 AND 32`,
    ),
    check(
      "voices_language_code_check",
      sql`
      (scope = 'GLOBAL' OR language_code IS NOT NULL)
      AND (language_code IS NULL OR language_code ~ '^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$')`,
    ),
    check(
      "voices_preview_ck",
      sql`
      (preview_key IS NULL AND preview_bytes IS NULL AND preview_sha256 IS NULL AND preview_duration_ms IS NULL)
      OR (preview_key IS NOT NULL AND preview_bytes BETWEEN 45 AND 8388608
          AND preview_sha256 ~ '^[0-9a-f]{64}$' AND preview_duration_ms BETWEEN 1 AND 600000)`,
    ),
    check(
      "voices_candidate_ck",
      sql`status <> 'CANDIDATE' OR picked_at IS NULL`,
    ),
    check(
      "voices_trash_ck",
      sql`
      (status <> 'TRASHED' OR (trashed_at IS NOT NULL AND purge_after IS NOT NULL))
      AND (status NOT IN ('CANDIDATE','ACTIVE') OR (trashed_at IS NULL AND purge_after IS NULL))`,
    ),
    check(
      "voices_purge_requested_ck",
      sql`(status IN ('PURGE_PENDING','DELETED')) = (purge_requested_at IS NOT NULL)`,
    ),
    check(
      "voices_expired_ck",
      sql`(status = 'EXPIRED') = (expired_at IS NOT NULL)`,
    ),
    check(
      "voices_purged_ck",
      sql`
      (status = 'EXPIRED' OR (status = 'DELETED') = (purged_at IS NOT NULL))
      AND (purged_at IS NULL OR preview_key IS NULL)`,
    ),
  ],
);

// One output of a job (migration 0023): exactly one of asset_id or voice_id.
export const jobOutputs = pgTable(
  "job_outputs",
  {
    jobId: uuid("job_id").notNull(),
    attemptId: uuid("attempt_id").notNull(),
    ordinal: integer().notNull(),
    kind: text().notNull(),
    assetId: uuid("asset_id"),
    voiceId: uuid("voice_id"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.attemptId, table.ordinal] }),
    foreignKey({
      columns: [table.attemptId, table.jobId],
      foreignColumns: [jobAttempts.id, jobAttempts.jobId],
    }),
    foreignKey({ columns: [table.assetId], foreignColumns: [assets.id] }),
    foreignKey({ columns: [table.voiceId], foreignColumns: [voices.id] }),
    unique("job_outputs_asset_uq").on(table.assetId),
    unique("job_outputs_voice_uq").on(table.voiceId),
    index("job_outputs_job_idx").using("btree", table.jobId.asc().nullsLast()),
    check("job_outputs_ordinal_check", sql`ordinal BETWEEN 0 AND 99`),
    check("job_outputs_kind_check", sql`kind IN ('audio','voice')`),
    check(
      "job_outputs_target_ck",
      sql`num_nonnulls(asset_id, voice_id) = 1
      AND (kind = 'voice') = (voice_id IS NOT NULL)`,
    ),
  ],
);

// One lease per provider for the Worker's orphan-voice scan (claim_voice_orphan_scan).
export const voiceOrphanScans = pgTable(
  "voice_orphan_scans",
  {
    provider: text().primaryKey().notNull(),
    leaseUntil: timestamp("lease_until", {
      withTimezone: true,
      mode: "string",
    }).notNull(),
  },
  () => [
    check(
      "voice_orphan_scans_provider_check",
      sql`provider IN ('mock','gemini')`,
    ),
  ],
);
