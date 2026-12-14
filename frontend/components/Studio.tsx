"use client";

// The app shell: sign-in, organization, routing and page wiring.
// Boot: authenticate -> GET /v1/me -> pick org -> load catalog, balance and projects -> show the pages.
// Routes: services (/speak, /design, /sfx, /music), library (/voices, /clips), /settings/{account,credits,jobs,help}.
// Elements a guided tour points at carry data-tour="name" (lib/tour.ts); the overlay and the Help menu live in components/tour.
// Every page stays mounted and is hidden when it is not the current route, so it keeps its state.

import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { useEffect, useReducer, useRef, useState, type ReactNode } from "react";
import { AUTH_MODE, MOCK, SUPPORTS } from "@/lib/config";
import { emit, on, useOn } from "@/lib/bus";
import { errorText, onApiError } from "@/lib/api";
import {
  initAuth,
  isSignedIn,
  signIn,
  signOut,
  onChange,
  usesPicker,
  pickableUsers,
} from "@/lib/auth";
import {
  loadMe,
  getMe,
  getOrgs,
  getOrg,
  setOrg,
  recoverOrg,
  clearMe,
} from "@/lib/org";
import { loadCatalog, isEnabled } from "@/lib/catalog";
import { AUDIO_PAGES } from "@/lib/audio";
import { stopAll } from "@/lib/player";
import { stopAllWatchers } from "@/lib/jobs";
import { loadProjects, resetProjects, getTotalClips } from "@/lib/projects";
import { loadBalance } from "@/lib/credits";
import { errorToast, toast } from "@/lib/toast";
import { initials } from "@/lib/format";
import { pageTourId } from "@/lib/tour-content";
import { Icon } from "./ui";
import Toasts from "./Toasts";
import SystemDialogs from "./SystemDialogs";
import CreditsBadge from "./CreditsBadge";
import NotificationsBell from "./NotificationsBell";
import VoicePicker from "./VoicePicker";
import HelpMenu from "./tour/HelpMenu";
import TourOverlay from "./tour/TourOverlay";
import SpeakPage from "./pages/SpeakPage";
import DesignPage from "./pages/DesignPage";
import AudioPage from "./pages/AudioPage";
import VoicesPage from "./pages/VoicesPage";
import ClipsPage from "./pages/ClipsPage";
import SettingsPage from "./pages/SettingsPage";

const TITLES: Record<string, string> = {
  speak: "Speak",
  design: "Voice design",
  sfx: "Sound effects",
  music: "Music",
  voices: "Voices",
  clips: "Audio clips",
  settings: "Settings",
};
const SETTINGS_TABS: Record<string, string> = {
  account: "Account",
  credits: "Credits",
  activity: "Activity",
  help: "Help & tours",
};
const SERVICE_OF: Record<string, string> = {
  speak: "tts",
  design: "voice_design",
  sfx: AUDIO_PAGES.sfx.service,
  music: AUDIO_PAGES.music.service, // "bgm", the backend's name for music
};

function parsePath(pathname: string) {
  const parts = pathname.split("/").filter(Boolean);
  let page = parts[0] || "speak";
  let tab = parts[1] || "";
  if (!TITLES[page]) page = "speak";
  if (page === "settings" && tab === "jobs") tab = "activity";
  if (page === "settings" && !SETTINGS_TABS[tab]) tab = "account";
  return { page, tab };
}

// Without a catalog the Speak page still opens, with the parts that need a model faded.
const serviceOff = (page: string) =>
  Boolean(SERVICE_OF[page]) &&
  !isEnabled(SERVICE_OF[page]) &&
  !(page === "speak" && !SUPPORTS.catalog);

type Gate = { title: string; text?: string; actions?: ReactNode[] };

let booted = false; // boot once, also under React's development double effects

