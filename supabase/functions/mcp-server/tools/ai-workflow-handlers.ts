/**
 * Delegate tools that give an MCP agent parity with the app's AI workflow
 * buttons (Personas & Audience, Current customers, Ideal company profiles,
 * website scrape).
 *
 * Every handler here is a thin, audited wrapper: validate → brand-kit access →
 * write scope + member role → dry_run preview → confirm → `callInternalFunction`
 * against the same edge function the UI calls. No AI or DB logic lives here, so
 * the UI and the agent can never drift apart.
 */
import type { ToolHandler, ToolHandlerContext, ToolHandlerResult } from "./types.ts";
import { ACCESS_DENIED_RECOVERY, toolError } from "../tool-errors.ts";
import { assertBrandKitMcpWriteAllowed, validateUuidParam } from "../validation.ts";
import { assertBrandKitSectionScope } from "../scope-gate.ts";
import { verifyBrandKitAccess } from "../brand-access.ts";
import { requireCompetitorConfirmation } from "../competitor-validation.ts";
import { callInternalFunction, type InternalCallFailure, internalRateLimitError } from "./internal-call.ts";
import type { BrandKitWriteSection } from "../../_shared/mcp-scopes.ts";


/** Credit-spending tools all share the competitor dry_run → confirm contract. */
const requireRunConfirmation = requireCompetitorConfirmation;

function jsonResult(payload: unknown): ToolHandlerResult {
  return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] };
}

function delegateError(result: InternalCallFailure): ToolHandlerResult {
  if (result.status === 429) return internalRateLimitError(result);
  return toolError(result.error, {
    code: result.status === 402 || result.status === 403 ? "access_denied" : "internal_error",
    retryable: result.status >= 500,
  });
}

/** Read access + write scope + member role. Returns null when the run may proceed. */
async function runGate(
  ctx: ToolHandlerContext,
  brandKitId: string,
  section: BrandKitWriteSection,
): Promise<ToolHandlerResult | null> {
  const scopeDenied = assertBrandKitSectionScope(ctx.scopes, section);
  if (scopeDenied) return scopeDenied;
  const hasAccess = await verifyBrandKitAccess(brandKitId, ctx.userId, ctx.supabaseAdmin);
  if (!hasAccess) {
    return toolError("Access denied to this brand kit", { code: "access_denied", recovery: ACCESS_DENIED_RECOVERY });
  }
  return await assertBrandKitMcpWriteAllowed(brandKitId, ctx.userId, ctx.supabaseAdmin);
}

function dryRun(payload: Record<string, unknown>): ToolHandlerResult {
  return jsonResult({
    dry_run: true,
    message: "Preview only — nothing was written and no credits were spent.",
    ...payload,
    next_call: { confirm: true },
  });
}

/**
 * Shared skeleton for every delegate tool: uuid check → gate → dry_run preview
 * → confirm → internal call.
 */
function delegate(options: {
  section: BrandKitWriteSection;
  functionName: string;
  /** Human summary + credit estimate shown on the dry_run preview. */
  preview: (args: Record<string, unknown>) => Record<string, unknown>;
  /** Build the edge-function body. Return a toolError to reject bad input. */
  body: (args: Record<string, unknown>) => Record<string, unknown> | ToolHandlerResult;
  nextStep?: string;
  logMessage: string;
}): ToolHandler {
  return async (ctx) => {
    const { args, userId, log, provenanceHeader } = ctx;
    const idRes = validateUuidParam(args.brand_kit_id, "brand_kit_id");
    if (!("ok" in idRes)) return idRes;
    const brandKitId = idRes.value;

    const confirmErr = requireRunConfirmation(args);
    if (confirmErr) return confirmErr;

    const gate = await runGate(ctx, brandKitId, options.section);
    if (gate) return gate;

    const built = options.body({ ...args, brand_kit_id: brandKitId });
    if ((built as ToolHandlerResult).isError === true) return built as ToolHandlerResult;

    if (args.dry_run === true) return dryRun(options.preview(args));

    await log("info", options.logMessage, { brand_kit_id: brandKitId });
    const result = await callInternalFunction(
      options.functionName,
      { brandKitId, ...(built as Record<string, unknown>) },
      userId,
      { provenance: provenanceHeader },
    );
    if (!result.ok) return delegateError(result);

    const { success: _success, ...data } = result.data;
    return jsonResult({
      success: true,
      ...data,
      ...(options.nextStep ? { next_step: options.nextStep } : {}),
    });
  };
}

