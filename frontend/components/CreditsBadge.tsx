"use client";

// The credit pill in the top bar and its hover card: balance, held credits and the last few ledger entries.
// The card opens on hover and on keyboard focus, and while a tour step points into it (the tour sets
// data-tour-open on the pill; the rule is in app/help.css). A balance below zero is marked on the pill.
// Extra-length charges (last_overage) and why the balance is below zero are notifications (the bell next to it,
// lib/notifications.ts); the card only points at them while some are unread.

import Link from "next/link";
import { useReducer } from "react";
import { fmtCredits } from "@/lib/api";
import { balanceNegative, creditsCardNote } from "@/lib/audio";
import { emit } from "@/lib/bus";
import { SUPPORTS } from "@/lib/config";
import { LEDGER_LABELS, deltaText, useCredits } from "@/lib/credits";
import { fullTime, relTime } from "@/lib/format";
import { unreadCount, unreadText, useNotifications } from "@/lib/notifications";
import { FadedText, cx } from "./ui";

export default function CreditsBadge() {
  const { balance, recent } = useCredits();
  // Re-render the card when it opens, so the relative times are fresh.
  const [, refresh] = useReducer((n: number) => n + 1, 0);

  const available = balance?.available;
  const held = balance?.reserved ?? 0;
  const hasHeld = Number(held) > 0;
  const negative = balanceNegative(available);
  const pointer = unreadText(unreadCount(useNotifications()));

  return (
    <div
      className={cx("credits", hasHeld && "holding", negative && "negative")}
      id="credits"
      data-tour="credits-pill"
      onMouseEnter={refresh}
    >
      <button
        type="button"
        className="credits-btn"
        aria-describedby="credits-card"
        id="credits-btn"
        onFocus={refresh}
      >
        <svg>
          <use href="#i-coin" />
        </svg>
        <span className="credits-num" id="credits-balance">
          {balance ? fmtCredits(available) : "–"}
        </span>
        <span className="credits-unit">credits</span>
      </button>
      <div
        className="credits-card"
        id="credits-card"
        role="tooltip"
        data-tour="credits-card"
      >
        <div className="cc-row cc-balance" data-tour="credits-card-balance">
          <span>Available</span>
          <strong className={negative ? "negative" : ""}>
            {balance ? fmtCredits(available) : "–"}
          </strong>
        </div>
        <div className="cc-row" data-tour="credits-card-held">
          <span>Reserved</span>
          <strong className={hasHeld ? "held" : ""}>{fmtCredits(held)}</strong>
        </div>
        <p className="cc-note" data-tour="credits-card-note">
          {creditsCardNote(balance)}
        </p>
        {pointer ? (
          <p className="cc-pointer" id="credits-pointer">
            <button
              type="button"
              className="link"
              onClick={() => emit("notifications-open")}
            >
              {pointer}
            </button>
          </p>
        ) : null}
        <div className="cc-activity" data-tour="credits-card-activity">
          {SUPPORTS.creditHistory ? (
            <h3 className="cc-title">Recent activity</h3>
          ) : (
            <FadedText text="Recent activity" as="h3" className="cc-title" />
          )}
          {SUPPORTS.creditHistory ? (
            recent.length ? (
              <ul className="tx-list">
                {recent.map((e: any, i: number) => (
                  <li key={e.id ?? i} className="tx">
                    <span className="tx-label">
                      {LEDGER_LABELS[e.kind] || e.kind}
                      <time
                        dateTime={e.created_at}
                        title={fullTime(e.created_at)}
                      >
                        {relTime(e.created_at)}
                      </time>
                    </span>
                    <span
                      className={`tx-amount ${Number(e.available_delta) > 0 ? "in" : "out"}`}
                    >
                      {deltaText(e)}
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="cc-note">No activity yet.</p>
            )
          ) : (
            <FadedText
              text="Credit history is not available yet."
              as="p"
              className="cc-note"
            />
          )}
          <p>
            <Link href="/settings/credits">
              {SUPPORTS.creditHistory
                ? "See all credit activity"
                : "See credits"}
            </Link>
          </p>
        </div>
      </div>
    </div>
  );
}
