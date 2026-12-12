/**
 * Voice maintenance, run by the Worker's scheduled (rate 15 min) branch.
 * Steps, each bounded by a batch size and the run's deadline, each voice
 * independent (a failure is counted and logged, never thrown):
 *   1. resolve_voice_candidates: the 7-day rule on finished design jobs
 *      (the extra variants go to PURGE_PENDING and are deleted in step 3).
 *   2. expire_voice: ACTIVE voices past Google's expire_time.
 *   3. claim_voice_purge -> provider.remove (404 counts as deleted) -> delete
 *      the S3 preview -> finish_voice_purge. Org and GLOBAL voices.
 *   4. notify_voice_expiry: 60 days before Google's expire_time.
 *   5. claim_voice_keepalive -> provider.keepAlive -> record_voice_expiry.
 *      A platform cost: nothing is charged to the organization.
 *   6. claim_voice_orphan_scan (one lease per provider, at most hourly) ->
 *      provider.listPrompted: voices our design jobs made (" #<callRef>" in
 *      the display name) that have no voices row and are older than 24 h are
 *      logged as voice_orphan_found. They still hold a provider slot; deleting
 *      them is the operator's decision, so nothing is deleted.
 */
import type { Pool } from "pg";
import { z } from "zod";
import type {
  ProviderVoice,
  VoiceProvider,
} from "../../integrations/gemini/voices.js";
import { oneYearAfter, providerExpiry } from "./execute.js";
import type { OpenVoiceStore, VoiceStore } from "./store.js";

export type VoiceMaintenanceDeps = {
  /** The adapter for a voice's provider ("gemini" or "mock"), if available. */
  openProvider: (provider: string) => Promise<VoiceProvider | undefined>;
  openStore: OpenVoiceStore;
  /** Voices per step and run. */
  batch: number;
  /** claim_voice_keepalive lease, 30..900 s. */
  keepAliveLeaseSeconds: number;
  /** Epoch ms; no step starts work it cannot finish before it. */
  deadline: number;
  /** Paid keep-alive syntheses run only while generation is enabled. */
  keepAlive?: boolean;
  now?: () => number;
  log?: (event: Record<string, unknown>) => void;
};

/** Time one provider delete (20 s timeout) plus the S3 delete may take. */
const removeReserveMs = 25_000;
/** Time one keep-alive (synthesis and get, 20 s timeouts each) may take. */
const keepAliveReserveMs = 45_000;

type Target = { id: string; org_id: string | null };

const purgeClaim = z.object({
  provider: z.string(),
  provider_voice_id: z.string(),
  preview_key: z.string().nullable(),
});
const keepAliveClaim = z.object({
  provider: z.string(),
  provider_voice_id: z.string(),
});

function settings(deps: VoiceMaintenanceDeps) {
  return {
    now: deps.now ?? Date.now,
    log:
      deps.log ??
      ((event: Record<string, unknown>) => console.log(JSON.stringify(event))),
  };
}

/** Runs `call` once per target while time remains; returns done/failed counts. */
async function eachTarget(
  targets: Target[],
  deps: VoiceMaintenanceDeps,
  reserveMs: number,
  call: (target: Target) => Promise<boolean>,
) {
  const { now } = settings(deps);
  const counts = { done: 0, failed: 0 };
  for (const target of targets) {
    if (now() + reserveMs >= deps.deadline) break;
    try {
      if (await call(target)) counts.done++;
    } catch {
      counts.failed++;
    }
  }
  return counts;
}

/** The 7-day rule: keeps the lowest-numbered candidate of each due job. */
export async function resolveDueCandidates(
  pool: Pool,
  deps: VoiceMaintenanceDeps,
) {
  const { rows } = await pool.query<{ org_id: string; job_id: string }>(
    `SELECT v.org_id,v.job_id FROM voices v JOIN jobs j ON j.id=v.job_id AND j.org_id=v.org_id
     WHERE v.status='CANDIDATE' AND v.candidate_until<=statement_timestamp() AND j.status='COMPLETED'
     GROUP BY v.org_id,v.job_id ORDER BY min(v.candidate_until),v.job_id LIMIT $1`,
    [deps.batch],
  );
  const { done, failed } = await eachTarget(
    rows.map((row) => ({ id: row.job_id, org_id: row.org_id })),
    deps,
    0,
    async ({ id, org_id }) =>
      Boolean(
        (
          await pool.query<{ kept: string | null }>(
            "SELECT resolve_voice_candidates($1,$2) AS kept",
            [org_id, id],
          )
        ).rows[0].kept,
      ),
  );
  return { resolved: done, failed };
}

