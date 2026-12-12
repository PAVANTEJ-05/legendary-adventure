import assert from "node:assert/strict";
import test from "node:test";

process.env.NEXT_PUBLIC_AUTH_MODE = "mock";

test("admin dashboard actions, role enforcement, and grant retries", async (t) => {
  const memory = new Map<string, string>();
  for (const key of ["localStorage", "sessionStorage"]) {
    Object.defineProperty(globalThis, key, {
      configurable: true,
      value: {
        getItem: (name: string) => memory.get(name) ?? null,
        setItem: (name: string, value: string) => memory.set(name, value),
        removeItem: (name: string) => memory.delete(name),
      },
    });
    t.after(() => Reflect.deleteProperty(globalThis, key));
  }
  const { api } = await import("../lib/api");
  const { pickableUsers, signIn } = await import("../lib/auth");
  const {
    grantWorkspaceCredits,
    readDirectory,
    readOverview,
    setAccountState,
  } = await import("../lib/admin");
  const signal = new AbortController().signal;
  const [admin, customer] = pickableUsers();

  await signIn({ userId: customer.id });
  await assert.rejects(readOverview(signal), { status: 403 });
  await assert.rejects(readDirectory("", null, signal), { status: 403 });

  await signIn({ userId: admin.id });
  const directory = await readDirectory("ravi@example.com", null, signal);
  assert.equal(directory.items.length, 1);
  const workspace = directory.items[0];
  const request = { credits: "500", reason: "Test dashboard grant" };
  const [first, retry] = await Promise.all([
    grantWorkspaceCredits(admin.id, workspace.org_id, request),
    grantWorkspaceCredits(admin.id, workspace.org_id, request),
  ]);
  assert.deepEqual(first, retry);
  let state = await readDirectory(workspace.org_id, null, signal);
  assert.equal(
    BigInt(state.items[0].available),
    BigInt(workspace.available) + BigInt(500),
  );
  await setAccountState("users", workspace.user_id, false, "Test suspension");
  state = await readDirectory(workspace.org_id, null, signal);
  assert.equal(state.items[0].user_active, false);
  assert.deepEqual(
    (await readOverview(signal)).audit.map(({ action }) => action),
    ["USER_SUSPEND", "CREDIT_GRANT"],
  );
  await assert.rejects(
    api("/v1/admin/accounts/users/" + admin.id, {
      method: "PATCH",
      body: { active: false, reason: "Self-suspension" },
    }),
    { status: 409 },
  );
});
