import { resolveAssociationRequest } from "./mutate-handlers.ts";
import { rankFitSuggestions } from "../../_shared/fit-suggestions.ts";
import type { ToolHandler } from "./types.ts";
import { ACCESS_DENIED_RECOVERY, toolError } from "../tool-errors.ts";
import { assertBrandKitMcpWriteAllowed, assertMcpWriteConfirmation, validateUuidParam } from "../validation.ts";
import { assertBrandKitSectionScope } from "../scope-gate.ts";
import { verifyBrandKitAccess } from "../brand-access.ts";
import { recordAuditFields } from "../audit.ts";
import { dryRunPreview } from "../helpers.ts";
import { jsonContent, requireBrandKitReadAccess } from "./access-helpers.ts";
import {
  normalizeCompanyProfileValues,
  pickCompanyProfileFields,
  stripInapplicableCompanyFields,
  type CompanyProfileKind,
} from "../../_shared/company-profile-schema.ts";
import { recomputeKitFitSafely } from "../../_shared/company-fit-fanout.ts";
import { FIT_SCORE_VERSION } from "../../_shared/company-fit-score.ts";
import {
  applyCompanyProfileVocabularyGate,
  buildVocabularyReport,
} from "./persona-vocabulary-gate.ts";
import {
  analyzeCustomerBase,
  suggestLookalikes,
  type CompanyProfileLike,
} from "../../_shared/customer-analysis.ts";


const TABLE = "brand_kit_company_profiles";

// Company-level audience records reuse the `audience` write scope: they are the
// company-shaped half of the same brand-kit section that person personas cover.
const SECTION = "audience" as const;

function deletePreview(resource: string, before: unknown) {
  return {
    content: [{
      type: "text",
      text: JSON.stringify({
        dry_run: true,
        message: "Preview only — nothing deleted. Call again with confirm: true (omit dry_run) to delete.",
        resource,
        will_delete: before,
        next_call: { confirm: true },
      }, null, 2),
    }],
  };
}

async function readProfiles(ctx: Parameters<ToolHandler>[0], kind: CompanyProfileKind) {
  const { brand_kit_id } = ctx.args;
  const gate = await requireBrandKitReadAccess(brand_kit_id as string, ctx.userId, ctx.supabaseAdmin);
  if (gate) return gate;
  const { data, error } = await ctx.supabaseAdmin
    .from(TABLE)
    .select("*")
    .eq("brand_kit_id", brand_kit_id)
    .eq("profile_kind", kind)
    .is("archived_at", null)
    .eq("exclude_from_agent_context", false)
    .order("is_primary", { ascending: false })
    .order("created_at");
  if (error) return toolError(`Database error: ${error.message}`, { code: "db_error", retryable: true });
  if (kind !== "customer") return jsonContent(data ?? []);
  const [icps, kit, links] = await Promise.all([
    ctx.supabaseAdmin.from(TABLE).select("id,name").eq("brand_kit_id",brand_kit_id).eq("profile_kind","company_icp").is("archived_at",null).eq("exclude_from_agent_context",false),
    ctx.supabaseAdmin.from("brand_kits").select("user_id").eq("id",brand_kit_id).single(),
    ctx.supabaseAdmin.from("brand_kit_object_associations").select("*").eq("brand_kit_id",brand_kit_id).eq("source_type","customer"),
  ]);
  if (icps.error || kit.error || links.error) return toolError("Could not read fit suggestions", { code: "db_error" });
  const owner = await ctx.supabaseAdmin.from("profiles").select("fit_weights").eq("id",kit.data.user_id).single();
  if (owner.error) return toolError("Could not read fit weights", {code:"db_error"});
  return jsonContent((data ?? []).map((row: {id:string;fit_factors:unknown}) => ({ ...row,
    associations: (links.data ?? []).filter((link: {source_id:string}) => link.source_id===row.id),
    fit_suggestions: rankFitSuggestions((icps.data ?? []).map((i: {id:string})=>i.id),row.fit_factors,owner.data.fit_weights).map(s=>({...s,name:icps.data.find((i:{id:string})=>i.id===s.id)?.name})),
  })));
}

