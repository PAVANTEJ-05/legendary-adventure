"use client";

// The bell in the top bar, next to the credits pill: an unread count and a small panel listing notifications
// (lib/notifications.ts), newest first. Opening the panel marks them read; the ones that were unread keep a dot
// until it closes (one that arrives while it is open is marked read when it closes). Escape, a click outside or tabbing away closes it, and focus goes back to the bell.

import Link from "next/link";
import { useEffect, useId, useRef, useState } from "react";
import { useOn } from "@/lib/bus";
import { fullTime, relTime } from "@/lib/format";
import {
  bellLabel,
  markAllRead,
  unreadCount,
  useNotifications,
  type AppNotification,
} from "@/lib/notifications";
import { Icon, cx } from "./ui";

const ICONS: Record<AppNotification["kind"], string> = {
  overage: "coin",
  negative: "alert",
  failed: "alert",
};

export default function NotificationsBell() {
  const list = useNotifications();
  const unread = unreadCount(list);
  const [open, setOpen] = useState(false);
  // The ids that were unread when the panel opened: still marked new while it is open.
  const [fresh, setFresh] = useState<Set<string>>(new Set());
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const titleId = useId();

  function show() {
    setFresh(new Set(list.filter((n) => !n.read).map((n) => n.id)));
    setOpen(true);
    markAllRead();
  }
  function hide(refocus = false) {
    setOpen(false);
    markAllRead(); // also any that arrived while it was open
    if (refocus) button.current?.focus();
  }

  // A toast's "View" opens the panel.
  useOn("notifications-open", show);

  // Focus the panel when it opens, so a screen reader reads it and Tab moves through its links.
  useEffect(() => {
    if (open) panel.current?.focus();
  }, [open]);

  // Close on a click outside.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (root.current?.contains(e.target as Node)) return;
      setOpen(false);
      markAllRead();
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [open]);

  return (
    <div
      className="notif"
      ref={root}
      onKeyDown={(e) => {
        if (e.key === "Escape" && open) {
          e.stopPropagation();
          hide(true);
        }
      }}
      onBlur={(e) => {
        if (open && !root.current?.contains(e.relatedTarget as Node | null))
          hide();
      }}
    >
      <button
        type="button"
        ref={button}
        className={cx("notif-btn", unread > 0 && "has-unread")}
        id="notif-btn"
        aria-label={bellLabel(unread)}
        aria-expanded={open}
        aria-controls="notif-panel"
        aria-haspopup="dialog"
        onClick={() => (open ? hide() : show())}
      >
        <Icon name="bell" />
        {unread ? (
          <span className="notif-count" id="notif-count" aria-hidden="true">
            {unread > 9 ? "9+" : unread}
          </span>
        ) : null}
      </button>
      <div
        className="notif-panel"
        id="notif-panel"
        role="dialog"
        aria-labelledby={titleId}
        tabIndex={-1}
        ref={panel}
        hidden={!open}
      >
        <h3 className="notif-title" id={titleId}>
          Notifications
        </h3>
        {list.length ? (
          <ul className="notif-list">
            {list.map((n) => {
              const isNew = fresh.has(n.id) || !n.read;
              return (
                <li
                  key={n.id}
                  className={cx(
                    "notif-item",
                    `notif-${n.kind}`,
                    isNew && "is-new",
                  )}
                >
                  <Icon name={ICONS[n.kind]} className="notif-icon" />
                  <div className="notif-body">
                    <p className="notif-text">
                      {isNew ? <span className="sr-only">New: </span> : null}
                      {n.text}
                    </p>
                    <div className="notif-meta">
                      <time
                        dateTime={n.created_at}
                        title={fullTime(n.created_at)}
                      >
                        {relTime(n.created_at)}
                      </time>
                      {n.link ? (
                        <Link href={n.link.href} onClick={() => hide()}>
                          {n.link.label}
                        </Link>
                      ) : null}
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="cc-note">No notifications yet.</p>
        )}
      </div>
    </div>
  );
}
