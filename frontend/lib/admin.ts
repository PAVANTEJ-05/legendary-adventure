import type { operations } from "../src/api/generated/schema";
import { api } from "./api";

export type Directory =
  operations["listAdminOrganizations"]["responses"][200]["content"]["application/json"];
export type Workspace = Directory["items"][number];
export type Overview =
  operations["getAdminOverview"]["responses"][200]["content"]["application/json"];

type GrantRequest =
  operations["grantCredits"]["requestBody"]["content"]["application/json"];
type GrantReceipt =
  operations["grantCredits"]["responses"][200]["content"]["application/json"];

export function readDirectory(
  filter: string,
  cursor: string | null,
  signal: AbortSignal,
): Promise<Directory> {
  const qs = new URLSearchParams();
  if (filter) qs.set("q", filter);
  if (cursor) qs.set("cursor", cursor);
  const query = qs.toString();
  return api(`/v1/admin/orgs${query ? "?" + query : ""}`, { signal });
}

export function readOverview(signal: AbortSignal): Promise<Overview> {
  return api("/v1/admin/overview", { signal });
}

/** Keep the same key if a response was lost, including after a reload in this tab. */
export async function grantWorkspaceCredits(
  actor: string,
  org: string,
  body: GrantRequest,
): Promise<GrantReceipt> {
  const identity = new TextEncoder().encode(
    JSON.stringify([actor, org, body.credits, body.reason]),
  );
  const digest = await crypto.subtle.digest("SHA-256", identity);
  const hash = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  const storageKey = "adcuesta:pending-grant:" + hash;
  const key = sessionStorage.getItem(storageKey) ?? crypto.randomUUID();
  sessionStorage.setItem(storageKey, key);
  const receipt: GrantReceipt = await api(
    `/v1/admin/orgs/${org}/credits/grants`,
    {
      method: "POST",
      body,
      idempotencyKey: key,
    },
  );
  // A storage error after an acknowledged grant must not turn it into a reported failure.
  try {
    if (sessionStorage.getItem(storageKey) === key)
      sessionStorage.removeItem(storageKey);
  } catch {}
  return receipt;
}

export function setAccountState(
  kind: "users" | "organizations",
  id: string,
  active: boolean,
  reason: string,
): Promise<void> {
  return api(`/v1/admin/accounts/${kind}/${id}`, {
    method: "PATCH",
    body: { active, reason },
  });
}

export function creditAmount(value: string) {
  return BigInt(value).toLocaleString();
}

/** What is left of a monthly cap after committed and held spend; never below 0. */
export function budgetLeft(
  limitMicroUsd: string,
  committedMicroUsd: string,
  reservedMicroUsd: string,
) {
  const left =
    BigInt(limitMicroUsd) -
    BigInt(committedMicroUsd) -
    BigInt(reservedMicroUsd);
  return (left > BigInt(0) ? left : BigInt(0)).toString();
}

/** A provider budget's heading: which services draw on it. */
export function providerBudgetLabel(provider: string) {
  return provider === "openrouter"
    ? "Sound effects and Music · OpenRouter"
    : provider;
}

export function dollarAmount(microUsd: string) {
  const amount = BigInt(microUsd);
  const scale = BigInt(1_000_000);
  const fraction = (amount % scale).toString().padStart(6, "0");
  return `$${(amount / scale).toLocaleString()}.${fraction.replace(/0{1,4}$/, "")}`;
}
