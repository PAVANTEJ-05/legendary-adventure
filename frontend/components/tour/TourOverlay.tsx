"use client";

// Guided tour overlay: a dimmed screen with a rounded spotlight on the step's target and a step card beside it.
// Opens on the bus event "tour-start" {tourId, step} (lib/tour.ts startTour), closes on "tour-stop" or when the
// person finishes, skips or closes the tour; finishing, skipping and closing mark the tour seen for this user.
// The welcome tour and unseen page tours start automatically after sign-in.
// A step with `open` opens a menu first (clicks its closed trigger or opens its <details>), points at the target
// inside it, and closes it again on leaving, unless the next step opens the same menu. Everything rendered here sits
// under [data-tour-ui], so popovers ignore clicks and focus moves into the tour.

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { usePathname, useRouter } from "next/navigation";
import { useOn } from "@/lib/bus";
import { getMe } from "@/lib/org";
import { getTour } from "@/lib/tour-content";
import {
  TOUR_OPEN_ATTR,
  TOUR_UI_ATTR,
  automaticTourId,
  bodyParagraphs,
  browserStore,
  clampStep,
  closeActionFor,
  figureLabel,
  keepMenuOpen,
  markTourSeen,
  onRoute,
  openActionFor,
  pageTourEntry,
  placeCard,
  readTourState,
  sheetScrollDelta,
  writeTourState,
} from "@/lib/tour";
import type {
  Box,
  CardPosition,
  OpenAction,
  Tour,
  TriggerState,
} from "@/lib/tour";
import { Icon } from "@/components/ui";
import TourFigure from "./TourFigure";

/** Space between the target and the spotlight's edge. */
const PAD = 8;
/** How long a step waits for its target to appear before showing as a centred card. */
const TARGET_WAIT_MS = 1500;
/** Longest wait when the step also changes page. */
const ROUTE_WAIT_MS = 4000;
/** Give the page time to paint before opening an automatic tour. */
const AUTO_START_MS = 600;
/** Below this width the card docks to the bottom as a sheet. */
const SHEET_BELOW = 640;
/** Frames to let a menu render after opening it, before looking for the target inside it. */
const MENU_FRAMES = 2;
/** After a step that opened a menu is on screen, take focus back into the card if the menu moved it. */
const MENU_REFOCUS_MS = 80;

type Run = {
  tour: Tour;
  index: number;
  progressId: string;
  visitedChapters: Set<string>;
};
/** The menu trigger of the step on screen (its `open` name), and what the overlay did to open it. */
type Opened = { name: string; el: Element; action: OpenAction };
type Layout = { hole: Box | null; card: CardPosition; sheet: boolean };

function stickyRailBottom(target: Element) {
  if (target.closest(".rail")) return 0;
  const rail = document.querySelector(".rail");
  if (!rail) return 0;
  const position = getComputedStyle(rail).position;
  return position === "sticky" || position === "fixed"
    ? rail.getBoundingClientRect().bottom
    : 0;
}

/** Whether an element is on screen: attached, with a size, not under [hidden] and not display:none / invisible. */
function visible(el: Element) {
  if (!el.isConnected || el.closest("[hidden]")) return false;
  const r = el.getBoundingClientRect();
  if (r.width <= 0 || r.height <= 0 || el.getClientRects().length === 0)
    return false;
  const check = (el as any).checkVisibility;
  return typeof check === "function"
    ? check.call(el, { visibilityProperty: true }) !== false
    : true;
}

/** The first visible element marked data-tour="name", or null. */
function findTarget(name: string): Element | null {
  const sel = `[data-tour="${typeof CSS !== "undefined" && CSS.escape ? CSS.escape(name) : name}"]`;
  for (const el of document.querySelectorAll(sel)) if (visible(el)) return el;
  return null;
}

