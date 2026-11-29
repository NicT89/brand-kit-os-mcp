/**
 * Pure rules for the visual-asset upload path (`visual-asset-upload` function).
 *
 * Kept free of Supabase imports so the rules are unit-testable without any env
 * (see `.claude/rules/ci.md`, "Keep pure logic out of modules that import the
 * Supabase client").
 *
 * Decisions these encode (tasks/video-assets-brand-video-plan.md):
 * - [5.2] The bucket takes images, video and audio only. Anything else is
 *   rejected with a message that points at the section it belongs in.
 * - [5.2] The real format is read from the file's first bytes. The MIME type a
 *   client sends is a claim, so a renamed `.exe` cannot be stored as video.
 * - [3.5] Quota is checked against the owner's tier before an upload slot is
 *   handed out. The database trigger stays the final check.
 */
import { storageLimitForTier } from "./storage-limits.ts";

export const VISUAL_ASSET_BUCKET = "user-visual-assets";

export type MediaFamily = "image" | "video" | "audio";

/** How many leading bytes finalize reads to identify a file. Enough for an SVG prologue. */
export const SNIFF_BYTES = 1024;

/** Families the bucket accepts. Mirrors `storage.buckets.allowed_mime_types`. */
export const ALLOWED_FAMILIES: readonly MediaFamily[] = ["image", "video", "audio"];

/** Document types that belong in Knowledge Files, for a helpful rejection. */
const KNOWLEDGE_FILE_PREFIXES = [
  "application/pdf",
  "application/msword",
  "application/vnd.openxmlformats-officedocument",
  "application/json",
  "text/",
];

export function mediaFamily(mime: string | null | undefined): MediaFamily | null {
  const family = (mime ?? "").toLowerCase().split("/")[0];
  return (ALLOWED_FAMILIES as readonly string[]).includes(family) ? (family as MediaFamily) : null;
}

export interface MimeCheck {
  ok: boolean;
  family?: MediaFamily;
  /** User-facing reason when `ok` is false. */
  message?: string;
}

export function checkClaimedMime(mime: string | null | undefined): MimeCheck {
  const family = mediaFamily(mime);
  if (family) return { ok: true, family };
  const lower = (mime ?? "").toLowerCase();
  if (KNOWLEDGE_FILE_PREFIXES.some((p) => lower.startsWith(p))) {
    return {
      ok: false,
      message: "Documents belong in Knowledge Files. Visual Assets accepts images, video and audio.",
    };
  }
  return { ok: false, message: "Visual Assets accepts images, video and audio files only." };
}

export interface SniffResult {
  /** Families this signature can legitimately be. Empty when unrecognised. */
  families: MediaFamily[];
  format: string | null;
}

function ascii(bytes: Uint8Array, start: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(start, start + length));
}

function startsWith(bytes: Uint8Array, sig: number[], offset = 0): boolean {
  if (bytes.length < offset + sig.length) return false;
  return sig.every((b, i) => bytes[offset + i] === b);
}

/** ISO BMFF (`ftyp`) brands, which decide whether an MP4-style box is image, audio or video. */
const FTYP_IMAGE_BRANDS = new Set(["heic", "heix", "hevc", "heim", "heis", "mif1", "msf1", "avif", "avis"]);
const FTYP_AUDIO_BRANDS = new Set(["M4A ", "M4B ", "M4P "]);

/**
 * Identify a media file from its first bytes (64 is plenty). Returns every
 * family the signature is compatible with, so an ambiguous container (an
 * unknown ISO BMFF brand) does not cause a false rejection.
 */
export function sniffMedia(bytes: Uint8Array): SniffResult {
  const none: SniffResult = { families: [], format: null };
  if (bytes.length < 4) return none;

  // Images
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return { families: ["image"], format: "jpeg" };
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47])) return { families: ["image"], format: "png" };
  if (ascii(bytes, 0, 4) === "GIF8") return { families: ["image"], format: "gif" };
  if (startsWith(bytes, [0x00, 0x00, 0x01, 0x00])) return { families: ["image"], format: "ico" };
  if (startsWith(bytes, [0x49, 0x49, 0x2a, 0x00]) || startsWith(bytes, [0x4d, 0x4d, 0x00, 0x2a])) {
    return { families: ["image"], format: "tiff" };
  }
  if (ascii(bytes, 0, 2) === "BM") return { families: ["image"], format: "bmp" };

  // RIFF containers: WEBP image, WAV audio, AVI video
  if (ascii(bytes, 0, 4) === "RIFF" && bytes.length >= 12) {
    const kind = ascii(bytes, 8, 4);
    if (kind === "WEBP") return { families: ["image"], format: "webp" };
    if (kind === "WAVE") return { families: ["audio"], format: "wav" };
    if (kind === "AVI ") return { families: ["video"], format: "avi" };
    return none;
  }

  // ISO BMFF: MP4, MOV, M4V, M4A, HEIC, AVIF
  if (bytes.length >= 12 && ascii(bytes, 4, 4) === "ftyp") {
    const brand = ascii(bytes, 8, 4);
    if (FTYP_IMAGE_BRANDS.has(brand)) return { families: ["image"], format: brand.trim() };
    if (FTYP_AUDIO_BRANDS.has(brand)) return { families: ["audio"], format: "m4a" };
    if (brand === "qt  ") return { families: ["video"], format: "mov" };
    // Unknown brand: an MP4-family container. Video or audio, never refused for its brand.
    return { families: ["video", "audio"], format: "mp4" };
  }

  // Matroska / WebM (video, or audio-only WebM)
  if (startsWith(bytes, [0x1a, 0x45, 0xdf, 0xa3])) return { families: ["video", "audio"], format: "matroska" };
  // ASF: WMV / WMA
  if (startsWith(bytes, [0x30, 0x26, 0xb2, 0x75])) return { families: ["video", "audio"], format: "asf" };

  // Audio
  if (ascii(bytes, 0, 4) === "OggS") return { families: ["audio", "video"], format: "ogg" };
  if (ascii(bytes, 0, 4) === "fLaC") return { families: ["audio"], format: "flac" };
  if (ascii(bytes, 0, 3) === "ID3") return { families: ["audio"], format: "mp3" };
  if (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0) return { families: ["audio"], format: "mp3/aac" };
  if (ascii(bytes, 0, 4) === "FORM" && bytes.length >= 12 && ascii(bytes, 8, 4).startsWith("AIF")) {
    return { families: ["audio"], format: "aiff" };
  }

  // SVG is text. Allow an optional BOM, leading whitespace, an XML declaration,
  // comments and a doctype before the root, as long as `<svg` appears in the
  // bytes we read (the caller reads SNIFF_BYTES). HTML is never accepted.
  const head = new TextDecoder().decode(bytes).replace(/^\uFEFF/, "").trimStart().toLowerCase();
  const xmlish = head.startsWith("<svg") || head.startsWith("<?xml") || head.startsWith("<!--") || head.startsWith("<!doctype svg");
  if (xmlish && head.includes("<svg") && !head.includes("<html")) {
    return { families: ["image"], format: "svg" };
  }

  return none;
}

