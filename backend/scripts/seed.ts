// =============================================================================
// seed.ts — builds the LOCAL "scenario" database.
//
// WHAT IT DOES
//   1. Verifies the marked disposable local target and requires empty application data.
//   2. Inserts a fixed cast of users, orgs, projects, prices and jobs so that
//      every important situation exists at least once (see SCENARIOS below).
//   3. Checks its own work: wallets are set from the ledger, budgets from the
//      attempts, and open holds must match unfinished jobs. If anything is
//      off, it fails and nothing is saved.
//
// RUN        scripts/local seed-scenarios (requires an empty Phase 1B database)
//
// IDS ARE FIXED so you can use them in curl, tests and psql:
//   users     10000000-0000-4000-8000-00000000000N
//   orgs      20000000-...   projects 30000000-...   pricing rules 40000000-...
//   jobs      50000000-...   attempts 60000000-...   assets        70000000-...
//
// ASSETS come in two types (migration 0002). Type-specific fields are in
// assets.details:
//   audio   a clip. details = { duration_ms, voices? }
//   voice   a designed voice. Its file is the SAMPLE audio.
//           details = { duration_ms, provider_voice_id, name, language_code, gender }
// The designed voice below (VOICE.id) is used by jobs 2 and 7.
//
// TIME-BASED ROWS: a few jobs are "fresh" (deadline 10-30 minutes ahead). They
// go stale as the clock moves; re-run the seed to make them fresh again.
// =============================================================================
import { createHmac } from "node:crypto";
import { drizzle } from "drizzle-orm/node-postgres";
import { sql } from "drizzle-orm";
import { disposablePool } from "./local-target.js";
import * as t from "../src/database/schema.js";

