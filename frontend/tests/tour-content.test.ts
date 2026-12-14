// Guided tour content (lib/tour-content.ts): the tours' shape, the copy's length limits, the page → tour map, and
// that every step's target and `open` menu is a data-tour anchor somewhere in the components (rail links via the
// railLink template, Speak's block menus via their kind, overflow menus via <Menu tour="…">). Steps only open menus
// from an allowlist.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const { TOURS, getTour, pageTourId } = await import("../lib/tour-content");
const { WELCOME_TOUR } = await import("../lib/tour");

const TITLE_MAX = 40;
const BODY_MAX = 320;
const BULLETS_MAX = 4;
const BULLET_MAX = 70;

const PAGE_TOURS = [
  "speak",
  "design",
  "sfx",
  "music",
  "voices",
  "clips",
  "settings",
];

/** Rail links get their anchor from Studio's railLink helper: data-tour={`rail-${route}`}. */
const RAIL_ROUTES = new Set([
  "speak",
  "design",
  "sfx",
  "music",
  "voices",
  "clips",
]);

/** Every .tsx file under components/, read once. */
function componentSources(): string {
  const root = join(import.meta.dirname, "..", "components");
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith(".tsx"))
        out.push(readFileSync(path, "utf8"));
    }
  };
  walk(root);
  return out.join("\n");
}