export interface ContentCheck {
  ok: boolean;
  format?: string | null;
  message?: string;
}

/** Does the file's real content match the family it was uploaded as? */
export function checkContentMatchesClaim(bytes: Uint8Array, claimedMime: string): ContentCheck {
  const claimed = mediaFamily(claimedMime);
  const sniff = sniffMedia(bytes);
  if (sniff.families.length === 0) {
    return {
      ok: false,
      message: "We could not recognise this file as an image, video or audio file.",
    };
  }
  if (!claimed || !sniff.families.includes(claimed)) {
    return {
      ok: false,
      format: sniff.format,
      message: `This file's content (${sniff.format}) does not match its type (${claimedMime}).`,
    };
  }
  return { ok: true, format: sniff.format };
}

/** Keep letters, digits, dot, dash and underscore; cap the length; never empty. */
export function sanitizeFileName(name: string): string {
  const cleaned = (name ?? "")
    .normalize("NFKD")
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^[._]+/, "");
  const capped = cleaned.slice(-120);
  return capped || "file";
}

const FOLDER_PATTERN = /^[a-z0-9_-]{1,40}$/;

/**
 * Storage path for a new object. Shape matches the existing upload path,
 * `<kit>/<user>/<folder>/<timestamp>_<name>`, because storage RLS keys
 * delete and update on segment 2 being the uploader's id.
 */
export function buildVisualAssetPath(params: {
  brandKitId: string;
  userId: string;
  folder: string;
  fileName: string;
  now: number;
}): string {
  const folder = FOLDER_PATTERN.test(params.folder) ? params.folder : "other";
  return `${params.brandKitId}/${params.userId}/${folder}/${params.now}_${sanitizeFileName(params.fileName)}`;
}

/** A finalize or cancel call may only touch paths the caller reserved in this kit. */
export function pathBelongsTo(path: string, brandKitId: string, userId: string): boolean {
  if (typeof path !== "string" || path.includes("..")) return false;
  return path.startsWith(`${brandKitId}/${userId}/`) && path.split("/").length === 4;
}

/**
 * The largest single file storage accepts: 2 GB (Nic, 2026-10-27). Storage
 * itself enforces this, but only mid-transfer, after the bytes are on the
 * wire. Checking it before an upload slot is handed out gives the app and MCP
 * a clear refusal up front, and makes the public "up to 2 GB per file" true.
 */
export const VISUAL_ASSET_MAX_FILE_BYTES = 2 * 1024 * 1024 * 1024;

export const FILE_TOO_LARGE_MESSAGE =
  "Files can be up to 2 GB each. To upload a larger file, ask for a larger file size limit.";

export function checkFileSize(sizeBytes: number): { ok: boolean; message?: string } {
  return sizeBytes <= VISUAL_ASSET_MAX_FILE_BYTES ? { ok: true } : { ok: false, message: FILE_TOO_LARGE_MESSAGE };
}

export interface QuotaCheck {
  ok: boolean;
  scope?: "kit" | "account";
  message?: string;
  kitRemaining: number;
  accountRemaining: number;
}

export function checkQuota(params: {
  tier: string | null | undefined;
  kitUsedBytes: number;
  accountUsedBytes: number;
  incomingBytes: number;
}): QuotaCheck {
  const limit = storageLimitForTier(params.tier);
  const kitRemaining = Math.max(0, limit.perKit - params.kitUsedBytes);
  const accountRemaining = Math.max(0, limit.account - params.accountUsedBytes);
  if (params.incomingBytes > kitRemaining) {
    return { ok: false, scope: "kit", message: "This brand kit does not have enough storage left for this file.", kitRemaining, accountRemaining };
  }
  if (params.incomingBytes > accountRemaining) {
    return { ok: false, scope: "account", message: "Your account does not have enough storage left for this file.", kitRemaining, accountRemaining };
  }
  return { ok: true, kitRemaining, accountRemaining };
}

/** Map the quota trigger's exception text to a stable error code. */
export function quotaErrorFromDb(message: string | null | undefined): "storage_limit_kit" | "storage_limit_account" | null {
  if (!message) return null;
  if (message.includes("storage_limit_kit")) return "storage_limit_kit";
  if (message.includes("storage_limit_account")) return "storage_limit_account";
  return null;
}
