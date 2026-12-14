// Small illustrations drawn in a tour step card (TourStep.figure in lib/tour.ts), between the title and the body.
// Each is one role="img" with the whole flow in words (figureLabel); everything inside is aria-hidden. The two
// diagrams are inline SVG on a fixed viewBox, so they scale with the card (360px, or the phone sheet); the button
// is plain HTML with the app's own button classes. Motion is CSS (app/tour.css) on a ~5 s loop; with reduced
// motion the drawings are still and complete.

import {
  CREDIT_FLOW_EXAMPLE,
  GENERATE_BUTTON_EXAMPLE,
  JOB_FAILED_LABEL,
  JOB_LIFECYCLE_STEPS,
  figureLabel,
} from "@/lib/tour";
import { Icon } from "@/components/ui";

export default function TourFigure({
  name,
  id,
}: {
  name: string | null | undefined;
  id?: string;
}) {
  const label = figureLabel(name);
  if (!label) return null;
  const Drawing =
    name === "credit-flow"
      ? CreditFlow
      : name === "job-lifecycle"
        ? JobLifecycle
        : GenerateButton;
  return (
    <div
      className={`tour-fig tour-fig--${name}`}
      role="img"
      aria-label={label}
      id={id}
    >
      <Drawing />
    </div>
  );
}

/** Arrowhead used by the diagrams' lines; each figure gets its own id so two on a page never clash. */
function Arrowhead({ id, className }: { id: string; className: string }) {
  return (
    <marker
      id={id}
      viewBox="0 0 8 8"
      refX="7"
      refY="4"
      markerWidth="7"
      markerHeight="7"
      markerUnits="userSpaceOnUse"
      orient="auto-start-reverse"
    >
      <path d="M1 1 7 4 1 7Z" className={className} />
    </marker>
  );
}

/** Available → (Generate) → Reserved → (Done) → Charged, the rest Returned to Available; Failed returns it all. */
function CreditFlow() {
  const c = CREDIT_FLOW_EXAMPLE;
  // Three boxes across a 320-wide view: 70 wide, 51 apart.
  const box = (x: number, cls: string, title: string, value: number) => (
    <g className={`tf-box ${cls}`}>
      <rect x={x} y="2" width="70" height="46" rx="10" />
      <text x={x + 35} y="19" className="tf-box-label">
        {title}
      </text>
      <text x={x + 35} y="40" className="tf-box-num">
        {value}
      </text>
    </g>
  );
  const token = (cls: string, value: number) => (
    <g className={`tf-token ${cls}`}>
      <circle r="8" />
      <text y="3.4">{value}</text>
    </g>
  );
  return (
    <svg
      viewBox="0 0 320 104"
      className="tf-svg"
      aria-hidden="true"
      focusable="false"
    >
      <defs>
        <Arrowhead id="tf-cf-arrow" className="tf-head" />
        <Arrowhead id="tf-cf-arrow-ok" className="tf-head-ok" />
      </defs>

      {box(4, "tf-avail", "Available", c.available)}
      {box(125, "tf-res", "Reserved", c.reserved)}
      {box(246, "tf-chg", "Charged", c.charged)}

      <path d="M78 27H123" className="tf-line" markerEnd="url(#tf-cf-arrow)" />
      <text x="99.5" y="20" className="tf-step">
        Generate
      </text>
      <path d="M199 27H244" className="tf-line" markerEnd="url(#tf-cf-arrow)" />
      <text x="220.5" y="20" className="tf-step">
        Done
      </text>

      {/* The rest of the hold goes back to Available. */}
      <path
        d="M145 50V70H39V51"
        className="tf-line tf-line-ok"
        markerEnd="url(#tf-cf-arrow-ok)"
      />
      <g className="tf-ret">
        <rect x="56" y="62" width="72" height="16" rx="8" />
        <text x="92" y="73.4">
          +{c.returned} Returned
        </text>
      </g>

      {/* A failed job returns everything. */}
      <path d="M175 50V80" className="tf-line tf-line-fail" />
      <g className="tf-fail">
        <rect x="160" y="80" width="156" height="20" rx="10" />
        <use href="#i-alert" x="168" y="84" width="12" height="12" />
        <text x="184" y="93.6">
          <tspan className="tf-fail-word">Failed?</tspan> All {c.reserved}{" "}
          Returned
        </text>
      </g>

      <text x="4" y="96" className="tf-caption">
        Example
      </text>

      {/* Moving credits: 6 held on Generate, then 4 charged and 2 returned. */}
      {token("tf-tok-hold", c.reserved)}
      {token("tf-tok-charge", c.charged)}
      {token("tf-tok-return", c.returned)}
    </svg>
  );
}

