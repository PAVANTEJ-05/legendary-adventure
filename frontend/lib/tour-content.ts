// Guided tour content: the welcome tour and one tour per page. Types and progress live in lib/tour.ts; the
// overlay (components/tour/) draws a step. A step's `target` is a data-tour="name" attribute on the page; the
// shell anchors (rail-*, topbar-*, org-switch) are in Studio, the settings-* ones in SettingsPage, and the page
// anchors (speak-*, design-*, sfx-*, music-*, voices-*, clips-*) in each page component. A target that is not on
// screen (a hidden tab, a result not made yet) shows as a centred card.
// A step's `open` names a menu trigger the overlay opens for that step (the credits card, the Help menu, Speak's
// block menus and Paste a script, a clip's … menu, Design's Start from a voice); its `target` is then usually the
// menu itself (credits-card-*, help-panel, speak-menu-*, clip-actions-menu). Never open anything that starts work.
// Copy rules: use the words the UI shows; titles of a few words; 1–3 short sentences per body.

import { WELCOME_TOUR, type Tour } from "./tour";

import { music, sfx } from "./tours/audio";
import { design } from "./tours/design";
import { speak } from "./tours/speak";
import { on } from "./tours/shared";

const welcome: Tour = {
  id: WELCOME_TOUR,
  title: "Welcome to Adcuesta Audio",
  summary:
    "A two-minute look around: the services, your library, credits and help.",
  sections: [
    { title: "The studio", step: "hello" },
    { title: "Credits", step: "credits" },
    { title: "Notifications and help", step: "bell" },
  ],
  steps: [
    {
      id: "hello",
      title: "Welcome to Adcuesta Audio",
      body: "Turn scripts into speech, design new voices, and make sound effects and music, all in one studio.\n\nThis quick tour takes about two minutes. Press Esc to leave at any time.",
    },
    {
      id: "services",
      target: "rail-services",
      title: "Services",
      body: "Everything you can make lives here. Each service is its own page with a Generate button and a price shown before you start.",
    },
    {
      id: "speak",
      target: "rail-speak",
      title: "Speak",
      body: "Text to speech. Write your script in speech blocks and give each block a voice. Two or more speakers make a conversation.",
    },
    {
      id: "design",
      target: "rail-design",
      title: "Voice design",
      body: "Describe a voice in words, listen to the variants, and keep your favourite. It is saved to your voices for Speak.",
    },
    {
      id: "sfx",
      target: "rail-sfx",
      title: "Sound effects",
      body: "Describe a sound, like footsteps on gravel or rain on a tin roof, and get a clip back.",
    },
    {
      id: "music",
      target: "rail-music",
      title: "Music",
      body: "Describe a mood, genre and tempo to get a backing track or a sting, up to 3 minutes long.",
    },
    {
      id: "library",
      target: "rail-library",
      title: "Asset library",
      body: "Everything you make is kept here.",
      bullets: [
        "Voices: your designed voices and the voice library",
        "Audio clips: every clip, sorted into projects",
      ],
    },
    {
      id: "credits",
      target: "topbar-credits",
      title: "Your credits",
      body: "Generating costs credits, and your balance is always here in the top bar. Hover over it or click it to open the credits card. Let's open it and go through what's inside.",
    },
    {
      id: "credits-available",
      open: "credits-pill",
      target: "credits-card-balance",
      placement: "left",
      title: "Available",
      body: "The credits you can spend right now. Every service shows its price before you start.\n\nAfter an extra-length charge this can go below zero. It then shows in red, and you need a top-up to keep generating.",
    },
    {
      id: "credits-reserved",
      open: "credits-pill",
      target: "credits-card-held",
      placement: "left",
      title: "Reserved",
      body: "Credits held for jobs that are still running, so a job never runs out halfway. When it finishes you're charged for the audio made and the rest goes back to Available. If it fails, all of it comes back.",
    },
    {
      id: "credits-note",
      open: "credits-pill",
      target: "credits-card-note",
      placement: "left",
      title: "The note",
      body: "A one-line reminder under your balance. It changes with what is going on:",
      bullets: [
        "Nothing held: credits are held here while a job runs",
        "Something held: you pay for the audio made, the rest comes back",
        "No credits yet: ask your administrator to add some",
        "New notifications: a link to read them",
      ],
    },
    {
      id: "credits-activity",
      open: "credits-pill",
      target: "credits-card-activity",
      placement: "left",
      title: "Recent activity",
      body: "In demo mode, your latest credit transactions appear here. Open Settings → Credits for your balance and the Credit history section.",
    },
    {
      id: "bell",
      target: "topbar-bell",
      title: "Notifications",
      body: "The bell tells you about things that happen in the background. A count shows how many are new; opening the list marks them read.",
      bullets: [
        "A clip that failed, and the credits returned",
        "A clip that came out longer, and the extra charged",
        "A balance below zero, and what to do about it",
      ],
    },
    {
      id: "settings",
      target: "rail-settings",
      title: "Settings",
      body: "Your account, your credit history, and every generation job in this workspace.",
    },
    {
      id: "help",
      open: "topbar-help",
      target: "help-panel",
      title: "Help is always here",
      body: "That's it! The Help (?) button opens this menu on every page, and Shift + ? opens it from the keyboard. Pick any tour, or jump into one part of it.",
      bullets: [
        "On this page: this page's tour, or one part of it",
        "Every other tour, grouped by Services, Library and more",
        "A check mark shows the tours you've finished",
        "All guides: every tour and your progress, in Settings",
      ],
    },
  ],
};

