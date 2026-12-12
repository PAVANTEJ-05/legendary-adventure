/* eslint-disable @typescript-eslint/no-explicit-any -- test fakes and spec-shaped fixtures */
/**
 * Fixtures for the voice_design service module (services/voice-design):
 * a voice_design body, its price row, a fake transaction client with the
 * module's statements answered, and an app built on the submit-job fake pool.
 */
import { vi } from "vitest";
import { configure as serverlessExpress } from "@codegenie/serverless-express";
import { createApp } from "../../../src/app.js";
import { createFakePool, type FakePool, type QueryCall } from "./fake-pool.js";
import { apiEvent, lambdaContext, parseResponse } from "./apigw.js";
import {
  CLAIMS,
  JOB,
  KEY,
  ORG,
  P1,
  RULE,
  S,
  USER,
  seededPool,
} from "./submit-job.helpers.js";

export { JOB, KEY, ORG, P1, RULE, USER };
export const IDENTITY = { org: ORG, user: USER, key: KEY };
export const MODEL = "gemini-3.8-flash-tts";
export const DESCRIPTION = "A warm, calm narrator with a low, steady voice.";

/** A POST estimates body (variants defaults to 2 when omitted). */
export const vdBody = (change: Record<string, unknown> = {}) => ({
  service: "voice_design",
  project_id: P1,
  name: "Warm narrator",
  description: DESCRIPTION,
  gender: "female",
  language_code: "en-US",
  variants: 2,
  ...change,
});
/** A POST jobs body: 2 variants at 1200 credits. */
export const vdJob = (change: Record<string, unknown> = {}) =>
  vdBody({ max_authorized_credits: "2400", ...change });

export const POLICY = { max_items: 3, voice_provider_slots: 200 };
export const VD_PRICE = {
  id: RULE,
  provider: "gemini",
  model: MODEL,
  version: 1,
  credits_per_unit: "1200",
  estimation_policy: POLICY,
};

export const vd = {
  replay: (c: QueryCall) => /idempotency_key=\$3/.test(c.text),
  project: (c: QueryCall) => /FROM projects/.test(c.text),
  room: (c: QueryCall) => /status='RECONCILING'/.test(c.text),
  pricing: (c: QueryCall) => /FROM pricing_rules/.test(c.text),
  provider: (c: QueryCall) =>
    /lock_generation_provider|lock_mock_provider/.test(c.text),
  baseVoice: (c: QueryCall) => /find_usable_voice/.test(c.text),
  capacity: (c: QueryCall) => /check_voice_capacity/.test(c.text),
  insert: (c: QueryCall) => /INSERT INTO jobs/.test(c.text),
  reserve: (c: QueryCall) => /reserve_job_credits/.test(c.text),
};

export type VdDefaults = {
  replay?: any[];
  project?: any[];
  room?: { active: boolean; reconciling: number };
  pricing?: any[];
  provider?: boolean;
  baseVoice?: object | null;
  capacity?: string | null;
  insert?: any[] | Error;
  reserved?: boolean;
};

/** A fake client answering every statement of a voice_design admission. */
export function vdClient(d: VdDefaults = {}): FakePool {
  return createFakePool()
    .respond(vd.replay, d.replay ?? [])
    .respond(vd.project, d.project ?? [{ status: "ACTIVE" }])
    .respond(vd.room, [d.room ?? { active: false, reconciling: 0 }])
    .respond(vd.pricing, d.pricing ?? [VD_PRICE])
    .respond(vd.provider, [{ enabled: d.provider ?? true }])
    .respond(vd.baseVoice, [
      {
        voice:
          d.baseVoice === undefined
            ? { voice_id: "v", scope: "ORG" }
            : d.baseVoice,
      },
    ])
    .respond(vd.capacity, [
      { refusal: d.capacity === undefined ? null : d.capacity },
    ])
    .respond(vd.insert, d.insert ?? [{ job_id: JOB }])
    .respond(vd.reserve, [{ reserved: d.reserved ?? true }]);
}

/** The submit-job fake pool plus the voice_design statements (gemini provider). */
export function vdPool(d: VdDefaults = {}): FakePool {
  const fake = seededPool({ pricing: d.pricing ?? [VD_PRICE] });
  fake
    .respond(vd.provider, [{ enabled: d.provider ?? true }])
    .respond(vd.baseVoice, [
      { voice: d.baseVoice === undefined ? { voice_id: "v" } : d.baseVoice },
    ])
    .respond(vd.capacity, [
      { refusal: d.capacity === undefined ? null : d.capacity },
    ]);
  if (d.room) fake.respond(vd.room, [d.room]);
  if (d.replay) fake.respond(vd.replay, d.replay);
  return fake;
}

/** The real app over a fake pool; `post` calls any org route. */
export function vdRoute(
  fake: FakePool = vdPool(),
  extra: {
    dispatch?: (...args: any[]) => Promise<void>;
    serviceEnabled?: (service: string) => Promise<boolean>;
  } = {},
) {
  const dispatch = vi.fn(extra.dispatch ?? (async () => {}));
  const app = createApp(() => {}, {
    database: async () => fake.pool as any,
    issuer: CLAIMS.iss,
    clientId: CLAIMS.client_id,
    scope: CLAIMS.scope,
    currentClaims: () => CLAIMS,
    admission: async () => S(),
    dispatch,
    serviceEnabled: extra.serviceEnabled,
  });
  const proxy = serverlessExpress({ app, respondWithErrors: false });
  const post = async (
    route: "estimates" | "jobs",
    body: unknown,
    headers: Record<string, string> = { "Idempotency-Key": KEY },
  ) =>
    parseResponse(
      await (proxy as any)(
        apiEvent({
          method: "POST",
          path: `/v1/orgs/${ORG}/${route}`,
          headers,
          body,
          claims: CLAIMS,
        }),
        lambdaContext,
      ),
    );
  return { fake, post, dispatch };
}
