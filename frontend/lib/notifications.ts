// Notifications: things the app tells people after the fact (a Sound effect or Music clip charged extra for its
// length, a balance below zero, a Sound effect or Music generation that failed). <NotificationsBell/> in the top
// bar lists them; a new one also shows a short toast.
//
// Kept in this browser, per user and per organization (adcuesta:<userId>:<orgId>:notifications, as lib/store.ts),
// newest first, deduplicated by a stable id and capped at NOTIFICATION_CAP. They come only from data the API
// already returns: GET /credits/balance (last_overage, a balance below zero) and the jobs lib/jobs.ts already
// follows (job-finished). The top half is pure, so `pnpm test` can load it directly.

import { useSyncExternalStore } from "react";
import {
  AUDIO_PAGES,
  audioFailureText,
  balanceNegative,
  negativeBalanceText,
} from "./audio";
import { emit, on } from "./bus";
import { currentOrgId, getMe } from "./org";
import { toast } from "./toast";

export type NotificationKind = "overage" | "negative" | "failed";

export type AppNotification = {
  /** Stable: overage:<job_id>, negative:<job_id>, failed:<job_id>. */
  id: string;
  kind: NotificationKind;
  text: string;
  /** ISO time of what it is about (the charge, the failure). */
  created_at: string;
  read: boolean;
  link?: { href: string; label: string };
};

export const NOTIFICATION_CAP = 50;

const KINDS: NotificationKind[] = ["overage", "negative", "failed"];

/** An integer credit amount as a bigint, or null when it is not one. */
const toCredits = (value: unknown): bigint | null => {
  if (typeof value === "bigint") return value;
  if (typeof value === "number")
    return Number.isInteger(value) ? BigInt(value) : null;
  const s = String(value ?? "").trim();
  return /^-?\d+$/.test(s) ? BigInt(s) : null;
};

const CLIPS: Record<string, string> = {
  sfx: AUDIO_PAGES.sfx.clip,
  bgm: AUDIO_PAGES.music.clip,
};
const PAGES: Record<string, string> = {
  sfx: `/${AUDIO_PAGES.sfx.kind}`,
  bgm: `/${AUDIO_PAGES.music.kind}`,
};

const time = (value: unknown, fallback: string) => {
  const s = String(value ?? "");
  return s && !Number.isNaN(Date.parse(s)) ? s : fallback;
};
const ms = (n: AppNotification) => Date.parse(n.created_at) || 0;

// ---------------------------------------------------------------------------
// The list: pure

/**
 * Adds `incoming` to `list`: an id already there keeps its entry (and its read state), the rest come in unread,
 * newest first, at most `cap`. `added` is what is new and kept.
 */
export function addNotifications(
  list: AppNotification[],
  incoming: (AppNotification | null | undefined)[],
  cap = NOTIFICATION_CAP,
): { list: AppNotification[]; added: AppNotification[] } {
  const known = new Set(list.map((n) => n.id));
  const fresh: AppNotification[] = [];
  for (const n of incoming) {
    if (!n || known.has(n.id)) continue;
    known.add(n.id);
    fresh.push({ ...n, read: false });
  }
  if (!fresh.length) return { list, added: [] };
  const next = [...list, ...fresh].sort((a, b) => ms(b) - ms(a)).slice(0, cap);
  const kept = new Set(next.map((n) => n.id));
  return { list: next, added: fresh.filter((n) => kept.has(n.id)) };
}

/** Marks these ids read, or every one when `ids` is left out. The same list when nothing changes. */
export function markRead(
  list: AppNotification[],
  ids?: string[],
): AppNotification[] {
  const only = ids ? new Set(ids) : null;
  if (!list.some((n) => !n.read && (!only || only.has(n.id)))) return list;
  return list.map((n) =>
    !n.read && (!only || only.has(n.id)) ? { ...n, read: true } : n,
  );
}

export const unreadCount = (list: AppNotification[]) =>
  list.filter((n) => !n.read).length;

/** "1 new notification", "3 new notifications"; null when none are unread. */
export const unreadText = (unread: number) =>
  unread > 0 ? `${unread} new notification${unread === 1 ? "" : "s"}` : null;

/** The bell's accessible name: "Notifications, 2 unread". */
export const bellLabel = (unread: number) =>
  unread > 0 ? `Notifications, ${unread} unread` : "Notifications";

// ---------------------------------------------------------------------------
// Saved per user and organization: pure, with the storage passed in

export const notificationsKey = (userId: string, orgId: string) =>
  `adcuesta:${userId}:${orgId}:notifications`;

type Storage = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
};

const valid = (n: any): n is AppNotification =>
  n &&
  typeof n.id === "string" &&
  typeof n.text === "string" &&
  typeof n.created_at === "string" &&
  KINDS.includes(n.kind);

/** The saved list, or [] when there is none or it cannot be read. */
export function loadNotifications(
  storage: Storage | null | undefined,
  key: string,
): AppNotification[] {
  try {
    const raw = storage?.getItem(key);
    const data = raw ? JSON.parse(raw) : [];
    return Array.isArray(data)
      ? data
          .filter(valid)
          .map((n) => ({ ...n, read: n.read === true }))
          .slice(0, NOTIFICATION_CAP)
      : [];
  } catch {
    return [];
  }
}

export function saveNotifications(
  storage: Storage | null | undefined,
  key: string,
  list: AppNotification[],
) {
  try {
    storage?.setItem(key, JSON.stringify(list.slice(0, NOTIFICATION_CAP)));
  } catch {
    /* storage full or disabled */
  }
}

