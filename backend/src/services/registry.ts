/**
 * Service-module registry (docs/plans/phase-6-voice-design.md, "Modularity").
 *
 * A service module owns one billable `service` (a row of the `services` table):
 * its request contract, its estimate and its admission. The API asks the
 * registry first (findServiceModule) and falls through to the existing TTS and
 * dialogue code when no module matches, so those bodies are untouched. A new
 * service (sfx, bgm) is one module directory plus one line in `modules` below.
 *
 * The Worker hooks (execute, deadLetter) and the catalog hook (catalogEntry)
 * are optional. The API dispatches a newly admitted module job through
 * options.dispatch with kind "item" (claim_item_dispatch); a failed send is
 * left to the Worker's repair.
 */
import type { Pool, PoolClient } from "pg";
import type { z } from "zod";
import type { AdmissionConfig } from "../modules/jobs/admission.js";
import type { JobIdentity } from "../modules/jobs/replay.js";
import { bgmModule, sfxModule } from "./audio-generation/index.js";
import { voiceDesignModule } from "./voice-design/index.js";

/** The jobs API response of every admission (contracts.ts admissionResponse). */
export type AdmissionResult = {
  newlyAccepted: boolean;
  response: {
    job_id: string;
    status: string;
    settlement_status: string | null;
    reserved_credits: string;
    /** Set by module admissions (shared API contract). */
    service?: string;
  };
};

export type AdmissionGate = { acceptNew?: boolean };

export interface ServiceModule<Estimate = unknown, Admission = unknown> {
  /** services.service and jobs.service. */
  readonly service: string;
  /** billing_details.schema_version of the jobs this module admits. */
  readonly schemaVersion: number;
  /** POST estimates body. */
  readonly request: z.ZodType<Estimate>;
  /** POST jobs body: the estimate body plus max_authorized_credits. */
  readonly admissionRequest: z.ZodType<Admission>;
  /** Runs inside the caller's transaction (org locked, caller is OWNER). */
  estimate(db: PoolClient, org: string, request: Estimate): Promise<object>;
  /**
   * Idempotent admission inside the caller's transaction. With
   * `gate.acceptNew === false` a replay is still answered but a new job is
   * refused (503 SERVICE_DISABLED).
   */
  admit(
    db: PoolClient,
    identity: JobIdentity,
    request: Admission,
    config: AdmissionConfig,
    gate?: AdmissionGate,
  ): Promise<AdmissionResult>;
  /** Worker slice: run one delivered job. */
  execute?(pool: Pool, jobId: string): Promise<{ status: string }>;
  /** Worker slice: resolve a dead-lettered job; returns the disposition. */
  deadLetter?(pool: Pool, jobId: string): Promise<string>;
  /** API slice: this service's GET /v1/catalog entry. */
  catalogEntry?(db: Pick<Pool, "query">): Promise<object>;
}

const modules: readonly ServiceModule[] = [
  voiceDesignModule,
  sfxModule as ServiceModule,
  bgmModule as ServiceModule,
];

export const serviceModules: ReadonlyMap<string, ServiceModule> = new Map(
  modules.map((module) => [module.service, module]),
);

/**
 * The module for a request body whose `service` names a registered module, or
 * undefined (TTS and dialogue bodies, malformed bodies) so the caller's
 * existing path runs unchanged.
 */
export function findServiceModule(body: unknown): ServiceModule | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const { service } = body as { service?: unknown };
  return typeof service === "string" ? serviceModules.get(service) : undefined;
}
