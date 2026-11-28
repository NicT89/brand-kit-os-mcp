/**
 * Customer quotes (brand_kit_testimonials) and pending competitor suggestions.
 *
 * Quotes: one row per attributed quote, always tied to a current customer.
 * Assistants can read and correct them (speaker, role, source, quote text,
 * customer and persona links). New quotes still come only from verified page
 * reads or the app.
 *
 * Suggestions: competitor proposals waiting for approval. Assistants can list
 * and dismiss them; dismissed suggestions are marked rejected and are not
 * offered again by the next discovery run.
 */
import type { ToolHandler, ToolHandlerContext, ToolHandlerResult } from "./types.ts";
import { toolError } from "../tool-errors.ts";
import { assertBrandKitMcpWriteAllowed, assertMcpWriteConfirmation, validateUuidParam } from "../validation.ts";
import { assertBrandKitSectionScope } from "../scope-gate.ts";
import { requireBrandKitReadAccess, jsonContent } from "./access-helpers.ts";
import { recordAuditFields } from "../audit.ts";
import { decideQuoteEdit, isReviewLinked, type LinkedReview, type QuoteBeforeEdit } from "../../_shared/quote-edit.ts";
import { buildSourceRef, inferSourceKind } from "../../_shared/evidence-sources.ts";

const QUOTE_FIELDS = ["quote", "speaker_name", "speaker_role", "source_url", "speaker_linkedin_url", "speaker_email", "company_domain", "company_profile_id", "audience_id"] as const;
const PERSON_LOOKUP_GUIDANCE = "To identify a quote's speaker, first check whether your client has Apollo or Clay tools connected. If it does, ask the user before running a search, and only use free searches (for example Apollo people search; enrichment spends credits and needs separate approval). Search with speaker_name plus company_domain or company_name, and speaker_role. If a match is confirmed, save it back with update_customer_quote (speaker_linkedin_url, speaker_email, company_domain). If no such tools are connected, skip the lookup.";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const QUOTE_REVIEW_NOTE = "Quotes with status 'proposed' are waiting for a person to approve them in the app. Do not use them as proof in content; pending_reasons says why each one needs review.";

/** Statuses list_customer_quotes returns. Rejected quotes are never returned. */
export function quoteStatusesFor(includeProposed: boolean): string[] {
  return includeProposed ? ["approved", "proposed"] : ["approved"];
}

/**
 * Read shape: the verification blob is reduced to the reasons a quote waits
 * for review, and the evidence link is given as one reference
 * (evidence:<id>#c=..., decision B1) so an agent can tell a call quote from a
 * web quote and cite where in the source it sits.
 */
export function shapeQuoteForRead(row: Record<string, unknown>): Record<string, unknown> {
  const { verification, evidence_source_id, source_locator, ...rest } = row;
  const v = verification && typeof verification === "object" && !Array.isArray(verification)
    ? verification as Record<string, unknown>
    : {};
  // Customer-detection rows written before 2026-11-04 (and the [8.1] cleanup migration) carry `pending`.
  const raw = Array.isArray(v.pending_reasons) ? v.pending_reasons : Array.isArray(v.pending) ? v.pending : [];
  const reasons = raw.filter((r) => typeof r === "string");
  const evidenceRef = typeof evidence_source_id === "string"
    ? buildSourceRef(evidence_source_id, typeof source_locator === "string" ? source_locator : null)
    : null;
  const out = {
    ...rest,
    source_kind: rest.source_kind ?? inferSourceKind({ url: rest.source_url as string | null, reviewId: rest.review_id as string | null }),
    source_locator: source_locator ?? null,
    evidence_ref: evidenceRef,
  };
  return rest.status === "proposed" ? { ...out, pending_reasons: reasons } : out;
}

/** Columns list_customer_quotes reads. */
export const QUOTE_READ_COLUMNS =
  "id, quote, speaker_name, speaker_role, source_url, source_kind, source_locator, evidence_source_id, speaker_linkedin_url, speaker_email, company_name, company_domain, company_profile_id, audience_id, status, approval_source, review_id, verification, created_at, updated_at";

