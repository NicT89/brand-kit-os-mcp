/**
 * Store a logo image in our own bucket instead of linking to someone else's site.
 *
 * Until this, a logo written over MCP kept whatever URL the caller passed, and
 * the only repair was the Logos card copying the file in the browser the next
 * time someone opened it. That copy fails when the site has removed the file
 * (Sprout Realty's hi-res logo now returns 404) or blocks cross-site
 * downloads, so 38 logos across 21 kits still pointed outside our storage on
 * 2026-10-25. Downloading on the server has neither limit.
 *
 * Used by the MCP logo writes (create/update) and by the one-off
 * `backfill-logo-assets` function.
 */

import { isValidExternalUrl } from "./auth.ts";
import { buildVisualAssetPath, checkQuota, quotaErrorFromDb, sniffMedia, VISUAL_ASSET_BUCKET } from "./visual-asset-files.ts";

/** Same ceiling the Logos card enforces on uploads. */
export const MAX_LOGO_BYTES = 5 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 20_000;

const FORMAT_MIME: Record<string, string> = {
  png: "image/png",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  ico: "image/x-icon",
  bmp: "image/bmp",
  tiff: "image/tiff",
  avif: "image/avif",
  heic: "image/heic",
};
const FORMAT_EXT: Record<string, string> = { jpeg: "jpg", svg: "svg", ico: "ico" };

export interface StoredLogoFields {
  url: string;
  storage_path: string;
  file_type: string;
  file_size_bytes: number;
  image_width: number | null;
  image_height: number | null;
}

export type LogoCaptureResult =
  | { ok: true; alreadyStored: true }
  | { ok: true; alreadyStored: false; fields: StoredLogoFields }
  | { ok: false; reason: string; retryable: boolean };

/** Already in our bucket: nothing to copy. */
export function isFirstPartyLogoUrl(url: string): boolean {
  return /\/storage\/v1\/object\/(public|sign)\/user-visual-assets\//.test(url);
}

/** `data:image/svg+xml;utf8,<svg…>` or `data:image/png;base64,…` to bytes. */
export function decodeDataUrl(url: string): { bytes: Uint8Array; mime: string } | null {
  const m = /^data:([^;,]+)((?:;[^;,]*)*?)(;base64)?,(.*)$/is.exec(url);
  if (!m) return null;
  try {
    if (m[3]) {
      const bin = atob(m[4].replace(/\s+/g, ""));
      return { bytes: Uint8Array.from(bin, (c) => c.charCodeAt(0)), mime: m[1].toLowerCase() };
    }
    return { bytes: new TextEncoder().encode(decodeURIComponent(m[4])), mime: m[1].toLowerCase() };
  } catch {
    return null;
  }
}

function u16be(b: Uint8Array, i: number) { return (b[i] << 8) | b[i + 1]; }
function u16le(b: Uint8Array, i: number) { return b[i] | (b[i + 1] << 8); }
function u24le(b: Uint8Array, i: number) { return b[i] | (b[i + 1] << 8) | (b[i + 2] << 16); }
function u32be(b: Uint8Array, i: number) { return ((b[i] << 24) >>> 0) + (b[i + 1] << 16) + (b[i + 2] << 8) + b[i + 3]; }

/** Width and height from the file header, for the formats logos come in. Null when unknown. */
export function imageDimensions(bytes: Uint8Array, format: string | null): { width: number; height: number } | null {
  try {
    if (format === "png" && bytes.length >= 24) return { width: u32be(bytes, 16), height: u32be(bytes, 20) };
    if (format === "gif" && bytes.length >= 10) return { width: u16le(bytes, 6), height: u16le(bytes, 8) };
    if (format === "webp" && bytes.length >= 30) {
      const chunk = String.fromCharCode(...bytes.subarray(12, 16));
      if (chunk === "VP8X") return { width: u24le(bytes, 24) + 1, height: u24le(bytes, 27) + 1 };
      if (chunk === "VP8 ") return { width: u16le(bytes, 26) & 0x3fff, height: u16le(bytes, 28) & 0x3fff };
      if (chunk === "VP8L") {
        const b = bytes.subarray(21, 25);
        return { width: 1 + (((b[1] & 0x3f) << 8) | b[0]), height: 1 + (((b[3] & 0x0f) << 10) | (b[2] << 2) | ((b[1] & 0xc0) >> 6)) };
      }
    }
    if (format === "jpeg") {
      let i = 2;
      while (i + 9 < bytes.length) {
        if (bytes[i] !== 0xff) { i++; continue; }
        const marker = bytes[i + 1];
        // SOF0..SOF15 except DHT (C4), JPG (C8) and DAC (CC) carry the frame size.
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return { height: u16be(bytes, i + 5), width: u16be(bytes, i + 7) };
        }
        i += 2 + u16be(bytes, i + 2);
      }
    }
    if (format === "svg") {
      const head = new TextDecoder().decode(bytes.subarray(0, 4096));
      const tag = /<svg\b[^>]*>/i.exec(head)?.[0] ?? "";
      const num = (attr: string) => {
        const v = new RegExp(`\\b${attr}\\s*=\\s*["']\\s*([\\d.]+)(px)?\\s*["']`, "i").exec(tag)?.[1];
        return v ? Math.round(Number(v)) : null;
      };
      const w = num("width"), h = num("height");
      if (w && h) return { width: w, height: h };
      const vb = /\bviewBox\s*=\s*["']\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(tag);
      if (vb) return { width: Math.round(Number(vb[1])), height: Math.round(Number(vb[2])) };
    }
  } catch {
    // Unreadable header: dimensions stay unknown, the file is still stored.
  }
  return null;
}

