// Help (lib/help.ts): page names, how the help menu groups the tours, a tour's chapters and icon, a tour's length,
// Start vs Replay, the Shift+? shortcut staying quiet while typing, and plain-words help for every credit history
// entry and job status.
import assert from "node:assert/strict";
import test from "node:test";

const help = await import("../lib/help");
const credits = await import("../lib/credits");
const jobs = await import("../lib/jobs");

const steps = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    id: `s${i}`,
    title: "t",
    body: "b",
  }));

test("pageName: rail names, and a fallback for an unknown page", () => {
  assert.equal(help.pageName("sfx"), "Sound effects");
  assert.equal(help.pageName("design"), "Voice design");
  assert.equal(help.pageName("nope"), "this page");
});

test("tourMinutes / tourLength: at least a minute, rounded up, singular step", () => {
  assert.equal(help.tourMinutes(0), 1);
  assert.equal(help.tourMinutes(6), 1); // 10 s a step
  assert.equal(help.tourMinutes(7), 2);
  assert.equal(help.tourMinutes(NaN), 1);
  assert.equal(help.tourLength({ steps: steps(1) }), "1 step · about 1 min");
  assert.equal(help.tourLength({ steps: steps(7) }), "7 steps · about 2 min");
});

test("tourAction: Start until seen, then Replay", () => {
  const state = { seen: ["speak"], welcomeDone: false };
  assert.equal(help.tourDone(state, "speak"), true);
  assert.equal(help.tourAction(state, "speak"), "Replay");
  assert.equal(help.tourAction(state, "music"), "Start");
});

test("isHelpShortcut: ? opens help, but not while typing or with a modifier", () => {
  const div = { tagName: "DIV", closest: () => null };
  assert.equal(help.isHelpShortcut({ key: "?" }, div), true);
  assert.equal(help.isHelpShortcut({ key: "?" }, null), true);
  assert.equal(help.isHelpShortcut({ key: "/" }, div), false);
  assert.equal(help.isHelpShortcut({ key: "?", ctrlKey: true }, div), false);
  assert.equal(help.isHelpShortcut({ key: "?", metaKey: true }, div), false);
  assert.equal(help.isHelpShortcut({ key: "?", altKey: true }, div), false);
  assert.equal(help.isHelpShortcut({ key: "?", repeat: true }, div), false);
  assert.equal(
    help.isHelpShortcut({ key: "?", defaultPrevented: true }, div),
    false,
  );
  for (const tagName of ["INPUT", "textarea", "SELECT"])
    assert.equal(help.isHelpShortcut({ key: "?" }, { tagName }), false);
  assert.equal(
    help.isHelpShortcut(
      { key: "?" },
      { tagName: "P", isContentEditable: true },
    ),
    false,
  );
  // Inside a contenteditable block
  assert.equal(
    help.isHelpShortcut({ key: "?" }, { tagName: "SPAN", closest: () => ({}) }),
    false,
  );
});

test("every credit history entry and job status has plain-words help", () => {
  for (const kind of Object.keys(credits.LEDGER_LABELS))
    assert.ok(help.LEDGER_HELP[kind], `LEDGER_HELP.${kind}`);
  for (const status of Object.keys(jobs.STATUS_LABELS))
    assert.ok(help.JOB_STATUS_HELP[status], `JOB_STATUS_HELP.${status}`);
});

test("TOUR_KEYS lists next, back, close and the help shortcut", () => {
  const keys = help.TOUR_KEYS.map((k) => k.keys.join("+"));
  assert.deepEqual(keys, ["→", "←", "Esc", "Shift+?"]);
});

const tour = (
  id: string,
  n = 2,
  sections?: { title: string; step: string }[],
) => ({
  id,
  title: id,
  summary: "",
  steps: steps(n),
  ...(sections ? { sections } : {}),
});
const ALL = [
  "welcome",
  "speak",
  "design",
  "sfx",
  "music",
  "voices",
  "clips",
  "settings",
].map((id) => tour(id));
const shape = (groups: { title: string; tours: { id: string }[] }[]) =>
  groups.map((g) => [g.title, g.tours.map((t) => t.id)]);

test("tourGroups: the page's tour first, then the groups in order, without repeating it", () => {
  assert.deepEqual(shape(help.tourGroups(ALL, "design", "")), [
    ["On this page", ["design"]],
    ["Getting started", ["welcome"]],
    ["Services", ["speak", "sfx", "music"]],
    ["Library", ["voices", "clips"]],
    ["Account", ["settings"]],
  ]);
  // Every Settings tab shares the Settings tour; its group is dropped once empty.
  assert.deepEqual(shape(help.tourGroups(ALL, "settings", "help")), [
    ["On this page", ["settings"]],
    ["Getting started", ["welcome"]],
    ["Services", ["speak", "design", "sfx", "music"]],
    ["Library", ["voices", "clips"]],
  ]);
  // "/" is Speak.
  assert.equal(help.tourGroups(ALL, "", "")[0].tours[0].id, "speak");
});

test("tourGroups: no page tour on a page without one; unknown tours go to Other, last", () => {
  const groups = help.tourGroups([...ALL, tour("extra")], "nope", "");
  assert.deepEqual(
    groups.map((g) => g.id),
    ["start", "services", "library", "account", "other"],
  );
  assert.deepEqual(shape(groups).at(-1), ["Other", ["extra"]]);
  // Every tour shows exactly once.
  assert.equal(groups.flatMap((g) => g.tours).length, ALL.length + 1);
  // Group order comes from TOUR_GROUPS, not from the list order.
  const reversed = help.tourGroups([...ALL].reverse(), "voices", "");
  assert.deepEqual(shape(reversed)[2], [
    "Services",
    ["speak", "design", "sfx", "music"],
  ]);
  assert.deepEqual(help.tourGroups([], "speak", ""), []);
});

test("tourIcon: the rail's icon for each page tour, none for the welcome tour", () => {
  assert.equal(help.tourIcon("sfx"), "sfx");
  assert.equal(help.tourIcon("settings"), "settings");
  assert.equal(help.tourIcon("welcome"), null);
  assert.equal(help.tourIcon("nope"), null);
});

test("tourChapters: each section with its start step; missing steps and repeats left out", () => {
  const t = tour("speak", 6, [
    { title: "Write", step: "s0" },
    { title: "Voice", step: "s2" },
    { title: "Gone", step: "nope" },
    { title: "Again", step: "s2" },
    { title: "Takes", step: "s5" },
  ]);
  assert.deepEqual(help.tourChapters(t), [
    { title: "Write", index: 0 },
    { title: "Voice", index: 2 },
    { title: "Takes", index: 5 },
  ]);
  assert.deepEqual(help.tourChapters(tour("voices")), []);
});
