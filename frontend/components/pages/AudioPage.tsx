"use client";

// Sound effects (/sfx) and Music (/music): a clip from a text description (docs/plans/phase-8-sfx-music.md).
// One job per submit: POST estimates, then POST jobs with the estimate's maximum (the provider's longest clip) as
// max_authorized_credits. The Length control asks for a clip length (duration_seconds) or leaves it to the model
// (Auto). The job reserves the estimate's hold (the price of 30 s / 45 s on Auto, a little more than the length
// asked for otherwise), which is all the
// balance must cover to start, and is charged on the clip it makes: a longer clip is charged extra, and the
// balance may then go below zero. When it finishes, its one WAV clip is played here and saved to Audio clips. Shown only when the catalog enables the service (Studio shows the
// "not available" page otherwise).

import Link from "next/link";
import { useEffect, useReducer, useRef, useState } from "react";
import { emit, useOn } from "@/lib/bus";
import { api, errorText, fmtCredits, newKey } from "@/lib/api";
import {
  AUDIO_PAGES,
  audioEstimateLine,
  audioFailureText,
  audioLimits,
  audioPausedText,
  audioRequest,
  clampDuration,
  generationBlock,
  jobClip,
  lengthText,
  overageText,
  promptLength,
  promptProblem,
  sharedSubmitText,
  type AudioKind,
} from "@/lib/audio";
import { getModels, isEnabled, loadCatalog } from "@/lib/catalog";
import { canEditLibrary } from "@/lib/config";
import { getBalance, loadBalance } from "@/lib/credits";
import {
  STATUS_LABELS,
  getActiveJobs,
  loadActiveJobs,
  watchJob,
} from "@/lib/jobs";
import { orgPath } from "@/lib/org";
import {
  getCurrentProject,
  getProjects,
  newProject,
  setCurrentProject,
} from "@/lib/projects";
import { downloadAsset } from "@/lib/player";
import { store } from "@/lib/store";
import { toast } from "@/lib/toast";
import { Icon, cx } from "../ui";
import Player from "../Player";
import Mp3DownloadButton from "../Mp3DownloadButton";
import { Elapsed, GhostWave } from "./DesignPage";

const COPY: Record<
  AudioKind,
  { intro: string; placeholder: string; tip: string }
> = {
  sfx: {
    intro:
      "Describe a sound and get a clip back: footsteps on gravel, a door creaking open, rain on a tin roof.",
    placeholder:
      "What do you hear, where, and how does it change?\n\nFor example: slow footsteps on wet gravel, coming closer, light rain in the background.",
    tip: "Describe the sound: what it is, where it is and how it changes.",
  },
  music: {
    intro:
      "Describe a mood, genre and tempo to get a backing track or a sting for your scene.",
    placeholder:
      "Mood, genre, instruments and tempo.\n\nFor example: warm lo-fi hip hop with mellow piano and soft drums, about 80 BPM, calm and hopeful.",
    tip: "Describe the music: mood, genre, instruments and tempo.",
  },
};

const ESTIMATE_DELAY = 600; // ask for a price this long after the prompt stops changing

/** The time a job started (outside render, for the elapsed counter). */
const clock = () => Date.now();

type Saved = { id: string; prompt: string; started: number };
type Result =
  | { kind: "empty" }
  | { kind: "running"; saved: Saved; status: string }
  | { kind: "loading"; saved: Saved; job: any }
  | { kind: "error"; saved: Saved; job: any; error: any }
  | { kind: "failed"; saved: Saved; job: any }
  | { kind: "done"; saved: Saved; job: any; assetId: string | null };

const TERMINAL = ["COMPLETED", "FAILED"];

