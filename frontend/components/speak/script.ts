// The Speak editor's script: speakers, blocks and model, and the pure helpers around them.
// One speaker in use -> single-voice speech; two or more -> a conversation.

import { store } from "@/lib/store";
import { getModel } from "@/lib/catalog";
import { hostedDialogue, LOCAL } from "@/lib/config";
import {
  GEMINI_TTS_MODEL,
  GEMINI_VOICES,
  dialogueTooLarge,
  officialVoice,
} from "@/lib/gemini-tts";

export type Speaker = { name: string; voice: string };
/** id only keys the block in React; it is not part of the script. */
export type Block = {
  id: number;
  speaker: string;
  text: string;
  style: string;
};
export type Script = {
  model: string | null;
  speakers: Speaker[];
  blocks: Block[];
};

export const STYLE_LIST: [string, string][] = [
  ["Warm and friendly", "s-warm"],
  ["Excited and upbeat", "s-excited"],
  ["Calm and soothing", "s-calm"],
  ["Whispered, intimate", "s-whisper"],
  ["Confident newsreader", "s-news"],
  ["Dry and sarcastic", "s-dry"],
  ["Slow and dramatic", "s-dramatic"],
];
export const STYLES = STYLE_LIST.map(([t]) => t);
export const styleIcon = (style: string) =>
  !style ? "s-none" : STYLE_LIST.find(([t]) => t === style)?.[1] || "s-custom";
const SPEAKER_COLORS = ["#E8663A", "#8A63D2", "#1F9A85", "#4C7BD9"];
const MOCK_FALLBACK_VOICES = ["kore", "puck", "charon", "aoede"];
// Local mode uses Gemini's voice names, which the backend matches case-sensitively: the same four first, then the
// rest, so every new speaker gets a voice of its own.
const geminiFallbackVoices = [
  ...new Set([
    ...MOCK_FALLBACK_VOICES.map(officialVoice),
    ...GEMINI_VOICES.map((v) => v.id),
  ]),
];
export const FALLBACK_VOICES = LOCAL
  ? geminiFallbackVoices
  : MOCK_FALLBACK_VOICES;
/** A voice for the i-th new speaker (0-based), cycling through the fallback voices. */
export const fallbackVoice = (i: number) => {
  const voices = hostedDialogue() ? geminiFallbackVoices : FALLBACK_VOICES;
  return voices[i % voices.length];
};
// Used only until the catalog has loaded; the catalog's model limits always win.
const DEFAULT_LIMITS = {
  max_chars: 20000,
  max_turns: 200,
  max_speakers: 4,
  max_style_chars: 300,
};
export type Limits = typeof DEFAULT_LIMITS & {
  max_turn_chars?: number;
  max_request_bytes?: number;
};
export const limitsFor = (model: string | null): Limits => ({
  ...DEFAULT_LIMITS,
  ...(getModel("tts", model)?.limits || {}),
});

let nextBlockId = 1;
export const newBlock = (speaker: string, text = "", style = ""): Block => ({
  id: nextBlockId++,
  speaker,
  text,
  style,
});

const DEFAULT_SPEAKERS: Speaker[] = [
  { name: "Speaker 1", voice: FALLBACK_VOICES[0] },
];
export const defaultSpeakers = () => structuredClone(DEFAULT_SPEAKERS);

/** Saved speakers and model for this user and org. Each visit starts with a clean script. */
export function loadState(): Script {
  const saved: any = store.get("speak2", null);
  const st: any = saved?.speakers?.length
    ? { model: null, speakers: defaultSpeakers(), ...saved }
    : { model: null, speakers: defaultSpeakers() };
  // Scripts saved before local mode used Gemini's casing have "kore": keep them working.
  const speakers: Speaker[] =
    LOCAL || hostedDialogue()
      ? st.speakers.map((sp: Speaker) => ({
          ...sp,
          voice: officialVoice(sp.voice),
        }))
      : st.speakers;
  return {
    model: st.model ?? null,
    speakers,
    blocks: [newBlock(st.blocks?.[0]?.speaker || st.speakers[0].name)],
  };
}

export const toSaved = (s: Script) => ({
  model: s.model,
  speakers: s.speakers,
  blocks: s.blocks.map((b) => ({
    speaker: b.speaker,
    text: b.text,
    style: b.style,
  })),
});

export const speakerIndex = (s: Script, name: string | undefined) =>
  Math.max(
    0,
    s.speakers.findIndex((sp) => sp.name === name),
  );
export const speakerOf = (s: Script, name: string) =>
  s.speakers.find((sp) => sp.name === name) || s.speakers[0];
