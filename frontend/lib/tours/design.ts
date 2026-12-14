// The Voice design page tour (lib/tour-content.ts lists every tour). It walks the form top to bottom, then the
// Design voice button (the price held up front, when it waits, the job), then the result: listening to the
// variants, keeping one, and where the voice goes. The copy follows DesignPage and lib/design.ts.

import type { Tour } from "../tour";
import { on } from "./shared";

export const design: Tour = {
  id: "design",
  title: "Voice design",
  summary:
    "Describe a voice, see how the price is held, compare the variants and keep your favourite.",
  route: "/design",
  sections: [
    { title: "Describe the voice", step: "ideas" },
    { title: "Price and Design voice", step: "estimate" },
    { title: "Credits and progress", step: "credit-flow" },
    { title: "Pick and use your voice", step: "result" },
  ],
  steps: on("/design", [
    {
      id: "ideas",
      target: "design-ideas",
      title: "Start from an idea",
      body: "Not sure where to begin? Pick an idea to fill in the name, description, language and gender, then change what you like.",
    },
    {
      id: "name",
      target: "design-name",
      title: "Name your voice",
      body: "This is how the voice is listed in Voices and in the voice picker on Speak. The counter shows the characters used, up to 60.",
    },
    {
      id: "description",
      target: "design-description",
      title: "Describe the voice",
      body: "The more detail, the better: age, pitch, texture, accent, pace and attitude.\n\nThe counter shows characters used out of 1,000. It turns amber while you are under the minimum shown below the box.",
    },
    {
      id: "language",
      target: "design-language",
      title: "Language and accent",
      body: "The language and accent the voice speaks, such as American English (en-US) or Hindi (India) (hi-IN). The list also holds every language in the voice library.",
    },
    {
      id: "gender",
      target: "design-gender",
      title: "Gender",
      body: "Any, Female, Male or Neutral. Any leaves it to the description.",
    },
    {
      id: "remix",
      open: "design-remix-toggle",
      target: "design-remix",
      title: "Start from a voice",
      body: "Optional. Instead of starting from words alone, start from a voice you like. Pick a Base voice, then say in the description what to change about it. Same price per variant.",
      bullets: [
        "Base voice: a built-in voice, yours, or a Studio voice",
        "Remove base voice: go back to words only",
      ],
    },
    {
      id: "variants",
      target: "design-variants",
      title: "How many variants",
      body: "Each variant is a different take on your description: 1, 2 or 3, and 2 to start with. You listen to them all and keep one.",
    },
    {
      id: "estimate",
      target: "design-estimate",
      title: "The price",
      body: "A flat price per voice, times the variants: 1,200 credits × 2 = 2,400 credits. Only variants that are created are charged.\n\nThe line also shows how many voices your workspace stores out of its limit, such as 3 of 50 voices. Each variant counts.",
    },
    {
      id: "submit",
      target: "design-submit",
      title: "Design voice",
      body: "Starts the design. The hint beside it repeats what you get: Makes 2 variants. You keep one. Ready in about 30–60 seconds.",
      bullets: [
        "Design voice: ready to start",
        "Starting…, then Designing… while it runs",
        "Shortcut: Ctrl + Enter (⌘ + Enter on a Mac) in the form",
      ],
    },
    {
      id: "disabled",
      target: "design-submit",
      title: "When it waits, or can't start",
      body: "The button greys out while a design is running, or when a note above it says why: not enough credits for the full price, a balance at or below zero, or 3 generations running. Pressing it with something missing shows a red message:",
      bullets: [
        "Give the voice a name.",
        "Describe the voice in at least 20 characters (now 12).",
        "This would go over your workspace's limit (…)",
      ],
    },
    {
      id: "credit-flow",
      target: "design-submit",
      figure: "credit-flow",
      title: "Reserved: the price is held",
      body: "Pressing Design voice moves the full price, 1,200 credits per variant, from Available to Reserved at once.\n\nWhen it finishes you're charged 1,200 for each variant created, and the rest goes back to Available. If none is created, all of it goes back.",
    },
    {
      id: "reserved",
      open: "credits-pill",
      target: "credits-card-held",
      placement: "left",
      title: "Where Reserved shows",
      body: "While the design runs, the held credits show here as Reserved and Available drops by the same amount.\n\nHover over or click the credits pill in the top bar to see this card any time.",
    },
    {
      id: "lifecycle",
      target: "design-result",
      figure: "job-lifecycle",
      title: "While it's designing",
      body: "This panel shows Designing 2 variants of your voice, its status and the seconds so far. It usually takes 30–60 seconds. You can leave the page: the variants wait here and in Voices, and a message says when they are ready.",
    },
    {
      id: "result",
      target: "design-result",
      title: "The result",
      body: "A line says what was made and charged, such as All 2 variants are ready. Charged 2,400 credits. Then one row per variant:",
      bullets: [
        "Variant 1, 2…: a player and Keep this one",
        "Failed: Could not be created. Not charged.",
        "Use in Speak: shown once you keep one",
        "Design another: clears the name and description",
      ],
    },
    {
      id: "listen",
      target: "player-play",
      title: "Listen to each variant",
      body: "Play each variant's sample. Click or drag on the waveform to jump around; starting one pauses the others, so you can compare them back to back.",
    },
    {
      id: "keep",
      target: "design-keep",
      title: "Keep this one",
      body: "Keeps that variant as your voice. You confirm first: the other variants are deleted permanently, they don't go to Trash and can't be restored.\n\nChoose within the time shown (7 days). After that the lowest-numbered variant is kept automatically and the rest deleted.",
    },
    {
      id: "use",
      target: "design-use",
      title: "Use in Speak",
      body: "Opens Speak with your new voice given to the first speaker, ready to write a script for it.",
    },
    {
      id: "voices",
      target: "rail-voices",
      title: "Where your voice lives",
      body: "Voices you keep are in Voices → Your voices, where you can rename them or move them to Trash. Variants still waiting for a pick are there too, under Waiting for your pick.\n\nIn Speak, pick it with Change voice of … in a block's speaker menu.",
    },
  ]),
};