/** Queued → Generating → Checking → Done, with Failed (credits returned) branching off the way. */
function JobLifecycle() {
  const xs = [34, 118, 202, 286];
  const tones = ["tf-s-q", "tf-s-gen", "tf-s-chk", "tf-s-done"];
  return (
    <svg
      viewBox="0 0 320 90"
      className="tf-svg"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M34 20H286" className="tf-track" />
      <path d="M34 20H286" className="tf-progress" />
      <path d="M160 20V62" className="tf-line tf-line-fail" />

      {/* The highlight that walks along the statuses. */}
      <circle cx="34" cy="20" r="17" className="tf-ring" />

      {JOB_LIFECYCLE_STEPS.map((label, i) => (
        <g key={label} className={`tf-node ${tones[i]}`}>
          <circle cx={xs[i]} cy="20" r="12" />
          <text x={xs[i]} y="48" className="tf-node-label">
            {label}
          </text>
        </g>
      ))}
      {/* Queued: a clock. */}
      <g className="tf-glyph tf-s-q">
        <circle cx="34" cy="20" r="5" />
        <path d="M34 17.2V20l1.9 1.3" />
      </g>
      {/* Generating: the app's spinner. */}
      <g className="tf-glyph tf-s-gen">
        <path d="M118 14.5a5.5 5.5 0 1 1-5.5 5.5" className="tf-spin" />
      </g>
      {/* Checking: a magnifier. */}
      <g className="tf-glyph tf-s-chk">
        <circle cx="201" cy="19" r="3.6" />
        <path d="m203.7 21.7 2.6 2.6" />
      </g>
      <use
        href="#i-check"
        x="279"
        y="13"
        width="14"
        height="14"
        className="tf-glyph tf-s-done"
      />

      <g className="tf-fail">
        <rect x="120" y="62" width="174" height="22" rx="11" />
        <use href="#i-alert" x="130" y="67" width="12" height="12" />
        <text x="147" y="77">
          <tspan className="tf-fail-word">{JOB_FAILED_LABEL}</tspan> · credits
          returned
        </text>
      </g>
    </svg>
  );
}

/** The Generate button as the Speak page draws it, with numbered callouts, and its busy state. */
function GenerateButton() {
  const g = GENERATE_BUTTON_EXAMPLE;
  const cost = (
    <span className="cost-tag">
      <Icon name="coin" />
      <span>{g.credits}</span>
    </span>
  );
  return (
    <div className="tf-gen" aria-hidden="true">
      <span className="tf-btn-wrap">
        <span className="btn btn-primary tf-btn">
          <span className="btn-text">{g.label}</span>
          {cost}
        </span>
        <span className="tf-mark tf-mark-label">1</span>
        <span className="tf-mark tf-mark-cost">2</span>
      </span>
      <ol className="tf-gen-key">
        <li>
          <span className="tf-mark">1</span>
          <span>
            <b>Label</b> shows the action or job status
          </span>
        </li>
        <li>
          <span className="tf-mark">2</span>
          <span>
            <b>Coin badge</b> shows estimated credits
          </span>
        </li>
      </ol>
      <div className="tf-gen-busy">
        <span className="btn btn-primary tf-btn tf-btn-busy">
          <span className="spinner tf-spinner"></span>
          <span className="btn-text">Generating… {g.seconds} s</span>
          {cost}
        </span>
        <span className="tf-gen-note">
          <b>Running</b> with credits held
        </span>
      </div>
    </div>
  );
}