export const colorOf = (s: Script, name: string) =>
  SPEAKER_COLORS[speakerIndex(s, name) % SPEAKER_COLORS.length];

/** What renderBlocks did to the script: drop speakers no block uses, and point every block at a real speaker. */
export function tidy(s: Script): Script {
  const used = new Set(s.blocks.map((b) => b.speaker));
  const kept = s.speakers.filter((sp) => used.has(sp.name));
  const next = { ...s, speakers: kept.length ? kept : s.speakers };
  next.blocks = s.blocks.map((b) => {
    const name = speakerOf(next, b.speaker).name;
    return name === b.speaker ? b : { ...b, speaker: name };
  });
  return next;
}

export const scriptChars = (s: Script) =>
  s.blocks.reduce((n, b) => n + b.text.length, 0);

export function estimateInput(s: Script, model: string | null) {
  const blocks = s.blocks.filter((b) => b.text.trim());
  if (!blocks.length || !model) return null;
  const used = s.speakers.filter((sp) =>
    blocks.some((b) => b.speaker === sp.name),
  );
  return {
    // Local mode sends Gemini 3.8 Flash TTS scripts, one voice or a dialogue, as the backend's v2 request.
    ...((LOCAL || hostedDialogue()) && model === GEMINI_TTS_MODEL
      ? { schema_version: 2 }
      : {}),
    service: "tts",
    model,
    input: {
      speakers: used.map((sp) => ({ name: sp.name, voice_id: sp.voice })),
      turns: blocks.map((b) => ({
        speaker: b.speaker,
        text: b.text,
        style: b.style || "",
      })),
    },
  };
}

/** Why the script cannot be sent as it is, or null. `request` is estimateInput's answer for the script. */
export function scriptProblem(
  s: Script,
  limits: Limits,
  request: ReturnType<typeof estimateInput>,
): string | null {
  const chars = scriptChars(s);
  if (chars > limits.max_chars)
    return `${chars.toLocaleString()} / ${limits.max_chars.toLocaleString()} characters. Shorten the script.`;
  const perTurn = limits.max_turn_chars;
  const long = perTurn
    ? s.blocks.findIndex((b) => b.text.length > perTurn)
    : -1;
  if (perTurn && long >= 0)
    return `Block ${long + 1} is longer than ${perTurn.toLocaleString()} characters. Split it into two blocks.`;
  if (limits.max_request_bytes && request?.schema_version === 2) {
    try {
      if (dialogueTooLarge(request, limits.max_request_bytes))
        return "The script is too long to send in one request. Shorten it.";
    } catch {
      // A speaker without a voice: the estimate request reports it.
    }
  }
  return null;
}

export const fmtLength = (ms: number) =>
  ms < 60000
    ? `${Math.max(1, Math.round(ms / 1000))} s`
    : `${Math.round(ms / 60000)} min`;

/** Whole seconds since an ISO time, for the Generate button's timer. */
export const secondsSince = (iso: string) =>
  Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));

/** While the tag menu is open from typing "<", the text after "<" filters it. */
export function typedQuery(text: string, caret: number | null) {
  const off = caret ?? text.length;
  const lt = text.lastIndexOf("<", off - 1);
  if (lt < 0) return null;
  const q = text.slice(lt + 1, off);
  return /[>\n<]/.test(q) || q.length > 30 ? null : q.toLowerCase();
}

/** "Name: text" lines -> blocks. Lines without a name continue the previous turn. */
export function parseScript(raw: string, firstSpeaker: string) {
  const blocks: Block[] = [];
  const names: string[] = [];
  for (const rawLine of raw.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const m = line.match(/^([^:]{1,40}):\s*(.+)$/);
    if (m) {
      const name = m[1].trim();
      if (!names.includes(name)) names.push(name);
      blocks.push(newBlock(name, m[2].trim()));
    } else if (blocks.length) {
      blocks[blocks.length - 1].text += ` ${line}`;
    } else {
      blocks.push(newBlock(firstSpeaker, line));
      if (!names.includes(firstSpeaker)) names.push(firstSpeaker);
    }
  }
  return { blocks, names };
}

// Typing goes in as plain text; tags are rendered as tokens. Older browsers fall back to rich editing.
let editMode: "plaintext-only" | "true" | null = null;
export function getEditMode() {
  if (!editMode) {
    try {
      const d = document.createElement("div");
      d.contentEditable = "plaintext-only";
      editMode =
        d.contentEditable === "plaintext-only" ? "plaintext-only" : "true";
    } catch {
      editMode = "true";
    }
  }
  return editMode;
}
