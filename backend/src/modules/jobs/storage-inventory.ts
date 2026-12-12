import type { Pool } from "pg";
import { z } from "zod";
import {
  cleanJobStorage,
  orphanGraceMs,
  type PurgeStore,
} from "./verified-purge.js";

type ListedObject = Awaited<ReturnType<PurgeStore["list"]>>[number];
export type InventoryStore = PurgeStore & {
  page(
    next: string | undefined,
    limit: number,
  ): Promise<{ objects: ListedObject[]; next?: string }>;
};
export type OpenInventoryStore = () => Promise<InventoryStore>;
const uuid = "[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}";
const attemptPath = `^org/(${uuid})/jobs/(${uuid})/attempts/(${uuid})/`;
// Retained v1 clips are checked against their own two files only.
const retainedPath = new RegExp(
  `${attemptPath}(original\\.wav|manifest\\.json)$`,
);
// v2 dialogue checkpoints are never asset-referenced: they are live while the
// job is ACCEPTED/PROCESSING/RECONCILING and leftovers once it is terminal.
const outputPath = new RegExp(
  `${attemptPath}(original\\.wav|manifest\\.json|calls/[0-9]{3}\\.wav)$`,
);
// Voice previews (voice design): an org variant's sample under its attempt and
// a GLOBAL voice's sample. They are known keys, never job outputs: one is kept
// while a voices row points at it (preview_key) or while its job may still
// record it, and it is never removed here (the voice purge owns it).
const voiceSamplePath = new RegExp(
  `(?:${attemptPath}variants/[0-9]{1,2}/sample\\.wav|^global/voices/voice_[A-Za-z0-9_-]{1,200}/sample\\.wav)$`,
);
const count = z.string().regex(/^\d+$/);
const totals = z.object({
  objects: count.default("0"),
  bytes: count.default("0"),
  orphans: count.default("0"),
  retained_mismatches: count.default("0"),
});
const scanState = totals.extend({
  token: z.string().optional(),
  lastAsset: z.uuid().optional(),
  objectsDone: z.boolean().default(false),
  assetsDone: z.boolean().default(false),
  latest: totals.extend({ completed_at: z.iso.datetime() }).optional(),
});

