// Voice catalog (your voices + library) and the voice picker request.
// The library and its preview files come from GET /v1/catalog/voices. "Your voices" come from
// GET /v1/orgs/:orgId/voices (docs/plans/phase-6-voice-design.md, API contract): the org's designed voices plus the
// Studio (global) voices every org can use. The server owns their state (candidate, active, trashed), so picking a
// variant, renaming, Trash and the keep-alive are API calls here. Shown only when the catalog enables voice_design.
// The voice list is components/VoiceBrowser.tsx; the picker dialog is components/VoicePicker.tsx.

import { useSyncExternalStore } from "react";
import { api } from "./api";
import { emit, on } from "./bus";
import { canUseVoiceLibrary } from "./config";
import { currentOrgId, getMe, orgPath } from "./org";
import { getModels, isEnabled } from "./catalog";
import { stopAll } from "./player";
import { toast, errorToast } from "./toast";
import { confirmDialog, promptDialog } from "./dialogs";
import { languageName } from "./format";
import { TRASH_DAYS, designLimits, pickPlan, type ServerVoice } from "./design";

export type { ServerVoice } from "./design";

export type Voice = {
  id: string; // what TTS sends as voice_id: a library id ("Kore") or a designed voice's provider id ("voice_...")
  name: string;
  designed: boolean;
  type: string;
  classic: boolean;
  description: string;
  lang: string;
  accent: string;
  gender: string;
  pitch: string;
  persona: string;
  context: string;
  model: string;
  expires: string | null;
  sample: string | null;
  /** The server's record for designed and Studio voices; null for library voices. */
  server: ServerVoice | null;
};

/** Tabs to offer: "Your voices" only when Voice design is available. */
export const voiceTabs = () =>
  isEnabled("voice_design") ? ["designed", "library"] : ["library"];

export type VoiceList = {
  active: ServerVoice[]; // usable: the org's voices and the Studio voices
  candidates: ServerVoice[]; // variants waiting for a pick
  trashed: ServerVoice[];
  count: number; // the org's stored voices, toward org_voice_cap
  cap: number | null;
};

const state: {
  designed: Voice[] | null; // usable designed and Studio voices, normalized for the picker
  list: VoiceList | null;
  library: Voice[] | null;
  designedError: any;
  libraryError: any;
  pending: {
    library?: Promise<Voice[]> | null;
    designed?: Promise<Voice[]> | null;
  };
} = {
  designed: null,
  list: null,
  library: null,
  designedError: null,
  libraryError: null,
  pending: {},
};

// Voices belong to an organization: forget them when it changes.
on("org-changed", () => {
  state.designed = null;
  state.list = null;
  state.designedError = null;
  state.pending.designed = null;
  emit("voices", { source: "designed" });
});

export function normalize(v: any): Voice {
  const designed = v.type === "prompted" || v.type === "replicated";
  return {
    id: v.id,
    name: v.display_name || v.name || v.id,
    designed,
    type: v.type,
    classic: v.collection
      ? v.collection === "classic"
      : !designed && !String(v.id).includes("-"),
    description: designed
      ? v.prompted?.input ||
        (v.type === "replicated" ? "Replicated from an audio sample." : "")
      : v.description || "",
    lang: v.language_code || "",
    accent: v.accent || "",
    gender: v.gender || "",
    pitch: v.pitch || "",
    persona: v.persona || "",
    context: v.context || "",
    model: (v.model || "").replace("models/", ""),
    expires: v.expire_time || null,
    sample: v.sample_url || null,
    server: null,
  };
}

/** A voice from GET .../voices, in the shape the picker and Speak use. Its id is the provider voice id. */
export function fromServer(v: ServerVoice): Voice {
  return {
    id: v.voice_id,
    name: v.name,
    designed: true,
    type: "prompted",
    classic: false,
    description: v.description || "",
    lang: v.language_code || "",
    accent: "",
    gender: v.gender || "",
    pitch: "",
    persona: "",
    context: "",
    model: "",
    expires: v.expires_at,
    sample: null,
    server: v,
  };
}

export function getDesigned() {
  return state.designed;
}

/** Your voices by state, with the quota, or null before the first load. */
export function getVoiceList() {
  return state.list;
}

export const isAdmin = () => getMe()?.user?.is_admin === true;

export function getLibrary() {
  return state.library;
}

