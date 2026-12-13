// Polling generation jobs. A job is ACCEPTED -> PROCESSING -> COMPLETED | FAILED, or RECONCILING while the
// server checks the output. Poll every 2.5 s, every 5 s after a minute or after an error, every 15 s while
// reconciling, and not at all while the tab is hidden.

import { api } from "./api";
import { emit } from "./bus";
import { orgPath, currentOrgId } from "./org";

export const ACTIVE = ["ACCEPTED", "PROCESSING"]; // these block a new job in the org
export const UNFINISHED = [...ACTIVE, "RECONCILING"];

type Watcher = {
  id: string;
  org: string | null;
  job: any;
  started: number;
  errors: number;
  timer: ReturnType<typeof setTimeout> | 0;
  stopped: boolean;
};

const watchers = new Map<string, Watcher>(); // job id -> watcher

function delay(w: Watcher) {
  if (w.job?.status === "RECONCILING") return 15000;
  if (w.errors || Date.now() - w.started > 60000) return 5000;
  return 2500;
}

/**
 * Follow a job until it finishes. Emits 'job-update' with each new state and 'job-finished' at the end.
 * Stops on its own when the organization changes.
 */
export function watchJob(jobId: string, job: any = null) {
  if (watchers.has(jobId)) return watchers.get(jobId)!;
  const w: Watcher = {
    id: jobId,
    org: currentOrgId(),
    job,
    started: Date.now(),
    errors: 0,
    timer: 0,
    stopped: false,
  };
  watchers.set(jobId, w);
  const poll = async () => {
    if (w.stopped) return;
    if (document.hidden) {
      w.timer = setTimeout(poll, 1000);
      return;
    }
    if (w.org !== currentOrgId()) {
      stop(w);
      return;
    }
    try {
      const next = await api(orgPath(`/jobs/${jobId}`));
      w.errors = 0;
      if (w.stopped || w.org !== currentOrgId()) return;
      const changed = next.status !== w.job?.status;
      w.job = next;
      if (changed) emit("job-update", next);
      if (next.status === "COMPLETED" || next.status === "FAILED") {
        stop(w);
        emit("job-finished", next);
        return;
      }
    } catch (err: any) {
      w.errors++;
      if (
        err.code === "FORBIDDEN" ||
        err.code === "NOT_FOUND" ||
        err.code === "UNAUTHENTICATED"
      ) {
        stop(w);
        return;
      }
    }
    w.timer = setTimeout(poll, delay(w));
  };
  w.timer = setTimeout(poll, job ? delay(w) : 0);
  return w;
}

function stop(w: Watcher) {
  w.stopped = true;
  clearTimeout(w.timer);
  watchers.delete(w.id);
}

export function stopAllWatchers() {
  for (const w of [...watchers.values()]) stop(w);
}

/** Unfinished jobs of the current org, for restoring progress after a reload or an org switch. */
export async function unfinishedJobs(): Promise<any[]> {
  const data = await api(
    orgPath(`/jobs?status=${UNFINISHED.join(",")}&limit=20`),
  );
  return data.items;
}

/** Labels for job states shown to people. */
export const STATUS_LABELS: Record<string, string> = {
  ACCEPTED: "Queued",
  PROCESSING: "Generating",
  RECONCILING: "Checking",
  COMPLETED: "Done",
  FAILED: "Failed",
};
