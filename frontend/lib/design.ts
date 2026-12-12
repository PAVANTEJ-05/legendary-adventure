// Voice design rules for the UI (docs/plans/phase-6-voice-design.md): limits and price from the catalog, form
// checks, the estimate line, one slot per requested variant, the pick confirmation and its state, and the time
// left on candidates and on voices that are about to expire.
// Pure module with no imports, so `pnpm test` can load it directly.

/** A voice as GET /v1/orgs/:orgId/voices returns it (shared API contract). */
export type ServerVoice = {
  id: string;
  voice_id: string;
  scope: "org" | "global";
  status: "candidate" | "active" | "trashed" | "purge_pending";
  name: string;
  description: string | null;
  gender: string | null;
  language_code: string | null;
  base_voice: string | null;
  job_id: string | null;
  ordinal: number | null;
  created_at: string;
  picked_at: string | null;
  candidate_until: string | null;
  last_used_at: string | null;
  expires_at: string | null;
  expiry_notified_at: string | null;
  keepalive_requested_at: string | null;
  purge_after: string | null;
  has_preview: boolean;
};

export type DesignLimits = {
  /** Credits per created voice, an integer string ("1200"). */
  creditsPerUnit: string;
  maxVariants: number;
  name: { min: number; max: number };
  description: { min: number; max: number };
  orgVoiceCap: number | null;
};

export const DEFAULT_VARIANTS = 2;
export const TRASH_DAYS = 15;

const count = (value: unknown, fallback: number) => {
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
};

/**
 * The limits of the catalog's voice design model, or null when there is none (the page is then unavailable).
 * The price and every limit come from the catalog. A limit it leaves out is treated as the strictest sensible
 * value (one variant, a 1-character name) rather than a guess at the server's number.
 */
export function designLimits(model: any): DesignLimits | null {
  if (!model || !/^\d+$/.test(String(model.credits_per_unit ?? "")))
    return null;
  const l = model.limits || {};
  const range = (r: any, min: number, max: number) => ({
    min: count(r?.min, min),
    max: count(r?.max, max),
  });
  return {
    creditsPerUnit: String(model.credits_per_unit),
    maxVariants: Math.max(1, count(l.max_variants, 1)),
    name: range(l.name, 1, 60),
    description: range(l.description, 1, 1000),
    orgVoiceCap: l.org_voice_cap == null ? null : count(l.org_voice_cap, 0),
  };
}

/** The variant counts to offer: 1..max. */
export const variantChoices = (limits: DesignLimits) =>
  Array.from({ length: limits.maxVariants }, (_, i) => i + 1);

export const defaultVariants = (limits: DesignLimits) =>
  Math.min(DEFAULT_VARIANTS, limits.maxVariants);

/** Characters as the server counts them: code points of the trimmed text. */
export const textLength = (text: string) => [...String(text).trim()].length;

export type DesignForm = {
  name: string;
  description: string;
  gender: string;
  language_code: string;
  base_voice: string | null;
  variants: number;
};

export type DesignProblem = {
  field: "name" | "description" | "language" | "variants";
  message: string;
};

const n = (value: number) => value.toLocaleString();

/** The first thing wrong with the form, or null when it can be sent. */
export function designProblem(
  form: DesignForm,
  limits: DesignLimits,
): DesignProblem | null {
  const name = textLength(form.name);
  if (name < Math.max(1, limits.name.min))
    return { field: "name", message: "Give the voice a name." };
  if (name > limits.name.max)
    return {
      field: "name",
      message: `Keep the name to ${n(limits.name.max)} characters or fewer (now ${n(name)}).`,
    };
  const desc = textLength(form.description);
  if (desc < limits.description.min)
    return {
      field: "description",
      message: `Describe the voice in at least ${n(limits.description.min)} characters (now ${n(desc)}).`,
    };
  if (desc > limits.description.max)
    return {
      field: "description",
      message: `Keep the description to ${n(limits.description.max)} characters or fewer (now ${n(desc)}).`,
    };
  if (!form.language_code)
    return { field: "language", message: "Choose a language." };
  if (
    !Number.isInteger(form.variants) ||
    form.variants < 1 ||
    form.variants > limits.maxVariants
  )
    return {
      field: "variants",
      message:
        limits.maxVariants === 1
          ? "Choose 1 variant."
          : `Choose 1 to ${limits.maxVariants} variants.`,
    };
  return null;
}

/** The estimate and job body for POST estimates and POST jobs (without max_authorized_credits). */
export function designRequest(form: DesignForm) {
  return {
    service: "voice_design" as const,
    name: form.name.trim(),
    description: form.description.trim(),
    ...(form.gender ? { gender: form.gender } : {}),
    language_code: form.language_code,
    ...(form.base_voice ? { base_voice: form.base_voice } : {}),
    variants: form.variants,
  };
}