test("tours: welcome first, ids unique, none empty, each with a title and summary", () => {
  assert.equal(TOURS[0].id, WELCOME_TOUR);
  const ids = TOURS.map((t) => t.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual(new Set(ids), new Set([WELCOME_TOUR, ...PAGE_TOURS]));
  for (const tour of TOURS) {
    assert.ok(tour.steps.length > 0, tour.id);
    assert.ok(tour.title.trim(), tour.id);
    assert.ok(tour.summary.trim(), tour.id);
    const stepIds = tour.steps.map((s) => s.id);
    assert.equal(new Set(stepIds).size, stepIds.length, `${tour.id} step ids`);
  }
});

test("steps: titles, bodies and bullets are filled in and short", () => {
  for (const tour of TOURS)
    for (const step of tour.steps) {
      const where = `${tour.id}/${step.id}`;
      assert.ok(step.id.trim(), where);
      assert.ok(step.title.trim(), where);
      assert.ok(step.body.trim(), where);
      assert.ok(step.title.length <= TITLE_MAX, `${where} title`);
      assert.ok(step.body.length <= BODY_MAX, `${where} body`);
      if (step.bullets) {
        assert.ok(step.bullets.length > 0, where);
        assert.ok(step.bullets.length <= BULLETS_MAX, `${where} bullets`);
        for (const b of step.bullets) {
          assert.ok(b.trim(), where);
          assert.ok(b.length <= BULLET_MAX, `${where} bullet "${b}"`);
        }
      }
    }
});

test("welcome tour: a centred hello first, then 9 to 16 steps, ending on the open Help menu", () => {
  const welcome = getTour(WELCOME_TOUR)!;
  assert.equal(welcome.route, undefined);
  assert.equal(welcome.steps[0].target, undefined);
  assert.ok(welcome.steps.length >= 9 && welcome.steps.length <= 16);
  const last = welcome.steps.at(-1)!;
  assert.equal(last.open, "topbar-help");
  assert.equal(last.target, "help-panel");
  assert.ok(welcome.steps.some((s) => s.target === "topbar-credits"));
  // The credits card is opened and walked through, right after the pill.
  const pill = welcome.steps.findIndex((s) => s.target === "topbar-credits");
  assert.equal(welcome.steps[pill + 1].open, "credits-pill");
});

/** Steps per page tour: 6 to 9, except Speak, which opens each of its menus, and Settings, which walks everything
 *  on its four tabs. */
const STEP_RANGE: Record<string, [number, number]> = {
  speak: [6, 27],
  design: [6, 22],
  sfx: [6, 20],
  music: [6, 20],
  settings: [12, 18],
};

test("page tours have routes and stay within their step ranges", () => {
  for (const id of PAGE_TOURS) {
    const tour = getTour(id)!;
    assert.ok(tour, id);
    assert.ok(tour.route?.startsWith("/"), `${id} route`);
    const [min, max] = STEP_RANGE[id] ?? [6, 9];
    assert.ok(
      tour.steps.length >= min && tour.steps.length <= max,
      `${id} has ${tour.steps.length} steps`,
    );
    for (const step of tour.steps)
      assert.ok(step.route?.startsWith("/"), `${id}/${step.id} route`);
    assert.equal(tour.steps[0].route, tour.route, `${id} starts on its page`);
  }
  // Every step of a page tour stays on its page (Settings on its tabs).
  for (const id of PAGE_TOURS.filter((p) => p !== "settings"))
    for (const step of getTour(id)!.steps) assert.equal(step.route, `/${id}`);
});

test("settings tour: Account, then Credits, then Activity, ending on Help", () => {
  const routes = getTour("settings")!.steps.map((s) => s.route);
  const order = [...new Set(routes)];
  assert.deepEqual(order, [
    "/settings/account",
    "/settings/credits",
    "/settings/activity",
    "/settings/help",
  ]);
  assert.equal(routes.at(-1), "/settings/help");
});

test("automatic Settings visits open a chapter with its own progress key", async () => {
  const { automaticTourId, markTourSeen, onRoute, pageTourEntry } =
    await import("../lib/tour");
  const tour = getTour("settings")!;
  const credits = pageTourEntry(tour, "/settings/credits")!;
  const activity = pageTourEntry(tour, "/settings/jobs")!;
  assert.ok(
    credits.tour.steps.every((step) =>
      onRoute("/settings/credits", step.route!),
    ),
  );
  assert.ok(
    activity.tour.steps.every((step) =>
      onRoute("/settings/activity", step.route!),
    ),
  );
  assert.notEqual(credits.progressId, activity.progressId);
  const seen = markTourSeen(
    { seen: ["settings"], welcomeDone: true },
    credits.progressId,
  );
  assert.equal(automaticTourId(seen, credits.progressId, new Set()), undefined);
  assert.equal(
    automaticTourId(seen, activity.progressId, new Set()),
    activity.progressId,
  );
});

test("getTour finds a tour by id and nothing for an unknown id", () => {
  for (const tour of TOURS) assert.equal(getTour(tour.id), tour);
  assert.equal(getTour("nope"), undefined);
  assert.equal(getTour(""), undefined);
});

test("pageTourId: each page has its tour; every Settings tab has the Settings tour", () => {
  for (const id of PAGE_TOURS.filter((p) => p !== "settings"))
    assert.equal(pageTourId(id, ""), id);
  for (const tab of [
    "",
    "account",
    "credits",
    "activity",
    "jobs",
    "help",
    "other",
  ])
    assert.equal(pageTourId("settings", tab), "settings");
  assert.equal(pageTourId("", ""), "speak"); // "/" shows Speak
  assert.equal(pageTourId("admin", ""), undefined);
  assert.equal(pageTourId("nope", "credits"), undefined);
  assert.equal(pageTourId("constructor", ""), undefined);
  assert.equal(pageTourId("welcome", ""), undefined);
});

/** Speak's block menus get their anchor from the open menu's kind: data-tour={`speak-menu-${menu.kind}`}. */
const SPEAK_MENU_KINDS = new Set(["speaker", "style", "tags"]);

/** Whether a data-tour name is anchored somewhere in the component sources. */
function hasAnchor(source: string, name: string): boolean {
  const audio = /^(sfx|music)-(.+)$/.exec(name);
  const rail = /^rail-(.+)$/.exec(name);
  const speakMenu = /^speak-menu-(.+)$/.exec(name);
  const menuList = /^(.+)-menu$/.exec(name);
  return (
    source.includes(`data-tour="${name}"`) ||
    (rail !== null &&
      RAIL_ROUTES.has(rail[1]) &&
      source.includes("data-tour={`rail-${route}`}")) ||
    (audio !== null &&
      source.includes(`data-tour={\`\${kind}-${audio[2]}\`}`)) ||
    (speakMenu !== null &&
      SPEAK_MENU_KINDS.has(speakMenu[1]) &&
      source.includes("data-tour={`speak-menu-${menu.kind}`}")) ||
    // <Menu tour="x">: the summary is "x", its item list "x-menu" (components/ui.tsx).
    (source.includes(`tour="${name}"`) &&
      source.includes("data-tour={tour}")) ||
    (menuList !== null &&
      source.includes(`tour="${menuList[1]}"`) &&
      source.includes("data-tour={tour ? `${tour}-menu` : undefined}"))
  );
}

test("every target is a data-tour anchor in the components", () => {
  const source = componentSources();
  const missing: string[] = [];
  for (const tour of TOURS)
    for (const step of tour.steps)
      if (step.target && !hasAnchor(source, step.target))
        missing.push(`${tour.id}/${step.id}: ${step.target}`);
  assert.deepEqual(missing, []);
});

/** The menus a step may open: they only show options or information. Never a button that starts work or spends
 *  credits, and not the bell (opening it marks notifications read). */
const OPENABLE = new Set([
  "credits-pill", // the credits hover card
  "topbar-help", // the Help menu
  "speak-voice", // a block's speaker menu
  "speak-style", // a block's Style menu
  "speak-tokens", // a block's + Expression menu
  "speak-import", // the Paste a script box
  "clip-actions", // a take's or clip's … menu
  "design-remix-toggle", // Start from a voice
]);

test("every open menu is an allowed menu with a data-tour anchor in the components", () => {
  const source = componentSources();
  const missing: string[] = [];
  const notAllowed: string[] = [];
  for (const tour of TOURS)
    for (const step of tour.steps) {
      if (step.open === undefined) continue;
      const where = `${tour.id}/${step.id}: ${step.open}`;
      if (!OPENABLE.has(step.open)) notAllowed.push(where);
      if (!hasAnchor(source, step.open)) missing.push(where);
    }
  assert.deepEqual(notAllowed, []);
  assert.deepEqual(missing, []);
  // Every allowed menu is still anchored, so the list does not go stale.
  for (const name of OPENABLE) assert.ok(hasAnchor(source, name), name);
});

test("open steps point inside their menu, and tours open menus where the user asked for them", () => {
  const opens = (id: string) =>
    new Set(getTour(id)!.steps.flatMap((s) => (s.open ? [s.open] : [])));
  assert.deepEqual(
    opens(WELCOME_TOUR),
    new Set(["credits-pill", "topbar-help"]),
  );
  for (const name of [
    "speak-voice",
    "speak-style",
    "speak-tokens",
    "speak-import",
    "clip-actions",
  ])
    assert.ok(opens("speak").has(name), `speak opens ${name}`);
  assert.ok(opens("design").has("design-remix-toggle"));
  assert.ok(opens("settings").has("credits-pill"));
  // An open step has a target to point at (the menu, or something in it).
  for (const tour of TOURS)
    for (const step of tour.steps)
      if (step.open) assert.ok(step.target, `${tour.id}/${step.id} target`);
});

test("Speak's Paste a script chapter highlights the button before opening the import box", () => {
  const tour = getTour("speak")!;
  const chapter = tour.sections?.find(
    (section) => section.title === "Paste a script",
  );
  assert.ok(chapter);
  const index = tour.steps.findIndex((step) => step.id === chapter.step);
  assert.ok(index >= 0);
  assert.equal(tour.steps[index].target, "speak-import");
  assert.equal(tour.steps[index].open, undefined);
  assert.equal(tour.steps[index + 1]?.open, "speak-import");
  assert.equal(tour.steps[index + 1]?.target, "speak-import-box");
});

/** The service tours and their Generate button's anchor. */
const SERVICE_SUBMIT: Record<string, string> = {
  speak: "speak-submit",
  design: "design-submit",
  sfx: "sfx-submit",
  music: "music-submit",
};

test("service tours: each points at its Generate button and explains Reserved with the credit-flow figure", () => {
  for (const [id, submit] of Object.entries(SERVICE_SUBMIT)) {
    const steps = getTour(id)!.steps;
    assert.ok(
      steps.some((s) => s.target === submit),
      `${id} has a step on ${submit}`,
    );
    assert.ok(
      steps.some((s) => s.figure === "credit-flow"),
      `${id} has a credit-flow step`,
    );
  }
});

test("figures: known names, on 1 to 3 steps of a tour", () => {
  const FIGURES = new Set(["credit-flow", "job-lifecycle", "generate-button"]);
  for (const tour of TOURS) {
    const figures = tour.steps.flatMap((s) => (s.figure ? [s.figure] : []));
    for (const f of figures) assert.ok(FIGURES.has(f), `${tour.id}: ${f}`);
    assert.ok(figures.length <= 3, `${tour.id} has ${figures.length} figures`);
  }
});

const SECTION_TITLE_MAX = 28;

test("sections: at least 2, in step order from the first step, each on a step of its tour, short unique titles", () => {
  for (const tour of TOURS) {
    if (!tour.sections) continue;
    const where = tour.id;
    assert.ok(tour.sections.length >= 2, `${where} has 2+ sections`);
    const ids = tour.steps.map((s) => s.id);
    const starts = tour.sections.map((section) => {
      assert.ok(
        ids.includes(section.step),
        `${where}: section "${section.title}" starts at an unknown step ${section.step}`,
      );
      return ids.indexOf(section.step);
    });
    assert.equal(starts[0], 0, `${where}: the first section starts the tour`);
    for (let i = 1; i < starts.length; i++)
      assert.ok(starts[i] > starts[i - 1], `${where}: sections in step order`);
    const titles = tour.sections.map((s) => s.title);
    for (const title of titles) {
      assert.ok(title.trim(), `${where}: a section title`);
      assert.ok(
        title.length <= SECTION_TITLE_MAX,
        `${where}: section title "${title}"`,
      );
    }
    assert.equal(new Set(titles).size, titles.length, `${where} titles`);
  }
});

test("sections: every tour longer than 12 steps is divided into sections", () => {
  for (const tour of TOURS)
    if (tour.steps.length > 12)
      assert.ok(tour.sections?.length, `${tour.id} has sections`);
});
