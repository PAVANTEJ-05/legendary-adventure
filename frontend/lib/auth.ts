// Sign-in, one interface for three modes (NEXT_PUBLIC_AUTH_MODE):
//   mock    - no network; a seeded user picked in this browser (defaults to Ravi).
//   local   - the local backend's JWT gateway. POST /local/token returns a five-minute access token for its one
//             synthetic owner (the seeded Ravi account after `scripts/local seed-scenarios`). Renewed as needed.
//   cognito - Cognito managed email/password sign-in, authorization code + PKCE, public client.
// Tokens stay in memory and sessionStorage only, and are never logged.

import type { UserManager } from "oidc-client-ts";
import { AUTH_MODE, COGNITO, API_URL } from "./config";

export type PickableUser = { id: string; name: string; note: string };

/** Seeded users (mirror of the backend seed, docs/frontend-migration.md section 8). */
export const SEED_USERS: PickableUser[] = [
  {
    id: "10000000-0000-4000-8000-000000000001",
    name: "Asha",
    note: "Admin. 49 credits, 1 held",
  },
  {
    id: "10000000-0000-4000-8000-000000000002",
    name: "Ravi",
    note: "Owner of Studio Team. A job is running",
  },
  {
    id: "10000000-0000-4000-8000-000000000003",
    name: "Meena",
    note: "No credits. Member of Studio Team",
  },
  {
    id: "10000000-0000-4000-8000-000000000004",
    name: "Dev",
    note: "Removed from Studio Team",
  },
  {
    id: "10000000-0000-4000-8000-000000000005",
    name: "Kiran",
    note: "Suspended",
  },
];

/** The local gateway signs every token for the same synthetic user. */
const LOCAL_USERS: PickableUser[] = [
  {
    id: "local-owner",
    name: "Local owner",
    note: "The local gateway test account (Ravi after seed-scenarios)",
  },
];
export const pickableUsers = () =>
  AUTH_MODE === "local" ? LOCAL_USERS : SEED_USERS;

const PICK_KEY = "adcuesta:auth-user";
const listeners = new Set<(signedIn: boolean) => void>();
let manager: UserManager | null = null;
let renewal: Promise<boolean> | null = null;
let clearing: Promise<void> | null = null;
const callbackPath = "/auth/callback";
const apiScope = "film-assets/access";
let accessToken: string | null = null;
let pickedUser: PickableUser | null = null;
let tokenExp = 0; // local mode: expiry of accessToken, in ms

const notify = () => {
  for (const fn of listeners) fn(isSignedIn());
};
export const onChange = (fn: (signedIn: boolean) => void) => {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
};
export const usesPicker = () => AUTH_MODE !== "cognito";
export const isSignedIn = () =>
  AUTH_MODE === "mock" ? Boolean(pickedUser) : Boolean(accessToken);

/** Seconds-since-epoch exp claim of a JWT, in ms. The token is not verified here: the server does that. */
function expiryOf(token: string) {
  try {
    const part = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    return Number(JSON.parse(atob(part)).exp) * 1000 || 0;
  } catch {
    return 0;
  }
}

/** Local mode: ask the gateway for a fresh test token. Resolves to true on success. */
async function fetchLocalToken() {
  try {
    const resp = await fetch(`${API_URL}/local/token`, {
      method: "POST",
      headers: { "X-Local-Test": "1" },
    });
    if (!resp.ok) return false;
    accessToken = (await resp.text()).trim();
    tokenExp = expiryOf(accessToken);
    return Boolean(accessToken);
  } catch {
    return false;
  }
}

async function cognitoManager() {
  if (manager) return manager;
  if (!API_URL || Object.values(COGNITO).some((value) => !value)) {
    throw new Error("Sign-in configuration is incomplete.");
  }
  const { UserManager, WebStorageStateStore } = await import("oidc-client-ts");
  const authority = `https://cognito-idp.${COGNITO.region}.amazonaws.com/${COGNITO.userPoolId}`;
  const domain = `https://${COGNITO.domain}`;
  const um = new UserManager({
    authority,
    metadata: {
      issuer: authority,
      authorization_endpoint: `${domain}/oauth2/authorize`,
      token_endpoint: `${domain}/oauth2/token`,
    },
    client_id: COGNITO.clientId,
    redirect_uri: `${location.origin}${callbackPath}`,
    response_type: "code",
    scope: `openid email profile ${apiScope}`,
    userStore: new WebStorageStateStore({ store: sessionStorage }),
    stateStore: new WebStorageStateStore({ store: sessionStorage }),
    automaticSilentRenew: false,
  });
  um.events.addAccessTokenExpired(async () => {
    if (accessToken && !(await refreshSession())) await clearSession();
  });
  manager = um;
  return um;
}

/**
 * Restore the session on load. In cognito mode this also finishes the hosted sign-in when the page is the
 * OAuth redirect (?code=...&state=...), then returns to the requested workspace.
 */