const voices: Tour = {
  id: "voices",
  title: "Voices",
  summary:
    "Your designed voices, the voice library, and how to use a voice in Speak.",
  route: "/voices",
  steps: on("/voices", [
    {
      id: "tabs",
      target: "voices-tabs",
      title: "Two lists of voices",
      body: "Switch between the voices you can use.",
      bullets: [
        "Your voices: voices you designed, plus Studio voices",
        "Library: ready-made voices to search and filter",
      ],
    },
    {
      id: "yours",
      target: "voices-yours",
      title: "Your voices",
      body: "Shows how many voices your workspace has stored. Voices in Trash count until they are deleted. Design a voice takes you to Voice design.",
    },
    {
      id: "pick",
      target: "voices-browser",
      title: "Waiting for your pick",
      body: "A finished voice design shows its variants at the top of Your voices. Listen, then press Keep this one; the others are deleted.",
    },
    {
      id: "list",
      target: "voices-browser",
      title: "Play and use",
      body: "Play a sample to hear a voice. Use sends it to the Speak page as your first speaker.",
    },
    {
      id: "manage",
      target: "voices-yours",
      title: "Manage your voices",
      body: "Each designed voice has a More actions menu (…).",
      bullets: [
        "Copy voice ID or Design a similar voice",
        "Rename it",
        "Move to Trash: restore it within 15 days",
      ],
    },
    {
      id: "filters",
      target: "voices-filters",
      title: "Search the library",
      body: "On the Library tab, search by name, accent or description, and filter by language and gender.",
    },
  ]),
};

