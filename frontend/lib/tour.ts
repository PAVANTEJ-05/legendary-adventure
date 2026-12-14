// Guided tours: the shared types, the per-user progress kept in localStorage, and the start/stop events.
// The overlay (components/tour/TourOverlay.tsx) draws a tour; the content lives in lib/tour-content.ts.
// Steps point at elements by a data-tour="name" attribute; a step without a target, or whose target is not on
// screen, shows as a centred card. Nothing here talks to the backend.

import { emit } from "./bus";

export type Placement = "auto" | "top" | "bottom" | "left" | "right";

export type TourStep = {
  /** Unique within its tour. */
  id: string;
  /** Go to this route before showing the step, e.g. "/speak" or "/settings/credits". */
  route?: string;
  /** The data-tour name of the element to point at. Missing or not on screen: a centred card. */
  target?: string;
  title: string;
  /** Plain text. A blank line ("\n\n") starts a new paragraph. */
  body: string;
  /** Optional short list shown under the body. */
  bullets?: string[];
  placement?: Placement;
  /**
   * A menu to open for this step: the data-tour name of its trigger. While the step shows, the overlay sets
   * data-tour-open on that element (hover cards show themselves with a [data-tour-open] CSS rule) and, when the
   * trigger is closed (aria-expanded="false", or a <summary> of a closed <details>), opens it. On leaving the step
   * the overlay closes what it opened, unless the next step opens the same menu. Only for menus that just show
   * options; never for anything that starts work or spends credits.
   */
  open?: string;
  /**
   * A small built-in illustration drawn in the step card above the body (components/tour/TourFigure.tsx):
   * "credit-flow"   Available → Reserved when you press Generate, then Charged for what was made and the rest
   *                 Returned (all of it returned when the job fails); an extra-length charge can go below zero.
   * "job-lifecycle" Queued → Generating → Checking → Done, or Failed with the credits returned.
   * "generate-button" The Generate button's parts: its label, the credits badge, and the "Generating… 12 s" state.
   */
  figure?: TourFigure;
};

export type TourFigure = "credit-flow" | "job-lifecycle" | "generate-button";

export type Tour = {
  id: string;
  title: string;
  /** One line for the Help list: what the tour covers. */
  summary: string;
  /** The page the tour belongs to, for "Tour this page" (e.g. "/speak"). The welcome tour has none. */
  route?: string;
  steps: TourStep[];
  /**
   * Chapters of a long tour, in step order, so the Help menu can start it part-way: each names the id of the step
   * it starts at. The first one starts at the tour's first step.
   */
  sections?: TourSection[];
};

export type TourSection = { title: string; step: string };

/** The index of the step a section starts at, or 0 when the id is not in the tour. */
export function sectionStart(tour: Tour, stepId: string) {
  return Math.max(
    0,
    tour.steps.findIndex((s) => s.id === stepId),
  );
}

export const WELCOME_TOUR = "welcome";

/** The overlay's root carries this attribute; popovers ignore clicks and focus moves into it, so a menu the tour
 *  opened stays open while the tour points at it. */
export const TOUR_UI_ATTR = "data-tour-ui";

/** Whether an event target (a click, or a blur's relatedTarget) is part of the tour overlay. */
export function inTourUi(node: EventTarget | null | undefined): boolean {
  const el = node as { closest?: (selector: string) => unknown } | null;
  return Boolean(
    el && typeof el.closest === "function" && el.closest(`[${TOUR_UI_ATTR}]`),
  );
}

/** Progress for one user: the tours finished or skipped, and whether the welcome tour has been offered. */
export type TourState = { seen: string[]; welcomeDone: boolean };

export const EMPTY_TOUR_STATE: TourState = { seen: [], welcomeDone: false };

export const TOUR_STORAGE_PREFIX = "adcuesta.tours.v1:";

type Store = Pick<Storage, "getItem" | "setItem">;

export const tourStorageKey = (userId: string) =>
  `${TOUR_STORAGE_PREFIX}${userId}`;

