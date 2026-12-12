"use client";

// The confirm and name prompts behind confirmDialog() and promptDialog() in lib/dialogs.ts.

import { useEffect, useRef } from "react";
import { useSystemDialog } from "@/lib/dialogs";

export default function SystemDialogs() {
  const req = useSystemDialog();
  const confirmRef = useRef<HTMLDialogElement>(null);
  const promptRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const okRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (
      req?.kind === "confirm" &&
      confirmRef.current &&
      !confirmRef.current.open
    ) {
      confirmRef.current.returnValue = "";
      confirmRef.current.showModal();
      (req.focus === "cancel" ? cancelRef : okRef).current?.focus();
    }
    if (
      req?.kind === "prompt" &&
      promptRef.current &&
      !promptRef.current.open
    ) {
      promptRef.current.returnValue = "";
      promptRef.current.showModal();
      inputRef.current?.select();
    }
  }, [req]);

  const backdrop = (e: React.MouseEvent<HTMLDialogElement>) => {
    if (e.target === e.currentTarget) e.currentTarget.close();
  };

  return (
    <>
      <dialog
        id="confirm"
        className="small"
        aria-labelledby="confirm-title"
        aria-describedby="confirm-text"
        ref={confirmRef}
        onClick={backdrop}
        onClose={() => {
          if (req?.kind === "confirm")
            req.resolve(confirmRef.current?.returnValue === "ok");
        }}
      >
        <form method="dialog" className="dialog-inner">
          <div className="dialog-head">
            <h2 id="confirm-title">
              {req?.kind === "confirm" ? req.title : ""}
            </h2>
          </div>
          <div className="dialog-body">
            <p id="confirm-text">{req?.kind === "confirm" ? req.text : ""}</p>
            {req?.kind === "confirm" && req.list.length ? (
              <ul
                className="hint"
                id="confirm-list"
                style={{ margin: "10px 0 0", paddingLeft: "20px" }}
              >
                {req.list.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            ) : null}
          </div>
          <div className="dialog-foot">
            <button className="btn" value="cancel" ref={cancelRef}>
              Cancel
            </button>
            <button
              className={
                req?.kind === "confirm" && req.tone === "primary"
                  ? "btn btn-primary"
                  : "btn btn-danger-solid"
              }
              value="ok"
              id="confirm-ok"
              ref={okRef}
            >
              {req?.kind === "confirm" ? req.ok : ""}
            </button>
          </div>
        </form>
      </dialog>

      <dialog
        id="prompt"
        className="small"
        aria-labelledby="prompt-title"
        ref={promptRef}
        onClick={backdrop}
        onClose={() => {
          if (req?.kind !== "prompt") return;
          const text = inputRef.current?.value.trim() || "";
          req.resolve(
            promptRef.current?.returnValue === "ok" && text ? text : null,
          );
        }}
      >
        <form method="dialog" className="dialog-inner">
          <div className="dialog-head">
            <h2 id="prompt-title">{req?.kind === "prompt" ? req.title : ""}</h2>
          </div>
          <div className="dialog-body">
            <label className="label" htmlFor="prompt-input" id="prompt-label">
              {req?.kind === "prompt" ? req.label : ""}
            </label>
            <input
              className="input"
              id="prompt-input"
              maxLength={80}
              autoComplete="off"
              ref={inputRef}
              // A new request gets a fresh input with its starting value.
              key={
                req?.kind === "prompt"
                  ? `${req.title}|${req.value}|${req.error}`
                  : "none"
              }
              defaultValue={req?.kind === "prompt" ? req.value : ""}
              placeholder={req?.kind === "prompt" ? req.placeholder : ""}
              onKeyDown={(e) => {
                // Enter in the name field means OK (the form's first button is Cancel).
                if (e.key === "Enter") {
                  e.preventDefault();
                  promptRef.current?.close("ok");
                }
              }}
            />
            <p
              className="form-error"
              id="prompt-error"
              role="alert"
              hidden={!(req?.kind === "prompt" && req.error)}
            >
              {req?.kind === "prompt" ? req.error : ""}
            </p>
          </div>
          <div className="dialog-foot">
            <button className="btn" value="cancel" formNoValidate>
              Cancel
            </button>
            <button className="btn btn-primary" value="ok" id="prompt-ok">
              {req?.kind === "prompt" ? req.ok : ""}
            </button>
          </div>
        </form>
      </dialog>
    </>
  );
}
