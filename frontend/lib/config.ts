// Build-time settings from NEXT_PUBLIC_* env variables (see .env.example). None of these is secret.
// Next.js only inlines process.env.NEXT_PUBLIC_X when it is written out in full, so each one is read by name.

export type AuthMode = "mock" | "local" | "cognito";

const mode = process.env.NEXT_PUBLIC_AUTH_MODE;

// mock    = no network: a built-in fake API with seeded users (UI work without a backend)
// local   = the real backend from `scripts/local up`, signed in with the local gateway's test token
// cognito = the real backend behind API Gateway, Cognito hosted sign-in
export const AUTH_MODE: AuthMode =
  mode === "local" || mode === "cognito" ? mode : "mock";
export const MOCK = AUTH_MODE === "mock";
export const LOCAL = AUTH_MODE === "local";
export const READ_ONLY = AUTH_MODE === "cognito";

export const DEV_TTS_MODEL = "gemini-3.8-flash-tts";
export const DEV_TTS_VOICE = "Kore";

export function devTtsPreview() {
  return (
    hostedDialogue() ||
    (READ_ONLY &&
      process.env.NEXT_PUBLIC_DEV_TTS_PREVIEW === "true" &&
      typeof location !== "undefined" &&
      location.protocol === "http:" &&
      location.hostname === "localhost")
  );
}

// Base URL of the API, without a trailing slash. Empty in local mode: the Next.js server forwards /v1, /local
// and /health to the local gateway (next.config.ts), so the browser makes same-origin calls.
export const API_URL = String(process.env.NEXT_PUBLIC_API_URL || "").replace(
  /\/+$/,
  "",
);

export const COGNITO = {
  region: process.env.NEXT_PUBLIC_AWS_REGION || "",
  userPoolId: process.env.NEXT_PUBLIC_COGNITO_USER_POOL_ID || "",
  clientId: process.env.NEXT_PUBLIC_COGNITO_CLIENT_ID || "",
  domain: String(process.env.NEXT_PUBLIC_COGNITO_DOMAIN || "")
    .replace(/^https?:\/\//, "")
    .replace(/\/+$/, ""),
};

// The preview uses the Sydney dev API and an explicitly registered origin.
function sydneyDevPreview() {
  return (
    READ_ONLY &&
    typeof location !== "undefined" &&
    (location.origin === "http://localhost:3000" ||
      (location.protocol === "https:" &&
        location.origin === process.env.NEXT_PUBLIC_DEV_PREVIEW_ORIGIN)) &&
    API_URL === "https://80n3ucnmg9.execute-api.ap-southeast-2.amazonaws.com"
  );
}

export function devDialoguePreview() {
  return (
    process.env.NEXT_PUBLIC_DEV_DIALOGUE_PREVIEW === "true" &&
    sydneyDevPreview()
  );
}

function productionWorkspace() {
  return (
    READ_ONLY &&
    process.env.NEXT_PUBLIC_PRODUCTION_WORKSPACE === "true" &&
    typeof location !== "undefined" &&
    location.protocol === "https:" &&
    location.origin === process.env.NEXT_PUBLIC_PRODUCTION_ORIGIN &&
    API_URL.startsWith("https://") &&
    API_URL !== "https://80n3ucnmg9.execute-api.ap-southeast-2.amazonaws.com"
  );
}

export function hostedDialogue() {
  return devDialoguePreview() || productionWorkspace();
}

export function canEditLibrary() {
  return (
    !READ_ONLY ||
    productionWorkspace() ||
    (process.env.NEXT_PUBLIC_DEV_LIBRARY_PREVIEW === "true" &&
      sydneyDevPreview())
  );
}

export function canExportMp3() {
  return (
    !READ_ONLY ||
    productionWorkspace() ||
    (process.env.NEXT_PUBLIC_DEV_MP3_PREVIEW === "true" && sydneyDevPreview())
  );
}

// ?status= on the jobs list (backend 0024): the org's active-job count, and picking up a running job after a reload.
export function canFilterJobsByStatus() {
  return SUPPORTS.jobStatusFilter || !READ_ONLY || productionWorkspace();
}

// What the real backend supports today (docs/openapi.yaml). The mock supports everything, so the UI can still be
// designed against the full feature set. A feature whose flag is false is shown faded and cannot be used; nothing
// is filled in by the frontend. When the backend adds the route, set its flag to true.
// Local mode serves the catalog and voice list from lib/gemini-tts.ts and sends dialogue as schema_version 2.
export const SUPPORTS = {
  catalog: MOCK || LOCAL, // GET /v1/catalog: models, prices and limits. Without it there is no model to generate with.
  voiceLibrary: MOCK || LOCAL, // GET /v1/catalog/voices
  dialogue: MOCK || LOCAL, // more than one block or speaker per take (TTS input is one text, one voice, one style)
  jobDetails: MOCK, // script summary, voices and input on jobs and clips; Reuse needs the input
  jobStatusFilter: MOCK, // ?status= on the jobs list in every mode: see canFilterJobsByStatus()
  jobAsset: MOCK, // asset_id on a finished job, to play the new take straight away
  creditHistory: MOCK, // GET .../credits/ledger
  clipSearch: MOCK, // ?q= on the assets list
  moveClips: MOCK, // PATCH .../assets/:id with project_id
  clipCounts: MOCK, // asset_count per project and unfiled_count
};

export const canUseVoiceLibrary = () =>
  SUPPORTS.voiceLibrary || hostedDialogue();