/** perUnit × count, exact for any integer string. */
export function multiplyCredits(perUnit: string, times: number): string {
  return (BigInt(perUnit) * BigInt(times)).toString();
}

const credits = (value: string) => BigInt(value).toLocaleString();

/** "1,200 credits × 2 = 2,400 credits". */
export function estimateLine(perUnit: string, variants: number): string {
  return `${credits(perUnit)} credits × ${variants} = ${credits(multiplyCredits(perUnit, variants))} credits`;
}

/** How long a design takes, shown before starting and while it runs. */
export const DESIGN_WAIT_HINT = "Ready in about 30–60 seconds.";
export const DESIGN_WAIT_NOTE = "This usually takes 30–60 seconds.";

// ---------------------------------------------------------------------------
// Results: one slot per requested variant

export const TERMINAL = ["COMPLETED", "FAILED"];

export type VariantSlot = {
  ordinal: number;
  voice: ServerVoice | null;
  /** ready: waiting for a pick; kept: picked (or kept after 7 days); deleted: another variant was kept;
   *  failed: not created and not charged; pending: the job is still running. */
  state: "ready" | "kept" | "deleted" | "failed" | "pending";
};

/** How many variants a design job asked for: the job's own count when the API returns it, else the count saved in
 *  this browser when the job was started. */
export function requestedVariants(
  job: { variants?: unknown } | null | undefined,
  saved: { variants?: unknown } | null | undefined,
): number {
  const own = Number(job?.variants);
  if (Number.isInteger(own) && own >= 1) return own;
  return Number(saved?.variants) || 0;
}

/** Variants 1..requested with the job's voices placed by ordinal. Ordinals are 1-based; if any voice has
 *  ordinal 0 the list came from an older 0-based API and every ordinal is shifted up by one, so no variant is
 *  hidden. */
export function variantSlots(
  requested: number,
  voices: ServerVoice[],
  jobStatus: string,
): VariantSlot[] {
  const raw = voices.map((v) => Number(v.ordinal));
  const shift = raw.some((o) => o === 0) ? 1 : 0;
  const placed = voices.map((voice, i) => ({
    voice,
    ordinal: Number.isInteger(raw[i]) ? raw[i] + shift : NaN,
  }));
  const total = Math.max(
    requested || 0,
    ...placed.map((p) => (p.ordinal > 0 ? p.ordinal : 0)),
  );
  const done = TERMINAL.includes(jobStatus);
  return Array.from({ length: total }, (_, i) => {
    const ordinal = i + 1;
    const voice = placed.find((p) => p.ordinal === ordinal)?.voice || null;
    if (!voice) return { ordinal, voice, state: done ? "failed" : "pending" };
    const state =
      voice.status === "candidate"
        ? "ready"
        : voice.status === "active"
          ? "kept"
          : "deleted";
    return { ordinal, voice, state };
  });
}

/** One line on what the job made and what it cost. */
export function outcomeText({
  requested,
  created,
  perUnit,
  charged,
}: {
  requested: number;
  created: number;
  perUnit: string;
  charged?: string | null;
}): string {
  if (!created) return "No variant was created. You were not charged.";
  const paid = credits(
    charged != null && /^\d+$/.test(String(charged))
      ? String(charged)
      : multiplyCredits(perUnit, created),
  );
  if (created >= requested)
    return `${created === 1 ? "Your variant is" : `All ${created} variants are`} ready. Charged ${paid} credits.`;
  const failed = requested - created;
  return `${created} of ${requested} variants were created. Charged ${paid} credits; the ${failed === 1 ? "failed one costs" : `${failed} failed ones cost`} nothing.`;
}

// ---------------------------------------------------------------------------
// Picking a variant

/** What the confirmation says before POST voices/:id/pick. */
export function pickPlan(chosen: ServerVoice, candidates: ServerVoice[]) {
  const others = candidates
    .filter(
      (v) =>
        v.id !== chosen.id &&
        v.job_id === chosen.job_id &&
        v.status === "candidate",
    )
    .sort((a, b) => (a.ordinal ?? 0) - (b.ordinal ?? 0));
  const label = `Variant ${chosen.ordinal ?? 1}`;
  if (!others.length)
    return {
      others,
      title: `Keep "${chosen.name}"?`,
      text: "This variant becomes a voice you can use in Speak.",
      list: [] as string[],
      ok: "Keep this voice",
    };
  const one = others.length === 1;
  return {
    others,
    title: `Keep ${label} of "${chosen.name}"?`,
    text: `${one ? "The other variant is" : `The other ${others.length} variants are`} deleted permanently as soon as you confirm. ${one ? "It does not go to Trash and cannot be restored." : "They do not go to Trash and cannot be restored."}`,
    list: others.map((v) => `Variant ${v.ordinal ?? "?"}: deleted permanently`),
    ok: one
      ? "Keep and delete the other"
      : `Keep and delete ${others.length} others`,
  };
}