/** Read a response body, refusing once it passes `limit` rather than buffering it all. */
async function readCapped(res: Response, limit: number): Promise<Uint8Array | null> {
  const declared = Number(res.headers.get("content-length") ?? "0");
  if (declared > limit) return null;
  if (!res.body) return new Uint8Array(await res.arrayBuffer());
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) { out.set(c, offset); offset += c.byteLength; }
  return out;
}

/**
 * Download (or decode) a logo, check it really is an image, and store it.
 *
 * Never throws. A failure carries a reason a person or an agent can act on:
 * "the site returned 404" is the Sprout case, and it means the link is dead.
 */
export async function captureLogoToStorage(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  params: {
    brandKitId: string;
    userId: string;
    assetKey: string;
    url: string;
    /**
     * Refuse when the kit or account is over its storage limit (default true,
     * as the MCP writes have always done). The app's `capture_logo` passes
     * false: logos are outside quota, which counts only `user_visual_assets`
     * (Nic, 2026-10-27, D-20261026-93be), and MAX_LOGO_BYTES still caps each file.
     */
    enforceQuota?: boolean;
  },
  deps: { fetch?: typeof fetch; now?: () => number } = {},
): Promise<LogoCaptureResult> {
  const url = params.url.trim();
  if (isFirstPartyLogoUrl(url)) return { ok: true, alreadyStored: true };

  let bytes: Uint8Array | null;
  if (url.startsWith("data:")) {
    const decoded = decodeDataUrl(url);
    if (!decoded) return { ok: false, reason: "the data: URL could not be decoded", retryable: false };
    bytes = decoded.bytes;
  } else {
    if (!isValidExternalUrl(url)) {
      return { ok: false, reason: "the URL is not a public http(s) address", retryable: false };
    }
    let res: Response;
    try {
      res = await (deps.fetch ?? fetch)(url, {
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        headers: { "User-Agent": "Mozilla/5.0 (compatible; BrandKitOS-LogoFetcher/1.0)", Accept: "image/*,*/*;q=0.8" },
      });
    } catch (err) {
      const timedOut = err instanceof DOMException && err.name === "TimeoutError";
      return { ok: false, reason: timedOut ? "the site did not respond within 20 seconds" : "the site could not be reached", retryable: true };
    }
    // A redirect may not land somewhere the original URL could not have pointed.
    if (res.url && !isValidExternalUrl(res.url)) {
      return { ok: false, reason: "the URL redirected to a non-public address", retryable: false };
    }
    if (!res.ok) {
      return { ok: false, reason: `the site returned ${res.status}${res.status === 404 ? " (the file no longer exists)" : ""}`, retryable: res.status >= 500 };
    }
    bytes = await readCapped(res, MAX_LOGO_BYTES);
    if (!bytes) return { ok: false, reason: `the image is larger than ${MAX_LOGO_BYTES / 1024 / 1024} MB`, retryable: false };
  }

  if (bytes.byteLength === 0) return { ok: false, reason: "the file is empty", retryable: false };
  if (bytes.byteLength > MAX_LOGO_BYTES) {
    return { ok: false, reason: `the image is larger than ${MAX_LOGO_BYTES / 1024 / 1024} MB`, retryable: false };
  }

  // Trust the bytes, not the Content-Type: a dead link often answers with an
  // HTML error page, and some CDNs label every file application/octet-stream.
  const sniff = sniffMedia(bytes.subarray(0, 1024));
  if (!sniff.families.includes("image") || !sniff.format) {
    return { ok: false, reason: "the URL does not serve an image file (PNG, JPG, SVG, WebP, GIF or ICO)", retryable: false };
  }
  const mime = FORMAT_MIME[sniff.format] ?? `image/${sniff.format}`;
  const ext = FORMAT_EXT[sniff.format] ?? sniff.format;

  if (params.enforceQuota !== false) {
    const [{ data: sub }, { data: kit }, { data: usage }] = await Promise.all([
      supabase.from("user_subscriptions").select("subscription_tier").eq("user_id", params.userId).maybeSingle(),
      supabase.from("brand_kits").select("storage_used_bytes").eq("id", params.brandKitId).maybeSingle(),
      supabase.from("user_resource_usage").select("storage_used_bytes").eq("user_id", params.userId).maybeSingle(),
    ]);
    const quota = checkQuota({
      tier: sub?.subscription_tier,
      kitUsedBytes: Number(kit?.storage_used_bytes ?? 0),
      accountUsedBytes: Number(usage?.storage_used_bytes ?? 0),
      incomingBytes: bytes.byteLength,
    });
    if (!quota.ok) return { ok: false, reason: quota.message ?? "storage limit reached", retryable: false };
  }

  const storagePath = buildVisualAssetPath({
    brandKitId: params.brandKitId,
    userId: params.userId,
    folder: "logos",
    fileName: `${params.assetKey}.${ext}`,
    now: (deps.now ?? Date.now)(),
  });
  const { error: upErr } = await supabase.storage
    .from(VISUAL_ASSET_BUCKET)
    .upload(storagePath, bytes, { contentType: mime, upsert: false });
  if (upErr) {
    const quotaCode = quotaErrorFromDb(upErr.message);
    return {
      ok: false,
      reason: quotaCode ? "storage limit reached" : `the file could not be stored (${upErr.message})`,
      retryable: !quotaCode,
    };
  }
  const { data: pub } = supabase.storage.from(VISUAL_ASSET_BUCKET).getPublicUrl(storagePath);
  const dims = imageDimensions(bytes, sniff.format);

  return {
    ok: true,
    alreadyStored: false,
    fields: {
      url: pub.publicUrl,
      storage_path: storagePath,
      file_type: mime,
      file_size_bytes: bytes.byteLength,
      image_width: dims?.width ?? null,
      image_height: dims?.height ?? null,
    },
  };
}
