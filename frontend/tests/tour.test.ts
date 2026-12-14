// Guided tours (lib/tour.ts): per-user progress in a fake storage (key, bad data, dedupe, roundtrip, a storage
// that throws), marking a tour seen, the welcome auto-start rule, step clamping, and the overlay's pure helpers:
// where the step card goes (placeCard), how a body splits into paragraphs, whether a route is already open, and
// a step's `open` menu (how to open its trigger, how to undo only that, when it stays open into the next step), and
// a step's `figure` (the words a screen reader gets for each drawing, the example numbers, the status words).
import assert from "node:assert/strict";
import test from "node:test";

const t = await import("../lib/tour");
const bus = await import("../lib/bus");

/** A Storage stand-in: a Map with getItem and setItem. */
function fakeStorage() {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
  };
}

const tour = (n: number) => ({
  id: "t",
  title: "T",
  summary: "",
  steps: Array.from({ length: n }, (_, i) => ({
    id: `s${i}`,
    title: `Step ${i}`,
    body: "",
  })),
});

test("storage key is per user", () => {
  assert.equal(t.tourStorageKey("u1"), "adcuesta.tours.v1:u1");
  assert.notEqual(t.tourStorageKey("u1"), t.tourStorageKey("u2"));
});

test("read: nothing stored, bad JSON, wrong types or no user give an empty progress", () => {
  const store = fakeStorage();
  const empty = { seen: [], welcomeDone: false };
  assert.deepEqual(t.readTourState(store, "u1"), empty);
  for (const raw of [
    "{not json",
    "42",
    '"text"',
    "null",
    '{"seen":"welcome","welcomeDone":"yes"}',
  ]) {
    store.data.set(t.tourStorageKey("u1"), raw);
    assert.deepEqual(t.readTourState(store, "u1"), empty, raw);
  }
  assert.deepEqual(t.readTourState(null, "u1"), empty);
  assert.deepEqual(t.readTourState(store, ""), empty);
  // The empty progress handed out is a fresh copy, not the shared constant
  const a = t.readTourState(null, "u1");
  a.seen.push("x");
  assert.deepEqual(t.EMPTY_TOUR_STATE.seen, []);
});

test("read: keeps only string ids, once each", () => {
  const store = fakeStorage();
  store.data.set(
    t.tourStorageKey("u1"),
    JSON.stringify({
      seen: ["a", 3, "b", "a", null, "b"],
      welcomeDone: true,
    }),
  );
  assert.deepEqual(t.readTourState(store, "u1"), {
    seen: ["a", "b"],
    welcomeDone: true,
  });
});

test("write then read gives the same progress, per user; listeners hear tours-changed", () => {
  const store = fakeStorage();
  const heard: unknown[] = [];
  const off = bus.on("tours-changed", (p) => heard.push(p));
  const state = { seen: ["welcome", "speak"], welcomeDone: true };
  t.writeTourState(store, "u1", state);
  off();
  assert.deepEqual(t.readTourState(store, "u1"), state);
  assert.deepEqual(t.readTourState(store, "u2"), {
    seen: [],
    welcomeDone: false,
  });
  assert.deepEqual(heard, [state]);
});

test("write: a storage that throws, or none at all, does not throw", () => {
  const throwing = {
    getItem: () => null,
    setItem: () => {
      throw new Error("QuotaExceededError");
    },
  };
  const state = { seen: ["a"], welcomeDone: false };
  assert.doesNotThrow(() => t.writeTourState(throwing, "u1", state));
  assert.doesNotThrow(() => t.writeTourState(null, "u1", state));
  assert.doesNotThrow(() => t.writeTourState(fakeStorage(), "", state));
});

test("markTourSeen: adds once; the welcome tour also sets welcomeDone; the input is untouched", () => {
  const start = { seen: [], welcomeDone: false };
  const one = t.markTourSeen(start, "speak");
  assert.deepEqual(one, { seen: ["speak"], welcomeDone: false });
  assert.deepEqual(start, { seen: [], welcomeDone: false });
  assert.deepEqual(t.markTourSeen(one, "speak"), one);
  const welcome = t.markTourSeen(one, t.WELCOME_TOUR);
  assert.deepEqual(welcome, { seen: ["speak", "welcome"], welcomeDone: true });
  assert.deepEqual(t.markTourSeen(welcome, t.WELCOME_TOUR), welcome);
  // welcomeDone stays once set
  assert.equal(
    t.markTourSeen({ seen: [], welcomeDone: true }, "x").welcomeDone,
    true,
  );
});

test("shouldAutoStartWelcome: only until the welcome tour is done", () => {
  assert.equal(t.shouldAutoStartWelcome(t.EMPTY_TOUR_STATE), true);
  assert.equal(
    t.shouldAutoStartWelcome({ seen: ["speak"], welcomeDone: false }),
    true,
  );
  assert.equal(
    t.shouldAutoStartWelcome(t.markTourSeen(t.EMPTY_TOUR_STATE, "welcome")),
    false,
  );
});

