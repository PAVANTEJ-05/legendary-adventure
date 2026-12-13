// Sound effects and Music rules for the UI (docs/plans/phase-8-sfx-music.md, API contract): the page copy, the
// prompt limits and price from the catalog, the request body, the estimate line and the job's clip. Also the
// rules for starting any generation that every page shares (a balance at or below zero, short of the price, or
// 3 jobs active in the org) and the extra-length charge notes.
// Pure module with no imports, so `pnpm test` can load it directly.

export type AudioKind = "sfx" | "music";

export type AudioPage = {
  /** The route (/sfx, /music) and the element ids. */
  kind: AudioKind;
  /** The backend's service name: music is "bgm". */
  service: "sfx" | "bgm";
  title: string;
  /** The clip's title in the library. */
  clip: string;
  /** Where the clip is cut, when the catalog does not say. */
  seconds: number;
  /** The lengths (whole seconds) that can be asked for, when the catalog does not say. */
  duration: { min: number; max: number };
  /** "Sound effects are …" / "Music is …". */
  plural: boolean;
};

export const AUDIO_PAGES: Record<AudioKind, AudioPage> = {
  sfx: {
    kind: "sfx",
    service: "sfx",
    title: "Sound effects",
    clip: "Sound effect",
    seconds: 30,
    duration: { min: 1, max: 40 },
    plural: true,
  },
  music: {
    kind: "music",
    service: "bgm",
    title: "Music",
    clip: "Music",
    seconds: 45,
    duration: { min: 20, max: 360 },
    plural: false,
  },
};

export type AudioLimits = {
  /** Credits per minute of the clip, an integer string ("2200"). */
  creditsPerUnit: string;
  prompt: { min: number; max: number };
  /** The length held when none is asked for (Auto), in ms. */
  maxOutputMs: number;
  /** The lengths (whole seconds) that can be asked for (duration_seconds). */
  duration: { min: number; max: number };
};

const count = (value: unknown, fallback: number) => {
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
};

/** The limits of the catalog's model for this page, or null when there is none (the page is then unavailable). */
export function audioLimits(
  model: any,
  page: AudioPage = AUDIO_PAGES.sfx,
): AudioLimits | null {
  if (!model || !/^\d+$/.test(String(model.credits_per_unit ?? "")))
    return null;
  const l = model.limits || {};
  return {
    creditsPerUnit: String(model.credits_per_unit),
    prompt: { min: count(l.prompt?.min, 3), max: count(l.prompt?.max, 1000) },
    maxOutputMs: count(l.max_output_ms, page.seconds * 1000),
    duration: durationRange(l.duration_seconds, page),
  };
}

/** The catalog's duration_seconds { min, max } when it is a usable range, else the page's. */
function durationRange(
  value: any,
  page: AudioPage,
): { min: number; max: number } {
  const min = Number(value?.min);
  const max = Number(value?.max);
  return Number.isInteger(min) &&
    Number.isInteger(max) &&
    min >= 1 &&
    max >= min
    ? { min, max }
    : { ...page.duration };
}

/** A whole number of seconds within the range (the slider's value). */
export const clampDuration = (
  seconds: number,
  range: { min: number; max: number },
) =>
  Math.min(
    range.max,
    Math.max(range.min, Math.round(Number(seconds) || range.min)),
  );

