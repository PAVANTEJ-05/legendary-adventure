"use client";

// Settings: Account (read-only, from /v1/me), Credits (balance and ledger), Activity, and Help & tours (every guided
// tour and the reset of tour progress), plus the job details dialog. Each tab opens with a line on what it is for.
// Elements a guided tour points at carry data-tour="name" (lib/tour.ts).

import Link from "next/link";
import { useEffect, useReducer, useRef, useState } from "react";
import { api, errorText, fmtCredits } from "@/lib/api";
import {
  AUDIO_PAGES,
  audioFailureText,
  audioLimits,
  balanceNegative,
  balanceNotes,
  overageText,
} from "@/lib/audio";
import { emit, useOn } from "@/lib/bus";
import { signOut } from "@/lib/auth";
import { SUPPORTS, devTtsPreview } from "@/lib/config";
import {
  LEDGER_LABELS,
  NO_CREDITS,
  deltaText,
  loadBalance,
} from "@/lib/credits";
import { getModels } from "@/lib/catalog";
import { fmtSeconds, fullTime, initials, relTime } from "@/lib/format";
import { STATUS_LABELS } from "@/lib/jobs";
import {
  JOB_STATUS_HELP,
  LEDGER_HELP,
  TOUR_KEYS,
  tourAction,
  tourChapters,
  tourDone,
  tourLength,
} from "@/lib/help";
import { getMe, getOrg, orgPath } from "@/lib/org";
import { projectName } from "@/lib/projects";
import { toast } from "@/lib/toast";
import {
  EMPTY_TOUR_STATE,
  WELCOME_TOUR,
  browserStore,
  readTourState,
  startTour,
  writeTourState,
} from "@/lib/tour";
import { TOURS } from "@/lib/tour-content";
import { describeVoices } from "@/lib/voices";
import { HelpGlyph } from "../tour/HelpMenu";
import { Dialog, FadedText, cx, fade } from "../ui";

const SERVICE_LABELS: Record<string, string> = {
  tts: "Speech",
  voice_design: "Voice design",
  sfx: "Sound effect",
  bgm: "Music",
  music: "Music",
};
const STATUS_TONE: Record<string, string> = {
  COMPLETED: "ok",
  FAILED: "error",
  RECONCILING: "designed",
  ACCEPTED: "kind-tts",
  PROCESSING: "kind-tts",
};
const ROLE_LABELS: Record<string, string> = {
  owner: "Owner",
  admin: "Admin",
  member: "Member",
};

const creditsText = (j: any) =>
  j.charged_credits != null
    ? `${fmtCredits(j.charged_credits)} charged`
    : j.status === "COMPLETED" || j.status === "FAILED"
      ? "No charge recorded"
      : `${fmtCredits(j.reserved_credits)} held`;

// The ledger panel appends, like the original: an "empty" note, rows, and errors after them.
type LedgerEntry =
  | { kind: "row"; e: any }
  | { kind: "empty" }
  | { kind: "error"; text: string };

type JobsView =
  | { kind: "none" }
  | { kind: "rows"; items: any[] }
  | { kind: "error"; text: string };

type Detail = { open: boolean; job: any | null; error: string | null };