/** Load errors, for the voice list's error panel. */
export function getLoadErrors() {
  return { designed: state.designedError, library: state.libraryError };
}

/** "Try again" on the library error panel. */
export function retryLibrary() {
  state.libraryError = null;
  return loadLibrary();
}

const EMPTY_LIST: VoiceList = {
  active: [],
  candidates: [],
  trashed: [],
  count: 0,
  cap: null,
};

/** Split GET .../voices answers (one per status) into the list. Purge-pending voices are not shown. */
export function voiceListOf(
  pages: {
    voices?: ServerVoice[];
    org_voice_count?: number;
    org_voice_cap?: number;
  }[],
): VoiceList {
  const seen = new Map<string, ServerVoice>();
  for (const p of pages) for (const v of p.voices || []) seen.set(v.id, v);
  const all = [...seen.values()];
  const by = (status: ServerVoice["status"]) =>
    all.filter((v) => v.status === status);
  const newest = (a: ServerVoice, b: ServerVoice) =>
    Date.parse(b.created_at) - Date.parse(a.created_at);
  const counted = pages.find((p) => p.org_voice_count != null);
  const capped = pages.find((p) => p.org_voice_cap != null);
  return {
    // The org's own voices first, then the Studio voices; newest first within each.
    active: by("active").sort(
      (a, b) =>
        Number(a.scope === "global") - Number(b.scope === "global") ||
        newest(a, b),
    ),
    candidates: by("candidate").sort(
      (a, b) =>
        newest(a, b) ||
        String(a.job_id).localeCompare(String(b.job_id)) ||
        (a.ordinal ?? 0) - (b.ordinal ?? 0),
    ),
    trashed: by("trashed").sort(newest),
    count: Number(counted?.org_voice_count ?? 0),
    cap: capped ? Number(capped.org_voice_cap) : null,
  };
}

/**
 * Your voices: GET .../voices once per status (active, candidate, trashed). Refetched on every call, so a page
 * visit shows the server's current state; calls made at the same time share one load.
 */
export async function loadDesigned(): Promise<Voice[]> {
  if (!isEnabled("voice_design")) {
    if (!state.designed) {
      state.designed = [];
      state.list = EMPTY_LIST;
      emit("voices", { source: "designed" });
    }
    return state.designed;
  }
  if (state.pending.designed) return state.pending.designed;
  const org = currentOrgId();
  const load = Promise.all(
    (["active", "candidate", "trashed"] as const).map((status) =>
      api(orgPath(`/voices?status=${status}`)),
    ),
  )
    .then((pages) => {
      if (org !== currentOrgId()) return state.designed || [];
      state.list = voiceListOf(pages);
      state.designed = state.list.active.map(fromServer);
      state.designedError = null;
      emit("voices", { source: "designed" });
      return state.designed;
    })
    .catch((err: any) => {
      state.designedError = err;
      emit("voices", { source: "designed", error: err });
      throw err;
    })
    .finally(() => {
      if (state.pending.designed === load) state.pending.designed = null;
    });
  state.pending.designed = load;
  return load;
}

export async function loadLibrary(): Promise<Voice[]> {
  if (!canUseVoiceLibrary()) return [];
  if (state.library) return state.library;
  if (state.pending.library) return state.pending.library;
  state.pending.library = api("/v1/catalog/voices")
    .then((d: any) => {
      state.library = (d.items as any[])
        .map(normalize)
        .sort(
          (a, b) =>
            Number(b.classic) - Number(a.classic) ||
            a.lang.localeCompare(b.lang) ||
            a.name.localeCompare(b.name, undefined, { numeric: true }),
        );
      state.libraryError = null;
      emit("voices", { source: "library" });
      return state.library;
    })
    .catch((err: any) => {
      state.libraryError = err;
      emit("voices", { source: "library", error: err });
      throw err;
    })
    .finally(() => {
      state.pending.library = null;
    });
  return state.pending.library;
}

/** Look up a voice by ID in either catalog. Case-insensitive for the classic names (e.g. "Kore"). */
export function findVoice(id: string | null | undefined): Voice | null {
  if (!id) return null;
  const lower = String(id).toLowerCase();
  return (
    (state.designed || []).find((v) => v.id === id) ||
    (state.library || []).find(
      (v) => v.id === id || v.id.toLowerCase() === lower,
    ) ||
    null
  );
}

