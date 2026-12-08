/**
 * MCP 3.0 handlers with no 2.x tool behind them. Each is reachable only
 * through a 3.0 tool (a router action, or a tool of its own), never by its
 * internal name from a client:
 *
 *   create_customer_quote             manage_customer_quote action=create
 *   extract_review_quotes             manage_customer_quote action=create_from_review
 *   set_platform_expression_overrides update_brand_kit expression.platform_overrides
 *   create_visual_asset_upload       manage_visual_asset action=create_upload_url
 *   finalize_visual_asset_upload     manage_visual_asset action=finalize
 *   cancel_visual_asset_upload       manage_visual_asset action=cancel
 *   review_records                    review_records (its own tool)
 *   get_run                           get_run (its own read tool)
 *   list_visual_assets                get_brand_kit sections=["visual_assets"]
 *   list_review_sites                 get_brand_kit sections=["reviews"]
 *
 * Every write runs the gates the 2.x writes run, in the same order: section
 * scope, kit membership, MCP write permission, confirmation, audit fields.
 */
import type { ToolHandler, ToolHandlerContext, ToolHandlerResult } from "./types.ts";
import { toolError } from "../tool-errors.ts";
import type { ToolErrorCode } from "../../_shared/mcp/tool-errors.ts";
import { assertBrandKitMcpWriteAllowed, assertMcpWriteConfirmation, validateUuidParam } from "../validation.ts";
import { assertBrandKitSectionScope } from "../scope-gate.ts";
import { requireBrandKitReadAccess, jsonContent } from "./access-helpers.ts";
import { listReviewSites } from "./section-read-handlers.ts";
import { recordAuditFields } from "../audit.ts";
import { verifyBrandKitAccess } from "../brand-access.ts";
import { requireCompetitorConfirmation } from "../competitor-validation.ts";
import { callInternalFunction, internalRateLimitError } from "./internal-call.ts";
import { OVERRIDABLE_EXPRESSION_FIELDS } from "./platform-expression.ts";
import { checkQuote, quoteVerification, type SourcePage, sourceText } from "../../_shared/customer-evidence-gate.ts";
import {
  type FileSource,
  parseSourceUrl,
  QUOTE_URL_CHECK_CREDITS,
  quoteSourceDeps,
  READABLE_KNOWLEDGE_FILE_TYPES,
  readKnowledgeFileSource,
  recordQuoteEvidence,
  sourceKindForUrl,
  TEXT_KNOWLEDGE_FILE_TYPES,
} from "./quote-source.ts";
import {
  buildSourceLocator,
  EVIDENCE_SOURCE_KINDS,
  type EvidenceSourceKind,
  isEvidenceSourceKind,
  normalizeCallTime,
  pageOfQuote,
} from "../../_shared/evidence-sources.ts";
import { verbatimCheck, VERBATIM_CHECK_VERSION } from "../../_shared/verbatim-check.ts";
import { decideApproval, reviewSourceText } from "../../_shared/review-quotes.ts";
import { viewAgentRun, type AgentRunRow } from "../../_shared/agent-run-view.ts";
import { BRAND_KIT_WRITE_SCOPE } from "../constants.ts";
import { hasBrandKitSectionWrite, type BrandKitWriteSection } from "../../_shared/mcp-scopes.ts";
import {
  cancelVisualAssetUpload,
  finalizeVisualAssetUpload,
  reserveVisualAssetUpload,
  type UploadResult,
  VISUAL_ASSET_TYPES,
} from "../../_shared/visual-asset-upload.ts";
import { mediaFamily } from "../../_shared/visual-asset-files.ts";
import { generationOf, normalizeGenerationRecord } from "../../_shared/visual-asset-generation.ts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Scope, kit membership, MCP write permission and confirmation. Returns the kit id or the first gate's error. */
async function writeGates(ctx: ToolHandlerContext, section: BrandKitWriteSection): Promise<string | ToolHandlerResult> {
  const scopeDenied = assertBrandKitSectionScope(ctx.scopes, section);
  if (scopeDenied) return scopeDenied;
  const kitId = String(ctx.args.brand_kit_id ?? "");
  const read = await requireBrandKitReadAccess(kitId, ctx.userId, ctx.supabaseAdmin);
  if (read) return read;
  const write = await assertBrandKitMcpWriteAllowed(kitId, ctx.userId, ctx.supabaseAdmin);
  if (write) return write;
  const confirm = await assertMcpWriteConfirmation(ctx.args, ctx.userId, ctx.supabaseAdmin);
  if (confirm) return confirm;
  return kitId;
}

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {});

// ------------------------------------------------------------------ quotes

export const CREATE_QUOTE_FIELDS = ["quote", "company_profile_id", "speaker_name", "speaker_role", "source_url", "knowledge_file_id", "external_ref", "source_kind", "call_time", "speaker_linkedin_url", "speaker_email", "company_domain", "audience_id"] as const;
const QUOTE_MAX = 2000;

/**
 * Where a created quote may say it came from, by the source it cites. A URL is
 * a web page, a PDF or a review page; a Knowledge File is a document, a call
 * transcript or an email; a recorder reference with no stored text is a call
 * or an email. "manual" is a person typing a quote in the app, never MCP.
 */
export const QUOTE_SOURCE_KINDS_BY_SOURCE = {
  source_url: ["web_page", "pdf", "review"],
  knowledge_file_id: ["document", "call", "email"],
  external_ref: ["call", "email"],
} as const satisfies Record<string, readonly EvidenceSourceKind[]>;
/** "plaud:<file id>", "gong:<call id>": a recorder's own reference to the call. */
export const EXTERNAL_REF_RE = /^[a-z][a-z0-9_-]{1,30}:[A-Za-z0-9._:/-]{1,200}$/;

/**
 * Arguments manage_customer_quote create refuses by name, with the reason
 * quoted back ([4.1]). The server reads the source itself and never trusts
 * text an assistant pastes in; MCP has no "human verified" option, because
 * human verification is a person's action in the app (D-20261027-cfed).
 */
export const REFUSED_QUOTE_ARGS: Record<string, string> = Object.fromEntries([
  ...["source_text", "source_content", "source_markdown", "page_text", "page_content", "document_text", "excerpt", "context"].map((k) => [
    k,
    `${k} is not accepted: the server reads source_url (or knowledge_file_id) itself and checks the quote against that. Source text an assistant supplies is never trusted.`,
  ]),
  ...["transcript", "transcript_text", "call_transcript", "call_notes"].map((k) => [
    k,
    `${k} is not accepted: attach the transcript as a text or markdown knowledge file (manage_knowledge_file) and cite it as knowledge_file_id with source_kind: "call"; the server reads it and checks the quote. Transcript text an assistant supplies is never trusted.`,
  ]),
  ...["verified", "human_verified", "verified_by_human", "is_verified", "approved", "approve", "approval_source", "status", "approved_by"].map((k) => [
    k,
    `${k} is not accepted: MCP has no verified or approval option. A quote is approved by the server's own check of its source, or by a person in the app.`,
  ]),
]);

/** For a caller that reaches the handler without the router's argument check. */
function refusedQuoteArgs(args: Record<string, unknown>): ToolHandlerResult | null {
  const bad = Object.keys(args).filter((k) => k in REFUSED_QUOTE_ARGS);
  if (bad.length === 0) return null;
  return toolError(`${REFUSED_QUOTE_ARGS[bad[0]]} Valid arguments: ${CREATE_QUOTE_FIELDS.join(", ")}.`, {
    code: "validation_error",
    field: bad[0],
    data: { refused_arguments: bad, valid_arguments: [...CREATE_QUOTE_FIELDS] },
  });
}