/** A clip length: "5 s" up to a minute, "m:ss" above ("1:30", "6:00"). */
export function lengthText(seconds: number): string {
  const s = Math.round(seconds);
  if (s <= 60) return `${s} s`;
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** Characters as the server counts them: code points of the trimmed text. */
export const promptLength = (text: string) => [...String(text).trim()].length;

const n = (value: number) => value.toLocaleString();

/** What is wrong with the prompt, or null when it can be sent. */
export function promptProblem(
  prompt: string,
  limits: AudioLimits,
): string | null {
  const len = promptLength(prompt);
  if (!len) return "Describe what you want to hear.";
  if (len < limits.prompt.min)
    return `Describe it in at least ${n(limits.prompt.min)} characters (now ${n(len)}).`;
  if (len > limits.prompt.max)
    return `Keep it to ${n(limits.prompt.max)} characters or fewer (now ${n(len)}).`;
  return null;
}

/**
 * The estimate and job body for POST estimates and POST jobs (without max_authorized_credits). `durationSeconds`
 * is the length asked for; null or left out is Auto, and then no duration_seconds is sent.
 */
export function audioRequest(
  service: AudioPage["service"],
  prompt: string,
  projectId: string | null,
  durationSeconds: number | null = null,
) {
  return {
    service,
    prompt: prompt.trim(),
    ...(projectId ? { project_id: projectId } : {}),
    ...(durationSeconds != null ? { duration_seconds: durationSeconds } : {}),
  };
}

/** An integer credit amount ("1100", "-200", 1100) as a bigint, or null when it is not one. */
const toCredits = (value: unknown): bigint | null => {
  if (typeof value === "bigint") return value;
  if (typeof value === "number")
    return Number.isInteger(value) ? BigInt(value) : null;
  const s = String(value ?? "").trim();
  return /^-?\d+$/.test(s) ? BigInt(s) : null;
};
/** Credits with thousands separators; a negative amount keeps its sign ("-2,100"). */
const credits = (value: unknown) => {
  const c = toCredits(value);
  return c == null ? String(value ?? "") : c.toLocaleString();
};
const secs = (ms: number) => lengthText(ms / 1000);

/** The estimate the page reads: the hold, the most a job can cost and the price per minute. */
export type AudioEstimate = {
  /** The hold reserved at the start: the price of max_output_ms. */
  estimated_credits?: unknown;
  /** The most a job can ever cost (the provider's longest clip); sent as max_authorized_credits. */
  maximum_credits?: unknown;
  credits_per_minute?: unknown;
  /** The held length, in ms. */
  max_output_ms?: unknown;
  /** The longest clip the provider can return, in ms. */
  provider_max_output_ms?: unknown;
};

/**
 * "Reserves 1,100 credits for 30 s. Longer clips are charged 2,200 credits/min, up to 13,200." From the server's
 * estimate when there is one, else the catalog's price alone (the frontend does no price maths). With a length
 * asked for (`durationSeconds`) the held length says what it is made of: "for 15 s (10 s plus a 5 s margin)".
 */
export function audioEstimateLine(
  limits: AudioLimits,
  est?: AudioEstimate | null,
  durationSeconds: number | null = null,
): string {
  const perMin = credits(est?.credits_per_minute ?? limits.creditsPerUnit);
  if (est?.estimated_credits == null)
    return `Charged ${perMin} credits/min of the clip.`;
  const ms = count(est.max_output_ms, limits.maxOutputMs);
  const upTo =
    est.maximum_credits != null
      ? `, up to ${credits(est.maximum_credits)}`
      : "";
  const margin =
    durationSeconds != null ? Math.round(ms / 1000) - durationSeconds : 0;
  const held =
    margin > 0
      ? `${secs(ms)} (${lengthText(durationSeconds!)} plus a ${lengthText(margin)} margin)`
      : secs(ms);
  return `Reserves ${credits(est.estimated_credits)} credits for ${held}. Longer clips are charged ${perMin} credits/min${upTo}.`;
}

/** True when the balance cannot cover the hold (estimated_credits). Unknown balance or hold: not short. */
export function shortOfCredits(available: unknown, hold: unknown): boolean {
  const a = toCredits(available);
  const h = toCredits(hold);
  if (a == null || h == null || h < BigInt(0)) return false;
  return a < h;
}

/** "Not enough credits. This needs 1,100 to start, you have -200." */
export const shortText = (hold: unknown, available: unknown) =>
  `Not enough credits. This needs ${credits(hold)} to start, you have ${credits(available)}.`;

const overageSentence = (holdMs: number, extra: bigint) =>
  `This clip came out longer than the ${secs(holdMs)} reserved, so ${credits(extra)} more credits were charged.`;

/** A positive whole number of ms, else null. */
const heldMs = (value: unknown): number | null => {
  const n = Number(value);
  return value != null && value !== "" && Number.isInteger(n) && n > 0
    ? n
    : null;
};

/**
 * The length an sfx or bgm job (or its clip) reserved: its own held_output_ms when the API sends it, else
 * `fallbackMs` (the catalog's current hold), else the service's default (30 s / 45 s).
 */
export function holdMsOf(
  item: { service?: unknown; held_output_ms?: unknown },
  fallbackMs?: number | null,
): number {
  return (
    heldMs(item.held_output_ms) ??
    heldMs(fallbackMs) ??
    (item.service === "bgm" ? AUDIO_PAGES.music : AUDIO_PAGES.sfx).seconds *
      1000
  );
}

/**
 * For a finished sfx or bgm job charged more than its hold: "This clip came out longer than the 30 s reserved,
 * so 550 more credits were charged." Null otherwise (a smaller charge is told as before). `holdMs` is the
 * catalog's hold, used only when the job has no held_output_ms of its own.
 */
export function overageText(
  job: {
    service?: unknown;
    reserved_credits?: unknown;
    charged_credits?: unknown;
    held_output_ms?: unknown;
  },
  holdMs?: number | null,
): string | null {
  const reserved = toCredits(job.reserved_credits);
  const charged = toCredits(job.charged_credits);
  if (reserved == null || charged == null || charged <= reserved) return null;
  return overageSentence(holdMsOf(job, holdMs), charged - reserved);
}

/**
 * For an sfx or bgm clip in the library charged extra for its length (overage_credits): the same sentence, with
 * the length its job reserved (held_output_ms). Null for other clips and for clips charged no extra.
 */
export function clipOverageText(
  clip: {
    service?: unknown;
    overage_credits?: unknown;
    held_output_ms?: unknown;
  },
  holdMs?: number | null,
): string | null {
  if (!AUDIO_SERVICES.includes(String(clip.service))) return null;
  const extra = toCredits(clip.overage_credits);
  if (extra == null || extra <= BigInt(0)) return null;
  return overageSentence(holdMsOf(clip, holdMs), extra);
}

/** True when the balance is below zero (an extra charge the org could not cover). */
export function balanceNegative(available: unknown): boolean {
  const a = toCredits(available);
  return a != null && a < BigInt(0);
}

const SERVICE_CLIPS: Record<string, string> = {
  sfx: AUDIO_PAGES.sfx.clip,
  bgm: AUDIO_PAGES.music.clip,
};
const AUDIO_SERVICES = Object.keys(SERVICE_CLIPS);

/**
 * What the Credits settings tab says about extra-length charges and a balance below zero, one sentence per
 * item; empty when there is nothing to say. The credit pill's card does not show these: they are notifications
 * (lib/notifications.ts). `balance` is GET /credits/balance: { available, reserved,
 * last_overage: null | { job_id, service, credits, created_at } }.
 */
export function balanceNotes(
  balance: { available?: unknown; last_overage?: any } | null | undefined,
): string[] {
  if (!balance) return [];
  const notes: string[] = [];
  const o = balance.last_overage;
  if (o && toCredits(o.credits) != null) {
    const clip = SERVICE_CLIPS[o.service] ?? "Sound effect or Music";
    notes.push(
      `A ${clip} clip came out longer than reserved, so ${credits(o.credits)} more credits were charged.`,
    );
  }
  if (balanceNegative(balance.available))
    notes.push("Your balance is below zero; top up to keep generating.");
  return notes;
}

/**
 * The one hint line under Available and Reserved in the credit pill's card. Extra-length charges and a balance
 * below zero are not told here: they are notifications (lib/notifications.ts).
 */
export function creditsCardNote(
  balance: { available?: unknown; reserved?: unknown } | null | undefined,
): string {
  const held = toCredits(balance?.reserved);
  const holding = held != null && held > BigInt(0);
  if (balance && toCredits(balance.available) === BigInt(0) && !holding)
    return NO_CREDITS;
  return holding
    ? "Held while a generation runs. You are charged for the audio made, and the rest comes back."
    : "Credits are held here while a generation runs.";
}

export const AUDIO_PAUSED =
  "Sound effects and Music are temporarily unavailable. Try again in 15 minutes or contact your admin.";

/** 503 PROVIDER_UNAVAILABLE for sfx or bgm: the backend's message when it sent one, else AUDIO_PAUSED. */
export function audioPausedText(err: { message?: unknown } | null | undefined) {
  const message = String(err?.message ?? "").trim();
  return message && !/^Request failed with status \d+\.?$/.test(message)
    ? message
    : AUDIO_PAUSED;
}

/** The job's clip: its asset_id when the API returns one, else the asset in the list made by this job. */
export function jobClip(
  job: { id: string; asset_id?: string | null },
  items: { id: string; job_id: string | null }[],
): string | null {
  if (job.asset_id) return job.asset_id;
  return items.find((a) => a.job_id === job.id)?.id ?? null;
}

/**
 * Why a failed job failed, when it is something only Sound effects and Music say: an sfx or bgm job that failed
 * because OpenRouter was paused (safe_error_code PROVIDER_UNAVAILABLE, error_code in the UI's shape) gets
 * AUDIO_PAUSED. Null otherwise: the caller shows its usual failure.
 */
export function audioFailureText(job: {
  service?: unknown;
  status?: unknown;
  error_code?: unknown;
}): string | null {
  return AUDIO_SERVICES.includes(String(job.service)) &&
    job.error_code === "PROVIDER_UNAVAILABLE"
    ? AUDIO_PAUSED
    : null;
}

// ---------------------------------------------------------------------------
// Starting a generation: the rules every generation page (Speak and dialogue, Voice design, Sound effects, Music)
// shares, so each page blocks Generate, and says why, the same way.

export const NO_CREDITS =
  "You have no credits yet. Ask your administrator to add some.";

/** Jobs ACCEPTED or PROCESSING at once, per organization, across every service. */
export const ACTIVE_JOB_LIMIT = 3;
export const ACTIVE_LIMIT_TEXT =
  "You can run up to 3 generations at a time. Wait for one to finish, then try again.";

const ACTIVE_STATUSES = ["ACCEPTED", "PROCESSING"];

/** How many of these jobs are active (ACCEPTED or PROCESSING). */
export const countActive = (jobs: { status?: unknown }[] | null | undefined) =>
  (jobs || []).filter((j) => ACTIVE_STATUSES.includes(String(j?.status)))
    .length;

/** The jobs a page follows: only those of its own services (Speak: tts; Music: bgm). */
export const jobsOf = <T extends { service?: unknown }>(
  jobs: T[] | null | undefined,
  services: readonly string[],
): T[] => (jobs || []).filter((j) => services.includes(String(j?.service)));

/** 409 ACTIVE_JOB_LIMIT (ACTIVE_JOB_EXISTS in the UI): the backend's message when it sent one, else ours. */
export function activeLimitText(
  err: { message?: unknown } | null | undefined,
): string {
  const message = String(err?.message ?? "").trim();
  return message && !/^Request failed with status \d+\.?$/.test(message)
    ? message
    : ACTIVE_LIMIT_TEXT;
}

type Balance = {
  available?: unknown;
  reserved?: unknown;
  last_overage?: any;
} | null;

/**
 * A balance below zero, said in full: how far below, why (the last extra-length charge, when the balance reports
 * one) and what to do. "Your balance is -550 credits because a Sound effect clip ran longer than reserved and
 * 550 extra credits were charged. Top up or contact your admin to keep generating."
 */
export function negativeBalanceText(balance: Balance | undefined): string {
  const o = balance?.last_overage;
  const extra = o ? toCredits(o.credits) : null;
  const why =
    extra != null
      ? `a ${SERVICE_CLIPS[o.service] ?? "Sound effect or Music"} clip ran longer than reserved and ${credits(extra)} extra credits were charged`
      : "a Sound effect or Music clip ran longer than reserved and was charged extra";
  return `Your balance is ${credits(balance?.available)} credits because ${why}. Top up or contact your admin to keep generating.`;
}

export type GenerationBlock = {
  /** negative: below zero; empty: nothing available; short: less than this job needs; busy: 3 jobs active. */
  reason: "negative" | "empty" | "short" | "busy";
  text: string;
};

/**
 * Why a new generation cannot start, or null when it can. `balance` is GET /credits/balance; `needed` is what
 * the job must have available to start (the hold, or the estimate's maximum where that is reserved), unknown
 * until the price is known; `activeJobs` is how many of the org's jobs are active, unknown (null) when the page
 * cannot tell. An unknown balance, price or count blocks nothing: the server still checks.
 */
export function generationBlock({
  balance,
  needed,
  activeJobs,
}: {
  balance?: Balance;
  needed?: unknown;
  activeJobs?: number | null;
}): GenerationBlock | null {
  const available = toCredits(balance?.available);
  if (available != null && available < BigInt(0))
    return { reason: "negative", text: negativeBalanceText(balance) };
  if (available != null && available === BigInt(0)) {
    const reserved = toCredits(balance?.reserved);
    if (!reserved || reserved <= BigInt(0))
      return { reason: "empty", text: NO_CREDITS };
    const need = toCredits(needed);
    return {
      reason: "empty",
      text:
        need != null && need > BigInt(0)
          ? shortText(need, available)
          : "Not enough credits. You have 0 available; the rest is held by generations that are running.",
    };
  }
  if (shortOfCredits(balance?.available, needed))
    return { reason: "short", text: shortText(needed, balance?.available) };
  if (activeJobs != null && activeJobs >= ACTIVE_JOB_LIMIT)
    return { reason: "busy", text: ACTIVE_LIMIT_TEXT };
  return null;
}

/**
 * What to say when POST jobs is refused for a reason every page shares: ACTIVE_JOB_EXISTS (the 3-job limit) and
 * INSUFFICIENT_CREDITS while the balance (the latest one, or the error's) is below zero. Null for every other
 * error: the page says it its own way.
 */
export function sharedSubmitText(
  err: { code?: unknown; message?: unknown; details?: any } | null | undefined,
  balance?: Balance,
): string | null {
  if (err?.code === "ACTIVE_JOB_EXISTS" || err?.code === "ACTIVE_JOB_LIMIT")
    return activeLimitText(err);
  if (err?.code === "INSUFFICIENT_CREDITS") {
    if (balanceNegative(balance?.available))
      return negativeBalanceText(balance);
    const fromError = err.details?.available;
    if (balanceNegative(fromError))
      return negativeBalanceText({ ...balance, available: fromError });
  }
  return null;
}