// ---------------------------------------------------------------------------
// Where they come from: pure

type Overage = {
  job_id?: unknown;
  service?: unknown;
  credits?: unknown;
  created_at?: unknown;
};

/** The extra-length charge GET /credits/balance reports (last_overage), or null when there is none. */
export function overageNotification(
  o: Overage | null | undefined,
  now = new Date().toISOString(),
): AppNotification | null {
  const extra = toCredits(o?.credits);
  if (!o?.job_id || extra == null || extra <= BigInt(0)) return null;
  const clip = CLIPS[String(o.service)] ?? "Sound effect or Music";
  return {
    id: `overage:${o.job_id}`,
    kind: "overage",
    text: `A ${clip} clip came out longer than reserved, so ${extra.toLocaleString()} more credits were charged.`,
    created_at: time(o.created_at, now),
    read: false,
    link: { href: "/clips", label: "Go to Audio clips" },
  };
}

/** A balance below zero, said in full (why and what to do), or null when it is not below zero. */
export function negativeNotification(
  balance: { available?: unknown; last_overage?: Overage | null } | null,
  now = new Date().toISOString(),
): AppNotification | null {
  if (!balance || !balanceNegative(balance.available)) return null;
  const o = balance.last_overage;
  return {
    id: `negative:${o?.job_id ?? "balance"}`,
    kind: "negative",
    text: negativeBalanceText(balance),
    created_at: time(o?.created_at, now),
    read: false,
    link: { href: "/settings/credits", label: "See credits" },
  };
}

/** What a balance (GET /credits/balance) has to say: the last extra charge and a balance below zero. */
export function balanceNotifications(
  balance: { available?: unknown; last_overage?: Overage | null } | null,
  now = new Date().toISOString(),
): AppNotification[] {
  if (!balance) return [];
  return [
    overageNotification(balance.last_overage, now),
    negativeNotification(balance, now),
  ].filter((n): n is AppNotification => n != null);
}

/**
 * A Sound effect or Music job that ended FAILED: "Your Music generation failed. Your 2,567 credits were
 * returned." Null for every other job.
 */
export function failedJobNotification(
  job: {
    id?: unknown;
    service?: unknown;
    status?: unknown;
    reserved_credits?: unknown;
    error_code?: unknown;
    finished_at?: unknown;
  } | null,
  now = new Date().toISOString(),
): AppNotification | null {
  const clip = CLIPS[String(job?.service)];
  if (!job?.id || !clip || job.status !== "FAILED") return null;
  const held = toCredits(job.reserved_credits);
  const returned =
    held != null && held > BigInt(0)
      ? `Your ${held.toLocaleString()} credits were returned.`
      : "Your credits were returned.";
  const paused = audioFailureText(job);
  return {
    id: `failed:${job.id}`,
    kind: "failed",
    text: `Your ${clip} generation failed.${paused ? ` ${paused}` : ""} ${returned}`,
    created_at: time(job.finished_at, now),
    read: false,
    link: {
      href: PAGES[String(job.service)],
      label: `Go to ${AUDIO_PAGES[job.service === "bgm" ? "music" : "sfx"].title}`,
    },
  };
}

const RANK: Record<NotificationKind, number> = {
  negative: 0,
  failed: 1,
  overage: 2,
};

/** The one to toast when several arrive together: a balance below zero first (it also says why). */
export const toastPick = (added: AppNotification[]) =>
  [...added].sort((a, b) => RANK[a.kind] - RANK[b.kind])[0] ?? null;

// ---------------------------------------------------------------------------
// The live list for the signed-in user and current organization

let items: AppNotification[] = [];
let scope: string | null = null;
// The first balance after sign-in or an org switch only fills the list: what happened while the app was closed
// waits behind the bell instead of toasting.
let seeded = false;
const subs = new Set<() => void>();
const changed = () => subs.forEach((fn) => fn());

const browserStorage = () => {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
};

/** Follows the signed-in user and org: loads their list when either changes. */
function syncScope() {
  const user = getMe()?.user?.id;
  const org = currentOrgId();
  const next = user && org ? notificationsKey(user, org) : null;
  if (next === scope) return;
  scope = next;
  seeded = false;
  items = next ? loadNotifications(browserStorage(), next) : [];
  changed();
}

function receive(incoming: (AppNotification | null)[], fromBalance: boolean) {
  syncScope();
  if (!scope) return;
  const { list, added } = addNotifications(items, incoming);
  const quiet = fromBalance && !seeded;
  if (fromBalance) seeded = true;
  if (!added.length) return;
  items = list;
  saveNotifications(browserStorage(), scope, items);
  changed();
  const pick = toastPick(added);
  if (pick && !quiet)
    toast(pick.text, {
      timeout: 6000,
      icon: "bell",
      dismissible: true,
      action: {
        label: "View",
        onClick: () => emit("notifications-open"),
      },
    });
}

/** Marks every notification read (the panel was opened). */
export function markAllRead() {
  syncScope();
  const next = markRead(items);
  if (next === items) return;
  items = next;
  if (scope) saveNotifications(browserStorage(), scope, items);
  changed();
}

const EMPTY: AppNotification[] = [];
/** The current list, newest first; re-renders when it changes. */
export function useNotifications() {
  return useSyncExternalStore(
    (fn) => {
      subs.add(fn);
      return () => subs.delete(fn);
    },
    () => items,
    () => EMPTY,
  );
}

if (typeof window !== "undefined") {
  on("balance", (b) => receive(balanceNotifications(b), true));
  on("job-finished", (job) => receive([failedJobNotification(job)], false));
  on("org-changed", syncScope);
}
