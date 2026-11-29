import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { cache } from "react";
import { del, get, list, put } from "@vercel/blob";
import { DeleteObjectCommand, GetObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";

/**
 * Storage with three backends, picked automatically:
 *  - Cloudflare R2  when R2_* variables are set (free tier: 10 GB, 1M writes/lists, 10M reads per month)
 *  - Vercel Blob    when Blob credentials exist (Hobby allows only 2,000 writes/lists per month)
 *  - local disk     otherwise (npm run dev) -> .uploads/
 * If both R2 and Blob are configured, new pictures go to R2 and old ones are still read from Blob.
 *
 * Each picture is ONE file named  <id>~<base64url(name)>.<ext>  (key: img/<...>),
 * so a single list call gives us both "does it exist" and "what is it called".
 */
export const HAS_BLOB = Boolean(process.env.BLOB_READ_WRITE_TOKEN || process.env.BLOB_STORE_ID);
const R2_ENDPOINT =
  process.env.R2_ENDPOINT || (process.env.R2_ACCOUNT_ID ? `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com` : "");
export const HAS_R2 = Boolean(
  R2_ENDPOINT && process.env.R2_ACCESS_KEY_ID && process.env.R2_SECRET_ACCESS_KEY && process.env.R2_BUCKET,
);
/** True when pictures go to a remote store (needed on Vercel, whose disk is read-only). */
export const HAS_REMOTE_STORAGE = HAS_R2 || HAS_BLOB;
const ACCESS: "private" | "public" = process.env.BLOB_ACCESS === "public" ? "public" : "private";
const DIR = process.env.UPLOAD_DIR ?? path.join(/*turbopackIgnore: true*/ process.cwd(), ".uploads");

export const ID_RE = /^[A-Za-z0-9_-]{12}$/;
export const NAME_MAX = 40;
// Vercel serverless request bodies are capped at 4.5 MB; the client downsizes big photos first.
export const MAX_BYTES = HAS_REMOTE_STORAGE ? 4.4 * 1024 * 1024 : 15 * 1024 * 1024;

const MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
};

const FILE_RE = /^(?:img\/)?([A-Za-z0-9_-]{12})(?:~([A-Za-z0-9_-]*))?\.(png|jpg|webp|gif)$/;

