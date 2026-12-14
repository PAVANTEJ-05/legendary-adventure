"use client";

// The "?" button in the top bar, before the bell: a menu of every guided tour, so a person picks the one they want.
// "On this page" comes first: the current page's tour with Start / Replay and "Jump to" links into its chapters.
// Then the other tours by group (Getting started, Services, Library, Account; lib/help.ts tourGroups), one click
// each, with a check once finished; a tour with chapters has a small toggle that shows them. The footer links to
// Settings > Help & tours. Shift+? opens it from anywhere outside a text field; ↑ / ↓ move between its items.
// It follows the bell's pattern (components/NotificationsBell.tsx): Escape, a click outside or tabbing away closes
// it and focus goes back to the button. Clicks and focus on the tour overlay don't count as outside, so the welcome
// tour can open it and point at it. Starting a tour closes it (the tour overlay takes focus and goes to the tour's
// page itself).

import Link from "next/link";
import {
  useEffect,
  useId,
  useReducer,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { useOn } from "@/lib/bus";
import {
  isHelpShortcut,
  tourAction,
  tourChapters,
  tourDone,
  tourGroups,
  tourIcon,
  tourLength,
} from "@/lib/help";
import { getMe } from "@/lib/org";
import {
  EMPTY_TOUR_STATE,
  TOUR_OPEN_ATTR,
  browserStore,
  inTourUi,
  readTourState,
  startTour,
  type Tour,
} from "@/lib/tour";
import { TOURS } from "@/lib/tour-content";
import { Icon } from "../ui";

/** A question mark in a circle, drawn like the sprite icons (stroke = currentColor). */
export function HelpGlyph({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      className={className}
    >
      <circle cx="12" cy="12" r="9" />
      <path d="M9.6 9.3a2.5 2.5 0 0 1 4.85.85c0 1.65-2.45 2.3-2.45 2.3" />
      <path d="M12 16.6h.01" strokeWidth="2.6" />
    </svg>
  );
}

/** A tour's mark: the rail icon of its page, a star for the welcome tour. */
function TourMark({ tour }: { tour: Tour }) {
  const icon = tourIcon(tour.id);
  return (
    <span className="help-item-mark" aria-hidden="true">
      {icon ? (
        <Icon name={icon} />
      ) : (
        <svg viewBox="0 0 24 24" fill="none" strokeWidth="2">
          <path
            d="M12 3.5 14.4 9l5.6.5-4.3 3.7 1.3 5.6L12 15.9l-5 2.9 1.3-5.6L4 9.5 9.6 9Z"
            strokeLinejoin="round"
          />
        </svg>
      )}
    </span>
  );
}

/** The green check on a finished tour; screen readers hear "Completed". */
function DoneMark() {
  return (
    <span className="help-done" title="Completed">
      <Icon name="check" />
      <span className="sr-only">Completed</span>
    </span>
  );
}

/** Every focusable item of the panel, in DOM order, for ↑ / ↓. */
const ITEMS = "button:not([disabled]), a[href]";

export default function HelpMenu({ page, tab }: { page: string; tab: string }) {
  const [open, setOpen] = useState(false);
  // The one tour whose chapters are shown in the list (the "On this page" card always shows its own).
  const [parts, setParts] = useState<string | null>(null);
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const uid = useId();
  const titleId = `${uid}-title`;
  const panelId = `${uid}-panel`;

  const groups = tourGroups(TOURS, page, tab);
  // Progress is read only while the menu shows (it lives in localStorage, so not during the server render).
  const state = open
    ? readTourState(browserStore(), getMe()?.user?.id || "")
    : EMPTY_TOUR_STATE;

  function show() {
    setParts(null);
    setOpen(true);
  }

  function hide(refocus = false) {
    setOpen(false);
    if (refocus) button.current?.focus();
  }

  function begin(tourId: string, step = 0) {
    setOpen(false);
    startTour(tourId, step);
  }

  // Any tour that starts (from here, Settings or the overlay itself) closes the menu.
  useOn("tour-start", () => setOpen(false));
  // Finished, skipped or reset tours update the checks.
  useOn("tours-changed", rerender);

  // Move focus to the first choice when it opens, so the keyboard can pick one straight away. Not when a tour step
  // opened it: the focus stays on the tour card.
  useEffect(() => {
    if (!open || button.current?.hasAttribute(TOUR_OPEN_ATTR)) return;
    const first = panel.current?.querySelector<HTMLElement>(ITEMS);
    (first || panel.current)?.focus();
  }, [open]);

  // Keep the panel inside the window: the list scrolls within the height left under the panel's top.
  useEffect(() => {
    if (!open) return;
    const fit = () => {
      const el = panel.current;
      if (!el) return;
      const room = window.innerHeight - el.getBoundingClientRect().top - 12;
      el.style.setProperty(
        "--help-room",
        `${Math.max(220, Math.floor(room))}px`,
      );
    };
    fit();
    window.addEventListener("resize", fit);
    window.addEventListener("scroll", fit, { passive: true });
    return () => {
      window.removeEventListener("resize", fit);
      window.removeEventListener("scroll", fit);
    };
  }, [open]);

  // Close on a click outside, except on the tour overlay (a tour step may be showing this menu).
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (root.current?.contains(e.target as Node) || inTourUi(e.target))
        return;
      setOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [open]);

  // Shift+? opens the menu, unless the person is typing, or a dialog or a tour is open over the page.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!isHelpShortcut(e, e.target as HTMLElement | null)) return;
      if (document.querySelector("dialog[open], .tour-overlay")) return;
      if (!button.current || !button.current.offsetParent) return; // the shell is hidden (sign-in screen)
      e.preventDefault();
      setParts(null);
      setOpen(true);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  /** ↑ / ↓ move between the panel's items, Home / End go to the first / last. */
  function onPanelKey(e: ReactKeyboardEvent<HTMLDivElement>) {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
    const items = [
      ...(panel.current?.querySelectorAll<HTMLElement>(ITEMS) || []),
    ];
    if (!items.length) return;
    e.preventDefault();
    const at = items.indexOf(document.activeElement as HTMLElement);
    const next =
      e.key === "Home"
        ? 0
        : e.key === "End"
          ? items.length - 1
          : e.key === "ArrowDown"
            ? (at + 1) % items.length
            : (at - 1 + items.length) % items.length;
    items[next].focus();
  }

  const chapterList = (tour: Tour, id?: string) => (
    <ul
      className="help-chapters"
      id={id}
      aria-label={`Jump into the ${tour.title} tour`}
    >
      {tourChapters(tour).map((c) => (
        <li key={c.index}>
          <button
            type="button"
            className="help-chip"
            onClick={() => begin(tour.id, c.index)}
          >
            {c.title}
          </button>
        </li>
      ))}
    </ul>
  );

  return (
    <div
      className="help"
      ref={root}
      onKeyDown={(e) => {
        if (e.key === "Escape" && open) {
          e.stopPropagation();
          hide(true);
        }
      }}
      onBlur={(e) => {
        if (
          open &&
          !root.current?.contains(e.relatedTarget as Node | null) &&
          !inTourUi(e.relatedTarget)
        )
          hide();
      }}
    >
      <button
        type="button"
        ref={button}
        className="notif-btn help-btn"
        id="help-btn"
        data-tour="topbar-help"
        aria-label="Help and tours"
        title="Help and tours (Shift+?)"
        aria-expanded={open}
        aria-controls={panelId}
        aria-haspopup="dialog"
        aria-keyshortcuts="Shift+?"
        onClick={() => (open ? hide() : show())}
      >
        <HelpGlyph />
      </button>
      <div
        className="help-panel"
        id={panelId}
        data-tour="help-panel"
        role="dialog"
        aria-labelledby={titleId}
        tabIndex={-1}
        ref={panel}
        hidden={!open}
        onKeyDown={onPanelKey}
      >
        <div className="help-head">
          <h3 className="help-title" id={titleId}>
            Help &amp; tours
          </h3>
          <p className="help-sub">Pick a tour. Tours never use credits.</p>
        </div>
        <div className="help-body">
          {groups.map((g) => {
            const headId = `${uid}-${g.id}`;
            if (g.id === "page") {
              const t = g.tours[0];
              const chapters = tourChapters(t);
              return (
                <section
                  key={g.id}
                  className="help-group help-here"
                  aria-labelledby={headId}
                >
                  <h4 className="help-group-title" id={headId}>
                    {g.title}
                  </h4>
                  <div className="help-here-card">
                    <div className="help-here-top">
                      <TourMark tour={t} />
                      <span className="help-item-text">
                        <strong>{t.title}</strong>
                        <small>{tourLength(t)}</small>
                      </span>
                      {tourDone(state, t.id) ? <DoneMark /> : null}
                      <button
                        type="button"
                        className="btn btn-sm btn-primary help-here-go"
                        aria-label={`${tourAction(state, t.id)} the ${t.title} tour`}
                        onClick={() => begin(t.id)}
                      >
                        {tourAction(state, t.id)}
                      </button>
                    </div>
                    {chapters.length ? (
                      <div className="help-jump">
                        <span className="help-jump-label" aria-hidden="true">
                          Jump to
                        </span>
                        {chapterList(t)}
                      </div>
                    ) : null}
                  </div>
                </section>
              );
            }
            return (
              <section
                key={g.id}
                className="help-group"
                aria-labelledby={headId}
              >
                <h4 className="help-group-title" id={headId}>
                  {g.title}
                </h4>
                <ul className="help-list">
                  {g.tours.map((t) => {
                    const hasParts = tourChapters(t).length > 0;
                    const shown = parts === t.id;
                    const partsId = `${uid}-parts-${t.id}`;
                    return (
                      <li key={t.id} className="help-row">
                        <button
                          type="button"
                          className="help-item"
                          onClick={() => begin(t.id)}
                        >
                          <TourMark tour={t} />
                          <span className="help-item-text">
                            <strong>{t.title}</strong>
                            <small>{tourLength(t)}</small>
                          </span>
                          {tourDone(state, t.id) ? <DoneMark /> : null}
                        </button>
                        {hasParts ? (
                          <button
                            type="button"
                            className="help-disclose"
                            aria-expanded={shown}
                            aria-controls={partsId}
                            aria-label={`Parts of the ${t.title} tour`}
                            title="Show its parts"
                            onClick={() => setParts(shown ? null : t.id)}
                          >
                            <Icon name="chevron" />
                          </button>
                        ) : null}
                        {hasParts && shown ? chapterList(t, partsId) : null}
                      </li>
                    );
                  })}
                </ul>
              </section>
            );
          })}
        </div>
        <div className="help-panel-foot">
          <Link
            href="/settings/help"
            className="help-all"
            onClick={() => hide()}
          >
            All guides
            <Icon name="chevron" />
          </Link>
          <p className="help-tip">
            In a tour: <kbd>→</kbd> / <kbd>←</kbd> to move, <kbd>Esc</kbd> to
            close.
          </p>
        </div>
      </div>
    </div>
  );
}
