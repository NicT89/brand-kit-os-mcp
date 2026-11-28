import type { ToolHandler } from "./types.ts";
import { ACCESS_DENIED_RECOVERY, SCOPE_DENIED_RECOVERY, toolError } from "../tool-errors.ts";
import { assertBrandKitMcpWriteAllowed, assertMcpWriteConfirmation, validateUuidParam } from "../validation.ts";
import { assertBrandKitSectionScope } from "../scope-gate.ts";
import { buildBrandKitComputedFields, emptyVisualIdentityResult, scrapeVisualIdentity, type VisualIdentityResult } from "../scrape-visual-identity.ts";
import { dryRunPreview, filterFields, refundTokens, summarizeRawScrape, withTimeout } from "../helpers.ts";
import { COMPETITOR_INTEL_SPEC, pickCompetitorIntel, validateFieldTypes } from "../field-validation.ts";
import { hasMeaningfulScrapedValue, requireCompetitorConfirmation, validateCompetitorOptionalShapes, validateCompetitorVisualIdentity } from "../competitor-validation.ts";
import { verifyBrandKitAccess } from "../brand-access.ts";
import { recordAuditFields } from "../audit.ts";
import { foreignProductIds, normalizeProductIds } from "../../_shared/competitor-intel.ts";
import type { ToolHandlerContext, ToolHandlerResult } from "./types.ts";

/**
 * competes_with_product_ids, de-duplicated and checked against the kit's own
 * products (decision C2). `undefined` when the caller did not send the field.
 */
async function resolveCompetesWith(args: Record<string, unknown>, brandKitId: string, supabaseAdmin: ToolHandlerContext["supabaseAdmin"], tool: string): Promise<{ ids?: string[] } | ToolHandlerResult> {
  if (args.competes_with_product_ids === undefined) return {};
  const shape = normalizeProductIds(args.competes_with_product_ids);
  if ("error" in shape) {
    return toolError(shape.error, { code: "validation_error", field: "competes_with_product_ids", tool, recovery: "Pass ids from get_brand_kit sections: [\"products\"]." });
  }
  if (shape.ids.length === 0) return { ids: [] };
  const { data, error } = await supabaseAdmin.from("brand_kit_products").select("id").eq("brand_kit_id", brandKitId).in("id", shape.ids);
  if (error) return toolError(`Database error checking products: ${error.message}`, { code: "db_error", retryable: true });
  const foreign = foreignProductIds(shape.ids, ((data ?? []) as Array<{ id: string }>).map((p) => p.id));
  if (foreign.length > 0) {
    return toolError(`competes_with_product_ids names ids that are not products of this brand kit: ${foreign.join(", ")}`, {
      code: "validation_error",
      field: "competes_with_product_ids",
      tool,
      recovery: "Read the kit's own products with get_brand_kit sections: [\"products\"] and pass their ids.",
    });
  }
  return { ids: shape.ids };
}

const isResult = (v: { ids?: string[] } | ToolHandlerResult): v is ToolHandlerResult => "content" in v;