export default function SettingsPage({
  active,
  tab,
}: {
  active: boolean;
  tab: string;
}) {
  // Credits tab
  const [summary, setSummary] = useState<{ b: any } | null>(null); // null until the first load
  const [ledger, setLedger] = useState<LedgerEntry[]>([]);
  const [ledgerMoreHidden, setLedgerMoreHidden] = useState(true);
  const [ledgerMoreDisabled, setLedgerMoreDisabled] = useState(false);
  const ledgerCursor = useRef<string | null>(null);
  const ledgerGen = useRef(0); // a reset drops the results of loads started before it

  // Activity tab
  const [jobs, setJobs] = useState<JobsView>({ kind: "none" });
  const [jobsMoreHidden, setJobsMoreHidden] = useState(true);
  const [jobsMoreDisabled, setJobsMoreDisabled] = useState(false);
  const jobsCursor = useRef<string | null>(null);
  const jobsVisible = useRef(false);

  // Job details
  const [detail, setDetail] = useState<Detail>({
    open: false,
    job: null,
    error: null,
  });
  const detailReq = useRef(0);

  // Help & tours tab: the list follows the saved tour progress.
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  useOn("tours-changed", rerender);

  // ---------------------------------------------------------------------------
  // Credits

  function showCreditsPage() {
    ledgerCursor.current = null;
    ledgerGen.current++;
    setLedger([]);
    setLedgerMoreHidden(true);
    loadBalance().then((b) => setSummary({ b }));
    loadLedger();
  }

  async function loadLedger() {
    if (!SUPPORTS.creditHistory) {
      setLedgerMoreHidden(true);
      return;
    }
    const gen = ledgerGen.current;
    setLedgerMoreDisabled(true);
    try {
      const c = ledgerCursor.current;
      const data = await api(
        orgPath(
          `/credits/ledger?limit=25${c ? `&cursor=${encodeURIComponent(c)}` : ""}`,
        ),
      );
      if (gen !== ledgerGen.current) return;
      ledgerCursor.current = data.next_cursor;
      setLedger((prev) => [
        ...prev,
        ...(!prev.length && !data.items.length
          ? [{ kind: "empty" } as const]
          : []),
        ...data.items.map((e: any) => ({ kind: "row", e }) as const),
      ]);
      setLedgerMoreHidden(!ledgerCursor.current);
    } catch (err) {
      if (gen !== ledgerGen.current) return;
      setLedger((prev) => [...prev, { kind: "error", text: errorText(err) }]);
    } finally {
      setLedgerMoreDisabled(false);
    }
  }

  // ---------------------------------------------------------------------------
  // Jobs

  async function loadJobs(append: boolean) {
    if (!append) jobsCursor.current = null;
    setJobsMoreDisabled(true);
    try {
      const c = jobsCursor.current;
      const data = await api(
        orgPath(
          `/jobs?limit=20${append && c ? `&cursor=${encodeURIComponent(c)}` : ""}`,
        ),
      );
      jobsCursor.current = data.next_cursor;
      setJobs((prev) =>
        append && prev.kind === "rows"
          ? { kind: "rows", items: [...prev.items, ...data.items] }
          : { kind: "rows", items: data.items },
      );
      setJobsMoreHidden(!jobsCursor.current);
    } catch (err) {
      setJobs({ kind: "error", text: errorText(err) });
    } finally {
      setJobsMoreDisabled(false);
    }
  }

  useOn("job-update", () => {
    if (jobsVisible.current) loadJobs(false);
  });
  useOn("job-accepted", () => {
    if (jobsVisible.current) loadJobs(false);
  });

  async function openJob(id: string) {
    const mine = ++detailReq.current;
    setDetail({ open: true, job: null, error: null });
    try {
      const j = await api(orgPath(`/jobs/${id}`));
      if (mine === detailReq.current) setDetail((d) => ({ ...d, job: j }));
    } catch (err) {
      if (mine === detailReq.current)
        setDetail((d) => ({ ...d, error: errorText(err) }));
    }
  }

  useEffect(() => {
    jobsVisible.current = active && tab === "activity";
    if (!active) return;
    if (tab === "credits") showCreditsPage();
    if (tab === "activity") loadJobs(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, tab]);

  // ---------------------------------------------------------------------------
  // Render

  const me = getMe();
  const org = getOrg();
  const accountRow = (label: string, value: string) => (
    <div>
      <dt>{label}</dt>
      <dd>{value}</dd>
    </div>
  );
  const tabLink = (name: string, label: string, icon: string) => (
    <Link
      role="tab"
      id={`tab-${name}`}
      href={`/settings/${name}`}
      data-tab={name}
      aria-selected={tab === name}
    >
      <svg>
        <use href={`#i-${icon}`} />
      </svg>
      {label}
    </Link>
  );
  const b = summary?.b;
  const userId = me?.user?.id || "";
  const tourState = readTourState(browserStore(), userId);

  function resetTours() {
    writeTourState(browserStore(), userId, {
      ...EMPTY_TOUR_STATE,
      seen: [],
    });
    toast(
      "Tour progress reset. The welcome tour will show next time you open the app.",
      {
        timeout: 6000,
        action: { label: "Start now", onClick: () => startTour(WELCOME_TOUR) },
      },
    );
  }

  return (
    <>
      <section
        className="page"
        id="page-settings"
        data-page="settings"
        hidden={!active}
      >
        <header className="page-head">
          <div>
            <h1>Settings</h1>
            <p>
              Your account, credits, the generations in this workspace, and
              guided tours of the studio.
            </p>
          </div>
        </header>

        <div
          className="tabs"
          role="tablist"
          aria-label="Settings sections"
          data-tour="settings-tabs"
        >
          {tabLink("account", "Account", "user")}
          {tabLink("credits", "Credits", "coin")}
          {tabLink("activity", "Activity", "jobs")}
          <Link
            role="tab"
            id="tab-help"
            href="/settings/help"
            data-tab="help"
            aria-selected={tab === "help"}
          >
            <HelpGlyph />
            Help &amp; tours
          </Link>
        </div>

        <section
          className="settings-panel"
          id="settings-account"
          data-tab="account"
          role="tabpanel"
          aria-labelledby="tab-account"
          data-tour="settings-account"
          hidden={tab !== "account"}
        >
          <p className="section-intro">
            Who you&apos;re signed in as and which workspace you&apos;re in.
            Come here to check your role or sign out.
          </p>
          <div className="account-grid">
            <div className="panel panel-pad">
              <h2 className="section-title">Account</h2>
              <p className="hint">
                From your sign-in. Contact your administrator to change it.
              </p>
              <div className="profile-row" data-tour="settings-profile">
                <span
                  className="avatar-initials lg"
                  id="account-initials"
                  aria-hidden="true"
                >
                  {initials(me?.user.email)}
                </span>
                <dl
                  className="usage grow"
                  id="account-details"
                  data-tour="settings-account-details"
                >
                  {me?.user.email ? (
                    accountRow("Email", me.user.email)
                  ) : (
                    <div className="unavailable" {...fade(true)}>
                      <dt>Email</dt>
                      <dd>–</dd>
                    </div>
                  )}
                  {accountRow("Organization", org?.name || "–")}
                  {accountRow(
                    "Your role",
                    ROLE_LABELS[org?.role] || org?.role || "–",
                  )}
                </dl>
              </div>
              <div className="composer-foot">
                <span></span>
                <button
                  type="button"
                  className="btn"
                  id="sign-out"
                  data-tour="settings-sign-out"
                  onClick={() => signOut()}
                >
                  Sign out
                </button>
              </div>
            </div>
            <div className="account-side">
              <div className="panel panel-pad" data-tour="settings-usage">
                <h2 className="section-title">Usage</h2>
                <p className="hint">
                  Credits used and returned are listed on the Credits tab.
                </p>
                <p>
                  <Link className="btn btn-sm" href="/settings/credits">
                    See credits
                  </Link>
                </p>
              </div>
            </div>
          </div>
        </section>

        <section
          className="settings-panel"
          id="settings-credits"
          data-tab="credits"
          role="tabpanel"
          aria-labelledby="tab-credits"
          hidden={tab !== "credits"}
        >
          <header className="page-head sub-head">
            <div>
              <h2 className="section-title">Credits</h2>
              <p className="section-intro">
                Credits pay for everything you generate in this workspace.
                Available is what you can spend now. Reserved is held for
                generations still running.
              </p>
            </div>
          </header>
          <dl
            className="panel stat-strip"
            id="credits-summary"
            data-tour="settings-credits-summary"
          >
            {summary ? (
              <>
                <div data-tour="settings-credits-available">
                  <dt>Available</dt>
                  <dd
                    className={balanceNegative(b?.available) ? "negative" : ""}
                  >
                    {b ? fmtCredits(b.available) : "–"}
                  </dd>
                </div>
                <div data-tour="settings-credits-reserved">
                  <dt>Reserved</dt>
                  <dd>{b ? fmtCredits(b.reserved) : "–"}</dd>
                </div>
              </>
            ) : null}
          </dl>
          <p
            className="form-note"
            id="credits-empty"
            data-tour="settings-credits-notes"
            hidden={!(b && !Number(b.available) && !Number(b.reserved))}
          >
            {summary ? NO_CREDITS : ""}
          </p>
          {summary && balanceNotes(b).length ? (
            <div
              className="form-note"
              id="credits-notes"
              role="status"
              data-tour="settings-credits-notes"
            >
              {balanceNotes(b).map((text) => (
                <p key={text}>{text}</p>
              ))}
            </div>
          ) : null}
          <h3 className="list-title">Credit history</h3>
          <div className="panel" id="ledger-rows" data-tour="settings-ledger">
            {!SUPPORTS.creditHistory && (
              <div className="empty-state compact">
                <p>Transaction history is unavailable for this workspace.</p>
                <Link className="btn btn-sm" href="/settings/activity">
                  View generation activity
                </Link>
              </div>
            )}
            {ledger.map((x, i) => {
              if (x.kind === "empty")
                return (
                  <div key={i} className="empty-state compact">
                    <strong>No credit activity yet</strong>
                    Credits added and used will be listed here.
                  </div>
                );
              if (x.kind === "error")
                return (
                  <p key={i} className="hint" style={{ padding: "16px" }}>
                    {`Could not load credit activity: ${x.text}`}
                  </p>
                );
              const e = x.e;
              const Row = e.job_id ? "button" : "div";
              return (
                <Row
                  key={e.id}
                  className={cx("job-row", e.job_id && "link")}
                  {...(e.job_id && {
                    type: "button" as const,
                    onClick: () => openJob(e.job_id),
                  })}
                >
                  <span
                    className={`pill ${Number(e.available_delta) > 0 ? "ok" : ""}`}
                  >
                    {LEDGER_LABELS[e.kind] || e.kind}
                  </span>
                  <span className="job-summary">
                    {e.job_id
                      ? "Generation details"
                      : (e.reason_code || "").replace(/_/g, " ").toLowerCase()}
                  </span>
                  <strong className="ledger-amount">{deltaText(e)}</strong>
                  <time
                    className="hint"
                    dateTime={e.created_at}
                    title={fullTime(e.created_at)}
                  >
                    {relTime(e.created_at)}
                  </time>
                </Row>
              );
            })}
          </div>
          <div className="list-foot plain">
            <button
              type="button"
              className="btn"
              id="ledger-more"
              hidden={ledgerMoreHidden}
              disabled={ledgerMoreDisabled}
              onClick={() => loadLedger()}
            >
              Load more
            </button>
          </div>
          <details className="help-glossary" data-tour="settings-ledger-help">
            <summary>What the history entries mean</summary>
            <dl>
              {Object.entries(LEDGER_LABELS).map(([kind, label]) =>
                LEDGER_HELP[kind] ? (
                  <div key={kind}>
                    <dt>{label}</dt>
                    <dd>{LEDGER_HELP[kind]}</dd>
                  </div>
                ) : null,
              )}
            </dl>
          </details>
        </section>

        <section
          className="settings-panel"
          id="settings-activity"
          data-tab="activity"
          role="tabpanel"
          aria-labelledby="tab-activity"
          hidden={tab !== "activity"}
        >
          <header className="page-head sub-head">
            <div>
              <h2 className="section-title">Activity</h2>
              <p className="section-intro">
                Generations in this workspace, newest first. Each row shows its
                status and credits held or charged. Open a row for job details.
              </p>
            </div>
            <Link className="btn btn-sm" href="/settings/credits">
              View credits
            </Link>
          </header>
          <div className="panel" id="jobs-list" data-tour="settings-jobs">
            {jobs.kind === "error" ? (
              <p className="hint" style={{ padding: "16px" }}>
                {`Could not load jobs: ${jobs.text}`}
              </p>
            ) : jobs.kind === "rows" ? (
              jobs.items.length ? (
                jobs.items.map((j: any) => (
                  <JobRow key={j.id} j={j} onOpen={openJob} />
                ))
              ) : (
                <div className="empty-state compact">
                  <strong>No jobs yet</strong>
                  Generations will be listed here.
                </div>
              )
            ) : null}
          </div>
          <div className="list-foot plain">
            <button
              type="button"
              className="btn"
              id="jobs-more"
              hidden={jobsMoreHidden}
              disabled={jobsMoreDisabled}
              onClick={() => loadJobs(true)}
            >
              Load more
            </button>
          </div>
          <details className="help-glossary" data-tour="settings-job-statuses">
            <summary>What the statuses mean</summary>
            <dl>
              {Object.entries(STATUS_LABELS).map(([status, label]) =>
                JOB_STATUS_HELP[status] ? (
                  <div key={status}>
                    <dt>{label}</dt>
                    <dd>{JOB_STATUS_HELP[status]}</dd>
                  </div>
                ) : null,
              )}
            </dl>
          </details>
        </section>

        <section
          className="settings-panel"
          id="settings-help"
          data-tab="help"
          role="tabpanel"
          aria-labelledby="tab-help"
          hidden={tab !== "help"}
        >
          <header className="page-head sub-head">
            <div>
              <h2 className="section-title" data-tour="settings-help">
                Help &amp; tours
              </h2>
              <p className="section-intro">
                New here or need a refresher? Each tour walks you through one
                part of the studio, pointing at the real controls. They only
                show you around: nothing is generated and no credits are used.
              </p>
            </div>
          </header>
          <ul className="guide-cards" data-tour="settings-guides">
            {TOURS.map((t) => {
              const done = tourDone(tourState, t.id);
              const action = tourAction(tourState, t.id);
              const chapters = tourChapters(t);
              return (
                <li key={t.id} className="panel guide-card">
                  <div className="guide-card-body">
                    <h3 className="guide-card-title">
                      {t.title}
                      {done ? (
                        <span className="pill ok guide-card-done">
                          <svg aria-hidden="true">
                            <use href="#i-check" />
                          </svg>
                          Completed
                        </span>
                      ) : null}
                    </h3>
                    <p className="guide-card-summary">{t.summary}</p>
                    <p className="guide-card-meta">{tourLength(t)}</p>
                    {chapters.length ? (
                      <div className="guide-card-jump">
                        <span className="help-jump-label" aria-hidden="true">
                          Jump to
                        </span>
                        <ul
                          className="help-chapters"
                          aria-label={`Jump into the ${t.title} tour`}
                        >
                          {chapters.map((c) => (
                            <li key={c.index}>
                              <button
                                type="button"
                                className="help-chip"
                                onClick={() => startTour(t.id, c.index)}
                              >
                                {c.title}
                              </button>
                            </li>
                          ))}
                        </ul>
                      </div>
                    ) : null}
                  </div>
                  <button
                    type="button"
                    className={cx("btn btn-sm", !done && "btn-primary")}
                    aria-label={`${action} ${t.title}`}
                    onClick={() => startTour(t.id)}
                  >
                    {action}
                  </button>
                </li>
              );
            })}
          </ul>
          <div className="help-foot">
            <div
              className="panel panel-pad help-keys"
              data-tour="settings-tour-keys"
            >
              <h3 className="guide-card-title">Keyboard</h3>
              <dl>
                {TOUR_KEYS.map((k) => (
                  <div key={k.text}>
                    <dt>
                      {k.keys.map((key, i) => (
                        <span key={key}>
                          {i ? " + " : null}
                          <kbd>{key}</kbd>
                        </span>
                      ))}
                    </dt>
                    <dd>{k.text}</dd>
                  </div>
                ))}
              </dl>
            </div>
            <div
              className="panel panel-pad help-reset"
              data-tour="settings-tour-reset"
            >
              <h3 className="guide-card-title">Start over</h3>
              <p className="hint">
                Clears which tours you&apos;ve finished on this browser, so the
                welcome tour shows again next time you open the app.
              </p>
              <button
                type="button"
                className="btn btn-quiet btn-sm"
                id="tours-reset"
                disabled={!userId}
                onClick={resetTours}
              >
                Reset tour progress
              </button>
            </div>
          </div>
        </section>
      </section>

      {/* Job details */}
      <Dialog
        id="job-detail"
        labelledBy="job-detail-title"
        open={detail.open}
        onClose={() => setDetail((d) => ({ ...d, open: false }))}
      >
        <div className="dialog-inner">
          <div className="dialog-head">
            <h2 id="job-detail-title">Job</h2>
            <button
              className="btn btn-icon btn-quiet"
              data-close=""
              aria-label="Close"
            >
              <svg>
                <use href="#i-x" />
              </svg>
            </button>
          </div>
          <div className="dialog-body" id="job-detail-body">
            {detail.error ? (
              <p className="form-error">{detail.error}</p>
            ) : detail.job ? (
              <JobDetails
                j={detail.job}
                onReuse={(id) => {
                  setDetail((d) => ({ ...d, open: false }));
                  emit("reuse-job", id);
                }}
              />
            ) : (
              <p className="hint">Loading…</p>
            )}
          </div>
        </div>
      </Dialog>
    </>
  );
}

function JobRow({ j, onOpen }: { j: any; onOpen: (id: string) => void }) {
  const running = j.status === "ACCEPTED" || j.status === "PROCESSING";
  return (
    <button type="button" className="job-row link" onClick={() => onOpen(j.id)}>
      {running ? <span className="spinner"></span> : null}
      <span className={`pill ${STATUS_TONE[j.status] || ""}`}>
        {STATUS_LABELS[j.status] || j.status}
      </span>
      <strong>{SERVICE_LABELS[j.service] || j.service}</strong>
      {j.summary ? (
        <span className="job-summary">{j.summary}</span>
      ) : (
        <FadedText text="Script not available yet" className="job-summary" />
      )}
      <span className="hint">{creditsText(j)}</span>
      <time
        className="hint"
        dateTime={j.created_at}
        title={fullTime(j.created_at)}
      >
        {relTime(j.created_at)}
      </time>
    </button>
  );
}

function JobDetails({ j, onReuse }: { j: any; onReuse: (id: string) => void }) {
  const audioPage =
    j.service === "sfx"
      ? AUDIO_PAGES.sfx
      : j.service === "bgm"
        ? AUDIO_PAGES.music
        : null;
  // The job's own held length (held_output_ms); the catalog's only when the job has none.
  const overage = audioPage
    ? overageText(
        j,
        audioLimits(getModels(j.service)[0], audioPage)?.maxOutputMs ??
          audioPage.seconds * 1000,
      )
    : null;
  const row = (label: string, value: string | null | undefined) =>
    value == null || value === "" ? null : (
      <div>
        <dt>{label}</dt>
        <dd>{value}</dd>
      </div>
    );
  const noInput = !j.input;
  return (
    <>
      <dl className="usage job-facts">
        {devTtsPreview() && row("Job ID", j.id)}
        {row("Status", STATUS_LABELS[j.status] || j.status)}
        {row("Service", SERVICE_LABELS[j.service] || j.service)}
        {j.voices ? (
          row("Voices", describeVoices(j.voices))
        ) : (
          <div className="unavailable" {...fade(true)}>
            <dt>Voices</dt>
            <dd>–</dd>
          </div>
        )}
        {row(
          "Project",
          j.project_id
            ? projectName(j.project_id) || "Archived project"
            : "No project",
        )}
        {row("Held", `${fmtCredits(j.reserved_credits)} credits`)}
        {row(
          "Charged",
          j.charged_credits != null
            ? `${fmtCredits(j.charged_credits)} credits`
            : null,
        )}
        {row("Started", fullTime(j.created_at))}
        {row("Finished", j.finished_at ? fullTime(j.finished_at) : null)}
        {row(
          "Took",
          j.finished_at
            ? fmtSeconds(
                (Date.parse(j.finished_at) - Date.parse(j.created_at)) / 1000,
              )
            : null,
        )}
        {row(
          "Problem",
          j.error_code
            ? (audioFailureText(j) ?? errorText({ code: j.error_code }))
            : null,
        )}
      </dl>
      {j.status === "RECONCILING" ? (
        <p className="hint">
          We&apos;re checking this one. Your credits stay held for up to 15
          minutes.
        </p>
      ) : null}
      {overage ? <p className="hint">{overage}</p> : null}
      <h3 className="list-title">Script</h3>
      {j.input ? (
        <div className="job-script">
          {(j.input.turns || []).map((t: any, i: number) => (
            <p key={i}>
              <b>{`${t.speaker}: `}</b>
              {t.text}
              {t.style ? <span className="hint">{` (${t.style})`}</span> : null}
            </p>
          ))}
        </div>
      ) : (
        <FadedText
          text="Script not available yet"
          as="p"
          className="job-script"
        />
      )}
      <div className="dialog-actions">
        <button
          type="button"
          className={cx("btn btn-sm", noInput && "unavailable")}
          disabled={noInput}
          {...fade(noInput)}
          onClick={() => onReuse(j.id)}
        >
          Reuse script
        </button>
      </div>
    </>
  );
}
