import type { ToolHandler } from "./types.ts";
import { ACCESS_DENIED_RECOVERY, SCOPE_DENIED_RECOVERY, toolError } from "../tool-errors.ts";
import { AI_GATEWAY_TIMEOUT_MS, WRITE_SCOPE } from "../constants.ts";
import { assertBrandKitMcpWriteAllowed, assertMcpWriteConfirmation, validateUuidParam } from "../validation.ts";
import { verifyBrandKitAccess } from "../brand-access.ts";
import { recordAuditFields } from "../audit.ts";
import { hiddenRecordError } from "../record-flags.ts";
import { dryRunPreview } from "../helpers.ts";

export const INLINE_MAX_BYTES = 5 * 1024 * 1024;
export const SIGNED_UPLOAD_MAX_BYTES = 25 * 1024 * 1024;
export const KNOWLEDGE_FILE_TYPES = ["markdown", "json", "pdf", "docx", "mp3", "wav", "m4a"];
// The storage bucket allows pdf/json/markdown/text/octet-stream, so docx and
// audio are stored as octet-stream; file_type on the row records the real kind.
const BINARY_TYPES: Record<string, { mime: string; ext: string }> = {
  pdf: { mime: "application/pdf", ext: "pdf" },
  docx: { mime: "application/octet-stream", ext: "docx" },
  mp3: { mime: "application/octet-stream", ext: "mp3" },
  wav: { mime: "application/octet-stream", ext: "wav" },
  m4a: { mime: "application/octet-stream", ext: "m4a" },
};
const EXT_FOR: Record<string, string> = { markdown: "md", json: "json", pdf: "pdf", docx: "docx", mp3: "mp3", wav: "wav", m4a: "m4a" };

function newDocId(now: Date): string {
  return `DOC-${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${Math.random().toString(36).substring(2, 6).toUpperCase()}`;
}

async function knowledgeWriteGate(ctx: Parameters<ToolHandler>[0], brandKitId: string) {
  if (!ctx.scopes.includes(WRITE_SCOPE)) {
    return toolError(`This tool requires the '${WRITE_SCOPE}' scope.`, { code: "scope_denied", recovery: SCOPE_DENIED_RECOVERY(WRITE_SCOPE) });
  }
  const hasAccess = await verifyBrandKitAccess(brandKitId, ctx.userId, ctx.supabaseAdmin);
  if (!hasAccess) return toolError("Access denied to this brand kit", { code: "access_denied", recovery: ACCESS_DENIED_RECOVERY });
  const mcpWriteGate = await assertBrandKitMcpWriteAllowed(brandKitId, ctx.userId, ctx.supabaseAdmin);
  if (mcpWriteGate) return mcpWriteGate;
  return await assertMcpWriteConfirmation(ctx.args, ctx.userId, ctx.supabaseAdmin);
}

const UPDATABLE_KNOWLEDGE_FIELDS = ["title", "description", "relevance_hint", "tags", "department", "category", "platform_context", "sensitivity", "audience", "version", "attribution", "related_projects", "is_ai_generated_metadata"] as const;

/** Returns an error message when a metadata arg has the wrong shape, else null. */
export function validateKnowledgeMetadata(args: Record<string, unknown>): string | null {
  for (const key of ["audience", "platform_context"]) {
    if (args[key] !== undefined && args[key] !== null && typeof args[key] !== "string") return `${key} must be a string`;
  }
  const rp = args.related_projects;
  if (rp !== undefined && rp !== null && !(Array.isArray(rp) && rp.every((v) => typeof v === "string"))) return "related_projects must be an array of strings";
  const ai = args.is_ai_generated_metadata;
  if (ai !== undefined && typeof ai !== "boolean") return "is_ai_generated_metadata must be a boolean";
  return null;
}