/** The stored progress, or an empty one when there is none or it cannot be read. */
export function readTourState(
  store: Store | null | undefined,
  userId: string,
): TourState {
  if (!store || !userId) return { ...EMPTY_TOUR_STATE, seen: [] };
  try {
    const raw = JSON.parse(store.getItem(tourStorageKey(userId)) || "null");
    if (!raw || typeof raw !== "object")
      return { ...EMPTY_TOUR_STATE, seen: [] };
    const seen = Array.isArray(raw.seen)
      ? [
          ...new Set<string>(
            raw.seen.filter((s: unknown) => typeof s === "string"),
          ),
        ]
      : [];
    return { seen, welcomeDone: raw.welcomeDone === true };
  } catch {
    return { ...EMPTY_TOUR_STATE, seen: [] };
  }
}

/** Saves the progress and tells listeners ("tours-changed"). A full or blocked storage is ignored. */
export function writeTourState(
  store: Store | null | undefined,
  userId: string,
  state: TourState,
) {
  if (store && userId) {
    try {
      store.setItem(tourStorageKey(userId), JSON.stringify(state));
    } catch {
      /* Private mode or a full storage: progress is simply not kept. */
    }
  }
  emit("tours-changed", state);
}

/** The progress with this tour marked seen. Seeing the welcome tour also marks it offered. */
export function markTourSeen(state: TourState, tourId: string): TourState {
  return {
    seen: state.seen.includes(tourId) ? state.seen : [...state.seen, tourId],
    welcomeDone: state.welcomeDone || tourId === WELCOME_TOUR,
  };
}

/** The welcome tour starts by itself once per user, until it is finished or skipped. */
export const shouldAutoStartWelcome = (state: TourState) => !state.welcomeDone;

/** Offer the welcome tour first, then the page guide if this user has yet to see it. */
export function automaticTourId(
  state: TourState,
  pageTour: string | undefined,
  offered: ReadonlySet<string>,
) {
  if (shouldAutoStartWelcome(state) && !offered.has(WELCOME_TOUR))
    return WELCOME_TOUR;
  if (pageTour && !state.seen.includes(pageTour) && !offered.has(pageTour))
    return pageTour;
}

/** Clamps a step index into the tour. */
export const clampStep = (tour: Tour, index: number) =>
  Math.max(0, Math.min(tour.steps.length - 1, Math.floor(index) || 0));

/** Opens a tour (the overlay listens for "tour-start"). */
export function startTour(tourId: string, step = 0) {
  emit("tour-start", { tourId, step });
}

/** Closes any open tour. */
export function stopTour() {
  emit("tour-stop");
}

/** Browser localStorage, or null outside a browser or when it is blocked. */
export function browserStore(): Store | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Pure helpers for the overlay: where the step card goes, how a step's body splits, whether a route is the page
// already on screen.

/** A box in viewport pixels (a DOMRect fits). */
export type Box = { top: number; left: number; width: number; height: number };
export type Size = { width: number; height: number };
export type CardSide = "top" | "bottom" | "left" | "right" | "center";
/** Where the card's top-left corner goes, the side of the target it sits on, and the arrow's offset along the card
 *  edge facing the target (null when there is no arrow: centred, or the card could not avoid the target). */
export type CardPosition = {
  top: number;
  left: number;
  side: CardSide;
  arrow: number | null;
};

const OPPOSITE: Record<
  Exclude<CardSide, "center">,
  Exclude<CardSide, "center">
> = {
  top: "bottom",
  bottom: "top",
  left: "right",
  right: "left",
};

const clampTo = (value: number, min: number, max: number) =>
  max < min ? min : Math.max(min, Math.min(max, value));

/**
 * Places the step card next to the target box, inside the viewport with `margin` on every side and `gap` between
 * target and card. "auto" tries bottom, top, right, left; a given side is tried first, then its opposite, then the
 * rest. When no side has room the card goes where there is most room and may cover part of the target. Without a
 * target the card is centred.
 */