export default function AudioPage({
  kind,
  active,
}: {
  kind: AudioKind;
  active: boolean;
}) {
  const page = AUDIO_PAGES[kind];
  const copy = COPY[kind];
  const savedKey = `audioJob:${page.service}`; // the last job of this user and org, so a reload finds it again
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  const [prompt, setPrompt] = useState("");
  // The length asked for: Auto (none) until a length is set; the slider keeps its value while Auto is on.
  const [autoLength, setAutoLength] = useState(true);
  const [length, setLength] = useState(page.seconds);
  const [projectChoice, setProjectChoice] = useState<string | null>(null); // "new" while the name dialog is open
  const [estimate, setEstimate] = useState<{ key: string; data: any } | null>(
    null,
  );
  const [estimateError, setEstimateError] = useState<{
    key: string;
    message: string;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [error, setError] = useState<{
    text: string;
    link?: { href: string; text: string };
  } | null>(null);
  const [result, setResult] = useState<Result>({ kind: "empty" });
  const promptRef = useRef<HTMLTextAreaElement>(null);
  const restored = useRef(false);

  useOn("catalog", rerender);
  useOn("balance", rerender);
  useOn("active-jobs", rerender);
  useOn("projects", rerender);
  useOn("current-project", rerender);

  const limits = audioLimits(getModels(page.service)[0], page);
  const problem = limits ? promptProblem(prompt, limits) : null;
  const project = getCurrentProject();
  const range = limits?.duration ?? page.duration;
  const seconds = clampDuration(length, range);
  const duration = autoLength ? null : seconds;
  const body =
    limits && !problem
      ? audioRequest(page.service, prompt, project, duration)
      : null;
  const key = body ? JSON.stringify(body) : null;
  const est = estimate && estimate.key === key ? estimate.data : null;
  const estimateFailed = Boolean(key && estimateError?.key === key);

  /** What to say when an estimate or a job is refused. */
  function submitErrorText(err: any) {
    if (err?.code === "SERVICE_DISABLED")
      return `${page.title} ${page.plural ? "are" : "is"} turned off right now.`;
    if (err?.code === "PROVIDER_UNAVAILABLE") return audioPausedText(err);
    return errorText(err);
  }

  // Ask for a price shortly after the prompt or the length stops changing.
  const wantEstimate = Boolean(active && key && !est && !estimateFailed);
  useEffect(() => {
    if (!wantEstimate || !key) return;
    const timer = setTimeout(async () => {
      try {
        const data = await api(orgPath("/estimates"), {
          method: "POST",
          body: JSON.parse(key),
        });
        setEstimate({ key, data });
        setEstimateError(null);
      } catch (err: any) {
        // A dropped connection or an expired session is retried on the next edit.
        if (!["NETWORK_ERROR", "UNAUTHENTICATED"].includes(err.code))
          setEstimateError({ key, message: submitErrorText(err) });
      }
    }, ESTIMATE_DELAY);
    return () => clearTimeout(timer);
    // submitErrorText only reads the page's fixed labels
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, wantEstimate]);

  // ---------------------------------------------------------------------------
  // Jobs

  /** Show the finished job: its clip, or why there is none. */
  async function showClip(saved: Saved, job: any) {
    if (job.status !== "COMPLETED") {
      setResult({ kind: "failed", saved, job });
      return;
    }
    setResult({ kind: "loading", saved, job });
    try {
      let assetId = jobClip(job, []);
      if (!assetId) {
        const { items } = await api(orgPath("/assets?limit=30"));
        assetId = jobClip(job, items);
      }
      setResult({ kind: "done", saved, job, assetId });
    } catch (err) {
      setResult({ kind: "error", saved, job, error: err });
    }
  }

  /** Follow a job until it finishes (lib/jobs.ts polls it and emits job-update and job-finished). */
  function follow(saved: Saved, job: any) {
    setResult({ kind: "running", saved, status: job?.status || "ACCEPTED" });
    watchJob(saved.id, job);
  }

  /** After a reload or an org switch: pick up this org's last job here, if there is one. */
  async function restore() {
    const saved = store.get<Saved | null>(savedKey, null);
    if (!saved?.id) return;
    try {
      const job = await api(orgPath(`/jobs/${saved.id}`));
      if (TERMINAL.includes(job.status)) await showClip(saved, job);
      else follow(saved, job);
    } catch {
      store.set(savedKey, null);
    }
  }

  useEffect(() => {
    if (!active) return;
    loadActiveJobs(); // every visit: how many generations the org is running
    if (restored.current) return;
    restored.current = true;
    restore();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- restore once, on the first visit
  }, [active]);

  useOn("job-update", (job: any) => {
    if (result.kind === "running" && job.id === result.saved.id)
      setResult({ ...result, status: job.status });
  });
  useOn("job-finished", (job: any) => {
    if (result.kind !== "running" || job.id !== result.saved.id) return;
    showClip(result.saved, job);
    emit("clips-changed");
    if (job.status === "COMPLETED")
      toast(`${page.clip} ready.`, { timeout: 3000 });
  });
  useOn("org-changed", () => {
    setResult({ kind: "empty" });
    setEstimate(null);
    setEstimateError(null);
    setError(null);
    restored.current = false;
    if (active) {
      restored.current = true;
      restore();
    }
  });

  // ---------------------------------------------------------------------------
  // Generate

  async function onSubmitError(err: any) {
    switch (err?.code) {
      case "INSUFFICIENT_CREDITS": {
        // The balance may have gone below zero since it was loaded: say why when it has.
        const latest = await loadBalance();
        setError({
          text: sharedSubmitText(err, latest) ?? errorText(err),
          link: { href: "/settings/credits", text: "See credits" },
        });
        break;
      }
      case "ACTIVE_JOB_EXISTS":
        setError({ text: sharedSubmitText(err)! });
        loadActiveJobs();
        break;
      case "SERVICE_DISABLED":
        setError({ text: submitErrorText(err) });
        loadCatalog().catch(() => {});
        break;
      case "PROVIDER_UNAVAILABLE":
        setError({ text: audioPausedText(err) });
        break;
      case "NOT_FOUND":
        setError({ text: errorText(err) });
        emit("reload-projects");
        break;
      default:
        setError({ text: errorText(err) });
    }
  }

  async function generate() {
    // Ctrl + Enter skips the disabled button: the note already says why it cannot start.
    if (busyRef.current || result.kind === "running" || block) return;
    setError(null);
    if (!limits || !isEnabled(page.service)) {
      setError({ text: submitErrorText({ code: "SERVICE_DISABLED" }) });
      return;
    }
    if (problem || !body) {
      setError({ text: problem || "Describe what you want to hear." });
      promptRef.current?.focus();
      return;
    }
    busyRef.current = true;
    setBusy(true);
    try {
      const fresh = await api(orgPath("/estimates"), { method: "POST", body });
      setEstimate({ key: key!, data: fresh });
      const idempotencyKey = newKey();
      const send = () =>
        api(orgPath("/jobs"), {
          method: "POST",
          body: { ...body, max_authorized_credits: fresh.maximum_credits },
          idempotencyKey,
        });
      let res;
      try {
        res = await send();
      } catch (err: any) {
        // A dropped connection: send the same request with the same key, so it cannot run twice.
        if (err.code !== "NETWORK_ERROR") throw err;
        res = await send();
      }
      emit("job-accepted", { id: res.job_id, status: res.status });
      const saved: Saved = {
        id: res.job_id,
        prompt: body.prompt,
        started: clock(),
      };
      store.set(savedKey, saved);
      follow(saved, { id: res.job_id, status: res.status });
    } catch (err) {
      await onSubmitError(err);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  function makeAnother() {
    store.set(savedKey, null);
    setResult({ kind: "empty" });
    promptRef.current?.focus();
  }

  // ---------------------------------------------------------------------------
  // Render

  function renderResult() {
    if (result.kind === "running") {
      return (
        <div className="result-empty">
          <div>
            <GhostWave />
            <strong>{`Making your ${page.clip.toLowerCase()}`}</strong>
            <p>
              {`${STATUS_LABELS[result.status] || result.status}. `}
              <Elapsed started={result.saved.started} />
            </p>
            <p className="hint">
              You can leave this page; the clip is saved to Audio clips.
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
            <strong>Loading the clip…</strong>
          </div>
        </div>
      );
    }
    if (result.kind === "error") {
      return (
        <div className="result-empty">
          <div>
            <strong>Could not load the clip</strong>
            <p>{errorText(result.error)}</p>
            <button
              type="button"
              className="btn"
              onClick={() => showClip(result.saved, result.job)}
            >
              <Icon name="refresh" />
              Try again
            </button>
          </div>
        </div>
      );
    }
    if (result.kind === "failed" || result.kind === "done") {
      const { saved, job } = result;
      const assetId = result.kind === "done" ? result.assetId : null;
      // The job's own held length (held_output_ms); the catalog's only when the job has none.
      const overage =
        result.kind === "done"
          ? overageText(
              { service: page.service, ...job },
              limits?.maxOutputMs ?? page.seconds * 1000,
            )
          : null;
      const paused =
        result.kind === "failed"
          ? audioFailureText({ service: page.service, ...job })
          : null;
      const file = `adcuesta-${kind}-${(assetId || saved.id).slice(0, 8)}`;
      return (
        <div className="created">
          <h2 className="created-title">{page.clip}</h2>
          <p className="hint" id={`${kind}-outcome`}>
            {result.kind === "failed"
              ? paused
                ? `${paused} Your credits were returned.`
                : "The clip could not be made. Your credits were returned."
              : job.charged_credits != null
                ? `Charged ${fmtCredits(job.charged_credits)} credits.${overage ? ` ${overage}` : ""}`
                : ""}
          </p>
          {result.kind === "done" ? (
            assetId ? (
              <div style={{ marginTop: "12px" }}>
                <Player assetId={assetId} autoplay label={page.clip} />
              </div>
            ) : (
              <p className="hint">
                The clip is in <Link href="/clips">Audio clips</Link>.
              </p>
            )
          ) : null}
          <p className="prompt">{saved.prompt}</p>
          <div className="created-actions">
            {assetId ? (
              <>
                <button
                  type="button"
                  className="btn"
                  title="Download WAV"
                  onClick={() => downloadAsset(assetId, `${file}.wav`)}
                >
                  <Icon name="download" />
                  WAV
                </button>
                <Mp3DownloadButton assetId={assetId} filename={`${file}.mp3`} />
              </>
            ) : null}
            <button
              type="button"
              className="btn btn-quiet"
              onClick={makeAnother}
            >
              Make another
            </button>
          </div>
        </div>
      );
    }
    return (
      <div className="result-empty">
        <div>
          <GhostWave />
          <strong>Your clip appears here</strong>
          <p>Play it, download it, or find it later in Audio clips.</p>
        </div>
      </div>
    );
  }

  const running = result.kind === "running";
  // Only the hold has to be covered to start; a longer clip is charged extra afterwards.
  const block = generationBlock({
    balance: getBalance(),
    needed: est?.estimated_credits,
    activeJobs: getActiveJobs(),
  });

  const min = limits?.prompt.min ?? 3;
  const max = limits?.prompt.max ?? 1000;
  const len = promptLength(prompt);
  const outOfBounds = len < min || len > max;
  const disabled = busy || running || !limits || outOfBounds || Boolean(block);

  let estimateText = limits ? audioEstimateLine(limits, est, duration) : "";
  if (estimateFailed) estimateText = estimateError!.message;

  return (
    <section
      className="page"
      id={`page-${kind}`}
      data-page={kind}
      hidden={!active}
    >
      <header className="page-head">
        <div data-tour={`${kind}-head`}>
          <h1>{page.title}</h1>
          <p>{copy.intro}</p>
        </div>
        <div className="project-pick" data-tour={`${kind}-project`}>
          <label htmlFor={`${kind}-project`}>
            <Icon name="folder" />
            Save to
          </label>
          <select
            className="select"
            id={`${kind}-project`}
            value={projectChoice ?? (project || "")}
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

      <div className="design-grid">
        <form
          className="panel panel-pad"
          id={`${kind}-form`}
          noValidate
          aria-busy={busy || undefined}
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
          <div className="field" data-tour={`${kind}-prompt`}>
            <label className="label" htmlFor={`${kind}-prompt`}>
              Describe it{" "}
              <span
                className={cx(
                  "aside",
                  len > 0 && outOfBounds && "counter warn",
                )}
                id={`${kind}-prompt-count`}
                data-tour={`${kind}-prompt-count`}
              >{`${len.toLocaleString()} / ${max.toLocaleString()}`}</span>
            </label>
            <textarea
              className="textarea"
              id={`${kind}-prompt`}
              maxLength={max}
              rows={6}
              required
              aria-describedby={`${kind}-prompt-hint`}
              placeholder={copy.placeholder}
              ref={promptRef}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
            />
            <p className="hint" id={`${kind}-prompt-hint`}>
              {`Text prompts only. ${copy.tip}`}
            </p>
          </div>

          {limits ? (
            <div className="field" data-tour={`${kind}-length`}>
              <span className="label" id={`${kind}-length-label`}>
                Length{" "}
                <span className="aside" id={`${kind}-length-value`}>
                  {autoLength ? "Auto" : lengthText(seconds)}
                </span>
              </span>
              <div
                className="segmented"
                role="group"
                aria-labelledby={`${kind}-length-label`}
                id={`${kind}-length-mode`}
                data-tour={`${kind}-length-mode`}
              >
                <button
                  type="button"
                  aria-pressed={autoLength}
                  onClick={() => setAutoLength(true)}
                >
                  Auto (no limit)
                </button>
                <button
                  type="button"
                  aria-pressed={!autoLength}
                  onClick={() => setAutoLength(false)}
                >
                  Set length
                </button>
              </div>
              {autoLength ? null : (
                <div className="length-pick">
                  <input
                    type="range"
                    className="range"
                    id={`${kind}-length`}
                    min={range.min}
                    max={range.max}
                    step={1}
                    value={seconds}
                    aria-label={`${page.clip} length`}
                    aria-valuetext={lengthText(seconds)}
                    aria-describedby={`${kind}-length-hint`}
                    onChange={(e) => setLength(Number(e.target.value))}
                  />
                  <span className="length-value" aria-hidden="true">
                    {lengthText(seconds)}
                  </span>
                </div>
              )}
              <p className="hint" id={`${kind}-length-hint`}>
                {autoLength
                  ? "The model picks how long the clip is."
                  : `From ${lengthText(range.min)} to ${lengthText(range.max)}. The model aims for this length; the clip is charged on its real length.`}
              </p>
              <p
                className={cx("hint", estimateFailed && "counter warn")}
                id={`${kind}-estimate`}
                data-tour={`${kind}-cost`}
                aria-live="polite"
              >
                <span className="cost-tag">{estimateText}</span>
              </p>
            </div>
          ) : null}

          <div
            className="form-error"
            id={`${kind}-error`}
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
            id={`${kind}-block`}
            role="status"
            hidden={!block || block.text === error?.text}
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
              Only the length of the clip is charged.
            </span>
            <button
              type="submit"
              className="btn btn-primary btn-lg"
              id={`${kind}-submit`}
              data-tour={`${kind}-submit`}
              title="Ctrl + Enter"
              disabled={disabled}
            >
              {busy || running ? <span className="spinner" /> : null}
              <span className="btn-text">
                {busy ? "Starting…" : running ? "Generating…" : "Generate"}
              </span>
            </button>
          </div>
        </form>

        <div>
          <div
            className={cx("panel result", running && "designing")}
            id={`${kind}-result`}
            data-tour={`${kind}-result`}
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