const clips: Tour = {
  id: "clips",
  title: "Audio clips",
  summary: "Find, play, download and organise everything you've generated.",
  route: "/clips",
  steps: on("/clips", [
    {
      id: "projects",
      target: "clips-projects",
      title: "Projects",
      body: "Clips are grouped into projects. All clips shows everything; No project shows clips saved without one. The + button makes a new project.",
    },
    {
      id: "organise",
      target: "clips-projects",
      title: "Organise projects",
      body: "Each project has an actions menu.",
      bullets: [
        "Rename",
        "Archive project: hide it from Save to, keep its clips",
        "Move to recycle bin",
      ],
    },
    {
      id: "search",
      target: "clips-search",
      title: "Search clips",
      body: "Find a clip by its script or voice. Turn on Show voice samples to include voice design samples too.",
    },
    {
      id: "list",
      target: "clips-list",
      title: "Your clips",
      body: "Newest first. Each clip shows what it is, its voices and when it was made.",
      bullets: [
        "Play it, or download WAV or MP3",
        "Move it to another project",
        "Rename it or move it to the recycle bin",
      ],
    },
    {
      id: "clip-menu",
      open: "clip-actions",
      target: "clip-actions-menu",
      title: "A clip's … menu",
      body: "Clip actions (…) on each clip:",
      bullets: [
        "Rename clip: give it a name you'll recognise",
        "Move to recycle bin: restore it within 15 days",
      ],
    },
    {
      id: "make",
      target: "clips-head",
      title: "Make more in a project",
      body: "With a project open, Make speech in this project opens Speak with that project under Save to.",
    },
    {
      id: "recycle",
      target: "clips-recycle",
      title: "Recycle bin",
      body: "Deleted clips and projects wait here. Restore them before cleanup, which is due 15 days after they were moved here.",
    },
  ]),
};