// ----------------------------------------------------------------------------
// Small helpers
// ----------------------------------------------------------------------------
const id = (group: number, n: number) =>
  `${group}0000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const now = Date.now();
const at = (offsetMs: number) => new Date(now + offsetMs).toISOString(); // negative = past
const plus = (iso: string, ms: number) =>
  new Date(Date.parse(iso) + ms).toISOString();
const monthOf = (iso: string) => iso.slice(0, 8) + "01"; // '2026-12-08T..' -> '2026-12-01'
const prevMonthMid = (() => {
  // the 15th of last month, UTC
  const d = new Date(now);
  return new Date(
    Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 15, 10),
  ).toISOString();
})();

// ----------------------------------------------------------------------------
// THE CAST
// ----------------------------------------------------------------------------
const ISSUER = "http://127.0.0.1:5001";

const U = {
  asha: id(1, 1), // platform admin
  ravi: id(1, 2), // active creator, owns the team
  meena: id(1, 3), // brand-new user with 0 credits; team member
  dev: id(1, 4), // was removed from the team
  kiran: id(1, 5), // suspended user
  raviEmail: id(1, 6), // Ravi's email/password login: SAME email, separate account
};

const O = {
  asha: id(2, 1),
  ravi: id(2, 2),
  meena: id(2, 3),
  dev: id(2, 4),
  kiran: id(2, 5),
  raviEmail: id(2, 6),
  team: id(2, 7), // 'Studio Team'
};

const P = {
  demoReel: id(3, 1), // Ravi personal, in use
  oldPilot: id(3, 2), // Ravi personal, ARCHIVED
  shortFilmA: id(3, 3), // team, in use
  trailer: id(3, 4), // team, in use (an asset was moved here)
};

// The one designed voice in the seed. Its asset id IS the voice id the app uses;
// the provider's own id stays inside assets.details.
const VOICE = {
  id: id(7, 6),
  providerVoiceId: "mock-voice-0001",
  name: "Warm Narrator",
  sampleMs: 6_000,
};

// Who speaks in a TTS job. voice_kind: 'builtin' = a catalog name,
// 'designed' = the id of a voice asset in the same org.
type Speaker = {
  speaker: string;
  voice_id: string;
  voice_kind: "builtin" | "designed";
};
const KORE: Speaker[] = [
  { speaker: "Speaker 1", voice_id: "kore", voice_kind: "builtin" },
];
const NARRATOR: Speaker = {
  speaker: "Narrator",
  voice_id: VOICE.id,
  voice_kind: "designed",
};

// Pricing rules and their versions. cost = what one unit costs US (micro-USD).
type Version = {
  credits: number;
  msPerToken: number | null;
  cost: number;
  reason: string;
  policy?: Record<string, unknown>; // pricing_rule_ledger.estimation_policy
};
type Rule = {
  id: string;
  service: string;
  provider: string;
  model: string;
  unit: "PER_OUTPUT_MINUTE" | "PER_ITEM";
  enabled: boolean;
  versions: Version[];
};

const RULES = {
  tts: {
    id: id(4, 1),
    service: "tts",
    provider: "mock",
    model: "mock-tts",
    unit: "PER_OUTPUT_MINUTE",
    enabled: true,
    versions: [
      { credits: 4, msPerToken: 550, cost: 8_000, reason: "Launch price" },
      {
        credits: 5,
        msPerToken: 550,
        cost: 10_000,
        reason: "Price raised to 5 credits/min",
      },
    ],
  },
  sfx: {
    id: id(4, 2),
    service: "sfx",
    provider: "mock",
    model: "mock-sfx",
    unit: "PER_OUTPUT_MINUTE",
    enabled: false,
    versions: [
      { credits: 22, msPerToken: 800, cost: 50_000, reason: "Launch price" },
    ],
  },
  voice: {
    id: id(4, 3),
    service: "voice_design",
    provider: "gemini",
    model: "gemini-3.8-flash-tts",
    unit: "PER_ITEM",
    enabled: false, // until the operator enables voice design
    versions: [
      {
        credits: 1200, // per created voice sample
        msPerToken: null,
        cost: 20_000, // placeholder: Google publishes no creation price
        reason: "Launch price: 1200 credits per voice sample",
        // Variants per design job; provider slots our DB may fill (the
        // Google project limit, less voices made outside this database).
        policy: { max_items: 3, voice_provider_slots: 200 },
      },
    ],
  },
  bgm: {
    id: id(4, 4),
    service: "bgm",
    provider: "mock",
    model: "mock-bgm",
    unit: "PER_OUTPUT_MINUTE",
    enabled: false,
    versions: [
      { credits: 22, msPerToken: 800, cost: 50_000, reason: "Launch price" },
    ],
  },
  gemini: {
    id: id(4, 5),
    service: "tts",
    provider: "gemini",
    model: "gemini-tts-pending",
    unit: "PER_OUTPUT_MINUTE",
    enabled: false,
    versions: [
      {
        credits: 5,
        msPerToken: 550,
        cost: 10_000,
        reason: "Placeholder until the provider spike",
      },
    ],
  },
} satisfies Record<string, Rule>;
type RuleKey = keyof typeof RULES;

// ----------------------------------------------------------------------------
// SCENARIOS — every job in the seed.
//   tokens      TTS, SFX, BGM: input tokens of what the user typed.
//               estimate = tokens x the rule's ms-per-token (0.55 s for TTS,
//               0.8 s for SFX and BGM). The user never gives a duration.
//   billedMs    real output length (COMPLETED jobs)
// ----------------------------------------------------------------------------
type Outcome =
  | {
      status: "COMPLETED";
      billedMs?: number;
      tookMs: number;
      asset?: {
        n: number;
        state: "ACTIVE" | "TRASHED" | "DELETED";
        project: string | null;
      };
    }
  | { status: "FAILED"; tookMs: number } // provider rejected, refunded
  | { status: "ACCEPTED"; dispatched: boolean; deadline: string } // waiting for a worker
  | {
      status: "PROCESSING";
      phase: "PREPARED" | "SUBMITTING";
      leaseExpires: string;
      deadline: string;
    }
  | { status: "RECONCILING"; resolutionDeadline: string };

type JobSpec = {
  n: number;
  what: string;
  org: string;
  by: string;
  project: string | null;
  rule: RuleKey;
  version: number;
  tokens?: number;
  speakers?: Speaker[]; // TTS only; default: one built-in voice
  created: string;
  outcome: Outcome;
};

const JOBS: JobSpec[] = [
  // ---- Ravi's personal org: a full history -------------------------------------------------
  {
    n: 1,
    what: "COMPLETED at the OLD price (v1), last month; charged less than held",
    org: O.ravi,
    by: U.ravi,
    project: P.demoReel,
    rule: "tts",
    version: 1,
    tokens: 200,
    created: prevMonthMid,
    outcome: {
      status: "COMPLETED",
      billedMs: 90_000,
      tookMs: 20_000,
      asset: { n: 1, state: "ACTIVE", project: P.demoReel },
    },
  },
  {
    n: 2,
    what: "COMPLETED, audio LONGER than estimated: charge capped at the hold. Dialogue: a built-in voice + the DESIGNED voice",
    org: O.ravi,
    by: U.ravi,
    project: P.demoReel,
    rule: "tts",
    version: 2,
    tokens: 100,
    created: at(-3 * DAY),
    speakers: [
      { speaker: "Maya", voice_id: "kore", voice_kind: "builtin" },
      NARRATOR,
    ],
    outcome: {
      status: "COMPLETED",
      billedMs: 70_000,
      tookMs: 15_000,
      asset: { n: 2, state: "TRASHED", project: P.demoReel },
    },
  },
  {
    n: 3,
    what: "FAILED: provider rejected it, full refund, no cost to us",
    org: O.ravi,
    by: U.ravi,
    project: P.demoReel,
    rule: "tts",
    version: 2,
    tokens: 60,
    created: at(-2 * DAY),
    outcome: { status: "FAILED", tookMs: 4_000 },
  },
  {
    n: 4,
    what: "COMPLETED sound effect; its asset was later DELETED (tombstone row)",
    org: O.ravi,
    by: U.ravi,
    project: P.oldPilot,
    rule: "sfx",
    version: 1,
    tokens: 13,
    created: at(-2 * DAY + HOUR),
    outcome: {
      status: "COMPLETED",
      billedMs: 9_800,
      tookMs: 12_000,
      asset: { n: 3, state: "DELETED", project: P.oldPilot },
    },
  },
  {
    n: 5,
    what: "COMPLETED voice design: 1200 credits for one sample. Its asset is a VOICE (sample audio + provider id), not a clip",
    org: O.ravi,
    by: U.ravi,
    project: null,
    rule: "voice",
    version: 1,
    created: at(-4 * DAY),
    outcome: {
      status: "COMPLETED",
      tookMs: 8_000,
      asset: { n: 6, state: "ACTIVE", project: null },
    },
  },
  {
    n: 6,
    what: "RECONCILING, still inside its 15-minute window (provider timed out)",
    org: O.ravi,
    by: U.ravi,
    project: P.demoReel,
    rule: "tts",
    version: 2,
    tokens: 40,
    created: at(-8 * MIN),
    outcome: { status: "RECONCILING", resolutionDeadline: at(10 * MIN) },
  },
  {
    n: 7,
    what: "ACCEPTED just now and dispatched: this org's only active job . Uses the DESIGNED voice",
    org: O.ravi,
    by: U.ravi,
    project: P.demoReel,
    rule: "tts",
    version: 2,
    tokens: 120,
    created: at(-2 * MIN),
    speakers: [NARRATOR],
    outcome: { status: "ACCEPTED", dispatched: true, deadline: at(28 * MIN) },
  },

  // ---- Studio Team: shared wallet, several members ------------------------------------------
  {
    n: 8,
    what: "COMPLETED by a team MEMBER (Meena) on the team wallet",
    org: O.team,
    by: U.meena,
    project: P.shortFilmA,
    rule: "tts",
    version: 2,
    tokens: 300,
    created: at(-2 * DAY),
    outcome: {
      status: "COMPLETED",
      billedMs: 150_000,
      tookMs: 25_000,
      asset: { n: 4, state: "ACTIVE", project: P.shortFilmA },
    },
  },
  {
    n: 9,
    what: "COMPLETED; asset was MOVED to another project (job says Short Film A, asset says Trailer)",
    org: O.team,
    by: U.ravi,
    project: P.shortFilmA,
    rule: "sfx",
    version: 1,
    tokens: 37,
    created: at(-1 * DAY),
    outcome: {
      status: "COMPLETED",
      billedMs: 30_000,
      tookMs: 18_000,
      asset: { n: 5, state: "ACTIVE", project: P.trailer },
    },
  },
  {
    n: 10,
    what: "RECONCILING and OVERDUE: maintenance should fail and refund it",
    org: O.team,
    by: U.meena,
    project: P.shortFilmA,
    rule: "tts",
    version: 2,
    tokens: 50,
    created: at(-90 * MIN),
    outcome: { status: "RECONCILING", resolutionDeadline: at(-60 * MIN) },
  },
  {
    n: 11,
    what: "PROCESSING, lease EXPIRED during the provider call: must NOT be retried",
    org: O.team,
    by: U.ravi,
    project: P.trailer,
    rule: "tts",
    version: 2,
    tokens: 80,
    created: at(-25 * MIN),
    outcome: {
      status: "PROCESSING",
      phase: "SUBMITTING",
      leaseExpires: at(-20 * MIN),
      deadline: at(5 * MIN),
    },
  },

  // ---- One stuck job in each of three other orgs. An org has one active job
  //      by default; each case sits in its own org so it is easy to find. ----
  {
    n: 12,
    what: "PROCESSING, lease EXPIRED before the provider call: safe to run again",
    org: O.asha,
    by: U.asha,
    project: null,
    rule: "tts",
    version: 2,
    tokens: 20,
    created: at(-10 * MIN),
    outcome: {
      status: "PROCESSING",
      phase: "PREPARED",
      leaseExpires: at(-5 * MIN),
      deadline: at(20 * MIN),
    },
  },
  {
    n: 13,
    what: "ACCEPTED, never dispatched, PAST its dispatch deadline: fail and refund",
    org: O.dev,
    by: U.dev,
    project: null,
    rule: "tts",
    version: 2,
    tokens: 30,
    created: at(-2 * HOUR),
    outcome: { status: "ACCEPTED", dispatched: false, deadline: at(-90 * MIN) },
  },
  {
    n: 14,
    what: "ACCEPTED, never dispatched, still in time: maintenance should re-send it",
    org: O.raviEmail,
    by: U.raviEmail,
    project: null,
    rule: "tts",
    version: 2,
    tokens: 30,
    created: at(-20 * MIN),
    outcome: { status: "ACCEPTED", dispatched: false, deadline: at(10 * MIN) },
  },
];

// ----------------------------------------------------------------------------
// BUILD
// ----------------------------------------------------------------------------
const pool = await disposablePool();
const db = drizzle(pool);
try {
  await db.transaction(async (tx) => {
    // Refuse an occupied database. Reset is a separate operator command.
    await tx.execute(sql`LOCK TABLE organizations IN SHARE ROW EXCLUSIVE MODE`);
    if (
      (
        await tx
          .select({ id: t.organizations.id })
          .from(t.organizations)
          .limit(1)
      ).length
    ) {
      throw new Error("Scenario seed needs an empty disposable database");
    }

    // 1. Organizations, users, memberships, wallets -------------------------------------------
    const people = [
      {
        key: "asha",
        email: "asha@example.com",
        sub: "google_asha",
        userActive: true,
        orgActive: true,
      },
      {
        key: "ravi",
        email: "ravi@example.com",
        sub: "local-owner",
        userActive: true,
        orgActive: true,
      },
      {
        key: "meena",
        email: "meena@example.com",
        sub: "google_meena",
        userActive: true,
        orgActive: true,
      },
      {
        key: "dev",
        email: "dev@example.com",
        sub: "google_dev",
        userActive: true,
        orgActive: true,
      },
      {
        key: "kiran",
        email: "kiran@example.com",
        sub: "google_kiran",
        userActive: false,
        orgActive: false,
      },
      {
        key: "raviEmail",
        email: "ravi@example.com",
        sub: "pwd_ravi",
        userActive: true,
        orgActive: true,
      },
    ] as const;

    for (const p of people) {
      await tx.insert(t.organizations).values({
        id: O[p.key],
        kind: "PERSONAL",
        name: `${p.key} personal`,
        isActive: p.orgActive,
        createdAt: at(-60 * DAY),
      });
      await tx.insert(t.users).values({
        id: U[p.key],
        orgId: O[p.key],
        issuer: ISSUER,
        authSub: p.sub,
        email: p.email,
        isActive: p.userActive,
        createdAt: at(-60 * DAY),
      });
      await tx.insert(t.memberships).values({
        orgId: O[p.key],
        userId: U[p.key],
        role: "OWNER",
        createdAt: at(-60 * DAY),
      });
      await tx
        .insert(t.creditAccounts)
        .values({ orgId: O[p.key], createdAt: at(-60 * DAY) });
    }

    await tx.insert(t.platformAdmins).values({ userId: U.asha }); // granted_by empty = bootstrap

    await tx.insert(t.organizations).values({
      id: O.team,
      kind: "TEAM",
      name: "Studio Team",
      createdAt: at(-30 * DAY),
    });
    await tx
      .insert(t.creditAccounts)
      .values({ orgId: O.team, createdAt: at(-30 * DAY) });
    await tx.insert(t.memberships).values([
      {
        orgId: O.team,
        userId: U.ravi,
        role: "OWNER",
        createdAt: at(-30 * DAY),
      },
      {
        orgId: O.team,
        userId: U.meena,
        role: "MEMBER",
        createdAt: at(-29 * DAY),
      },
      {
        orgId: O.team,
        userId: U.dev,
        role: "MEMBER",
        isActive: false,
        createdAt: at(-29 * DAY),
      }, // access revoked
      {
        orgId: O.team,
        userId: U.kiran,
        role: "MEMBER",
        createdAt: at(-29 * DAY),
      }, // member, but the USER is suspended
    ]);

    // 2. Projects ------------------------------------------------------------------------------
    await tx.insert(t.projects).values([
      {
        id: P.demoReel,
        orgId: O.ravi,
        name: "Demo Reel",
        createdBy: U.ravi,
        createdAt: at(-50 * DAY),
      },
      {
        id: P.oldPilot,
        orgId: O.ravi,
        name: "Old Pilot",
        createdBy: U.ravi,
        createdAt: at(-55 * DAY),
        status: "ARCHIVED",
      },
      {
        id: P.shortFilmA,
        orgId: O.team,
        name: "Short Film A",
        createdBy: U.ravi,
        createdAt: at(-28 * DAY),
        description: "Dialogue and effects for the short.",
      },
      {
        id: P.trailer,
        orgId: O.team,
        name: "Trailer",
        createdBy: U.meena,
        createdAt: at(-20 * DAY),
      },
    ]);

    // 3. Pricing rules and versions ------------------------------------------------------------
    for (const r of Object.values(RULES) as Rule[]) {
      await tx.insert(t.pricingRules).values({
        id: r.id,
        service: r.service,
        provider: r.provider,
        model: r.model,
        billingUnit: r.unit,
        enabled: r.enabled,
        createdBy: U.asha,
        createdAt: at(-60 * DAY),
      });
      for (const [i, v] of r.versions.entries()) {
        await tx.insert(t.pricingRuleLedger).values({
          pricingRuleId: r.id,
          version: i + 1,
          creditsPerUnit: BigInt(v.credits),
          outputMsPerInputToken: v.msPerToken,
          providerCostMicroUsdPerUnit: BigInt(v.cost),
          reason: v.reason,
          estimationPolicy: v.policy ?? null,
          createdBy: U.asha,
          createdAt: i === 0 ? at(-60 * DAY) : at(-10 * DAY), // v2 arrived 10 days ago
        });
      }
    }

    // 4. Monthly budgets ($5 each). Totals are filled in at the end from the attempts. --------
    const months = new Set<string>([monthOf(at(0)), monthOf(prevMonthMid)]);
    for (const j of JOBS) months.add(monthOf(j.created));
    for (const month of months)
      await tx
        .insert(t.platformBudgets)
        .values({ month, limitMicroUsd: 5_000_000n })
        .onConflictDoNothing();

    // 5. Ledger helper -------------------------------------------------------------------------
    type Entry = typeof t.creditLedger.$inferInsert;
    const ledger = (e: Entry) => tx.insert(t.creditLedger).values(e);

    const grant = async (org: string, amount: number, when: string) => {
      await ledger({
        orgId: org,
        kind: "GRANT",
        availableDelta: BigInt(amount),
        reservedDelta: 0n,
        operationKey: `grant:seed-${org.slice(-2)}`,
        actorType: "ADMIN",
        actorUserId: U.asha,
        reasonCode: "BETA_GRANT",
        createdAt: when,
      });
      await tx.insert(t.adminAudit).values({
        actorUserId: U.asha,
        action: "CREDIT_GRANT",
        targetType: "organization",
        targetId: org,
        reason: "Beta credits",
        details: { amount: String(amount) },
        createdAt: when,
      });
    };

    // 6. Grants (Meena gets none: the "0 credits" case) ---------------------------------------
    // 1288 = 100 + 1188: job 5 now costs 1200 (was 12), so Ravi's balance is unchanged.
    await grant(O.ravi, 1288, at(-45 * DAY));
    await grant(O.team, 200, at(-27 * DAY));
    await grant(O.asha, 50, at(-40 * DAY));
    await grant(O.dev, 20, at(-40 * DAY));
    await grant(O.kiran, 30, at(-40 * DAY)); // has credits, but the org is suspended
    await grant(O.raviEmail, 10, at(-40 * DAY));

    // 7. Jobs, attempts, ledger rows, assets ---------------------------------------------------
    for (const j of JOBS) {
      const rule: Rule = RULES[j.rule];
      const price = rule.versions[j.version - 1]!;
      const perMinute = rule.unit === "PER_OUTPUT_MINUTE";
      const o = j.outcome;
      const jobId = id(5, j.n);
      const attemptId = id(6, j.n);
      const isVoice = rule.service === "voice_design";
      const speakers = j.speakers ?? KORE;

      // Credit maths (the same formulas the app will use)
      const estMs = perMinute ? j.tokens! * price.msPerToken! : undefined; // per-item services have no length
      const reserved = perMinute
        ? Math.ceil((estMs! * price.credits) / MIN)
        : price.credits;
      const billedMs = o.status === "COMPLETED" ? o.billedMs : undefined;
      const charged =
        o.status !== "COMPLETED"
          ? null
          : perMinute
            ? Math.min(reserved, Math.ceil((billedMs! * price.credits) / MIN))
            : price.credits;

      // Our cost (micro-USD)
      const costOf = (ms: number | undefined) =>
        perMinute ? Math.round((ms! * price.cost) / MIN) : price.cost;
      const estCost = costOf(estMs);

      const billing: Record<string, number> = {};
      if (j.tokens !== undefined) billing.input_tokens = j.tokens;
      if (estMs !== undefined) billing.estimated_output_ms = estMs;
      if (billedMs !== undefined) billing.billed_output_ms = billedMs;

      const finished =
        o.status === "COMPLETED" || o.status === "FAILED"
          ? plus(j.created, o.tookMs)
          : null;
      const deadline = "deadline" in o ? o.deadline : plus(j.created, 30 * MIN);

      await tx.insert(t.jobs).values({
        id: jobId,
        orgId: j.org,
        projectId: j.project,
        requestedBy: j.by,
        service: rule.service,
        // TTS input is the API contract's shape: who speaks, then the lines.
        normalizedInput:
          o.status === "COMPLETED" && o.asset?.state === "DELETED"
            ? null
            : rule.service === "tts"
              ? {
                  speakers: speakers.map((v) => ({
                    name: v.speaker,
                    voice_id: v.voice_id,
                    voice_kind: v.voice_kind,
                  })),
                  turns: speakers.map((v) => ({
                    speaker: v.speaker,
                    text: `Seed line for job ${j.n}.`,
                  })),
                }
              : rule.service === "voice_design"
                ? {
                    name: VOICE.name,
                    description: "Warm, calm narrator",
                    language_code: "en-US",
                    gender: "female",
                  }
                : { prompt: "Door slams shut" }, // SFX and BGM: a description only
        requestDigest: createHmac("sha256", "local-fixture-key")
          .update(JSON.stringify(j))
          .digest("hex"),
        digestKeyVersion: 1,
        idempotencyKey: `seed-key-${j.n}`,
        pricingRuleId: rule.id,
        pricingVersion: j.version,
        reservedCredits: BigInt(reserved),
        chargedCredits: charged === null ? null : BigInt(charged),
        maxAuthorizedCredits: BigInt(reserved),
        billingDetails: billing,
        status: o.status,
        executionToken: o.status === "PROCESSING" ? id(9, j.n) : null,
        leaseExpiresAt: o.status === "PROCESSING" ? o.leaseExpires : null,
        lastDispatchAt:
          o.status === "ACCEPTED" && !o.dispatched ? null : j.created,
        dispatchDeadline: deadline,
        resolutionDeadline:
          o.status === "RECONCILING" ? o.resolutionDeadline : null,
        safeErrorCode: o.status === "FAILED" ? "GENERATION_FAILED" : null,
        internalErrorCode:
          o.status === "FAILED"
            ? "PROVIDER_REJECTED"
            : o.status === "RECONCILING"
              ? "PROVIDER_TIMEOUT"
              : null,
        createdAt: j.created,
        finishedAt: finished,
      });

      // Credits are held the moment the job is accepted.
      await ledger({
        orgId: j.org,
        jobId,
        kind: "RESERVE",
        availableDelta: -BigInt(reserved),
        reservedDelta: BigInt(reserved),
        operationKey: `reserve:${jobId}`,
        actorType: "USER",
        actorUserId: j.by,
        createdAt: j.created,
      });

      // ACCEPTED jobs have no attempt yet. Everything else has exactly one.
      if (o.status !== "ACCEPTED") {
        const prepared = o.status === "PROCESSING" && o.phase === "PREPARED";
        const s3 = `org/${j.org}/jobs/${jobId}/attempts/${attemptId}`;
        const hasFile = o.status === "COMPLETED"; // a clip, or a voice's sample
        const file = isVoice ? "sample.wav" : "original.wav";

        await tx.insert(t.jobAttempts).values({
          id: attemptId,
          jobId,
          phase:
            o.status === "COMPLETED"
              ? "SUCCEEDED"
              : o.status === "FAILED"
                ? "REJECTED"
                : o.status === "RECONCILING"
                  ? "UNKNOWN"
                  : o.phase,
          providerRequestId: prepared ? null : `mock-req-${j.n}`,
          resultS3Key: hasFile ? `${s3}/${file}` : null,
          manifestS3Key: hasFile ? `${s3}/manifest.json` : null,
          usage:
            o.status === "COMPLETED"
              ? { input_tokens: j.tokens ?? 0, output_ms: billedMs ?? 0 }
              : null,
          estimatedCostMicroUsd: BigInt(estCost),
          actualCostMicroUsd:
            o.status === "COMPLETED"
              ? BigInt(costOf(billedMs))
              : o.status === "FAILED"
                ? 0n
                : null,
          costStatus:
            o.status === "COMPLETED"
              ? "CONFIRMED"
              : o.status === "FAILED"
                ? "NOT_BILLABLE"
                : o.status === "RECONCILING"
                  ? "UNKNOWN"
                  : prepared
                    ? "NONE"
                    : "EXPOSED",
          budgetMonth: prepared ? null : monthOf(j.created),
          exposureMicroUsd:
            o.status === "RECONCILING" ||
            (o.status === "PROCESSING" && !prepared)
              ? BigInt(estCost)
              : 0n,
          failureCode:
            o.status === "FAILED"
              ? "PROVIDER_REJECTED"
              : o.status === "RECONCILING"
                ? "PROVIDER_TIMEOUT"
                : null,
          submittedAt: prepared ? null : plus(j.created, 3_000),
          finishedAt: finished,
          createdAt: plus(j.created, 2_000),
        });
        await tx.execute(
          sql`UPDATE jobs SET current_attempt_id = ${attemptId} WHERE id = ${jobId}`,
        );
      }

      await tx.insert(t.creditReservations).values({
        jobId,
        orgId: j.org,
        authorizedAmount: BigInt(reserved),
        settledAmount: o.status === "COMPLETED" ? BigInt(charged!) : null,
        status:
          o.status === "COMPLETED"
            ? "SETTLED"
            : o.status === "FAILED"
              ? "RELEASED"
              : "RESERVED",
      });

      // Finished jobs resolve their hold exactly once.
      if (o.status === "COMPLETED") {
        await ledger({
          orgId: j.org,
          jobId,
          kind: "SETTLE",
          availableDelta: BigInt(reserved - charged!),
          reservedDelta: -BigInt(reserved),
          operationKey: `settle:${jobId}`,
          actorType: "SYSTEM",
          createdAt: finished!,
        });
      } else if (o.status === "FAILED") {
        await ledger({
          orgId: j.org,
          jobId,
          kind: "RELEASE",
          availableDelta: BigInt(reserved),
          reservedDelta: -BigInt(reserved),
          operationKey: `release:${jobId}`,
          actorType: "SYSTEM",
          createdAt: finished!,
        });
      }

      // The asset, for jobs that produced one. Universal fields are columns;
      // what only this type has goes into details.
      if (o.status === "COMPLETED" && o.asset) {
        const a = o.asset;
        const lengthMs = isVoice ? VOICE.sampleMs : billedMs!;
        const details = isVoice
          ? {
              duration_ms: lengthMs,
              provider_voice_id: VOICE.providerVoiceId,
              name: VOICE.name,
              language_code: "en-US",
              gender: "female",
            }
          : rule.service === "tts"
            ? { duration_ms: lengthMs, voices: speakers }
            : { duration_ms: lengthMs };
        await tx.insert(t.assets).values({
          id: id(7, a.n),
          orgId: j.org,
          jobId,
          attemptId,
          projectId: a.project,
          mediaType: isVoice ? "voice" : "audio",
          s3Key:
            a.state === "DELETED"
              ? null
              : `org/${j.org}/jobs/${jobId}/attempts/${attemptId}/${isVoice ? "sample.wav" : "original.wav"}`,
          mimeType: a.state === "DELETED" ? null : "audio/wav",
          title: a.state === "DELETED" ? null : `Fixture ${a.n}`,
          bytes:
            a.state === "DELETED" ? null : BigInt(Math.round(lengthMs * 48)),
          checksumSha256: a.state === "DELETED" ? null : `seed-checksum-${a.n}`,
          details: a.state === "DELETED" ? {} : details,
          deletionStatus: a.state,
          deletionRequestedAt: a.state === "ACTIVE" ? null : at(-3 * HOUR),
          purgeAfter: a.state === "ACTIVE" ? null : at(15 * DAY - 3 * HOUR),
          deletedAt: a.state === "DELETED" ? at(-3 * HOUR + MIN) : null,
          createdAt: finished!,
        });
      }
    }

    // 8. One admin correction, and the audit trail for the other admin actions ---------------
    await ledger({
      orgId: O.ravi,
      kind: "ADJUST",
      availableDelta: 5n,
      reservedDelta: 0n,
      operationKey: "adjust:seed-ravi-1",
      actorType: "ADMIN",
      actorUserId: U.asha,
      reasonCode: "BILLING_CORRECTION",
      createdAt: at(-12 * HOUR),
    });
    await tx.insert(t.adminAudit).values([
      {
        actorUserId: U.asha,
        action: "CREDIT_ADJUST",
        targetType: "organization",
        targetId: O.ravi,
        reason: "Goodwill credit after a failed generation",
        details: { amount: "5" },
        createdAt: at(-12 * HOUR),
      },
      {
        actorUserId: U.asha,
        action: "PRICE_VERSION_ADD",
        targetType: "pricing_rule",
        targetId: RULES.tts.id,
        reason: "Raised TTS from 4 to 5 credits/min",
        details: { version: 2 },
        createdAt: at(-10 * DAY),
      },
      {
        actorUserId: U.asha,
        action: "USER_SUSPEND",
        targetType: "user",
        targetId: U.kiran,
        reason: "Abuse report",
        details: {},
        createdAt: at(-5 * DAY),
      },
      {
        actorUserId: U.asha,
        action: "ORG_SUSPEND",
        targetType: "organization",
        targetId: O.kiran,
        reason: "Abuse report",
        details: {},
        createdAt: at(-5 * DAY),
      },
      {
        actorUserId: U.asha,
        action: "MEMBERSHIP_REVOKE",
        targetType: "organization",
        targetId: O.team,
        reason: "Dev left the team",
        details: { user_id: U.dev },
        createdAt: at(-7 * DAY),
      },
    ]);

    // 9. Set wallets and budgets FROM the detail rows, so they can never disagree -------------
    await tx.execute(sql`
    UPDATE credit_accounts a
    SET available = s.available, reserved = s.reserved
    FROM (SELECT org_id, SUM(available_delta) AS available, SUM(reserved_delta) AS reserved
          FROM credit_ledger GROUP BY org_id) s
    WHERE a.org_id = s.org_id`);
    await tx.execute(sql`
    UPDATE platform_budgets b
    SET committed_micro_usd = s.committed, reserved_micro_usd = s.reserved
    FROM (SELECT budget_month,
                 COALESCE(SUM(actual_cost_micro_usd) FILTER (WHERE cost_status = 'CONFIRMED'), 0) AS committed,
                 COALESCE(SUM(exposure_micro_usd)    FILTER (WHERE cost_status IN ('EXPOSED', 'UNKNOWN')), 0) AS reserved
          FROM job_attempts WHERE budget_month IS NOT NULL GROUP BY budget_month) s
    WHERE b.month = s.budget_month`);

    // 10. Self-check: every hold that is still open must belong to an unfinished job ----------
    const bad = await tx.execute(sql`
    SELECT a.org_id FROM credit_accounts a
    WHERE a.reserved <> (SELECT COALESCE(SUM(reserved_credits), 0) FROM jobs j
                         WHERE j.org_id = a.org_id AND j.status IN ('ACCEPTED', 'PROCESSING', 'RECONCILING'))`);
    if (bad.rows.length > 0)
      throw new Error(
        `Seed is inconsistent for orgs: ${JSON.stringify(bad.rows)}`,
      );

    // 11. Self-check: a 'designed' voice used by a job must be a voice asset of the SAME org.
    //     The database cannot enforce this (the id is inside JSON), so the seed proves it.
    const strays = await tx.execute(sql`
    SELECT j.id FROM jobs j, jsonb_array_elements(j.normalized_input->'speakers') s
    WHERE j.service = 'tts' AND s->>'voice_kind' = 'designed'
      AND NOT EXISTS (SELECT 1 FROM assets v
                      WHERE v.id::text = s->>'voice_id' AND v.org_id = j.org_id AND v.media_type = 'voice')`);
    if (strays.rows.length > 0)
      throw new Error(
        `Jobs use a voice their org does not own: ${JSON.stringify(strays.rows)}`,
      );
  });

  // ----------------------------------------------------------------------------
  // REPORT
  // ----------------------------------------------------------------------------
  const wallets = await db.execute(sql`
  SELECT o.name, o.kind, o.is_active AS active, a.available, a.reserved
  FROM organizations o JOIN credit_accounts a ON a.org_id = o.id ORDER BY o.id`);
  const jobsByStatus = await db.execute(
    sql`SELECT status, count(*)::int AS jobs FROM jobs GROUP BY status ORDER BY status`,
  );
  const budgets = await db.execute(
    sql`SELECT month::text, limit_micro_usd, committed_micro_usd, reserved_micro_usd FROM platform_budgets ORDER BY month`,
  );

  console.log("\nWallets");
  console.table(wallets.rows);
  console.log("Jobs by status");
  console.table(jobsByStatus.rows);
  console.log("Budgets (micro-USD)");
  console.table(budgets.rows);
  const assetsByType = await db.execute(
    sql`SELECT media_type, deletion_status, count(*)::int AS assets FROM assets GROUP BY 1, 2 ORDER BY 1, 2`,
  );
  console.log("Assets by type");
  console.table(assetsByType.rows);
  console.log("Seed complete.\n");
} finally {
  await pool.end();
}