/** The approval rule for a created quote, as the tool and the dry run state it. */
export const QUOTE_APPROVAL_RULE =
  "It is approved by the system when it is word for word in the source, the speaker's full name is within 300 characters of it (in a call transcript: the speaker holds the turn the quote is in) and the speaker's role is stated in the source; otherwise it is saved as proposed for a person to review.";

export const EXTRACT_QUOTE_FIELDS = ["review_ids", "limit", "force"] as const;
export const MAX_WAIT_REVIEW_IDS = 20;

// ------------------------------------------------------------------ visual assets

export const CREATE_VISUAL_UPLOAD_FIELDS = ["file_name", "mime_type", "size_bytes", "asset_type"] as const;
export const FINALIZE_VISUAL_UPLOAD_FIELDS = ["path", "mime_type", "asset_type", "title", "description", "tags", "product_id", "is_private", "generation"] as const;
export const CANCEL_VISUAL_UPLOAD_FIELDS = ["path"] as const;
export { VISUAL_ASSET_TYPES };

/** The shared steps' reason codes, mapped onto MCP error codes, with what to do next. */
const UPLOAD_ERRORS: Record<string, { code: ToolErrorCode; recovery: string }> = {
  unsupported_type: { code: "validation_error", recovery: "Visual assets take images, video and audio. Send documents to manage_knowledge_file." },
  content_mismatch: { code: "validation_error", recovery: "The file was removed. Send mime_type that matches the file (MP4 is video/mp4) and upload again." },
  storage_limit_kit: { code: "quota_exceeded", recovery: "The brand kit is out of storage. Archive unused assets or upgrade the plan." },
  storage_limit_account: { code: "quota_exceeded", recovery: "The account is out of storage. Archive unused assets or upgrade the plan." },
  object_missing: { code: "validation_error", recovery: "PUT the bytes to upload_url first, then call finalize again with the same path." },
  already_finalized: { code: "validation_error", recovery: "The asset is saved. Archive it with archive_records to remove it." },
  forbidden: { code: "access_denied", recovery: "Use the path create_upload_url returned for this brand kit." },
  not_found: { code: "not_found", recovery: "Check brand_kit_id with list_brand_kits." },
  file_too_large: { code: "file_too_large", recovery: "Visual assets can be up to 2 GB each. Compress or trim the file, or ask for a larger file size limit." },
};

/** Maps a shared upload step's result to a tool result. */
function uploadResult(result: UploadResult, extra: Record<string, unknown> = {}): ToolHandlerResult {
  if (result.ok) return jsonContent({ success: true, ...result.data, ...extra });
  const known = result.error_code ? UPLOAD_ERRORS[result.error_code] : undefined;
  return toolError(result.error, {
    code: known?.code ?? "validation_error",
    recovery: known?.recovery,
    data: { reason: result.error_code ?? null, ...(result.extra ?? {}) },
  });
}

// ------------------------------------------------------------------ review_records

export const REVIEW_RECORD_TYPES = ["customer_quote", "competitor_suggestion", "social_post", "proposal"] as const;
export const REVIEW_DECISIONS = ["approve", "reject"] as const;
export const MAX_REVIEW_IDS = 50;

/** Section each proposal's target table belongs to; anything else needs full brand_kit:write. */
const PROPOSAL_TABLE_SECTION: Record<string, BrandKitWriteSection> = {
  brand_kit_competitors: "competitors",
  brand_kit_objections: "audience",
  brand_kit_objection_links: "audience",
  brand_kit_objection_evidence: "audience",
  brand_kit_attack_angles: "audience",
  brand_kit_anti_slop_rules: "governance",
  brand_kit_core: "core",
  brand_kit_expression: "expression",
  brand_kit_governance: "governance",
  brand_kit_personality: "personality",
  brand_kit_products: "products",
  brand_kit_target_audience: "audience",
  brand_kit_company_profiles: "audience",
  brand_kit_personas: "personas",
};

export const HUMAN_APPROVAL_MESSAGE =
  "A person must approve this in the Brand Kit OS app. Assistants can reject items waiting for review, but can approve only an item that passes a machine check (a customer quote found word for word in its linked review), and that approval is recorded as the system's, not the assistant's.";

type Outcome = { id: string; outcome: "approved" | "rejected" | "refused" | "not_found" | "not_pending"; reason?: string };

function quoteReviewOf(row: Record<string, unknown>) {
  return Boolean(row.review_id) && row.review_span_start !== null && row.review_span_start !== undefined;
}

/**
 * The machine check an MCP approval may rest on: the quote's text is still
 * verbatim in its linked review and every auto-approval condition holds
 * (rating, attribution, sentiment). Same functions extract-review-quotes and
 * decideQuoteEdit use, so an assistant can approve exactly what the system
 * itself would approve, and nothing else.
 */
async function quoteMachineApproval(ctx: ToolHandlerContext, row: Record<string, unknown>) {
  if (!quoteReviewOf(row)) return { ok: false as const, reason: "not_linked_to_a_review" };
  const { data: review } = await ctx.supabaseAdmin
    .from("brand_kit_review_site_reviews").select("title, content, rating").eq("id", row.review_id).maybeSingle();
  if (!review) return { ok: false as const, reason: "linked_review_missing" };
  const source = reviewSourceText({ title: review.title ?? null, content: String(review.content ?? "") });
  const check = verbatimCheck(String(row.quote ?? ""), source);
  const prev = obj(row.verification);
  const sentiment = typeof prev.model_sentiment === "string" ? prev.model_sentiment : null;
  const rating = review.rating === null || review.rating === undefined ? null : Number(review.rating);
  const decision = decideApproval({ check, source, rating, sentiment });
  if (decision.status !== "approved") return { ok: false as const, reason: decision.pending_reasons.join(", ") || "machine_check_failed" };
  const span = check.matched_span;
  return {
    ok: true as const,
    patch: {
      status: "approved",
      approval_source: "system_verbatim",
      approved_by: null,
      approved_at: new Date().toISOString(),
      review_span_start: span ? span.start : null,
      review_span_end: span ? span.end : null,
      verification: {
        ...prev,
        checker: "verbatimCheck",
        checker_version: VERBATIM_CHECK_VERSION,
        verbatim: true,
        reason: check.reason,
        pending_reasons: [],
        approved_via: "mcp_review_records",
        approval_requested_by: ctx.userId,
      },
    },
  };
}

/** Saves a created quote and answers with what was checked. A failed insert refunds a charged read. */
async function insertQuote(
  ctx: ToolHandlerContext,
  kit: string,
  row: Record<string, unknown>,
  out: { source: Record<string, unknown>; check: Record<string, unknown>; note: string; credits_charged?: number; onError?: () => Promise<void> },
): Promise<ToolHandlerResult> {
  const { data, error } = await ctx.supabaseAdmin.from("brand_kit_testimonials").insert(row).select().single();
  if (error) {
    if (out.onError) await out.onError();
    if ((error as { code?: string }).code === "23505") {
      return toolError("This quote is already saved in this brand kit.", {
        code: "validation_error",
        field: "quote",
        recovery: "Find it with get_brand_kit sections: [\"customer_quotes\"] and filter include_proposed: true.",
      });
    }
    return toolError(`Database error: ${error.message}`, { code: "db_error", retryable: true });
  }
  await recordAuditFields(ctx.supabaseAdmin, ctx.requestId, { operation: "create", resource_type: "brand_kit_testimonials", resource_id: data?.id ?? null, before_state: null, after_state: data, was_dry_run: false });
  return jsonContent({
    success: true,
    data,
    check: out.check,
    source: out.source,
    ...(out.credits_charged !== undefined ? { credits_charged: out.credits_charged } : {}),
    note: out.note,
  });
}

