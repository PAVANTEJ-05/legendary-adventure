"use client";

// Voice list (= mountVoiceBrowser): tabs (your voices / library), filters and the list.
// mode 'browse' on the Voices page, 'pick' inside the voice picker dialog.
// Your voices (GET .../voices): designs waiting for a pick, the org's voices (rename, Trash, the expiry question),
// the Studio voices every org can use (changed only by admins), and Trash (restore within 15 days).

import Link from "next/link";
import { useEffect, useMemo, useReducer, useState } from "react";
import { canUseVoiceLibrary } from "@/lib/config";
import { emit, useOn } from "@/lib/bus";
import { errorText } from "@/lib/api";
import { copyText, debounce, languageName } from "@/lib/format";
import {
  askPick,
  askRename,
  askTrash,
  fromServer,
  getDesigned,
  getLibrary,
  getLoadErrors,
  getVoiceList,
  isAdmin,
  keepExpiring,
  loadDesigned,
  loadLibrary,
  restoreFromTrash,
  retryLibrary,
  voiceTabs,
  type ServerVoice,
  type Voice,
} from "@/lib/voices";
import {
  TRASH_DAYS,
  canEditVoice,
  candidateNote,
  expiryNote,
  needsKeepDecision,
  quotaLine,
  timeLeft,
} from "@/lib/design";
import { Icon, Menu, NOT_YET, cx, type MenuItem } from "./ui";
import Player from "./Player";
import VoiceAvatar from "./VoiceAvatar";

const PAGE = 60;

type Filters = {
  q: string;
  lang: string;
  gender: string;
  pitch: string;
  collection: string;
};
const NO_FILTERS: Filters = {
  q: "",
  lang: "",
  gender: "",
  pitch: "",
  collection: "",
};

export type VoiceBrowserProps = {
  mode?: "browse" | "pick";
  selectedId?: string | null;
  onPick?: (v: Voice) => void;
  onUse?: (v: Voice) => void;
  onNavigate?: () => void;
  initialTab?: string | null;
  tabs?: string[];
};

/** A mini player for a voice's preview file, or nothing when it has none. */
const samplePlayer = (v: Voice, label: string) =>
  v.server ? (
    v.server.has_preview ? (
      <Player voiceSample={v.server.id} size="mini" label={label} />
    ) : null
  ) : v.sample ? (
    <Player src={v.sample} size="mini" label={label} />
  ) : null;

/** Candidates grouped by design job, newest design first. */
function byJob(candidates: ServerVoice[]) {
  const groups = new Map<string, ServerVoice[]>();
  for (const v of candidates) {
    const key = v.job_id || v.id;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(v);
  }
  return [...groups.values()].map((g) =>
    g.sort((a, b) => (a.ordinal ?? 0) - (b.ordinal ?? 0)),
  );
}