test("automaticTourId gives welcome priority and offers an unseen page once", () => {
  const fresh = t.EMPTY_TOUR_STATE;
  const offered = new Set<string>();
  assert.equal(t.automaticTourId(fresh, "speak", offered), t.WELCOME_TOUR);
  const welcomed = t.markTourSeen(fresh, t.WELCOME_TOUR);
  assert.equal(t.automaticTourId(welcomed, "speak", offered), "speak");
  const sawSpeak = t.markTourSeen(welcomed, "speak");
  assert.equal(t.automaticTourId(sawSpeak, "speak", offered), undefined);
  assert.equal(t.automaticTourId(sawSpeak, "design", offered), "design");
  assert.equal(t.automaticTourId(sawSpeak, undefined, offered), undefined);
  const offeredWithoutStorage = new Set([t.WELCOME_TOUR, "speak"]);
  assert.equal(
    t.automaticTourId(fresh, "speak", offeredWithoutStorage),
    undefined,
  );
  assert.equal(
    t.automaticTourId(fresh, "design", offeredWithoutStorage),
    "design",
  );
});

test("clampStep: keeps the index inside the tour", () => {
  const five = tour(5);
  assert.equal(t.clampStep(five, 0), 0);
  assert.equal(t.clampStep(five, 3), 3);
  assert.equal(t.clampStep(five, 9), 4);
  assert.equal(t.clampStep(five, -2), 0);
  assert.equal(t.clampStep(five, 2.7), 2);
  assert.equal(t.clampStep(five, Number.NaN), 0);
});

test("startTour and stopTour emit tour-start {tourId, step} and tour-stop", () => {
  const heard: unknown[] = [];
  const offStart = bus.on("tour-start", (p) => heard.push(["start", p]));
  const offStop = bus.on("tour-stop", () => heard.push(["stop"]));
  t.startTour("speak");
  t.startTour("welcome", 3);
  t.stopTour();
  offStart();
  offStop();
  assert.deepEqual(heard, [
    ["start", { tourId: "speak", step: 0 }],
    ["start", { tourId: "welcome", step: 3 }],
    ["stop"],
  ]);
});

// ---------------------------------------------------------------------------
// placeCard

const viewport = { width: 1200, height: 800 };
const card = { width: 360, height: 200 };

test("placeCard: below the target when it fits, centred under it, arrow at the target's centre", () => {
  const target = { top: 100, left: 400, width: 200, height: 40 };
  const pos = t.placeCard(target, card, viewport);
  assert.equal(pos.side, "bottom");
  assert.equal(pos.top, 100 + 40 + 14);
  assert.equal(pos.left, 500 - 180);
  assert.equal(pos.arrow, 180);
});

test("placeCard: flips to the top when there is no room below", () => {
  const target = { top: 650, left: 400, width: 200, height: 40 };
  const pos = t.placeCard(target, card, viewport);
  assert.equal(pos.side, "top");
  assert.equal(pos.top, 650 - 14 - 200);
});

test("placeCard: a tall target goes right, then left, when neither top nor bottom has room", () => {
  const tall = { top: 20, left: 20, width: 240, height: 760 };
  assert.equal(t.placeCard(tall, card, viewport).side, "right");
  const tallRight = { top: 20, left: 900, width: 280, height: 760 };
  const pos = t.placeCard(tallRight, card, viewport);
  assert.equal(pos.side, "left");
  assert.equal(pos.left, 900 - 14 - 360);
});

test("placeCard: a given side is tried first, then its opposite", () => {
  const target = { top: 300, left: 500, width: 100, height: 40 };
  assert.equal(t.placeCard(target, card, viewport, "right").side, "right");
  assert.equal(t.placeCard(target, card, viewport, "top").side, "top");
  const nearLeft = { top: 300, left: 30, width: 100, height: 40 };
  assert.equal(t.placeCard(nearLeft, card, viewport, "left").side, "right");
});

test("placeCard: stays inside the viewport with a 12px margin", () => {
  const corner = { top: 10, left: 1150, width: 40, height: 30 };
  const pos = t.placeCard(corner, card, viewport);
  assert.equal(pos.side, "bottom");
  assert.equal(pos.left, 1200 - 360 - 12);
  // The arrow still points at the target, kept off the rounded corner
  assert.equal(pos.arrow, 360 - 22);
  const leftEdge = t.placeCard(
    { top: 10, left: 0, width: 20, height: 20 },
    card,
    viewport,
  );
  assert.equal(leftEdge.left, 12);
  assert.equal(leftEdge.arrow, 22);
});

