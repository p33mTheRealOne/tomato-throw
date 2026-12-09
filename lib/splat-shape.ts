/** Deterministic splat geometry, shared by the on-page Splat and the OG image renderer. */
export function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function blobPath(r: () => number, R: number) {
  const N = 16;
  const pts: [number, number][] = [];
  for (let i = 0; i < N; i++) {
    const ang = (i / N) * Math.PI * 2 + (r() - 0.5) * 0.25;
    const rad = i % 2 === 0 ? R * (1.0 + r() * 0.55) : R * (0.55 + r() * 0.25);
    pts.push([Math.cos(ang) * rad, Math.sin(ang) * rad]);
  }
  const mid = (a: [number, number], b: [number, number]) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
  const start = mid(pts[N - 1], pts[0]);
  let d = `M${start[0].toFixed(1)} ${start[1].toFixed(1)}`;
  for (let i = 0; i < N; i++) {
    const p = pts[i];
    const m = mid(p, pts[(i + 1) % N]);
    d += ` Q${p[0].toFixed(1)} ${p[1].toFixed(1)} ${m[0].toFixed(1)} ${m[1].toFixed(1)}`;
  }
  return d + "Z";
}

export function makeSplatShape(seed: number, size: number) {
  const r = rng(seed);
  const outer = blobPath(r, 48);
  const inner = blobPath(r, 40);
  const drops = Array.from({ length: 9 }, () => {
    const a = r() * Math.PI * 2;
    const d = 62 + r() * 32;
    return { cx: Math.cos(a) * d, cy: Math.sin(a) * d, r: 2.5 + r() * 6 };
  });
  const seeds = Array.from({ length: 7 }, () => {
    const a = r() * Math.PI * 2;
    const d = r() * 30;
    return { cx: Math.cos(a) * d, cy: Math.sin(a) * d, rot: r() * 180 };
  });
  const drips = Array.from({ length: 3 }, (_, i) => ({
    x: -22 + i * 22 + (r() - 0.5) * 10,
    w: 5 + r() * 4,
    len: 28 + r() * 40,
    dur: 2.4 + r() * 3,
    delay: 0.35 + r() * 0.6,
  }));
  const burst = Array.from({ length: 10 }, () => {
    const a = r() * Math.PI * 2;
    const d = 0.7 + r() * 0.9;
    return { dx: Math.cos(a) * d * size, dy: Math.sin(a) * d * size, s: 0.05 + r() * 0.07 };
  });
  return { outer, inner, drops, seeds, drips, burst };
}

/** Draw a finished splat (drips fully grown) onto a canvas; same look as components/Splat.tsx. */
export function drawSplat(ctx: CanvasRenderingContext2D, seed: number, rot: number, cx: number, cy: number, size: number) {
  const s = makeSplatShape(seed, 100);
  const outer = new Path2D(s.outer);
  const inner = new Path2D(s.inner);
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate((rot * Math.PI) / 180);
  ctx.scale(size / 200, size / 200);
  ctx.fillStyle = "#b5130d";
  for (const d of s.drips) {
    ctx.beginPath();
    ctx.roundRect(d.x, 10, d.w, d.len, d.w / 2);
    ctx.fill();
  }
  ctx.save();
  ctx.globalAlpha = 0.3;
  ctx.translate(0, 3);
  ctx.fillStyle = "#000";
  ctx.fill(outer);
  ctx.restore();
  ctx.fillStyle = "#a50f0a";
  ctx.fill(outer);
  ctx.fillStyle = "#e0352a";
  ctx.fill(inner);
  ctx.save();
  ctx.globalAlpha = 0.75;
  ctx.translate(-6, -7);
  ctx.scale(0.55, 0.55);
  ctx.fillStyle = "#f26a54";
  ctx.fill(inner);
  ctx.restore();
  ctx.fillStyle = "#c4160f";
  for (const d of s.drops) {
    ctx.beginPath();
    ctx.arc(d.cx, d.cy, d.r, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.fillStyle = "#ffd96b";
  for (const e of s.seeds) {
    ctx.beginPath();
    ctx.ellipse(e.cx, e.cy, 4, 2.4, (e.rot * Math.PI) / 180, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}
