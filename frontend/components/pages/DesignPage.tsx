"use client";

// Design page: create a voice from a text description (docs/plans/phase-6-voice-design.md).
// One design job per submit: POST estimates, then POST jobs with the estimate as max_authorized_credits. The job
// makes one voice per variant (1 to the catalog's max_variants) and charges credits_per_unit for each voice it
// created. Then the variants are played side by side and the user keeps one ("pick"); the others are deleted for
// good. Shown only when the catalog enables voice_design (Studio fades the page otherwise).

import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  useEffect,
  useReducer,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import { emit, useOn } from "@/lib/bus";
import { api, errorText, newKey } from "@/lib/api";
import { generationBlock, sharedSubmitText } from "@/lib/audio";
import { getModels, isEnabled } from "@/lib/catalog";
import { getBalance, loadBalance } from "@/lib/credits";
import {
  DESIGN_WAIT_HINT,
  DESIGN_WAIT_NOTE,
  TERMINAL,
  candidateNote,
  defaultVariants,
  designLimits,
  designProblem,
  designRequest,
  estimateLine,
  multiplyCredits,
  outcomeText,
  overQuota,
  pickReducer,
  quotaLine,
  requestedVariants,
  textLength,
  variantChoices,
  variantSlots,
  type ServerVoice,
  type VariantSlot,
} from "@/lib/design";
import {
  STATUS_LABELS,
  getActiveJobs,
  loadActiveJobs,
  watchJob,
} from "@/lib/jobs";
import { orgPath } from "@/lib/org";
import { store } from "@/lib/store";
import { toast } from "@/lib/toast";
import { languageName } from "@/lib/format";
import {
  confirmPick,
  fromServer,
  getVoiceList,
  jobVoices,
  loadDesigned,
  loadLibrary,
  pickVariant,
  pickVoice,
} from "@/lib/voices";
import { Icon, cx } from "../ui";
import Player from "../Player";
import VoiceSlot from "../VoiceSlot";

const IDEAS = [
  {
    label: "Late-night radio host",
    gender: "female",
    lang: "en-US",
    desc: "A woman in her early 40s hosting a late-night jazz radio show. Low, smoky and velvety voice with a slight rasp. Slow, unhurried pacing with long, comfortable pauses. Intimate and a little amused, as if sharing a secret with one listener. General American accent.",
  },
  {
    label: "Upbeat product explainer",
    gender: "male",
    lang: "en-US",
    desc: "A friendly man in his late 20s narrating a product explainer video. Bright, clear mid-pitched voice with a natural smile in it. Brisk but easy-to-follow pacing, crisp consonants, genuinely enthusiastic without sounding salesy. Neutral American accent.",
  },
  {
    label: "Storytelling grandmother",
    gender: "female",
    lang: "en-IN",
    desc: "A grandmother in her 70s telling bedtime stories. Soft, warm and slightly fragile voice with gentle breathiness. Slow and rhythmic, lingering on important words, full of affection and quiet wonder. Indian English accent.",
  },
  {
    label: "Hard-boiled detective",
    gender: "male",
    lang: "en-US",
    desc: "A weary male private detective in his late 50s. Deep, gravelly voice with chest resonance and a hint of vocal fry. Slow, deliberate, clipped sentences. Dry, cynical and quietly intimidating, never theatrical. Mid-Atlantic American accent.",
  },
  {
    label: "Calm meditation guide",
    gender: "",
    lang: "en-GB",
    desc: "A meditation guide with a soft, airy and perfectly even voice. Very slow pacing with breath-length pauses between phrases. Soothing, patient and grounded, never sleepy. Gentle southern British accent.",
  },
  {
    label: "Cricket commentator",
    gender: "male",
    lang: "en-IN",
    desc: "An energetic male cricket commentator in his 30s. Strong, projecting voice that rises sharply with excitement. Rapid-fire delivery during big moments, then quick, knowing asides. Infectious passion. Indian English accent.",
  },
  {
    label: "Hindi ad narrator",
    gender: "female",
    lang: "hi-IN",
    desc: "A confident Hindi-speaking woman in her 30s for a premium brand advertisement. Rich, polished mid-low voice. Measured pacing, warm and reassuring, with a sophisticated urban Delhi tone.",
  },
];

