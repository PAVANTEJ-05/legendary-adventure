// Notifications (lib/notifications.ts): the list's pure rules (dedupe, cap, unread, per-org storage with a fake
// storage), what the balance (last_overage, below zero) and a failed Sound effect or Music job turn into, and the
// credit pill's card no longer carrying the extra-length note (lib/audio.ts creditsCardNote).
import assert from "node:assert/strict";
import test from "node:test";

const n = await import("../lib/notifications");
const audio = await import("../lib/audio");

const fmt = (value: number) => value.toLocaleString();
const at = (minute: number) =>
  `2026-12-13T10:${String(minute).padStart(2, "0")}:00.000Z`;
const item = (id: string, minute: number, read = false) => ({
  id,
  kind: "overage" as const,
  text: `note ${id}`,
  created_at: at(minute),
  read,
});

/** A Storage stand-in: a Map with getItem and setItem. */
function fakeStorage() {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
  };
}

test("add: new ones come in unread and newest first; an id already there is kept as it is", () => {
  const first = n.addNotifications([], [item("a", 1), item("b", 3)]);
  assert.deepEqual(
    first.list.map((x) => x.id),
    ["b", "a"],
  );
  assert.deepEqual(
    first.added.map((x) => x.id),
    ["a", "b"],
  );
  const read = n.markRead(first.list, ["a"]);
  // "a" again (say, the same balance read twice) changes nothing and is not new; "c" is
  const again = n.addNotifications(read, [
    { ...item("a", 9), text: "changed" },
    item("c", 2),
    item("c", 2),
    null,
  ]);
  assert.deepEqual(
    again.list.map((x) => [x.id, x.read]),
    [
      ["b", false],
      ["c", false],
      ["a", true],
    ],
  );
  assert.equal(again.list.find((x) => x.id === "a")!.text, "note a");
  assert.deepEqual(
    again.added.map((x) => x.id),
    ["c"],
  );
  // Nothing new: the same list back
  const none = n.addNotifications(again.list, [item("b", 3)]);
  assert.equal(none.list, again.list);
  assert.deepEqual(none.added, []);
  // A notification already marked read still comes in unread
  assert.equal(
    n.addNotifications([], [item("d", 1, true)]).list[0].read,
    false,
  );
});

test("add: the list is capped, keeping the newest; one older than all kept is not added", () => {
  assert.equal(n.NOTIFICATION_CAP, 50);
  const many = Array.from({ length: 60 }, (_, i) => item(`n${i}`, i % 60));
  const { list, added } = n.addNotifications([], many);
  assert.equal(list.length, 50);
  assert.equal(added.length, 50);
  assert.equal(list[0].id, "n59");
  assert.equal(list[49].id, "n10");
  const old = n.addNotifications(list, [
    { ...item("old", 0), created_at: "2026-12-01T00:00:00.000Z" },
  ]);
  assert.equal(old.list.length, 50);
  assert.ok(!old.list.some((x) => x.id === "old"));
  assert.deepEqual(old.added, []);
  assert.equal(n.addNotifications([], many, 5).list.length, 5);
});

test("unread: count, mark read (some or all), the bell's label and the card's pointer", () => {
  const { list } = n.addNotifications(
    [],
    [item("a", 1), item("b", 2), item("c", 3)],
  );
  assert.equal(n.unreadCount(list), 3);
  const some = n.markRead(list, ["b"]);
  assert.equal(n.unreadCount(some), 2);
  const all = n.markRead(some);
  assert.equal(n.unreadCount(all), 0);
  assert.equal(n.markRead(all), all, "nothing to mark: the same list");
  assert.equal(list.filter((x) => x.read).length, 0, "the input is unchanged");
  assert.equal(n.bellLabel(0), "Notifications");
  assert.equal(n.bellLabel(2), "Notifications, 2 unread");
  assert.equal(n.unreadText(0), null);
  assert.equal(n.unreadText(1), "1 new notification");
  assert.equal(n.unreadText(3), "3 new notifications");
});