/** Shared write gate: scope → access → member role → confirmation toggle. */
async function writeGate(ctx: Parameters<ToolHandler>[0], brandKitId: string) {
  const scopeDenied = assertBrandKitSectionScope(ctx.scopes, SECTION);
  if (scopeDenied) return scopeDenied;
  const hasAccess = await verifyBrandKitAccess(brandKitId, ctx.userId, ctx.supabaseAdmin);
  if (!hasAccess) {
    return toolError("Access denied to this brand kit", { code: "access_denied", recovery: ACCESS_DENIED_RECOVERY });
  }
  const mcpWriteGate = await assertBrandKitMcpWriteAllowed(brandKitId, ctx.userId, ctx.supabaseAdmin);
  if (mcpWriteGate) return mcpWriteGate;
  return await assertMcpWriteConfirmation(ctx.args, ctx.userId, ctx.supabaseAdmin);
}

function createHandler(kind: CompanyProfileKind, toolName: string): ToolHandler {
  return async (ctx) => {
    const { args, supabaseAdmin, requestId, log } = ctx;
    const { brand_kit_id, dry_run, ...fields } = args;
    if (!brand_kit_id) return toolError("brand_kit_id is required", { code: "validation_error" });
    if (typeof fields.name !== "string" || !fields.name.trim()) {
      return toolError("name is required", {
        code: "validation_error",
        recovery: kind === "customer"
          ? "Provide the customer's company name."
          : "Provide a short archetype label, e.g. 'Founder-Led Purity Challenger'.",
      });
    }
    await log("info", `Starting ${toolName}`, { brand_kit_id, dry_run: !!dry_run });

    const gate = await writeGate(ctx, brand_kit_id as string);
    if (gate) return gate;

    const picked = pickCompanyProfileFields(fields);
    const ignoredFields = Object.keys(picked);
    stripInapplicableCompanyFields(picked, kind);
    const ignored = ignoredFields.filter((k) => !(k in picked));
    let insertPayload = normalizeCompanyProfileValues({
      ...picked,
      brand_kit_id,
      profile_kind: kind,
      source: typeof picked.source === "string" ? picked.source : "manual",
      is_primary: picked.is_primary === true,
    }) as Record<string, unknown>;

    // Controlled-vocabulary gate: company_size / revenue_range must be real options.
    const vocabGate = await applyCompanyProfileVocabularyGate(insertPayload, supabaseAdmin);
    if (vocabGate.error) return vocabGate.error;
    insertPayload = vocabGate.result!.payload;

    if (dry_run) {
      await recordAuditFields(supabaseAdmin, requestId, { operation: "create", resource_type: TABLE, resource_id: null, before_state: null, after_state: insertPayload, was_dry_run: true });
      return dryRunPreview(`${TABLE} (insert)`, null, insertPayload, {
        normalizations: vocabGate.result!.normalizations,
      });
    }

    const report = buildVocabularyReport(vocabGate.result!, `mcp:${toolName}`);
    if (report) insertPayload.vocabulary_report = report;
    const { data: row, error } = await supabaseAdmin.from(TABLE).insert(insertPayload).select("*").single();
    if (error) return toolError(`Database error: ${error.message}`, { code: "db_error", retryable: true });
    await recordAuditFields(supabaseAdmin, requestId, { operation: "create", resource_type: TABLE, resource_id: row?.id ?? null, before_state: null, after_state: row, was_dry_run: false });
    // Rescore the whole kit: both score directions read across rows, so any
    // profile write invalidates the other kind. Never allowed to fail the write
    // itself; a stale fit block is recoverable, a rejected write is not.
    const fanout = await recomputeKitFitSafely(supabaseAdmin, brand_kit_id as string);
    if (fanout.error) await log("warning", "fit rescore failed", { brand_kit_id, error: fanout.error });
    await log("info", `${toolName} done`, { profile_id: row?.id });
    return { content: [{ type: "text", text: JSON.stringify({ success: true, profile: row, fit_recomputed: !fanout.error, fit_profiles_updated: fanout.updated, normalizations: vocabGate.result!.normalizations, ...(ignored.length ? { ignored_fields: ignored, ignored_reason: `Not applicable to ${kind}` } : {}) }, null, 2) }] };

  };
}

