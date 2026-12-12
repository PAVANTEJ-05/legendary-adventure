"use client";

import { useRef, useState, type FormEvent } from "react";
import { errorText } from "@/lib/api";
import {
  creditAmount,
  grantWorkspaceCredits,
  setAccountState,
  type Workspace,
} from "@/lib/admin";
import styles from "./admin.module.css";

export default function WorkspaceActions({
  workspace,
  actor,
  onUpdated,
}: {
  workspace: Workspace;
  actor: string;
  onUpdated: () => void;
}) {
  const [credits, setCredits] = useState("");
  const [grantReason, setGrantReason] = useState("");
  const [accountReason, setAccountReason] = useState("");
  const [target, setTarget] = useState<"organizations" | "users">(
    "organizations",
  );
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ error: boolean; message: string }>();
  const submitting = useRef(false);
  const user = target === "users";
  const active = user ? workspace.user_active : workspace.org_active;
  const account = user ? "user" : "workspace";
  const operation = active ? "Suspend" : "Reactivate";

  async function run(action: () => Promise<string>) {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setNotice(undefined);
    try {
      setNotice({ error: false, message: await action() });
      onUpdated();
    } catch (error) {
      setNotice({ error: true, message: errorText(error) });
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  function grant(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const reason = grantReason.trim();
    const amount = credits.trim();
    if (
      !workspace.org_active ||
      !reason ||
      !/^[1-9][0-9]{0,18}$/.test(amount) ||
      BigInt(amount) > BigInt("9223372036854775807")
    ) {
      setNotice({
        error: true,
        message:
          "Enter a positive whole credit amount and a reason for an active workspace.",
      });
      return;
    }
    if (
      !window.confirm(
        `Grant ${creditAmount(amount)} credits to ${workspace.email ?? workspace.org_id}?`,
      )
    )
      return;
    void run(async () => {
      const receipt = await grantWorkspaceCredits(actor, workspace.org_id, {
        credits: amount,
        reason,
      });
      setCredits("");
      setGrantReason("");
      return `Granted ${creditAmount(receipt.credits)} credits. Receipt #${receipt.grant_id}.`;
    });
  }

  function changeAccount(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const reason = accountReason.trim();
    if (!reason || (user && workspace.user_id === actor)) return;
    if (
      !window.confirm(
        `${operation} the ${account} for ${workspace.email ?? workspace.org_id}?`,
      )
    )
      return;
    void run(async () => {
      await setAccountState(
        target,
        user ? workspace.user_id : workspace.org_id,
        !active,
        reason,
      );
      setAccountReason("");
      return `${user ? "User" : "Workspace"} ${active ? "suspended" : "reactivated"}.`;
    });
  }

  return (
    <div className={styles.actions}>
      <div className={styles.selection}>
        <div>
          <h3>{workspace.email ?? workspace.name}</h3>
          <code>{workspace.org_id}</code>
        </div>
        <span>
          {creditAmount(workspace.available)} available ·{" "}
          {creditAmount(workspace.reserved)} reserved
        </span>
      </div>
      <div className={styles.actionGrid}>
        <form onSubmit={grant}>
          <h4>Grant credits</h4>
          <label>
            Credits
            <input
              inputMode="numeric"
              value={credits}
              onChange={(event) => setCredits(event.target.value)}
              maxLength={19}
              required
            />
          </label>
          <label>
            Audit reason
            <textarea
              value={grantReason}
              onChange={(event) => setGrantReason(event.target.value)}
              maxLength={500}
              required
              rows={2}
            />
          </label>
          <button
            className={styles.primary}
            disabled={busy || !workspace.org_active}
          >
            Grant credits
          </button>
          {!workspace.org_active && (
            <p className={styles.muted}>
              Reactivate this workspace before granting credits.
            </p>
          )}
        </form>
        <form onSubmit={changeAccount}>
          <h4>Account access</h4>
          <label>
            Account
            <select
              value={target}
              onChange={(event) =>
                setTarget(
                  event.target.value === "users" ? "users" : "organizations",
                )
              }
            >
              <option value="organizations">Workspace</option>
              <option value="users">User</option>
            </select>
          </label>
          <label>
            Audit reason
            <textarea
              value={accountReason}
              onChange={(event) => setAccountReason(event.target.value)}
              maxLength={500}
              required
              rows={2}
            />
          </label>
          <button
            className={active ? styles.danger : styles.secondary}
            disabled={busy || (user && workspace.user_id === actor)}
          >
            {operation} {account}
          </button>
          {user && workspace.user_id === actor && (
            <p className={styles.muted}>Your own user account is protected.</p>
          )}
        </form>
      </div>
      {notice && (
        <p
          role={notice.error ? "alert" : "status"}
          className={notice.error ? styles.error : styles.success}
        >
          {notice.message}
        </p>
      )}
    </div>
  );
}