/** The voice's name, or the ID when it is not in either catalog. */
export const voiceName = (id: string | null | undefined) =>
  findVoice(id)?.name || id;

/** "Ember" for one voice, "Host (Ember), Guest (Kore)" for a dialogue. */
export function describeVoices(voices: any[] | null | undefined) {
  if (!voices?.length) return "Unknown voice";
  if (voices.length === 1)
    return voiceName(voices[0].voice_id) || voices[0].speaker;
  return voices
    .map((v) => `${v.speaker} (${voiceName(v.voice_id)})`)
    .join(", ");
}

export function voiceMeta(v: Voice | null | undefined) {
  if (!v) return "";
  if (v.designed) {
    const bits = [
      v.server?.scope === "global" ? "Studio voice" : "Designed voice",
    ];
    if (v.lang) bits.push(languageName(v.lang));
    return bits.join(", ");
  }
  const bits = [v.accent || languageName(v.lang)];
  if (v.gender) bits.push(v.gender);
  if (v.persona) bits.push(v.persona.replace(/\s*\(.*\)$/, ""));
  return bits.filter(Boolean).join(", ");
}

// ---------------------------------------------------------------------------
// Voice actions (API contract). Studio voices are changed through the admin routes, and only by an admin.

export type VoiceAction =
  | "rename"
  | "trash"
  | "restore"
  | "keep"
  | "pick"
  | "preview-url";

/** The request for one action on a voice. */
export function voiceRoute(
  v: Pick<ServerVoice, "id" | "scope">,
  action: VoiceAction,
  { org, admin, name }: { org: string; admin: boolean; name?: string },
): { method: string; path: string; body?: any } {
  const id = encodeURIComponent(v.id);
  const orgVoice = `/v1/orgs/${org}/voices/${id}`;
  if (action === "preview-url")
    return { method: "GET", path: `${orgVoice}/preview-url` };
  if (v.scope === "global") {
    if (!admin || action === "pick")
      throw new Error("Only an admin can change Studio voices.");
    return {
      method: "POST",
      path: `/v1/admin/voices/${id}/${action}`,
      ...(action === "rename" ? { body: { name } } : {}),
    };
  }
  if (action === "rename")
    return { method: "PATCH", path: orgVoice, body: { name } };
  return { method: "POST", path: `${orgVoice}/${action}` };
}

function send(v: ServerVoice, action: VoiceAction, name?: string) {
  const org = currentOrgId();
  if (!org) throw new Error("No organization selected.");
  const { method, path, body } = voiceRoute(v, action, {
    org,
    admin: isAdmin(),
    name,
  });
  return api(path, { method, body });
}

/** The variants of one design job, in order. */
export async function jobVoices(jobId: string): Promise<ServerVoice[]> {
  const data = await api(
    orgPath(`/voices?scope=org&job_id=${encodeURIComponent(jobId)}`),
  );
  return [...(data.voices as ServerVoice[])].sort(
    (a, b) => (a.ordinal ?? 0) - (b.ordinal ?? 0),
  );
}

/** POST pick: keeps this variant; the job's other variants are deleted for good. */
export async function pickVariant(
  v: ServerVoice,
): Promise<{ kept: ServerVoice; deleted_ids: string[] }> {
  const res = await send(v, "pick");
  loadDesigned().catch(() => {});
  return res;
}

export const renameVoice = (v: ServerVoice, name: string) =>
  send(v, "rename", name) as Promise<ServerVoice>;
export const trashVoice = (v: ServerVoice) =>
  send(v, "trash") as Promise<ServerVoice>;
export const restoreVoice = (v: ServerVoice) =>
  send(v, "restore") as Promise<ServerVoice>;
export const keepVoice = (v: ServerVoice) =>
  send(v, "keep") as Promise<ServerVoice>;

/** Ask before a pick. Resolves to true to go ahead. A pick that deletes nothing needs no question. */
export async function confirmPick(
  chosen: ServerVoice,
  candidates: ServerVoice[],
): Promise<boolean> {
  const plan = pickPlan(chosen, candidates);
  if (!plan.others.length) return true;
  return confirmDialog({
    title: plan.title,
    text: plan.text,
    list: plan.list,
    ok: plan.ok,
    focus: "cancel",
  });
}

