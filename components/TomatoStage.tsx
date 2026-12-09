"use client";

import Link from "next/link";
import { memo, useCallback, useEffect, useRef, useState } from "react";
import Tomato from "./Tomato";
import Splat from "./Splat";
import ReportButton from "./ReportButton";
import { renderSplattedImage } from "@/lib/save-image";
import { drawSplat } from "@/lib/splat-shape";
import { playSplat, playWhoosh, unlockAudio } from "@/lib/sound";

type Flight = {
  id: number;
  x0: number; y0: number; // start (px, viewport)
  cx: number; cy: number; // bezier control
  x1: number; y1: number; // target
  size0: number; size1: number;
  rot: number; spin: number;
  splatSize: number;
  seed: number;
};

type SplatData = {
  id: number;
  fx: number; fy: number; // fraction of viewport
  rel: number;            // size relative to min(vw, vh)
  seed: number;
  rot: number;
};

const FLIGHT_MS = 650;
// only the newest splats stay live DOM (for their pop/drip animation); older ones are baked into one canvas
const LIVE = 12;

function bake(c: HTMLCanvasElement, s: SplatData) {
  const ctx = c.getContext("2d");
  if (!ctx) return;
  const k = c.width / c.clientWidth; // canvas px per CSS px, from the real layout box
  const w = window.innerWidth;
  const h = window.innerHeight;
  // same CSS-px math as the live <Splat>, so a baked splat lands exactly where the DOM one was
  drawSplat(ctx, s.seed, s.rot, s.fx * w * k, s.fy * h * k, s.rel * Math.min(w, h) * k);
}

function rand(a: number, b: number) {
  return a + Math.random() * (b - a);
}

const FlyingTomato = memo(function FlyingTomato({ f, onLand }: { f: Flight; onLand: (f: Flight) => void }) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;

    const STEPS = 18;
    const frames: Keyframe[] = [];
    for (let i = 0; i <= STEPS; i++) {
      const u = i / STEPS;
      const t = 1 - (1 - u) * (1 - u); // ease-out: fast leaving the hand, slows with distance
      const mt = 1 - t;
      const x = mt * mt * f.x0 + 2 * mt * t * f.cx + t * t * f.x1;
      const y = mt * mt * f.y0 + 2 * mt * t * f.cy + t * t * f.y1;
      const s = (f.size0 + (f.size1 - f.size0) * Math.pow(t, 0.7)) / f.size0;
      const r = f.rot + f.spin * t;
      frames.push({
        offset: u,
        transform: `translate(${x - f.size0 / 2}px, ${y - f.size0 / 2}px) rotate(${r}deg) scale(${s})`,
      });
    }

    const anim = el.animate(frames, { duration: FLIGHT_MS, easing: "linear", fill: "forwards" });
    anim.onfinish = () => onLand(f);
    return () => anim.cancel();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [f]);

  return (
    <div
      ref={ref}
      className="flying"
      style={{
        width: f.size0,
        height: f.size0,
        transform: `translate(${f.x0 - f.size0 / 2}px, ${f.y0 - f.size0 / 2}px) scale(1)`,
      }}
    >
      <Tomato style={{ width: "100%", height: "100%" }} />
    </div>
  );
});

