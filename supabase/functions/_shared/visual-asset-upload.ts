/**
 * The visual-asset upload steps, shared by the `visual-asset-upload` edge
 * function (the app) and the MCP `manage_visual_asset` tool (agents), so both
 * apply the same rules and cannot drift apart.
 *
 * Callers check who may write first: the edge function with the user's JWT
 * and kit role, MCP with its scope, membership and write gates. These
 * functions take the already-authorised brand kit and user ids and a
 * service-role client.
 *
 * The rules themselves (types, first-byte sniffing, paths, quota) live in
 * visual-asset-files.ts, which has no Supabase imports and is unit-tested.
 */
import {
  buildVisualAssetPath,
  checkClaimedMime,
  checkContentMatchesClaim,
  checkFileSize,
  checkQuota,
  pathBelongsTo,
  quotaErrorFromDb,
  SNIFF_BYTES,
  VISUAL_ASSET_BUCKET,
} from "./visual-asset-files.ts";

/** Supabase signed upload URLs are valid for two hours. */
export const SIGNED_UPLOAD_TTL_SECONDS = 2 * 60 * 60;

/** Asset types a caller may set at finalize. */
export const VISUAL_ASSET_TYPES = ["logo", "product", "icon", "photo", "other"] as const;
const ASSET_TYPES = new Set<string>(VISUAL_ASSET_TYPES);

type Json = Record<string, unknown>;

// Local copies of _shared/auth.ts isValidUUID and sanitizeString. auth.ts
// imports the Supabase client package, and MCP's tests load this module
// without network or package access.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isValidUUID = (id: unknown): boolean => typeof id === "string" && UUID_RE.test(id);
function sanitizeString(input: unknown, maxLength: number): string | null {
  if (typeof input !== "string") return null;
  const cleaned = Array.from(input).filter((c) => {
    const code = c.charCodeAt(0);
    return code > 31 || code === 9 || code === 10 || code === 13;
  }).join("");
  return cleaned.trim().slice(0, maxLength);
}
// deno-lint-ignore no-explicit-any
type ServiceClient = any;

/** HTTP-agnostic outcome: the edge function maps `status` to a response, MCP to a tool result. */
export type UploadResult =
  | { ok: true; status: number; data: Json }
  | { ok: false; status: number; error: string; error_code?: string; extra?: Json };

const fail = (status: number, error: string, error_code?: string, extra?: Json): UploadResult => ({ ok: false, status, error, error_code, extra });

function str(value: unknown, max: number): string | null {
  return typeof value === "string" ? sanitizeString(value, max) : null;
}

/** Row fields a caller may set at finalize. Size, path, owner and URLs are server-derived. */
export function buildRowMetadata(input: Json): { fields: Json; error?: string } {
  const fields: Json = {};
  if (input.asset_type !== undefined) {
    if (typeof input.asset_type !== "string" || !ASSET_TYPES.has(input.asset_type)) {
      return { fields, error: `asset_type must be one of ${VISUAL_ASSET_TYPES.join(", ")}` };
    }
    fields.asset_type = input.asset_type;
  }
  for (const [key, max] of [["title", 500], ["description", 5000], ["asset_subtype", 100], ["asset_subtype_variant", 100], ["custom_type", 100]] as const) {
    if (input[key] !== undefined && input[key] !== null) fields[key] = str(input[key], max);
  }
  if (Array.isArray(input.tags)) {
    fields.tags = input.tags.filter((t) => typeof t === "string").map((t) => (t as string).slice(0, 100)).slice(0, 50);
  }
  if (typeof input.is_private === "boolean") fields.is_private = input.is_private;
  if (typeof input.expires_at === "string" && !Number.isNaN(Date.parse(input.expires_at))) fields.expires_at = input.expires_at;
  if (input.source_metadata && typeof input.source_metadata === "object" && !Array.isArray(input.source_metadata)) {
    fields.source_metadata = input.source_metadata;
  }
  if (input.product_id !== undefined && input.product_id !== null) {
    if (!isValidUUID(input.product_id)) return { fields, error: "product_id must be a UUID" };
    fields.product_id = input.product_id;
  }
  return { fields };
}