/** ACTIVE voices past the provider's expire_time become EXPIRED (then purged). */
export async function expireDueVoices(pool: Pool, deps: VoiceMaintenanceDeps) {
  const { rows } = await pool.query<Target>(
    `SELECT id,org_id FROM voices WHERE status='ACTIVE' AND provider_expires_at<=statement_timestamp()
     ORDER BY provider_expires_at,id LIMIT $1`,
    [deps.batch],
  );
  const { done, failed } = await eachTarget(
    rows,
    deps,
    0,
    async ({ id, org_id }) =>
      (
        await pool.query<{ expired: boolean }>(
          "SELECT expire_voice($1,$2) AS expired",
          [org_id, id],
        )
      ).rows[0].expired,
  );
  return { expired: done, failed };
}

/**
 * Deletes PURGE_PENDING voices, EXPIRED voices not yet purged and TRASHED
 * voices past purge_after, at the provider and in S3, then records the purge.
 */
export async function purgeDueVoices(pool: Pool, deps: VoiceMaintenanceDeps) {
  const { log } = settings(deps);
  const { rows } = await pool.query<Target>(
    `SELECT id,org_id FROM voices
     WHERE status='PURGE_PENDING' OR (status='EXPIRED' AND purged_at IS NULL)
       OR (status='TRASHED' AND purge_after<=statement_timestamp())
     ORDER BY updated_at,id LIMIT $1`,
    [deps.batch],
  );
  let store: VoiceStore | undefined;
  const { done, failed } = await eachTarget(
    rows,
    deps,
    removeReserveMs,
    async ({ id, org_id }) => {
      // claim_voice_purge also rotates the voice behind others if this fails.
      const { claim } = (
        await pool.query<{ claim: unknown }>(
          "SELECT claim_voice_purge($1,$2) AS claim",
          [org_id, id],
        )
      ).rows[0];
      if (!claim) return false;
      const voice = purgeClaim.parse(claim);
      try {
        const provider = await deps.openProvider(voice.provider);
        if (!provider) throw new Error("Voice provider unavailable");
        // "not_found" (404) counts as deleted.
        await provider.remove(voice.provider_voice_id);
        if (voice.preview_key) {
          store ??= await deps.openStore();
          await store.remove(voice.preview_key);
        }
      } catch (error) {
        log({ event: "voice_purge_failed", voice_id: id });
        throw error;
      }
      return (
        await pool.query<{ finished: boolean }>(
          "SELECT finish_voice_purge($1,$2) AS finished",
          [org_id, id],
        )
      ).rows[0].finished;
    },
  );
  return { purged: done, failed };
}

/** Marks ACTIVE voices within 60 days of Google's expiry as notified. */
export async function notifyExpiringVoices(
  pool: Pool,
  deps: VoiceMaintenanceDeps,
) {
  const { rows } = await pool.query<Target>(
    `SELECT id,org_id FROM voices WHERE status='ACTIVE' AND expiry_notified_at IS NULL
       AND provider_expires_at>statement_timestamp()
       AND provider_expires_at<=statement_timestamp() + interval '60 days'
     ORDER BY provider_expires_at,id LIMIT $1`,
    [deps.batch],
  );
  const { done, failed } = await eachTarget(
    rows,
    deps,
    0,
    async ({ id, org_id }) =>
      (
        await pool.query<{ notified: boolean }>(
          "SELECT notify_voice_expiry($1,$2) AS notified",
          [org_id, id],
        )
      ).rows[0].notified,
  );
  return { notified: done, failed };
}

/**
 * Runs each pending keep-alive: a hidden one-second synthesis at platform
 * cost, then records Google's new expire_time (one year from now if Google
 * reports none). A failure leaves the request; it is retried after the lease.
 */
export async function keepVoicesAlive(pool: Pool, deps: VoiceMaintenanceDeps) {
  const { now, log } = settings(deps);
  const { rows } = await pool.query<Target>(
    `SELECT id,org_id FROM voices WHERE status='ACTIVE' AND keepalive_requested_at IS NOT NULL
       AND (keepalive_lease_until IS NULL OR keepalive_lease_until<=statement_timestamp())
       AND provider_expires_at>statement_timestamp()
     ORDER BY keepalive_requested_at,id LIMIT $1`,
    [deps.batch],
  );
  const { done, failed } = await eachTarget(
    rows,
    deps,
    keepAliveReserveMs,
    async ({ id, org_id }) => {
      const { claim } = (
        await pool.query<{ claim: unknown }>(
          "SELECT claim_voice_keepalive($1,$2,$3) AS claim",
          [org_id, id, deps.keepAliveLeaseSeconds],
        )
      ).rows[0];
      if (!claim) return false;
      const voice = keepAliveClaim.parse(claim);
      let expireTime: string | null;
      try {
        const provider = await deps.openProvider(voice.provider);
        if (!provider) throw new Error("Voice provider unavailable");
        ({ expireTime } = await provider.keepAlive(voice.provider_voice_id));
      } catch (error) {
        log({ event: "voice_keepalive_failed", voice_id: id });
        throw error;
      }
      return (
        await pool.query<{ recorded: boolean }>(
          "SELECT record_voice_expiry($1,$2,$3) AS recorded",
          [org_id, id, providerExpiry(expireTime, now()).toISOString()],
        )
      ).rows[0].recorded;
    },
  );
  return { kept: done, failed };
}