async function gates(ctx: ToolHandlerContext, section: "audience" | "competitors"): Promise<string | ToolHandlerResult> {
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

async function belongsToKit(ctx: ToolHandlerContext, table: string, id: string, kitId: string, extra?: [string, string]) {
  let q = ctx.supabaseAdmin.from(table).select("id").eq("id", id).eq("brand_kit_id", kitId);
  if (extra) q = q.eq(extra[0], extra[1]);
  const { data } = await q.maybeSingle();
  return Boolean(data);
}

export const quoteSuggestionHandlers: Record<string, ToolHandler> = {
  list_customer_quotes: async (ctx) => {
    const kitId = String(ctx.args.brand_kit_id ?? "");
    const denied = await requireBrandKitReadAccess(kitId, ctx.userId, ctx.supabaseAdmin);
    if (denied) return denied;
    // Approved quotes only by default: a proposed quote is waiting for a person
    // and a rejected one was turned down, so neither is usable proof.
    const includeProposed = ctx.args.include_proposed === true;
    const statuses = quoteStatusesFor(includeProposed);
    let q = ctx.supabaseAdmin
      .from("brand_kit_testimonials")
      .select(QUOTE_READ_COLUMNS)
      .eq("brand_kit_id", kitId)
      .in("status", statuses)
      .order("created_at", { ascending: false });
    if (typeof ctx.args.company_profile_id === "string") q = q.eq("company_profile_id", ctx.args.company_profile_id);
    const { data, error } = await q;
    if (error) return toolError(error.message, { code: "internal_error", retryable: true });
    const quotes = (data ?? []).map(shapeQuoteForRead);
    return jsonContent({
      quotes,
      count: quotes.length,
      statuses_included: statuses,
      ...(includeProposed ? { note: QUOTE_REVIEW_NOTE } : {}),
      person_lookup: PERSON_LOOKUP_GUIDANCE,
    });
  },

  update_customer_quote: async (ctx) => {
    const kit = await gates(ctx, "audience");
    if (typeof kit !== "string") return kit;
    const idRes = validateUuidParam(ctx.args.quote_id, "quote_id");
    if (!("ok" in idRes)) return idRes;
    const { data: before } = await ctx.supabaseAdmin
      .from("brand_kit_testimonials").select("*").eq("id", idRes.value).eq("brand_kit_id", kit).maybeSingle();
    if (!before) return toolError("Quote not found in this brand kit", { code: "not_found", recovery: "Call list_customer_quotes for the quote_id." });

    const patch: Record<string, unknown> = {};
    for (const f of QUOTE_FIELDS) {
      if (!(f in ctx.args)) continue;
      const v = ctx.args[f];
      if (v === null && f !== "quote" && f !== "company_profile_id") { patch[f] = null; continue; }
      if (typeof v !== "string" || !v.trim()) return toolError(`${f} must be a non-empty string`, { code: "validation_error" });
      if ((f === "company_profile_id" || f === "audience_id") && !UUID_RE.test(v)) return toolError(`${f} must be a UUID`, { code: "validation_error" });
      patch[f] = v.trim();
    }
    if (Object.keys(patch).length === 0) return toolError("Nothing to update", { code: "validation_error", recovery: `Pass one of: ${QUOTE_FIELDS.join(", ")}.` });
    if (typeof patch.company_profile_id === "string" &&
      !(await belongsToKit(ctx, "brand_kit_company_profiles", patch.company_profile_id, kit, ["profile_kind", "customer"]))) {
      return toolError("company_profile_id must be a current customer in this brand kit", { code: "validation_error", recovery: "Call get_brand_kit_customers for the id." });
    }
    if (typeof patch.audience_id === "string" && !(await belongsToKit(ctx, "brand_kit_target_audience", patch.audience_id, kit))) {
      return toolError("audience_id must be a target audience persona in this brand kit", { code: "validation_error" });
    }
    // The system approved this quote because its speaker, role and source
    // checked out ([4.1]); an assistant changing any of them cannot keep that
    // approval, or it could save an approved quote and then re-attribute it.
    const reattributed = ["speaker_name", "speaker_role", "source_url"].filter((f) => f in patch && (patch[f] ?? null) !== (before[f] ?? null));
    if (before.status === "approved" && before.approval_source === "system_verbatim" && !isReviewLinked(before as QuoteBeforeEdit) && reattributed.length > 0) {
      const prev = before.verification && typeof before.verification === "object" && !Array.isArray(before.verification) ? before.verification as Record<string, unknown> : {};
      Object.assign(patch, {
        status: "proposed",
        approval_source: null,
        approved_by: null,
        approved_at: null,
        verification: { ...prev, pending_reasons: ["attribution_edited_after_approval"], edited_fields: reattributed, edited_at: new Date().toISOString(), edited_via: "mcp" },
      });
    }
    // The original source is never cleared (Nic, 2026-11-04): source_kind,
    // evidence_source_id and source_locator keep describing the source the
    // quote was first checked against, and a database trigger enforces it
    // (migration 20261104190000). A new source_url is an edit, recorded with
    // who and when in brand_kit_change_log.
    // A text edit re-decides approval: an agent never keeps an approval it
    // cannot back with a fresh verbatim check (see _shared/quote-edit.ts).
    if (typeof patch.quote === "string" && patch.quote !== before.quote) {
      let review: LinkedReview | null = null;
      if (isReviewLinked(before as QuoteBeforeEdit)) {
        const { data: r } = await ctx.supabaseAdmin
          .from("brand_kit_review_site_reviews").select("title, content, rating").eq("id", before.review_id).maybeSingle();
        review = r ? { title: r.title ?? null, content: String(r.content ?? ""), rating: r.rating === null || r.rating === undefined ? null : Number(r.rating) } : null;
      }
      Object.assign(patch, decideQuoteEdit({
        before: before as QuoteBeforeEdit,
        nextQuote: patch.quote,
        review,
        editor: "agent",
        userId: ctx.userId,
        now: new Date().toISOString(),
      }));
    }
    const after = { ...before, ...patch };
    if (ctx.args.dry_run === true) {
      await recordAuditFields(ctx.supabaseAdmin, ctx.requestId, { operation: "update", resource_type: "brand_kit_testimonials", resource_id: idRes.value, before_state: before, after_state: after, was_dry_run: true });
      return jsonContent({ dry_run: true, message: "Preview only. Quote not changed.", before, after });
    }
    const { data, error } = await ctx.supabaseAdmin
      .from("brand_kit_testimonials").update(patch).eq("id", idRes.value).eq("brand_kit_id", kit).select().single();
    if (error) return toolError(`Database error: ${error.message}`, { code: "db_error", retryable: true });
    await recordAuditFields(ctx.supabaseAdmin, ctx.requestId, { operation: "update", resource_type: "brand_kit_testimonials", resource_id: idRes.value, before_state: before, after_state: data, was_dry_run: false });
    const demoted = before.status === "approved" && data?.status === "proposed";
    return jsonContent({
      success: true,
      data,
      ...(demoted
        ? {
          note: typeof patch.quote === "string" && patch.quote !== before.quote
            ? "The quote text changed and could not be re-verified word for word against its source, so it now waits for a person to approve it in the app (status 'proposed'). Do not use it as proof until then."
            : `The system approved this quote for its original speaker, role and source; ${reattributed.join(", ")} changed, so it now waits for a person to approve it in the app (status 'proposed'). Do not use it as proof until then.`,
        }
        : {}),
    });
  },

  list_competitor_suggestions: async (ctx) => {
    const kitId = String(ctx.args.brand_kit_id ?? "");
    const denied = await requireBrandKitReadAccess(kitId, ctx.userId, ctx.supabaseAdmin);
    if (denied) return denied;
    const { data, error } = await ctx.supabaseAdmin
      .from("brand_kit_proposals")
      .select("id, run_id, proposed_value, source, source_detail, confidence, created_at")
      .eq("brand_kit_id", kitId)
      .eq("target_table", "brand_kit_competitors")
      .eq("status", "pending")
      .order("created_at", { ascending: false });
    if (error) return toolError(error.message, { code: "internal_error", retryable: true });
    return jsonContent({ suggestions: data ?? [], count: data?.length ?? 0, note: "Accept suggestions in the app. Use dismiss_competitor_suggestions to reject them." });
  },

  dismiss_competitor_suggestions: async (ctx) => {
    const kit = await gates(ctx, "competitors");
    if (typeof kit !== "string") return kit;
    const ids = Array.isArray(ctx.args.suggestion_ids) ? ctx.args.suggestion_ids.filter((x): x is string => typeof x === "string" && UUID_RE.test(x)) : null;
    let q = ctx.supabaseAdmin
      .from("brand_kit_proposals")
      .select("id, proposed_value")
      .eq("brand_kit_id", kit)
      .eq("target_table", "brand_kit_competitors")
      .eq("status", "pending");
    if (ids && ids.length > 0) q = q.in("id", ids);
    const { data: pending, error: readError } = await q;
    if (readError) return toolError(readError.message, { code: "internal_error", retryable: true });
    const targets = (pending ?? []) as Array<{ id: string }>;
    if (ctx.args.dry_run === true) {
      return jsonContent({ dry_run: true, message: "Preview only. Nothing dismissed.", will_dismiss: pending ?? [] });
    }
    if (targets.length === 0) return jsonContent({ success: true, dismissed: 0 });
    const { error } = await ctx.supabaseAdmin
      .from("brand_kit_proposals")
      .update({ status: "rejected", resolved_by: ctx.userId, resolved_at: new Date().toISOString() })
      .in("id", targets.map((t) => t.id));
    if (error) return toolError(`Database error: ${error.message}`, { code: "db_error", retryable: true });
    await recordAuditFields(ctx.supabaseAdmin, ctx.requestId, { operation: "update", resource_type: "brand_kit_proposals", resource_id: targets[0].id, before_state: { pending: targets.length }, after_state: { status: "rejected", ids: targets.map((t) => t.id) }, was_dry_run: false });
    return jsonContent({ success: true, dismissed: targets.length });
  },
};