function updateHandler(kind: CompanyProfileKind, toolName: string, idArg: string): ToolHandler {
  return async (ctx) => {
    const { args, supabaseAdmin, requestId, log } = ctx;
    const { brand_kit_id, dry_run } = args;
    const idRes = validateUuidParam(args[idArg], idArg);
    if (!("ok" in idRes)) return idRes;
    const id = idRes.value;
    if (!brand_kit_id) return toolError("brand_kit_id is required", { code: "validation_error" });
    await log("info", `Starting ${toolName}`, { profile_id: id, dry_run: !!dry_run });

    const gate = await writeGate(ctx, brand_kit_id as string);
    if (gate) return gate;

    const { data: existing } = await supabaseAdmin
      .from(TABLE)
      .select("*")
      .eq("id", id)
      .eq("brand_kit_id", brand_kit_id)
      .eq("profile_kind", kind)
      .maybeSingle();
    if (!existing) {
      return toolError("Company profile not found or does not belong to this brand kit", {
        code: "not_found",
        recovery: kind === "customer"
          ? "Verify the customer_id with get_brand_kit_customers."
          : "Verify the icp_id with get_brand_kit_company_icps.",
      });
    }

    const associationResult = args.associations === undefined ? null : await resolveAssociationRequest(supabaseAdmin, String(brand_kit_id), id, args.associations, kind === "customer" ? "customer" : "company_icp");
    if (associationResult && "error" in associationResult) return associationResult.error;
    const associationDiff = associationResult && "diff" in associationResult ? associationResult.diff : null;
    if (associationDiff && kind === "customer" && associationDiff.to_add.some(ref => ref.target_type !== "company_icp")) return toolError("Customers can link only to company ICPs here",{code:"validation_error"});
    const picked = pickCompanyProfileFields(args as Record<string, unknown>);
    const ignoredFields = Object.keys(picked);
    stripInapplicableCompanyFields(picked, kind);
    const ignored = ignoredFields.filter((k) => !(k in picked));
    let updateData = normalizeCompanyProfileValues(picked) as Record<string, unknown>;
    if (Object.keys(updateData).length === 0 && !associationDiff) {
      if (ignored.length > 0) {
        return toolError(`These fields do not apply to a ${kind === "customer" ? "customer" : "company ICP"} and were not saved: ${ignored.join(", ")}.`, {
          code: "validation_error",
          recovery: kind === "customer"
            ? "Customers are real companies; put archetype fields on a company ICP instead."
            : "An ICP is an archetype, not a real company. Store websites and peers on customer profiles (create_customer_profile).",
        });
      }
      return toolError("At least one field must be provided to update.", {
        code: "validation_error",
        recovery: "Include at least one optional argument describing the change you want to make.",
      });
    }

    const vocabGate = await applyCompanyProfileVocabularyGate(updateData, supabaseAdmin);
    if (vocabGate.error) return vocabGate.error;
    updateData = vocabGate.result!.payload;

    if (dry_run) {
      await recordAuditFields(supabaseAdmin, requestId, { operation: "update", resource_type: TABLE, resource_id: id, before_state: existing, after_state: { ...existing, ...updateData }, was_dry_run: true });
      return dryRunPreview(TABLE, existing, updateData, {
        normalizations: vocabGate.result!.normalizations,
        associations: associationDiff,
      });
    }

    if (associationDiff) {
      if (associationDiff.to_remove.length) {
        const removed = await supabaseAdmin.from("brand_kit_object_associations").delete().in("id",associationDiff.to_remove.map(r=>r.id));
        if (removed.error) return toolError(removed.error.message,{code:"db_error"});
      }
      if (associationDiff.to_add.length) {
        const added = await supabaseAdmin.from("brand_kit_object_associations").insert(associationDiff.to_add.map(ref=>({brand_kit_id,source_type:kind,source_id:id,...ref,relationship_type:kind==="customer"?"fits_icp":ref.relationship_type})));
        if (added.error) return toolError(added.error.message,{code:"db_error"});
      }
    }
    const report = buildVocabularyReport(vocabGate.result!, `mcp:${toolName}`);
    if (report) updateData.vocabulary_report = report;
    const { data: row, error } = Object.keys(updateData).length ? await supabaseAdmin.from(TABLE).update(updateData).eq("id", id).select("*").single() : {data:existing,error:null};
    if (error) return toolError(`Database error: ${error.message}`, { code: "db_error", retryable: true });
    await recordAuditFields(supabaseAdmin, requestId, { operation: "update", resource_type: TABLE, resource_id: id, before_state: existing, after_state: row, was_dry_run: false });
    // Rescore the whole kit: both score directions read across rows, so any
    // profile write invalidates the other kind. Never allowed to fail the write
    // itself; a stale fit block is recoverable, a rejected write is not.
    const fanout = await recomputeKitFitSafely(supabaseAdmin, brand_kit_id as string);
    if (fanout.error) await log("warning", "fit rescore failed", { brand_kit_id, error: fanout.error });
    await log("info", `${toolName} done`, { profile_id: id });
    return { content: [{ type: "text", text: JSON.stringify({ success: true, profile: row, fit_recomputed: !fanout.error, fit_profiles_updated: fanout.updated, normalizations: vocabGate.result!.normalizations, ...(ignored.length ? { ignored_fields: ignored, ignored_reason: `Not applicable to ${kind}` } : {}) }, null, 2) }] };

  };
}

