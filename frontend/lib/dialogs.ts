// confirmDialog() and promptDialog() return Promises, like the original; <SystemDialogs/> in the shell draws them.

import { useSyncExternalStore } from "react";

export type ConfirmRequest = {
  kind: "confirm";
  title: string;
  text: string;
  ok: string;
  tone: "primary" | "danger";
  /** Points shown under the text, e.g. what will be deleted. */
  list: string[];
  /** The button focused when the dialog opens. "cancel" for actions that cannot be undone. */
  focus: "ok" | "cancel";
  resolve: (ok: boolean) => void;
};
export type PromptRequest = {
  kind: "prompt";
  title: string;
  label: string;
  value: string;
  ok: string;
  placeholder: string;
  error: string;
  resolve: (text: string | null) => void;
};

let current: ConfirmRequest | PromptRequest | null = null;
const subs = new Set<() => void>();
const set = (req: typeof current) => {
  current = req;
  subs.forEach((fn) => fn());
};

export function confirmDialog({
  title,
  text,
  ok = "Delete",
  tone = "danger",
  list = [],
  focus = "ok",
}: {
  title: string;
  text: string;
  ok?: string;
  tone?: ConfirmRequest["tone"];
  list?: string[];
  focus?: ConfirmRequest["focus"];
}): Promise<boolean> {
  return new Promise((resolve) =>
    set({
      kind: "confirm",
      title,
      text,
      ok,
      tone,
      list,
      focus,
      resolve: (v) => {
        set(null);
        resolve(v);
      },
    }),
  );
}

/** Ask for a short piece of text (e.g. a name). Resolves to the trimmed text, or null if cancelled. */
export function promptDialog({
  title,
  label = "Name",
  value = "",
  ok = "Save",
  placeholder = "",
  error = "",
}: {
  title: string;
  label?: string;
  value?: string;
  ok?: string;
  placeholder?: string;
  error?: string;
}): Promise<string | null> {
  return new Promise((resolve) =>
    set({
      kind: "prompt",
      title,
      label,
      value,
      ok,
      placeholder,
      error,
      resolve: (v) => {
        set(null);
        resolve(v);
      },
    }),
  );
}

/** The open request, or null (for tests and non-React callers). */
export const currentDialog = () => current;

export function useSystemDialog() {
  return useSyncExternalStore(
    (fn) => {
      subs.add(fn);
      return () => subs.delete(fn);
    },
    () => current,
    () => null,
  );
}