export const competitorHandlers: Record<string, ToolHandler> = {
  /**
   * Read-only sibling of `create_brand_kit_competitor`'s dry-run path.
   *
   * It exists for the approval layer, not for the server. MCP annotations are
   * per-tool, not per-argument: `{ dry_run: true }` on a write-annotated tool
   * is indistinguishable from a commit to a client deciding whether to prompt,
   * so previewing a competitor cost the user the same approval as writing one.
   * A separately annotated `readOnlyHint: true` tool is the only way to offer a
   * preview that approval-gating clients let through.
   *
   * Delegation is deliberate: this forwards to the create handler with
   * `dry_run` forced on and `confirm` stripped, so the preview cannot drift
   * from the path it is previewing, and cannot write under any arguments.
   */
  preview_brand_kit_competitor_create: async (ctx) => {
    const { confirm: _confirm, dry_run: _dryRun, ...rest } = ctx.args;
    return await competitorHandlers.create_brand_kit_competitor({
      ...ctx,
      args: { ...rest, dry_run: true },
    });
  },

  create_brand_kit_competitor: async (ctx) => {
    const { args, userId, supabaseAdmin, scopes, log, progress } = ctx;
    const scopeDeniedCompetitorCreate = assertBrandKitSectionScope(scopes, "competitors");
    if (scopeDeniedCompetitorCreate) return scopeDeniedCompetitorCreate;
    try {
      const { brand_kit_id, url, dry_run, skip_scrape } = args;
      if (!brand_kit_id || !url) return toolError("brand_kit_id and url are required", { code: "validation_error" });
      // `skip_scrape` exists to make a preview cheap. Honouring it on a commit
      // would silently write a competitor with no visual identity at all.
      // A commit may skip the scrape only when the caller supplies visual
      // identity itself, so the stored row is never empty by construction.
      const VISUAL_FIELDS = ["brand_colors", "fonts", "color_scheme", "design_framework", "typography", "button_styles", "logo_url"];
      const suppliesVisual = VISUAL_FIELDS.some((f) => {
        const v = args[f];
        return Array.isArray(v) ? v.length > 0 : v !== undefined && v !== null && v !== "";
      });
      if (skip_scrape && !dry_run && !suppliesVisual) {
        return toolError("skip_scrape on a commit needs at least one visual-identity field (brand_colors, fonts, color_scheme, design_framework, typography, button_styles or logo_url).", { code: "validation_error", field: "skip_scrape", tool: "create_brand_kit_competitor" });
      }

      await log("info", "Starting competitor create", { url });
      await progress(10, 100, "Validating input");

      const shapeErr = validateCompetitorOptionalShapes(args) ?? validateFieldTypes(args, COMPETITOR_INTEL_SPEC, "create_brand_kit_competitor");
      if (shapeErr) return shapeErr;
      const confirmErr = requireCompetitorConfirmation(args);
      if (confirmErr) return confirmErr;

      const hasAccess = await verifyBrandKitAccess(brand_kit_id, userId, supabaseAdmin);
      if (!hasAccess) return toolError("Access denied to this brand kit", { code: "access_denied", recovery: ACCESS_DENIED_RECOVERY });
      const mcpWriteGate = await assertBrandKitMcpWriteAllowed(brand_kit_id, userId, supabaseAdmin);
      if (mcpWriteGate) return mcpWriteGate;
      const confirmGate = await assertMcpWriteConfirmation(args, userId, supabaseAdmin);
      if (confirmGate) return confirmGate;
      const competesWith = await resolveCompetesWith(args, brand_kit_id as string, supabaseAdmin, "create_brand_kit_competitor");
      if (isResult(competesWith)) return competesWith;

      // Auto-populate visual identity from Firecrawl. scrapeVisualIdentity
      // always returns a result with a `scrape_status` — empty fields on failure.
      // A `skip_scrape` preview bypasses this entirely: the scrape is the only
      // slow part of the call, and a caller checking access and payload shape
      // should not have to wait on a live site fetch to do it.
      let scraped: VisualIdentityResult;
      if (skip_scrape) {
        await log("info", "Skipping Firecrawl scrape for fast preview", { url });
        await progress(40, 100, "Skipping scrape (fast preview)");
        scraped = emptyVisualIdentityResult("skipped", dry_run
          ? "skip_scrape was set on this preview. A commit without skip_scrape will scrape the live site."
          : "skip_scrape was set; the record was written from the fields you supplied.");
      } else {
        await log("info", "Scraping competitor URL via Firecrawl", { url });
        await progress(40, 100, "Calling Firecrawl");
        try {
          // Hard server-side budget well under client transport timeouts.
          scraped = await Promise.race([
            scrapeVisualIdentity(url as string),
            new Promise<VisualIdentityResult>((resolve) =>
              setTimeout(() => resolve(emptyVisualIdentityResult("timeout", "The site read did not finish within 60 seconds.")), 60_000)),
          ]);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          console.error("[create_brand_kit_competitor] Firecrawl extraction threw:", msg);
          await log("warning", "Firecrawl extraction threw — proceeding with empty visual identity", { error: msg });
          scraped = emptyVisualIdentityResult("error", msg);
        }
      }

      const scrapeUsable = scraped.scrape_status === "success" || scraped.scrape_status === "partial";
      await log("info", "Extracting visual identity from scrape result", { scrape_status: scraped.scrape_status });
      await progress(70, 100, "Extracting visual identity");

      // Merge precedence: explicit caller field > scraped (when usable) > default.
      const pick = <T,>(explicit: T | undefined, fromScrape: T | undefined, fallback: T): T =>
        explicit !== undefined ? explicit : (scrapeUsable && fromScrape !== undefined && fromScrape !== null ? fromScrape : fallback);

      const insertPayload: Record<string, any> = {
        brand_kit_id,
        user_id: userId,
        url,
        name: args.name ?? null,
        logo_url: args.logo_url ?? null,
        description: args.short_description ?? (typeof args.description === "string" ? args.description.slice(0, 300) : args.description ?? null),
        short_description: args.short_description ?? (typeof args.description === "string" ? args.description.slice(0, 300) : null),
        long_description: args.long_description ?? null,
        intelligence_notes: args.intelligence_notes ?? null,

        tagline: args.tagline ?? null,
        value_propositions: Array.isArray(args.value_propositions) ? args.value_propositions : [],
        brand_personality: args.brand_personality ?? null,
        brand_colors: pick(args.brand_colors, scraped.brand_colors, []),
        fonts: pick(args.fonts, scraped.fonts, []),
        color_scheme: pick(args.color_scheme, scraped.color_scheme ?? undefined, null),
        design_framework: pick(args.design_framework, scraped.design_framework ?? undefined, null),
        social_profiles: args.social_profiles ?? [],
        typography: pick(args.typography, scrapeUsable ? scraped.typography : undefined, null),
        button_styles: pick(args.button_styles, scrapeUsable ? scraped.button_styles : undefined, null),
        spacing: pick(args.spacing, scrapeUsable ? scraped.spacing : undefined, null),
        color_roles: pick(args.color_roles, scrapeUsable ? scraped.color_roles : undefined, null),
        font_scale: pick(args.font_scale, scrapeUsable ? scraped.font_scale : undefined, null),
        line_heights: args.line_heights ?? null,
        letter_spacing: args.letter_spacing ?? null,
        shadow_scale: pick(args.shadow_scale, scrapeUsable ? scraped.shadow_scale : undefined, null),
        border_radius_scale: pick(args.border_radius_scale, scrapeUsable ? scraped.border_radius_scale : undefined, null),
        input_styles: args.input_styles ?? null,
        card_styles: args.card_styles ?? null,
        nav_styles: args.nav_styles ?? null,
        max_container_width: args.max_container_width ?? null,
        breakpoints: args.breakpoints ?? null,
        dark_mode_support: args.dark_mode_support ?? false,
        gradient_usage: args.gradient_usage ?? null,
        animation_style: args.animation_style ?? null,
        ...pickCompetitorIntel(args),
        // A person adding a competitor names it unless they say otherwise
        // (decision C2); discovery writes ai_suggested through accept_suggestions.
        competitor_source: args.competitor_source ?? "brand_named",
        competes_with_product_ids: competesWith.ids ?? [],
        raw_scrape_data: scrapeUsable
          ? {
              css_tokens: scraped.css_tokens,
              extraction_confidence: scraped.extraction_confidence,
              scrape_status: scraped.scrape_status,
              scraped_at: new Date().toISOString(),
            }
          : { scrape_status: scraped.scrape_status, scrape_status_reason: scraped.scrape_status_reason ?? null, scraped_at: new Date().toISOString() },
      };

      // Backstop visual-signal check on the merged payload (after scraping).
      const mergedForValidation = {
        brand_colors: insertPayload.brand_colors,
        fonts: insertPayload.fonts,
        tagline: insertPayload.tagline,
        value_propositions: insertPayload.value_propositions,
        color_scheme: insertPayload.color_scheme,
        design_framework: insertPayload.design_framework,
        brand_personality: insertPayload.brand_personality,
        typography: insertPayload.typography,
        button_styles: insertPayload.button_styles,
        spacing: insertPayload.spacing,
        social_profiles: insertPayload.social_profiles,
      };
      await log("info", "Validating merged competitor payload");
      await progress(90, 100, "Validating");
      // The visual-identity floor is a property of what gets WRITTEN. On a
      // skip_scrape preview the scraped fields are absent by construction, so
      // enforcing it here would reject payloads that commit cleanly. The commit
      // path always scrapes and is always checked.
      if (!skip_scrape) {
        const visualErr = validateCompetitorVisualIdentity(mergedForValidation);
        if (visualErr) return visualErr;
      }

      if (dry_run) {
        const previewPayload = summarizeRawScrape(insertPayload);
        const preview = dryRunPreview('brand_kit_competitors (insert)', null, previewPayload);
        const enriched = JSON.parse(preview.content[0].text);
        // Override the generic dryRunPreview message — competitor commits
        // require `confirm: true` (with dry_run omitted), not `dry_run: false`.
        enriched.message = "Preview only — no data written. Call again with confirm: true (omit dry_run) to commit.";
        enriched.extraction_confidence = scraped.extraction_confidence;
        enriched.scrape_status = scraped.scrape_status;
        if (scraped.scrape_status_reason) enriched.scrape_status_reason = scraped.scrape_status_reason;
        if (skip_scrape) {
          enriched.skipped_scrape = true;
          enriched.preview_caveat =
            "Fast preview: the live site was NOT fetched, so every visual-identity field shown here reflects only what you passed in. The commit scrapes the site and may write different values. Visual-identity validation is deferred to the commit and can still reject it.";
        }
        enriched.next_call = { confirm: true };
        preview.content[0].text = JSON.stringify(enriched, null, 2);
        return preview;
      }

      const { data: row, error } = await supabaseAdmin.from('brand_kit_competitors').insert(insertPayload).select('*').single();
      if (error) return toolError(`Database error creating competitor: ${error.message}`, { code: "db_error", retryable: true, data: { db_message: error.message } });
      await log("info", "Competitor written", { competitor_id: row?.id });
      await progress(100, 100, "Done");
      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            success: true,
            competitor: summarizeRawScrape(row),
            extraction_confidence: scraped.extraction_confidence,
            scrape_status: scraped.scrape_status,
            ...(scraped.scrape_status_reason ? { scrape_status_reason: scraped.scrape_status_reason } : {}),
          }, null, 2)
        }]
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : (typeof err === 'string' ? err : 'unknown error');
      console.error("[create_brand_kit_competitor] Unexpected failure:", msg, err);
      return toolError(
        `create_brand_kit_competitor failed: ${msg}`,
        { code: "internal_error", retryable: true, recovery: "Retry once; if it still fails, try with explicit fields and skip the URL to bypass scraping." },
      );
    }
  },

  update_brand_kit_competitor: async (ctx) => {
    const { args, userId, supabaseAdmin, scopes, requestId, log, progress } = ctx;
    const scopeDeniedCompetitorUpdate = assertBrandKitSectionScope(scopes, "competitors");
    if (scopeDeniedCompetitorUpdate) return scopeDeniedCompetitorUpdate;
    try {
      const { competitor_id, brand_kit_id, dry_run, confirm: _confirm, ...fields } = args;
      if (!competitor_id || !brand_kit_id) return toolError("competitor_id and brand_kit_id are required", { code: "validation_error" });

      await log("info", "Starting competitor update", { competitor_id });
      await progress(10, 100, "Validating input");

      const shapeErr = validateCompetitorOptionalShapes(fields) ?? validateFieldTypes(fields, COMPETITOR_INTEL_SPEC, "update_brand_kit_competitor");
      if (shapeErr) return shapeErr;
      const confirmErr = requireCompetitorConfirmation(args);
      if (confirmErr) return confirmErr;

      const hasAccess = await verifyBrandKitAccess(brand_kit_id, userId, supabaseAdmin);
      if (!hasAccess) return toolError("Access denied to this brand kit", { code: "access_denied", recovery: ACCESS_DENIED_RECOVERY });
      const mcpWriteGate = await assertBrandKitMcpWriteAllowed(brand_kit_id, userId, supabaseAdmin);
      if (mcpWriteGate) return mcpWriteGate;
      const confirmGate = await assertMcpWriteConfirmation(args, userId, supabaseAdmin);
      if (confirmGate) return confirmGate;

      const { data: existing } = await supabaseAdmin.from('brand_kit_competitors').select('*').eq('id', competitor_id).eq('brand_kit_id', brand_kit_id).maybeSingle();
      if (!existing) return toolError("Competitor not found or does not belong to this brand kit", { code: "not_found" });

      const allowed = [
        'name','url','logo_url','description','short_description','long_description','intelligence_notes','tagline','value_propositions','brand_personality','brand_colors','fonts',
        'color_scheme','design_framework','social_profiles','typography','button_styles','spacing',
        'color_roles','font_scale','line_heights','letter_spacing','shadow_scale','border_radius_scale',
        'input_styles','card_styles','nav_styles','max_container_width','breakpoints','dark_mode_support',
        'gradient_usage','animation_style',
      ];
      const updateData: Record<string, any> = {};
      for (const key of allowed) {
        if (fields[key] !== undefined) updateData[key] = fields[key];
      }
      Object.assign(updateData, pickCompetitorIntel(fields));
      const competesWith = await resolveCompetesWith(fields, brand_kit_id as string, supabaseAdmin, "update_brand_kit_competitor");
      if (isResult(competesWith)) return competesWith;
      if (competesWith.ids !== undefined) updateData.competes_with_product_ids = competesWith.ids;
      // Legacy `description` aliases short_description when short_description not provided.
      if (fields.short_description === undefined && fields.description !== undefined) {
        updateData.short_description = typeof fields.description === "string"
          ? (fields.description as string).slice(0, 300)
          : fields.description;
      }

      // If url is being changed or provided, re-scrape and merge (explicit > scraped > existing).
      let scraped: VisualIdentityResult | null = null;
      const effectiveUrl = (fields.url as string | undefined) ?? existing.url;
      if (fields.url !== undefined) {
        await log("info", "URL changed — scraping new URL via Firecrawl", { url: effectiveUrl });
        await progress(50, 100, "Calling Firecrawl");
        try {
          scraped = await scrapeVisualIdentity(effectiveUrl);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          console.error("[update_brand_kit_competitor] Firecrawl extraction threw:", msg);
          await log("warning", "Firecrawl extraction threw during update", { error: msg });
          scraped = null;
        }
        const scrapeUsable = !!scraped && (scraped.scrape_status === "success" || scraped.scrape_status === "partial");
        if (scraped && scrapeUsable) {
          const scrapeMergeFields: Array<[string, unknown]> = [
            ['brand_colors', scraped.brand_colors],
            ['fonts', scraped.fonts],
            ['color_scheme', scraped.color_scheme],
            ['design_framework', scraped.design_framework],
            ['typography', scraped.typography],
            ['button_styles', scraped.button_styles],
            ['spacing', scraped.spacing],
            ['color_roles', scraped.color_roles],
            ['font_scale', scraped.font_scale],
            ['shadow_scale', scraped.shadow_scale],
            ['border_radius_scale', scraped.border_radius_scale],
          ];
          for (const [k, v] of scrapeMergeFields) {
            if (updateData[k] === undefined && hasMeaningfulScrapedValue(v)) {
              updateData[k] = v;
            }
          }
          updateData.raw_scrape_data = {
            css_tokens: scraped.css_tokens,
            extraction_confidence: scraped.extraction_confidence,
            scrape_status: scraped.scrape_status,
            scraped_at: new Date().toISOString(),
          };
        } else if (scraped) {
          // Scrape ran but produced no usable data (blocked/timeout/no_data/no_api_key).
          // Overwrite raw_scrape_data with a status marker so the row doesn't
          // keep stale tokens from a previous URL while the new URL is unscraped.
          updateData.raw_scrape_data = {
            css_tokens: {},
            extraction_confidence: scraped.extraction_confidence,
            scrape_status: scraped.scrape_status,
            ...(scraped.scrape_status_reason ? { scrape_status_reason: scraped.scrape_status_reason } : {}),
            scraped_at: new Date().toISOString(),
          };
        } else {
          // The scrape function threw outright (network error etc.) — record
          // that the attempt happened so callers can see why the data is stale.
          updateData.raw_scrape_data = {
            css_tokens: {},
            scrape_status: "blocked",
            scrape_status_reason: "scrapeVisualIdentity threw an exception during update",
            scraped_at: new Date().toISOString(),
          };
        }
      }

      if (Object.keys(updateData).length === 0) return toolError("At least one field must be provided.", { code: "validation_error" });

      if (dry_run) {
        await recordAuditFields(supabaseAdmin, requestId, {
          operation: 'update',
          resource_type: 'brand_kit_competitors',
          resource_id: competitor_id as string,
          before_state: summarizeRawScrape(existing),
          after_state: summarizeRawScrape({ ...existing, ...updateData }),
          was_dry_run: true,
        });
        const previewPayload = summarizeRawScrape(updateData);
        const preview = dryRunPreview('brand_kit_competitors', summarizeRawScrape(existing), previewPayload);
        const enriched = JSON.parse(preview.content[0].text);
        // Override the generic dryRunPreview message — competitor commits
        // require `confirm: true` (with dry_run omitted), not `dry_run: false`.
        enriched.message = "Preview only — no data written. Call again with confirm: true (omit dry_run) to commit.";
        enriched.extraction_confidence = scraped?.extraction_confidence ?? null;
        if (scraped?.scrape_status) enriched.scrape_status = scraped.scrape_status;
        if (scraped?.scrape_status_reason) enriched.scrape_status_reason = scraped.scrape_status_reason;
        enriched.next_call = { confirm: true };
        preview.content[0].text = JSON.stringify(enriched, null, 2);
        return preview;
      }

      const { data: row, error } = await supabaseAdmin.from('brand_kit_competitors').update(updateData).eq('id', competitor_id).select('*').single();
      if (error) return toolError(`Database error updating competitor: ${error.message}`, { code: "db_error", retryable: true, data: { db_message: error.message } });
      await recordAuditFields(supabaseAdmin, requestId, {
        operation: 'update',
        resource_type: 'brand_kit_competitors',
        resource_id: competitor_id as string,
        before_state: summarizeRawScrape(existing),
        after_state: summarizeRawScrape(row),
        was_dry_run: false,
      });
      await log("info", "Competitor update written", { competitor_id });
      await progress(100, 100, "Done");
      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            success: true,
            competitor: summarizeRawScrape(row),
            extraction_confidence: scraped?.extraction_confidence ?? null,
            ...(scraped?.scrape_status ? { scrape_status: scraped.scrape_status } : {}),
            ...(scraped?.scrape_status_reason ? { scrape_status_reason: scraped.scrape_status_reason } : {}),
          }, null, 2)
        }]
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : (typeof err === 'string' ? err : 'unknown error');
      console.error("[update_brand_kit_competitor] Unexpected failure:", msg, err);
      return toolError(
        `update_brand_kit_competitor failed: ${msg}`,
        { code: "internal_error", retryable: true, recovery: "Retry once; if it still fails, omit the URL field to skip the re-scrape." },
      );
    }
  },
};
