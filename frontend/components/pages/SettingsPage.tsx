"use client";

// Settings: Account (read-only, from /v1/me), Credits (balance and ledger) and Jobs, plus the job details dialog.

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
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
import { getMe, getOrg, orgPath } from "@/lib/org";
import { projectName } from "@/lib/projects";
import { describeVoices } from "@/lib/voices";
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
    : ["COMPLETED", "FAILED"].includes(j.status)
      ? "Returned"
      : `${fmtCredits(j.reserved_credits)} held`;

// The ledger panel appends, like the original: an "empty" note, rows, and errors after them.
type LedgerEntry =
  | { kind: "row"; e: any }
  | { kind: "empty" }
  | { kind: "unsupported" }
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

  // Jobs tab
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
      setLedger([{ kind: "unsupported" }]);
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

  // The original ran showAccount / showCreditsPage / showJobs on every route change to a settings tab.
  useEffect(() => {
    jobsVisible.current = active && tab === "jobs";
    if (!active) return;
    if (tab === "credits") showCreditsPage();
    if (tab === "jobs") loadJobs(false);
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
            <p>Your account, credits, and the generations in this workspace.</p>
          </div>
        </header>

        <div className="tabs" role="tablist" aria-label="Settings sections">
          {tabLink("account", "Account", "user")}
          {tabLink("credits", "Credits", "coin")}
          {tabLink("jobs", "Jobs", "jobs")}
        </div>

        <section
          className="settings-panel"
          id="settings-account"
          data-tab="account"
          role="tabpanel"
          aria-labelledby="tab-account"
          hidden={tab !== "account"}
        >
          <div className="account-grid">
            <div className="panel panel-pad">
              <h2 className="section-title">Account</h2>
              <p className="hint">
                From your sign-in. Contact your administrator to change it.
              </p>
              <div className="profile-row">
                <span
                  className="avatar-initials lg"
                  id="account-initials"
                  aria-hidden="true"
                >
                  {initials(me?.user.email)}
                </span>
                <dl className="usage grow" id="account-details">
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
                  onClick={() => signOut()}
                >
                  Sign out
                </button>
              </div>
            </div>
            <div className="account-side">
              <div className="panel panel-pad">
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
              <p>
                Credits held while a generation runs are charged for the audio
                made. The rest comes back.
              </p>
            </div>
          </header>
          <dl className="panel stat-strip" id="credits-summary">
            {summary ? (
              <>
                <div>
                  <dt>Available</dt>
                  <dd
                    className={balanceNegative(b?.available) ? "negative" : ""}
                  >
                    {b ? fmtCredits(b.available) : "–"}
                  </dd>
                </div>
                <div>
                  <dt>Reserved</dt>
                  <dd>{b ? fmtCredits(b.reserved) : "–"}</dd>
                </div>
              </>
            ) : null}
          </dl>
          <p
            className="form-note"
            id="credits-empty"
            hidden={!(b && !Number(b.available) && !Number(b.reserved))}
          >
            {summary ? NO_CREDITS : ""}
          </p>
          {summary && balanceNotes(b).length ? (
            <div className="form-note" id="credits-notes" role="status">
              {balanceNotes(b).map((text) => (
                <p key={text}>{text}</p>
              ))}
            </div>
          ) : null}
          <div className="panel" id="ledger-rows">
            {ledger.map((x, i) => {
              if (x.kind === "unsupported")
                return (
                  <div
                    key={i}
                    className="empty-state compact unavailable"
                    title="Not available yet"
                  >
                    <strong>Credit history</strong>
                    Credits added and used will be listed here.
                  </div>
                );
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
              return (
                <div key={i} className="job-row">
                  <span
                    className={`pill ${Number(e.available_delta) > 0 ? "ok" : ""}`}
                  >
                    {LEDGER_LABELS[e.kind] || e.kind}
                  </span>
                  <span className="job-summary">
                    {e.job_id
                      ? "Generation"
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
                </div>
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
        </section>

        <section
          className="settings-panel"
          id="settings-jobs"
          data-tab="jobs"
          role="tabpanel"
          aria-labelledby="tab-jobs"
          hidden={tab !== "jobs"}
        >
          <header className="page-head sub-head">
            <div>
              <h2 className="section-title">Jobs</h2>
              <p>
                Generations in this workspace, newest first. Open one to see its
                script and credits.
              </p>
            </div>
          </header>
          <div className="panel" id="jobs-list">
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
