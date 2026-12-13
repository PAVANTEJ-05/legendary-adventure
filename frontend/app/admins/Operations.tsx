"use client";

import { useEffect, useState } from "react";
import {
  budgetLeft,
  creditAmount,
  dollarAmount,
  providerBudgetLabel,
  readOverview,
  type Overview,
} from "@/lib/admin";
import { errorText } from "@/lib/api";
import styles from "./admin.module.css";

const monthLabel = (month: string) =>
  new Intl.DateTimeFormat("en", {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(month));
const dateLabel = (time: string) =>
  new Intl.DateTimeFormat("en", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "UTC",
  }).format(new Date(time));

export default function Operations({ revision }: { revision: number }) {
  const [overview, setOverview] = useState<Overview>();
  const [error, setError] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    readOverview(controller.signal).then(
      (result) => {
        if (controller.signal.aborted) return;
        setOverview(result);
        setError("");
      },
      (failure) => {
        if (!controller.signal.aborted) setError(errorText(failure));
      },
    );
    return () => controller.abort();
  }, [revision]);

  if (!overview) {
    return (
      <section aria-labelledby="operations" className={styles.panel}>
        <h2 id="operations">Operations</h2>
        {error ? (
          <p role="alert" className={styles.error}>
            {error}
          </p>
        ) : (
          <p role="status">Loading operations…</p>
        )}
      </section>
    );
  }

  const { spending, provider_budgets, providers, prices, jobs, audit } =
    overview;
  return (
    <section aria-labelledby="operations" className={styles.section}>
      <div className={styles.sectionTitle}>
        <h2 id="operations">Operations</h2>
        <p>{monthLabel(spending.month)} · UTC</p>
      </div>
      {error && (
        <p role="alert" className={styles.error}>
          Refresh failed. {error}
        </p>
      )}
      <h3 className={styles.budgetTitle}>Speech and Voice Design · Gemini</h3>
      <dl className={styles.metrics}>
        <div>
          <dt>Committed spend</dt>
          <dd>{dollarAmount(spending.committed_micro_usd)}</dd>
        </div>
        <div>
          <dt>Reserved this month</dt>
          <dd>{dollarAmount(spending.reserved_micro_usd)}</dd>
        </div>
        <div>
          <dt>Monthly budget</dt>
          <dd>
            {spending.limit_micro_usd === null
              ? "Unconfigured"
              : dollarAmount(spending.limit_micro_usd)}
          </dd>
        </div>
        <div>
          <dt>Unknown-cost attempts</dt>
          <dd>{creditAmount(spending.unknown_attempts)}</dd>
        </div>
      </dl>
      {spending.earlier_reserved_micro_usd !== "0" && (
        <p className={styles.muted}>
          {dollarAmount(spending.earlier_reserved_micro_usd)} reserved from
          earlier months.
        </p>
      )}
      {provider_budgets.map((budget) => (
        <section
          key={budget.provider}
          aria-labelledby={`budget-${budget.provider}`}
        >
          <h3 id={`budget-${budget.provider}`} className={styles.budgetTitle}>
            {providerBudgetLabel(budget.provider)}
          </h3>
          <dl className={styles.metrics}>
            <div>
              <dt>Committed spend</dt>
              <dd>{dollarAmount(budget.committed_micro_usd)}</dd>
            </div>
            <div>
              <dt>Reserved this month</dt>
              <dd>{dollarAmount(budget.reserved_micro_usd)}</dd>
            </div>
            <div>
              <dt>Monthly budget</dt>
              <dd>
                {budget.limit_micro_usd === null
                  ? "None this month"
                  : dollarAmount(budget.limit_micro_usd)}
              </dd>
            </div>
            <div>
              <dt>Left this month</dt>
              <dd>
                {budget.limit_micro_usd === null
                  ? "—"
                  : dollarAmount(
                      budgetLeft(
                        budget.limit_micro_usd,
                        budget.committed_micro_usd,
                        budget.reserved_micro_usd,
                      ),
                    )}
              </dd>
            </div>
          </dl>
          {budget.limit_micro_usd === null && (
            <p className={styles.error}>
              No budget for this month: new jobs on this provider are refused.
            </p>
          )}
          {budget.earlier_reserved_micro_usd !== "0" && (
            <p className={styles.muted}>
              {dollarAmount(budget.earlier_reserved_micro_usd)} reserved from
              earlier months.
            </p>
          )}
        </section>
      ))}
      <div className={styles.activity}>
        <section className={styles.panel} aria-labelledby="jobs">
          <h3 id="jobs">Recent jobs</h3>
          {jobs.length ? (
            <ul className={styles.records}>
              {jobs.map((job) => (
                <li key={job.id}>
                  <div>
                    <strong>
                      {job.service === "tts"
                        ? "Speech"
                        : job.service === "voice_design"
                          ? "Voice Design"
                          : job.service === "sfx"
                            ? "Sound effect"
                            : job.service === "bgm"
                              ? "Music"
                              : job.service}
                    </strong>{" "}
                    <span
                      className={
                        job.status === "FAILED" ? styles.inactive : styles.badge
                      }
                    >
                      {job.status.toLowerCase()}
                    </span>
                  </div>
                  <time dateTime={job.created_at}>
                    {dateLabel(job.created_at)}
                  </time>
                  <code>{job.id}</code>
                  {job.safe_error_code && (
                    <p className={styles.error}>{job.safe_error_code}</p>
                  )}
                  {job.charged_credits !== null && (
                    <p>{creditAmount(job.charged_credits)} credits charged</p>
                  )}
                </li>
              ))}
            </ul>
          ) : (
            <p className={styles.muted}>No jobs yet.</p>
          )}
        </section>
        <section className={styles.panel} aria-labelledby="audit">
          <h3 id="audit">Recent audit activity</h3>
          {audit.length ? (
            <ul className={styles.records}>
              {audit.map((entry) => (
                <li key={entry.id}>
                  <strong>
                    {entry.action.replaceAll("_", " ").toLowerCase()}
                  </strong>
                  <time dateTime={entry.created_at}>
                    {dateLabel(entry.created_at)}
                  </time>
                  {entry.reason && <p>{entry.reason}</p>}
                  {entry.target_id && (
                    <p>
                      {entry.target_type.replaceAll("_", " ")}{" "}
                      <code>{entry.target_id}</code>
                    </p>
                  )}
                </li>
              ))}
            </ul>
          ) : (
            <p className={styles.muted}>No activity yet.</p>
          )}
        </section>
      </div>
      <section className={styles.panel} aria-labelledby="pricing">
        <div className={styles.sectionTitle}>
          <h3 id="pricing">Pricing and providers</h3>
          <div className={styles.providerStates}>
            {providers.map((provider) => (
              <span
                key={provider.provider}
                className={provider.enabled ? styles.badge : styles.inactive}
              >
                {provider.provider} ·{" "}
                {provider.enabled ? "Enabled in database" : "Paused"}
              </span>
            ))}
          </div>
        </div>
        {prices.length ? (
          <div className={styles.tableOverflow}>
            <table className={styles.table}>
              <thead>
                <tr>
                  <th scope="col">Service</th>
                  <th scope="col">Provider and model</th>
                  <th scope="col">Credits</th>
                  <th scope="col">Status</th>
                </tr>
              </thead>
              <tbody>
                {prices.map((price) => (
                  <tr
                    key={JSON.stringify([
                      price.service,
                      price.provider,
                      price.model,
                    ])}
                  >
                    <td>{price.service.replaceAll("_", " ")}</td>
                    <td>
                      {price.provider}
                      <code>{price.model}</code>
                    </td>
                    <td>
                      {creditAmount(price.credits_per_unit)} /{" "}
                      {price.billing_unit === "PER_OUTPUT_MINUTE"
                        ? "minute"
                        : price.billing_unit === "PER_ITEM"
                          ? "item"
                          : price.billing_unit}
                      <small>Version {price.version}</small>
                    </td>
                    <td>
                      {price.enabled ? "Enabled in database" : "Disabled"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className={styles.muted}>No configured prices.</p>
        )}
      </section>
    </section>
  );
}