/** Detect real image type from magic bytes (never trust client MIME / filename). */
export function sniffImage(buf: Buffer): keyof typeof MIME | null {
  if (buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "png";
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpg";
  if (buf.toString("ascii", 0, 4) === "GIF8") return "gif";
  if (buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") return "webp";
  return null;
}

// control chars, zero-width / invisible chars, line+paragraph separators, bidi overrides
const UNSAFE_CHARS = new RegExp("[\\u0000-\\u001F\\u007F-\\u009F\\u200B-\\u200F\\u2028-\\u202E\\u2060-\\u206F\\uFEFF]", "g");

/** Plain-text picture name: no control / invisible / bidi-override characters, one line, max 40 chars. */
export function cleanName(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const s = raw
    .normalize("NFC")
    .replace(UNSAFE_CHARS, " ")
    .replace(/\s+/g, " ")
    .trim();
  return Array.from(s).slice(0, NAME_MAX).join("").trim();
}

export type ImageInfo = { id: string; ext: string; name: string; mime: string; file: string; legacy?: boolean };

function parseFile(file: string, expectId?: string): ImageInfo | null {
  const m = FILE_RE.exec(file);
  if (!m) return null;
  if (expectId && m[1] !== expectId) return null;
  let name = "";
  if (m[2]) {
    try {
      name = cleanName(Buffer.from(m[2], "base64url").toString("utf8"));
    } catch {
      name = "";
    }
  }
  return { id: m[1], ext: m[3], name, mime: MIME[m[3]], file };
}

/* ---------- backends ---------- */

type Obj = { body: ReadableStream<Uint8Array> | Uint8Array };
interface Backend {
  put(key: string, data: Buffer | string, mime: string): Promise<void>;
  list(prefix: string): Promise<string[]>;
  get(key: string): Promise<Obj | null>;
  del(keys: string[]): Promise<void>;
}

const blobBackend: Backend = {
  async put(key, data, mime) {
    await put(key, data, { access: ACCESS, contentType: mime, addRandomSuffix: false, allowOverwrite: true });
  },
  async list(prefix) {
    const out: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await list({ prefix, limit: 1000, cursor });
      out.push(...page.blobs.map((b) => b.pathname));
      cursor = page.hasMore ? page.cursor : undefined;
    } while (cursor && out.length < 5000);
    return out;
  },
  async get(key) {
    const res = await get(key, { access: ACCESS });
    if (!res || res.statusCode !== 200) return null;
    return { body: res.stream };
  },
  async del(keys) {
    if (keys.length) await del(keys);
  },
};

let s3: S3Client | null = null;
function r2Client() {
  s3 ??= new S3Client({
    region: "auto",
    endpoint: R2_ENDPOINT,
    forcePathStyle: Boolean(process.env.R2_ENDPOINT), // custom endpoints (tests, other S3 hosts) usually need it
    credentials: { accessKeyId: process.env.R2_ACCESS_KEY_ID!, secretAccessKey: process.env.R2_SECRET_ACCESS_KEY! },
    // newer SDK defaults add checksums that R2 doesn't need
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  });
  return s3;
}
const BUCKET = () => process.env.R2_BUCKET!;

const r2Backend: Backend = {
  async put(key, data, mime) {
    await r2Client().send(new PutObjectCommand({ Bucket: BUCKET(), Key: key, Body: data, ContentType: mime }));
  },
  async list(prefix) {
    const out: string[] = [];
    let token: string | undefined;
    do {
      const page = await r2Client().send(new ListObjectsV2Command({ Bucket: BUCKET(), Prefix: prefix, ContinuationToken: token }));
      for (const o of page.Contents ?? []) if (o.Key) out.push(o.Key);
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token && out.length < 5000);
    return out;
  },
  async get(key) {
    try {
      const res = await r2Client().send(new GetObjectCommand({ Bucket: BUCKET(), Key: key }));
      if (!res.Body) return null;
      return { body: res.Body.transformToWebStream() as ReadableStream<Uint8Array> };
    } catch (e) {
      const err = e as { name?: string; $metadata?: { httpStatusCode?: number } };
      if (err.name === "NoSuchKey" || err.$metadata?.httpStatusCode === 404) return null;
      throw e;
    }
  },
  async del(keys) {
    await Promise.all(keys.map((Key) => r2Client().send(new DeleteObjectCommand({ Bucket: BUCKET(), Key }))));
  },
};

// Local disk: img/<file> lives in DIR, reports/<file> in DIR/reports
const diskPath = (key: string) =>
  key.startsWith("reports/") ? path.join(/*turbopackIgnore: true*/ DIR, "reports", key.slice(8)) : path.join(/*turbopackIgnore: true*/ DIR, key.replace(/^img\//, ""));

const diskBackend: Backend = {
  async put(key, data) {
    const file = diskPath(key);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, data);
  },
  async list(prefix) {
    const isReport = prefix.startsWith("reports/");
    const dir = isReport ? path.join(/*turbopackIgnore: true*/ DIR, "reports") : DIR;
    const want = prefix.replace(/^(reports|img)\//, "");
    try {
      const entries = await fs.readdir(dir, { withFileTypes: true });
      return entries.filter((e) => e.isFile() && e.name.startsWith(want)).map((e) => `${isReport ? "reports" : "img"}/${e.name}`);
    } catch {
      return [];
    }
  },
  async get(key) {
    try {
      return { body: new Uint8Array(await fs.readFile(diskPath(key))) };
    } catch {
      return null;
    }
  },
  async del(keys) {
    await Promise.all(keys.map((k) => fs.rm(diskPath(k), { force: true })));
  },
};

const primary: Backend = HAS_R2 ? r2Backend : HAS_BLOB ? blobBackend : diskBackend;
/** Pictures uploaded before the move to R2 stay readable from Blob. */
const legacy: Backend | null = HAS_R2 && HAS_BLOB ? blobBackend : null;

/* ---------- pictures ---------- */

export async function saveImage(buf: Buffer, ext: string, rawName = ""): Promise<string> {
  const id = crypto.randomBytes(9).toString("base64url"); // 12 chars
  const enc = Buffer.from(cleanName(rawName), "utf8").toString("base64url");
  const file = `${id}${enc ? `~${enc}` : ""}.${ext}`;
  await primary.put(`img/${file}`, buf, MIME[ext]);
  return id;
}

// Warm instances remember lookups for a few minutes, so a page view doesn't repeat the same list call.
const INFO_TTL_MS = 5 * 60_000;
const infoCache = new Map<string, { at: number; info: ImageInfo }>();

async function lookup(id: string): Promise<ImageInfo | null> {
  const hit = infoCache.get(id);
  if (hit && Date.now() - hit.at < INFO_TTL_MS) return hit.info;

  let found: ImageInfo | null = null;
  for (const key of await primary.list(`img/${id}`)) {
    const info = parseFile(key, id);
    if (info) {
      found = info;
      break;
    }
  }
  if (!found && legacy) {
    try {
      for (const key of await legacy.list(`img/${id}`)) {
        const info = parseFile(key, id);
        if (info) {
          found = { ...info, legacy: true };
          break;
        }
      }
    } catch {
      /* legacy store unavailable (for example over its free limit): treat as not found */
    }
  }

  if (found) {
    if (infoCache.size > 500) infoCache.clear();
    infoCache.set(id, { at: Date.now(), info: found });
  }
  return found;
}

/** Look a picture up by id. Cached per request so metadata, page and OG share one lookup. */
export const getImageInfo = cache(async (id: string): Promise<ImageInfo | null> => {
  if (!ID_RE.test(id)) return null;
  return lookup(id);
});

/** Open the image bytes so routes can stream / read them. */
export async function openImage(id: string): Promise<{ body: ReadableStream<Uint8Array> | Uint8Array; mime: string } | null> {
  const info = await getImageInfo(id);
  if (!info) return null;
  const be = info.legacy && legacy ? legacy : primary;
  try {
    const obj = await be.get(`img/${info.file.replace(/^img\//, "")}`);
    // type comes from our own extension, never from stored metadata
    return obj ? { body: obj.body, mime: info.mime } : null;
  } catch (e) {
    if (info.legacy) return null;
    throw e;
  }
}

/** Convenience for server code that needs the whole file in memory (OG images). */
export async function readImageBuffer(id: string): Promise<Buffer | null> {
  const img = await openImage(id);
  if (!img) return null;
  if (img.body instanceof Uint8Array) return Buffer.from(img.body);
  return Buffer.from(await new Response(img.body).arrayBuffer());
}

/* ---------- reports & takedown ---------- */

export const REPORT_REASONS = ["sexual", "violence", "hate", "private", "other"] as const;
export type ReportReason = (typeof REPORT_REASONS)[number];
/** Number of different reporters after which a picture is removed automatically. */
export const REPORT_THRESHOLD = Math.max(1, Number(process.env.REPORT_THRESHOLD) || 3);

const REPORT_RE = /^(?:reports\/)?([A-Za-z0-9_-]{12})~([a-f0-9]{16})~(sexual|violence|hate|private|other)\.txt$/;

const listReportFiles = (prefix: string) => primary.list(prefix);

/** Record one report (one per reporter per picture). Returns how many different reporters there are now. */
export async function addReport(id: string, reporter: string, reason: ReportReason): Promise<number> {
  if (!ID_RE.test(id) || !/^[a-f0-9]{16}$/.test(reporter)) return 0;
  const existing = await listReportFiles(`reports/${id}~`);
  const mine = existing.find((f) => f.includes(`~${reporter}~`));
  if (!mine) await primary.put(`reports/${id}~${reporter}~${reason}.txt`, "1", "text/plain");
  return existing.length + (mine ? 0 : 1);
}

async function deleteReports(id: string) {
  await primary.del(await listReportFiles(`reports/${id}~`));
}

/** Remove a picture (and its reports). Returns false when it did not exist. */
export async function deleteImage(id: string): Promise<boolean> {
  const info = await getImageInfo(id);
  if (!info) return false;
  const be = info.legacy && legacy ? legacy : primary;
  await be.del([`img/${info.file.replace(/^img\//, "")}`]);
  infoCache.delete(id);
  await deleteReports(id).catch(() => {});
  return true;
}

/** For the admin: reported pictures with the number of reporters and the reasons. */
export async function listReports(): Promise<{ id: string; reporters: number; reasons: string[] }[]> {
  const files = await listReportFiles("reports/");
  const map = new Map<string, { reporters: number; reasons: Set<string> }>();
  for (const f of files) {
    const m = REPORT_RE.exec(f);
    if (!m) continue;
    const e = map.get(m[1]) ?? { reporters: 0, reasons: new Set<string>() };
    e.reporters++;
    e.reasons.add(m[3]);
    map.set(m[1], e);
  }
  return [...map.entries()]
    .map(([id, e]) => ({ id, reporters: e.reporters, reasons: [...e.reasons] }))
    .sort((a, b) => b.reporters - a.reporters);
}