export const v3NewHandlers: Record<string, ToolHandler> = {
  list_review_sites: listReviewSites,
  /**
   * A quote an assistant read somewhere, checked by the server against the
   * source it cites ([4.1], customer-evidence decision log in tasks/). The server
   * reads the source itself (source_url through Firecrawl; a file attached to
   * the kit from storage, a PDF through our own parser) and runs the
   * customer-detection checks: verbatim in that source, speaker named within
   * 300 characters (in a call transcript: holding the turn the quote is in),
   * role stated. All pass: approved by the system (approval_source
   * system_verbatim, approved_by null), stored in the source's own wording.
   * Anything else: proposed, with the reasons, for a person to review. Pasted
   * source or transcript text and "verified" flags are refused by name
   * (REFUSED_QUOTE_ARGS), here and in the router.
   *
   * Every quote says where it came from (source_kind) and, when the server
   * read the source, points at a stored copy of it (evidence_source_id) and
   * the span inside it (source_locator: #c=, #p=, #t=). A call known only by
   * a recorder reference (external_ref, no stored transcript) is saved
   * proposed with transcript_not_stored: nothing was read, so nothing was
   * checked.
   *
   * A URL check spends one Firecrawl scrape, so it follows the credit-job
   * contract: dry_run (free, nothing fetched) and then confirm: true.
   */
  create_customer_quote: async (ctx) => {
    const a = ctx.args;
    const refused = refusedQuoteArgs(a);
    if (refused) return refused;
    const sourceUrlRaw = str(a.source_url);
    const fileId = str(a.knowledge_file_id);
    const externalRef = str(a.external_ref);
    if (sourceUrlRaw && fileId) {
      return toolError("Send one source: source_url or knowledge_file_id, not both.", { code: "validation_error", field: "source_url" });
    }
    if (sourceUrlRaw && externalRef) {
      return toolError("external_ref names a call or email; a web page is cited with source_url alone.", { code: "validation_error", field: "external_ref" });
    }
    if (!sourceUrlRaw && !fileId && !externalRef) {
      return toolError("A source is required: source_url (the public page or PDF the quote is on), knowledge_file_id (a document or call transcript attached to this kit), or external_ref (a call recorder's reference, when no transcript is stored). The server reads it and checks the quote.", {
        code: "validation_error",
        field: "source_url",
        recovery: "Pass source_url, or attach the document or transcript with manage_knowledge_file and pass its id as knowledge_file_id.",
      });
    }
    const sourceUrl = sourceUrlRaw ? parseSourceUrl(sourceUrlRaw) : null;
    if (sourceUrlRaw && !sourceUrl) {
      return toolError("source_url must be an http(s) URL.", { code: "validation_error", field: "source_url" });
    }
    if (fileId && !UUID_RE.test(fileId)) {
      return toolError("knowledge_file_id must be a knowledge file UUID (get_brand_kit sections: [\"knowledge_files\"]).", { code: "validation_error", field: "knowledge_file_id" });
    }
    if (externalRef && !EXTERNAL_REF_RE.test(externalRef)) {
      return toolError("external_ref must be '<recorder>:<id>', for example plaud:3f2a9c.", { code: "validation_error", field: "external_ref" });
    }

    // Where the quote came from: given, or inferred from the source cited.
    const sourceArg = sourceUrl ? "source_url" : fileId ? "knowledge_file_id" : "external_ref";
    const allowedKinds: readonly EvidenceSourceKind[] = QUOTE_SOURCE_KINDS_BY_SOURCE[sourceArg];
    const kindArg = a.source_kind === undefined || a.source_kind === null ? null : a.source_kind;
    if (kindArg !== null && !isEvidenceSourceKind(kindArg)) {
      return toolError(`source_kind must be one of: ${EVIDENCE_SOURCE_KINDS.filter((k) => k !== "manual").join(", ")}.`, { code: "validation_error", field: "source_kind" });
    }
    const sourceKind: EvidenceSourceKind = kindArg ??
      (sourceUrl ? (sourceKindForUrl(sourceUrl) === "pdf" ? "pdf" : "web_page") : fileId ? (externalRef ? "call" : "document") : "call");
    if (!allowedKinds.includes(sourceKind)) {
      return toolError(`source_kind '${sourceKind}' does not fit a ${sourceArg} source; use one of: ${allowedKinds.join(", ")}.`, {
        code: "validation_error",
        field: "source_kind",
        ...(sourceKind === "manual" ? { recovery: "manual means a person typed the quote in the app. A quote saved over MCP cites the source it was read from." } : {}),
      });
    }
    let callTime: string | null = null;
    if (a.call_time !== undefined && a.call_time !== null) {
      if (sourceKind !== "call") return toolError("call_time applies only to source_kind: \"call\".", { code: "validation_error", field: "call_time" });
      callTime = normalizeCallTime(a.call_time);
      if (!callTime) return toolError("call_time must be mm:ss or h:mm:ss, the time into the call where the quote is said.", { code: "validation_error", field: "call_time" });
    }

    // A URL check spends a scrape: preview first, then confirm, never both.
    if (sourceUrl) {
      const confirmErr = requireCompetitorConfirmation(a);
      if (confirmErr) return confirmErr;
    }
    const kit = await writeGates(ctx, "audience");
    if (typeof kit !== "string") return kit;
    const quote = str(a.quote);
    if (!quote) return toolError("quote is required and must be non-empty text.", { code: "validation_error", field: "quote" });
    if (quote.length > QUOTE_MAX) return toolError(`quote is longer than ${QUOTE_MAX} characters.`, { code: "validation_error", field: "quote" });
    const companyId = str(a.company_profile_id);
    if (!companyId || !UUID_RE.test(companyId)) {
      return toolError("company_profile_id is required: every quote belongs to a current customer.", {
        code: "validation_error",
        field: "company_profile_id",
        recovery: "Take the id from get_brand_kit sections: [\"customers\"].",
      });
    }
    const { data: customer } = await ctx.supabaseAdmin
      .from("brand_kit_company_profiles").select("id, name").eq("id", companyId).eq("brand_kit_id", kit).eq("profile_kind", "customer").maybeSingle();
    if (!customer) {
      return toolError("company_profile_id must be a current customer in this brand kit.", { code: "validation_error", field: "company_profile_id", recovery: "Take the id from get_brand_kit sections: [\"customers\"]." });
    }
    const row: Record<string, unknown> = {
      brand_kit_id: kit,
      quote,
      company_profile_id: companyId,
      company_name: customer.name ?? null,
      source: "mcp",
      source_url: sourceUrl ? sourceUrl.toString() : null,
      source_kind: sourceKind,
    };
    for (const f of ["speaker_name", "speaker_role", "speaker_linkedin_url", "speaker_email", "company_domain"]) {
      if (a[f] === undefined || a[f] === null) continue;
      const v = str(a[f]);
      if (!v) return toolError(`${f} must be a non-empty string.`, { code: "validation_error", field: f });
      row[f] = v;
    }
    if (a.audience_id !== undefined && a.audience_id !== null) {
      const aud = str(a.audience_id);
      if (!aud || !UUID_RE.test(aud)) return toolError("audience_id must be a UUID.", { code: "validation_error", field: "audience_id" });
      const { data: persona } = await ctx.supabaseAdmin.from("brand_kit_target_audience").select("id").eq("id", aud).eq("brand_kit_id", kit).maybeSingle();
      if (!persona) return toolError("audience_id must be a target audience persona in this brand kit.", { code: "validation_error", field: "audience_id" });
      row.audience_id = aud;
    }

    // Read the source. A file is read from storage (free); a URL is not
    // fetched on a dry run, because fetching is what costs.
    let page: SourcePage | null = null;
    let file: FileSource | null = null;
    let pdfPages: string[] | undefined;
    if (fileId) {
      const read = await readKnowledgeFileSource(ctx.supabaseAdmin, kit, fileId, { asTranscript: sourceKind === "call" });
      if (!read.ok) {
        const readable = sourceKind === "call" ? TEXT_KNOWLEDGE_FILE_TYPES : READABLE_KNOWLEDGE_FILE_TYPES;
        return toolError(read.message, {
          code: read.reason === "not_found" ? "not_found" : "validation_error",
          field: "knowledge_file_id",
          data: { reason: read.reason, ...(read.file_type !== undefined ? { file_type: read.file_type, readable_file_types: [...readable] } : {}) },
        });
      }
      page = read.page;
      file = read.file;
      pdfPages = read.pdf_pages;
      row.source_url = file.ref;
    }
    const source = sourceUrl
      ? { type: "url", url: sourceUrl.toString(), read_as: sourceKindForUrl(sourceUrl), source_kind: sourceKind }
      : file
      ? { type: "knowledge_file", knowledge_file_id: file.id, doc_id: file.doc_id, title: file.title, source_kind: sourceKind, ...(externalRef ? { external_ref: externalRef } : {}) }
      : { type: "external_ref", external_ref: externalRef, source_kind: sourceKind };
    const now = new Date().toISOString();

    // A call known only by its recorder's reference: nothing to read, so
    // nothing is checked and a person decides.
    if (!sourceUrl && !file) {
      const reason = sourceKind === "call" ? "transcript_not_stored" : "source_not_stored";
      Object.assign(row, {
        status: "proposed",
        approval_source: null,
        approved_by: null,
        approved_at: null,
        source_locator: buildSourceLocator({ time: callTime }),
        verification: {
          checker: "customer-evidence-gate",
          verbatim: null,
          external_ref: externalRef,
          created_at: now,
          created_by: ctx.userId,
          created_via: "mcp",
          invoked_by: "mcp",
          pending_reasons: [reason],
        },
      });
      if (ctx.args.dry_run === true) {
        await recordAuditFields(ctx.supabaseAdmin, ctx.requestId, { operation: "create", resource_type: "brand_kit_testimonials", resource_id: null, before_state: null, after_state: row, was_dry_run: true });
        return jsonContent({ dry_run: true, message: "Preview only. No transcript is stored, so the quote would be saved as proposed for a person to check; nothing was saved.", source, would_insert: row });
      }
      const evidence = await recordQuoteEvidence(ctx.supabaseAdmin, { brandKitId: kit, kind: sourceKind, externalRef });
      row.evidence_source_id = evidence?.id ?? null;
      if (!evidence) row.source_locator = null;
      return insertQuote(ctx, kit, row, {
        source,
        check: { verbatim: null, pending_reasons: [reason] },
        note: `Saved as status 'proposed': no transcript is stored for ${externalRef}, so the server could not check the quote. Attach the transcript as a text or markdown knowledge file and cite it as knowledge_file_id to have it checked.`,
      });
    }

    if (ctx.args.dry_run === true && sourceUrl) {
      await recordAuditFields(ctx.supabaseAdmin, ctx.requestId, { operation: "create", resource_type: "brand_kit_testimonials", resource_id: null, before_state: null, after_state: row, was_dry_run: true });
      return jsonContent({
        dry_run: true,
        message: "Preview only. The source was not fetched, no quote was saved and nothing was charged.",
        source,
        on_confirm: `The server reads the source (one Firecrawl scrape) and checks the quote. ${QUOTE_APPROVAL_RULE}`,
        credits_estimate: QUOTE_URL_CHECK_CREDITS,
        would_insert: row,
        next_call: { confirm: true },
      });
    }

    const reader = quoteSourceDeps();
    let charged = false;
    if (sourceUrl) {
      const charge = await reader.charge(ctx.supabaseAdmin, ctx.userId, kit);
      if (!charge.allowed) {
        return toolError(charge.message || "Not enough credits to read the source.", {
          code: "quota_exceeded",
          recovery: "Upgrade the plan or wait for the monthly credit refresh, or attach the document as a knowledge file and cite knowledge_file_id (free).",
        });
      }
      charged = true;
      const kind = sourceKindForUrl(sourceUrl);
      const markdown = await reader.scrape(sourceUrl.toString(), kind).catch(() => "");
      if (!markdown.trim()) {
        await reader.refund(ctx.supabaseAdmin, ctx.userId, kit);
        return toolError("The source could not be read: it returned no text. Nothing was saved and the credit was refunded.", {
          code: "validation_error",
          field: "source_url",
          retryable: true,
          recovery: "Check that source_url opens without a login or a form. For a gated case study, download it, attach it as a knowledge file and cite knowledge_file_id.",
        });
      }
      page = { url: sourceUrl.toString(), markdown, kind };
    }
    if (!page) return toolError("Internal error: no source was read.", { code: "internal_error" });

    const check = checkQuote({
      quote,
      speaker_name: row.speaker_name as string | undefined,
      speaker_role: row.speaker_role as string | undefined,
      source_url: page.url,
    }, [page]);
    const pendingReasons = check.approve ? [] : check.verbatim ? check.pending : [`not_verbatim:${check.reason}`];
    const verification: Record<string, unknown> = {
      ...quoteVerification(check, { modelQuote: quote, runId: null, invokedBy: "mcp", checkedAt: now }),
      source_url: sourceUrl ? sourceUrl.toString() : page.url,
      ...(file ? { source_file: { id: file.id, doc_id: file.doc_id, title: file.title, file_type: file.file_type } } : {}),
      ...(externalRef ? { external_ref: externalRef } : {}),
      created_at: now,
      created_by: ctx.userId,
      created_via: "mcp",
      pending_reasons: pendingReasons,
    };
    // The source's own wording, never the assistant's retyping.
    if (check.verbatim && check.canonical_quote) row.quote = check.canonical_quote;
    Object.assign(row, check.approve
      ? { status: "approved", approval_source: "system_verbatim", approved_by: null, approved_at: now, verification }
      : { status: "proposed", approval_source: null, approved_by: null, approved_at: null, verification });
    // Where in the source: the matched span, the PDF page, the call time
    // (given, or the turn's own timestamp).
    row.source_locator = buildSourceLocator({
      chars: check.span,
      page: pageOfQuote(pdfPages, String(row.quote)),
      time: sourceKind === "call" ? callTime ?? check.turn?.time ?? null : null,
    });

    if (ctx.args.dry_run === true) {
      // Only a file source reaches here: reading it is free, so the preview can show the outcome.
      await recordAuditFields(ctx.supabaseAdmin, ctx.requestId, { operation: "create", resource_type: "brand_kit_testimonials", resource_id: null, before_state: null, after_state: row, was_dry_run: true });
      return jsonContent({ dry_run: true, message: "Preview only. The attached file was read and the quote checked; nothing was saved.", source, would_insert: row });
    }
    // Keep what was read (decisions B1, B2). A span locates text only in a
    // stored copy, so without one the quote keeps no span.
    const evidence = await recordQuoteEvidence(ctx.supabaseAdmin, {
      brandKitId: kit,
      kind: sourceKind,
      url: sourceUrl ? sourceUrl.toString() : null,
      fileRef: file?.ref ?? null,
      externalRef,
      title: file?.title ?? null,
      text: sourceText(page),
    });
    row.evidence_source_id = evidence?.id ?? null;
    if (!evidence) row.source_locator = buildSourceLocator({ time: sourceKind === "call" ? callTime : null });
    return insertQuote(ctx, kit, row, {
      source,
      check: { verbatim: check.verbatim, speaker_near: check.speaker_near, role_stated: check.role_stated, pending_reasons: pendingReasons },
      onError: charged ? () => reader.refund(ctx.supabaseAdmin, ctx.userId, kit) : undefined,
      ...(sourceUrl ? { credits_charged: QUOTE_URL_CHECK_CREDITS } : {}),
      note: check.approve
        ? "Approved by the system: the quote, its speaker and the speaker's role were all found in the source. It counts as proof."
        : "Saved as status 'proposed': it waits for a person in the review queue and is not proof until approved. pending_reasons says why.",
    });
  },

  /**
   * Customer quotes from the kit's own stored reviews, by the
   * extract-review-quotes edge function (docs/REVIEW_QUOTE_PIPELINE.md). With
   * review_ids it runs inline (wait) and returns the quotes; without, it reads
   * up to `limit` unread reviews in the background and returns run_id.
   */
  extract_review_quotes: async (ctx) => {
    const a = ctx.args;
    const idRes = validateUuidParam(a.brand_kit_id, "brand_kit_id");
    if (!("ok" in idRes)) return idRes;
    const confirmErr = requireCompetitorConfirmation(a);
    if (confirmErr) return confirmErr;
    const scopeDenied = assertBrandKitSectionScope(ctx.scopes, "audience");
    if (scopeDenied) return scopeDenied;
    const hasAccess = await verifyBrandKitAccess(idRes.value, ctx.userId, ctx.supabaseAdmin);
    if (!hasAccess) return toolError("Access denied to this brand kit", { code: "access_denied" });
    const writeGate = await assertBrandKitMcpWriteAllowed(idRes.value, ctx.userId, ctx.supabaseAdmin);
    if (writeGate) return writeGate;

    let reviewIds: string[] | undefined;
    if (a.review_ids !== undefined) {
      if (!Array.isArray(a.review_ids) || a.review_ids.length === 0 || a.review_ids.length > MAX_WAIT_REVIEW_IDS || a.review_ids.some((x) => typeof x !== "string" || !UUID_RE.test(x))) {
        return toolError(`review_ids must be 1 to ${MAX_WAIT_REVIEW_IDS} review UUIDs.`, { code: "validation_error", field: "review_ids" });
      }
      reviewIds = a.review_ids as string[];
    }
    if (a.limit !== undefined && (typeof a.limit !== "number" || a.limit < 1)) {
      return toolError("limit must be a positive number.", { code: "validation_error", field: "limit" });
    }
    const body: Record<string, unknown> = {
      brandKitId: idRes.value,
      ...(reviewIds ? { reviewIds, wait: true } : {}),
      ...(typeof a.limit === "number" ? { limit: Math.trunc(a.limit) } : {}),
      ...(a.force === true ? { force: true } : {}),
    };
    if (a.dry_run === true) {
      const preview = await callInternalFunction("extract-review-quotes", { ...body, dryRun: true }, ctx.userId, { provenance: ctx.provenanceHeader });
      if (!preview.ok) return preview.status === 429 ? internalRateLimitError(preview) : toolError(preview.error, { code: preview.status === 403 ? "access_denied" : "validation_error", retryable: preview.status >= 500 });
      return jsonContent({ dry_run: true, message: "Preview only. No review read, no quote saved, nothing charged.", ...obj(preview.data.data), next_call: { confirm: true } });
    }
    const result = await callInternalFunction("extract-review-quotes", body, ctx.userId, { provenance: ctx.provenanceHeader });
    if (!result.ok) {
      if (result.status === 429) return internalRateLimitError(result);
      return toolError(result.error, { code: result.status === 402 || result.status === 403 ? "access_denied" : "internal_error", retryable: result.status >= 500 });
    }
    const data = obj(result.data.data);
    return jsonContent({
      success: true,
      ...data,
      next_step: reviewIds
        ? "Quotes with status 'approved' passed the verbatim check. Quotes with status 'proposed' wait for a person in the app; do not use them as proof."
        : "Extraction runs in the background. Poll get_run with run_id until done, then read get_brand_kit sections: [\"customer_quotes\"] with filter include_proposed: true.",
    });
  },

  /**
   * Per-platform voice overrides on social_profiles.expression_overrides, the
   * column PlatformExpressionDialog writes and get_brand_kit
   * sections=[platform_expressions] reads. Merged field by field; null clears
   * one field's override. The company profile wins when a platform has both,
   * matching the read path (platform-expression.ts fetchPlatformOverrides).
   */
  set_platform_expression_overrides: async (ctx) => {
    const kit = await writeGates(ctx, "expression");
    if (typeof kit !== "string") return kit;
    const overrides = ctx.args.platform_overrides;
    if (!overrides || typeof overrides !== "object" || Array.isArray(overrides) || Object.keys(overrides).length === 0) {
      return toolError("platform_overrides must be an object keyed by platform, e.g. { linkedin: { tone_of_voice: {...} } }.", { code: "validation_error", field: "platform_overrides" });
    }
    const allowed = OVERRIDABLE_EXPRESSION_FIELDS as readonly string[];
    const plan: Array<{ platform: string; row: Record<string, unknown>; next: Record<string, unknown> }> = [];
    for (const [platformRaw, fields] of Object.entries(overrides as Record<string, unknown>)) {
      const platform = platformRaw.toLowerCase().trim();
      if (!fields || typeof fields !== "object" || Array.isArray(fields)) {
        return toolError(`platform_overrides.${platformRaw} must be an object.`, { code: "validation_error", field: `platform_overrides.${platformRaw}` });
      }
      const bad = Object.keys(fields).filter((k) => !allowed.includes(k));
      if (bad.length > 0) {
        return toolError(`platform_overrides.${platformRaw} has fields a platform cannot override: ${bad.join(", ")}. Valid fields: ${allowed.join(", ")}.`, {
          code: "validation_error",
          field: `platform_overrides.${platformRaw}`,
          data: { invalid_fields: bad, valid_fields: [...allowed] },
        });
      }
      const { data: rows } = await ctx.supabaseAdmin
        .from("social_profiles").select("id, platform, profile_type, expression_overrides").eq("brand_kit_id", kit).eq("platform", platform).eq("is_disconnected", false);
      const list = (rows ?? []) as Array<Record<string, unknown>>;
      const row = list.find((r) => r.profile_type === "company") ?? list[0];
      if (!row) {
        return toolError(`This kit has no connected ${platform} profile to hold voice overrides.`, {
          code: "not_found",
          field: `platform_overrides.${platformRaw}`,
          recovery: "Add the profile in the app (or scrape_source with source: \"social_profile\"), then set its overrides.",
        });
      }
      const next = { ...obj(row.expression_overrides) };
      for (const [k, v] of Object.entries(fields as Record<string, unknown>)) {
        if (v === null) delete next[k];
        else next[k] = v;
      }
      plan.push({ platform, row, next });
    }
    if (ctx.args.dry_run === true) {
      await recordAuditFields(ctx.supabaseAdmin, ctx.requestId, { operation: "update", resource_type: "social_profiles", resource_id: null, before_state: Object.fromEntries(plan.map((p) => [p.platform, p.row.expression_overrides ?? null])), after_state: Object.fromEntries(plan.map((p) => [p.platform, p.next])), was_dry_run: true });
      return jsonContent({ dry_run: true, message: "Preview only. No overrides changed.", platforms: plan.map((p) => ({ platform: p.platform, profile_type: p.row.profile_type ?? null, from: p.row.expression_overrides ?? null, to: p.next })) });
    }
    const written: unknown[] = [];
    for (const p of plan) {
      const { data, error } = await ctx.supabaseAdmin.from("social_profiles").update({ expression_overrides: p.next }).eq("id", p.row.id).select("id, platform, profile_type, expression_overrides").single();
      if (error) return toolError(`Database error: ${error.message}`, { code: "db_error", retryable: true, data: { written_so_far: written } });
      written.push(data);
    }
    await recordAuditFields(ctx.supabaseAdmin, ctx.requestId, { operation: "update", resource_type: "social_profiles", resource_id: null, before_state: Object.fromEntries(plan.map((p) => [p.platform, p.row.expression_overrides ?? null])), after_state: Object.fromEntries(plan.map((p) => [p.platform, p.next])), was_dry_run: false });
    return jsonContent({ success: true, data: written });
  },

  review_records: async (ctx) => {
    const T = "review_records";
    const a = ctx.args;
    const recordType = a.record_type;
    if (typeof recordType !== "string" || !(REVIEW_RECORD_TYPES as readonly string[]).includes(recordType)) {
      return toolError(`record_type ${JSON.stringify(recordType)} is not valid. Valid values: ${REVIEW_RECORD_TYPES.join(", ")}.`, { code: "validation_error", tool: T, field: "record_type" });
    }
    const decision = a.decision;
    if (typeof decision !== "string" || !(REVIEW_DECISIONS as readonly string[]).includes(decision)) {
      return toolError(`decision ${JSON.stringify(decision)} is not valid. Valid values: ${REVIEW_DECISIONS.join(", ")}.`, { code: "validation_error", tool: T, field: "decision" });
    }
    const ids = a.ids;
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_REVIEW_IDS || ids.some((x) => typeof x !== "string" || !UUID_RE.test(x))) {
      return toolError(`ids must be 1 to ${MAX_REVIEW_IDS} record UUIDs.`, { code: "validation_error", tool: T, field: "ids" });
    }
    const note = a.note === undefined ? null : str(a.note);
    if (a.note !== undefined && (!note || note.length > 1000)) {
      return toolError("note must be non-empty text of at most 1,000 characters.", { code: "validation_error", tool: T, field: "note" });
    }
    const idList = [...new Set(ids as string[])];

    // Approval of anything without a machine check is refused before any
    // gate or read: no scope, role or setting lets an assistant stand in
    // for the person who has to look at it.
    if (decision === "approve" && recordType !== "customer_quote") {
      return toolError(HUMAN_APPROVAL_MESSAGE, {
        code: "access_denied",
        tool: T,
        field: "decision",
        recovery: recordType === "competitor_suggestion"
          ? "Ask the user to approve it in the app, or, with their go-ahead, add the competitor with manage_competitor action: \"accept_suggestions\" (spends 1 credit each)."
          : "Ask the user to approve it in the app. You may reject it here.",
        data: { record_type: recordType, human_approval_required: true },
      });
    }

    const section: BrandKitWriteSection = recordType === "customer_quote" ? "audience"
      : recordType === "competitor_suggestion" ? "competitors"
      : recordType === "social_post" ? "visuals"
      : "core"; // proposal: checked per row below
    const kit = recordType === "proposal" ? await (async () => {
      const kitId = String(a.brand_kit_id ?? "");
      const read = await requireBrandKitReadAccess(kitId, ctx.userId, ctx.supabaseAdmin);
      if (read) return read;
      const write = await assertBrandKitMcpWriteAllowed(kitId, ctx.userId, ctx.supabaseAdmin);
      if (write) return write;
      const confirm = await assertMcpWriteConfirmation(a, ctx.userId, ctx.supabaseAdmin);
      if (confirm) return confirm;
      return kitId;
    })() : await writeGates(ctx, section);
    if (typeof kit !== "string") return kit;
    const dryRun = a.dry_run === true;
    const now = new Date().toISOString();
    const results: Outcome[] = [];

    if (recordType === "customer_quote") {
      const { data } = await ctx.supabaseAdmin.from("brand_kit_testimonials").select("*").eq("brand_kit_id", kit).in("id", idList);
      const rows = new Map(((data ?? []) as Array<Record<string, unknown>>).map((r) => [String(r.id), r]));
      for (const id of idList) {
        const row = rows.get(id);
        if (!row || row.brand_kit_id !== kit) { results.push({ id, outcome: "not_found" }); continue; }
        if (row.status !== "proposed") { results.push({ id, outcome: "not_pending", reason: `status is ${row.status}` }); continue; }
        let patch: Record<string, unknown>;
        if (decision === "approve") {
          const machine = await quoteMachineApproval(ctx, row);
          if (!machine.ok) { results.push({ id, outcome: "refused", reason: `${machine.reason}. ${HUMAN_APPROVAL_MESSAGE}` }); continue; }
          patch = machine.patch;
        } else {
          patch = {
            status: "rejected",
            approval_source: null,
            approved_by: null,
            approved_at: null,
            verification: { ...obj(row.verification), rejected_at: now, rejected_by: ctx.userId, rejected_via: "mcp", ...(note ? { rejection_note: note } : {}) },
          };
        }
        if (!dryRun) {
          const { error } = await ctx.supabaseAdmin.from("brand_kit_testimonials").update(patch).eq("id", id).eq("brand_kit_id", kit).eq("status", "proposed");
          if (error) return toolError(`Database error: ${error.message}`, { code: "db_error", retryable: true, data: { results } });
        }
        results.push({ id, outcome: decision === "approve" ? "approved" : "rejected" });
      }
    } else if (recordType === "competitor_suggestion" || recordType === "proposal") {
      let q = ctx.supabaseAdmin.from("brand_kit_proposals").select("id, brand_kit_id, target_table, status").eq("brand_kit_id", kit).in("id", idList);
      if (recordType === "competitor_suggestion") q = q.eq("target_table", "brand_kit_competitors");
      const { data } = await q;
      const rows = new Map(((data ?? []) as Array<Record<string, unknown>>).map((r) => [String(r.id), r]));
      if (recordType === "proposal") {
        for (const r of rows.values()) {
          const sec = PROPOSAL_TABLE_SECTION[String(r.target_table)];
          const ok = sec ? hasBrandKitSectionWrite(ctx.scopes, sec) : ctx.scopes.includes(BRAND_KIT_WRITE_SCOPE);
          if (!ok) {
            return assertBrandKitSectionScope(ctx.scopes, sec ?? "core") ?? toolError(`Rejecting a change to ${r.target_table} requires the '${BRAND_KIT_WRITE_SCOPE}' scope.`, { code: "scope_denied", tool: T });
          }
        }
      }
      const pending: string[] = [];
      for (const id of idList) {
        const row = rows.get(id);
        if (!row || row.brand_kit_id !== kit) { results.push({ id, outcome: "not_found" }); continue; }
        if (row.status !== "pending") { results.push({ id, outcome: "not_pending", reason: `status is ${row.status}` }); continue; }
        pending.push(id);
        results.push({ id, outcome: "rejected" });
      }
      if (!dryRun && pending.length > 0) {
        const { error } = await ctx.supabaseAdmin.from("brand_kit_proposals").update({ status: "rejected", resolved_by: ctx.userId, resolved_at: now }).in("id", pending).eq("brand_kit_id", kit).eq("status", "pending");
        if (error) return toolError(`Database error: ${error.message}`, { code: "db_error", retryable: true });
      }
    } else {
      const { data } = await ctx.supabaseAdmin.from("social_posts").select("id, brand_kit_id, review_state").eq("brand_kit_id", kit).in("id", idList);
      const rows = new Map(((data ?? []) as Array<Record<string, unknown>>).map((r) => [String(r.id), r]));
      const pending: string[] = [];
      for (const id of idList) {
        const row = rows.get(id);
        if (!row || row.brand_kit_id !== kit) { results.push({ id, outcome: "not_found" }); continue; }
        if (row.review_state !== "pending") { results.push({ id, outcome: "not_pending", reason: `review_state is ${row.review_state}` }); continue; }
        pending.push(id);
        results.push({ id, outcome: "rejected" });
      }
      if (!dryRun && pending.length > 0) {
        const { error } = await ctx.supabaseAdmin.from("social_posts").update({ review_state: "discarded" }).in("id", pending).eq("brand_kit_id", kit).eq("review_state", "pending");
        if (error) return toolError(`Database error: ${error.message}`, { code: "db_error", retryable: true });
      }
    }

    const done = results.filter((r) => r.outcome === "approved" || r.outcome === "rejected");
    const refused = results.filter((r) => r.outcome === "refused");
    if (done.length === 0 && refused.length > 0) {
      return toolError(HUMAN_APPROVAL_MESSAGE, {
        code: "access_denied",
        tool: T,
        field: "ids",
        recovery: "Ask the user to approve these quotes in the app (Quotes, Waiting for review). You may reject them here.",
        data: { results, human_approval_required: true },
      });
    }
    const table = recordType === "customer_quote" ? "brand_kit_testimonials" : recordType === "social_post" ? "social_posts" : "brand_kit_proposals";
    await recordAuditFields(ctx.supabaseAdmin, ctx.requestId, {
      operation: "update",
      resource_type: table,
      resource_id: done[0]?.id ?? null,
      before_state: { record_type: recordType, ids: idList },
      after_state: { decision, note, results },
      was_dry_run: dryRun,
    });
    return jsonContent({
      ...(dryRun ? { dry_run: true, message: "Preview only. Nothing changed." } : { success: true }),
      record_type: recordType,
      decision,
      results,
      counts: {
        [decision === "approve" ? "approved" : "rejected"]: done.length,
        refused: refused.length,
        not_found: results.filter((r) => r.outcome === "not_found").length,
        not_pending: results.filter((r) => r.outcome === "not_pending").length,
      },
      ...(decision === "approve" && done.length > 0 ? { approval_source: "system_verbatim", note: "Approved on the strength of the verbatim check against the linked review, recorded as the system's approval." } : {}),
    });
  },

  get_run: async (ctx) => {
    const idRes = validateUuidParam(ctx.args.run_id, "run_id");
    if (!("ok" in idRes)) return idRes;
    const { data: row } = await ctx.supabaseAdmin.from("agent_runs").select("*").eq("id", idRes.value).maybeSingle();
    // A run in a kit the caller cannot read is reported as missing, not denied,
    // so run ids do not reveal other kits' activity.
    const visible = row && await verifyBrandKitAccess(String(row.brand_kit_id), ctx.userId, ctx.supabaseAdmin);
    if (!row || !visible) {
      return toolError("No run with this run_id in a brand kit you can access.", {
        code: "not_found",
        tool: "get_run",
        field: "run_id",
        recovery: "Use the run_id a job tool returned (scrape_source, enrich_record, generate_records, manage_competitor, manage_customer_quote, create_brand_kit_from_url).",
      });
    }
    return jsonContent(viewAgentRun(row as AgentRunRow));
  },

  /**
   * Step 1 of a visual asset upload (images, video, audio). Checks the type
   * and the owner's remaining storage, then returns a signed URL; the agent
   * PUTs the bytes there. Same rules as the app's upload
   * (_shared/visual-asset-upload.ts). Bytes never pass through MCP. This code
   * sets no per-file cap; storage accepts up to 2 GB per file (Nic,
   * 2026-10-27), and the kit and account quota apply.
   */
  create_visual_asset_upload: async (ctx) => {
    const kit = await writeGates(ctx, "visuals");
    if (typeof kit !== "string") return kit;
    const a = ctx.args;
    const fileName = str(a.file_name);
    const mimeType = str(a.mime_type);
    if (!fileName) return toolError("file_name is required, with its extension (e.g. launch.mp4).", { code: "validation_error", field: "file_name" });
    if (!mimeType) return toolError("mime_type is required (e.g. video/mp4, image/png, audio/mpeg).", { code: "validation_error", field: "mime_type" });
    if (a.asset_type !== undefined && !(VISUAL_ASSET_TYPES as readonly unknown[]).includes(a.asset_type)) {
      return toolError(`asset_type must be one of ${VISUAL_ASSET_TYPES.join(", ")}.`, { code: "validation_error", field: "asset_type" });
    }
    const dryRun = ctx.args.dry_run === true;
    const result = await reserveVisualAssetUpload(ctx.supabaseAdmin, {
      brandKitId: kit,
      userId: ctx.userId,
      fileName,
      mimeType,
      sizeBytes: Number(a.size_bytes),
      folder: typeof a.asset_type === "string" ? a.asset_type : (mimeType.split("/")[0] || "other"),
      dryRun,
    });
    await recordAuditFields(ctx.supabaseAdmin, ctx.requestId, { operation: "create", resource_type: "user_visual_assets", resource_id: null, before_state: null, after_state: result.ok ? { path: result.data.path } : null, was_dry_run: dryRun });
    if (!result.ok || dryRun) return uploadResult(result, dryRun ? { message: "Preview only. Nothing reserved or signed." } : {});
    return uploadResult(result, {
      upload_url: result.data.signed_url,
      upload_method: "PUT",
      next: "PUT the raw bytes to upload_url with Content-Type set to content_type (within 2 hours), then call manage_visual_asset action=finalize with this path.",
    });
  },

  /**
   * Step 2: checks the uploaded file's real size and first bytes against its
   * type and saves it to Visual Assets. A file that is not the image, video
   * or audio it claims to be is removed.
   */
  finalize_visual_asset_upload: async (ctx) => {
    const kit = await writeGates(ctx, "visuals");
    if (typeof kit !== "string") return kit;
    const a = ctx.args;
    const path = str(a.path);
    if (!path) return toolError("path is required: the path create_upload_url returned.", { code: "validation_error", field: "path" });
    const metadata: Record<string, unknown> = {};
    for (const f of ["asset_type", "title", "description", "tags", "product_id", "is_private"]) if (a[f] !== undefined) metadata[f] = a[f];
    if (a.generation !== undefined && a.generation !== null) {
      const gen = normalizeGenerationRecord(a.generation);
      if (!gen.ok) return toolError(gen.error, { code: "validation_error", field: gen.field, recovery: "Send generation with at least prompt, model and provider, e.g. { prompt, model: \"seedance_2_0\", provider: \"Higgsfield\" }." });
      const refs = gen.value.reference_assets ?? [];
      if (refs.length > 0) {
        const { data: found, error: refError } = await ctx.supabaseAdmin.from("user_visual_assets").select("id").eq("brand_kit_id", kit).in("id", refs);
        if (refError) return toolError(`Database error: ${refError.message}`, { code: "db_error", retryable: true });
        const have = new Set(((found ?? []) as { id: string }[]).map((r) => r.id));
        const missing = refs.filter((id) => !have.has(id));
        if (missing.length > 0) {
          return toolError(`generation.reference_assets are not visual assets of this kit: ${missing.join(", ")}.`, { code: "validation_error", field: "generation.reference_assets", recovery: "Take ids from get_brand_kit sections: [\"visual_assets\"] for this kit." });
        }
      }
      metadata.source_metadata = { generation: gen.value };
    }
    const dryRun = ctx.args.dry_run === true;
    const result = await finalizeVisualAssetUpload(ctx.supabaseAdmin, {
      brandKitId: kit,
      userId: ctx.userId,
      path,
      mimeType: str(a.mime_type) ?? undefined,
      metadata,
      dryRun,
    });
    const asset = result.ok ? (result.data.asset as Record<string, unknown> | undefined) : undefined;
    await recordAuditFields(ctx.supabaseAdmin, ctx.requestId, { operation: "create", resource_type: "user_visual_assets", resource_id: (asset?.id as string | undefined) ?? null, before_state: null, after_state: asset ?? (result.ok ? result.data.would_insert : null), was_dry_run: dryRun });
    return uploadResult(result, dryRun ? { message: "Preview only. The file passed every check; nothing saved." } : {});
  },

  /** Removes a reserved upload that was never finalized. A saved asset cannot be removed over MCP yet (D-20261027-a3cf); use the app. */
  cancel_visual_asset_upload: async (ctx) => {
    const kit = await writeGates(ctx, "visuals");
    if (typeof kit !== "string") return kit;
    const path = str(ctx.args.path);
    if (!path) return toolError("path is required: the path create_upload_url returned.", { code: "validation_error", field: "path" });
    const dryRun = ctx.args.dry_run === true;
    const result = await cancelVisualAssetUpload(ctx.supabaseAdmin, { brandKitId: kit, userId: ctx.userId, path, dryRun });
    await recordAuditFields(ctx.supabaseAdmin, ctx.requestId, { operation: "delete", resource_type: "user_visual_assets", resource_id: null, before_state: { path }, after_state: null, was_dry_run: dryRun });
    return uploadResult(result);
  },

  /**
   * Reads the kit's Visual Assets (images, video, audio) for get_brand_kit
   * sections: ["visual_assets"]. The list is compact: every asset with its
   * URL and metadata, without ai_analysis, vgl_schema or source_metadata
   * (ai_analysis averages ~3.7 KB a row). Pass ids for those full rows.
   * Expired assets are left out. Filters run here rather than in SQL so they
   * behave the same on every query path; a kit holds tens of assets.
   */
  list_visual_assets: async (ctx) => {
    const T = "get_brand_kit";
    const brandKitId = str(ctx.args.brand_kit_id) ?? "";
    const denied = await requireBrandKitReadAccess(brandKitId, ctx.userId, ctx.supabaseAdmin);
    if (denied) return denied;
    const a = ctx.args;

    const media = a.media;
    if (media !== undefined && !(VISUAL_MEDIA_KINDS as readonly unknown[]).includes(media)) {
      return toolError(`filter.media must be one of ${VISUAL_MEDIA_KINDS.join(", ")}.`, { code: "validation_error", field: "filter.media", tool: T });
    }
    const assetType = a.asset_type;
    if (assetType !== undefined && !(VISUAL_ASSET_TYPES as readonly unknown[]).includes(assetType)) {
      return toolError(`filter.asset_type must be one of ${VISUAL_ASSET_TYPES.join(", ")}.`, { code: "validation_error", field: "filter.asset_type", tool: T });
    }
    const tags = a.tags;
    if (tags !== undefined && (!Array.isArray(tags) || tags.some((t) => typeof t !== "string"))) {
      return toolError("filter.tags must be an array of strings.", { code: "validation_error", field: "filter.tags", tool: T });
    }
    const limit = a.limit === undefined ? VISUAL_LIST_DEFAULT_LIMIT : Number(a.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > VISUAL_LIST_MAX_LIMIT) {
      return toolError(`filter.limit must be a whole number from 1 to ${VISUAL_LIST_MAX_LIMIT}.`, { code: "validation_error", field: "filter.limit", tool: T });
    }
    const ids = a.ids as string[] | undefined;
    if (ids !== undefined && ids.some((id) => !UUID_RE.test(id))) {
      return toolError("ids must be visual asset UUIDs.", { code: "validation_error", field: "ids", tool: T, recovery: "Take ids from get_brand_kit sections: [\"visual_assets\"]." });
    }

    let query = ctx.supabaseAdmin.from("user_visual_assets").select(VISUAL_ASSET_COLUMNS).eq("brand_kit_id", brandKitId);
    if (ids) query = query.in("id", ids);
    const { data, error } = await query.order("created_at", { ascending: false }).limit(VISUAL_LIST_MAX_ROWS);
    if (error) return toolError(`Database error: ${error.message}`, { code: "db_error", retryable: true, tool: T });

    const now = Date.now();
    const rows = ((data ?? []) as Record<string, unknown>[])
      .filter((r) => r.brand_kit_id === brandKitId)
      .filter((r) => !r.expires_at || Date.parse(String(r.expires_at)) > now);

    if (ids) {
      const found = new Set(rows.map((r) => r.id as string));
      return jsonContent({
        assets: rows.filter((r) => ids.includes(r.id as string)).map(fullVisualAsset),
        missing: ids.filter((id) => !found.has(id)),
      });
    }

    const matched = rows.filter((r) =>
      (media === undefined || mediaFamily(r.mime_type as string) === media) &&
      (assetType === undefined || r.asset_type === assetType) &&
      (tags === undefined || (tags as string[]).some((t) => ((r.tags as string[] | null) ?? []).includes(t)))
    );
    const page = matched.slice(0, limit);
    return jsonContent({
      total: matched.length,
      returned: page.length,
      assets: page.map(compactVisualAsset),
      ...(matched.length > page.length ? { truncated: true, next: `Raise filter.limit (max ${VISUAL_LIST_MAX_LIMIT}) or narrow with filter.media, asset_type or tags.` } : {}),
      full_rows: "Pass ids with sections: [\"visual_assets\"] for ai_analysis, vgl_schema and source_metadata (source_metadata.generation holds the prompt, structure and model of AI-generated assets).",
    });
  },
};