function deleteHandler(kind: CompanyProfileKind, toolName: string, idArg: string): ToolHandler {
  return async (ctx) => {
    const { args, supabaseAdmin, requestId, log } = ctx;
    const { brand_kit_id, dry_run } = args;
    const idRes = validateUuidParam(args[idArg], idArg);
    if (!("ok" in idRes)) return idRes;
    const id = idRes.value;
    if (!brand_kit_id) return toolError("brand_kit_id is required", { code: "validation_error" });
    await log("info", `Starting ${toolName}`, { profile_id: id, dry_run: !!dry_run });

    const gate = await writeGate(ctx, brand_kit_id as string);
    if (gate) return gate;

    const { data: existing } = await supabaseAdmin
      .from(TABLE)
      .select("*")
      .eq("id", id)
      .eq("brand_kit_id", brand_kit_id)
      .eq("profile_kind", kind)
      .maybeSingle();
    if (!existing) {
      return toolError("Company profile not found or does not belong to this brand kit", { code: "not_found" });
    }

    if (dry_run) {
      await recordAuditFields(supabaseAdmin, requestId, { operation: "delete", resource_type: TABLE, resource_id: id, before_state: existing, after_state: null, was_dry_run: true });
      return deletePreview(TABLE, existing);
    }

    const { error } = await supabaseAdmin.from(TABLE).delete().eq("id", id);
    if (error) return toolError(`Database error: ${error.message}`, { code: "db_error", retryable: true });
    await recordAuditFields(supabaseAdmin, requestId, { operation: "delete", resource_type: TABLE, resource_id: id, before_state: existing, after_state: null, was_dry_run: false });
    // Rescore the whole kit: both score directions read across rows, so any
    // profile write invalidates the other kind. Never allowed to fail the write
    // itself; a stale fit block is recoverable, a rejected write is not.
    const fanout = await recomputeKitFitSafely(supabaseAdmin, brand_kit_id as string);
    if (fanout.error) await log("warning", "fit rescore failed", { brand_kit_id, error: fanout.error });
    await log("info", `${toolName} done`, { profile_id: id });
    return { content: [{ type: "text", text: JSON.stringify({ success: true, deleted_id: id }, null, 2) }] };
  };
}