/** The <details> a trigger opens: the element itself, or the parent of a <summary>. */
function detailsOf(el: Element): HTMLDetailsElement | null {
  if (el instanceof HTMLDetailsElement) return el;
  const parent = el.parentElement;
  return el.tagName === "SUMMARY" && parent instanceof HTMLDetailsElement
    ? parent
    : null;
}

function triggerState(el: Element): TriggerState {
  const details = detailsOf(el);
  return {
    expanded: el.getAttribute("aria-expanded"),
    detailsOpen: details ? details.open : null,
  };
}

/** Carries out an open or close action on a trigger (both toggle the same way). */
function apply(el: Element, action: OpenAction, open: boolean) {
  if (action === "click" && el instanceof HTMLElement) el.click();
  else if (action === "details") {
    const details = detailsOf(el);
    if (details) details.open = open;
  }
}

/** Text fields keep the arrow keys for themselves. */
const isTextField = (el: EventTarget | null) =>
  el instanceof HTMLElement &&
  (el.isContentEditable ||
    el.tagName === "TEXTAREA" ||
    el.tagName === "SELECT" ||
    (el.tagName === "INPUT" &&
      !["button", "checkbox", "radio", "range", "submit", "reset"].includes(
        (el as HTMLInputElement).type,
      )));

const FOCUSABLE =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** Saves "seen" for this tour in the signed-in user's progress. Without a user nothing is kept. */
function remember(run: Run) {
  const userId = getMe()?.user?.id;
  if (!userId) return;
  const store = browserStore();
  writeTourState(
    store,
    userId,
    [run.progressId, ...run.visitedChapters].reduce(
      markTourSeen,
      readTourState(store, userId),
    ),
  );
}