export function placeCard(
  target: Box | null,
  card: Size,
  viewport: Size,
  placement: Placement = "auto",
  gap = 14,
  margin = 12,
): CardPosition {
  const maxLeft = viewport.width - card.width - margin;
  const maxTop = viewport.height - card.height - margin;
  if (!target) {
    return {
      left: clampTo((viewport.width - card.width) / 2, margin, maxLeft),
      top: clampTo((viewport.height - card.height) / 2, margin, maxTop),
      side: "center",
      arrow: null,
    };
  }
  const bottom = target.top + target.height;
  const right = target.left + target.width;
  const room = {
    bottom: viewport.height - bottom - gap - margin - card.height,
    top: target.top - gap - margin - card.height,
    right: viewport.width - right - gap - margin - card.width,
    left: target.left - gap - margin - card.width,
  };
  const auto: Exclude<CardSide, "center">[] = [
    "bottom",
    "top",
    "right",
    "left",
  ];
  const order =
    placement === "auto"
      ? auto
      : [
          placement,
          OPPOSITE[placement],
          ...auto.filter((s) => s !== placement && s !== OPPOSITE[placement]),
        ];
  const fits = order.find((s) => room[s] >= 0);
  const side = fits ?? order.reduce((a, b) => (room[b] > room[a] ? b : a));

  const cx = target.left + target.width / 2;
  const cy = target.top + target.height / 2;
  let left: number;
  let top: number;
  if (side === "bottom" || side === "top") {
    left = clampTo(cx - card.width / 2, margin, maxLeft);
    top = side === "bottom" ? bottom + gap : target.top - gap - card.height;
  } else {
    top = clampTo(cy - card.height / 2, margin, maxTop);
    left = side === "right" ? right + gap : target.left - gap - card.width;
  }
  left = clampTo(left, margin, maxLeft);
  top = clampTo(top, margin, maxTop);

  // The arrow points at the target's centre, kept off the rounded corners; none when the card had to overlap.
  const corner = 22;
  const arrow = !fits
    ? null
    : side === "bottom" || side === "top"
      ? clampTo(cx - left, corner, card.width - corner)
      : clampTo(cy - top, corner, card.height - corner);
  return { top, left, side, arrow };
}

/** A step body's paragraphs: split on blank lines, trimmed, empty ones dropped. */
export const bodyParagraphs = (body: string) =>
  body
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean);

/**
 * Whether the browser is already on a step's route, including Studio's default routes and legacy Jobs URL.
 * A trailing slash and the hash are ignored; the query counts
 * only when the route has one (then `search`, e.g. location.search, must hold the same parameters).
 */