test("storage: saved per user and organization, and a bad or missing entry reads as empty", () => {
  const storage = fakeStorage();
  const orgA = n.notificationsKey("u-1", "org-a");
  const orgB = n.notificationsKey("u-1", "org-b");
  assert.equal(orgA, "adcuesta:u-1:org-a:notifications");
  assert.notEqual(orgA, orgB);
  assert.notEqual(orgA, n.notificationsKey("u-2", "org-a"));

  const { list } = n.addNotifications([], [item("a", 1), item("b", 2)]);
  n.saveNotifications(storage, orgA, n.markRead(list, ["a"]));
  assert.deepEqual(
    n.loadNotifications(storage, orgA).map((x) => [x.id, x.read]),
    [
      ["b", false],
      ["a", true],
    ],
  );
  assert.deepEqual(n.loadNotifications(storage, orgB), []);
  n.saveNotifications(storage, orgB, [item("other", 5)]);
  assert.deepEqual(
    n.loadNotifications(storage, orgA).map((x) => x.id),
    ["b", "a"],
  );

  storage.setItem("bad-json", "{nope");
  assert.deepEqual(n.loadNotifications(storage, "bad-json"), []);
  storage.setItem("not-a-list", JSON.stringify({ id: "a" }));
  assert.deepEqual(n.loadNotifications(storage, "not-a-list"), []);
  storage.setItem(
    "mixed",
    JSON.stringify([
      item("ok", 1),
      { id: "x", text: "no kind", created_at: at(1) },
      null,
    ]),
  );
  assert.deepEqual(
    n.loadNotifications(storage, "mixed").map((x) => x.id),
    ["ok"],
  );
  assert.deepEqual(n.loadNotifications(null, orgA), []);
  // A storage that throws (full, disabled) is ignored
  const broken = {
    getItem: () => {
      throw new Error("disabled");
    },
    setItem: () => {
      throw new Error("full");
    },
  };
  assert.deepEqual(n.loadNotifications(broken, orgA), []);
  n.saveNotifications(broken, orgA, list);
  // At most the cap is saved
  const many = Array.from({ length: 60 }, (_, i) => item(`n${i}`, i % 60));
  n.saveNotifications(storage, orgA, many);
  assert.equal(JSON.parse(storage.data.get(orgA)!).length, 50);
});

const OVER = (service: string, credits = "519", job = "job-1") => ({
  job_id: job,
  service,
  credits,
  created_at: "2026-12-13T09:00:00.000Z",
});

test("balance: last_overage becomes overage:<job_id> with the charge's sentence and a link to Audio clips", () => {
  assert.deepEqual(n.overageNotification(OVER("bgm")), {
    id: "overage:job-1",
    kind: "overage",
    text: "A Music clip came out longer than reserved, so 519 more credits were charged.",
    created_at: "2026-12-13T09:00:00.000Z",
    read: false,
    link: { href: "/clips", label: "Go to Audio clips" },
  });
  assert.equal(
    n.overageNotification(OVER("sfx", "3000"))!.text,
    `A Sound effect clip came out longer than reserved, so ${fmt(3000)} more credits were charged.`,
  );
  // The same sentence the Credits settings tab still shows
  assert.equal(
    n.overageNotification(OVER("sfx"))!.text,
    audio.balanceNotes({ available: "10", last_overage: OVER("sfx") })[0],
  );
  assert.equal(n.overageNotification(null), null);
  assert.equal(n.overageNotification({ ...OVER("sfx"), credits: "0" }), null);
  assert.equal(n.overageNotification({ ...OVER("sfx"), job_id: null }), null);
  // A missing time falls back to now
  assert.equal(
    n.overageNotification({ ...OVER("sfx"), created_at: null }, at(7))!
      .created_at,
    at(7),
  );
  // Above zero: only the overage
  assert.deepEqual(
    n
      .balanceNotifications({ available: "3000", last_overage: OVER("bgm") })
      .map((x) => x.id),
    ["overage:job-1"],
  );
  assert.deepEqual(
    n.balanceNotifications({ available: "3000", last_overage: null }),
    [],
  );
  assert.deepEqual(n.balanceNotifications(null), []);
});

