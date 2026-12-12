import type { Pool } from "pg";
import { dispatchItemJob } from "../../services/voice-design/dispatch.js";
import { dispatchDialogueWake } from "./dialogue-dispatch.js";
import {
  dispatchAcceptedJob,
  type DispatchTarget,
  type SendGeneration,
} from "./dispatch.js";

export type AdmittedKind = "dialogue" | "item" | "legacy";

/**
 * Sends the first queue message for a newly admitted job. Dialogue (schema 2)
 * jobs are woken through claim_dialogue_wake, which applies the Gemini pause
 * switch and the dispatch cooldown; every other job keeps the original
 * claim_mock_dispatch path, which only claims schema 1 jobs. Per-item
 * (schema 3, e.g. voice_design) jobs use claim_item_dispatch.
 */
export function dispatchAdmittedJob(
  pool: Pool,
  target: DispatchTarget,
  send: SendGeneration,
  cooldown: number,
  kind: AdmittedKind = "legacy",
) {
  if (kind === "item")
    return dispatchItemJob(pool, target.job_id, send, cooldown);
  return kind === "dialogue"
    ? dispatchDialogueWake(pool, target.job_id, send, cooldown)
    : dispatchAcceptedJob(pool, target, send, cooldown);
}