export function onRoute(
  pathname: string | null | undefined,
  route: string,
  search = "",
) {
  const norm = (p: string) => {
    const path = p.split(/[?#]/)[0].replace(/\/+$/, "") || "/";
    switch (path) {
      case "/":
        return "/speak";
      case "/settings":
        return "/settings/account";
      case "/settings/jobs":
        return "/settings/activity";
      default:
        return path;
    }
  };
  if (norm(pathname || "/") !== norm(route)) return false;
  const query = route.split("#")[0].split("?")[1];
  if (!query) return true;
  const have = new URLSearchParams(search);
  return [...new URLSearchParams(query)].every(([k, v]) => have.get(k) === v);
}

/** Automatic Settings guides stay on the current tab and track that tab's progress. */
export function pageTourEntry(tour: Tour, pathname: string, search = "") {
  const steps = tour.steps.filter(
    (step) => step.route && onRoute(pathname, step.route, search),
  );
  if (!steps.length) return;
  if (tour.id !== "settings") return { tour, progressId: tour.id };
  return {
    tour: { ...tour, steps },
    progressId: `${tour.id}:${steps[0].id}`,
  };
}

// ---------------------------------------------------------------------------
// Pure helpers for a step's `open` menu: how to open its trigger, how to undo that, and when to keep it open.

/** The attribute the overlay sets on a step's `open` trigger while the step shows. */
export const TOUR_OPEN_ATTR = "data-tour-open";

/** A menu trigger as the overlay sees it: its aria-expanded value (null when it has none), and whether the
 *  <details> it opens is open (null when it is neither a <details> nor the <summary> of one). */
export type TriggerState = {
  expanded: string | null;
  detailsOpen: boolean | null;
};

/** What the overlay did to open a menu: clicked its trigger, opened its <details>, or nothing (it was already
 *  open, or it is a hover card shown by the data-tour-open attribute alone). */
export type OpenAction = "click" | "details" | null;

/** How to open a trigger: a closed <details> is opened directly (a <summary> is never clicked), a trigger with
 *  aria-expanded="false" is clicked, anything else is left alone. */
export function openActionFor(state: TriggerState): OpenAction {
  if (state.detailsOpen !== null) return state.detailsOpen ? null : "details";
  return state.expanded === "false" ? "click" : null;
}

/** How to undo what the overlay did, given the trigger's state now: only its own action, and only while the menu
 *  is still open. A menu that was open before the tour reached it (`opened` null) is left open. */
export function closeActionFor(
  opened: OpenAction,
  state: TriggerState,
): OpenAction {
  if (opened === "details") return state.detailsOpen ? "details" : null;
  if (opened === "click") return state.expanded === "true" ? "click" : null;
  return null;
}

/** Whether the menu open for one step stays open into the next: only when the next step opens the same menu. */
export const keepMenuOpen = (
  current: string | null | undefined,
  next: string | null | undefined,
) => !!current && current === next;

/**
 * Phones: the step card is a sheet at the bottom and a sticky header sits at the top, so "scroll to centre" can
 * leave the target under one of them. How far to scroll the page (positive = down) so the target sits in the free
 * band between them: centred when it fits, else its top just under the header.
 */
export function sheetScrollDelta(
  target: { top: number; height: number },
  headerBottom: number,
  viewportHeight: number,
  sheetHeight: number,
  gap = 12,
) {
  const bandTop = Math.max(0, headerBottom) + gap;
  const bandBottom = viewportHeight - sheetHeight - gap;
  const band = bandBottom - bandTop;
  const wanted =
    target.height <= band ? bandTop + (band - target.height) / 2 : bandTop;
  return Math.round(target.top - wanted);
}

// ---------------------------------------------------------------------------
// Pure helpers for a step's `figure` (components/tour/TourFigure.tsx draws it): the example numbers it shows and
// the words a screen reader gets in place of the drawing.

/** The illustrative numbers the "credit-flow" figure shows for one job: what is reserved is charged or returned. */
export const CREDIT_FLOW_EXAMPLE = {
  available: 100,
  reserved: 6,
  charged: 4,
  returned: 2,
} as const;

/** The "job-lifecycle" figure's statuses in order, in the app's words (lib/jobs.ts STATUS_LABELS), and the
 *  status a job can end in instead. */
export const JOB_LIFECYCLE_STEPS = [
  "Queued",
  "Generating",
  "Checking",
  "Done",
] as const;
export const JOB_FAILED_LABEL = "Failed";

/** What the "generate-button" figure shows: the Speak button's label, its credits badge and the busy timer. */
export const GENERATE_BUTTON_EXAMPLE = {
  label: "Generate speech",
  credits: 6,
  seconds: 12,
} as const;

/** The whole figure in words, for its aria-label: a screen reader gets the same flow the drawing shows. An
 *  unknown name gives "" (the overlay draws nothing for it). */
export function figureLabel(name: string | null | undefined): string {
  const c = CREDIT_FLOW_EXAMPLE;
  const g = GENERATE_BUTTON_EXAMPLE;
  switch (name) {
    case "credit-flow":
      return (
        `Example of credits for one job. You have ${c.available} credits Available. ` +
        `Pressing Generate moves ${c.reserved} to Reserved, held for the job. ` +
        `When the job is done you are Charged ${c.charged} for what was made, and the other ${c.returned} are ` +
        `Returned to Available. If the job fails, all ${c.reserved} are Returned.`
      );
    case "job-lifecycle":
      return (
        `A job's statuses in order: ${JOB_LIFECYCLE_STEPS.join(", then ")}, with a check mark. ` +
        `If it fails along the way it shows ${JOB_FAILED_LABEL} and its credits are returned.`
      );
    case "generate-button":
      return (
        `The Generate button. 1: its label, "${g.label}", shows the action or job status. ` +
        `2: the coin badge shows the estimated credits, ${g.credits} in this example. ` +
        `While the job runs the button reads "Generating… ${g.seconds} s" with a spinner, and the credits stay held.`
      );
    default:
      return "";
  }
}
