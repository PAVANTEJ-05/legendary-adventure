"use client";

// One speech block: speaker, style and expression chips with their dropdown menus, and the text field.
// The page keeps which menu is open (one at a time); this draws it under the block head.

import {
  useRef,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
} from "react";
import { canUseVoiceLibrary, hostedDialogue, SUPPORTS } from "@/lib/config";
import { TAGS } from "@/lib/tokens";
import { voiceName } from "@/lib/voices";
import VoiceAvatar from "@/components/VoiceAvatar";
import { Icon, cx, fade } from "@/components/ui";
import SpeechField, { type FieldHandle } from "./SpeechField";
import {
  STYLES,
  STYLE_LIST,
  styleIcon,
  type Block,
  type Speaker,
} from "./script";

export type MenuKind = "speaker" | "style" | "tags";

export type OpenMenu = {
  blockId: number;
  kind: MenuKind;
  button: HTMLElement;
  left: number;
  focus: boolean;
  /** Opened by typing "<": the text typed after it filters the items. */
  typeahead: boolean;
  replaceLt: boolean;
  query: string | null;
};

export type BlockActions = {
  toggleMenu: (
    block: Block,
    kind: MenuKind,
    button: HTMLElement,
    opts?: { focus?: boolean; typeahead?: boolean },
  ) => void;
  closeMenu: () => void;
  setSpeaker: (block: Block, name: string) => void;
  changeVoice: (speaker: Speaker) => void;
  addSpeakerFor: (block: Block) => void;
  setStyle: (block: Block, style: string) => void;
  insertTag: (block: Block, tag: string, replaceLt: boolean) => void;
  removeBlock: (block: Block) => void;
  onFieldInput: (
    block: Block,
    value: string,
    caret: number | null,
    typedLt: boolean,
    exprBtn: HTMLElement,
  ) => void;
  onFieldKeyDown: (e: KeyboardEvent<HTMLDivElement>) => void;
  registerField: (id: number, handle: FieldHandle | null) => void;
};

function MenuItem({
  label,
  onClick,
  checked = false,
  lead = null,
  ico = null,
  hidden,
  active,
}: {
  label: string;
  onClick: () => void;
  checked?: boolean;
  lead?: ReactNode;
  ico?: string | null;
  hidden?: boolean;
  active?: boolean;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      className={cx("menu-item", active && "is-active")}
      onClick={onClick}
      hidden={hidden}
    >
      {lead}
      {ico ? <Icon name={ico} className="mi-icon" /> : null}
      <span className="mi-label">{label}</span>
      {checked ? <Icon name="check" className="mi-check" /> : null}
    </button>
  );
}