export type PickState =
  | { phase: "idle" }
  | { phase: "confirming"; voiceId: string }
  | { phase: "picking"; voiceId: string }
  | { phase: "picked"; keptId: string; deletedIds: string[] }
  | { phase: "error"; voiceId: string; message: string };

export type PickAction =
  | { type: "ask"; voiceId: string }
  | { type: "cancel" }
  | { type: "confirm" }
  | { type: "done"; keptId: string; deletedIds: string[] }
  | { type: "fail"; message: string };

/** The pick flow: ask -> confirm (or cancel) -> done (or fail). Anything out of order is ignored, so a
 *  second click while a pick is running does nothing. */
export function pickReducer(state: PickState, action: PickAction): PickState {
  switch (action.type) {
    case "ask":
      return state.phase === "idle" || state.phase === "error"
        ? { phase: "confirming", voiceId: action.voiceId }
        : state;
    case "cancel":
      return state.phase === "confirming" ? { phase: "idle" } : state;
    case "confirm":
      return state.phase === "confirming"
        ? { phase: "picking", voiceId: state.voiceId }
        : state;
    case "done":
      return state.phase === "picking"
        ? {
            phase: "picked",
            keptId: action.keptId,
            deletedIds: action.deletedIds,
          }
        : state;
    case "fail":
      return state.phase === "picking"
        ? { phase: "error", voiceId: state.voiceId, message: action.message }
        : state;
  }
}

// ---------------------------------------------------------------------------
// Time left: candidates (7 days to pick) and expiring voices (the keep-alive countdown)

const MINUTE = 60e3;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Time until `until`: "23 days", "1 day 5 h", "5 h 12 min", "12 min", or "less than a minute". */
export function timeLeft(
  until: string | null | undefined,
  now = Date.now(),
): { ms: number; expired: boolean; text: string } {
  const end = Date.parse(String(until ?? ""));
  if (!Number.isFinite(end)) return { ms: NaN, expired: false, text: "" };
  const ms = end - now;
  if (ms <= 0) return { ms, expired: true, text: "no time" };
  const days = Math.floor(ms / DAY);
  const hours = Math.floor((ms % DAY) / HOUR);
  const minutes = Math.floor((ms % HOUR) / MINUTE);
  let text: string;
  if (days >= 2) text = `${days} days`;
  else if (days === 1) text = hours ? `1 day ${hours} h` : "1 day";
  else if (hours) text = minutes ? `${hours} h ${minutes} min` : `${hours} h`;
  else text = minutes ? `${minutes} min` : "less than a minute";
  return { ms, expired: false, text };
}

/** "Choose within 6 days. After that, Variant 1 is kept automatically and the others are deleted." */
export function candidateNote(
  candidates: ServerVoice[],
  now = Date.now(),
): string | null {
  const open = candidates.filter(
    (v) => v.status === "candidate" && v.candidate_until,
  );
  if (!open.length) return null;
  const until = open
    .map((v) => v.candidate_until as string)
    .sort((a, b) => Date.parse(a) - Date.parse(b))[0];
  const lowest = Math.min(...open.map((v) => v.ordinal ?? 1));
  const left = timeLeft(until, now);
  if (left.expired)
    return `The choice is closing. Variant ${lowest} will be kept automatically and the others deleted.`;
  if (open.length === 1)
    return `Keep it within ${left.text}. After that it is kept automatically.`;
  return `Choose within ${left.text}. After that, Variant ${lowest} is kept automatically and the others are deleted.`;
}

/** True when the server has asked whether to keep this voice and nobody has answered yet. */
export function needsKeepDecision(v: ServerVoice): boolean {
  if (v.status !== "active" || !v.expiry_notified_at) return false;
  if (!v.keepalive_requested_at) return true;
  return (
    Date.parse(v.keepalive_requested_at) < Date.parse(v.expiry_notified_at)
  );
}

/** The expiry countdown for a voice that needs a decision. */
export function expiryNote(v: ServerVoice, now = Date.now()) {
  const left = timeLeft(v.expires_at, now);
  return {
    expired: left.expired,
    urgent: !left.expired && left.ms < 7 * DAY,
    text: left.expired
      ? "This voice has expired."
      : left.text
        ? `Expires in ${left.text} unless you keep it.`
        : "Expires soon unless you keep it.",
  };
}

/** Org voices can be changed by any member; Studio (global) voices only by an admin. */
export const canEditVoice = (v: ServerVoice, isAdmin: boolean | null) =>
  v.scope === "org" || isAdmin === true;

/** "12 of 50 voices". */
export const quotaLine = (used: number, cap: number) =>
  `${used.toLocaleString()} of ${cap.toLocaleString()} voices`;

/** True when designing `adding` more variants would go over the org's cap. */
export const overQuota = (used: number, cap: number | null, adding: number) =>
  cap != null && used + adding > cap;
