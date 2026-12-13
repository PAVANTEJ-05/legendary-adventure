/* eslint-disable @typescript-eslint/no-explicit-any -- test fakes and spec-shaped fixtures */
/**
 * Helpers for assets.test.ts and recycle-bin.test.ts (Functions 11 and 12).
 *
 * - phase2Caller(): builds createApp with the phase2 router and the test's own
 *   dependencies (claims reader, fake pool, link-signer spy, admission loader
 *   that returns nothing, dispatcher spy), wrapped by serverless-express so
 *   requests go in as API Gateway v2 events.
 * - norm()/sent()/setClause()/whereClause(): loose, case-insensitive reading of
 *   the statements the fake pool logged.
 */
import { vi } from "vitest";
import { configure as serverlessExpress } from "@codegenie/serverless-express";
import { createApp } from "../../../src/app.js";
import type { Phase2Dependencies } from "../../../src/phase2/api.js";
import {
  apiEvent,
  lambdaContext,
  parseResponse,
  BASE_CLAIMS,
  type EventOptions,
} from "./apigw.js";
import type { QueryCall } from "./fake-pool.js";

/** Stand-in ids shared by the baselines of Functions 11 and 12. */
export const ID = {
  USER: "10000000-0000-4000-8000-000000000002",
  ORG: "20000000-0000-4000-8000-000000000002",
  OTHER_ORG: "20000000-0000-4000-8000-000000000003",
  P1: "30000000-0000-4000-8000-000000000001",
  P2: "30000000-0000-4000-8000-000000000002",
  P3: "30000000-0000-4000-8000-0000000000a3",
  P4: "30000000-0000-4000-8000-0000000000a4",
  A1: "70000000-0000-4000-8000-000000000001",
  A2: "70000000-0000-4000-8000-000000000002",
  A3: "70000000-0000-4000-8000-0000000000a3",
  J1: "50000000-0000-4000-8000-000000000001",
  J2: "50000000-0000-4000-8000-000000000002",
  J3: "50000000-0000-4000-8000-0000000000a3",
  ATT1: "60000000-0000-4000-8000-000000000001",
  ATT2: "60000000-0000-4000-8000-000000000002",
} as const;

export type SignerSpy = ReturnType<
  typeof vi.fn<(key: string, ...rest: unknown[]) => Promise<string>>
>;

export function phase2Caller(deps: Partial<Phase2Dependencies> = {}) {
  const app = createApp(() => {}, {
    currentClaims: () => BASE_CLAIMS,
    issuer: "http://127.0.0.1:5001",
    clientId: "film-local",
    scope: "film-assets/access",
    admission: async () => undefined,
    ...deps,
  });
  const proxy = serverlessExpress({ app, respondWithErrors: false });
  return async (options: EventOptions) =>
    parseResponse(await (proxy as any)(apiEvent(options), lambdaContext));
}