export default function TomatoStage({ src, name, id }: { src: string; name?: string; id?: string }) {
  const [flights, setFlights] = useState<Flight[]>([]);
  const allRef = useRef<SplatData[]>([]); // every splat ever landed (tiny records), for resize + save
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [, setCount] = useState(0);
  const [vp, setVp] = useState({ w: 0, h: 0 });
  const [thrown, setThrown] = useState(0);
  const [muted, setMuted] = useState(false);
  const [copied, setCopied] = useState(false);
  const [canShare, setCanShare] = useState(false);
  const [saving, setSaving] = useState<"idle" | "busy" | "saved" | "error">("idle");
  const [imgState, setImgState] = useState<"loading" | "ready" | "failed">("loading");
  const imgRef = useRef<HTMLImageElement>(null);
  const idRef = useRef(0);
  const shakeRef = useRef<HTMLDivElement>(null);
  const mutedRef = useRef(false);
  mutedRef.current = muted;

  useEffect(() => {
    const read = () => setVp({ w: window.innerWidth, h: window.innerHeight });
    read();
    window.addEventListener("resize", read);
    window.addEventListener("orientationchange", read);
    return () => {
      window.removeEventListener("resize", read);
      window.removeEventListener("orientationchange", read);
    };
  }, []);

  useEffect(() => {
    const c = canvasRef.current;
    if (!c || !vp.w || !c.clientWidth) return;
    const k = Math.min(window.devicePixelRatio || 1, 2);
    c.width = Math.round(c.clientWidth * k); // also clears the canvas
    c.height = Math.round(c.clientHeight * k);
    const redraw = () => {
      for (const sp of allRef.current.slice(0, -LIVE)) bake(c, sp);
    };
    redraw();
    // the browser may drop a canvas's pixels under GPU memory pressure; every splat is still in allRef
    c.addEventListener("contextrestored", redraw);
    return () => c.removeEventListener("contextrestored", redraw);
  }, [vp]);

  useEffect(() => {
    setCanShare(typeof navigator !== "undefined" && typeof navigator.share === "function");
  }, []);

  useEffect(() => {
    const el = imgRef.current;
    if (el?.complete) setImgState(el.naturalWidth > 0 ? "ready" : "failed");
  }, []);

  const throwAt = useCallback((x: number, y: number) => {
    const w = window.innerWidth;
    const h = window.innerHeight;
    const min = Math.min(w, h);
    const size0 = Math.max(150, Math.min(min * 0.5, 380));
    const splatSize = Math.max(90, Math.min(min * 0.24, 230)) * rand(0.85, 1.2);
    const size1 = splatSize * 0.42;

    // thrown from the viewer (bottom, roughly centered) toward the click
    const x0 = w * 0.5 + rand(-0.18, 0.18) * w;
    const y0 = h + size0 * 0.35;
    const cx = (x0 + x) / 2 + rand(-0.12, 0.12) * w;
    const cy = Math.min(y, y0) - rand(0.18, 0.32) * h;

    if (!mutedRef.current) {
      unlockAudio();
      playWhoosh();
    }

    const id = ++idRef.current;
    setThrown((n) => n + 1);
    setFlights((fl) => [
      ...fl,
      {
        id, x0, y0, cx, cy, x1: x, y1: y, size0, size1,
        rot: rand(-30, 30), spin: rand(220, 420) * (Math.random() < 0.5 ? -1 : 1),
        splatSize, seed: Math.floor(Math.random() * 1e9),
      },
    ]);
  }, []);

  const onLand = useCallback((f: Flight) => {
    setFlights((fl) => fl.filter((x) => x.id !== f.id));
    const all = allRef.current;
    all.push({
      id: f.id,
      fx: f.x1 / window.innerWidth,
      fy: f.y1 / window.innerHeight,
      rel: f.splatSize / Math.min(window.innerWidth, window.innerHeight),
      seed: f.seed,
      rot: Math.random() * 360,
    });
    const out = all[all.length - 1 - LIVE];
    if (out && canvasRef.current) bake(canvasRef.current, out);
    setCount(all.length);
    if (!mutedRef.current) playSplat();

    // impact shake on the picture
    const el = shakeRef.current;
    // one shake at a time: overlapping ones replace each other anyway
    if (el && !el.getAnimations().length) {
      const a = rand(5, 9) * (Math.random() < 0.5 ? -1 : 1);
      const b = rand(3, 6) * (Math.random() < 0.5 ? -1 : 1);
      el.animate(
        [
          { transform: "translate(0,0) scale(1.012)" },
          { transform: `translate(${a}px, ${b}px) scale(1.012)` },
          { transform: `translate(${-a * 0.6}px, ${-b * 0.6}px) scale(1.012)` },
          { transform: "translate(0,0) scale(1)" },
        ],
        { duration: 220, easing: "ease-out" },
      );
    }
  }, []);

  const stop = (e: React.SyntheticEvent) => e.stopPropagation();

  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(window.location.href);
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    } catch {
      /* clipboard unavailable */
    }
  };

  const share = async () => {
    const url = window.location.href;
    try {
      await navigator.share({
        title: name ? `Throw tomato at ${name}` : "Throw tomatoes at this pic",
        text: name ? `Throw tomatoes at ${name} 🍅` : "Throw tomatoes at this pic 🍅",
        url,
      });
    } catch (e) {
      // closing the share sheet is not an error; anything else falls back to copying
      if ((e as DOMException)?.name !== "AbortError") await copyLink();
    }
  };

  const saveImage = async () => {
    if (saving === "busy") return;
    setSaving("busy");
    try {
      const blob = await renderSplattedImage(
        src,
        allRef.current.map((s) => ({ fx: s.fx, fy: s.fy, rel: s.rel, seed: s.seed, rot: s.rot })),
        window.innerWidth,
        window.innerHeight,
      );
      const file = new File([blob], "tomato-throw.jpg", { type: "image/jpeg" });
      const coarse = window.matchMedia("(pointer: coarse)").matches;
      if (coarse && navigator.canShare?.({ files: [file] })) {
        try {
          await navigator.share({ files: [file] });
        } catch (e) {
          if ((e as DOMException)?.name !== "AbortError") throw e;
        }
      } else {
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = "tomato-throw.jpg";
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 4000);
      }
      setSaving("saved");
    } catch {
      setSaving("error");
    }
    setTimeout(() => setSaving("idle"), 1800);
  };

  return (
    <div
      className="stage"
      onPointerDown={(e) => {
        if (e.pointerType === "mouse" && e.button !== 0) return;
        throwAt(e.clientX, e.clientY);
      }}
    >
      <div ref={shakeRef} className="stage-shake">
        {imgState === "loading" && <div className="stage-skeleton skeleton" aria-hidden="true" />}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          ref={imgRef}
          className={`stage-img${imgState === "ready" ? " stage-img-ready" : ""}`}
          src={src}
          alt={name ? `${name}, ready for tomatoes` : "The picture to throw tomatoes at"}
          draggable={false}
          onLoad={() => setImgState("ready")}
          onError={() => setImgState("failed")}
        />
        <div className="splat-layer">
          <canvas ref={canvasRef} className="splat-canvas" />
          {vp.w > 0 &&
            allRef.current.slice(-LIVE).map((s) => (
              <Splat
                key={s.id}
                seed={s.seed}
                rot={s.rot}
                x={s.fx * vp.w}
                y={s.fy * vp.h}
                size={s.rel * Math.min(vp.w, vp.h)}
              />
            ))}
        </div>
      </div>

      <div className="flight-layer">
        {flights.map((f) => (
          <FlyingTomato key={f.id} f={f} onLand={onLand} />
        ))}
      </div>

      {imgState === "loading" && (
        <p className="sr-only" role="status">
          Loading picture…
        </p>
      )}

      {imgState === "failed" && (
        <div className="stage-failed" onPointerDown={stop}>
          <p>This picture could not be loaded.</p>
          <Link className="key key-red" href="/">
            Back home
          </Link>
        </div>
      )}

      {name && imgState !== "failed" && (
        <p className="stage-title" aria-hidden="true">
          Throw tomato at <strong>{name}</strong>
        </p>
      )}

      {thrown === 0 && imgState === "ready" && (
        <div className="hint" aria-hidden="true">
          Tap to throw
        </div>
      )}

      <div className="hud" onPointerDown={stop}>
        <button type="button" className="hud-btn" onClick={() => {
            allRef.current = [];
            const c = canvasRef.current;
            if (c) c.width = c.width;
            setCount(0);
          }}>
          Clear
        </button>
        <button type="button" className="hud-btn" aria-pressed={muted} onClick={() => setMuted((m) => !m)}>
          {muted ? "Sound off" : "Sound on"}
        </button>
        {canShare ? (
          <button type="button" className="hud-btn" onClick={share}>
            Share
          </button>
        ) : (
          <button type="button" className="hud-btn" onClick={copyLink} aria-live="polite">
            {copied ? "Copied" : "Copy link"}
          </button>
        )}
        <button
          type="button"
          className="hud-btn"
          onClick={saveImage}
          disabled={imgState !== "ready" || saving === "busy"}
          aria-live="polite"
        >
          {saving === "busy" ? "Saving…" : saving === "saved" ? "Saved" : saving === "error" ? "Failed" : "Save image"}
        </button>
        <Link className="hud-btn hud-new" href="/">
          Make your own
        </Link>
      </div>

      {id && imgState !== "failed" && (
        <div className="report-wrap" onPointerDown={stop}>
          <ReportButton id={id} />
        </div>
      )}
    </div>
  );
}