test("placeCard: no side has room — most room wins, clamped, no arrow", () => {
  const huge = { top: 5, left: 5, width: 1190, height: 600 };
  const pos = t.placeCard(huge, card, viewport);
  assert.equal(pos.side, "bottom");
  assert.equal(pos.arrow, null);
  assert.ok(pos.top + card.height <= 800 - 12);
  assert.ok(pos.left >= 12 && pos.left + card.width <= 1200 - 12);
});

test("placeCard: no target gives a centred card; a card wider than the screen sits at the margin", () => {
  assert.deepEqual(t.placeCard(null, card, viewport), {
    top: 300,
    left: 420,
    side: "center",
    arrow: null,
  });
  const narrow = t.placeCard(null, card, { width: 300, height: 500 });
  assert.equal(narrow.left, 12);
});

// ---------------------------------------------------------------------------
// bodyParagraphs and onRoute

test("bodyParagraphs: blank lines split paragraphs; single newlines stay; empties dropped", () => {
  assert.deepEqual(t.bodyParagraphs("One.\n\nTwo\nlines.\n \n\n Three. "), [
    "One.",
    "Two\nlines.",
    "Three.",
  ]);
  assert.deepEqual(t.bodyParagraphs(""), []);
});

test("onRoute: same path ignoring trailing slash and hash; a query in the route must match", () => {
  assert.equal(t.onRoute("/speak", "/speak"), true);
  assert.equal(t.onRoute("/speak/", "/speak"), true);
  assert.equal(t.onRoute("/speak", "/speak#top"), true);
  assert.equal(t.onRoute("/speak", "/voices"), false);
  assert.equal(t.onRoute("/settings/credits", "/settings"), false);
  assert.equal(t.onRoute(null, "/"), true);
  assert.equal(t.onRoute("/", "/speak"), true);
  assert.equal(t.onRoute("/settings", "/settings/account"), true);
  assert.equal(t.onRoute("/settings/jobs", "/settings/activity"), true);
  assert.equal(t.onRoute("/clips", "/clips?project=p1", "?project=p1"), true);
  assert.equal(
    t.onRoute("/clips", "/clips?project=p1", "?a=1&project=p1"),
    true,
  );
  assert.equal(t.onRoute("/clips", "/clips?project=p1", "?project=p2"), false);
  assert.equal(t.onRoute("/clips", "/clips?project=p1"), false);
});

test("inTourUi: true only for nodes inside the tour overlay", async () => {
  const { inTourUi, TOUR_UI_ATTR } = await import("../lib/tour");
  const inside = {
    closest: (sel: string) => (sel === `[${TOUR_UI_ATTR}]` ? {} : null),
  };
  const outside = { closest: () => null };
  assert.equal(inTourUi(inside as unknown as EventTarget), true);
  assert.equal(inTourUi(outside as unknown as EventTarget), false);
  assert.equal(inTourUi(null), false);
  assert.equal(inTourUi({} as EventTarget), false); // a text node or window has no closest()
});

// ---------------------------------------------------------------------------
// A step's `open` menu

const button = (expanded: string | null) => ({ expanded, detailsOpen: null });
const details = (open: boolean) => ({ expanded: null, detailsOpen: open });

test("openActionFor: click a closed aria-expanded trigger; open a closed <details>; leave the rest", () => {
  assert.equal(t.openActionFor(button("false")), "click");
  assert.equal(t.openActionFor(button("true")), null); // already open
  assert.equal(t.openActionFor(button(null)), null); // a hover card: the attribute alone shows it
  assert.equal(t.openActionFor(details(false)), "details"); // never a click on the <summary>
  assert.equal(t.openActionFor(details(true)), null);
  // A <summary> with aria-expanded still goes by its <details>.
  assert.equal(
    t.openActionFor({ expanded: "false", detailsOpen: false }),
    "details",
  );
  assert.equal(t.openActionFor({ expanded: "false", detailsOpen: true }), null);
});

test("closeActionFor: undoes only the overlay's own action, and only while the menu is still open", () => {
  assert.equal(t.closeActionFor("click", button("true")), "click");
  assert.equal(t.closeActionFor("click", button("false")), null); // already closed: a click would reopen it
  assert.equal(t.closeActionFor("details", details(true)), "details");
  assert.equal(t.closeActionFor("details", details(false)), null);
  // Open before the tour reached it: left open.
  assert.equal(t.closeActionFor(null, button("true")), null);
  assert.equal(t.closeActionFor(null, details(true)), null);
});

test("open then close round-trips for both kinds of trigger", () => {
  for (const [closed, opened] of [
    [button("false"), button("true")],
    [details(false), details(true)],
  ] as const) {
    const action = t.openActionFor(closed);
    assert.notEqual(action, null);
    assert.equal(t.closeActionFor(action, opened), action);
  }
});