function draftBody(args: Record<string, unknown>) {
  return {
    contentType: args.content_type,
    platform: args.platform,
    audienceId: args.audience_id,
    brief: args.brief,
    // Rule owner (Xurrent B7); omitted means the server default.
    ...(typeof args.apply_operator_rules === "boolean" ? { applyOperatorRules: args.apply_operator_rules } : {}),
  };
}

/** preview → draft (2 credits, unsaved) → approve (saves). All run in draft-brand-content. */
const contentDraftHandlers: Record<string, ToolHandler> = {
  preview_brand_content_draft: async (ctx) => {
    const idRes = validateUuidParam(ctx.args.brand_kit_id, "brand_kit_id");
    if (!("ok" in idRes)) return idRes;
    const result = await callInternalFunction("draft-brand-content", { action: "preview", brandKitId: idRes.value, ...draftBody(ctx.args) }, ctx.userId, { provenance: ctx.provenanceHeader });
    if (!result.ok) return delegateError(result);
    return jsonResult({ ...(result.data.preview as Record<string, unknown>), next_call: { tool: "draft_brand_content", confirm: true } });
  },
  draft_brand_content: async (ctx) => {
    const idRes = validateUuidParam(ctx.args.brand_kit_id, "brand_kit_id");
    if (!("ok" in idRes)) return idRes;
    const confirmErr = requireRunConfirmation(ctx.args);
    if (confirmErr) return confirmErr;
    const gate = await runGate(ctx, idRes.value, "expression");
    if (gate) return gate;
    const action = ctx.args.dry_run === true ? "preview" : "generate";
    const result = await callInternalFunction("draft-brand-content", { action, brandKitId: idRes.value, ...draftBody(ctx.args) }, ctx.userId, { provenance: ctx.provenanceHeader });
    if (!result.ok) return delegateError(result);
    if (action === "preview") return dryRun({ preview: result.data.preview });
    const { success: _s, ...data } = result.data;
    return jsonResult({ ...data, next_step: "Show the draft and check to the user. If they approve it, call approve_content_draft with the final title and body." });
  },
  approve_content_draft: async (ctx) => {
    const idRes = validateUuidParam(ctx.args.brand_kit_id, "brand_kit_id");
    if (!("ok" in idRes)) return idRes;
    const gate = await runGate(ctx, idRes.value, "expression");
    if (gate) return gate;
    if (typeof ctx.args.body !== "string" || !ctx.args.body.trim()) {
      return toolError("body is required", { code: "validation_error", tool: "approve_content_draft", field: "body" });
    }
    if (ctx.args.dry_run === true || ctx.args.confirm !== true) {
      return dryRun({ action: "Save this approved draft to the kit's content history.", title: ctx.args.title ?? null, characters: ctx.args.body.length });
    }
    const result = await callInternalFunction("draft-brand-content", {
      action: "approve", brandKitId: idRes.value, ...draftBody(ctx.args), title: ctx.args.title, body: ctx.args.body,
    }, ctx.userId, { provenance: ctx.provenanceHeader });
    if (!result.ok) return delegateError(result);
    const { success: _s, ...data } = result.data;
    return jsonResult({ success: true, ...data });
  },
  list_content_drafts: async (ctx) => {
    const idRes = validateUuidParam(ctx.args.brand_kit_id, "brand_kit_id");
    if (!("ok" in idRes)) return idRes;
    const hasAccess = await verifyBrandKitAccess(idRes.value, ctx.userId, ctx.supabaseAdmin);
    if (!hasAccess) return toolError("Access denied to this brand kit", { code: "access_denied", recovery: ACCESS_DENIED_RECOVERY });
    const limit = Math.min(Math.max(Number(ctx.args.limit) || 20, 1), 50);
    const { data, error } = await ctx.supabaseAdmin.from("brand_kit_content_drafts")
      .select("id, content_type, platform, title, body, brief, audience_id, check_report, source, approved_at, created_at")
      .eq("brand_kit_id", idRes.value).order("approved_at", { ascending: false }).limit(limit);
    if (error) return toolError(`Database error: ${error.message}`, { code: "db_error", retryable: true });
    return jsonResult(data ?? []);
  },
};