export default function VoiceBrowser(opts: VoiceBrowserProps) {
  const mode = opts.mode || "browse";
  const [tabs] = useState(() => opts.tabs || voiceTabs());
  const [tab, setTab] = useState(() =>
    opts.initialTab && tabs.includes(opts.initialTab)
      ? opts.initialTab
      : tabs[0],
  );
  const [filters, setFilters] = useState<Filters>(NO_FILTERS);
  const [query, setQuery] = useState(""); // the search box; filters.q follows it after a short pause
  const [limit, setLimit] = useState(PAGE);
  const [, rerender] = useReducer((n: number) => n + 1, 0);

  useOn("voices", rerender);

  const designed = getDesigned();
  const library = getLibrary();
  const errors = getLoadErrors();

  // Load whichever catalog the open tab needs (the loaders share one request).
  useEffect(() => {
    if (tab === "designed" && !getDesigned() && !getLoadErrors().designed)
      loadDesigned().catch(() => {});
    if (
      tab === "library" &&
      canUseVoiceLibrary() &&
      !getLibrary() &&
      !getLoadErrors().library
    )
      loadLibrary().catch(() => {});
  });

  const applyQuery = useMemo(
    () =>
      debounce((q: string) => {
        setFilters((f) => ({ ...f, q }));
        setLimit(PAGE);
      }, 180),
    [],
  );

  const listClass = cx("voice-list", mode === "browse" && "panel");

  function renderDesigned() {
    const list = getVoiceList();
    if (errors.designed && !designed)
      return errorPanel(errors.designed, () => loadDesigned().catch(() => {}));
    if (!designed || !list) return loadingPanel("Loading your voices…");
    const own = list.active.filter((v) => v.scope === "org");
    const studio = list.active.filter((v) => v.scope === "global");
    const pick = mode === "pick";
    const designLink = (text: string, primary = true) => (
      <Link
        className={cx("btn", primary && "btn-primary")}
        href="/design"
        onClick={() => opts.onNavigate?.()}
      >
        {text}
      </Link>
    );
    return (
      <>
        <div className="toolbar" data-tour="voices-yours">
          {list.cap != null ? (
            <span
              className={cx("hint", list.count >= list.cap && "counter warn")}
              id="voice-quota"
            >
              {`${quotaLine(list.count, list.cap)} stored. Voices in Trash count until they are deleted.`}
            </span>
          ) : (
            <span />
          )}
          {!pick ? designLink("Design a voice", false) : null}
        </div>

        {!pick && list.candidates.length ? (
          <>
            <div className="subhead">
              <h3>Waiting for your pick</h3>
            </div>
            <div className={listClass}>
              {byJob(list.candidates).map((g) => candidateGroup(g))}
            </div>
          </>
        ) : null}
        {pick && list.candidates.length ? (
          <p className="hint" style={{ margin: "0 0 10px" }}>
            {`${byJob(list.candidates).length === 1 ? "A design is" : `${byJob(list.candidates).length} designs are`} waiting for a pick on the Voices page. Keep a variant to use it here.`}
          </p>
        ) : null}

        <div className="subhead">
          <h3>Your voices</h3>
        </div>
        <div className={listClass}>
          {!own.length ? (
            <div className="empty-state compact">
              <strong>No designed voices yet</strong>
              Describe a voice, listen to the variants and keep your favourite.
              <div>{designLink("Design a voice")}</div>
            </div>
          ) : (
            own.map((v) => designedRow(v))
          )}
        </div>

        {studio.length ? (
          <>
            <div className="subhead">
              <h3>Studio voices</h3>
              <span className="hint">
                Made by the studio for every workspace.
              </span>
            </div>
            <div className={listClass}>{studio.map((v) => designedRow(v))}</div>
          </>
        ) : null}

        {!pick && list.trashed.length ? (
          <details className="designed-section" style={{ marginTop: "22px" }}>
            <summary className="hint">
              {`Trash (${list.trashed.length}). Restore within ${TRASH_DAYS} days.`}
            </summary>
            <div className={listClass} style={{ marginTop: "10px" }}>
              {list.trashed.map((v) => trashedRow(v))}
            </div>
          </details>
        ) : null}
      </>
    );
  }

  /** One design's variants, each with a sample and "Keep this one". */
  function candidateGroup(group: ServerVoice[]) {
    const [first] = group;
    const note = candidateNote(group);
    return (
      <div key={first.job_id || first.id} className="family">
        <div className="voice-row family-row">
          <VoiceAvatar id={first.voice_id} designed />
          <div className="info">
            <strong>
              {first.name}
              <span className="pill designed">{`${group.length} variant${group.length === 1 ? "" : "s"}`}</span>
            </strong>
            {note ? <p>{note}</p> : null}
          </div>
          <span />
          <span />
        </div>
        <div className="variants">
          {group.map((v) => (
            <div key={v.id} className="variant-row">
              {v.has_preview ? (
                <Player
                  voiceSample={v.id}
                  size="mini"
                  label={`${v.name}, variant ${v.ordinal} sample`}
                />
              ) : (
                <span className="hint">No sample</span>
              )}
              <span className="variant-name">{`Variant ${v.ordinal ?? "?"}`}</span>
              <button
                className="btn btn-sm btn-primary"
                type="button"
                onClick={() => askPick(v, group)}
              >
                Keep this one
              </button>
              <span />
            </div>
          ))}
        </div>
      </div>
    );
  }

  /** The keep-or-delete question for a voice that is about to expire. */
  function expiryQuestion(v: ServerVoice) {
    const note = expiryNote(v);
    const editable = canEditVoice(v, isAdmin());
    return (
      <div
        className="design-again"
        role="group"
        aria-label={`${v.name} is about to expire`}
        style={{ margin: "0 18px 12px" }}
      >
        <Icon name="alert" />
        <p className="hint">
          <strong className={cx(note.urgent && "counter warn")}>
            {note.text}
          </strong>{" "}
          {editable
            ? "Keep this voice? Keeping is free and gives it another year."
            : "The studio decides whether to keep it."}
        </p>
        {editable ? (
          <>
            <button
              className="btn btn-sm btn-primary"
              type="button"
              onClick={() => keepExpiring(v)}
            >
              Keep
            </button>
            <button
              className="btn btn-sm btn-quiet btn-danger"
              type="button"
              onClick={() => askTrash(v)}
            >
              Delete
            </button>
          </>
        ) : null}
      </div>
    );
  }

  /** A usable designed or Studio voice. */
  function designedRow(sv: ServerVoice) {
    const v = fromServer(sv);
    const selected = opts.selectedId === v.id;
    const studio = sv.scope === "global";
    const editable = canEditVoice(sv, isAdmin());
    const asking = needsKeepDecision(sv);
    const items: MenuItem[] = [
      ["Copy voice ID", () => copyText(v.id, "Voice ID copied")],
      [
        "Design a similar voice",
        () => {
          emit("design-prefill", { voice: sv });
          opts.onNavigate?.();
        },
      ],
    ];
    if (editable)
      items.push(["Rename", () => askRename(sv)], "-", [
        "Move to Trash",
        () => askTrash(sv),
        "danger",
      ]);
    return (
      <div key={sv.id} className={cx("family", selected && "selected")}>
        <div className={cx("voice-row", selected && "selected")}>
          <VoiceAvatar id={v.id} designed />
          <div className="info">
            <strong>
              {v.name}
              <span className="pill designed">
                {studio ? "Studio" : "Designed"}
              </span>
              {asking ? <span className="pill error">Expiring</span> : null}
            </strong>
            {v.description ? (
              <p title={v.description}>{v.description}</p>
            ) : null}
          </div>
          <div className="traits">
            {v.lang ? (
              <div>
                <b>{languageName(v.lang)}</b>
              </div>
            ) : null}
            {v.gender ? <div>{v.gender}</div> : null}
          </div>
          <div className="actions">
            {samplePlayer(v, `${v.name} sample`)}
            {mode === "pick" ? (
              <button
                className={cx("btn btn-sm", !selected && "btn-primary")}
                type="button"
                onClick={() => opts.onPick?.(v)}
              >
                {selected ? "Selected" : "Select"}
              </button>
            ) : (
              <>
                <button
                  className="btn btn-sm"
                  type="button"
                  title="Use this voice on the Speak page"
                  onClick={() => opts.onUse?.(v)}
                >
                  <Icon name="speak" />
                  <span className="btn-label">Use</span>
                </button>
                <Menu items={items} label={`More actions for ${v.name}`} />
              </>
            )}
          </div>
        </div>
        {asking && mode === "browse" ? expiryQuestion(sv) : null}
      </div>
    );
  }

  function trashedRow(v: ServerVoice) {
    const left = timeLeft(v.purge_after);
    const editable = canEditVoice(v, isAdmin());
    return (
      <div key={v.id} className="voice-row">
        <VoiceAvatar id={v.voice_id} designed />
        <div className="info">
          <strong>
            {v.name}
            {v.scope === "global" ? (
              <span className="pill designed">Studio</span>
            ) : null}
          </strong>
          <p>
            {left.text && !left.expired
              ? `Deleted for good in ${left.text}.`
              : "Being deleted."}
          </p>
        </div>
        <span />
        <div className="actions">
          {editable ? (
            <button
              className="btn btn-sm"
              type="button"
              onClick={() => restoreFromTrash(v)}
            >
              <Icon name="refresh" />
              Restore
            </button>
          ) : null}
        </div>
      </div>
    );
  }

  function renderLibrary() {
    if (!canUseVoiceLibrary()) {
      return (
        <div className="panel empty-state unavailable" title={NOT_YET}>
          <strong>Voice library</strong>
          Ready-made voices to preview and use will be listed here.
        </div>
      );
    }
    if (errors.library && !library)
      return errorPanel(errors.library, () => retryLibrary().catch(() => {}));
    if (!library) return loadingPanel("Loading the voice library…");

    const langs = [...new Set(library.map((v) => v.lang))].sort((a, b) =>
      languageName(a).localeCompare(languageName(b)),
    );
    const select = (
      key: keyof Filters,
      label: string,
      options: [string, string][],
    ) => (
      <select
        className="select"
        aria-label={label}
        value={filters[key]}
        onChange={(e) => {
          const value = e.target.value;
          setFilters((f) => ({ ...f, [key]: value }));
          setLimit(PAGE);
        }}
      >
        {options.map(([value, text]) => (
          <option key={value} value={value}>
            {text}
          </option>
        ))}
      </select>
    );

    const results = filterLibrary(library, filters);
    return (
      <>
        <div className="toolbar" data-tour="voices-filters">
          <input
            className="input search"
            type="search"
            placeholder="Search voices"
            aria-label="Search voices"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              applyQuery(e.target.value);
            }}
          />
          {select("lang", "Language", [
            ["", "All languages"],
            ...langs.map((l): [string, string] => [l, languageName(l)]),
          ])}
          {select("gender", "Gender", [
            ["", "Any gender"],
            ["female", "Female"],
            ["male", "Male"],
          ])}
          <span className="result-count" aria-live="polite">
            {`${results.length.toLocaleString()} voice${results.length === 1 ? "" : "s"}`}
          </span>
        </div>
        <div className={listClass}>
          {!results.length ? (
            <div className="empty-state">
              <strong>No voices match these filters</strong>
              Try a broader search or clear a filter.
              <div>
                <button
                  className="btn"
                  type="button"
                  onClick={() => {
                    setFilters(NO_FILTERS);
                    setQuery("");
                  }}
                >
                  Clear filters
                </button>
              </div>
            </div>
          ) : (
            <>
              {results.slice(0, limit).map((v) => voiceRow(v))}
              {results.length > limit ? (
                <div className="list-foot">
                  <button
                    className="btn"
                    type="button"
                    onClick={() => setLimit((n) => n + PAGE)}
                  >
                    {`Show ${Math.min(PAGE, results.length - limit)} more of ${(results.length - limit).toLocaleString()}`}
                  </button>
                </div>
              ) : null}
            </>
          )}
        </div>
      </>
    );
  }

  function voiceRow(v: Voice) {
    const selected = Boolean(
      opts.selectedId &&
        (opts.selectedId === v.id ||
          String(opts.selectedId).toLowerCase() === v.id.toLowerCase()),
    );
    const traits = v.designed ? (
      <div className="traits">
        {v.lang ? (
          <div>
            <b>{languageName(v.lang)}</b>
          </div>
        ) : null}
        {v.expires ? (
          <div>{`Kept until ${new Date(v.expires).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })}`}</div>
        ) : null}
      </div>
    ) : (
      <div className="traits">
        <div>
          <b>{v.accent || languageName(v.lang)}</b>
        </div>
        <div>
          {[v.gender, v.pitch && `${v.pitch} pitch`].filter(Boolean).join(", ")}
        </div>
        {v.persona ? <div>{v.persona.replace(/\s*\(.*\)$/, "")}</div> : null}
      </div>
    );

    return (
      <div key={v.id} className={cx("voice-row", selected && "selected")}>
        <VoiceAvatar id={v.id} designed={v.designed} />
        <div className="info">
          <strong>
            {v.name}
            {v.designed ? (
              <span className="pill designed">
                {v.type === "replicated" ? "Replicated" : "Designed"}
              </span>
            ) : null}
            {v.classic ? <span className="pill">Classic</span> : null}
          </strong>
          {v.description ? <p title={v.description}>{v.description}</p> : null}
        </div>
        {traits}
        <div className="actions">
          {samplePlayer(v, `${v.name} sample`)}
          {mode === "pick" ? (
            <button
              className={cx("btn btn-sm", !selected && "btn-primary")}
              type="button"
              onClick={() => opts.onPick?.(v)}
            >
              {selected ? "Selected" : "Select"}
            </button>
          ) : (
            <>
              <button
                className="btn btn-sm"
                type="button"
                title="Use this voice on the Speak page"
                onClick={() => opts.onUse?.(v)}
              >
                <Icon name="speak" />
                <span className="btn-label">Use</span>
              </button>
            </>
          )}
        </div>
      </div>
    );
  }

  return (
    <>
      {tabs.length > 1 ? (
        <div className="tabs" role="tablist" data-tour="voices-tabs">
          {tabs.map((t) => {
            const count =
              t === "designed"
                ? designed
                  ? designed.length
                  : null
                : library?.length;
            return (
              <button
                key={t}
                type="button"
                role="tab"
                aria-selected={String(t === tab) as "true" | "false"}
                onClick={() => {
                  setTab(t);
                  setLimit(PAGE);
                }}
              >
                {t === "designed" ? "Your voices" : "Library"}
                {count != null ? (
                  <span className="count">{count.toLocaleString()}</span>
                ) : null}
              </button>
            );
          })}
        </div>
      ) : null}
      <div>{tab === "designed" ? renderDesigned() : renderLibrary()}</div>
    </>
  );
}