const COMMON_LANGS = [
  "en-US",
  "en-GB",
  "en-IN",
  "en-AU",
  "hi-IN",
  "bn-IN",
  "ta-IN",
  "te-IN",
  "mr-IN",
  "es-ES",
  "es-419",
  "pt-BR",
  "fr-FR",
  "de-DE",
  "it-IT",
  "nl-NL",
  "ja-JP",
  "ko-KR",
  "cmn-CN",
  "ar-EG",
  "ru-RU",
  "tr-TR",
  "id-ID",
  "vi-VN",
  "th-TH",
  "pl-PL",
];

const GENDERS: [string, string][] = [
  ["", "Any"],
  ["female", "Female"],
  ["male", "Male"],
  ["neutral", "Neutral"],
];

const NO_BASE = "None. Start from scratch";
const SAVED_JOB = "designJob"; // the last design job of this user and org, so a reload finds it again

/** The time a design started (outside render, for the elapsed counter). */
const clock = () => Date.now();

const sortLangs = (codes: string[]) =>
  [...codes].sort((a, b) => languageName(a).localeCompare(languageName(b)));

export function GhostWave({ n = 18 }: { n?: number }) {
  return (
    <div className="ghost-wave" aria-hidden="true">
      {Array.from({ length: n }, (_, i) => (
        <i
          key={i}
          style={{
            height: `${18 + Math.round(40 * Math.abs(Math.sin(i * 0.7)))}px`,
            animationDelay: `${(i % 9) * 0.08}s`,
          }}
        />
      ))}
    </div>
  );
}

/** Seconds since `started`, ticking once a second. */
export function Elapsed({ started }: { started: number }) {
  const [, tick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, []);
  // eslint-disable-next-line react-hooks/purity -- the clock is the point of this component
  return <span>{`${Math.round((Date.now() - started) / 1000)} s`}</span>;
}

type Saved = { id: string; name: string; variants: number; started: number };
type Result =
  | { kind: "empty" }
  | { kind: "designing"; saved: Saved; status: string; job: any }
  | { kind: "loading"; saved: Saved; job: any }
  | { kind: "error"; saved: Saved; job: any; error: any }
  | { kind: "done"; saved: Saved; job: any; voices: ServerVoice[] };

