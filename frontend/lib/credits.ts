// Credit balance (top right) and what the Credits tab needs. Credits are decimal strings from the server.
// <CreditsBadge/> draws the pill and its card; SettingsPage draws the ledger.

import { useSyncExternalStore } from "react";
import { api, fmtCredits } from "./api";
import { emit, on } from "./bus";
import { orgPath } from "./org";
import { SUPPORTS } from "./config";

export const LEDGER_LABELS: Record<string, string> = {
  GRANT: "Credits added",
  RESERVE: "Held for generation",
  SETTLE: "Charged",
  RELEASE: "Returned",
  ADJUST: "Adjustment",
  OVERAGE: "Extra length charged", // a Sound effect or Music clip longer than its hold
};
export { NO_CREDITS } from "./audio";

// balance: { available, reserved, last_overage }. available may be below zero ("-550") after an extra-length charge
// the org could not cover; last_overage is null or the last such charge in 30 days ({ job_id, service, credits,
// created_at }). lib/audio.ts balanceNegative(), balanceNotes() and generationBlock() read it, and
// lib/notifications.ts turns it into notifications (on the "balance" event).
type CreditsState = { balance: any | null; recent: any[] };

let state: CreditsState = { balance: null, recent: [] };
const subs = new Set<() => void>();
function setState(next: CreditsState) {
  state = next;
  subs.forEach((fn) => fn());
}

export const getBalance = () => state.balance;
export const getRecent = () => state.recent;

export async function loadBalance() {
  try {
    const [b, ledger] = await Promise.all([
      api(orgPath("/credits/balance")),
      SUPPORTS.creditHistory
        ? api(orgPath("/credits/ledger?limit=3"))
        : { items: [] },
    ]);
    setState({ balance: b, recent: ledger.items });
    emit("balance", b);
  } catch {
    /* the pill keeps its last value */
  }
  return state.balance;
}

export const deltaText = (e: any) => {
  // A charge comes out of the held credits, so its size is the change in reserved.
  if (e.kind === "SETTLE")
    return fmtCredits(Math.abs(Number(e.reserved_delta)));
  const n = Number(e.available_delta);
  return n ? `${n > 0 ? "+" : "−"}${fmtCredits(Math.abs(n))}` : fmtCredits(0);
};

const EMPTY: CreditsState = { balance: null, recent: [] };
/** { balance, recent } for components; re-renders on every load and on reset. */
export function useCredits() {
  return useSyncExternalStore(
    (fn) => {
      subs.add(fn);
      return () => subs.delete(fn);
    },
    () => state,
    () => EMPTY,
  );
}

// Module-level listeners, like initCredits() in the original.
if (typeof window !== "undefined") {
  on("job-accepted", loadBalance);
  on("job-finished", loadBalance);
  on("org-changed", () => {
    setState({ balance: null, recent: [] });
    loadBalance();
  });
  window.addEventListener("focus", () => {
    if (state.balance) loadBalance();
  });
}
