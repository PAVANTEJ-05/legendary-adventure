/**
 * The voice_design service module (registered in ../registry.ts). The Worker
 * runs its jobs through ./worker.ts and the catalog comes from ./routes.ts.
 */
import type { ServiceModule } from "../registry.js";
import { admitVoiceDesign } from "./admit.js";
import {
  voiceDesignAdmissionRequest,
  voiceDesignRequest,
  voiceDesignService,
  type VoiceDesignAdmissionRequest,
  type VoiceDesignRequest,
} from "./contract.js";
import { estimateVoiceDesign } from "./estimate.js";

export const voiceDesignModule: ServiceModule<
  VoiceDesignRequest,
  VoiceDesignAdmissionRequest
> = {
  service: voiceDesignService,
  schemaVersion: 3,
  request: voiceDesignRequest,
  admissionRequest: voiceDesignAdmissionRequest,
  estimate: estimateVoiceDesign,
  admit: admitVoiceDesign,
};

export * from "./contract.js";
export {
  quoteVoiceDesign,
  readVoiceDesignPrice,
  voiceDesignBilling,
} from "./estimate.js";
export { admitVoiceDesign, voiceDesignDigest } from "./admit.js";
