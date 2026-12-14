"use client";

// A block's text: a contenteditable field with expression tokens (lib/tokens.ts). React renders the element only;
// its contents are managed here through the DOM, so typing never fights React.

import {
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  type KeyboardEvent,
  type Ref,
} from "react";
import {
  getCaret,
  hasRawTags,
  renderField,
  serialize,
  setCaret,
} from "@/lib/tokens";
import { getEditMode } from "./script";

export type FieldHandle = {
  /** The last caret position inside the field, as an offset into its text. */
  caret: () => number | null;
  /** Replace the text, focus the field and put the caret at `caret`. */
  setText: (text: string, caret: number) => void;
  focus: () => void;
};

export default function SpeechField({
  ref,
  text,
  index,
  onInput,
  onKeyDown,
}: {
  ref?: Ref<FieldHandle>;
  text: string;
  index: number;
  /** After each edit, with the new text, the caret and whether a "<" was just typed. */
  onInput: (value: string, caret: number | null, typedLt: boolean) => void;
  onKeyDown: (e: KeyboardEvent<HTMLDivElement>) => void;
}) {
  const el = useRef<HTMLDivElement>(null);
  const shown = useRef<string | null>(null); // the text the field holds
  const caret = useRef<number | null>(null);

  const remember = () => {
    const c = el.current && getCaret(el.current);
    if (c != null) caret.current = c;
  };

  useImperativeHandle(ref, () => ({
    caret: () => caret.current,
    setText: (value, at) => {
      const field = el.current;
      if (!field) return;
      shown.current = value;
      renderField(field, value);
      field.focus();
      caret.current = at;
      setCaret(field, at);
    },
    focus: () => el.current?.focus(),
  }));

  // Render the text when it changes from outside the field (import, reuse, a new org).
  useLayoutEffect(() => {
    const field = el.current;
    if (!field) return;
    if (field.contentEditable !== getEditMode())
      field.contentEditable = getEditMode();
    if (shown.current === text) return;
    shown.current = text;
    renderField(field, text);
  }, [text]);

  return (
    <div
      ref={el}
      className="block-text"
      data-tour="speak-text"
      role="textbox"
      aria-multiline="true"
      aria-label={`Block ${index + 1} text`}
      spellCheck="true"
      data-placeholder={
        index === 0
          ? "Start typing. Type < to add an expression like laugh or a pause."
          : "What is said next?"
      }
      onKeyUp={remember}
      onMouseUp={remember}
      onFocus={() => requestAnimationFrame(remember)}
      onKeyDown={(e) => {
        onKeyDown(e);
        if (e.defaultPrevented) return;
        // Rich-editing fallback: keep Enter as a plain line break instead of a new <div>.
        if (
          getEditMode() === "true" &&
          e.key === "Enter" &&
          !e.ctrlKey &&
          !e.metaKey
        ) {
          e.preventDefault();
          document.execCommand("insertLineBreak");
        }
      }}
      onInput={(e) => {
        const field = e.currentTarget;
        const value = serialize(field);
        if (hasRawTags(field)) {
          const c = getCaret(field);
          renderField(field, value);
          if (c !== null) setCaret(field, c);
        }
        shown.current = value;
        field.classList.toggle("is-empty", !value);
        remember();
        const native = e.nativeEvent as InputEvent;
        onInput(
          value,
          caret.current,
          native.inputType === "insertText" && native.data === "<",
        );
      }}
      onPaste={(e) => {
        if (getEditMode() !== "true") return;
        e.preventDefault();
        document.execCommand(
          "insertText",
          false,
          e.clipboardData.getData("text/plain"),
        );
      }}
    />
  );
}