const settings: Tour = {
  id: "settings",
  title: "Settings",
  summary:
    "Everything you can see in Settings: your account, credits and history, every job, and help.",
  route: "/settings/account",
  sections: [
    { title: "Account", step: "tabs" },
    { title: "Credits", step: "available" },
    { title: "Activity", step: "jobs" },
    { title: "Help & tours", step: "guides" },
  ],
  steps: [
    ...on("/settings/account", [
      {
        id: "tabs",
        target: "settings-tabs",
        title: "Settings tabs",
        body: "Settings has four tabs. We'll go through what you can see on each one.",
        bullets: [
          "Account: who you are and your workspace",
          "Credits: your balance and its history",
          "Activity: every generation in this workspace",
          "Help & tours: guides for every page",
        ],
      },
      {
        id: "profile",
        target: "settings-profile",
        title: "Who you're signed in as",
        body: "These details come from your sign-in. Contact your administrator to change them.",
        bullets: [
          "The round badge: your initials, taken from your email",
          "Email: the address you signed in with",
          "Organization: the workspace your credits and jobs belong to",
        ],
      },
      {
        id: "role",
        target: "settings-account-details",
        title: "Your role",
        body: "Your role shows as Owner, Admin or Member. It is your place in this workspace and decides what you can manage here. Owner usually means the workspace is yours. If your role looks wrong, ask your administrator.",
      },
      {
        id: "sign-out",
        target: "settings-sign-out",
        title: "Sign out",
        body: "Signs you out of the studio on this browser. Sign in again to come back to the same workspace.",
      },
      {
        id: "usage",
        target: "settings-usage",
        title: "Usage",
        body: "See credits opens your workspace balance. Activity shows the credits held or charged for each generation.",
      },
    ]),
    ...on("/settings/credits", [
      {
        id: "available",
        target: "settings-credits-available",
        title: "Available",
        body: "The credits you can spend right now. Every generation shows its price before you start.\n\nAfter an extra-length charge this can go below zero; it then shows in red and you need a top-up to keep generating.",
      },
      {
        id: "reserved",
        target: "settings-credits-reserved",
        title: "Reserved",
        body: "Credits held for generations that are still running. When one finishes you're charged for the audio made and the rest comes back. If it fails, all of it comes back.",
      },
      {
        id: "notes",
        target: "settings-credits-notes",
        title: "Balance notes",
        body: "A note shows under your balance when there is something to know. When all is well there is no note.",
        bullets: [
          "No credits yet: ask your administrator to add some",
          "A clip came out longer, so more credits were charged",
          "Balance below zero: top up to keep generating",
        ],
      },
      {
        id: "ledger",
        target: "settings-ledger",
        title: "Credit history",
        body: "In demo mode, this lists credit transactions, newest first. Select a generation transaction to see the job. In live workspaces, use Activity to see per-job credit information.",
        bullets: [
          "The type of change, green when credits came in",
          "What it was for: Generation, or the reason given",
          "The amount: + added, − taken out; Charged shows what was used",
          "When it happened; hover for the full date and time",
        ],
      },
      {
        id: "ledger-help",
        target: "settings-ledger-help",
        title: "What the history entries mean",
        body: "Open this to read what each type in the history means.",
        bullets: [
          "Credits added: a top-up. Adjustment: a correction",
          "Held for generation: set aside when a job starts",
          "Charged: the audio made. Returned: what wasn't needed",
          "Extra length charged: a clip came out longer",
        ],
      },
    ]),
    ...on("/settings/credits", [
      {
        id: "credits-pill",
        open: "credits-pill",
        target: "credits-card",
        title: "Your credits on every page",
        body: "The credits pill in the top bar shows the same balance wherever you are. Hover over it or click it for this card: Available, Reserved, a short note and your Recent activity. See all credit activity brings you back here.",
      },
    ]),
    ...on("/settings/activity", [
      {
        id: "jobs",
        target: "settings-jobs",
        title: "Generation activity",
        body: "Every generation in this workspace, newest first. Load more shows older ones. Each row shows:",
        bullets: [
          "Status, with a spinner while it runs",
          "The service, such as Speech or Music, and its script",
          "Credits held while running and the charge when recorded",
          "When it started; hover for the full date and time",
        ],
      },
      {
        id: "statuses",
        target: "settings-job-statuses",
        title: "What the statuses mean",
        body: "Open this for the meaning of each status. Up to 3 jobs can run at a time.",
        bullets: [
          "Queued: waiting to start; its credits are held",
          "Generating: being made now",
          "Checking: being confirmed; credits held up to 15 min",
          "Done, or Failed: a failed job's credits come back",
        ],
      },
      {
        id: "job-details",
        target: "settings-jobs",
        title: "Open a job for details",
        body: "Click any job to open its details. Reuse script loads its script back into Speak.",
        bullets: [
          "Status, Service, Voices and Project",
          "Held and Charged credits, plus any extra-length charge",
          "Started, Finished and how long it Took",
          "The Problem if it failed, and the full Script",
        ],
      },
    ]),
    ...on("/settings/help", [
      {
        id: "guides",
        target: "settings-guides",
        title: "Guides for every page",
        body: "One tour per part of the studio. Each card shows its name, what it covers, and how many steps and minutes it takes. Tours only show you around: nothing is generated and no credits are used.",
      },
      {
        id: "start",
        target: "settings-guides",
        title: "Start, Replay and Completed",
        body: "Start opens a tour you haven't seen yet. Once you finish or skip a tour, its card shows a Completed badge and the button turns to Replay.",
      },
      {
        id: "keys",
        target: "settings-tour-keys",
        title: "Keyboard",
        body: "Move through a tour without the mouse.",
        bullets: [
          "→ Next step, ← Previous step",
          "Esc closes the tour",
          "Shift + ? opens the help menu from any page",
        ],
      },
      {
        id: "reset",
        target: "settings-tour-reset",
        title: "Reset tour progress",
        body: "Clears which tours you've finished on this browser, so every card says Start again and the welcome tour shows next time you open the app. Help (?) in the top bar opens tours too.",
      },
    ]),
  ],
};

export const TOURS: Tour[] = [
  welcome,
  speak,
  design,
  sfx,
  music,
  voices,
  clips,
  settings,
];

export const getTour = (id: string): Tour | undefined =>
  TOURS.find((tour) => tour.id === id);

/** The tour for each page (the first path segment). "/" shows Speak. */
const PAGE_TOURS: Record<string, string> = {
  "": "speak",
  speak: "speak",
  design: "design",
  sfx: "sfx",
  music: "music",
  voices: "voices",
  clips: "clips",
  settings: "settings",
};

/**
 * The tour for the page on screen: `page` is the first path segment ("speak", "settings"), `tab` the second
 * ("credits"). Every Settings tab has the one Settings tour. Undefined for a page without a tour.
 */
export function pageTourId(page: string, tab: string): string | undefined {
  void tab; // every tab of a page shares its page's tour
  return Object.hasOwn(PAGE_TOURS, page) ? PAGE_TOURS[page] : undefined;
}