export default function SpeechBlock({
  block,
  index,
  multi,
  speaker: sp,
  speakers,
  color,
  limits,
  menu,
  popRef,
  actions: a,
}: {
  block: Block;
  index: number;
  multi: boolean;
  speaker: Speaker;
  speakers: Speaker[];
  color: string;
  limits: { max_speakers: number; max_style_chars: number };
  /** The open menu, when it belongs to this block. */
  menu: OpenMenu | null;
  popRef: Ref<HTMLDivElement>;
  actions: BlockActions;
}) {
  const exprBtn = useRef<HTMLButtonElement>(null);
  const dialoguePreview = hostedDialogue();
  const noLibrary = !canUseVoiceLibrary();
  const isOpen = (kind: MenuKind) => menu?.kind === kind;

  function menuItems() {
    if (!menu) return null;
    if (menu.kind === "speaker") {
      return [
        ...speakers.map((x) => (
          <MenuItem
            key={`sp-${x.name}`}
            label={`${x.name} · ${voiceName(x.voice)}`}
            onClick={() => a.setSpeaker(block, x.name)}
            checked={x.name === sp.name}
            lead={<VoiceAvatar id={x.voice} size="xs" />}
          />
        )),
        <div key="sep" className="menu-sep" />,
        <MenuItem
          key="change"
          label={`Change voice of ${sp.name}…`}
          onClick={() => {
            a.closeMenu();
            a.changeVoice(sp);
          }}
          ico="refresh"
        />,
        (SUPPORTS.dialogue || dialoguePreview) &&
        speakers.length < limits.max_speakers ? (
          <MenuItem
            key="new"
            label="New speaker…"
            onClick={() => {
              a.closeMenu();
              a.addSpeakerFor(block);
            }}
            ico="plus"
          />
        ) : null,
      ];
    }
    if (menu.kind === "style") {
      return [
        <MenuItem
          key="none"
          label="No style"
          onClick={() => a.setStyle(block, "")}
          checked={!block.style}
          ico="s-none"
        />,
        ...STYLE_LIST.map(([t, ico]) => (
          <MenuItem
            key={t}
            label={t}
            onClick={() => a.setStyle(block, t)}
            checked={block.style === t}
            ico={ico}
          />
        )),
        <div key="sep" className="menu-sep" />,
        <div key="custom" className="menu-custom">
          <input
            className="input"
            maxLength={limits.max_style_chars}
            placeholder="Or describe it…"
            defaultValue={STYLES.includes(block.style) ? "" : block.style}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                a.setStyle(block, e.currentTarget.value.trim());
              }
            }}
          />
        </div>,
      ];
    }
    // Expression tags. While filtering, the first match is the one Enter or Tab picks.
    const q = menu.query;
    let shown = 0;
    return TAGS.map(([t, ico]) => {
      const match = q === null || t.toLowerCase().includes(q);
      const active = q !== null && match && !shown;
      if (match) shown++;
      return (
        <MenuItem
          key={t}
          label={t}
          onClick={() => {
            a.closeMenu();
            a.insertTag(block, t, menu.replaceLt);
          }}
          ico={ico}
          hidden={!match}
          active={active}
        />
      );
    });
  }

  return (
    <div className="block" style={{ "--speaker": color } as CSSProperties}>
      <div className="block-head">
        <button
          type="button"
          className={cx("block-chip speaker-chip", noLibrary && "unavailable")}
          aria-haspopup="menu"
          aria-expanded={isOpen("speaker")}
          title="Speaker and voice"
          data-tour="speak-voice"
          disabled={noLibrary}
          {...fade(noLibrary)}
          onClick={(e) => a.toggleMenu(block, "speaker", e.currentTarget)}
        >
          <VoiceAvatar id={sp.voice} size="xs" />
          <span className="chip-label">{`${sp.name} · ${voiceName(sp.voice)}`}</span>
          <Icon name="chevron" className="chev" />
        </button>
        <button
          type="button"
          className={cx("block-chip", block.style && "has-value")}
          aria-haspopup="menu"
          aria-expanded={isOpen("style")}
          data-tour="speak-style"
          title={
            block.style ? `Style: ${block.style}` : "How this block is read"
          }
          onClick={(e) => a.toggleMenu(block, "style", e.currentTarget)}
        >
          <Icon name={styleIcon(block.style)} className="chip-icon" />
          <span className="chip-label">{block.style || "Style"}</span>
          <Icon name="chevron" className="chev" />
        </button>
        <button
          ref={exprBtn}
          type="button"
          className="block-chip"
          aria-haspopup="menu"
          aria-expanded={isOpen("tags")}
          title="Insert a sound or pause"
          data-tour="speak-tokens"
          onClick={(e) => a.toggleMenu(block, "tags", e.currentTarget)}
        >
          <span className="mono dim">{"< >"}</span>
          <span className="chip-label">+ Expression</span>
        </button>
        {multi ? (
          <button
            type="button"
            className="btn btn-icon btn-quiet btn-sm block-remove"
            aria-label={`Remove block ${index + 1}`}
            title="Remove block"
            onClick={() => a.removeBlock(block)}
          >
            <Icon name="x" />
          </button>
        ) : null}
        {menu ? (
          <div
            ref={popRef}
            className={cx(
              "block-menu",
              menu.kind === "style" ? "styles" : menu.kind === "tags" && "tags",
            )}
            role="menu"
            data-tour={`speak-menu-${menu.kind}`}
            style={{ left: `${menu.left}px` }}
          >
            {menuItems()}
          </div>
        ) : null}
      </div>
      <SpeechField
        ref={(h) => {
          a.registerField(block.id, h);
          return () => a.registerField(block.id, null);
        }}
        text={block.text}
        index={index}
        onInput={(value, caret, typedLt) =>
          a.onFieldInput(block, value, caret, typedLt, exprBtn.current!)
        }
        onKeyDown={a.onFieldKeyDown}
      />
    </div>
  );
}
