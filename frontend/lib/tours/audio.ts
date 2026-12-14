// The Sound effects and Music page tours (lib/tour-content.ts lists every tour). Both walk the same page
// (components/pages/AudioPage.tsx) control by control: the prompt and its count, Length (Auto or Set length), the
// price line, Save to, Generate and why it can be greyed out, what happens to the credits (Reserved), the job's
// stages, the finished clip and what it was charged, and a failure.
//
// The numbers are the catalog's and the API's today (docs/plans/phase-8-sfx-music.md; lib/mock.ts matches):
// 2,200 credits per minute of clip, rounded up to a whole credit. Auto holds 30 s (Sound effects) or 45 s (Music);
// a set length t holds t + 5 s or t + 10 s. Sliders: 1 s–40 s and 20 s–3:00, step 1 s, starting at 30 s and 45 s.
// Prompts: 3–1,000 and 3–10,000 characters. A job may cost at most 13,200 credits (6 minutes). The quoted lines are
// the app's own wording (lib/audio.ts, lib/notifications.ts). Change them here if the prices or limits change.

import type { Tour, TourStep } from "../tour";
import { on } from "./shared";

type AudioText = {
  title: string;
  summary: string;
  /** The page intro, as the page shows it. */
  intro: string;
  /** "sound effect" / "music": the "Making your …" line. */
  making: string;
  /** "Sound effect" / "Music": the clip's title, the toast and the notifications. */
  clip: string;
  prompt: string;
  tips: { title: string; body: string; bullets: string[] };
  /** The prompt's character limit, as the count shows it. */
  promptMax: string;
  slider: string;
  /** Auto's hold, e.g. "30 s". */
  autoHeld: string;
  autoCredits: string;
  margin: string;
  /** How the price line words a set length's hold, e.g. "15 s (10 s plus a 5 s margin)". */
  heldLine: string;
  /** The hold's worked examples. */
  holds: string[];
  /** How long a job may take. */
  timing: string;
  /** An example charge with an extra-length line. */
  charged: string;
};

function audioTour(kind: "sfx" | "music", text: AudioText): Tour {
  const route = `/${kind}`;
  const steps: TourStep[] = [
    {
      id: "intro",
      target: `${kind}-head`,
      title: text.title,
      body: `${text.intro}\n\nThis tour goes through every control, what Generate holds from your credits, and what you get back.`,
    },
    {
      id: "prompt",
      target: `${kind}-prompt`,
      title: "Describe it",
      body: text.prompt,
    },
    {
      id: "prompt-tips",
      target: `${kind}-prompt`,
      title: text.tips.title,
      body: text.tips.body,
      bullets: text.tips.bullets,
    },
    {
      id: "prompt-count",
      target: `${kind}-prompt-count`,
      title: "The character count",
      body: `The count by Describe it shows the characters used out of ${text.promptMax}; spaces at the start and end don't count. You need at least 3. Under that the count turns to a warning and Generate stays greyed out. The box takes no more than ${text.promptMax}.`,
    },
    {
      id: "length-mode",
      target: `${kind}-length-mode`,
      title: "Length: Auto or Set length",
      body: "Auto (no limit) is the default: the model picks how long the clip is.\n\nSet length shows a slider, so you choose it. The word next to Length shows your choice: Auto, or the length you set.",
    },
    {
      id: "slider",
      target: `${kind}-length`,
      title: "Set length: the slider",
      body: text.slider,
    },
    {
      id: "cost",
      target: `${kind}-cost`,
      title: "What it costs",
      body: `What Generate holds from your credits to start. Until Describe it has 3 characters it shows only the price per minute. Then, on Auto, it reads:\n\nReserves ${text.autoCredits} credits for ${text.autoHeld}. Longer clips are charged 2,200 credits/min, up to 13,200.\n\nIt updates after you stop typing or move the slider.`,
    },
    {
      id: "hold",
      target: `${kind}-cost`,
      title: "How the hold is worked out",
      body: `Credits per minute × the held length, rounded up. Auto holds ${text.autoHeld}. Set length holds your length plus a ${text.margin} margin, and the line says so, e.g. for ${text.heldLine}.`,
      bullets: text.holds,
    },
    {
      id: "extra",
      target: `${kind}-cost`,
      title: "Charged on the real length",
      body: "Only the length of the clip is charged. A shorter clip gives the difference back. A longer one is kept whole and the extra is charged afterwards, up to 13,200 credits (6 minutes). That can take your balance below zero; a notification tells you.",
    },
    {
      id: "project",
      target: `${kind}-project`,
      title: "Save to",
      body: "Pick the project the clip is saved in, or No project. If you can edit the library, New project… makes one and selects it. Every clip is also kept in Audio clips.",
    },
    {
      id: "submit",
      target: `${kind}-submit`,
      title: "The Generate button",
      body: "Press Generate, or Ctrl + Enter (Cmd + Enter on a Mac) anywhere in the form. It checks the price once more, then starts the job.\n\nThe button carries no price on this page: what it holds is the Reserves line above it.",
      bullets: [
        "Generate: ready to start",
        "Starting…: sending the job",
        "Generating…, with a spinner: your clip is being made",
      ],
    },
    {
      id: "blocked",
      target: `${kind}-submit`,
      title: "When Generate is greyed out",
      body: "It stays greyed out while your clip starts or is made. Otherwise a note above it says why, with See credits when credits are the reason:",
      bullets: [
        "Fewer than 3 characters in Describe it (the count warns)",
        "Not enough credits: less available than the hold",
        "No credits yet, or a balance below zero: top up first",
        "3 generations already running in your organization",
      ],
    },
    {
      id: "reserved",
      target: `${kind}-submit`,
      figure: "credit-flow",
      title: "What happens to your credits",
      body: "When the job starts, the hold moves from Available to Reserved, so the job never runs short. When the clip is made you're charged for its length and the rest comes back. If it fails, all of it comes back.",
    },
    {
      id: "reserved-card",
      open: "credits-pill",
      target: "credits-card-held",
      placement: "left",
      title: "Reserved, in your credits card",
      body: "While it runs, the hold shows here under Reserved, and the pill in the top bar shows what is left in Available. The note reads: Held while a generation runs. You are charged for the audio made, and the rest comes back.",
    },
    {
      id: "running",
      target: `${kind}-result`,
      figure: "job-lifecycle",
      title: "While it's being made",
      body: `This panel shows Making your ${text.making}, the stage (Queued, Generating, Checking) and the seconds so far. ${text.timing}\n\nYou can leave the page; ${text.clip} ready. pops up when it's done.`,
    },
    {
      id: "result",
      target: `${kind}-result`,
      title: "Your clip",
      body: "When it's done, the clip shows here and starts playing. It is also saved to Audio clips.",
      bullets: [
        `${text.clip}: the title, then what it was charged`,
        "The player: play or pause, click the wave to jump",
        "Your description, so you know what made it",
        "WAV and MP3 download it; Make another goes back to Describe it",
      ],
    },
    {
      id: "charged",
      target: `${kind}-result`,
      title: "What you were charged",
      body: `Under the title, for example: ${text.charged}\n\nThe bell gets a notification too. If the balance went below zero, Generate waits until you top up.`,
    },
    {
      id: "failed",
      target: `${kind}-result`,
      title: "If it fails",
      body: `Nothing is charged. This panel says: The clip could not be made. Your credits were returned.\n\nThe bell says it too, e.g. Your ${text.clip} generation failed. Your ${text.autoCredits} credits were returned. Its link brings you back here.`,
    },
  ];
  return {
    id: kind,
    title: text.title,
    summary: text.summary,
    route,
    sections: [
      { title: "Describe it", step: "intro" },
      { title: "Length and price", step: "length-mode" },
      { title: "Save to and Generate", step: "project" },
      { title: "Credits and progress", step: "reserved" },
      { title: "Your clip", step: "result" },
    ],
    steps: on(route, steps),
  };
}

