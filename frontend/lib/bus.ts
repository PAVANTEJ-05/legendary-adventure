// Tiny event bus so pages can react to shared changes (org, projects, voices, jobs, balance).
// Events: org-changed, catalog, projects, current-project, clips-moved, clips-changed, voices, use-voice,
// reuse-job, job-accepted, job-update, job-finished, active-jobs, balance, reload-projects, design-prefill.

import { useEffect, useRef } from "react";

type Listener = (payload?: any) => void;
const listeners = new Map<string, Set<Listener>>();

export function on(event: string, fn: Listener) {
  if (!listeners.has(event)) listeners.set(event, new Set());
  listeners.get(event)!.add(fn);
  return () => {
    listeners.get(event)?.delete(fn);
  };
}

export function emit(event: string, payload?: unknown) {
  for (const fn of [...(listeners.get(event) || [])]) {
    try {
      fn(payload);
    } catch (err) {
      console.error(err);
    }
  }
}

/** Subscribe a component to an event for as long as it is mounted. fn may change on every render. */
export function useOn(event: string, fn: Listener) {
  const ref = useRef(fn);
  useEffect(() => {
    ref.current = fn;
  });
  useEffect(() => on(event, (p) => ref.current(p)), [event]);
}