/** The " #<callRef>" suffix callDisplayName gives every voice a design job makes. */
const designedVoiceMarker = / #[A-Za-z0-9_-]{1,40}$/;
/** An untracked voice younger than this may still be recorded by its job. */
export const orphanMinAgeMs = 24 * 60 * 60 * 1000;
/** One orphan scan per provider and lease. */
export const orphanScanLeaseSeconds = 3600;
/** Listed voices one scan inspects (the provider's 200 slots, with room). */
export const orphanScanMaxVoices = 500;
/** Time one list page (20 s timeout) may take. */
const listReserveMs = 25_000;

/**
 * Whether an untracked voice is older than 24 h. Google gives no creation
 * time, but an unused voice expires exactly one year after it was made, and an
 * untracked voice cannot be used. A voice without expire_time counts as old.
 */
function olderThanADay(voice: ProviderVoice, now: number) {
  if (!voice.expireTime) return true;
  const expires = Date.parse(voice.expireTime);
  return (
    Number.isNaN(expires) ||
    expires <= oneYearAfter(now - orphanMinAgeMs).getTime()
  );
}

/**
 * Finds provider voices made by our design jobs that no voices row records
 * (the job hit its deadline or a dead letter after Google created them). They
 * still hold a provider slot. Logs each one; deletes nothing.
 */
export async function findOrphanVoices(
  pool: Pool,
  deps: VoiceMaintenanceDeps,
  provider = "gemini",
) {
  const { now, log } = settings(deps);
  if (now() + listReserveMs >= deps.deadline) return { scanned: false };
  const { claimed } = (
    await pool.query<{ claimed: boolean }>(
      "SELECT claim_voice_orphan_scan($1,$2) AS claimed",
      [provider, orphanScanLeaseSeconds],
    )
  ).rows[0];
  if (!claimed) return { scanned: false };
  const adapter = await deps.openProvider(provider);
  if (!adapter) return { scanned: false };
  const marked: ProviderVoice[] = [];
  let listed = 0;
  for await (const voice of adapter.listPrompted()) {
    if (++listed > orphanScanMaxVoices) break;
    if (designedVoiceMarker.test(voice.displayName)) marked.push(voice);
  }
  if (!marked.length) return { scanned: true, listed, orphans: 0 };
  // Any voices row, whatever its provider or status, means the voice is tracked.
  const { rows } = await pool.query<{ provider_voice_id: string }>(
    "SELECT provider_voice_id FROM voices WHERE provider_voice_id = ANY($1::text[])",
    [marked.map((voice) => voice.voiceId)],
  );
  const tracked = new Set(rows.map((row) => row.provider_voice_id));
  let orphans = 0;
  for (const voice of marked) {
    if (tracked.has(voice.voiceId) || !olderThanADay(voice, now())) continue;
    orphans++;
    log({
      event: "voice_orphan_found",
      voice_id: voice.voiceId,
      display_name: voice.displayName,
    });
  }
  return { scanned: true, listed, orphans };
}

/** Every step in order; a failed step query is counted and the rest still run. */
export async function maintainVoices(pool: Pool, deps: VoiceMaintenanceDeps) {
  const { now } = settings(deps);
  const step = async <T extends object>(run: () => Promise<T>) => {
    if (now() >= deps.deadline) return undefined;
    try {
      return await run();
    } catch {
      return { error: true };
    }
  };
  return {
    candidates: await step(() => resolveDueCandidates(pool, deps)),
    expired: await step(() => expireDueVoices(pool, deps)),
    purge: await step(() => purgeDueVoices(pool, deps)),
    notices: await step(() => notifyExpiringVoices(pool, deps)),
    keepalive: deps.keepAlive
      ? await step(() => keepVoicesAlive(pool, deps))
      : undefined,
    orphans: await step(() => findOrphanVoices(pool, deps)),
  };
}