export const sfx = audioTour("sfx", {
  title: "Sound effects",
  summary:
    "Describe a sound, set its length, see what Generate holds, and get a clip.",
  intro:
    "Describe a sound and get a clip back: footsteps on gravel, a door creaking open, rain on a tin roof.",
  making: "sound effect",
  clip: "Sound effect",
  prompt:
    "Write what you hear, where it is and how it changes. Text prompts only.\n\nFor example: slow footsteps on wet gravel, coming closer, light rain in the background.",
  tips: {
    title: "Tips for a good sound",
    body: "One sound or one scene per clip works best. Be concrete about:",
    bullets: [
      "The source: what makes the sound, and what it's made of",
      "The space: a small room, a hall, outdoors",
      "The change: coming closer, fading out, speeding up",
      "The background: light rain, a busy street, silence",
    ],
  },
  promptMax: "1,000",
  slider:
    "With Set length on, drag the slider from 1 s to 40 s, one second at a time; it starts at 30 s.\n\nThe model aims for this length; the clip is charged on its real length.",
  autoHeld: "30 s",
  autoCredits: "1,100",
  margin: "5 s",
  heldLine: "15 s (10 s plus a 5 s margin)",
  holds: [
    "Auto: 30 s held = 1,100 credits",
    "Set 10 s: 15 s held = 550 credits",
    "Set 40 s: 45 s held = 1,650 credits",
    "Only the hold has to be available to start",
  ],
  timing: "A sound effect can take up to about 2 minutes.",
  charged:
    "Charged 1,650 credits. This clip came out longer than the 30 s reserved, so 550 more credits were charged.",
});

export const music = audioTour("music", {
  title: "Music",
  summary:
    "Describe a mood and genre, set the length (20 s to 3 minutes), see what Generate holds, and get a track.",
  intro:
    "Describe a mood, genre and tempo to get a backing track or a sting for your scene.",
  making: "music",
  clip: "Music",
  prompt:
    "Write the mood, genre, instruments and tempo. Text prompts only.\n\nFor example: warm lo-fi hip hop with mellow piano and soft drums, about 80 BPM, calm and hopeful.",
  tips: {
    title: "Tips for a good track",
    body: "Name what the track is for, such as a backing track under speech or a short sting. Then cover:",
    bullets: [
      "Mood: calm, tense, hopeful, playful",
      "Genre: lo-fi hip hop, orchestral, synthwave, acoustic",
      "Instruments: mellow piano, soft drums, strings",
      "Tempo: about 80 BPM, or slow, or upbeat",
    ],
  },
  promptMax: "10,000",
  slider:
    "With Set length on, drag the slider from 20 s to 3:00 (3 minutes), one second at a time; it starts at 45 s. Over a minute it shows minutes and seconds, like 1:30.\n\nThe model aims for this length; the track is charged on its real length.",
  autoHeld: "45 s",
  autoCredits: "1,650",
  margin: "10 s",
  heldLine: "1:10 (1:00 plus a 10 s margin)",
  holds: [
    "Auto: 45 s held = 1,650 credits",
    "Set 1:00: 1:10 held = 2,567 credits",
    "Set 3:00: 3:10 held = 6,967 credits",
    "Only the hold has to be available to start",
  ],
  timing:
    "Music takes longer than a sound effect: a long track can take a few minutes.",
  charged:
    "Charged 2,200 credits. This clip came out longer than the 45 s reserved, so 550 more credits were charged.",
});
