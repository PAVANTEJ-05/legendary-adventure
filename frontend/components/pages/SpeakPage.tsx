"use client";

// Speak page: one editor of speech blocks. Each block has a speaker (a voice), an optional style and its text.
// One speaker in use -> single-voice speech; two or more -> a conversation. Plus the takes column.

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import {
  useEffect,
  useReducer,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import {
  hostedDialogue,
  DEV_TTS_MODEL,
  DEV_TTS_VOICE,
  canEditLibrary,
  SUPPORTS,
  canFilterJobsByStatus,
  devTtsPreview,
} from "@/lib/config";
import { emit, useOn } from "@/lib/bus";
import { api, errorText, fmtCredits, newKey } from "@/lib/api";
import { orgPath } from "@/lib/org";
import { getModels, loadCatalog, priceLabel } from "@/lib/catalog";
import {
  ACTIVE,
  getActiveJobs,
  loadActiveJobs,
  unfinishedJobs,
  watchJob,
} from "@/lib/jobs";
import { getBalance, loadBalance } from "@/lib/credits";
import { generationBlock, sharedSubmitText } from "@/lib/audio";
import { loadDesigned, loadLibrary, pickVoice } from "@/lib/voices";
import { TAGS } from "@/lib/tokens";
import {
  getCurrentProject,
  getProjects,
  newProject,
  projectName,
  setCurrentProject,
} from "@/lib/projects";
import { store } from "@/lib/store";
import { TOUR_OPEN_ATTR, inTourUi } from "@/lib/tour";
import { toast } from "@/lib/toast";
import { confirmDialog } from "@/lib/dialogs";
import { Icon, cx, fade } from "@/components/ui";
import SpeechBlock, {
  type BlockActions,
  type OpenMenu,
} from "@/components/speak/SpeechBlock";
import TakeCard, { EmptyTakes } from "@/components/speak/TakeCard";
import type { FieldHandle } from "@/components/speak/SpeechField";
import {
  colorOf,
  defaultSpeakers,
  estimateInput,
  fallbackVoice,
  fmtLength,
  limitsFor,
  loadState,
  newBlock,
  parseScript,
  scriptChars,
  scriptProblem,
  secondsSince,
  speakerIndex,
  speakerOf,
  tidy,
  toSaved,
  typedQuery,
  type Block,
  type Script,
} from "@/components/speak/script";

/** The services whose jobs this page follows: speech and dialogue are both tts. */
const SPEAK_SERVICES = ["tts"];

type Takes =
  | { items: any[]; autoplay: string | null }
  | { error: string }
  | null;

/** The server's price for a script; `key` is the JSON of the request. */
const postEstimate = (key: string) =>
  api(orgPath("/estimates"), { method: "POST", body: JSON.parse(key) });

export default function SpeakPage({ active }: { active: boolean }) {
  const router = useRouter();
  const pathname = usePathname();
  const [, rerender] = useReducer((n: number) => n + 1, 0);

  const [s, setS] = useState<Script>(() => tidy(loadState()));
  const [menu, setMenu] = useState<OpenMenu | null>(null);
  const menuRef = useRef<OpenMenu | null>(null); // the open menu, for document listeners and typing
  const popRef = useRef<HTMLDivElement>(null);
  const fields = useRef(new Map<number, FieldHandle>());
  const focusBlock = useRef<number | null>(null);

  const [importOpen, setImportOpen] = useState(false);
  const [importText, setImportText] = useState("");
  const importRef = useRef<HTMLTextAreaElement>(null);
  const [projectChoice, setProjectChoice] = useState<string | null>(null); // "new" while the name dialog is open

  const [estimate, setEstimate] = useState<{ key: string; data: any } | null>(
    null,
  );
  const [estimateError, setEstimateError] = useState<{
    key: string;
    message: string;
  } | null>(null);
  const [estimateRound, setEstimateRound] = useState(0);

  const [error, setError] = useState<{
    text: string;
    link?: { href: string; text: string };
  } | null>(null);
  const [busy, setBusyState] = useState(false); // between pressing Generate and the job being accepted
  const busyRef = useRef(false);
  const [tracked, setTracked] = useState<Map<string, any>>(() => new Map()); // job id -> job, this org's unfinished jobs
  const [takes, setTakes] = useState<Takes>(null);
  const takesRequest = useRef(0);
  const listRef = useRef<HTMLDivElement>(null);

  // ---------------------------------------------------------------------------
  // Model and limits

  const preview = devTtsPreview();
  const dialoguePreview = hostedDialogue();
  const models = getModels("tts");
  const model: string | null = preview
    ? DEV_TTS_MODEL
    : models.some((m) => m.id === s.model)
      ? s.model
      : models[0]?.id || null;
  const limits = limitsFor(model);

  // Saved speakers and model for this user and org.
  useEffect(() => {
    store.set("speak2", toSaved({ ...s, model }));
  }, [s, model]);

  /** Change the script the way renderBlocks did: close the menu, drop unused speakers. */
  const commit = (fn: (prev: Script) => Script) => {
    closeMenu();
    setS((prev) => tidy(fn(prev)));
  };
  const setBlock = (id: number, patch: Partial<Block>) => (prev: Script) => ({
    ...prev,
    blocks: prev.blocks.map((b) => (b.id === id ? { ...b, ...patch } : b)),
  });
  const setBusy = (v: boolean) => {
    busyRef.current = v;
    setBusyState(v);
  };

  // ---------------------------------------------------------------------------
  // Dropdown menus (one open at a time)

  const setMenuState = (m: OpenMenu | null) => {
    menuRef.current = m;
    setMenu(m);
  };
  function closeMenu() {
    if (menuRef.current) setMenuState(null);
  }

  useEffect(() => {
    const close = () => {
      menuRef.current = null;
      setMenu(null);
    };
    // Clicks and keys on the tour overlay leave the menu alone: a tour step may be showing it.
    const onClick = (e: MouseEvent) => {
      const m = menuRef.current;
      if (inTourUi(e.target)) return;
      if (m && !m.button.closest(".block-head")?.contains(e.target as Node))
        close();
    };
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape" && menuRef.current && !inTourUi(e.target)) {
        const b = menuRef.current.button;
        close();
        b.focus();
      }
    };
    document.addEventListener("click", onClick);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("click", onClick);
      document.removeEventListener("keydown", onKey);
    };
  }, []);

  useEffect(() => {
    if (menu?.focus)
      popRef.current?.querySelector<HTMLElement>("button, input")?.focus();
  }, [menu]);

  // A new block gets the focus once it is on the page.
  useEffect(() => {
    const id = focusBlock.current;
    if (id == null) return;
    focusBlock.current = null;
    fields.current.get(id)?.focus();
  });

  // ---------------------------------------------------------------------------
  // Blocks

  async function addSpeakerFor(block: Block) {
    if (s.speakers.length >= limits.max_speakers) return;
    const v = await pickVoice({ title: "Voice for the new speaker" });
    if (!v) return;
    commit((prev) => {
      let n = prev.speakers.length + 1;
      while (prev.speakers.some((sp) => sp.name === `Speaker ${n}`)) n++;
      const name = `Speaker ${n}`;
      return setBlock(block.id, { speaker: name })({
        ...prev,
        speakers: [...prev.speakers, { name, voice: v.id }],
      });
    });
  }

  async function changeVoice(speaker: { name: string; voice: string }) {
    const v = await pickVoice({
      title: `Voice for ${speaker.name}`,
      selectedId: speaker.voice,
    });
    if (v)
      commit((prev) => ({
        ...prev,
        speakers: prev.speakers.map((sp) =>
          sp.name === speaker.name ? { ...sp, voice: v.id } : sp,
        ),
      }));
  }

  /** Put an expression token at the field's last caret position (replacing a just-typed "<"). */
  function insertTag(block: Block, tag: string, replaceLt: boolean) {
    const field = fields.current.get(block.id);
    if (!field) return;
    let text = block.text;
    let off = Math.min(field.caret() ?? text.length, text.length);
    if (replaceLt) {
      // Remove the "<" and anything typed after it to filter the menu.
      const lt = text.lastIndexOf("<", off - 1);
      if (lt >= 0 && !/[>\n]/.test(text.slice(lt, off))) {
        text = text.slice(0, lt) + text.slice(off);
        off = lt;
      }
    }
    const before = text.slice(0, off);
    const ins = `${before && !/\s$/.test(before) ? " " : ""}<${tag}> `;
    const next = before + ins + text.slice(off);
    field.setText(next, off + ins.length);
    setS(setBlock(block.id, { text: next }));
  }

  /** While the tag menu is open from typing "<", the text after "<" filters it. */
  const tagMatches = (q: string) =>
    TAGS.some(([t]) => t.toLowerCase().includes(q));
  function filterTagMenu(value: string, caret: number | null) {
    const m = menuRef.current;
    if (!m?.typeahead) return;
    const q = typedQuery(value, caret);
    if (q === null || !tagMatches(q)) closeMenu();
    else setMenuState({ ...m, query: q });
  }

  const actions: BlockActions = {
    toggleMenu(block, kind, button) {
      const same = menuRef.current?.button === button;
      closeMenu();
      if (same) return;
      setMenuState({
        blockId: block.id,
        kind,
        button,
        left: button.offsetLeft,
        // Opened by a tour step: the focus stays on the tour card.
        focus: !button.hasAttribute(TOUR_OPEN_ATTR),
        typeahead: false,
        replaceLt: false,
        query: null,
      });
    },
    closeMenu,
    setSpeaker: (block, name) => commit(setBlock(block.id, { speaker: name })),
    changeVoice,
    addSpeakerFor,
    setStyle: (block, style) => commit(setBlock(block.id, { style })),
    insertTag,
    removeBlock: (block) =>
      commit((prev) => ({
        ...prev,
        blocks: prev.blocks.filter((b) => b.id !== block.id),
      })),
    onFieldInput(block, value, caret, typedLt, exprBtn) {
      setS(setBlock(block.id, { text: value }));
      if (!typedLt) {
        filterTagMenu(value, caret);
        return;
      }
      // "<" opens the tag menu under the block's expression chip, filtered by what follows.
      const m = menuRef.current;
      closeMenu();
      if (m && !m.typeahead && m.button === exprBtn) return;
      const q = typedQuery(value, caret);
      if (q === null || !tagMatches(q)) return;
      setMenuState({
        blockId: block.id,
        kind: "tags",
        button: exprBtn,
        left: exprBtn.offsetLeft,
        focus: false,
        typeahead: true,
        replaceLt: true,
        query: q,
      });
    },
    onFieldKeyDown(e: KeyboardEvent<HTMLDivElement>) {
      if (!menuRef.current?.typeahead) return;
      const first = popRef.current?.querySelector<HTMLElement>(
        ".menu-item:not([hidden])",
      );
      if (!first) return;
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        first.click();
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        first.focus();
      }
    },
    registerField(id, handle) {
      if (handle) fields.current.set(id, handle);
      else fields.current.delete(id);
    },
  };

  function addBlock() {
    if (s.blocks.length >= limits.max_turns) {
      toast(`A script can have up to ${limits.max_turns} blocks.`, {
        type: "error",
      });
      return;
    }
    const last = s.blocks[s.blocks.length - 1];
    // Alternate speakers when there are several; otherwise keep the same one.
    const next =
      s.speakers.length > 1
        ? s.speakers[(speakerIndex(s, last?.speaker) + 1) % s.speakers.length]
        : s.speakers[0];
    const block = newBlock(next.name);
    commit((prev) => ({ ...prev, blocks: [...prev.blocks, block] }));
    focusBlock.current = block.id;
  }

  // ---------------------------------------------------------------------------
  // Paste a script

  function toggleImport() {
    const open = !importOpen;
    setImportOpen(open);
    if (open)
      setImportText(
        s.blocks
          .filter((b) => b.text.trim())
          .map((b) => `${b.speaker}: ${b.text}`)
          .join("\n"),
      );
  }
  useEffect(() => {
    const opener = document.getElementById("toggle-import");
    if (importOpen && !opener?.hasAttribute(TOUR_OPEN_ATTR))
      importRef.current?.focus();
  }, [importOpen]);

  function importScript() {
    const { blocks, names } = parseScript(importText, s.speakers[0].name);
    if (!blocks.length) {
      toast('Nothing to import. Write each turn as "Name: text".', {
        type: "error",
      });
      return;
    }
    if (names.length > limits.max_speakers) {
      toast(
        `That script has ${names.length} speakers. The limit is ${limits.max_speakers}.`,
        { type: "error" },
      );
      return;
    }
    if (blocks.length > limits.max_turns) {
      toast(
        `That script has ${blocks.length} turns. The limit is ${limits.max_turns}.`,
        { type: "error" },
      );
      return;
    }
    const existing = Object.fromEntries(
      s.speakers.map((sp) => [sp.name, sp.voice]),
    );
    const speakers = names.map((n, i) => ({
      name: n,
      voice: existing[n] || s.speakers[i]?.voice || fallbackVoice(i),
    }));
    commit((prev) => ({ ...prev, speakers, blocks }));
    setImportOpen(false);
    toast(`Imported ${blocks.length} block${blocks.length === 1 ? "" : "s"}.`, {
      timeout: 2500,
    });
  }

  // ---------------------------------------------------------------------------
  // Counter and estimate: length and price from the server's estimate for the current script

  const request = estimateInput(
    preview && !dialoguePreview
      ? {
          ...s,
          speakers: s.speakers.map((speaker) => ({
            ...speaker,
            voice: DEV_TTS_VOICE,
          })),
        }
      : s,
    model,
  );
  const req = request && { ...request, project_id: getCurrentProject() };
  const problem = scriptProblem(s, limits, req); // too long to send: say why instead of asking for a price
  const tooLong = Boolean(problem);
  const key = req ? JSON.stringify(req) : null;
  const est = estimate && estimate.key === key ? estimate.data : null;
  const estimateFailed = Boolean(estimateError && estimateError.key === key);
  const people = new Set(
    s.blocks.filter((b) => b.text.trim()).map((b) => b.speaker),
  ).size;
  let counter = "";
  if (problem) counter = problem;
  else if (estimateFailed) counter = estimateError!.message;
  else if (est)
    counter = `About ${est.estimated_output_ms ? `${fmtLength(est.estimated_output_ms)}, ` : ""}${fmtCredits(est.estimated_credits)} credits${people > 1 ? `, ${people} speakers` : ""}`;
  else if (key) counter = "Working out the price…";

  // Ask for a price 600 ms after the script stops changing.
  const wantEstimate = Boolean(key && !est && !tooLong && !estimateFailed);
  useEffect(() => {
    if (!wantEstimate || !key) return;
    const timer = setTimeout(async () => {
      try {
        setEstimate({ key, data: await postEstimate(key) });
        setEstimateError(null);
      } catch (err: any) {
        // Show why there is no price. A dropped connection or an expired session is retried on the next edit.
        if (preview || !["NETWORK_ERROR", "UNAUTHENTICATED"].includes(err.code))
          setEstimateError({ key, message: errorText(err) });
      }
      setEstimateRound((n) => n + 1);
    }, 600);
    return () => clearTimeout(timer);
  }, [key, wantEstimate, estimateRound, preview]);

  async function fetchEstimate() {
    if (!key) return null;
    const data = await postEstimate(key);
    setEstimate({ key, data });
    return data;
  }

  // ---------------------------------------------------------------------------
  // Generate: submit a job, then follow it until its audio is ready.

  const showError = (err: unknown, link?: { href: string; text: string }) =>
    setError({
      text: err instanceof Error ? errorText(err) : String(err),
      link,
    });

  const jobs = [...tracked.values()];
  const activeJob = jobs.find((j) => ACTIVE.includes(j.status)) || null;
  const checking = jobs.filter((j) => j.status === "RECONCILING");
  // A balance at or below zero, short of the estimate's maximum (what a speech job holds), or 3 jobs running in
  // the org: Generate waits, and the note says why.
  const block = generationBlock({
    balance: getBalance(),
    needed: est?.maximum_credits,
    activeJobs: getActiveJobs(),
  });

  function buildPayload(maxCredits: string) {
    if (!req) throw new Error("Write something for the voice to say.");
    if (problem)
      throw new Error(
        scriptChars(s) > limits.max_chars
          ? `The script is longer than ${limits.max_chars.toLocaleString()} characters.`
          : problem,
      );
    return {
      ...req,
      max_authorized_credits: maxCredits,
    };
  }

  async function submit(maxCredits: string, idempotencyKey: string) {
    try {
      return await api(orgPath("/jobs"), {
        method: "POST",
        body: buildPayload(maxCredits),
        idempotencyKey,
      });
    } catch (err: any) {
      // A dropped connection: send the same request again with the same key, so it cannot run twice.
      if (err.code !== "NETWORK_ERROR") throw err;
      return api(orgPath("/jobs"), {
        method: "POST",
        body: buildPayload(maxCredits),
        idempotencyKey,
      });
    }
  }

  async function generate() {
    if (
      busyRef.current ||
      activeJob ||
      block ||
      (!preview && !SUPPORTS.catalog)
    )
      return;
    setError(null);
    try {
      buildPayload("0");
    } catch (err) {
      showError(err);
      return;
    }
    setBusy(true);
    try {
      const est = await fetchEstimate();
      if (
        preview &&
        !(await confirmDialog({
          title: "Queue a dev TTS job?",
          text: `Reserve up to ${fmtCredits(est.maximum_credits)} credits. The operator must approve this job for Gemini execution.`,
          ok: "Queue job",
          tone: "primary",
        }))
      )
        return;
      let res;
      try {
        res = await submit(est.maximum_credits, newKey());
      } catch (err: any) {
        if (err.code !== "AUTHORIZATION_TOO_LOW") throw err;
        const fresh = await fetchEstimate();
        const ok = await confirmDialog({
          title: "The price changed",
          text: `This now needs up to ${fmtCredits(fresh.maximum_credits)} credits. Generate anyway?`,
          ok: "Generate",
          tone: "primary",
        });
        if (!ok) return;
        res = await submit(fresh.maximum_credits, newKey());
      }
      const job = {
        id: res.job_id,
        status: res.status,
        reserved_credits: res.reserved_credits,
        created_at: new Date().toISOString(),
      };
      setTracked((prev) => new Map(prev).set(job.id, job));
      emit("job-accepted", job);
      watchJob(job.id, job);
    } catch (err) {
      await onSubmitError(err);
    } finally {
      setBusy(false);
    }
  }

  async function onSubmitError(err: any) {
    switch (err.code) {
      case "INSUFFICIENT_CREDITS": {
        // The balance may have gone below zero since it was loaded: say why when it has.
        const latest = await loadBalance();
        showError(sharedSubmitText(err, latest) ?? err, {
          href: "/settings/credits",
          text: "See credits",
        });
        break;
      }
      case "ACTIVE_JOB_EXISTS":
        showError(sharedSubmitText(err) ?? err);
        restoreJobs();
        loadActiveJobs();
        break;
      case "MODEL_DISABLED":
        showError(err);
        loadCatalog().catch(() => {});
        break;
      case "NOT_FOUND":
        showError(err);
        emit("reload-projects");
        break;
      default:
        showError(err);
    }
  }

  /** Pick up this org's speech jobs still running: after a reload, an org switch, or ACTIVE_JOB_EXISTS. Jobs
   *  of other pages (voice design, sound effects, music) are theirs to follow. */
  async function restoreJobs() {
    if (!canFilterJobsByStatus()) return; // the jobs list cannot be filtered to running jobs
    try {
      const found = await unfinishedJobs(SPEAK_SERVICES);
      setTracked((prev) => {
        const next = new Map(prev);
        for (const job of found) next.set(job.id, job);
        return next;
      });
      for (const job of found) watchJob(job.id, job);
    } catch {
      /* shown elsewhere */
    }
  }

  function onJobFinished(job: any) {
    if (!tracked.has(job.id)) return;
    setTracked((prev) => {
      const next = new Map(prev);
      next.delete(job.id);
      return next;
    });
    if (job.status === "COMPLETED") {
      loadTakes({ autoplay: job.asset_id });
      toast("Speech generated.", { timeout: 3000 });
    } else {
      showError(errorText({ code: job.error_code || "GENERATION_FAILED" }));
    }
    emit("clips-changed");
  }

  // The Generate button counts the seconds while a job runs.
  useEffect(() => {
    if (!busy && !activeJob) return;
    const timer = setInterval(rerender, 1000);
    return () => clearInterval(timer);
  }, [busy, activeJob]);

  let submitLabel = "Generate speech";
  if (busy && !activeJob) submitLabel = "Starting…";
  else if (activeJob)
    submitLabel =
      activeJob.status === "ACCEPTED"
        ? "Queued…"
        : `Generating… ${secondsSince(activeJob.created_at)} s`;
  const noCatalog = !SUPPORTS.catalog && !preview;
  const submitDisabled =
    busy || Boolean(activeJob) || Boolean(block) || !model || noCatalog;

  // The line above the Generate button follows the org's jobs.
  const notes: string[] = [];
  if (preview && activeJob?.status === "ACCEPTED") {
    notes.push(`Dev job ID: ${activeJob.id}`);
  } else if (activeJob && !busy)
    notes.push(
      "A generation is running in this workspace. You can start another when it finishes.",
    );
  if (checking.length)
    notes.push(
      checking.length === 1
        ? "An earlier take is being checked. Its credits stay held for up to 15 minutes."
        : `${checking.length} earlier takes are being checked. Their credits stay held for up to 15 minutes.`,
    );
  // The reason Generate waits, unless the error above already says it (or this page's own job is running).
  const blockNote =
    block &&
    block.text !== error?.text &&
    !(block.reason === "busy" && activeJob)
      ? block
      : null;

  // ---------------------------------------------------------------------------
  // Takes: the latest speech clips in the current project

  async function loadTakes({
    autoplay = null,
  }: { autoplay?: string | null } = {}) {
    const request = ++takesRequest.current;
    const project = getCurrentProject();
    try {
      const qs = new URLSearchParams({ service: "tts", limit: "30" });
      if (project) qs.set("project_id", project);
      const { items } = await api(orgPath(`/assets?${qs}`));
      if (request === takesRequest.current) setTakes({ items, autoplay });
    } catch (err) {
      if (request === takesRequest.current)
        setTakes({ error: `Could not load takes: ${errorText(err)}` });
    }
  }

  useEffect(() => {
    if (takes && "items" in takes && listRef.current)
      listRef.current.scrollTop = 0;
  }, [takes]);

  /** Load a job's script back into the editor. */
  async function reuseJob(jobId: string) {
    let job;
    try {
      job = await api(orgPath(`/jobs/${jobId}`));
    } catch (err) {
      showError(err);
      return;
    }
    const input = job.input || {};
    if (!input.turns?.length) {
      toast("This take has no script to reuse.", { type: "error" });
      return;
    }
    const speakers = (input.speakers || []).map((sp: any) => ({
      name: sp.name,
      voice: sp.voice_id,
    }));
    const blocks = input.turns.map((t: any) =>
      newBlock(t.speaker, t.text, t.style || ""),
    );
    const knownModel = getModels("tts").some((m) => m.id === job.model);
    commit((prev) => ({
      model: knownModel ? job.model : prev.model,
      speakers: speakers.length ? speakers : defaultSpeakers(),
      blocks,
    }));
    if (pathname !== "/speak") router.push("/speak");
    window.scrollTo({ top: 0, behavior: "smooth" });
    toast("Script loaded into the editor.", { timeout: 2500 });
  }

  // ---------------------------------------------------------------------------
  // Startup, visits and shared events

  useEffect(() => {
    loadTakes();
    restoreJobs();
    // Once, when the page first mounts (initSpeak).
  }, []);

  // Every visit (showSpeak).
  useEffect(() => {
    if (!active) return;
    loadDesigned().catch(() => {});
    loadLibrary().catch(() => {});
    loadActiveJobs();
  }, [active]);

  useOn("projects", () => {
    rerender();
    loadTakes();
  });
  useOn("current-project", () => {
    rerender();
    loadTakes();
  });
  useOn("clips-moved", () => loadTakes());
  useOn("clips-changed", () => loadTakes());
  useOn("voices", () => commit((prev) => prev)); // voice names and avatars follow the voice lists
  useOn("use-voice", (v) => {
    // Give the voice to the first speaker; with one speaker that is the whole script.
    commit((prev) => ({
      ...prev,
      speakers: prev.speakers.map((sp, i) =>
        i === 0 ? { ...sp, voice: v.id } : sp,
      ),
    }));
    toast(`"${v.name}" is ready on the Speak page.`, { timeout: 3000 });
  });
  useOn("catalog", rerender);
  useOn("balance", rerender);
  useOn("active-jobs", rerender);
  useOn("job-update", (job) => {
    if (tracked.has(job.id))
      setTracked((prev) => new Map(prev).set(job.id, job));
  });
  useOn("job-finished", onJobFinished);
  useOn("org-changed", () => {
    closeMenu();
    setS(tidy(loadState()));
    setTracked(new Map());
    setEstimate(null);
    setError(null);
    restoreJobs();
  });
  useOn("reuse-job", (jobId) => reuseJob(jobId));

  // ---------------------------------------------------------------------------
  // Render

  const currentProject = getCurrentProject();
  const currentName = currentProject && projectName(currentProject);
  const multi = s.blocks.length > 1;
  const noDialogue = !SUPPORTS.dialogue && !dialoguePreview;

  return (
    <section
      className="page"
      id="page-speak"
      data-page="speak"
      hidden={!active}
    >
      <header className="page-head">
        <div>
          <h1>Speak</h1>
          <p>
            Write blocks of speech. Give each block a speaker to make a
            conversation.
          </p>
        </div>
        <div className="project-pick" data-tour="speak-project">
          <label htmlFor="speak-project">
            <Icon name="folder" />
            Save to
          </label>
          <select
            className="select"
            id="speak-project"
            value={projectChoice ?? (currentProject || "")}
            onChange={async (e) => {
              const value = e.target.value;
              if (value === "new") {
                setProjectChoice("new");
                await newProject({ makeCurrent: true });
                setProjectChoice(null);
                return;
              }
              setCurrentProject(value || null);
            }}
          >
            <option value="">No project</option>
            {getProjects().map((p: any) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
            {canEditLibrary() && <option value="new">New project…</option>}
          </select>
        </div>
      </header>

      <div className="speak-grid">
        <form
          className="panel panel-pad composer"
          id="speak-form"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            generate();
          }}
          onKeyDown={(e) => {
            if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
              e.preventDefault();
              generate();
            }
          }}
        >
          <div className="blocks" id="blocks" data-tour="speak-blocks">
            {s.blocks.map((block, i) => {
              const sp = speakerOf(s, block.speaker);
              return (
                <SpeechBlock
                  key={block.id}
                  block={block}
                  index={i}
                  multi={multi}
                  speaker={sp}
                  speakers={s.speakers}
                  color={colorOf(s, sp.name)}
                  limits={limits}
                  menu={menu?.blockId === block.id ? menu : null}
                  popRef={popRef}
                  actions={actions}
                />
              );
            })}
          </div>

          <div className="blocks-foot">
            <span></span>
            <button
              type="button"
              className={cx("add-block", noDialogue && "unavailable")}
              id="add-block"
              data-tour="speak-add-block"
              disabled={noDialogue}
              {...fade(noDialogue)}
              onClick={addBlock}
            >
              <Icon name="plus" />
              Add speech block
            </button>
            <div className="blocks-foot-end" data-tour="speak-counter">
              <span
                className={cx("counter", (tooLong || estimateFailed) && "warn")}
                id="script-counter"
                aria-live="polite"
              >
                {counter}
              </span>
              <button
                type="button"
                className={cx(
                  "btn btn-sm btn-quiet btn-icon",
                  noDialogue && "unavailable",
                )}
                id="toggle-import"
                data-tour="speak-import"
                aria-label="Paste a script"
                title="Paste a script"
                aria-expanded={importOpen}
                aria-controls="import-box"
                disabled={noDialogue}
                {...fade(noDialogue)}
                onClick={toggleImport}
              >
                <Icon name="clipboard" />
              </button>
            </div>
          </div>

          <div
            className="import-box"
            id="import-box"
            data-tour="speak-import-box"
            hidden={!importOpen}
          >
            <div className="field">
              <label className="label" htmlFor="import-text">
                Paste a script
              </label>
              <textarea
                ref={importRef}
                className="textarea"
                id="import-text"
                placeholder={
                  "Maya: Did you hear that?\nLeo: Hear what?\nMaya: Exactly. It's too quiet."
                }
                value={importText}
                onChange={(e) => setImportText(e.target.value)}
              ></textarea>
              <p className="hint">
                One line per turn, as <b>Name: text</b>.
              </p>
            </div>
            <div className="dialogue-actions">
              <button
                type="button"
                className="btn btn-sm btn-primary"
                id="do-import"
                onClick={importScript}
              >
                Replace blocks
              </button>
              <button
                type="button"
                className="btn btn-sm btn-quiet"
                id="cancel-import"
                onClick={() => setImportOpen(false)}
              >
                Cancel
              </button>
            </div>
          </div>

          <div
            className="form-error"
            id="speak-error"
            role="alert"
            hidden={!error}
          >
            {error?.text}
            {error?.link ? (
              <>
                {" "}
                <Link href={error.link.href}>{error.link.text}</Link>
              </>
            ) : null}
          </div>
          <div
            className="form-note"
            id="speak-job"
            role="status"
            hidden={!notes.length && !blockNote}
          >
            {notes.map((t) => (
              <p key={t}>{t}</p>
            ))}
            {blockNote ? (
              <p>
                {blockNote.text}
                {blockNote.reason === "busy" ? null : (
                  <>
                    {" "}
                    <Link href="/settings/credits">See credits</Link>
                  </>
                )}
              </p>
            ) : null}
          </div>

          <div className="composer-foot">
            {!preview && (
              <label className="sr-only" htmlFor="speak-model">
                Model
              </label>
            )}
            {preview ? (
              <p id="speak-model" className="hint" data-tour="speak-model">
                Gemini 3.8 Flash TTS{dialoguePreview ? "" : " · Kore"}
              </p>
            ) : SUPPORTS.catalog ? (
              <select
                className="select"
                id="speak-model"
                data-tour="speak-model"
                value={model || ""}
                hidden={models.length < 1}
                onChange={(e) => {
                  const value = e.target.value;
                  setS((prev) => ({ ...prev, model: value }));
                }}
              >
                {models.map((m) => (
                  <option key={m.id} value={m.id} title={m.summary || ""}>
                    {`${m.label}  ·  ${priceLabel(m)}`}
                  </option>
                ))}
              </select>
            ) : (
              <select
                className="select unavailable"
                id="speak-model"
                data-tour="speak-model"
                value=""
                disabled
                {...fade(true)}
                onChange={() => {}}
              >
                <option value="">Models not available yet</option>
              </select>
            )}
            <button
              type="submit"
              className={cx(
                "btn btn-primary btn-lg",
                noCatalog && "unavailable",
              )}
              id="speak-submit"
              data-tour="speak-submit"
              title="Ctrl + Enter"
              aria-describedby="speak-cost"
              disabled={submitDisabled}
              {...fade(noCatalog)}
            >
              {busy || activeJob ? <span className="spinner"></span> : null}
              <span className="btn-text">{submitLabel}</span>
              <span
                className="cost-tag"
                id="speak-cost"
                data-tour="speak-cost"
                hidden={!est}
                title="Estimated price"
                aria-label={
                  est
                    ? `About ${fmtCredits(est.estimated_credits)} credits`
                    : undefined
                }
              >
                <svg>
                  <use href="#i-coin" />
                </svg>
                <span>{est ? fmtCredits(est.estimated_credits) : ""}</span>
              </span>
            </button>
          </div>
        </form>

        <aside
          className="panel takes"
          aria-labelledby="takes-title"
          data-tour="speak-takes"
        >
          <div className="takes-head">
            <div>
              <h2 className="section-title" id="takes-title">
                Takes
              </h2>
              <p className="takes-scope" id="takes-scope">
                {currentName
                  ? `In ${currentName}`
                  : "Latest from every project"}
              </p>
            </div>
            <Link
              href={
                currentProject ? `/clips?project=${currentProject}` : "/clips"
              }
              className="btn btn-sm btn-quiet"
              id="takes-all"
              data-tour="speak-takes-all"
            >
              {currentProject ? "Open project" : "All clips"}
            </Link>
          </div>
          <div className="takes-list" id="takes-list" ref={listRef}>
            {takes === null ? null : "error" in takes ? (
              <p className="hint" style={{ padding: "0 8px" }}>
                {takes.error}
              </p>
            ) : takes.items.length ? (
              takes.items.map((t) => (
                <TakeCard
                  key={t.id}
                  take={t}
                  fresh={t.id === takes.autoplay}
                  onReuse={reuseJob}
                />
              ))
            ) : (
              <EmptyTakes inProject={Boolean(currentProject)} />
            )}
          </div>
        </aside>
      </div>
    </section>
  );
}
