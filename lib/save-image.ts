import { drawSplat } from "@/lib/splat-shape";

export type SavedSplat = { fx: number; fy: number; rel: number; seed: number; rot: number };

const MAX_SIDE = 1600;

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const im = new Image();
    im.onload = () => resolve(im);
    im.onerror = () => reject(new Error("image"));
    im.src = src;
  });
}

/** Render the picture exactly as framed on screen (cover) with every splat on top, plus a small URL tag. */
export async function renderSplattedImage(src: string, splats: SavedSplat[], vw: number, vh: number): Promise<Blob> {
  const base = await loadImage(src);
  const k = Math.min(MAX_SIDE / Math.max(vw, vh), 3);
  const W = Math.round(vw * k);
  const H = Math.round(vh * k);
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("canvas");

  // object-fit: cover
  const sc = Math.max(W / base.naturalWidth, H / base.naturalHeight);
  const dw = base.naturalWidth * sc;
  const dh = base.naturalHeight * sc;
  ctx.drawImage(base, (W - dw) / 2, (H - dh) / 2, dw, dh);

  const min = Math.min(vw, vh);
  for (const sp of splats) drawSplat(ctx, sp.seed, sp.rot, sp.fx * W, sp.fy * H, sp.rel * min * k);

  // site tag, bottom-left
  const label = window.location.host;
  const fs = Math.max(16, Math.round(W * 0.032));
  ctx.font = `${fs}px Anton, Impact, "Arial Narrow Bold", sans-serif`;
  const tw = ctx.measureText(label).width;
  const pad = fs * 0.5;
  ctx.fillStyle = "rgba(20,18,16,.78)";
  ctx.beginPath();
  ctx.roundRect(pad, H - pad - fs * 1.5, tw + pad * 2, fs * 1.5, fs * 0.3);
  ctx.fill();
  ctx.fillStyle = "#fff";
  ctx.textBaseline = "middle";
  ctx.fillText(label, pad * 2, H - pad - fs * 0.75);

  return await new Promise<Blob>((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("blob"))), "image/jpeg", 0.92),
  );
}