export async function inspectStorageInventory(
  pool: Pool,
  openStore: OpenInventoryStore,
  pageSize = 10,
  deadline = Infinity,
) {
  await pool.query(
    "INSERT INTO storage_inventory(id) VALUES ('workspace') ON CONFLICT DO NOTHING",
  );
  const { revision, state } = (
    await pool.query<{ revision: string; state: unknown }>(
      "SELECT revision,state FROM storage_inventory WHERE id='workspace'",
    )
  ).rows[0];
  const scan = scanState.parse(state);
  const store = await openStore();
  let cleaned = false;
  let safeToDelete: boolean | undefined;
  const tried = new Set<string>();

  if (!scan.objectsDone && Date.now() < deadline) {
    const page = await store.page(scan.token, pageSize);
    const parsed = page.objects.flatMap((object) => {
      const match = outputPath.exec(object.key);
      return match
        ? [
            {
              key: object.key,
              org_id: match[1],
              job_id: match[2],
              attempt_id: match[3],
              segment: match[4].startsWith("calls/"),
            },
          ]
        : [];
    });
    const observed = await pool.query<{
      key: string;
      kept: boolean;
      terminal: boolean;
      id: string;
      org_id: string;
    }>(
      `SELECT entry.key, j.id, j.org_id, coalesce(j.status IN ('COMPLETED','FAILED')
            AND (entry.segment IS NOT TRUE OR j.lease_expires_at IS NULL
              OR j.lease_expires_at<=statement_timestamp()),false) AS terminal,
          coalesce(CASE WHEN entry.segment THEN j.status IN ('ACCEPTED','PROCESSING','RECONCILING')
            ELSE (j.status IN ('PROCESSING','RECONCILING') AND j.current_attempt_id=a.id)
              OR (asset.attempt_id=a.id AND asset.deletion_status<>'DELETED') END,false) AS kept
       FROM jsonb_to_recordset($1) AS entry(key text,org_id uuid,job_id uuid,attempt_id uuid,segment boolean)
       LEFT JOIN jobs j ON j.id=entry.job_id AND j.org_id=entry.org_id
       LEFT JOIN job_attempts a ON a.id=entry.attempt_id AND a.job_id=j.id
       LEFT JOIN assets asset ON asset.job_id=j.id AND asset.org_id=j.org_id`,
      [JSON.stringify(parsed)],
    );
    const rows = new Map(observed.rows.map((row) => [row.key, row]));
    const samples = page.objects.flatMap((object) => {
      const match = voiceSamplePath.exec(object.key);
      return match
        ? [
            {
              key: object.key,
              org_id: match[1] ?? null,
              job_id: match[2] ?? null,
            },
          ]
        : [];
    });
    const keptSamples = new Set(
      samples.length
        ? (
            await pool.query<{ key: string }>(
              `SELECT k.key FROM unnest($1::text[],$2::uuid[],$3::uuid[]) AS k(key,org_id,job_id)
               WHERE EXISTS (SELECT 1 FROM voices v WHERE v.preview_key=k.key)
                  OR EXISTS (SELECT 1 FROM jobs j WHERE j.id=k.job_id AND j.org_id=k.org_id
                    AND j.status IN ('ACCEPTED','PROCESSING','RECONCILING'))`,
              [
                samples.map((sample) => sample.key),
                samples.map((sample) => sample.org_id),
                samples.map((sample) => sample.job_id),
              ],
            )
          ).rows.map((row) => row.key)
        : [],
    );
    const segments = new Set(
      parsed.filter((entry) => entry.segment).map((entry) => entry.key),
    );
    const mayDelete = async () => {
      if (safeToDelete === undefined) {
        try {
          await store.verifyUnversioned();
          safeToDelete = true;
        } catch {
          safeToDelete = false;
        }
      }
      return safeToDelete;
    };
    let bytes = BigInt(scan.bytes);
    let orphans = BigInt(scan.orphans);
    for (const object of page.objects) {
      bytes += BigInt(object.bytes);
      if (voiceSamplePath.test(object.key)) {
        // Counted as an orphan only when nothing refers to it; never removed here.
        if (!keptSamples.has(object.key)) orphans++;
        continue;
      }
      const row = rows.get(object.key);
      if (row?.kept) continue;
      orphans++;

      // A settled job's checkpoint is not creative output or spend evidence:
      // remove it alone, leaving the job's other files and records untouched.
      if (segments.has(object.key)) {
        if (
          row?.terminal &&
          safeToDelete !== false &&
          Date.now() < deadline &&
          object.modified.getTime() <= Date.now() - orphanGraceMs &&
          (await mayDelete())
        ) {
          try {
            await store.remove(object.key);
          } catch {
            // The next pass observes the leftover again.
          }
        }
        continue;
      }

      // S3 objects are the durable evidence for retry. Scan one known terminal
      // prefix to completion per page. Failed candidates leave other work eligible.
      if (
        !cleaned &&
        row?.terminal &&
        !tried.has(row.id) &&
        safeToDelete !== false &&
        Date.now() < deadline &&
        object.modified.getTime() <= Date.now() - orphanGraceMs
      ) {
        tried.add(row.id);
        if (await mayDelete()) {
          try {
            cleaned = await cleanJobStorage(
              pool,
              store,
              row,
              "orphan",
              deadline,
            );
          } catch {
            // An inventory observation survives a failed cleanup.
          }
        }
      }
    }
    scan.objects = (
      BigInt(scan.objects) + BigInt(page.objects.length)
    ).toString();
    scan.bytes = bytes.toString();
    scan.orphans = orphans.toString();
    scan.token = page.next;
    scan.objectsDone = !page.next;
  }

  if (!scan.assetsDone && Date.now() < deadline) {
    const retained = await pool.query<{
      id: string;
      s3_key: string;
      bytes: string;
    }>(
      `SELECT a.id,a.s3_key,a.bytes::text FROM assets a JOIN jobs j ON j.id=a.job_id AND j.org_id=a.org_id
       WHERE a.media_type='audio' AND a.deletion_status IN ('ACTIVE','TRASHED')
         AND ($1::uuid IS NULL OR a.id>$1)
         AND j.billing_details->>'provider'='mock' AND j.billing_details->>'schema_version'='1'
       ORDER BY a.id LIMIT $2`,
      [scan.lastAsset ?? null, pageSize],
    );
    for (const asset of retained.rows) {
      if (Date.now() >= deadline) break;
      const prefix = asset.s3_key.slice(0, -"original.wav".length);
      const objects = retainedPath.test(asset.s3_key)
        ? await store.list(prefix, 3)
        : [];
      if (
        !objects.some(
          (object) =>
            object.key === asset.s3_key && String(object.bytes) === asset.bytes,
        ) ||
        !objects.some(
          (object) =>
            object.key === prefix + "manifest.json" && object.bytes > 0,
        )
      )
        scan.retained_mismatches = (
          BigInt(scan.retained_mismatches) + 1n
        ).toString();
      scan.lastAsset = asset.id;
    }
    scan.assetsDone =
      retained.rows.length < pageSize &&
      (retained.rows.length === 0 ||
        scan.lastAsset === retained.rows.at(-1)?.id);
  }

  const complete = scan.objectsDone && scan.assetsDone;
  if (complete)
    scan.latest = {
      ...totals.parse(scan),
      completed_at: new Date().toISOString(),
    };
  const newState = complete ? { latest: scan.latest } : scan;
  const updated = await pool.query(
    "UPDATE storage_inventory SET revision=gen_random_uuid(), state=$2 WHERE id='workspace' AND revision=$1",
    [revision, newState],
  );
  if (!updated.rowCount) return { complete: false, report: undefined };
  return { complete, report: scan.latest };
}