test("keepMenuOpen: only when the next step opens the same menu", () => {
  assert.equal(t.keepMenuOpen("speak-style", "speak-style"), true);
  assert.equal(t.keepMenuOpen("speak-style", "speak-voice"), false);
  assert.equal(t.keepMenuOpen("speak-style", undefined), false);
  assert.equal(t.keepMenuOpen(undefined, "speak-style"), false); // nothing open: nothing to keep
  assert.equal(t.keepMenuOpen(undefined, undefined), false);
  assert.equal(t.keepMenuOpen("", ""), false);
});

test("the overlay attributes", () => {
  assert.equal(t.TOUR_UI_ATTR, "data-tour-ui");
  assert.equal(t.TOUR_OPEN_ATTR, "data-tour-open");
});

test("sheetScrollDelta: centres the target between the sticky header and the sheet, else tops it under the header", async () => {
  const { sheetScrollDelta } = await import("../lib/tour");
  // Viewport 844, header ends at 150, sheet 330 tall: free band 162..502 (340 px).
  assert.equal(
    sheetScrollDelta({ top: 600, height: 100 }, 150, 844, 330),
    600 - (162 + 120),
  );
  // Taller than the band: its top goes just under the header.
  assert.equal(
    sheetScrollDelta({ top: 400, height: 500 }, 150, 844, 330),
    400 - 162,
  );
  // Already in place: no scroll.
  assert.equal(sheetScrollDelta({ top: 282, height: 100 }, 150, 844, 330), 0);
  // No sticky header: band 12..502, so a 100 px target goes to 207.
  assert.equal(
    sheetScrollDelta({ top: 0, height: 100 }, 0, 844, 330),
    -(12 + 195),
  );
});

// Step figures: the words a screen reader gets in place of each drawing, and the example numbers they share.

test("figureLabel: every figure has words for its whole flow; an unknown name has none", () => {
  for (const name of ["credit-flow", "job-lifecycle", "generate-button"]) {
    assert.ok(t.figureLabel(name).length > 40, name);
  }
  assert.equal(t.figureLabel("nope"), "");
  assert.equal(t.figureLabel(""), "");
  assert.equal(t.figureLabel(undefined), "");
  assert.equal(t.figureLabel(null), "");
});

test("figureLabel credit-flow: names every stage and the example numbers", () => {
  const label = t.figureLabel("credit-flow");
  const c = t.CREDIT_FLOW_EXAMPLE;
  for (const word of [
    "Example",
    "Available",
    "Generate",
    "Reserved",
    "Charged",
    "Returned",
    "fails",
  ])
    assert.match(label, new RegExp(word), word);
  for (const n of [c.available, c.reserved, c.charged, c.returned])
    assert.match(label, new RegExp(`\\b${n}\\b`));
  // What is held is either charged or returned.
  assert.equal(c.charged + c.returned, c.reserved);
  assert.ok(c.reserved < c.available);
});

test("job-lifecycle: the app's status words, in order, and the failed branch", async () => {
  const jobs = await import("../lib/jobs");
  assert.deepEqual(
    [...t.JOB_LIFECYCLE_STEPS],
    ["ACCEPTED", "PROCESSING", "RECONCILING", "COMPLETED"].map(
      (s) => jobs.STATUS_LABELS[s],
    ),
  );
  assert.equal(t.JOB_FAILED_LABEL, jobs.STATUS_LABELS.FAILED);
  const label = t.figureLabel("job-lifecycle");
  let at = -1;
  for (const word of t.JOB_LIFECYCLE_STEPS) {
    const i = label.indexOf(word);
    assert.ok(i > at, `${word} comes after the one before`);
    at = i;
  }
  assert.match(label, /Failed/);
  assert.match(label, /credits are returned/);
});

test("figureLabel generate-button: the label, the badge and the running state", () => {
  const label = t.figureLabel("generate-button");
  const g = t.GENERATE_BUTTON_EXAMPLE;
  assert.ok(label.includes(g.label));
  assert.ok(label.includes(`Generating… ${g.seconds} s`));
  assert.match(label, new RegExp(`\\b${g.credits}\\b`));
  assert.match(label, /estimated credits/);
  assert.match(label, /held/);
});

test("sectionStart: the index of the section's first step, 0 for an unknown id", async () => {
  const { sectionStart } = await import("../lib/tour");
  const tour = {
    id: "x",
    title: "X",
    summary: "",
    steps: [
      { id: "a", title: "A", body: "a" },
      { id: "b", title: "B", body: "b" },
    ],
  };
  assert.equal(sectionStart(tour, "b"), 1);
  assert.equal(sectionStart(tour, "a"), 0);
  assert.equal(sectionStart(tour, "nope"), 0);
});
