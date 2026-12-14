// Help: the small pure rules behind the Help button (components/tour/HelpMenu.tsx) and the Settings > Help & tours
// tab: page names, how the menu groups the tours, a tour's chapters, how long a tour takes, the Shift+? shortcut,
// and the plain words that explain the credit history and job statuses. Nothing here touches the DOM beyond reading
// an event's target.

import { WELCOME_TOUR, sectionStart, type Tour, type TourState } from "./tour";
import { pageTourId } from "./tour-content";

/** The name of each page as the rail shows it, for "Tour this page". */
export const PAGE_NAMES: Record<string, string> = {
  speak: "Speak",
  design: "Voice design",
  sfx: "Sound effects",
  music: "Music",
  voices: "Voices",
  clips: "Audio clips",
  settings: "Settings",
};

export const pageName = (page: string) => PAGE_NAMES[page] || "this page";

/** The help menu's groups after "On this page", in order, with their tours in order. */
export const TOUR_GROUPS: { id: string; title: string; tours: string[] }[] = [
  { id: "start", title: "Getting started", tours: [WELCOME_TOUR] },
  {
    id: "services",
    title: "Services",
    tours: ["speak", "design", "sfx", "music"],
  },
  { id: "library", title: "Library", tours: ["voices", "clips"] },
  { id: "account", title: "Account", tours: ["settings"] },
];

export type TourGroup = { id: string; title: string; tours: Tour[] };

/**
 * The tours as the help menu lists them: "On this page" first with the tour of the page on screen (when it has
 * one), then the TOUR_GROUPS that have tours, then "Other" for tours no group names. The page's tour is not repeated
 * in its usual group; a group left empty is dropped.
 */
export function tourGroups(
  tours: Tour[],
  page: string,
  tab: string,
): TourGroup[] {
  const byId = new Map(tours.map((t) => [t.id, t]));
  const here = byId.get(pageTourId(page, tab) || "");
  const groups: TourGroup[] = here
    ? [{ id: "page", title: "On this page", tours: [here] }]
    : [];
  const placed = new Set<string>();
  for (const g of TOUR_GROUPS) {
    const list = g.tours
      .filter((id) => !placed.has(id))
      .map((id) => byId.get(id))
      .filter((t): t is Tour => !!t);
    list.forEach((t) => placed.add(t.id));
    const shown = list.filter((t) => t !== here);
    if (shown.length) groups.push({ id: g.id, title: g.title, tours: shown });
  }
  const other = tours.filter((t) => !placed.has(t.id) && t !== here);
  if (other.length) groups.push({ id: "other", title: "Other", tours: other });
  return groups;
}

/** The sprite icon (components/sprite.ts) the rail shows for a tour's page, or null (the welcome tour has a star). */
export const TOUR_ICONS: Record<string, string> = {
  speak: "speak",
  design: "design",
  sfx: "sfx",
  music: "music",
  voices: "voices",
  clips: "clips",
  settings: "settings",
};

export const tourIcon = (tourId: string) => TOUR_ICONS[tourId] || null;

/**
 * A tour's chapters with the step index each starts at, for "Jump to" links. A chapter whose step is not in the
 * tour, or that starts where an earlier one does, is left out. None for a tour without sections.
 */
export function tourChapters(tour: Tour): { title: string; index: number }[] {
  const seen = new Set<number>();
  const out: { title: string; index: number }[] = [];
  for (const s of tour.sections || []) {
    if (!s?.title || !tour.steps.some((step) => step.id === s.step)) continue;
    const index = sectionStart(tour, s.step);
    if (seen.has(index)) continue;
    seen.add(index);
    out.push({ title: s.title, index });
  }
  return out;
}

/** Roughly how long one step takes to read. */
export const SECONDS_PER_STEP = 10;

/** Whole minutes to read a tour, at least one. */
export function tourMinutes(stepCount: number) {
  const steps = Math.max(0, Math.floor(stepCount) || 0);
  return Math.max(1, Math.ceil((steps * SECONDS_PER_STEP) / 60));
}

/** "6 steps · about 2 min" for the tour list. */
export function tourLength(tour: Pick<Tour, "steps">) {
  const n = tour.steps.length;
  return `${n} ${n === 1 ? "step" : "steps"} · about ${tourMinutes(n)} min`;
}

export const tourDone = (state: TourState, tourId: string) =>
  state.seen.includes(tourId);

/** Start for a tour not seen yet, Replay for one finished or skipped. */
export const tourAction = (state: TourState, tourId: string) =>
  tourDone(state, tourId) ? "Replay" : "Start";

type KeyLike = {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  repeat?: boolean;
  defaultPrevented?: boolean;
};

type TargetLike = {
  tagName?: string;
  isContentEditable?: boolean;
  closest?: (selector: string) => unknown;
} | null;

/** True when keys typed here are text, so a shortcut must not fire. */
export function isTypingTarget(target: TargetLike | undefined) {
  if (!target) return false;
  const tag = (target.tagName || "").toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (target.isContentEditable) return true;
  return Boolean(
    target.closest?.('[contenteditable=""],[contenteditable="true"]'),
  );
}

/** Shift+? (the "?" key) opens the help menu, unless the person is typing or holds Ctrl, Cmd or Alt. */
export function isHelpShortcut(e: KeyLike, target: TargetLike | undefined) {
  return (
    e.key === "?" &&
    !e.ctrlKey &&
    !e.metaKey &&
    !e.altKey &&
    !e.repeat &&
    !e.defaultPrevented &&
    !isTypingTarget(target)
  );
}

/** The keys a tour and the help menu answer to, for the Help tab and the menu's tip. */
export const TOUR_KEYS: { keys: string[]; text: string }[] = [
  { keys: ["→"], text: "Next step" },
  { keys: ["←"], text: "Previous step" },
  { keys: ["Esc"], text: "Close the tour" },
  { keys: ["Shift", "?"], text: "Open the help menu" },
];

/** What each credit history entry (lib/credits.ts LEDGER_LABELS) means, in plain words. */
export const LEDGER_HELP: Record<string, string> = {
  GRANT: "Credits added to the workspace, such as a top-up.",
  RESERVE:
    "Held when a generation starts, so it can finish. Held credits are not spent yet.",
  SETTLE: "The part of a hold charged for the audio actually made.",
  RELEASE:
    "Held credits that were not needed, or a failed generation's hold, given back.",
  ADJUST: "A correction by an administrator, up or down, with a reason.",
  OVERAGE:
    "A Sound effect or Music clip came out longer than its hold, so the extra length was charged.",
};

/** What each job status (lib/jobs.ts STATUS_LABELS) means, in plain words. */
export const JOB_STATUS_HELP: Record<string, string> = {
  ACCEPTED: "Waiting to start. Its credits are already held.",
  PROCESSING: "Making the audio now.",
  RECONCILING:
    "Finished, but we are confirming the result. Credits stay held for up to 15 minutes.",
  COMPLETED: "The audio is ready and only what it used was charged.",
  FAILED:
    "Something went wrong. The held credits come back; open the job to see why.",
};
