"use client";

// Small building blocks shared by every page. They render the same markup and classes as the original app,
// so app/globals.css styles them unchanged.

import {
  useEffect,
  useRef,
  type ElementType,
  type ReactNode,
  type MouseEvent,
} from "react";
import { inTourUi } from "@/lib/tour";

/** Join class names, skipping empty ones. */
export const cx = (...names: (string | false | null | undefined)[]) =>
  names.filter(Boolean).join(" ");

/** <Icon name="play" /> draws #i-play from the sprite in app/layout.tsx. */
export function Icon({
  name,
  className,
}: {
  name: string;
  className?: string;
}) {
  return (
    <svg aria-hidden="true" className={className}>
      <use href={`#i-${name}`} />
    </svg>
  );
}

// ---------------------------------------------------------------------------
// Faded: features the backend cannot serve yet stay visible, cannot be used and say why on hover.

export const NOT_YET = "Not available yet";

/**
 * Props for a faded element: <button className={cx("btn", off && "unavailable")} disabled={off} {...fade(off)}>.
 * Add the "unavailable" class and disable form controls yourself; this adds aria-disabled and the hover text.
 */
export const fade = (faded: boolean, reason = NOT_YET) =>
  faded ? { "aria-disabled": true as const, title: reason } : {};

/** A faded placeholder in place of data the backend does not return yet. */
export function FadedText({
  text,
  as: Tag = "span",
  className = "",
}: {
  text: ReactNode;
  as?: ElementType;
  className?: string;
}) {
  return (
    <Tag className={cx("unavailable", className)} title={NOT_YET}>
      {text}
    </Tag>
  );
}

// ---------------------------------------------------------------------------
// Overflow menu: <details class="menu">. Items: [label, onClick, tone?, { checked }?], "-" for a divider,
// or { heading } for a small group title. A click outside closes it, except a click on the tour overlay (a tour step
// may be showing it). `tour` names its anchors for the guided tours: the <summary> gets data-tour={tour} and the
// item list data-tour={`${tour}-menu`}.

export type MenuItem =
  | "-"
  | { heading: string }
  | [ReactNode, () => void, string?, { checked?: boolean }?];

if (typeof document !== "undefined") {
  document.addEventListener("click", (e) => {
    if (inTourUi(e.target)) return;
    for (const m of document.querySelectorAll<HTMLDetailsElement>(
      "details.menu[open]",
    )) {
      if (!m.contains(e.target as Node)) m.open = false;
    }
  });
}

export function Menu({
  items,
  label = "More actions",
  icon = "more",
  text = "",
  className,
  disabled,
  title,
  tour,
}: {
  items: MenuItem[];
  label?: string;
  icon?: string;
  text?: ReactNode;
  className?: string;
  disabled?: boolean;
  title?: string;
  /** The data-tour name of the summary; the item list is `${tour}-menu`. */
  tour?: string;
}) {
  const ref = useRef<HTMLDetailsElement>(null);
  return (
    <details
      ref={ref}
      className={cx("menu", className)}
      aria-disabled={disabled || undefined}
      title={title}
    >
      <summary
        className={cx("btn btn-sm btn-quiet", !text && "btn-icon")}
        aria-label={label}
        title={label}
        data-tour={tour}
      >
        <Icon name={icon} />
        {text}
      </summary>
      <div
        className="menu-pop"
        role="menu"
        data-tour={tour ? `${tour}-menu` : undefined}
      >
        {items.map((item, i) => {
          if (item === "-")
            return <div key={i} className="menu-sep" role="separator" />;
          if ("heading" in item)
            return (
              <div key={i} className="menu-heading">
                {item.heading}
              </div>
            );
          const [itemLabel, fn, tone, opts = {}] = item;
          return (
            <button
              key={i}
              type="button"
              role={opts.checked ? "menuitemradio" : "menuitem"}
              className={tone || ""}
              aria-checked={opts.checked ? "true" : undefined}
              disabled={opts.checked || disabled || undefined}
              onClick={() => {
                if (ref.current) ref.current.open = false;
                fn();
              }}
            >
              {itemLabel}
              {opts.checked ? <Icon name="check" className="mi-check" /> : ""}
            </button>
          );
        })}
      </div>
    </details>
  );
}

// ---------------------------------------------------------------------------
// Modal dialog on the native <dialog>. A click on the backdrop or on any [data-close] element closes it.

export function Dialog({
  id,
  open,
  onClose,
  className,
  labelledBy,
  children,
}: {
  id: string;
  open: boolean;
  onClose: () => void;
  className?: string;
  labelledBy?: string;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dlg = ref.current;
    if (!dlg) return;
    if (open && !dlg.open) dlg.showModal();
    if (!open && dlg.open) dlg.close();
  }, [open]);
  const onClick = (e: MouseEvent<HTMLDialogElement>) => {
    const target = e.target as HTMLElement;
    if (target === ref.current || target.closest("[data-close]"))
      ref.current?.close();
  };
  return (
    <dialog
      ref={ref}
      id={id}
      className={className}
      aria-labelledby={labelledBy}
      onClose={onClose}
      onClick={onClick}
    >
      {children}
    </dialog>
  );
}