test("balance: below zero becomes negative:<job_id>, saying why, with a link to credits", () => {
  const below = { available: "-2100", last_overage: OVER("bgm", "3000") };
  const list = n.balanceNotifications(below);
  assert.deepEqual(
    list.map((x) => x.id),
    ["overage:job-1", "negative:job-1"],
  );
  const negative = list[1];
  assert.equal(negative.kind, "negative");
  assert.equal(
    negative.text,
    `Your balance is ${fmt(-2100)} credits because a Music clip ran longer than reserved and ${fmt(3000)} extra credits were charged. Top up or contact your admin to keep generating.`,
  );
  assert.equal(negative.text, audio.negativeBalanceText(below));
  assert.deepEqual(negative.link, {
    href: "/settings/credits",
    label: "See credits",
  });
  // Below zero with no recent extra charge (older than 30 days): still told, under a fixed id
  const old = n.negativeNotification({ available: "-10", last_overage: null });
  assert.equal(old!.id, "negative:balance");
  assert.match(old!.text, /^Your balance is -10 credits because/);
  assert.equal(n.negativeNotification({ available: "0" }), null);
  // The toast picks the balance below zero over the overage it explains
  assert.equal(n.toastPick(list)!.id, "negative:job-1");
  assert.equal(n.toastPick([]), null);
});

test("failed job: a Sound effect or Music job that ended FAILED becomes failed:<job_id>", () => {
  const job = {
    id: "job-9",
    service: "bgm",
    status: "FAILED",
    reserved_credits: "2567",
    error_code: "PROVIDER_ERROR",
    finished_at: "2026-12-13T09:30:00.000Z",
  };
  assert.deepEqual(n.failedJobNotification(job), {
    id: "failed:job-9",
    kind: "failed",
    text: `Your Music generation failed. Your ${fmt(2567)} credits were returned.`,
    created_at: "2026-12-13T09:30:00.000Z",
    read: false,
    link: { href: "/music", label: "Go to Music" },
  });
  const sfx = n.failedJobNotification({
    ...job,
    service: "sfx",
    reserved_credits: null,
  })!;
  assert.equal(
    sfx.text,
    "Your Sound effect generation failed. Your credits were returned.",
  );
  assert.deepEqual(sfx.link, { href: "/sfx", label: "Go to Sound effects" });
  // OpenRouter paused while it ran: says so
  assert.equal(
    n.failedJobNotification({ ...job, error_code: "PROVIDER_UNAVAILABLE" })!
      .text,
    `Your Music generation failed. ${audio.AUDIO_PAUSED} Your ${fmt(2567)} credits were returned.`,
  );
  assert.equal(n.failedJobNotification({ ...job, status: "COMPLETED" }), null);
  assert.equal(n.failedJobNotification({ ...job, service: "tts" }), null);
  assert.equal(n.failedJobNotification(null), null);
  assert.equal(
    n.toastPick([
      n.overageNotification(OVER("sfx"))!,
      n.failedJobNotification(job)!,
    ])!.kind,
    "failed",
  );
});

test("credit card: the hint line never carries the extra-length note or the below-zero reason", () => {
  const overage = OVER("bgm");
  for (const balance of [
    { available: "3000", reserved: "0", last_overage: overage },
    { available: "-2100", reserved: "0", last_overage: overage },
    { available: "3000", reserved: "1100", last_overage: overage },
  ]) {
    const note = audio.creditsCardNote(balance);
    assert.doesNotMatch(
      note,
      /longer than reserved|more credits were charged|below zero/,
    );
  }
  assert.equal(
    audio.creditsCardNote({ available: "3000", reserved: "0" }),
    "Credits are held here while a generation runs.",
  );
  assert.equal(
    audio.creditsCardNote({ available: "3000", reserved: "1100" }),
    "Held while a generation runs. You are charged for the audio made, and the rest comes back.",
  );
  assert.equal(
    audio.creditsCardNote({ available: "0", reserved: "0" }),
    audio.NO_CREDITS,
  );
  assert.equal(
    audio.creditsCardNote(null),
    "Credits are held here while a generation runs.",
  );
});