export default function Studio() {
  const pathname = usePathname();
  const params = useSearchParams();
  const { page, tab } = parsePath(pathname);
  const unavailable = serviceOff(page);

  const [gate, setGate] = useState<Gate | null>({ title: "Signing in…" });
  const [started, setStarted] = useState(false);
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  const startedRef = useRef(false);
  const routeReady = useRef(false);

  // Rail and org switch follow the catalog, the org and the project counts.
  useOn("catalog", rerender);
  useOn("org-changed", rerender);
  useOn("projects", rerender);

  // ---------------------------------------------------------------------------
  // Sign-in screen and full-page notices

  function showSignIn() {
    if (usesPicker()) {
      setGate({
        title: "Sign in to Adcuesta Audio",
        text:
          AUTH_MODE === "mock"
            ? "Demo mode: pick a sample user. Nothing leaves this browser."
            : "Local mode: sign in with the local gateway test account.",
        actions: [
          ...pickableUsers().map((u) => (
            <button
              key={u.id}
              type="button"
              className="btn gate-user"
              onClick={() => signIn({ userId: u.id }).catch(errorToast)}
            >
              <strong>{u.name}</strong>
              <span className="hint">{u.note}</span>
            </button>
          )),
          MOCK ? (
            <button
              key="reset"
              type="button"
              className="btn btn-quiet btn-sm"
              onClick={resetDemo}
            >
              Reset demo data
            </button>
          ) : null,
        ],
      });
      return;
    }
    setGate({
      title: "Sign in to Adcuesta Audio",
      text: "Use your email and password.",
      actions: [
        <button
          key="e"
          type="button"
          className="btn btn-primary btn-lg"
          onClick={() => signIn().catch(errorToast)}
        >
          Sign in with email
        </button>,
      ],
    });
  }

  function showSuspended() {
    stopAllWatchers();
    stopAll();
    setGate({
      title: "Account suspended",
      text: "This account is suspended. Contact support.",
      actions: [
        getOrgs().length > 1 ? (
          <button
            key="switch"
            type="button"
            className="btn"
            onClick={() => {
              const other = getOrgs().find((o: any) => o.id !== getOrg()?.id);
              if (other) {
                setGate(null);
                setOrg(other.id);
              }
            }}
          >
            Switch workspace
          </button>
        ) : null,
        <button
          key="out"
          type="button"
          className="btn"
          onClick={() => signOut()}
        >
          Sign out
        </button>,
      ],
    });
  }

  async function resetDemo() {
    (await import("@/lib/mock")).resetMock();
    toast("Demo data reset.", { timeout: 2000 });
  }

  // ---------------------------------------------------------------------------
  // Boot

  async function start() {
    setGate({ title: "Signing in…" });
    try {
      await loadMe();
      resetProjects();
      await Promise.all([loadCatalog(), loadBalance(), loadProjects()]);
    } catch (err: any) {
      if (err.code === "USER_SUSPENDED" || err.code === "ORG_SUSPENDED") {
        showSuspended();
        return;
      }
      if (err.code === "UNAUTHENTICATED") return; // onChange shows the sign-in screen
      setGate({
        title: "Could not start",
        text: errorText(err),
        actions: [
          <button
            key="retry"
            type="button"
            className="btn"
            onClick={() => location.reload()}
          >
            Try again
          </button>,
        ],
      });
      return;
    }
    if (!isSignedIn()) return;
    setGate(null);
    if (!startedRef.current) {
      startedRef.current = true;
      setStarted(true);
    } else {
      emit("org-changed", getOrg());
    }
    rerender();
  }

  function onSignedOut() {
    stopAllWatchers();
    stopAll();
    clearMe();
    if (startedRef.current)
      location.reload(); // drop every page's data from the last user
    else showSignIn();
  }

  useEffect(() => {
    if (booted) return;
    booted = true;
    on("org-changed", async () => {
      stopAll();
      resetProjects();
      try {
        // The catalog is per organization (GET /v1/orgs/:orgId/catalog).
        await Promise.all([loadCatalog(), loadBalance(), loadProjects()]);
      } catch (err) {
        errorToast(err);
      }
    });
    on("reload-projects", () => loadProjects().catch(() => {}));
    let recoveringOrg = false;
    onApiError(async (err: any) => {
      if (err.code === "USER_SUSPENDED" || err.code === "ORG_SUSPENDED")
        showSuspended();
      if (
        startedRef.current &&
        !recoveringOrg &&
        (err.code === "FORBIDDEN" || err.code === "NOT_FOUND")
      ) {
        recoveringOrg = true;
        try {
          if (await recoverOrg())
            toast(
              "You no longer have access to that workspace. Showing your personal workspace.",
              { timeout: 6000 },
            );
        } catch {
          /* The original API error is already shown by the caller. */
        } finally {
          recoveringOrg = false;
        }
      }
    });
    onChange((signedIn: boolean) => {
      if (signedIn) start();
      else onSignedOut();
    });
    (async () => {
      let signedIn = false;
      try {
        signedIn = await initAuth();
      } catch (err) {
        setGate({
          title: "Sign-in failed",
          text: errorText(err),
          actions: [
            <button
              key="retry"
              type="button"
              className="btn"
              onClick={() => {
                history.replaceState(null, "", "/");
                location.reload();
              }}
            >
              Try again
            </button>,
          ],
        });
        return;
      }
      if (signedIn) start();
      else showSignIn();
    })();
    // The boot runs once for the life of the page.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ---------------------------------------------------------------------------
  // Route changes: title, stop playback, move focus to the page heading

  const title = page === "settings" ? SETTINGS_TABS[tab] : TITLES[page];
  useEffect(() => {
    if (!started) return;
    document.title = `${title} | Adcuesta Audio`;
    stopAll();
    // Move focus to the page heading for keyboard and screen-reader users, without jumping on first load.
    if (routeReady.current) {
      const h1 = document.querySelector<HTMLElement>(
        `#page-${unavailable ? "unavailable" : page} h1`,
      );
      h1?.setAttribute("tabindex", "-1");
      h1?.focus({ preventScroll: true });
      window.scrollTo({ top: 0 });
    }
    routeReady.current = true;
  }, [started, pathname, title, page, unavailable]);

  // ---------------------------------------------------------------------------
  // Render

  const orgs = getOrgs();
  const org = getOrg();
  const me = getMe();
  const clipCount = started ? getTotalClips() : 0;
  const visible = (name: string) =>
    unavailable ? name === "unavailable" : name === page;
  const railLink = (
    route: string,
    href: string,
    icon: string,
    label: string,
    extra?: ReactNode,
  ) => (
    <Link
      href={href}
      data-route={route}
      data-tour={`rail-${route}`}
      aria-label={label}
      aria-current={route === page ? "page" : undefined}
    >
      <Icon name={icon} />
      <span className="label-text">{label}</span>
      {extra}
    </Link>
  );
  // A service the catalog does not enable is marked "Soon".
  const soon = (route: string) =>
    !SERVICE_OF[route] || serviceOff(route) ? (
      <span className="soon">Soon</span>
    ) : null;

  return (
    <>
      <div className="gate" id="gate" hidden={!gate}>
        <div className="gate-card">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/img/logo.svg" alt="" className="gate-logo" />
          <h1 id="gate-title">{gate?.title}</h1>
          <p id="gate-text">{gate?.text || ""}</p>
          <div className="gate-actions" id="gate-actions">
            {gate?.actions}
          </div>
        </div>
      </div>

      {started ? (
        <div className="shell" hidden={Boolean(gate)}>
          <aside className="rail">
            <Link
              className="brand"
              href="/speak"
              aria-label="Adcuesta Audio home"
            >
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src="/img/logo.svg" alt="" />
              <span className="brand-name">
                Adcuesta Audio<small>Voice studio</small>
              </span>
            </Link>

            <nav className="nav" aria-label="Main">
              <div
                className="nav-group"
                role="group"
                aria-labelledby="nav-services"
                data-tour="rail-services"
              >
                <h2 className="nav-heading" id="nav-services">
                  Services
                </h2>
                {railLink("speak", "/speak", "speak", "Speak", soon("speak"))}
                {railLink(
                  "design",
                  "/design",
                  "design",
                  "Voice design",
                  soon("design"),
                )}
                {railLink("sfx", "/sfx", "sfx", "Sound effects", soon("sfx"))}
                {railLink("music", "/music", "music", "Music", soon("music"))}
              </div>
              <div
                className="nav-group"
                role="group"
                aria-labelledby="nav-library"
                data-tour="rail-library"
              >
                <h2 className="nav-heading" id="nav-library">
                  Asset library
                </h2>
                {railLink("voices", "/voices", "voices", "Voices")}
                {railLink(
                  "clips",
                  "/clips",
                  "clips",
                  "Audio clips",
                  <span
                    className="count"
                    id="nav-clip-count"
                    hidden={!clipCount}
                  >
                    {clipCount > 999 ? "999+" : String(clipCount)}
                  </span>,
                )}
              </div>
            </nav>

            <div className="rail-foot">
              <label
                className="org-switch"
                data-tour="org-switch"
                hidden={orgs.length < 2}
              >
                <span className="sr-only">Workspace</span>
                <select
                  className="select"
                  id="org-switch"
                  value={org?.id || ""}
                  onChange={(e) => setOrg(e.target.value)}
                >
                  {orgs.map((o: any) => (
                    <option key={o.id} value={o.id}>
                      {o.name}
                    </option>
                  ))}
                </select>
              </label>
              <Link
                className="account-link"
                href="/settings/account"
                data-route="settings"
                data-tour="rail-settings"
                aria-label="Settings"
                aria-current={page === "settings" ? "page" : undefined}
              >
                <span
                  className="avatar-initials"
                  id="rail-initials"
                  aria-hidden="true"
                >
                  {initials(me?.user.email)}
                </span>
                <span className="account-text">
                  <strong id="rail-name">
                    {org?.name || me?.user.email || "Your workspace"}
                  </strong>
                  <small>Settings</small>
                </span>
                <Icon name="settings" className="gear" />
              </Link>
            </div>
          </aside>

          <main className="main" id="main" tabIndex={-1}>
            <div className="topbar">
              <HelpMenu page={page} tab={tab} />
              <div className="topbar-slot" data-tour="topbar-bell">
                <NotificationsBell />
              </div>
              <div className="topbar-slot" data-tour="topbar-credits">
                <CreditsBadge />
              </div>
            </div>

            <SpeakPage active={visible("speak")} />
            <DesignPage active={visible("design")} />
            <VoicesPage active={visible("voices")} params={params} />

            <AudioPage kind="sfx" active={visible("sfx")} />
            <AudioPage kind="music" active={visible("music")} />

            <ClipsPage active={visible("clips")} params={params} />
            <SettingsPage active={visible("settings")} tab={tab} />

            {/* A service that is switched off in the catalog */}
            <section
              className="page"
              id="page-unavailable"
              data-page="unavailable"
              hidden={!visible("unavailable")}
            >
              <header className="page-head">
                <div>
                  <h1 id="unavailable-title">
                    {unavailable ? TITLES[page] : "Not available"}
                  </h1>
                </div>
              </header>
              <div className="panel soon-panel">
                <Icon
                  name={SERVICE_OF[page] ? page : "speak"}
                  className="soon-icon"
                />
                <strong>This isn&apos;t available yet</strong>
                <p>
                  It will appear here as soon as it&apos;s switched on for your
                  workspace.
                </p>
                <Link className="btn" href="/clips">
                  Go to Audio clips
                </Link>
              </div>
            </section>
          </main>
        </div>
      ) : null}

      {started ? <VoicePicker /> : null}
      {started && !gate && me?.user?.id ? (
        <TourOverlay
          key={me.user.id}
          pageTour={unavailable ? undefined : pageTourId(page, tab)}
        />
      ) : null}
      <SystemDialogs />
      <Toasts />
    </>
  );
}