export const aiWorkflowHandlers: Record<string, ToolHandler> = {
  ...contentDraftHandlers,
  detect_brand_kit_customers: delegate({
    section: "audience",
    functionName: "detect-current-customers",
    logMessage: "Detecting current customers from the stored website scrape",
    preview: () => ({
      action: "Read the brand kit's stored website scrape and propose current-customer company profiles.",
      credits_estimate: 1,
    }),
    body: (args) => ({ persist: args.persist !== false }),
    nextStep:
      "Review the returned customers with the user. needs_evidence lists customers saved without a story: reason 'gated' means the case study sits behind a form (gated_url), and 'no_customer_text' or 'quote_failed_check' means nothing on the site supports more than the name. A person can download the case study and attach it as a knowledge file, PDF or markdown (manage_knowledge_file), then add its quotes with manage_customer_quote action: \"create\" and knowledge_file_id, or cite a public page or PDF as source_url. Quotes with status 'proposed' wait in the review queue (get_brand_kit sections: [\"customer_quotes\"], filter include_proposed: true) and are not proof until a person approves them. Fill a customer with enrich_record target: \"company_profile\", or edit it with manage_company_profile action: \"update\", kind: \"customer\". If the response reason is 'no_website_scrape', run scrape_source source: \"website\" first.",
  }),

  scrape_customer_profile: delegate({
    section: "audience",
    functionName: "scrape-company-profile",
    logMessage: "Scraping a company profile",
    preview: (args) => ({
      action: `Scrape ${String(args.url ?? "")} and save it as a ${
        args.profile_kind === "company_icp" ? "ideal company profile" : "current customer"
      }.`,
      credits_estimate: 1,
    }),
    body: (args) => {
      const url = typeof args.url === "string" ? args.url.trim() : "";
      if (!url) {
        return toolError("url is required", {
          code: "validation_error",
          recovery: "Pass the customer's public website URL, e.g. https://example.com.",
        });
      }
      return {
        url,
        profileKind: args.profile_kind === "company_icp" ? "company_icp" : "customer",
      };
    },
    nextStep: "Show the saved profile to the user, then call enrich_company_profile to fill the remaining fields.",
  }),

  enrich_company_profile: delegate({
    section: "audience",
    functionName: "enrich-company-profile",
    logMessage: "Enriching a company profile",
    preview: (args) => ({
      action: `AI-enrich company profile ${String(args.profile_id ?? "")} (mode: ${
        args.mode === "initial" ? "initial" : "augment"
      }).`,
      credits_estimate: 1,
    }),
    body: (args) => {
      const idRes = validateUuidParam(args.profile_id, "profile_id");
      if (!("ok" in idRes)) return idRes;
      return { profileId: idRes.value, mode: args.mode === "initial" ? "initial" : "augment" };
    },
    nextStep: "Read the result with get_brand_kit_customers or get_brand_kit_company_icps.",
  }),

  generate_company_icp: delegate({
    section: "audience",
    functionName: "generate-company-icp",
    logMessage: "Generating ideal company profiles",
    preview: (args) => ({
      action: "Generate ideal company profile archetypes from the brand kit, its current customers and its personas.",
      count: typeof args.count === "number" ? args.count : 3,
      credits_estimate: 1,
    }),
    body: (args) => ({
      preview: args.preview === true,
      ...(typeof args.count === "number" ? { count: args.count } : {}),
    }),
    nextStep:
      "With preview: true nothing is saved — show the proposals and then re-run without preview, or write them with create_company_icp.",
  }),

  generate_target_audience: delegate({
    section: "audience",
    functionName: "generate-target-audience",
    logMessage: "Generating a target audience persona",
    preview: (args) => ({
      action: `Generate a ${args.persona_type === "b2c" ? "B2C" : "B2B"} target audience persona from the brand kit.`,
      persist: args.persist === true,
      credits_estimate: 1,
    }),
    body: (args) => ({
      personaType: args.persona_type === "b2c" ? "b2c" : "b2b",
      inputs: args.inputs && typeof args.inputs === "object" ? args.inputs : {},
      persist: args.persist === true,
    }),
    nextStep:
      "By default nothing is saved: show personaDraft to the user and write it with create_audience_persona, or re-run with persist: true to save it directly.",
  }),

  enrich_audience_persona: delegate({
    section: "audience",
    functionName: "enrich-target-audience-persona",
    logMessage: "Enriching a target audience persona",
    preview: (args) => ({
      action: `AI-enrich target audience persona ${String(args.persona_id ?? "")} (mode: ${
        args.mode === "augment" ? "augment" : "initial"
      }).`,
      credits_estimate: 1,
    }),
    body: (args) => {
      const idRes = validateUuidParam(args.persona_id, "persona_id");
      if (!("ok" in idRes)) return idRes;
      return {
        personaId: idRes.value,
        mode: args.mode === "augment" ? "augment" : "initial",
        seedText: typeof args.seed_text === "string" ? args.seed_text : "",
      };
    },
    nextStep:
      "The response reports partial runs via `partial` and `failedSections`. Re-call with mode: 'augment' to fill only the sections that failed.",
  }),

  detect_target_audiences: delegate({
    section: "audience",
    functionName: "detect-target-audiences",
    logMessage: "Detecting candidate target audiences",
    preview: () => ({
      action: "Propose distinct target audiences for the brand. Read-only — no personas are created.",
      credits_estimate: 1,
    }),
    body: (args) => ({
      ...(typeof args.seed_text === "string" && args.seed_text.trim() ? { seedText: args.seed_text.trim() } : {}),
    }),
    nextStep:
      "Show the candidates to the user, then create the chosen ones with create_audience_persona and fill them out with enrich_audience_persona.",
  }),

  scrape_brand_kit_website: delegate({
    section: "core",
    functionName: "firecrawl-scrape",
    logMessage: "Scraping the brand's website",
    preview: (args) => ({
      action: `Scrape ${String(args.url ?? "")} and store the raw result against the brand kit.`,
      credits_estimate: 1,
    }),
    body: (args) => {
      const url = typeof args.url === "string" ? args.url.trim() : "";
      if (!url) {
        return toolError("url is required", {
          code: "validation_error",
          recovery: "Pass the brand's website URL, e.g. https://example.com.",
        });
      }
      return { url, source: "mcp" };
    },
    nextStep:
      "The stored scrape is what detect_brand_kit_customers and detect_target_audiences read from. Run those next.",
  }),

  // The products path (extract-site-products), the same one the app and the
  // first URL scrape use. Charged there, 1 credit per page actually read.
  scrape_brand_kit_products: delegate({
    section: "products",
    functionName: "extract-site-products",
    logMessage: "Reading the brand's product, platform and pricing pages",
    preview: (args) => ({
      action: `Read the product, platform and pricing pages of ${typeof args.url === "string" && args.url.trim() ? args.url.trim() : "the kit's website"} and save each offering with its kind and parent. Names that fail a check go to the review queue.`,
      credits_estimate: "1 per page read, at most 7",
    }),
    body: (args) => ({
      mode: "save",
      background: true,
      ...(typeof args.url === "string" && args.url.trim() ? { url: args.url.trim() } : {}),
    }),
    nextStep:
      "Poll get_run with run_id. Then read the offerings with get_brand_kit sections: [\"products\"] (catalog_role and parent_product_id say what each is and what it is part of) and the review queue for names that failed a check.",
  }),

  /**
   * Competitor positioning is interpretive work, which used to mean an agent
   * typed the prose by hand. Same server-side contract as
   * enrich_company_profile: research from the stored competitor scrape, write
   * the fields, one credit.
   */
  enrich_competitor_long_description: delegate({
    section: "competitors",
    functionName: "enrich-competitor-description",
    logMessage: "Enriching a competitor's positioning write-up",
    preview: (args) => ({
      action: `Research and write the positioning analysis for competitor ${
        String(args.competitor_id ?? "")
      } (mode: ${args.mode === "initial" ? "initial" : "augment"}).`,
      writes: ["short_description", "long_description", "intelligence_notes"],
      credits_estimate: 1,
    }),
    body: (args) => {
      const idRes = validateUuidParam(args.competitor_id, "competitor_id");
      if (!("ok" in idRes)) return idRes;
      return { competitorId: idRes.value, mode: args.mode === "initial" ? "initial" : "augment" };
    },
    nextStep:
      "The response lists written_fields and skipped_because_already_filled. Read the saved row with get_brand_kit_competitors.",
  }),

  /**
   * Who a competitor sells to, researched server-side from their own site and
   * compared against our real customers. Written to competitors.target_icp.
   */
  enrich_competitor_icp: delegate({
    section: "competitors",
    functionName: "enrich-competitor-icp",
    logMessage: "Researching a competitor's ideal-customer profile",
    preview: (args) => ({
      action: `Research who competitor ${String(args.competitor_id ?? "")} sells to and write it to target_icp (mode: ${
        args.mode === "initial" ? "initial" : "augment"
      }).`,
      writes: ["target_icp"],
      credits_estimate: 1,
      guidance: args.guidance ?? null,
      fields_written_per_segment: ["name", "industries", "company_size", "geographies", "buyer_roles", "pain_points", "why_they_choose_this_competitor", "where_we_can_win", "where_we_can_win_evidence", "where_we_can_win_basis", "evidence"],
      where_we_can_win_rule: "Written only from this competitor's stored reviews and recorded win or loss reasons, citing them; \"unknown\" when there are none. Import reviews (scrape_source reviews with competitor_id) or record reasons (manage_competitor add_outcome) first.",
      tip: "Pass guidance { buyer_roles, company_size, industries, geographies, notes } to steer the research with what the user already knows. The preview is free.",
    }),
    body: (args) => {
      const idRes = validateUuidParam(args.competitor_id, "competitor_id");
      if (!("ok" in idRes)) return idRes;
      const g = args.guidance;
      if (g !== undefined && g !== null && (typeof g !== "object" || Array.isArray(g))) {
        return toolError("guidance must be an object", {
          code: "validation_error",
          field: "guidance",
          recovery: "Send guidance as { buyer_roles?: string[], company_size?: string[], industries?: string[], geographies?: string[], notes?: string }.",
        });
      }
      return {
        competitorId: idRes.value,
        mode: args.mode === "initial" ? "initial" : "augment",
        ...(g ? { guidance: g } : {}),
      };
    },
    nextStep:
      "Read the saved target_icp with get_brand_kit_competitors, then compare its buyer_roles against your own personas and company ICPs.",
  }),

  /**
   * Products were the last section with no server-side writer, so descriptions
   * and USPs were composed by hand. Same contract as the competitor enrichers.
   */
  enrich_product_details: delegate({
    section: "products",
    functionName: "enrich-product-details",
    logMessage: "Researching and writing a product's details",
    preview: (args) => ({
      action: `Research and write the details for product ${String(args.product_id ?? "")} (mode: ${
        args.mode === "initial" ? "initial" : "augment"
      }).`,
      writes: [
        "short_description",
        "long_description",
        "usp",
        "key_benefits",
        "competitive_differentiation",
        "pricing_model",
        "maturity_stage",
        "use_cases",
      ],
      credits_estimate: 1,
    }),
    body: (args) => {
      const idRes = validateUuidParam(args.product_id, "product_id");
      if (!("ok" in idRes)) return idRes;
      const allowed = ["short_description", "long_description", "usp", "key_benefits", "competitive_differentiation", "pricing_model", "maturity_stage", "use_cases"];
      const raw = args.fields_to_regenerate;
      if (raw !== undefined && (!Array.isArray(raw) || raw.some((f) => typeof f !== "string" || !allowed.includes(f)))) {
        return toolError(`fields_to_regenerate must be an array of: ${allowed.join(", ")}.`, { code: "validation_error", recovery: "Pass e.g. [\"maturity_stage\"] to rewrite only that field." });
      }
      return {
        productId: idRes.value,
        mode: args.mode === "initial" ? "initial" : "augment",
        ...(Array.isArray(raw) && raw.length > 0 ? { fieldsToRegenerate: raw } : {}),
      };
    },
    nextStep:
      "The response lists written_fields and skipped_because_already_filled. Read the saved row with get_brand_kit_products.",
  }),

  /**
   * Every colour's useWhen and description was empty on every kit because
   * nothing wrote them. This infers them from the colour's role and from which
   * button the colour actually paints on the live site — deterministic, so no
   * model call and no credit.
   */
  enrich_color_usage: delegate({
    section: "visuals",
    functionName: "enrich-color-usage",
    logMessage: "Filling colour usage guidance from the captured button styles",
    preview: () => ({
      action: "Fill each colour's useWhen and description in color_details by cross-referencing the captured button styles.",
      writes: ["color_details.<role>.<variant>.useWhen", "color_details.<role>.<variant>.description"],
      credits_estimate: 0,
    }),
    body: (args) => ({ mode: args.mode === "initial" ? "initial" : "augment" }),
    nextStep: "Read the result with get_brand_kit_visuals — color_details is the canonical shape.",
  }),

  /**
   * The whole competitor refresh in one call: re-scrape their site, write the
   * intelligence fields, stamp last_verified_at, and chain the positioning and
   * ICP writers. Clears a competitor off the audit's stale list.
   */
  refresh_competitor_intelligence: delegate({
    section: "competitors",
    functionName: "refresh-competitor-intelligence",
    logMessage: "Refreshing a competitor's intelligence fields from a fresh scrape",
    preview: (args) => ({
      action: `Re-scrape competitor ${
        String(args.competitor_id ?? "")
      } and refresh their intelligence fields (mode: ${args.mode === "initial" ? "initial" : "augment"}).`,
      writes: [
        "ownership_status",
        "funding_status",
        "market_position",
        "target_market_overlap",
        "intelligence_notes",
        "last_verified_at",
      ],
      chains: ["enrich-competitor-description", "enrich-competitor-icp"],
      credits_estimate: 3,
    }),
    body: (args) => {
      const idRes = validateUuidParam(args.competitor_id, "competitor_id");
      if (!("ok" in idRes)) return idRes;
      return {
        competitorId: idRes.value,
        mode: args.mode === "initial" ? "initial" : "augment",
        chainDescription: args.chain_description !== false,
        chainIcp: args.chain_icp !== false,
      };
    },
    nextStep:
      "last_verified_at is only stamped when the fresh scrape succeeded, so a competitor still flagged as stale in audit_brand_kit means the scrape failed — check `rescraped` in the response.",
  }),
};