/** Lower-case SQL text with quotes removed and whitespace collapsed. */
export const norm = (text: string) =>
  String(text).replace(/["'`]/g, "").replace(/\s+/g, " ").trim().toLowerCase();

/** A value counts as sent when it is a parameter or a literal in the text. */
export function sent(call: QueryCall, value: string): boolean {
  const params = (call.values ?? []).map((v) =>
    v instanceof Date ? v.toISOString() : String(v),
  );
  if (params.some((p) => p.toLowerCase() === value.toLowerCase())) return true;
  return norm(call.text).includes(value.toLowerCase());
}

/**
 * Like sent(), but a literal only counts as a whole word (so TRASHED is not
 * found inside trashed_at). Use for "is not sent" checks.
 */
export function sentWord(call: QueryCall, value: string): boolean {
  const params = (call.values ?? [])
    .flat()
    .map((v) => (v instanceof Date ? v.toISOString() : String(v)));
  if (params.some((p) => p.toLowerCase() === value.toLowerCase())) return true;
  const esc = value.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\w])${esc}(?![\\w])`).test(norm(call.text));
}

/** Text between SET and WHERE of an UPDATE (normalised). */
export function setClause(call: QueryCall): string {
  const full = norm(call.text);
  // The RETURNING projection may hold its own subquery "where"; drop it first.
  const returning = full.lastIndexOf(" returning ");
  const t = returning >= 0 ? full.slice(0, returning) : full;
  // A SET may hold a nested "where" (inside a CASE); the top-level WHERE is the last one.
  const start = t.indexOf(" set ");
  const lastWhere = t.lastIndexOf(" where ");
  if (start < 0) return "";
  return lastWhere > start ? t.slice(start + 5, lastWhere) : t.slice(start + 5);
}

/**
 * Whether a row with `status` survives the statement's WHERE status filter.
 * Recognises `status in (...)`, `status not in (...)`, `status = x` and
 * `status <> x` / `status != x`. A statement with no status filter keeps the
 * row (the code then compares the status itself).
 */
export function statusFilterKeeps(c: QueryCall, status: string) {
  const t = norm(c.text);
  const at = t.indexOf(" where ");
  const where = at < 0 ? "" : t.slice(at);
  const s = status.toLowerCase();
  const list = (body: string) => body.split(",").map((v) => v.trim());
  let m = /\bstatus not in \(([^)]*)\)/.exec(where);
  if (m) return !list(m[1]).includes(s);
  m = /\bstatus in \(([^)]*)\)/.exec(where);
  if (m) return list(m[1]).includes(s);
  m = /\bstatus ?(?:<>|!=) ?(\w+)/.exec(where);
  if (m) return m[1] !== s;
  m = /\bstatus ?= ?(\w+)/.exec(where);
  if (m) return m[1] === s;
  return true;
}

/**
 * Output column names of a SELECT, as Postgres would name them: the alias
 * after AS, otherwise the bare column (table prefix and ::cast dropped).
 * Fakes use it to return only the columns the statement asks for.
 */
export function selectedColumns(call: QueryCall): string[] {
  const t = norm(call.text);
  if (!t.startsWith("select ")) return [];
  const items: string[] = [];
  let depth = 0;
  let start = 7;
  for (let i = 7; i < t.length; i++) {
    const ch = t[i];
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (depth === 0 && ch === ",") {
      items.push(t.slice(start, i));
      start = i + 1;
    } else if (depth === 0 && t.startsWith(" from ", i)) {
      items.push(t.slice(start, i));
      break;
    }
  }
  return items.map((item) => {
    const words = item.trim().split(/\s+/);
    const as = words.lastIndexOf("as");
    const name = as >= 0 ? words[as + 1] : words[words.length - 1];
    return name.replace(/^.*\./, "").replace(/::.*$/, "");
  });
}

/** Text after the last top-level WHERE of an UPDATE (normalised). */
export function whereClause(call: QueryCall): string {
  const t = norm(call.text);
  const lastWhere = t.lastIndexOf(" where ");
  return lastWhere >= 0 ? t.slice(lastWhere + 7) : "";
}

/**
 * Value a column is compared to in a clause: the parameter value for `col=$n`,
 * the literal for `col=literal`, else undefined.
 */
export function comparedTo(
  call: QueryCall,
  clause: string,
  column: string,
): unknown {
  // The column may be written bare or with a table alias (a.project_id).
  const m = new RegExp(
    `(?<![\\w.])(?:\\w+\\.)?${column}\\s*=\\s*(\\$\\d+|[\\w-]+)`,
  ).exec(clause);
  if (!m) return undefined;
  const p = /^\$(\d+)$/.exec(m[1]);
  return p ? (call.values ?? [])[Number(p[1]) - 1] : m[1];
}

/**
 * Value assigned to a column in a SET clause: the parameter value when it is
 * `col=$n`, the literal when it is `col=literal`, else the raw expression.
 */
export function assigned(call: QueryCall, column: string): unknown {
  const set = setClause(call);
  const re = new RegExp(`(?:^|,)\\s*${column}\\s*=\\s*([^,]+)`);
  const m = re.exec(set);
  if (!m) return undefined;
  const expr = m[1].trim();
  const p = /^\$(\d+)$/.exec(expr);
  if (p) {
    const v = (call.values ?? [])[Number(p[1]) - 1];
    return v instanceof Date ? v.toISOString() : v;
  }
  return expr;
}

/**
 * Every value a column is compared to anywhere in the statement (lower case):
 * `col = literal`, `col = $n`, `col = any($n)` (array parameter) and
 * `col in (a, $n, ...)`. The column may carry a table alias. Spec rule:
 * "Where a value may be a parameter or a literal, accept either."
 */
export function comparedValues(call: QueryCall, column: string): string[] {
  const t = norm(call.text);
  const values = call.values ?? [];
  const out: string[] = [];
  const push = (v: unknown) => {
    if (Array.isArray(v)) v.forEach(push);
    else if (v !== null && v !== undefined) out.push(String(v).toLowerCase());
  };
  const term = (raw: string) => {
    const p = /^\$(\d+)/.exec(raw.trim());
    push(p ? values[Number(p[1]) - 1] : raw.trim().replace(/::\w+$/, ""));
  };
  const col = `(?<![\\w.])(?:\\w+\\.)?${column}`;
  for (const m of t.matchAll(
    new RegExp(`${col}\\s*=\\s*any\\s*\\(\\s*(\\$\\d+)`, "g"),
  ))
    term(m[1]);
  for (const m of t.matchAll(
    new RegExp(`${col}\\s*=\\s*(?!any\\b)(\\$\\d+|[\\w/-]+)`, "g"),
  ))
    term(m[1]);
  for (const m of t.matchAll(new RegExp(`${col}\\s+in\\s*\\(([^)]*)\\)`, "g")))
    m[1].split(",").forEach(term);
  return [...new Set(out)];
}

/**
 * Row form (spec Setup): "If the SQL already makes the output names (status,
 * trashed_at, duration_ms as text, bytes as text), the fake returns the out
 * rows ... If the code maps a raw row, the fake returns the raw rows."
 * The statement makes the names when it aliases both status and trashed_at.
 */
export function makesOutputNames(call: QueryCall): boolean {
  const t = norm(call.text);
  return /\bas status\b/.test(t) && /\bas trashed_at\b/.test(t);
}