function filterLibrary(lib: Voice[], f: Filters) {
  const q = f.q.trim().toLowerCase();
  const terms = q ? q.split(/\s+/) : [];
  return lib.filter((v) => {
    if (f.lang && v.lang !== f.lang) return false;
    if (f.gender && v.gender !== f.gender) return false;
    if (f.pitch && v.pitch !== f.pitch) return false;
    if (f.collection === "classic" && !v.classic) return false;
    if (f.collection === "extended" && v.classic) return false;
    if (terms.length) {
      const hay =
        `${v.name} ${v.id} ${v.accent} ${languageName(v.lang)} ${v.persona} ${v.context} ${v.description} ${v.gender}`.toLowerCase();
      return terms.every((t) => hay.includes(t));
    }
    return true;
  });
}

function loadingPanel(text: string) {
  return (
    <div className="panel empty-state">
      <div
        style={{
          display: "flex",
          justifyContent: "center",
          marginBottom: "10px",
        }}
      >
        <span className="spinner" />
      </div>
      {text}
    </div>
  );
}

function errorPanel(err: any, retry: () => void) {
  return (
    <div className="panel empty-state">
      <strong>Could not load voices</strong>
      {errorText(err)}
      <div>
        <button className="btn" type="button" onClick={retry}>
          <Icon name="refresh" />
          Try again
        </button>
      </div>
    </div>
  );
}