export const knowledgeHandlers: Record<string, ToolHandler> = {
  create_knowledge_file_upload_url: async (ctx) => {
    const { args, userId, supabaseAdmin } = ctx;
    const brand_kit_id = typeof args.brand_kit_id === "string" ? args.brand_kit_id : "";
    const title = typeof args.title === "string" ? args.title.trim() : "";
    const original_file_name = typeof args.original_file_name === "string" ? args.original_file_name.trim() : "";
    const file_type = typeof args.file_type === "string" ? args.file_type : "";
    const size = typeof args.file_size_bytes === "number" ? args.file_size_bytes : NaN;
    if (!brand_kit_id || !title || !original_file_name) {
      return toolError("brand_kit_id, title, original_file_name, file_type and file_size_bytes are required", { code: "validation_error" });
    }
    if (!KNOWLEDGE_FILE_TYPES.includes(file_type)) {
      return toolError(`file_type must be one of: ${KNOWLEDGE_FILE_TYPES.join(", ")}`, { code: "validation_error", field: "file_type" });
    }
    if (!Number.isFinite(size) || size <= 0) {
      return toolError("file_size_bytes must be a positive number", { code: "validation_error", field: "file_size_bytes" });
    }
    if (size > SIGNED_UPLOAD_MAX_BYTES) {
      return toolError(`File is ${size} bytes; the limit is ${SIGNED_UPLOAD_MAX_BYTES} bytes (25 MB).`, { code: "file_too_large", field: "file_size_bytes" });
    }
    const gate = await knowledgeWriteGate(ctx, brand_kit_id);
    if (gate) return gate;
    if (args.dry_run === true) {
      return dryRunPreview("user_knowledge_file_uploads (insert)", null, {
        title, original_file_name, file_type, file_size_bytes: Math.round(size),
        description: typeof args.description === "string" ? args.description : null,
        relevance_hint: typeof args.relevance_hint === "string" ? args.relevance_hint : null,
        tags: Array.isArray(args.tags) ? args.tags : [],
      }, { upload_url: "issued on commit" });
    }

    const now = new Date();
    const safeTitle = title.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'untitled';
    const storagePath = `${brand_kit_id}/${userId}/mcp/${now.getFullYear()}/${String(now.getMonth() + 1).padStart(2, '0')}/${Date.now()}-${safeTitle}.${EXT_FOR[file_type]}`;
    const { data: signed, error: signError } = await supabaseAdmin.storage.from('user-knowledge-files').createSignedUploadUrl(storagePath);
    if (signError || !signed) return toolError(`Could not create upload link: ${signError?.message ?? "unknown"}`, { code: "db_error", retryable: true });

    const docId = newDocId(now);
    const { data: row, error } = await supabaseAdmin.from('user_knowledge_file_uploads').insert({
      brand_kit_id, user_id: userId, title, original_file_name, file_type, storage_path: storagePath,
      description: typeof args.description === "string" ? args.description : null,
      relevance_hint: typeof args.relevance_hint === "string" ? args.relevance_hint : null,
      tags: Array.isArray(args.tags) ? args.tags : [],
      file_size_bytes: Math.round(size), source: 'mcp', doc_id: docId, is_ai_generated_metadata: false,
    }).select('id, title, doc_id, file_type, storage_path, created_at').single();
    if (error) return toolError(`Database insert failed: ${error.message}`, { code: "db_error", retryable: true });
    await recordAuditFields(supabaseAdmin, ctx.requestId, { operation: "create", resource_type: "user_knowledge_file_uploads", resource_id: row?.id ?? null, before_state: null, after_state: row, was_dry_run: false });

    const contentType = BINARY_TYPES[file_type]?.mime ?? (file_type === "json" ? "application/json" : "text/markdown");
    return { content: [{ type: "text", text: JSON.stringify({
      success: true, file: row, upload_url: signed.signedUrl, upload_method: "PUT", content_type: contentType,
      expires_in_seconds: 7200,
      instructions: "PUT the raw file bytes to upload_url with the given Content-Type within 2 hours. The file row and doc_id already exist.",
    }, null, 2) }] };
  },

  update_knowledge_file: async (ctx) => {
    const { args, supabaseAdmin } = ctx;
    const idRes = validateUuidParam(args.file_id, 'file_id');
    if (!('ok' in idRes)) return idRes;
    const brand_kit_id = typeof args.brand_kit_id === "string" ? args.brand_kit_id : "";
    if (!brand_kit_id) return toolError("brand_kit_id is required", { code: "validation_error" });
    const gate = await knowledgeWriteGate(ctx, brand_kit_id);
    if (gate) return gate;
    const { data: existing } = await supabaseAdmin.from('user_knowledge_file_uploads')
      .select(['id', 'doc_id', 'file_type', 'storage_path', 'file_size_bytes', ...UPDATABLE_KNOWLEDGE_FIELDS].join(', ')).eq('id', idRes.value).eq('brand_kit_id', brand_kit_id).maybeSingle();
    if (!existing) return toolError("Knowledge file not found in this brand kit", { code: "not_found" });

    const metaError = validateKnowledgeMetadata(args);
    if (metaError) return toolError(metaError, { code: "validation_error" });
    const patch: Record<string, unknown> = {};
    for (const key of UPDATABLE_KNOWLEDGE_FIELDS) if (args[key] !== undefined) patch[key] = args[key];
    // Replacing the body keeps doc_id and the row; only the stored bytes change.
    if (typeof args.content === "string") {
      if (!["markdown", "json"].includes(existing.file_type)) {
        return toolError("content can only replace markdown or json files. Upload binary replacements with create_knowledge_file_upload_url.", { code: "validation_error", field: "content" });
      }
      const bytes = new TextEncoder().encode(args.content);
      if (bytes.byteLength > INLINE_MAX_BYTES) return toolError("Inline content is limited to 5 MB.", { code: "file_too_large", field: "content" });
      // A preview must not touch storage: the upload below overwrites the file in place.
      if (args.dry_run === true) {
        return dryRunPreview("user_knowledge_file_uploads", existing, { ...patch, file_size_bytes: bytes.byteLength }, { content_replaced: true });
      }
      const { error: upErr } = await supabaseAdmin.storage.from('user-knowledge-files')
        .upload(existing.storage_path, bytes, { contentType: existing.file_type === "json" ? "application/json" : "text/markdown", upsert: true });
      if (upErr) return toolError(`Storage upload failed: ${upErr.message}`, { code: "db_error", retryable: true });
      patch.file_size_bytes = bytes.byteLength;
    }
    if (Object.keys(patch).length === 0) return toolError("Provide at least one field to update.", { code: "validation_error" });
    if (args.dry_run === true) return dryRunPreview("user_knowledge_file_uploads", existing, patch);
    const { data: row, error } = await supabaseAdmin.from('user_knowledge_file_uploads').update(patch).eq('id', existing.id)
      .select('id, title, doc_id, file_type, storage_path, file_size_bytes, updated_at').single();
    if (error) return toolError(`Database error: ${error.message}`, { code: "db_error", retryable: true });
    await recordAuditFields(supabaseAdmin, ctx.requestId, { operation: "update", resource_type: "user_knowledge_file_uploads", resource_id: existing.id, before_state: existing, after_state: row, was_dry_run: false });
    return { content: [{ type: "text", text: JSON.stringify({ success: true, file: row, doc_id_preserved: row?.doc_id === existing.doc_id }, null, 2) }] };
  },

  list_logo_assets: async (ctx) => {
    const { args, userId, supabaseAdmin, scopes } = ctx;
          const { brand_kit_id } = args;
          if (!brand_kit_id) return toolError("brand_kit_id is required", { code: "validation_error", recovery: "Pass the UUID returned by list_brand_kits as the brand_kit_id argument." });
          const hasAccess = await verifyBrandKitAccess(brand_kit_id, userId, supabaseAdmin);
          if (!hasAccess) return toolError("Access denied to this brand kit", { code: "access_denied", recovery: ACCESS_DENIED_RECOVERY });
          const { data, error } = await supabaseAdmin.from('brand_kit_logo_assets')
            .select('id, asset_key, label, url, description, long_description, usage_guidelines, image_width, image_height, file_type, is_default, sort_order, created_at')
            .eq('brand_kit_id', brand_kit_id)
            .is('archived_at', null)
            .eq('exclude_from_agent_context', false)
            .order('sort_order', { ascending: true });
          if (error) return toolError(`Database error: ${error.message}`, { code: "db_error", retryable: true });
          return { content: [{ type: "text", text: JSON.stringify(data || [], null, 2) }] };
  },

  get_logo_asset: async (ctx) => {
    const { args, userId, supabaseAdmin, scopes } = ctx;
          const { asset_id: rawAssetId } = args;
          const assetRes = validateUuidParam(rawAssetId, 'asset_id');
          if (!('ok' in assetRes)) return assetRes;
          const asset_id = assetRes.value;
    
          const { data, error } = await supabaseAdmin
            .from('brand_kit_logo_assets')
            .select('*')
            .eq('id', asset_id)
            .maybeSingle();
    
          if (error) return toolError(`Database error: ${error.message}`, { code: "db_error", retryable: true });
          if (!data) return toolError("Asset not found", { code: "not_found", recovery: "Verify the asset_id by calling list_logo_assets for the relevant brand kit." });
    
          const hasAccess = await verifyBrandKitAccess(data.brand_kit_id, userId, supabaseAdmin);
          if (!hasAccess) return toolError("Access denied to this brand kit", { code: "access_denied", recovery: ACCESS_DENIED_RECOVERY });
          const hidden = hiddenRecordError(data, "get_logo_asset");
          if (hidden) return hidden;
    
          return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
  },

  list_knowledge_files: async (ctx) => {
    const { args, userId, supabaseAdmin, scopes } = ctx;
          const { brand_kit_id, category, platform_context, tags } = args as {
            brand_kit_id?: string; category?: string; platform_context?: string; tags?: string[];
          };
          if (!brand_kit_id) return toolError("brand_kit_id is required", { code: "validation_error", recovery: "Pass the UUID returned by list_brand_kits as the brand_kit_id argument." });
          const hasAccess = await verifyBrandKitAccess(brand_kit_id, userId, supabaseAdmin);
          if (!hasAccess) return toolError("Access denied to this brand kit", { code: "access_denied", recovery: ACCESS_DENIED_RECOVERY });
          let query = supabaseAdmin
            .from('user_knowledge_file_uploads')
            .select('id, title, original_file_name, description, relevance_hint, file_type, tags, category, sensitivity, department, version, source, platform_context, created_at')
            .eq('brand_kit_id', brand_kit_id)
            .is('archived_at', null)
            .eq('exclude_from_agent_context', false)
            .order('created_at', { ascending: false });
          if (category) query = query.eq('category', category);
          if (platform_context) query = query.eq('platform_context', platform_context);
          const { data, error } = await query;
          if (error) return toolError(`Database error: ${error.message}`, { code: "db_error", retryable: true });
          // Post-filter by tags (jsonb ANY-match) since PostgREST jsonb array overlap is awkward
          let filtered = data ?? [];
          if (Array.isArray(tags) && tags.length) {
            const wanted = tags.map((t) => String(t).toLowerCase());
            filtered = filtered.filter((row: Record<string, unknown>) => {
              const rowTags = Array.isArray(row.tags) ? (row.tags as unknown[]).map((t) => String(t).toLowerCase()) : [];
              return wanted.some((w) => rowTags.includes(w));
            });
          }
          return { content: [{ type: "text", text: JSON.stringify(filtered, null, 2) }] };
  },

  get_knowledge_file: async (ctx) => {
    const { args, userId, supabaseAdmin, scopes } = ctx;
          const { file_id: rawFileId } = args;
          const fileRes = validateUuidParam(rawFileId, 'file_id');
          if (!('ok' in fileRes)) return fileRes;
          const file_id = fileRes.value;
          const { data, error } = await supabaseAdmin.from('user_knowledge_file_uploads').select('*').eq('id', file_id).maybeSingle();
          if (error) return toolError(`Database error: ${error.message}`, { code: "db_error", retryable: true });
          if (!data) return toolError("Knowledge file not found", { code: "not_found", recovery: "Verify the file_id by calling list_knowledge_files for the relevant brand kit." });
          const hasAccess = await verifyBrandKitAccess(data.brand_kit_id, userId, supabaseAdmin);
          if (!hasAccess) return toolError("Access denied to this knowledge file", { code: "access_denied", recovery: ACCESS_DENIED_RECOVERY });
          const hidden = hiddenRecordError(data, "get_knowledge_file");
          if (hidden) return hidden;
    
          let file_content: string | null = null;
          if (data.extracted_data) {
            file_content = typeof data.extracted_data === 'string' ? data.extracted_data : JSON.stringify(data.extracted_data);
          } else if (data.storage_path && (data.file_type === 'markdown' || data.file_type === 'json')) {
            const { data: fileBlob, error: downloadError } = await supabaseAdmin.storage
              .from('user-knowledge-files')
              .download(data.storage_path);
            if (!downloadError && fileBlob) {
              file_content = await fileBlob.text();
            }
          }
    
          const result = { ...data, file_content };
          return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  },

  upload_knowledge_file: async (ctx) => {
    const { args, userId, supabaseAdmin, scopes } = ctx;
          if (!scopes.includes(WRITE_SCOPE)) {
            return toolError(`This tool requires the '${WRITE_SCOPE}' scope. Mint a new API key with write access to use it.`, { code: "scope_denied", recovery: SCOPE_DENIED_RECOVERY(WRITE_SCOPE) });
          }
          const {
            brand_kit_id,
            title,
            original_file_name,
            file_type,
            content,
            description,
            relevance_hint,
            tags,
            department,
            category,
            platform_context,
            sensitivity,
            audience,
            version,
            source,
            attribution,
            related_projects,
          } = args as Record<string, string | undefined>;
          if (!brand_kit_id || !title || !file_type || !content) {
            return toolError("brand_kit_id, title, file_type, and content are required", { code: "validation_error" });
          }
          if (typeof original_file_name !== 'string' || !original_file_name.trim()) {
            return toolError("original_file_name is required and must be a non-empty string (e.g. 'brand-guidelines.pdf').", { code: "validation_error", recovery: "Pass the original source filename, including its extension, as `original_file_name`." });
          }
          const metaError = validateKnowledgeMetadata(args as Record<string, unknown>);
          if (metaError) return toolError(metaError, { code: "validation_error" });
          if (!KNOWLEDGE_FILE_TYPES.includes(file_type)) {
            return toolError(`file_type must be one of: ${KNOWLEDGE_FILE_TYPES.join(", ")}`, { code: "validation_error", field: "file_type" });
          }
          // Base64 inflates by ~4/3; reject before decoding anything large.
          if (content.length > Math.ceil(INLINE_MAX_BYTES * 4 / 3) + 16) {
            return toolError(`Inline uploads are limited to 5 MB. Use create_knowledge_file_upload_url for files up to 25 MB.`, { code: "file_too_large", field: "content", recovery: "Call create_knowledge_file_upload_url, PUT the bytes to the returned upload_url, and the file row is already created." });
          }
          const hasAccess = await verifyBrandKitAccess(brand_kit_id, userId, supabaseAdmin);
          if (!hasAccess) return toolError("Access denied to this brand kit", { code: "access_denied", recovery: ACCESS_DENIED_RECOVERY });
          const mcpWriteGate = await assertBrandKitMcpWriteAllowed(brand_kit_id, userId, supabaseAdmin);
          if (mcpWriteGate) return mcpWriteGate;
          const confirmGate = await assertMcpWriteConfirmation(args, userId, supabaseAdmin);
          if (confirmGate) return confirmGate;
    
          let bytes: Uint8Array;
          let mime: string;
          let extension: string;
          if (BINARY_TYPES[file_type]) {
            try {
              const binary = atob(content);
              bytes = new Uint8Array(binary.length);
              for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
            } catch {
              return toolError("content must be base64-encoded for pdf uploads", { code: "validation_error", recovery: "Encode the PDF binary as base64 (without truncation) before passing it as the `content` argument." });
            }
            mime = BINARY_TYPES[file_type].mime;
            extension = BINARY_TYPES[file_type].ext;
          } else if (file_type === 'json') {
            bytes = new TextEncoder().encode(content);
            mime = 'application/json';
            extension = 'json';
          } else {
            bytes = new TextEncoder().encode(content);
            mime = 'text/markdown';
            extension = 'md';
          }
    
          if ((args as Record<string, unknown>).dry_run === true) {
            return dryRunPreview("user_knowledge_file_uploads (insert)", null, {
              title, original_file_name: original_file_name.trim(), file_type, file_size_bytes: bytes.byteLength,
              description: description ?? null, relevance_hint: relevance_hint ?? null, tags: Array.isArray(tags) ? tags : [],
              department: department ?? null, category: category ?? null, platform_context: platform_context ?? null,
              sensitivity: sensitivity ?? null, audience: audience ?? null, version: version ?? null,
              attribution: attribution ?? null, related_projects: Array.isArray(related_projects) ? related_projects : null,
            });
          }

          const safeTitle = title.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'untitled';
          const now = new Date();
          const storagePath = `${brand_kit_id}/${userId}/mcp/${now.getFullYear()}/${String(now.getMonth() + 1).padStart(2, '0')}/${Date.now()}-${safeTitle}.${extension}`;
          // Mirror the app's KnowledgeFileUploadWizard doc-id format (DOC-YYYY-MM-XXXX) so
          // MCP-uploaded files participate in the same doc-id system as UI uploads.
          const docId = `DOC-${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${Math.random().toString(36).substring(2, 6).toUpperCase()}`;

          const { error: uploadError } = await supabaseAdmin.storage
            .from('user-knowledge-files')
            .upload(storagePath, bytes, { contentType: mime, upsert: false });
          if (uploadError) return toolError(`Storage upload failed: ${uploadError.message}`, { code: "db_error", retryable: true });
    
          const { data: row, error: insertError } = await supabaseAdmin
            .from('user_knowledge_file_uploads')
            .insert({
              brand_kit_id,
              user_id: userId,
              title,
              original_file_name: original_file_name.trim(),
              description: description ?? null,
              relevance_hint: relevance_hint ?? null,
              file_type,
              storage_path: storagePath,
              tags: Array.isArray(tags) ? tags : [],
              department: department ?? null,
              category: category ?? null,
              platform_context: platform_context ?? null,
              sensitivity: sensitivity ?? null,
              audience: audience ?? null,
              version: version ?? null,
              attribution: attribution ?? null,
              related_projects: Array.isArray(related_projects) ? related_projects : null,
              file_size_bytes: bytes.byteLength,
              source: source ?? 'mcp',
              doc_id: docId,
              // Defaults to false: MCP uploads are user-directed. Agents set true when they wrote the metadata.
              is_ai_generated_metadata: (args as Record<string, unknown>).is_ai_generated_metadata === true,
            })
            .select('id, title, doc_id, file_type, storage_path, created_at')
            .single();
    
          if (insertError) {
            await supabaseAdmin.storage.from('user-knowledge-files').remove([storagePath]);
            return toolError(`Database insert failed: ${insertError.message}`, { code: "db_error", retryable: true });
          }
    
          return { content: [{ type: "text", text: JSON.stringify({ success: true, file: row }, null, 2) }] };
  },
};
