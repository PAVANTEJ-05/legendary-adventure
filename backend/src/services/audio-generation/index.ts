/**
 * The sfx and bgm service modules (registered in ../registry.ts): one shared
 * core, Seed Audio 1.5 through OpenRouter. The Worker runs their jobs through
 * ./worker.ts.
 */
import type { ServiceModule } from "../registry.js";
import { admitAudio } from "./admit.js";
import {
  audioAdmissionRequest,
  audioRequest,
  type AudioAdmissionRequest,
  type AudioRequest,
  type AudioService,
} from "./contract.js";
import { audioCatalogEntry, estimateAudio } from "./estimate.js";

function audioModule(
  service: AudioService,
): ServiceModule<AudioRequest, AudioAdmissionRequest> {
  return {
    service,
    schemaVersion: 3,
    request: audioRequest(service),
    admissionRequest: audioAdmissionRequest(service),
    estimate: estimateAudio,
    admit: admitAudio,
    catalogEntry: (db) => audioCatalogEntry(db, service),
  };
}

export const sfxModule = audioModule("sfx");
export const bgmModule = audioModule("bgm");

export * from "./contract.js";
export {
  audioBilling,
  creditsForMs,
  quoteAudio,
  readAudioPrice,
} from "./estimate.js";
export { admitAudio, audioDigest } from "./admit.js";
