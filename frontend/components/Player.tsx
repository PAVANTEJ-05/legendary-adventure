"use client";

// Waveform audio player. Draws the real waveform of the clip; click or drag to seek.
// A clip (assetId) is fetched when play is pressed, or straight away with autoplay.
// A sample (src) is fetched when its waveform scrolls into view (md/lg) or on the first click (mini).
// The audio element, canvas drawing and pointer/keyboard seeking are imperative, as in the original.

import { useEffect, useRef, useState } from "react";
import { fmtClock } from "@/lib/format";
import { errorToast, toast } from "@/lib/toast";
import {
  loadAudio,
  claimPlayback,
  releasePlayback,
  type Loaded,
  type PlayerHandle,
} from "@/lib/player";
import { Icon } from "./ui";

type ButtonState = "paused" | "playing" | "loading";

export default function Player({
  assetId = null,
  src = null,
  voiceSample = null,
  size = "md",
  autoplay = false,
  label = "audio",
}: {
  assetId?: string | null;
  src?: string | null;
  /** A designed voice's server id: its sample is fetched from a fresh signed URL. */
  voiceSample?: string | null;
  size?: "md" | "lg" | "mini";
  autoplay?: boolean;
  label?: string;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const timeRef = useRef<HTMLSpanElement>(null);
  const [state, setState] = useState<ButtonState>("paused");
  // Only the first value counts: a later autoplay=false must not rebuild the player.
  const autoplayRef = useRef(autoplay);

  useEffect(() => {
    const root = rootRef.current!;
    const btn = btnRef.current!;
    const canvas = canvasRef.current!;
    const time = timeRef.current!;
    const audio = new Audio();
    audio.preload = "none";
    let data: Loaded | null = null;
    let loading: Promise<Loaded> | null = null;
    let raf = 0;
    let hoverX: number | null = null;
    let disposed = false;
    // A new clip in the same player (assetId or src changed): start from a clean slate.
    time.textContent = "0:00";
    canvas.setAttribute("aria-valuemax", "0");
    canvas.setAttribute("aria-valuenow", "0");
    canvas.removeAttribute("aria-valuetext");

    const setButton = (s: ButtonState) => {
      if (!disposed) setState(s);
    };

    async function ensure() {
      if (data) return data;
      if (!loading) {
        loading = loadAudio({ assetId, src, voiceSample })
          .then((d) => {
            data = d;
            if (!disposed) {
              audio.src = d.blobUrl;
              draw();
              updateTime();
            }
            return d;
          })
          .catch((err) => {
            loading = null;
            throw err;
          });
      }
      return loading;
    }

    async function play(userRequested = false) {
      try {
        if (!data) {
          setButton("loading");
          await ensure();
        }
        if (disposed) return;
        claimPlayback(handle);
        await audio.play();
      } catch (err: any) {
        if (disposed) return;
        setButton("paused");
        if (err?.name === "NotAllowedError") {
          if (userRequested) toast("Audio is ready. Tap Play again.");
        } else {
          errorToast(err, "Could not play this audio.");
        }
      }
    }
    function pause() {
      audio.pause();
    }
    function toggle() {
      if (audio.paused) play(true);
      else pause();
    }
    const handle: PlayerHandle = { pause };

    function duration() {
      return audio.duration && Number.isFinite(audio.duration)
        ? audio.duration
        : data?.duration || 0;
    }

    function updateTime() {
      const d = duration();
      time.textContent = `${fmtClock(audio.currentTime)} / ${fmtClock(d)}`;
      canvas.setAttribute("aria-valuemax", String(Math.round(d)));
      canvas.setAttribute(
        "aria-valuenow",
        String(Math.round(audio.currentTime)),
      );
      canvas.setAttribute(
        "aria-valuetext",
        `${fmtClock(audio.currentTime)} of ${fmtClock(d)}`,
      );
    }

    function draw() {
      if (size === "mini" || disposed) return;
      const rect = canvas.getBoundingClientRect();
      if (!rect.width) return;
      const dpr = window.devicePixelRatio || 1;
      canvas.width = Math.round(rect.width * dpr);
      canvas.height = Math.round(rect.height * dpr);
      const g = canvas.getContext("2d");
      if (!g) return;
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.clearRect(0, 0, rect.width, rect.height);
      const barW = size === "lg" ? 3 : 2;
      const gap = size === "lg" ? 2 : 1.5;
      const count = Math.max(8, Math.floor(rect.width / (barW + gap)));
      const mid = rect.height / 2;
      const d = duration();
      const progress = d ? audio.currentTime / d : 0;
      const hover = hoverX != null ? hoverX / rect.width : null;
      for (let i = 0; i < count; i++) {
        const t = i / count;
        let amp;
        if (data?.peaks) {
          const p = data.peaks;
          amp = p[Math.min(p.length - 1, Math.floor(t * p.length))];
        } else {
          amp = 0.12 + 0.08 * Math.sin(i * 0.9); // placeholder ripple before decode
        }
        const h = Math.max(2, amp * (rect.height - 4));
        if (t < progress) g.fillStyle = "#E8663A";
        else if (hover != null && t < hover) g.fillStyle = "#F6BFA8";
        else g.fillStyle = data?.peaks ? "#BFC6D1" : "#DDE1E7";
        const x = i * (barW + gap);
        g.beginPath();
        if (g.roundRect) g.roundRect(x, mid - h / 2, barW, h, barW / 2);
        else g.rect(x, mid - h / 2, barW, h);
        g.fill();
      }
    }

    function loop() {
      updateTime();
      draw();
      raf = requestAnimationFrame(loop);
    }

    const onPlay = () => {
      setButton("playing");
      cancelAnimationFrame(raf);
      loop();
    };
    const onPause = () => {
      setButton("paused");
      cancelAnimationFrame(raf);
      if (disposed) return;
      updateTime();
      draw();
    };
    const onEnded = () => {
      audio.currentTime = 0;
      updateTime();
      draw();
    };
    const onMeta = () => {
      updateTime();
      draw();
    };
    audio.addEventListener("play", onPlay);
    audio.addEventListener("pause", onPause);
    audio.addEventListener("ended", onEnded);
    audio.addEventListener("loadedmetadata", onMeta);

    const onBtnClick = (e: MouseEvent) => {
      e.stopPropagation();
      toggle();
    };
    btn.addEventListener("click", onBtnClick);

    async function seekTo(fraction: number) {
      await ensure();
      if (disposed) return;
      const d = duration();
      if (!d) return;
      audio.currentTime = Math.max(0, Math.min(d, fraction * d));
      updateTime();
      draw();
    }
    const swallow = () => {
      /* surfaced on play */
    };
    let dragging = false;
    const onDown = (e: PointerEvent) => {
      dragging = true;
      canvas.setPointerCapture(e.pointerId);
      seekTo(e.offsetX / canvas.clientWidth).catch(swallow);
    };
    const onMove = (e: PointerEvent) => {
      hoverX = e.offsetX;
      if (dragging) seekTo(e.offsetX / canvas.clientWidth).catch(swallow);
      else draw();
    };
    const onUp = () => {
      dragging = false;
    };
    const onLeave = () => {
      hoverX = null;
      draw();
    };
    const onKey = (e: KeyboardEvent) => {
      const d = duration();
      if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
        e.preventDefault();
        ensure()
          .then(() => {
            if (disposed) return;
            audio.currentTime = Math.max(
              0,
              Math.min(
                d || duration(),
                audio.currentTime + (e.key === "ArrowRight" ? 2 : -2),
              ),
            );
            updateTime();
            draw();
          })
          .catch(swallow);
      } else if (e.key === " " || e.key === "Enter") {
        e.preventDefault();
        toggle();
      } else if (e.key === "Home") {
        e.preventDefault();
        audio.currentTime = 0;
        updateTime();
        draw();
      }
    };
    canvas.addEventListener("pointerdown", onDown);
    canvas.addEventListener("pointermove", onMove);
    canvas.addEventListener("pointerup", onUp);
    canvas.addEventListener("pointerleave", onLeave);
    canvas.addEventListener("keydown", onKey);

    let ro: ResizeObserver | null = null;
    let io: IntersectionObserver | null = null;
    if (size !== "mini") {
      ro = new ResizeObserver(() => draw());
      ro.observe(canvas);
    }
    if (size !== "mini" && !assetId) {
      io = new IntersectionObserver(
        (entries) => {
          if (entries.some((en) => en.isIntersecting)) {
            io?.disconnect();
            ensure().catch(swallow);
          }
        },
        { rootMargin: "200px" },
      );
      io.observe(root);
    }

    const firstRaf = requestAnimationFrame(draw);
    if (autoplayRef.current) play();

    return () => {
      audio.pause();
      disposed = true;
      cancelAnimationFrame(raf);
      cancelAnimationFrame(firstRaf);
      ro?.disconnect();
      io?.disconnect();
      releasePlayback(handle);
      audio.removeEventListener("play", onPlay);
      audio.removeEventListener("pause", onPause);
      audio.removeEventListener("ended", onEnded);
      audio.removeEventListener("loadedmetadata", onMeta);
      btn.removeEventListener("click", onBtnClick);
      canvas.removeEventListener("pointerdown", onDown);
      canvas.removeEventListener("pointermove", onMove);
      canvas.removeEventListener("pointerup", onUp);
      canvas.removeEventListener("pointerleave", onLeave);
      canvas.removeEventListener("keydown", onKey);
      audio.removeAttribute("src");
      audio.load();
      setState("paused");
    };
  }, [assetId, src, voiceSample, size]);

  return (
    <div ref={rootRef} className={`player ${size}`}>
      <button
        ref={btnRef}
        type="button"
        className="play"
        data-tour="player-play"
        aria-label={`${state === "playing" ? "Pause" : "Play"} ${label}`}
      >
        {state === "loading" ? (
          <span className="spinner" />
        ) : (
          <Icon name={state === "playing" ? "pause" : "play"} />
        )}
      </button>
      <canvas
        ref={canvasRef}
        className="wave"
        data-tour="player-wave"
        tabIndex={size === "mini" ? undefined : 0}
        role="slider"
        aria-label={`Seek ${label}`}
        aria-valuemin={0}
        aria-valuemax={0}
        aria-valuenow={0}
      />
      <span ref={timeRef} className="time" data-tour="player-time">
        0:00
      </span>
    </div>
  );
}