export default function TourOverlay({ pageTour }: { pageTour?: string }) {
  const router = useRouter();
  const pathname = usePathname();

  const [run, setRun] = useState<Run | null>(null);
  /** The step on screen: its key ("tour:index") and its resolved target (null: centred card). */
  const [shown, setShown] = useState<{
    key: string;
    el: Element | null;
  } | null>(null);
  const [layout, setLayout] = useState<Layout | null>(null);
  const [announce, setAnnounce] = useState("");

  const runRef = useRef<Run | null>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const nextRef = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  // Keep automatic offers one-time within this mount even if browser storage is blocked.
  const offered = useRef(new Set<string>());
  /** The current step's target element, for measuring outside render. */
  const shownRef = useRef<Element | null>(null);
  /** The menu the current step opened (or marked open), to close on leaving the step. */
  const openedRef = useRef<Opened | null>(null);

  // Reserve scrolling room before measuring the first spotlight on a phone.
  const active = run !== null;
  useLayoutEffect(() => {
    if (!active) return;
    document.body.setAttribute("data-tour-sheet", "");
    return () => document.body.removeAttribute("data-tour-sheet");
  }, [active]);

  useEffect(() => {
    runRef.current = run;
  });

  const step = run ? run.tour.steps[run.index] : null;
  const key = run ? `${run.tour.id}:${run.index}` : "";
  const ready = !!run && shown?.key === key;

  // ---------------------------------------------------------------------------
  // A step's menu: open it, and undo only what the overlay did

  /** Removes data-tour-open and closes the menu if the overlay opened it and it is still open. */
  const closeMenu = useCallback(() => {
    const opened = openedRef.current;
    if (!opened) return;
    openedRef.current = null;
    opened.el.removeAttribute(TOUR_OPEN_ATTR);
    if (!opened.el.isConnected) return;
    apply(
      opened.el,
      closeActionFor(opened.action, triggerState(opened.el)),
      false,
    );
  }, []);

  /** Marks the trigger data-tour-open and opens it when closed. A menu kept from the previous step stays as is. */
  const openMenu = useCallback(
    (name: string, el: Element) => {
      const prev = openedRef.current;
      if (prev && prev.el !== el) closeMenu();
      el.setAttribute(TOUR_OPEN_ATTR, "true");
      const action = openActionFor(triggerState(el));
      apply(el, action, true);
      // Kept from the previous step: still the overlay's to close if it opened it then (or reopened it now).
      openedRef.current = {
        name,
        el,
        action: prev && prev.el === el ? (prev.action ?? action) : action,
      };
    },
    [closeMenu],
  );

  // Close the menu if the overlay goes away while a step has one open.
  useEffect(() => closeMenu, [closeMenu]);

  // ---------------------------------------------------------------------------
  // Opening and closing

  const start = useCallback((tour: Tour, index = 0, progressId = tour.id) => {
    if (tour.steps.length === 0) return;
    if (!runRef.current) {
      const active = document.activeElement;
      returnFocus.current =
        active instanceof HTMLElement && active !== document.body
          ? active
          : null;
    }
    const next = {
      tour,
      index: clampStep(tour, index),
      progressId,
      visitedChapters: new Set<string>(),
    };
    runRef.current = next;
    setRun(next);
  }, []);

  const end = useCallback(
    (markSeen: boolean) => {
      const current = runRef.current;
      if (!current) return;
      if (markSeen) remember(current);
      // Close the step's menu before focus goes back, so the menu cannot take it on closing.
      closeMenu();
      runRef.current = null;
      setRun(null);
      setShown(null);
      setLayout(null);
      setAnnounce("");
      const back = returnFocus.current;
      returnFocus.current = null;
      if (back?.isConnected) back.focus({ preventScroll: true });
    },
    [closeMenu],
  );

  const go = useCallback(
    (delta: number) => {
      const current = runRef.current;
      if (!current) return;
      const index = current.index + delta;
      if (index >= current.tour.steps.length) return end(true);
      if (index < 0) return;
      const next = { ...current, index };
      runRef.current = next;
      setRun(next);
    },
    [end],
  );

  useOn("tour-start", (p) => {
    const tour = typeof p?.tourId === "string" ? getTour(p.tourId) : undefined;
    if (tour) start(tour, typeof p.step === "number" ? p.step : 0);
  });
  useOn("tour-stop", () => end(false));
  useOn("tours-changed", (state) => {
    if (!state.welcomeDone && !state.seen.length) offered.current.clear();
  });

  // Recheck on navigation and after a tour closes. Active guides own their route changes.
  useEffect(() => {
    if (run) return;
    let observer: MutationObserver | undefined;
    const tryStart = () => {
      const userId = getMe()?.user?.id;
      if (!userId || runRef.current) return;
      const pageGuide = pageTour ? getTour(pageTour) : undefined;
      const entry =
        pageGuide && pageTourEntry(pageGuide, pathname, window.location.search);
      const id = automaticTourId(
        readTourState(browserStore(), userId),
        entry?.progressId,
        offered.current,
      );
      if (!id) return;
      if (document.querySelector("dialog[open], .help-panel:not([hidden])")) {
        if (!observer) {
          observer = new MutationObserver(tryStart);
          observer.observe(document.body, {
            subtree: true,
            childList: true,
            attributes: true,
            attributeFilter: ["open", "hidden"],
          });
        }
        return;
      }
      observer?.disconnect();
      const guide = id === entry?.progressId ? entry.tour : getTour(id);
      if (!guide) return;
      const index = guide.steps.findIndex(
        (step) =>
          step.route && onRoute(pathname, step.route, window.location.search),
      );
      offered.current.add(id);
      start(guide, Math.max(0, index), id);
    };
    const timer = window.setTimeout(tryStart, AUTO_START_MS);
    return () => {
      window.clearTimeout(timer);
      observer?.disconnect();
    };
  }, [pageTour, pathname, run, start]);

  // ---------------------------------------------------------------------------
  // Each step: change page if needed, open its menu, wait for the target, scroll it into view

  useEffect(() => {
    if (!run) {
      closeMenu();
      return;
    }
    const current = run.tour.steps[run.index];
    const stepKey = `${run.tour.id}:${run.index}`;
    // Leaving a step closes its menu, unless this step opens the same one.
    if (!keepMenuOpen(openedRef.current?.name, current.open)) closeMenu();
    const route = current.route;
    const here = () =>
      !route ||
      onRoute(window.location.pathname, route, window.location.search);
    if (!here()) router.push(route!);

    const show = (el: Element | null) => setShown({ key: stepKey, el });
    // A step with neither a target nor a menu is a centred card straight away.
    if (!current.target && !current.open) {
      const frame = requestAnimationFrame(() => show(null));
      return () => cancelAnimationFrame(frame);
    }

    // Phases: the page, then the menu trigger (opened, then a few frames to render), then the target.
    const began = performance.now();
    let phase: "route" | "open" | "settle" | "target" = "route";
    let since = began;
    let settle = 0;
    let frame = 0;
    let cancelled = false;
    const tick = () => {
      if (cancelled) return;
      const now = performance.now();
      if (phase === "route") {
        if (here()) {
          phase = current.open ? "open" : "target";
          since = now;
        } else if (now - began > ROUTE_WAIT_MS) return show(null);
      }
      if (phase === "open") {
        const trigger = findTarget(current.open!);
        if (trigger) {
          openMenu(current.open!, trigger);
          phase = "settle";
          settle = MENU_FRAMES;
        } else if (now - since > TARGET_WAIT_MS) {
          // No trigger: show the step as it is, with one look for the target.
          phase = "target";
          since = -Infinity;
        }
      } else if (phase === "settle" && --settle <= 0) {
        phase = "target";
        since = now;
      }
      if (phase === "target") {
        const el = current.target ? findTarget(current.target) : null;
        if (el || !current.target || now - since > TARGET_WAIT_MS)
          return show(el);
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => {
      cancelled = true;
      cancelAnimationFrame(frame);
    };
  }, [run, router, closeMenu, openMenu]);

  // ---------------------------------------------------------------------------
  // Spotlight and card position

  const measure = useCallback(() => {
    const current = runRef.current;
    const card = cardRef.current;
    if (!current || !card) return;
    const name = current.tour.steps[current.index].target;
    // The target may have been re-rendered, hidden, or (after a slow load) only now appeared: look again.
    let el = shownRef.current;
    if (!el || !visible(el)) el = name ? findTarget(name) : null;
    shownRef.current = el;
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    const sheet = viewport.width < SHEET_BELOW;
    const size = { width: card.offsetWidth, height: card.offsetHeight };
    let hole: Box | null = null;
    if (el) {
      const r = el.getBoundingClientRect();
      const top = Math.max(r.top - PAD, sheet ? stickyRailBottom(el) : 0);
      const bottom = Math.min(
        r.bottom + PAD,
        viewport.height - (sheet ? size.height + 12 : 0),
      );
      const left = Math.max(0, r.left - PAD);
      const right = Math.min(viewport.width, r.right + PAD);
      if (bottom > top && right > left)
        hole = { top, left, width: right - left, height: bottom - top };
    }
    const placement = current.tour.steps[current.index].placement ?? "auto";
    setLayout({
      hole,
      sheet,
      card: placeCard(hole, size, viewport, placement),
    });
  }, []);

  // Scroll once using the new card's measured size. Later measurements follow the user's scrolling.
  useLayoutEffect(() => {
    if (bodyRef.current) bodyRef.current.scrollTop = 0;
  }, [key]);
  useLayoutEffect(() => {
    if (!ready) return;
    const target = shown?.el ?? null;
    shownRef.current = target;
    if (target && cardRef.current) {
      const sheet = window.innerWidth < SHEET_BELOW;
      target.scrollIntoView({
        block: sheet ? "nearest" : "center",
        inline: "nearest",
        behavior: "instant",
      });
      if (sheet && !target.closest(".rail")) {
        const rect = target.getBoundingClientRect();
        window.scrollBy({
          top: sheetScrollDelta(
            rect,
            stickyRailBottom(target),
            window.innerHeight - 12,
            cardRef.current.offsetHeight,
          ),
          behavior: "instant",
        });
      }
    }
    measure();
  }, [ready, shown, measure]);

  useEffect(() => {
    if (!ready) return;
    let frame = 0;
    const schedule = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    };
    window.addEventListener("resize", schedule);
    window.addEventListener("scroll", schedule, {
      capture: true,
      passive: true,
    });
    const observer =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(schedule)
        : null;
    if (shown?.el) observer?.observe(shown.el);
    if (cardRef.current) observer?.observe(cardRef.current);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("resize", schedule);
      window.removeEventListener("scroll", schedule, { capture: true });
      observer?.disconnect();
    };
  }, [ready, shown, measure]);

  // Focus and announce each step once it is on screen.
  useEffect(() => {
    if (!ready || !run) return;
    const current = run.tour.steps[run.index];
    if (run.progressId === "settings") {
      const chapter = pageTourEntry(
        run.tour,
        window.location.pathname,
        window.location.search,
      );
      if (chapter) run.visitedChapters.add(chapter.progressId);
    }
    const focusCard = () => nextRef.current?.focus({ preventScroll: true });
    focusCard();
    // A menu may focus its first item when it opens (SpeakPage's popovers do): keep the keyboard in the card.
    const timer = current.open
      ? window.setTimeout(() => {
          if (!cardRef.current?.contains(document.activeElement)) focusCard();
        }, MENU_REFOCUS_MS)
      : 0;
    const frame = requestAnimationFrame(() =>
      setAnnounce(
        `Step ${run.index + 1} of ${run.tour.steps.length}: ${current.title}`,
      ),
    );
    return () => {
      cancelAnimationFrame(frame);
      window.clearTimeout(timer);
    };
  }, [ready, run]);

  // ---------------------------------------------------------------------------
  // Keyboard: Escape closes, arrows step, Tab stays in the card

  useEffect(() => {
    if (!run) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented && e.key !== "Tab") return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        end(true);
      } else if (
        (e.key === "ArrowRight" || e.key === "ArrowLeft") &&
        !e.altKey &&
        !e.ctrlKey &&
        !e.metaKey &&
        !isTextField(e.target)
      ) {
        e.preventDefault();
        const current = runRef.current;
        if (e.key === "ArrowLeft") go(-1);
        else if (current && current.index < current.tour.steps.length - 1)
          go(1);
      } else if (e.key === "Tab") {
        const card = cardRef.current;
        if (!card) return;
        const items = [...card.querySelectorAll<HTMLElement>(FOCUSABLE)];
        if (items.length === 0) return;
        const first = items[0];
        const last = items[items.length - 1];
        const inside = card.contains(document.activeElement);
        if (!inside || (e.shiftKey && document.activeElement === first)) {
          e.preventDefault();
          (e.shiftKey ? last : first).focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [run, end, go]);

  // A click on the dimmed screen does nothing but nudge the card.
  function nudge() {
    const card = cardRef.current;
    if (!card) return;
    card.classList.remove("tour-card--nudge");
    void card.offsetWidth;
    card.classList.add("tour-card--nudge");
  }

  // ---------------------------------------------------------------------------

  const live = (
    <div
      className="tour-live"
      role="status"
      aria-live="polite"
      {...{ [TOUR_UI_ATTR]: "" }}
    >
      {announce}
    </div>
  );
  if (!run || !step) return live;

  const total = run.tour.steps.length;
  const last = run.index === total - 1;
  const placed = ready && !!layout;
  const hole = placed ? layout.hole : null;
  const sheet = placed && layout.sheet;
  const card = placed ? layout.card : null;
  const titleId = "tour-step-title";
  const bodyId = "tour-step-body";
  const figureId = "tour-step-figure";
  const hasFigure = !!figureLabel(step.figure);

  return (
    <>
      {live}
      <div
        className="tour-overlay"
        {...{ [TOUR_UI_ATTR]: "" }}
        onMouseDown={(e) => {
          if (!cardRef.current?.contains(e.target as Node)) e.preventDefault();
        }}
        onClick={(e) => {
          if (placed && !cardRef.current?.contains(e.target as Node)) nudge();
        }}
      >
        <div
          className={`tour-hole${hole ? "" : " tour-hole--none"}`}
          aria-hidden="true"
          style={
            hole
              ? {
                  top: hole.top,
                  left: hole.left,
                  width: hole.width,
                  height: hole.height,
                }
              : undefined
          }
        />
        <div
          ref={cardRef}
          className={["tour-card", !placed && "tour-card--pending"]
            .filter(Boolean)
            .join(" ")}
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
          aria-describedby={hasFigure ? `${figureId} ${bodyId}` : bodyId}
          data-side={sheet ? undefined : card?.side}
          style={
            sheet || !card
              ? undefined
              : {
                  top: card.top,
                  left: card.left,
                  ["--tour-arrow" as string]:
                    card.arrow == null ? undefined : `${card.arrow}px`,
                }
          }
        >
          {!sheet && card?.arrow != null && card.side !== "center" ? (
            <span className="tour-arrow" aria-hidden="true" />
          ) : null}
          <div className="tour-card-head">
            <span className="tour-eyebrow">{run.tour.title}</span>
            <button
              type="button"
              className="btn btn-quiet btn-sm btn-icon tour-close"
              aria-label="Close tour"
              onClick={() => end(true)}
            >
              <Icon name="x" />
            </button>
          </div>
          <h2 className="tour-title" id={titleId}>
            {step.title}
          </h2>
          <div className="tour-body" ref={bodyRef} tabIndex={0}>
            {hasFigure ? <TourFigure name={step.figure} id={figureId} /> : null}
            <div id={bodyId}>
              {bodyParagraphs(step.body).map((p, i) => (
                <p key={i}>{p}</p>
              ))}
              {step.bullets?.length ? (
                <ul className="tour-bullets">
                  {step.bullets.map((b, i) => (
                    <li key={i}>{b}</li>
                  ))}
                </ul>
              ) : null}
            </div>
          </div>
          <div className="tour-progress">
            <span className="tour-count">
              {run.index + 1} of {total}
            </span>
            <span className="tour-dots" aria-hidden="true">
              {total <= 12 ? (
                run.tour.steps.map((s, i) => (
                  <span
                    key={s.id}
                    className={
                      i === run.index
                        ? "tour-dot is-current"
                        : i < run.index
                          ? "tour-dot is-done"
                          : "tour-dot"
                    }
                  />
                ))
              ) : (
                <span className="tour-bar">
                  <span
                    style={{ width: `${((run.index + 1) / total) * 100}%` }}
                  />
                </span>
              )}
            </span>
          </div>
          <div className="tour-foot">
            {last ? (
              <span />
            ) : (
              <button
                type="button"
                className="tour-skip"
                onClick={() => end(true)}
              >
                Skip tour
              </button>
            )}
            <div className="tour-nav">
              {run.index > 0 ? (
                <button
                  type="button"
                  className="btn btn-sm tour-back"
                  onClick={() => go(-1)}
                >
                  <Icon name="chevron" className="tour-chev-back" />
                  Back
                </button>
              ) : null}
              <button
                ref={nextRef}
                type="button"
                className="btn btn-primary btn-sm tour-next"
                onClick={() => go(1)}
              >
                {last ? (
                  <>
                    <Icon name="check" />
                    Done
                  </>
                ) : (
                  <>
                    Next
                    <Icon name="chevron" className="tour-chev-next" />
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      </div>
    </>
  );
}
