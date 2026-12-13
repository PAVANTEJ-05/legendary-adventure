"use client";

import { dismissToast, useToasts } from "@/lib/toast";
import { Icon } from "./ui";

export default function Toasts() {
  const items = useToasts();
  return (
    <div className="toasts" id="toasts" aria-live="polite">
      {items.map((t) => (
        <div
          key={t.id}
          className={`toast ${t.type === "error" ? "error" : ""}`}
          role={t.type === "error" ? "alert" : "status"}
        >
          <Icon
            name={t.icon ?? (t.type === "error" ? "alert" : "check")}
            className="t-icon"
          />
          <div>
            {t.message}
            {t.action ? (
              <>
                {" "}
                <button
                  className="link"
                  type="button"
                  onClick={() => {
                    t.action!.onClick();
                    dismissToast(t.id);
                  }}
                >
                  {t.action.label}
                </button>
              </>
            ) : null}
          </div>
          {t.dismissible ? (
            <button
              type="button"
              className="toast-close"
              aria-label="Dismiss"
              onClick={() => dismissToast(t.id)}
            >
              <Icon name="x" />
            </button>
          ) : null}
        </div>
      ))}
    </div>
  );
}
