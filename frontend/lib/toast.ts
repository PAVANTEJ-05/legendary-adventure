// Toasts: toast('Saved.') from anywhere; <Toasts/> in the shell draws them.

import { useSyncExternalStore } from "react";
import { errorText } from "./api";

export type ToastItem = {
  id: number;
  message: string;
  type: "info" | "error";
  action?: { label: string; onClick: () => void };
};

let items: ToastItem[] = [];
let nextId = 1;
const subs = new Set<() => void>();
const changed = () => subs.forEach((fn) => fn());

export function dismissToast(id: number) {
  items = items.filter((t) => t.id !== id);
  changed();
}

export function toast(
  message: string,
  {
    type = "info",
    action,
    timeout = 5000,
  }: {
    type?: "info" | "error";
    action?: ToastItem["action"];
    timeout?: number;
  } = {},
) {
  const item: ToastItem = { id: nextId++, message, type, action };
  items = [...items, item];
  changed();
  const ttl = type === "error" ? Math.max(timeout, 8000) : timeout;
  setTimeout(() => dismissToast(item.id), ttl);
  return item.id;
}

export function errorToast(err: any, fallback = "Something went wrong.") {
  if (err?.name === "AbortError") return;
  toast(err ? errorText(err) : fallback, { type: "error" });
}

const EMPTY: ToastItem[] = [];
export function useToasts() {
  return useSyncExternalStore(
    (fn) => {
      subs.add(fn);
      return () => subs.delete(fn);
    },
    () => items,
    () => EMPTY,
  );
}