/** Read every company-level row once, for the analysis tools. */
async function loadAllProfiles(ctx: Parameters<ToolHandler>[0]) {
  const { brand_kit_id } = ctx.args;
  const gate = await requireBrandKitReadAccess(brand_kit_id as string, ctx.userId, ctx.supabaseAdmin);
  if (gate) return { gate };
  const { data, error } = await ctx.supabaseAdmin
    .from(TABLE)
    .select("*")
    .eq("brand_kit_id", brand_kit_id);
  if (error) {
    return { gate: toolError(`Database error: ${error.message}`, { code: "db_error", retryable: true }) };
  }
  return { rows: (data ?? []) as CompanyProfileLike[] };
}

export const companyProfileHandlers: Record<string, ToolHandler> = {
  recompute_fit: async (ctx) => {
    const { args, supabaseAdmin } = ctx;
    const brand_kit_id = args.brand_kit_id as string;
    if (!brand_kit_id) return toolError("brand_kit_id is required", { code: "validation_error" });
    const scopeDenied = assertBrandKitSectionScope(ctx.scopes, SECTION);
    if (scopeDenied) return scopeDenied;
    const hasAccess = await verifyBrandKitAccess(brand_kit_id, ctx.userId, supabaseAdmin);
    if (!hasAccess) return toolError("Access denied to this brand kit", { code: "access_denied", recovery: ACCESS_DENIED_RECOVERY });
    const writeAllowed = await assertBrandKitMcpWriteAllowed(brand_kit_id, ctx.userId, supabaseAdmin);
    if (writeAllowed) return writeAllowed;
    const result = await recomputeKitFitSafely(supabaseAdmin, brand_kit_id);
    if (result.error) return toolError(`Fit rescore failed: ${result.error}`, { code: "db_error", retryable: true });
    const { data } = await supabaseAdmin.from(TABLE).select("profile_kind, fit_tier").eq("brand_kit_id", brand_kit_id).is("archived_at", null);
    const distribution: Record<string, Record<string, number>> = {};
    for (const r of (data ?? []) as Array<{ profile_kind: string; fit_tier: string | null }>) {
      const k = (distribution[r.profile_kind] ??= {});
      const t = r.fit_tier ?? "unscored";
      k[t] = (k[t] ?? 0) + 1;
    }
    return jsonContent({
      success: true, updated: result.updated, unchanged: result.unchanged, distribution, fit_score_version: FIT_SCORE_VERSION,
      scoring: "company_size 30 (bucket match or overlapping employee_min/max), revenue_range 25, business_model 25, geography 20. A customer matching any anti_icp.exclusions scores 0 against that ICP. ICP score = share of customers reaching tier B (45+).",
    });
  },

  get_brand_kit_customers: (ctx) => readProfiles(ctx, "customer"),
  get_brand_kit_company_icps: (ctx) => readProfiles(ctx, "company_icp"),

  create_customer_profile: createHandler("customer", "create_customer_profile"),
  update_customer_profile: updateHandler("customer", "update_customer_profile", "customer_id"),
  delete_customer_profile: deleteHandler("customer", "delete_customer_profile", "customer_id"),

  create_company_icp: createHandler("company_icp", "create_company_icp"),
  update_company_icp: updateHandler("company_icp", "update_company_icp", "icp_id"),
  delete_company_icp: deleteHandler("company_icp", "delete_company_icp", "icp_id"),

  analyze_customer_base: async (ctx) => {
    const loaded = await loadAllProfiles(ctx);
    if (loaded.gate) return loaded.gate;
    return jsonContent(analyzeCustomerBase(loaded.rows ?? []));
  },

  suggest_lookalike_companies: async (ctx) => {
    const loaded = await loadAllProfiles(ctx);
    if (loaded.gate) return loaded.gate;
    const rows = loaded.rows ?? [];
    return jsonContent({
      suggestions: suggestLookalikes(rows),
      based_on_customers: rows.filter((row) => (row.profile_kind ?? "customer") === "customer").length,
      note:
        "Suggestions are companies named alongside your current customers on their own sites. Use scrape_customer_profile or create_customer_profile to add one.",
    });
  },
};