export const VISUAL_MEDIA_KINDS = ["image", "video", "audio"] as const;
export const VISUAL_LIST_DEFAULT_LIMIT = 100;
export const VISUAL_LIST_MAX_LIMIT = 500;
/** Rows read per call before filtering; well above the largest kit (54 assets on 2026-10-27). */
const VISUAL_LIST_MAX_ROWS = 1000;

const VISUAL_ASSET_COLUMNS =
  "id, brand_kit_id, title, description, file_name, mime_type, file_size_bytes, public_url, storage_path, asset_type, asset_subtype, asset_subtype_variant, custom_type, product_id, tags, is_private, expires_at, ai_analysis, vgl_schema, source_metadata, created_at, updated_at";

function compactVisualAsset(r: Record<string, unknown>) {
  return {
    id: r.id,
    title: r.title ?? null,
    description: r.description ?? null,
    file_name: r.file_name,
    media: mediaFamily(r.mime_type as string),
    mime_type: r.mime_type,
    size_bytes: r.file_size_bytes ?? null,
    url: r.public_url,
    asset_type: r.asset_type ?? null,
    asset_subtype: r.asset_subtype ?? null,
    asset_subtype_variant: r.asset_subtype_variant ?? null,
    custom_type: r.custom_type ?? null,
    product_id: r.product_id ?? null,
    tags: (r.tags as string[] | null) ?? [],
    is_private: r.is_private === true,
    has_ai_analysis: r.ai_analysis !== null && r.ai_analysis !== undefined,
    generated: generationOf(r.source_metadata) !== null,
    generation_model: generationOf(r.source_metadata)?.model ?? null,
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

function fullVisualAsset(r: Record<string, unknown>) {
  return {
    ...compactVisualAsset(r),
    storage_path: r.storage_path,
    expires_at: r.expires_at ?? null,
    ai_analysis: r.ai_analysis ?? null,
    vgl_schema: r.vgl_schema ?? null,
    source_metadata: r.source_metadata ?? null,
  };
}