async function readHead(service: ServiceClient, path: string): Promise<Uint8Array | null> {
  const { data, error } = await service.storage.from(VISUAL_ASSET_BUCKET).createSignedUrl(path, 60);
  if (error || !data?.signedUrl) return null;
  const res = await fetch(data.signedUrl, { headers: { Range: `bytes=0-${SNIFF_BYTES - 1}` }, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) return null;
  const buf = new Uint8Array(await res.arrayBuffer());
  return buf.subarray(0, SNIFF_BYTES);
}

/**
 * Step 1: check the type and the owner's remaining quota, then reserve a path
 * and sign an upload token for it. With `dryRun`, everything is checked and
 * the path computed, but nothing is signed.
 */
export async function reserveVisualAssetUpload(service: ServiceClient, input: {
  brandKitId: string;
  userId: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  folder: string;
  dryRun?: boolean;
}): Promise<UploadResult> {
  const mimeType = input.mimeType.toLowerCase();
  const mime = checkClaimedMime(mimeType);
  if (!mime.ok) return fail(415, mime.message ?? "Unsupported file type", "unsupported_type");
  if (!Number.isFinite(input.sizeBytes) || input.sizeBytes <= 0) return fail(400, "size_bytes must be a positive number", "validation_error");
  const size = checkFileSize(input.sizeBytes);
  if (!size.ok) return fail(413, size.message ?? "File too large", "file_too_large");

  const { data: kit } = await service.from("brand_kits").select("user_id, storage_used_bytes").eq("id", input.brandKitId).maybeSingle();
  if (!kit) return fail(404, "Brand kit not found", "not_found");
  const [{ data: sub }, { data: usage }] = await Promise.all([
    service.from("user_subscriptions").select("subscription_tier").eq("user_id", kit.user_id).maybeSingle(),
    service.from("user_resource_usage").select("storage_used_bytes").eq("user_id", kit.user_id).maybeSingle(),
  ]);
  const quota = checkQuota({
    tier: sub?.subscription_tier,
    kitUsedBytes: Number(kit.storage_used_bytes ?? 0),
    accountUsedBytes: Number(usage?.storage_used_bytes ?? 0),
    incomingBytes: input.sizeBytes,
  });
  const remaining = { kit_remaining_bytes: quota.kitRemaining, account_remaining_bytes: quota.accountRemaining };
  if (!quota.ok) return fail(413, quota.message ?? "Not enough storage left", `storage_limit_${quota.scope}`, remaining);

  const path = buildVisualAssetPath({ brandKitId: input.brandKitId, userId: input.userId, folder: input.folder, fileName: input.fileName, now: Date.now() });
  const base = { bucket: VISUAL_ASSET_BUCKET, path, family: mime.family, content_type: mimeType, ...remaining };
  if (input.dryRun) return { ok: true, status: 200, data: { dry_run: true, ...base } };

  const { data: signed, error: signErr } = await service.storage.from(VISUAL_ASSET_BUCKET).createSignedUploadUrl(path);
  if (signErr || !signed) throw signErr ?? new Error("createSignedUploadUrl returned nothing");
  return {
    ok: true,
    status: 200,
    data: {
      ...base,
      token: signed.token,
      signed_url: signed.signedUrl,
      // Same host as the signed URL, so no environment read is needed here.
      tus_endpoint: `${new URL(signed.signedUrl).origin}/storage/v1/upload/resumable/sign`,
      expires_in_seconds: SIGNED_UPLOAD_TTL_SECONDS,
    },
  };
}

/** Step 3 (optional): remove a reserved object that was never finalized. */
export async function cancelVisualAssetUpload(service: ServiceClient, input: { brandKitId: string; userId: string; path: string; dryRun?: boolean }): Promise<UploadResult> {
  if (!pathBelongsTo(input.path, input.brandKitId, input.userId)) return fail(403, "path was not reserved by you in this brand kit", "forbidden");
  const { data: row } = await service.from("user_visual_assets").select("id").eq("storage_path", input.path).maybeSingle();
  if (row) return fail(409, "Already finalized; archive the asset instead", "already_finalized");
  if (input.dryRun) return { ok: true, status: 200, data: { dry_run: true, would_remove: input.path } };
  await service.storage.from(VISUAL_ASSET_BUCKET).remove([input.path]);
  return { ok: true, status: 200, data: { cancelled: true } };
}

/**
 * Step 2: after the bytes are uploaded, read the object's real size and first
 * bytes, check they match the type, and write the row. A file that fails the
 * check is removed. With `dryRun`, every check runs but nothing is written or
 * removed.
 */
export async function finalizeVisualAssetUpload(service: ServiceClient, input: {
  brandKitId: string;
  userId: string;
  path: string;
  mimeType?: string;
  metadata?: Json;
  dryRun?: boolean;
}): Promise<UploadResult> {
  const { path, brandKitId, userId, dryRun } = input;
  if (!pathBelongsTo(path, brandKitId, userId)) return fail(403, "path was not reserved by you in this brand kit", "forbidden");

  const { data: existing } = await service.from("user_visual_assets").select("*").eq("storage_path", path).maybeSingle();
  if (existing) return { ok: true, status: 200, data: { asset: existing, already_finalized: true } };

  const { data: objects, error: objErr } = await service.rpc("get_visual_asset_object", { p_path: path });
  if (objErr) throw objErr;
  const object = (objects as { size_bytes: number; mime_type: string | null }[] | null)?.[0];
  if (!object) return fail(409, "No uploaded file at this path yet. Upload the bytes to the signed URL first.", "object_missing");

  const claimedMime = (object.mime_type ?? input.mimeType ?? "").toLowerCase();
  // A rejected file is removed so it does not hold quota; a dry run removes nothing.
  const reject = async (status: number, error: string, code: string): Promise<UploadResult> => {
    if (!dryRun) await service.storage.from(VISUAL_ASSET_BUCKET).remove([path]);
    return fail(status, error, code);
  };

  const mime = checkClaimedMime(claimedMime);
  if (!mime.ok) return await reject(415, mime.message ?? "Unsupported file type", "unsupported_type");
  const head = await readHead(service, path);
  if (!head) throw new Error("Could not read the uploaded file to check its format");
  const content = checkContentMatchesClaim(head, claimedMime);
  if (!content.ok) return await reject(415, content.message ?? "File content does not match its type", "content_mismatch");

  const meta = buildRowMetadata(input.metadata ?? {});
  if (meta.error) return fail(400, meta.error, "validation_error");
  if (meta.fields.product_id) {
    const { data: product } = await service.from("brand_kit_products").select("id").eq("id", meta.fields.product_id).eq("brand_kit_id", brandKitId).maybeSingle();
    if (!product) return fail(400, "product_id is not a product of this brand kit", "validation_error");
  }

  const fileName = path.split("/").pop()!.replace(/^\d+_/, "");
  const { data: pub } = service.storage.from(VISUAL_ASSET_BUCKET).getPublicUrl(path);
  const row = {
    asset_type: "other",
    ...meta.fields,
    brand_kit_id: brandKitId,
    user_id: userId,
    file_name: fileName,
    storage_path: path,
    public_url: pub.publicUrl,
    // The size trigger overwrites this from storage.objects; sent for clarity.
    file_size_bytes: Number(object.size_bytes),
    mime_type: claimedMime,
  };
  if (dryRun) return { ok: true, status: 200, data: { dry_run: true, would_insert: row, format: content.format } };

  const { data: saved, error: insErr } = await service.from("user_visual_assets").insert(row).select("*").single();
  if (insErr) {
    // A concurrent finalize of the same path may have committed first. Its
    // row then owns the object: return it, and never delete the file under
    // it (the loser fails on the unique index, or on the quota trigger once
    // the winner's bytes are counted).
    const { data: winner } = await service.from("user_visual_assets").select("*").eq("storage_path", path).maybeSingle();
    if (winner) return { ok: true, status: 200, data: { asset: winner, already_finalized: true } };
    const code = quotaErrorFromDb(insErr.message);
    if (code) return await reject(413, insErr.message.split(": ").slice(1).join(": ") || insErr.message, code);
    await service.storage.from(VISUAL_ASSET_BUCKET).remove([path]);
    throw insErr;
  }
  return { ok: true, status: 201, data: { asset: saved, format: content.format } };
}