/** "Keep this one" outside the Design page: confirm, pick, refresh. Resolves to the kept voice or null. */
export async function askPick(
  chosen: ServerVoice,
  candidates: ServerVoice[],
): Promise<ServerVoice | null> {
  if (!(await confirmPick(chosen, candidates))) return null;
  try {
    const { kept, deleted_ids } = await pickVariant(chosen);
    toast(
      deleted_ids.length
        ? `Kept "${kept.name}". The other ${deleted_ids.length === 1 ? "variant was" : `${deleted_ids.length} variants were`} deleted.`
        : `Kept "${kept.name}".`,
    );
    return kept;
  } catch (err) {
    errorToast(err);
    return null;
  }
}

const nameLimit = () =>
  designLimits(getModels("voice_design")[0])?.name || { min: 1, max: 60 };

export async function askRename(v: ServerVoice) {
  const { min, max } = nameLimit();
  let error = "";
  let value = v.name;
  for (;;) {
    const name = await promptDialog({
      title: "Rename voice",
      label: "Name",
      value,
      ok: "Rename",
      error,
    });
    if (name === null || name === v.name) return false;
    const length = [...name].length;
    if (length >= min && length <= max) {
      try {
        await renameVoice(v, name);
        await loadDesigned().catch(() => {});
        toast(`Renamed to "${name}".`);
        return true;
      } catch (err) {
        errorToast(err);
        return false;
      }
    }
    value = name;
    error = `Use ${min} to ${max} characters (now ${length}).`;
  }
}

export async function askTrash(v: ServerVoice) {
  const ok = await confirmDialog({
    title: `Move "${v.name}" to Trash?`,
    text: `You can restore it from Trash for ${TRASH_DAYS} days. After that it is deleted for good. Clips you already made are kept.`,
    ok: "Move to Trash",
  });
  if (!ok) return false;
  try {
    await trashVoice(v);
    await loadDesigned().catch(() => {});
    toast(`Moved "${v.name}" to Trash.`);
    return true;
  } catch (err) {
    errorToast(err);
    return false;
  }
}

export async function restoreFromTrash(v: ServerVoice) {
  try {
    await restoreVoice(v);
    await loadDesigned().catch(() => {});
    toast(`Restored "${v.name}".`);
    return true;
  } catch (err) {
    errorToast(err);
    return false;
  }
}

/** Keep an expiring voice. Free: the platform runs a short hidden synthesis that resets Google's clock. */
export async function keepExpiring(v: ServerVoice) {
  try {
    await keepVoice(v);
    await loadDesigned().catch(() => {});
    toast(`Keeping "${v.name}" for another year. This is free.`);
    return true;
  } catch (err) {
    errorToast(err);
    return false;
  }
}

// ---------------------------------------------------------------------------
// Picker dialog: pickVoice() publishes a request that <VoicePicker/> renders.

export type PickRequest = {
  id: number;
  title: string;
  selectedId: string | null;
  initialTab: string;
  /** Close the picker with the chosen voice (or null). Only the first call counts. */
  resolve: (v: Voice | null) => void;
};

let pickRequest: PickRequest | null = null;
let pickSeq = 0;
const pickSubs = new Set<() => void>();
const setPickRequest = (req: PickRequest | null) => {
  pickRequest = req;
  pickSubs.forEach((fn) => fn());
};

/** Opens the voice picker. Resolves to the chosen voice, or null if dismissed. */
export function pickVoice({
  title = "Choose a voice",
  selectedId = null,
  tab,
}: {
  title?: string;
  selectedId?: string | null;
  tab?: string;
} = {}): Promise<Voice | null> {
  pickRequest?.resolve(null); // only one picker at a time
  return new Promise((resolve) => {
    let done = false;
    const req: PickRequest = {
      id: ++pickSeq,
      title,
      selectedId,
      initialTab: tab || (state.designed?.length ? "designed" : "library"),
      resolve: (v) => {
        if (done) return;
        done = true;
        stopAll();
        if (pickRequest === req) setPickRequest(null);
        resolve(v);
      },
    };
    setPickRequest(req);
  });
}

/** The open picker request, or null when the picker is closed. */
export function usePickRequest() {
  return useSyncExternalStore(
    (fn) => {
      pickSubs.add(fn);
      return () => pickSubs.delete(fn);
    },
    () => pickRequest,
    () => null,
  );
}
