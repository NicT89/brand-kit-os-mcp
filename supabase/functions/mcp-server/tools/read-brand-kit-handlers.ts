import { listTexts, withActiveCards } from "../../_shared/section-writes.ts";
import type { ToolHandler } from "./types.ts";
import { resolveExpressionTone, VOICE_TONE_SEMANTICS } from "../../_shared/tone-dimensions.ts";
import { ACCESS_DENIED_RECOVERY, toolError } from "../tool-errors.ts";
import { formatPersonality } from "../ai-gateway.ts";
import { normalizeGovernanceForRead, toJsonArray } from "../json-helpers.ts";
import { verifyBrandKitAccess } from "../brand-access.ts";
import { attachAssociations } from "../../_shared/object-associations.ts";
import { attachPersonaEvidenceForRead } from "../../_shared/persona-evidence-rules.ts";
import { summarizeRawScrape } from "../helpers.ts";
import { SOCIAL_PROFILE_READ_COLUMNS } from "./section-read-handlers.ts";

export const readBrandKitHandlers: Record<string, ToolHandler> = {
  get_brand_kit: async (ctx) => {
    const { args, userId, supabaseAdmin } = ctx;
    const { brand_kit_id } = args;
    if (!brand_kit_id) {
      return toolError("brand_kit_id is required", {
        code: "validation_error",
        recovery: "Pass the UUID returned by list_brand_kits as the brand_kit_id argument.",
      });
    }

    const hasAccess = await verifyBrandKitAccess(brand_kit_id, userId, supabaseAdmin);
    if (!hasAccess) {
      return toolError("Access denied to this brand kit", { code: "access_denied", recovery: ACCESS_DENIED_RECOVERY });
    }

    const includeRaw = Array.isArray((args as { include?: unknown }).include) ? (args as { include: unknown[] }).include : [];
    const includeSet = new Set(
      includeRaw.filter((v): v is string => typeof v === "string"),
    );
    const wantSeo = includeSet.has("seo");
    const wantExamples = includeSet.has("expression_examples");
    const wantKnowledge = includeSet.has("knowledge_files");

    const [
      { data: brandKit }, { data: core }, { data: personality },
      { data: expression }, { data: governance }, { data: products },
      { data: audience }, { data: personas }, { data: competitors },
      { data: socialProfiles }, { data: logoAssets }, { data: productLinks }, { data: partners },
      seoRes, examplesRes, knowledgeRes,
    ] = await Promise.all([
      supabaseAdmin.from("brand_kits").select("*").eq("id", brand_kit_id).maybeSingle(),
      supabaseAdmin.from("brand_kit_core").select("*").eq("brand_kit_id", brand_kit_id).maybeSingle(),
      supabaseAdmin.from("brand_kit_personality").select("*").eq("brand_kit_id", brand_kit_id).maybeSingle(),
      supabaseAdmin.from("brand_kit_expression").select("*").eq("brand_kit_id", brand_kit_id).maybeSingle(),
      supabaseAdmin.from("brand_kit_governance").select("*").eq("brand_kit_id", brand_kit_id).maybeSingle(),
      supabaseAdmin.from("brand_kit_products").select("*,product_urls:brand_kit_product_urls(url,label,is_primary)").eq("brand_kit_id", brand_kit_id).is("archived_at", null).eq("exclude_from_agent_context", false),
      supabaseAdmin.from("brand_kit_target_audience").select("*").eq("brand_kit_id", brand_kit_id).is("archived_at", null).eq("exclude_from_agent_context", false),
      supabaseAdmin.from("brand_kit_personas").select("*").eq("brand_kit_id", brand_kit_id).is("archived_at", null).eq("exclude_from_agent_context", false),
      supabaseAdmin.from("brand_kit_competitors").select("*").eq("brand_kit_id", brand_kit_id).is("archived_at", null).eq("exclude_from_agent_context", false),
      // Same columns and the same rule as sections: ["social_profiles"]: company profiles only.
      supabaseAdmin.from("social_profiles").select(SOCIAL_PROFILE_READ_COLUMNS).eq("brand_kit_id", brand_kit_id).neq("profile_type", "personal"),
      supabaseAdmin.from("brand_kit_logo_assets").select("id, asset_key, label, url, description, long_description, usage_guidelines, image_width, image_height, file_type, is_default, sort_order, created_at").eq("brand_kit_id", brand_kit_id).is("archived_at", null).eq("exclude_from_agent_context", false).order("sort_order", { ascending: true }),
      // Product targeting moved off the product row into the association table,
      // so the aggregate has to join it back on or `products` silently loses
      // the personas and ICPs it used to carry.
      supabaseAdmin.from("brand_kit_object_associations").select("source_id, target_type, target_id, relationship_type").eq("brand_kit_id", brand_kit_id).eq("source_type", "product"),
      supabaseAdmin.from("brand_kit_partners").select("*").eq("brand_kit_id",brand_kit_id).is("archived_at", null).eq("exclude_from_agent_context", false),
      wantSeo
        ? supabaseAdmin.from("brand_kit_seo").select("*").eq("brand_kit_id", brand_kit_id).maybeSingle()
        : Promise.resolve({ data: null }),
      wantExamples
        ? supabaseAdmin.from("expression_examples").select("id, platform, context_type, user_response, original_content, source, platform_metadata, created_at, updated_at").eq("brand_kit_id", brand_kit_id).is("archived_at", null).eq("exclude_from_agent_context", false).order("created_at", { ascending: false })
        : Promise.resolve({ data: null }),
      wantKnowledge
        ? supabaseAdmin.from("user_knowledge_file_uploads").select("id, title, original_file_name, description, relevance_hint, file_type, tags, category, sensitivity, department, version, source, platform_context, created_at").eq("brand_kit_id", brand_kit_id).is("archived_at", null).eq("exclude_from_agent_context", false).order("created_at", { ascending: false })
        : Promise.resolve({ data: null }),
    ]);


    const resolvedPersonality = personality ? formatPersonality(personality) : null;
    const normalizedGovernance = normalizeGovernanceForRead(governance);

    const fullBrandKit: Record<string, unknown> = {
      ...brandKit,
      core: withActiveCards("brand_kit_core", core),
      personality: resolvedPersonality,
      expression: expression ? resolveExpressionTone(withActiveCards("brand_kit_expression", expression)) : null,
      governance: normalizedGovernance,
      products: attachAssociations(products, productLinks),
      partners: partners ?? [],
      // B3/B4: linked approved quote and `objections` with its legacy fallback.
      target_audience: await attachPersonaEvidenceForRead(supabaseAdmin, brand_kit_id, audience || []),
      personas: personas || [],
      competitors: ((competitors || []) as Array<Record<string, unknown>>).map((c) => summarizeRawScrape(c)),
      social_profiles: socialProfiles || [],
      logo_assets: logoAssets || [],
    };
    if (wantSeo) fullBrandKit.seo = (seoRes as { data: unknown }).data ?? null;
    if (wantExamples) fullBrandKit.expression_examples = (examplesRes as { data: unknown }).data ?? [];
    if (wantKnowledge) fullBrandKit.knowledge_files = (knowledgeRes as { data: unknown }).data ?? [];


    return { content: [{ type: "text", text: JSON.stringify(fullBrandKit, null, 2) }] };
  },

  get_brand_kit_summary: async (ctx) => {
    const { args, userId, supabaseAdmin } = ctx;
    const { brand_kit_id } = args;
    if (!brand_kit_id) {
      return toolError("brand_kit_id is required", {
        code: "validation_error",
        recovery: "Pass the UUID returned by list_brand_kits as the brand_kit_id argument.",
      });
    }

    const hasAccess = await verifyBrandKitAccess(brand_kit_id, userId, supabaseAdmin);
    if (!hasAccess) {
      return toolError("Access denied to this brand kit", { code: "access_denied", recovery: ACCESS_DENIED_RECOVERY });
    }

    const [
      { data: bk }, { data: core }, { data: personality }, { data: expression },
      { data: governance }, { data: products }, { data: audience },
    ] = await Promise.all([
      supabaseAdmin.from("brand_kits").select("name, tagline, description, brand_voice").eq("id", brand_kit_id).maybeSingle(),
      supabaseAdmin.from("brand_kit_core").select("mission, vision").eq("brand_kit_id", brand_kit_id).maybeSingle(),
      supabaseAdmin.from("brand_kit_personality").select("personality_traits, brand_values").eq("brand_kit_id", brand_kit_id).maybeSingle(),
      supabaseAdmin.from("brand_kit_expression").select("tone_of_voice, tone_dimensions").eq("brand_kit_id", brand_kit_id).maybeSingle(),
      supabaseAdmin.from("brand_kit_governance").select("behavioral_constraints, writing_constraints").eq("brand_kit_id", brand_kit_id).maybeSingle(),
      supabaseAdmin.from("brand_kit_products").select("name, type, usp").eq("brand_kit_id", brand_kit_id).is("archived_at", null).eq("exclude_from_agent_context", false),
      supabaseAdmin.from("brand_kit_target_audience").select("persona_name, persona_type, is_primary, demographics").eq("brand_kit_id", brand_kit_id).is("archived_at", null).eq("exclude_from_agent_context", false),
    ]);

    const traitNames = listTexts("brand_kit_personality", "personality_traits", personality?.personality_traits).slice(0, 3);
    const valueNames = listTexts("brand_kit_personality", "brand_values", personality?.brand_values).slice(0, 3);

    const constraints = [
      ...listTexts("brand_kit_governance", "behavioral_constraints", governance?.behavioral_constraints).slice(0, 2),
      ...toJsonArray(governance?.writing_constraints).slice(0, 1),
    ].slice(0, 3);

    const resolvedTone = expression ? resolveExpressionTone(expression) : null;
    const summary = {
      name: bk?.name || "",
      tagline: bk?.tagline || "",
      description: bk?.description || "",
      brand_voice: bk?.brand_voice || "",
      mission: core?.mission || "",
      vision: core?.vision || "",
      top_personality_traits: traitNames,
      top_values: valueNames,
      tone: resolvedTone?.tone_of_voice || {},
      tone_dimensions: resolvedTone?.tone_dimensions || {},
      voice_tone_semantics: VOICE_TONE_SEMANTICS,
      top_constraints: constraints,
      products: (products || []).map((p: Record<string, unknown>) => ({ name: p.name, type: p.type, usp: p.usp })),
      primary_audiences: (audience || []).filter((a: Record<string, unknown>) => a.is_primary).map((a: Record<string, unknown>) => ({
        persona_name: a.persona_name,
        persona_type: a.persona_type,
        demographics: a.demographics,
      })),
    };

    return { content: [{ type: "text", text: JSON.stringify(summary, null, 2) }] };
  },
};
