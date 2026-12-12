"use client";

import { useEffect, useState, type FormEvent } from "react";
import Image from "next/image";
import { api, errorText, onApiError } from "@/lib/api";
import {
  initAuth,
  onChange,
  pickableUsers,
  signIn,
  signOut,
  usesPicker,
} from "@/lib/auth";
import { creditAmount, readDirectory, type Directory } from "@/lib/admin";
import Operations from "./Operations";
import WorkspaceActions from "./WorkspaceActions";
import styles from "./admin.module.css";

type Access =
  | { status: "loading" | "signed-out" | "denied" }
  | { status: "admin"; id: string; email: string | null }
  | { status: "error"; message: string };

function DirectoryPane({
  actor,
  revision,
  onUpdated,
}: {
  actor: string;
  revision: number;
  onUpdated: () => void;
}) {
  const [input, setInput] = useState("");
  const [query, setQuery] = useState({
    filter: "",
    cursor: null as string | null,
  });
  const [back, setBack] = useState<(string | null)[]>([]);
  const [directory, setDirectory] = useState<Directory>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [selection, setSelection] = useState<{
    orgId: string;
    action: "credits" | "access";
  }>();

  useEffect(() => {
    const controller = new AbortController();
    readDirectory(query.filter, query.cursor, controller.signal).then(
      (data) => {
        if (controller.signal.aborted) return;
        setDirectory(data);
        setError("");
        setLoading(false);
      },
      (failure) => {
        if (controller.signal.aborted) return;
        setError(errorText(failure));
        setLoading(false);
      },
    );
    return () => controller.abort();
  }, [query, revision]);

  function navigate(filter: string, cursor: string | null) {
    setDirectory(undefined);
    setSelection(undefined);
    setLoading(true);
    setError("");
    setQuery({ filter, cursor });
  }

  function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBack([]);
    navigate(input.trim(), null);
  }

  const selected = directory?.items.find(
    (workspace) => workspace.org_id === selection?.orgId,
  );
  return (
    <section className={styles.panel} aria-labelledby="workspaces">
      <div className={styles.sectionTitle}>
        <h2 id="workspaces">Workspaces</h2>
        <form className={styles.search} onSubmit={search}>
          <label htmlFor="admin-workspace-search" className="sr-only">
            Find a workspace
          </label>
          <input
            id="admin-workspace-search"
            type="search"
            placeholder="Exact email, user ID, or workspace ID"
            value={input}
            onChange={(event) => setInput(event.target.value)}
            maxLength={254}
          />
          <button className={styles.secondary}>Search</button>
          {query.filter && (
            <button
              type="button"
              className={styles.secondary}
              onClick={() => {
                setInput("");
                setBack([]);
                navigate("", null);
              }}
            >
              Clear
            </button>
          )}
        </form>
      </div>
      {error && (
        <p role="alert" className={styles.error}>
          {error}
        </p>
      )}
      {loading && (
        <p role="status" className={styles.muted}>
          Loading workspaces…
        </p>
      )}
      {directory && !directory.items.length && (
        <p className={styles.muted}>No matching workspaces.</p>
      )}
      {directory && directory.items.length > 0 && (
        <div className={styles.tableOverflow}>
          <table className={styles.table}>
            <thead>
              <tr>
                <th scope="col">Workspace and owner</th>
                <th scope="col">Credits</th>
                <th scope="col">Access</th>
              </tr>
            </thead>
            <tbody>
              {directory.items.map((workspace) => (
                <tr key={workspace.org_id}>
                  <td>
                    <strong>{workspace.email ?? "Email unavailable"}</strong>
                    <small>{workspace.name}</small>
                    <code>{workspace.org_id}</code>
                    <div className={styles.workspaceButtons}>
                      <button
                        type="button"
                        className={styles.primary}
                        aria-haspopup="dialog"
                        aria-label={`Grant credits to ${workspace.email ?? workspace.org_id}`}
                        onClick={() =>
                          setSelection({
                            orgId: workspace.org_id,
                            action: "credits",
                          })
                        }
                      >
                        Grant credits
                      </button>
                      <button
                        type="button"
                        className={styles.secondary}
                        aria-haspopup="dialog"
                        aria-label={`Manage access for ${workspace.email ?? workspace.org_id}`}
                        onClick={() =>
                          setSelection({
                            orgId: workspace.org_id,
                            action: "access",
                          })
                        }
                      >
                        Manage access
                      </button>
                    </div>
                  </td>
                  <td>
                    {creditAmount(workspace.available)} available
                    <small>{creditAmount(workspace.reserved)} reserved</small>
                  </td>
                  <td>
                    <span
                      className={
                        workspace.org_active && workspace.user_active
                          ? styles.badge
                          : styles.inactive
                      }
                    >
                      {!workspace.org_active
                        ? "Workspace suspended"
                        : !workspace.user_active
                          ? "User suspended"
                          : "Active"}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {selected && selection && (
        <WorkspaceActions
          key={selected.org_id + ":" + selection.action}
          workspace={selected}
          actor={actor}
          action={selection.action}
          onClose={() => setSelection(undefined)}
          onUpdated={onUpdated}
        />
      )}
      {(back.length > 0 || directory?.next_cursor) && (
        <div className={styles.pagination}>
          <button
            type="button"
            className={styles.secondary}
            disabled={!back.length || loading}
            onClick={() => {
              navigate(query.filter, back.at(-1) ?? null);
              setBack(back.slice(0, -1));
            }}
          >
            Previous
          </button>
          <button
            type="button"
            className={styles.secondary}
            disabled={!directory?.next_cursor || loading}
            onClick={() => {
              if (!directory?.next_cursor) return;
              setBack([...back, query.cursor]);
              navigate(query.filter, directory.next_cursor);
            }}
          >
            Next
          </button>
        </div>
      )}
    </section>
  );
}

export default function AdminDashboard() {
  const [access, setAccess] = useState<Access>({ status: "loading" });
  const [revision, setRevision] = useState(0);
  const [sessionError, setSessionError] = useState("");
  const [signing, setSigning] = useState(false);

  useEffect(() => {
    let active = true;
    let check: AbortController | undefined;
    async function inspect(signedIn: boolean) {
      if (!active) return;
      check?.abort();
      if (!signedIn) {
        setAccess({ status: "signed-out" });
        return;
      }
      const controller = new AbortController();
      check = controller;
      try {
        const { user } = await api("/v1/me", { signal: controller.signal });
        if (controller.signal.aborted) return;
        setAccess(
          user?.is_admin === true
            ? { status: "admin", id: user.id, email: user.email ?? null }
            : { status: "denied" },
        );
      } catch (error) {
        if (!controller.signal.aborted)
          setAccess({ status: "error", message: errorText(error) });
      }
    }
    const unsubscribe = onChange((signedIn) => void inspect(signedIn));
    const onDenied = onApiError((error) => {
      if (error.status === 403) {
        check?.abort();
        setAccess({ status: "denied" });
      }
    });
    initAuth().then(inspect, (error) => {
      if (active) setAccess({ status: "error", message: errorText(error) });
    });
    return () => {
      active = false;
      check?.abort();
      unsubscribe();
      onDenied();
    };
  }, []);

  async function login(userId?: string) {
    setSessionError("");
    setSigning(true);
    try {
      await signIn({ userId, returnTo: "/admins" });
    } catch (error) {
      setSessionError(errorText(error));
    } finally {
      setSigning(false);
    }
  }

  function logout() {
    setAccess({ status: "loading" });
    void signOut().catch((error) =>
      setAccess({ status: "error", message: errorText(error) }),
    );
  }

  return (
    <main className={styles.dashboard}>
      <header className={styles.header}>
        <div className={styles.brand}>
          <Image src="/img/favicon.svg" width={34} height={34} alt="" />
          <div>
            <span>Adcuesta Audio</span>
            <h1>Administration</h1>
          </div>
        </div>
        {(access.status === "admin" || access.status === "denied") && (
          <div className={styles.profile}>
            {access.status === "admin" && access.email && (
              <span>{access.email}</span>
            )}
            <button className={styles.secondary} type="button" onClick={logout}>
              Sign out
            </button>
          </div>
        )}
      </header>
      {access.status === "admin" ? (
        <div className={styles.content}>
          <div className={styles.sectionTitle}>
            <nav
              className={styles.sections}
              aria-label="Administration sections"
            >
              <a href="#workspaces">Workspaces</a>
              <a href="#operations">Operations</a>
              <a href="#jobs">Jobs</a>
              <a href="#audit">Audit</a>
              <a href="#pricing">Pricing</a>
            </nav>
            <button
              className={styles.secondary}
              type="button"
              onClick={() => setRevision((value) => value + 1)}
            >
              Refresh
            </button>
          </div>
          <DirectoryPane
            key={access.id}
            actor={access.id}
            revision={revision}
            onUpdated={() => setRevision((value) => value + 1)}
          />
          <Operations revision={revision} />
        </div>
      ) : (
        <section className={styles.gate}>
          {access.status === "loading" && <p role="status">Checking access…</p>}
          {access.status === "denied" && (
            <>
              <h2>Admin access required</h2>
              <p>Sign in with an active platform administrator account.</p>
            </>
          )}
          {access.status === "error" && (
            <>
              <h2>Couldn’t check access</h2>
              <p role="alert">{access.message}</p>
              <button
                className={styles.secondary}
                type="button"
                onClick={() => window.location.reload()}
              >
                Retry
              </button>
            </>
          )}
          {access.status === "signed-out" && (
            <>
              <h2>Sign in to administer</h2>
              {usesPicker() ? (
                <div className={styles.signInOptions}>
                  {pickableUsers().map((user) => (
                    <button
                      key={user.id}
                      className={styles.secondary}
                      type="button"
                      disabled={signing}
                      onClick={() => void login(user.id)}
                    >
                      {user.name}
                    </button>
                  ))}
                </div>
              ) : (
                <button
                  className={styles.primary}
                  type="button"
                  disabled={signing}
                  onClick={() => void login()}
                >
                  {signing ? "Opening sign-in…" : "Sign in"}
                </button>
              )}
              {sessionError && (
                <p role="alert" className={styles.error}>
                  {sessionError}
                </p>
              )}
            </>
          )}
        </section>
      )}
    </main>
  );
}