export async function initAuth() {
  if (AUTH_MODE === "mock") {
    const saved = sessionStorage.getItem(PICK_KEY); // '' after signing out
    const id = saved ?? SEED_USERS[1].id;
    pickedUser = SEED_USERS.find((u) => u.id === id) || null;
    return isSignedIn();
  }
  if (AUTH_MODE === "local") {
    pickedUser =
      LOCAL_USERS.find((u) => u.id === sessionStorage.getItem(PICK_KEY)) ||
      null;
    if (pickedUser && !(await fetchLocalToken())) pickedUser = null;
    return isSignedIn();
  }
  if (location.pathname === callbackPath) {
    const callback = location.href;
    history.replaceState(null, "", "/speak");
    try {
      const user = await (
        await cognitoManager()
      ).signinRedirectCallback(callback);
      if (user.expired || !user.scopes.includes(apiScope)) {
        await clearSession();
        throw new Error("Invalid session");
      }
      accessToken = user.access_token;
      if (user.state === "/admins") location.replace("/admins");
    } catch {
      throw new Error("Sign-in could not be completed. Please start again.");
    }
  } else {
    const user = await (await cognitoManager()).getUser();
    if (user && !user.scopes.includes(apiScope)) {
      await clearSession();
    } else if (user?.expired) {
      if (!(await refreshSession())) await clearSession();
    } else {
      accessToken = user?.access_token ?? null;
    }
  }
  return isSignedIn();
}

/** Cognito uses managed login. Mock and local mode accept a picker user ID. */
export async function signIn({
  userId,
  returnTo,
}: { userId?: string; returnTo?: "/admins" } = {}) {
  if (AUTH_MODE === "mock") {
    pickedUser = SEED_USERS.find((u) => u.id === userId) || null;
    if (pickedUser) sessionStorage.setItem(PICK_KEY, pickedUser.id);
    notify();
    return;
  }
  if (AUTH_MODE === "local") {
    if (!(await fetchLocalToken())) {
      throw new Error(
        "The local API did not issue a token. Is the stack running (scripts/local up)?",
      );
    }
    pickedUser = LOCAL_USERS.find((u) => u.id === userId) || LOCAL_USERS[0];
    sessionStorage.setItem(PICK_KEY, pickedUser.id);
    notify();
    return;
  }
  try {
    await (await cognitoManager()).signinRedirect({ state: returnTo });
  } catch {
    throw new Error("Could not open sign-in. Please try again.");
  }
}

/** Clear the local session on expiry or API rejection without navigating to Cognito. */
export function clearSession() {
  if (clearing) return clearing;
  const was = isSignedIn();
  accessToken = null;
  tokenExp = 0;
  pickedUser = null;
  clearing = (async () => {
    if (AUTH_MODE === "cognito") {
      await renewal;
      await manager?.removeUser();
    } else {
      sessionStorage.setItem(PICK_KEY, "");
    }
    if (was) notify();
  })().finally(() => {
    clearing = null;
  });
  return clearing;
}

export async function signOut() {
  if (AUTH_MODE !== "cognito") return clearSession();
  if (clearing) return clearing;
  accessToken = null;
  clearing = (async () => {
    await renewal;
    await manager?.removeUser();
    const q = new URLSearchParams({
      client_id: COGNITO.clientId,
      logout_uri: location.origin,
    });
    location.assign(`https://${COGNITO.domain}/logout?${q}`);
  })().finally(() => {
    clearing = null;
  });
  return clearing;
}

/** Share one refresh request across concurrent workspace reads. */
export async function refreshSession(): Promise<boolean> {
  if (AUTH_MODE === "local") return pickedUser ? fetchLocalToken() : false;
  if (!manager || clearing) return false;
  const um = manager;
  renewal ??= (async () => {
    try {
      if (!(await um.getUser())?.refresh_token) return false;
      const user = await um.signinSilent();
      if (!user || user.expired || !user.scopes.includes(apiScope) || clearing)
        return false;
      accessToken = user.access_token;
      return true;
    } catch {
      return false;
    }
  })().finally(() => {
    renewal = null;
  });
  return renewal;
}

export async function ensureFreshToken() {
  if (
    AUTH_MODE === "local" &&
    pickedUser &&
    tokenExp &&
    tokenExp - Date.now() < 30_000
  ) {
    await fetchLocalToken();
  }
  if (
    AUTH_MODE === "cognito" &&
    accessToken &&
    expiryOf(accessToken) <= Date.now()
  ) {
    if (!(await refreshSession())) await clearSession();
  }
}

export function authHeaders(): Record<string, string> {
  if (AUTH_MODE === "mock")
    return pickedUser ? { "x-dev-user": pickedUser.id } : {};
  return accessToken ? { Authorization: `Bearer ${accessToken}` } : {};
}