export default function DesignPage({ active }: { active: boolean }) {
  const router = useRouter();
  const [name, setName] = useState("");
  const [desc, setDesc] = useState("");
  const [langs, setLangs] = useState(() => sortLangs(COMMON_LANGS));
  const [lang, setLang] = useState("en-US");
  const [gender, setGender] = useState("");
  const [baseVoice, setBaseVoice] = useState<string | null>(null);
  const [variantChoice, setVariantChoice] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [error, setError] = useState<any>(null);
  const [result, setResult] = useState<Result>({ kind: "empty" });
  const [pick, dispatchPick] = useReducer(pickReducer, { phase: "idle" });
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  const nameRef = useRef<HTMLInputElement>(null);
  const descRef = useRef<HTMLTextAreaElement>(null);
  const langRef = useRef<HTMLSelectElement>(null);
  const variantsRef = useRef<HTMLDivElement>(null);
  const remixRef = useRef<HTMLDetailsElement>(null);
  const useRefBtn = useRef<HTMLButtonElement>(null);
  const restored = useRef(false);

  useOn("catalog", rerender);
  useOn("voices", rerender);
  useOn("balance", rerender);
  useOn("active-jobs", rerender);

  const limits = designLimits(getModels("voice_design")[0]);
  const variants = limits
    ? Math.min(variantChoice ?? defaultVariants(limits), limits.maxVariants)
    : 1;
  const list = getVoiceList();
  // A design job holds its whole price (credits per voice x variants) at the start. A balance at or below zero,
  // less than that, or 3 jobs running in the org: Design waits, and the note says why.
  const block = generationBlock({
    balance: getBalance(),
    needed: limits ? multiplyCredits(limits.creditsPerUnit, variants) : null,
    activeJobs: getActiveJobs(),
  });

  const ensureLang = (code: string) =>
    setLangs((ls) => (ls.includes(code) ? ls : [...ls, code]));

  /** Show the job's variants once it has finished. */
  async function showVariants(saved: Saved, job: any) {
    setResult({ kind: "loading", saved, job });
    try {
      const voices = await jobVoices(saved.id);
      setResult({ kind: "done", saved, job, voices });
      loadDesigned().catch(() => {});
    } catch (err) {
      setResult({ kind: "error", saved, job, error: err });
    }
  }

  /** Follow a design job until it finishes (lib/jobs.ts polls it and emits job-update and job-finished). */
  function follow(saved: Saved, job: any = null) {
    setResult({
      kind: "designing",
      saved,
      status: job?.status || "ACCEPTED",
      job,
    });
    watchJob(saved.id, job);
  }

  /** After a reload or an org switch: pick up this org's last design job, if there is one. */
  async function restore() {
    const saved = store.get<Saved | null>(SAVED_JOB, null);
    if (!saved?.id) return;
    try {
      const job = await api(orgPath(`/jobs/${saved.id}`));
      if (TERMINAL.includes(job.status)) await showVariants(saved, job);
      else follow(saved, job);
    } catch {
      store.set(SAVED_JOB, null);
    }
  }

  // showDesign(): on every visit, add the library's languages to the list and refresh your voices (the quota).
  useEffect(() => {
    if (!active) return;
    loadActiveJobs();
    loadDesigned().catch(() => {});
    loadLibrary()
      .then((lib) =>
        setLangs(
          sortLangs([...new Set([...COMMON_LANGS, ...lib.map((v) => v.lang)])]),
        ),
      )
      .catch(() => {});
    if (!restored.current) {
      restored.current = true;
      restore();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- restore once, on the first visit
  }, [active]);

  useOn("job-update", (job: any) => {
    if (result.kind === "designing" && job.id === result.saved.id)
      setResult({ ...result, status: job.status, job });
  });
  useOn("job-finished", (job: any) => {
    if (result.kind !== "designing" || job.id !== result.saved.id) return;
    showVariants(result.saved, job);
    if (job.status === "COMPLETED")
      toast(
        `"${result.saved.name}" is ready. Listen and keep your favourite.`,
        {
          timeout: 5000,
        },
      );
  });
  useOn("org-changed", () => {
    setResult({ kind: "empty" });
    dispatchPick({ type: "cancel" });
    setError(null);
    restored.current = false;
    if (active) {
      restored.current = true;
      restore();
    }
  });

  /** Fill the form from an earlier voice so the user can design a similar one. */
  useOn("design-prefill", ({ voice }: { voice: Partial<ServerVoice> }) => {
    setName(voice.name || "");
    setDesc(voice.description || "");
    setGender(voice.gender || "");
    if (voice.language_code) {
      ensureLang(voice.language_code);
      setLang(voice.language_code);
    }
    const base = voice.base_voice || null;
    setBaseVoice(base);
    if (remixRef.current) remixRef.current.open = Boolean(base);
    setError(null);
    router.push("/design");
    toast(
      'Loaded the design. Press "Design" to create it. Each run gives a slightly different voice.',
      { timeout: 6000 },
    );
    requestAnimationFrame(() => nameRef.current?.focus());
  });

  async function chooseBase() {
    const v = await pickVoice({
      title: "Start from which voice?",
      selectedId: baseVoice,
    });
    if (v) setBaseVoice(v.id);
  }

  async function submit() {
    // Ctrl + Enter skips the disabled button: the note already says why it cannot start.
    if (busyRef.current || result.kind === "designing" || block) return;
    setError(null);
    if (!isEnabled("voice_design") || !limits) {
      setError(new Error("Voice design is not available right now."));
      return;
    }
    const form = {
      name,
      description: desc,
      gender,
      language_code: lang,
      base_voice: baseVoice,
      variants,
    };
    const problem = designProblem(form, limits);
    if (problem) {
      setError(new Error(problem.message));
      const target = {
        name: nameRef,
        description: descRef,
        language: langRef,
        variants: variantsRef,
      }[problem.field];
      target.current?.focus();
      return;
    }
    if (list && overQuota(list.count, list.cap, variants)) {
      setError(
        new Error(
          `This would go over your workspace's limit (${quotaLine(list.count, list.cap!)}). Delete voices or design fewer variants.`,
        ),
      );
      return;
    }

    busyRef.current = true;
    setBusy(true);
    try {
      const body = designRequest(form);
      const est = await api(orgPath("/estimates"), { method: "POST", body });
      const job = await api(orgPath("/jobs"), {
        method: "POST",
        body: { ...body, max_authorized_credits: est.maximum_credits },
        idempotencyKey: newKey(),
      });
      emit("job-accepted", { id: job.job_id, status: job.status });
      const saved: Saved = {
        id: job.job_id,
        name: body.name,
        variants,
        started: clock(),
      };
      store.set(SAVED_JOB, saved);
      dispatchPick({ type: "cancel" });
      follow(saved, { id: job.job_id, status: job.status });
    } catch (err: any) {
      // The 3-job limit, or a balance that went below zero since it was loaded: said as on every page.
      const latest =
        err?.code === "INSUFFICIENT_CREDITS" ? await loadBalance() : null;
      const text = sharedSubmitText(err, latest);
      setError(text ? new Error(text) : err);
      if (err?.code === "ACTIVE_JOB_EXISTS") loadActiveJobs();
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  /** "Keep this one": confirm (the others are deleted for good), then pick. */
  async function keep(v: ServerVoice, candidates: ServerVoice[]) {
    if (pick.phase === "confirming" || pick.phase === "picking") return;
    dispatchPick({ type: "ask", voiceId: v.id });
    if (!(await confirmPick(v, candidates))) {
      dispatchPick({ type: "cancel" });
      return;
    }
    dispatchPick({ type: "confirm" });
    try {
      const { kept, deleted_ids } = await pickVariant(v);
      dispatchPick({
        type: "done",
        keptId: kept.id,
        deletedIds: deleted_ids,
      });
      setResult((r) =>
        r.kind === "done"
          ? {
              ...r,
              voices: r.voices.map((x) =>
                x.id === kept.id
                  ? kept
                  : deleted_ids.includes(x.id)
                    ? { ...x, status: "purge_pending" }
                    : x,
              ),
            }
          : r,
      );
      toast(
        deleted_ids.length
          ? `Kept Variant ${kept.ordinal}. The other ${deleted_ids.length === 1 ? "variant was" : `${deleted_ids.length} variants were`} deleted.`
          : `Kept "${kept.name}".`,
      );
      requestAnimationFrame(() => useRefBtn.current?.focus());
    } catch (err) {
      dispatchPick({ type: "fail", message: errorText(err) });
    }
  }

  function designAnother() {
    store.set(SAVED_JOB, null);
    setName("");
    setDesc("");
    setResult({ kind: "empty" });
    dispatchPick({ type: "cancel" });
    nameRef.current?.focus();
  }

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    submit();
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      submit();
    }
  };

  function slotView(slot: VariantSlot, candidates: ServerVoice[]) {
    const v = slot.voice;
    const label = `Variant ${slot.ordinal}`;
    const picking = pick.phase === "picking" && pick.voiceId === v?.id;
    const locked = pick.phase === "confirming" || pick.phase === "picking";
    let body;
    let action;
    if (slot.state === "failed") {
      body = <span className="hint">Could not be created. Not charged.</span>;
      action = <span className="pill error">Failed</span>;
    } else if (slot.state === "pending") {
      body = <span className="hint">Still being made…</span>;
      action = <span className="spinner" />;
    } else if (slot.state === "deleted") {
      body = (
        <span className="hint">Deleted when you kept another variant.</span>
      );
      action = <span className="pill">Deleted</span>;
    } else {
      body = v?.has_preview ? (
        <Player voiceSample={v.id} label={`${label} sample`} />
      ) : (
        <span className="hint">No sample</span>
      );
      action =
        slot.state === "kept" ? (
          <span className="pill ok">
            <Icon name="check" />
            Kept
          </span>
        ) : (
          <button
            type="button"
            className="btn btn-sm btn-primary"
            disabled={locked}
            aria-label={`Keep ${label}`}
            data-tour="design-keep"
            onClick={() => v && keep(v, candidates)}
          >
            {picking ? <span className="spinner" /> : null}
            {picking ? "Keeping…" : "Keep this one"}
          </button>
        );
    }
    return (
      <div
        key={slot.ordinal}
        className={cx("take-pick", slot.state === "kept" && "chosen")}
        style={
          slot.state === "failed" || slot.state === "deleted"
            ? { opacity: 0.7 }
            : undefined
        }
      >
        <span className="variant-name">{label}</span>
        {body}
        {action}
      </div>
    );
  }

  function renderResult() {
    if (result.kind === "designing") {
      const { saved, status } = result;
      const requested = requestedVariants(result.job, saved);
      return (
        <div className="result-empty">
          <div>
            <GhostWave />
            <strong>{`Designing ${requested} variant${requested === 1 ? "" : "s"} of "${saved.name}"`}</strong>
            <p>
              {`${STATUS_LABELS[status] || status}. ${DESIGN_WAIT_NOTE} `}
              <Elapsed started={saved.started} />
            </p>
            <p className="hint">
              You can leave this page; the variants wait for you here and in
              Voices.
            </p>
          </div>
        </div>
      );
    }
    if (result.kind === "loading") {
      return (
        <div className="result-empty">
          <div>
            <span className="spinner" />
            <strong>Loading the variants…</strong>
          </div>
        </div>
      );
    }
    if (result.kind === "error") {
      return (
        <div className="result-empty">
          <div>
            <strong>Could not load the variants</strong>
            <p>{errorText(result.error)}</p>
            <button
              type="button"
              className="btn"
              onClick={() => showVariants(result.saved, result.job)}
            >
              <Icon name="refresh" />
              Try again
            </button>
          </div>
        </div>
      );
    }
    if (result.kind === "done") {
      const { saved, job, voices } = result;
      const slots = variantSlots(
        requestedVariants(job, saved),
        voices,
        job.status,
      );
      const candidates = voices.filter((v) => v.status === "candidate");
      const kept = voices.find((v) => v.status === "active") || null;
      const created = voices.length;
      const note = candidateNote(candidates);
      return (
        <div className="created">
          <h2 className="created-title">{saved.name}</h2>
          <p className="hint" id="design-outcome">
            {outcomeText({
              requested: slots.length,
              created,
              perUnit: limits?.creditsPerUnit || "0",
              charged: job.charged_credits,
            })}
            {!created && job.error_code
              ? ` ${errorText({ code: job.error_code })}`
              : ""}
          </p>
          {created ? (
            <div className="take-picks" style={{ marginTop: "12px" }}>
              {slots.map((slot) => slotView(slot, candidates))}
            </div>
          ) : null}
          {note ? (
            <p className="form-note" role="note">
              {note}
            </p>
          ) : null}
          {pick.phase === "error" ? (
            <div className="form-error" role="alert">
              {pick.message}
            </div>
          ) : null}
          <div className="created-actions">
            {kept ? (
              <button
                type="button"
                className="btn btn-primary"
                ref={useRefBtn}
                data-tour="design-use"
                onClick={() => {
                  emit("use-voice", fromServer(kept));
                  router.push("/speak");
                }}
              >
                <Icon name="speak" />
                Use in Speak
              </button>
            ) : candidates.length ? (
              <span className="hint">
                Listen to each, then keep your favourite.
              </span>
            ) : null}
            <button
              type="button"
              className="btn btn-quiet"
              onClick={designAnother}
            >
              Design another
            </button>
          </div>
        </div>
      );
    }
    return (
      <div className="result-empty">
        <div>
          <GhostWave />
          <strong>Your variants appear here</strong>
          <p>
            Listen to each and keep the one you like. The others are deleted.
          </p>
        </div>
      </div>
    );
  }

  const nameMax = limits?.name.max ?? 60;
  const descMax = limits?.description.max ?? 1000;
  const descMin = limits?.description.min ?? 0;
  const descLen = textLength(desc);
  const running = result.kind === "designing";

  return (
    <section
      className="page"
      id="page-design"
      data-page="design"
      hidden={!active}
    >
      <header className="page-head">
        <div>
          <h1>Voice design</h1>
          <p>
            Describe a voice, listen to the variants, then keep your favourite.
          </p>
        </div>
      </header>

      <div className="design-grid">
        <form
          className="panel panel-pad"
          id="design-form"
          noValidate
          onSubmit={onSubmit}
          onKeyDown={onKeyDown}
          aria-busy={busy || undefined}
        >
          <div className="field">
            <span className="label">Start from an idea</span>
            <div className="chips" id="idea-chips" data-tour="design-ideas">
              {IDEAS.map((idea) => (
                <button
                  key={idea.label}
                  type="button"
                  className="chip"
                  onClick={() => {
                    setName(idea.label);
                    setDesc(idea.desc);
                    setGender(idea.gender);
                    ensureLang(idea.lang);
                    setLang(idea.lang);
                    descRef.current?.focus();
                  }}
                >
                  {idea.label}
                </button>
              ))}
            </div>
          </div>

          <div className="field" data-tour="design-name">
            <label className="label" htmlFor="design-name">
              Name{" "}
              <span className="aside">{`${textLength(name)} / ${nameMax}`}</span>
            </label>
            <input
              className="input"
              id="design-name"
              maxLength={nameMax}
              required
              placeholder="For example: Late-night radio host"
              ref={nameRef}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </div>

          <div className="field" data-tour="design-description">
            <label className="label" htmlFor="design-desc">
              Describe the voice{" "}
              <span
                className={cx(
                  "aside",
                  descLen > 0 && descLen < descMin && "counter warn",
                )}
                id="design-desc-count"
              >{`${descLen.toLocaleString()} / ${descMax.toLocaleString()}`}</span>
            </label>
            <textarea
              className="textarea"
              id="design-desc"
              maxLength={descMax}
              rows={6}
              required
              aria-describedby="design-desc-hint"
              placeholder={
                "Who is speaking? Cover age, pitch, texture, accent, pace and attitude.\n\nFor example: a woman in her 40s with a low, smoky voice and a soft Irish lilt. Unhurried, intimate, a little amused, like she's sharing a secret."
              }
              ref={descRef}
              value={desc}
              onChange={(e) => setDesc(e.target.value)}
            />
            <p className="hint" id="design-desc-hint">
              {`At least ${descMin.toLocaleString()} characters.`}
            </p>
          </div>

          <div className="row">
            <div className="field" data-tour="design-language">
              <label className="label" htmlFor="design-lang">
                Language and accent
              </label>
              <select
                className="select"
                id="design-lang"
                ref={langRef}
                value={lang}
                onChange={(e) => setLang(e.target.value)}
              >
                {langs.map((c) => (
                  <option key={c} value={c}>
                    {`${languageName(c)} (${c})`}
                  </option>
                ))}
              </select>
            </div>
            <div className="field" data-tour="design-gender">
              <span className="label" id="gender-label">
                Gender
              </span>
              <div
                className="segmented"
                role="group"
                aria-labelledby="gender-label"
                id="design-gender"
              >
                {GENDERS.map(([value, text]) => (
                  <button
                    key={value}
                    type="button"
                    data-value={value}
                    aria-pressed={String(value === gender) as "true" | "false"}
                    onClick={() => setGender(value)}
                  >
                    {text}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <details
            className="advanced"
            id="remix-details"
            ref={remixRef}
            data-tour="design-remix"
          >
            <summary data-tour="design-remix-toggle">
              Start from a voice
            </summary>
            <div className="field">
              <span className="label" id="remix-label">
                Base voice <span className="aside">Optional</span>
              </span>
              <VoiceSlot
                id="remix-voice"
                aria-describedby="remix-label"
                voiceId={baseVoice}
                placeholder={NO_BASE}
                compact
                onClick={chooseBase}
              />
              <p className="hint">
                A built-in voice, or one of your voices or the Studio voices.
                Describe what to change about it. Same price per variant.
              </p>
              {baseVoice ? (
                <button
                  type="button"
                  className="btn btn-sm btn-quiet clear-remix"
                  onClick={() => setBaseVoice(null)}
                >
                  <Icon name="x" />
                  Remove base voice
                </button>
              ) : null}
            </div>
          </details>

          {limits ? (
            <div className="field" data-tour="design-variants">
              <span className="label" id="variants-label">
                Variants
              </span>
              <div
                className="segmented"
                role="group"
                aria-labelledby="variants-label"
                aria-describedby="design-estimate"
                id="design-variants"
                ref={variantsRef}
                tabIndex={-1}
              >
                {variantChoices(limits).map((n) => (
                  <button
                    key={n}
                    type="button"
                    aria-pressed={String(n === variants) as "true" | "false"}
                    onClick={() => setVariantChoice(n)}
                  >
                    {n}
                  </button>
                ))}
              </div>
              <p
                className="hint"
                id="design-estimate"
                data-tour="design-estimate"
                aria-live="polite"
              >
                <span className="cost-tag">
                  {estimateLine(limits.creditsPerUnit, variants)}
                </span>{" "}
                Only variants that are created are charged.
                {list?.cap != null
                  ? ` ${quotaLine(list.count, list.cap)} stored.`
                  : ""}
              </p>
            </div>
          ) : null}

          <div
            className="form-error"
            id="design-error"
            role="alert"
            hidden={!error}
          >
            {error ? errorText(error) : null}
          </div>
          <div
            className="form-note"
            id="design-block"
            role="status"
            hidden={!block || Boolean(error && block.text === errorText(error))}
          >
            {block ? (
              <p>
                {block.text}
                {block.reason === "busy" ? null : (
                  <>
                    {" "}
                    <Link href="/settings/credits">See credits</Link>
                  </>
                )}
              </p>
            ) : null}
          </div>

          <div className="composer-foot">
            <span className="hint">
              {`Makes ${variants} variant${variants === 1 ? "" : "s"}. You keep one. ${DESIGN_WAIT_HINT}`}
            </span>
            <button
              type="submit"
              className="btn btn-primary btn-lg"
              id="design-submit"
              data-tour="design-submit"
              title="Ctrl + Enter"
              disabled={busy || running || Boolean(block)}
            >
              {busy || running ? <span className="spinner" /> : null}
              <span className="btn-text">
                {busy ? "Starting…" : running ? "Designing…" : "Design voice"}
              </span>
            </button>
          </div>
        </form>

        <div>
          <div
            className={cx("panel result", running && "designing")}
            id="design-result"
            data-tour="design-result"
            aria-live="polite"
            aria-busy={running || result.kind === "loading" || undefined}
          >
            {renderResult()}
          </div>
        </div>
      </div>
    </section>
  );
}
