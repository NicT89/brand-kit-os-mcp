import { withActiveCardsAll } from "../../_shared/section-writes.ts";
import { cardListSpec, cardText } from "../../_shared/card-ops.ts";
import type { ToolHandler } from "./types.ts";
import { ACCESS_DENIED_RECOVERY, toolError } from "../tool-errors.ts";
import { normalizeGovernanceForRead, normalizeNegativeDirectoryForRead, toJsonArray } from "../json-helpers.ts";
import { verifyBrandKitAccess } from "../brand-access.ts";
import { describeToneDimensions, resolveExpressionTone, VOICE_TONE_SEMANTICS } from "../../_shared/tone-dimensions.ts";
import { applyPlatformOverrides, fetchPlatformOverrides } from "./platform-expression.ts";
import { recordAuditFields } from "../audit.ts";
import {
  BRAND_CONTEXT_TASK_TYPE_IDS,
  getBrandContextTaskType,
  isBundleTaskType,
  sectionsForTaskType,
  taskTypeUsageAudit,
} from "../../_shared/brand-context-task-types.ts";


export const readContextHandlers: Record<string, ToolHandler> = {
  get_brand_context_for_agent: async (ctx) => {
    const { args, userId, supabaseAdmin, requestId } = ctx;
    const { brand_kit_id, task_type, persona_name, platform, include_knowledge_index } = args as {
      brand_kit_id?: string;
      task_type?: string;
      persona_name?: string;
      platform?: string;
      include_knowledge_index?: boolean;
    };
    // Every call records its task_type and platform (recognised or not) on the
    // request log, so request types the registry lacks show up in
    // mcp_request_logs (resource_type = 'brand_context').
    await recordAuditFields(supabaseAdmin, requestId, taskTypeUsageAudit(task_type, platform));
    if (!brand_kit_id || !task_type) {
      return toolError("brand_kit_id and task_type are required", {
        code: "validation_error",
        recovery: `Provide both brand_kit_id (UUID) and task_type (one of ${BRAND_CONTEXT_TASK_TYPE_IDS.join(", ")}).`,
      });
    }
    // An unknown task_type used to fall back to a summary-only bundle without
    // saying so, so a typo returned almost nothing and looked like success.
    if (!getBrandContextTaskType(task_type)) {
      return toolError(`task_type ${JSON.stringify(task_type)} is not valid. Valid values: ${BRAND_CONTEXT_TASK_TYPE_IDS.join(", ")}.`, {
        code: "validation_error",
        tool: "get_brand_context_for_agent",
        field: "task_type",
        recovery: `Use one of: ${BRAND_CONTEXT_TASK_TYPE_IDS.join(", ")}. content_generation is the bundle for writing.`,
      });
    }
    const hasAccess = await verifyBrandKitAccess(brand_kit_id, userId, supabaseAdmin);
    if (!hasAccess) {
      return toolError("Access denied to this brand kit", { code: "access_denied", recovery: ACCESS_DENIED_RECOVERY });
    }

    // Section lists live in _shared/brand-context-task-types.ts (the registry).
    const needed: string[] = [...sectionsForTaskType(task_type)];
    const platformLc = platform ? String(platform).toLowerCase().trim() : null;

    // Filter helper: keep items whose `platform` field is null/undefined/"all" or matches
    const matchesPlatform = (item: unknown): boolean => {
      if (!platformLc) return true;
      if (!item || typeof item !== "object") return true;
      const p = (item as Record<string, unknown>).platform;
      if (p == null || p === "") return true;
      const pStr = String(p).toLowerCase();
      return pStr === "all" || pStr === platformLc;
    };

    const fetches: Record<string, Promise<{ data: unknown }>> = {};
    if (needed.includes("summary") || needed.includes("core")) {
      fetches.bk = supabaseAdmin.from("brand_kits").select("name, tagline, description, brand_voice").eq("id", brand_kit_id).maybeSingle();
      fetches.core = supabaseAdmin.from("brand_kit_core").select("mission, vision").eq("brand_kit_id", brand_kit_id).maybeSingle();
    }
    if (needed.includes("expression") || needed.includes("summary")) {
      fetches.expression = supabaseAdmin.from("brand_kit_expression").select("tone_of_voice, tone_dimensions, verbal_style, preferred_terminology").eq("brand_kit_id", brand_kit_id).maybeSingle();
    }
    if (needed.includes("governance")) {
      fetches.governance = supabaseAdmin.from("brand_kit_governance").select("behavioral_constraints, negative_directory, writing_constraints, drift_prevention_prompts").eq("brand_kit_id", brand_kit_id).maybeSingle();
      fetches.antiSlop = supabaseAdmin.from("brand_kit_anti_slop_rules").select("rule_type, value, replacement, reason, severity, limit_count, every_n_paragraphs, platforms").eq("brand_kit_id", brand_kit_id).is("archived_at", null).eq("exclude_from_agent_context", false);
    }
    if (needed.includes("audience")) {
      // `source` rides along so a content agent can tell an extracted fact from
      // a generated one. Without it every persona read as equally verified.
      fetches.audience = supabaseAdmin.from("brand_kit_target_audience").select("persona_name, persona_type, is_primary, source, demographics, goals_motivations, frustrations_pain_points, preferred_channels, core_motivation, buying_behavior").eq("brand_kit_id", brand_kit_id).is("archived_at", null).eq("exclude_from_agent_context", false);
    }
    if (needed.includes("products")) {
      fetches.products = supabaseAdmin.from("brand_kit_products").select("name, type, usp, short_description, description, key_benefits, competitive_differentiation, product_url, product_urls:brand_kit_product_urls(url,label,is_primary)").eq("brand_kit_id", brand_kit_id).is("archived_at", null).eq("exclude_from_agent_context", false);
    }
    if(needed.includes('products') || needed.includes('audience')) {
      fetches.partners=supabaseAdmin.from('brand_kit_partners').select('name,partner_type,description,website_url,relationship_status,evidence_sources,source').eq('brand_kit_id',brand_kit_id).is('archived_at', null).eq('exclude_from_agent_context', false);
    }
    if (needed.includes("personality")) {
      fetches.personality = supabaseAdmin.from("brand_kit_personality").select("personality_traits, brand_values").eq("brand_kit_id", brand_kit_id).maybeSingle();
    }
    if (needed.includes("competitors")) {
      fetches.competitors = supabaseAdmin.from("brand_kit_competitors").select("name, tagline, value_propositions, brand_personality").eq("brand_kit_id", brand_kit_id).is("archived_at", null).eq("exclude_from_agent_context", false);
    }
    if (needed.includes("personas")) {
      const personaQuery = supabaseAdmin.from("brand_kit_personas").select("*").eq("brand_kit_id", brand_kit_id).eq("is_active", true).is("archived_at", null).eq("exclude_from_agent_context", false);
      fetches.personas = persona_name ? personaQuery.ilike("name", `%${persona_name}%`) : personaQuery;
    }
    if (needed.includes("examples")) {
      let exQ = supabaseAdmin.from("expression_examples").select("platform, source, context_type, original_content, user_response").eq("brand_kit_id", brand_kit_id).is("archived_at", null).eq("exclude_from_agent_context", false);
      if (platformLc) exQ = exQ.ilike("platform", platformLc);
      fetches.examples = exQ;
    }
    if (needed.includes("knowledge_index") && include_knowledge_index !== false) {
      fetches.knowledge = supabaseAdmin
        .from("user_knowledge_file_uploads")
        .select("id, title, description, relevance_hint, tags, category, platform_context")
        .eq("brand_kit_id", brand_kit_id)
        .is("archived_at", null)
        .eq("exclude_from_agent_context", false)
        .order("created_at", { ascending: false });
    }
    if (needed.includes("visuals")) {
      fetches.visuals = supabaseAdmin
        .from("brand_kits")
        .select("primary_color, secondary_color, accent_color, additional_colors, background_color, text_primary_color, text_secondary_color, link_color, color_scheme, color_details, color_roles, custom_1_color, custom_2_color, custom_3_color, custom_4_color, heading_font, body_font, paragraph_font, font_sizes, font_weights, fonts_list, font_scale")
        .eq("id", brand_kit_id)
        .maybeSingle();
    }
    if (needed.includes("logos")) {
      fetches.logos = supabaseAdmin
        .from("brand_kit_logo_assets")
        .select("asset_key, label, url, description, usage_guidelines, is_default, sort_order")
        .eq("brand_kit_id", brand_kit_id)
        .is("archived_at", null)
        .eq("exclude_from_agent_context", false)
        .order("sort_order", { ascending: true });
    }
    if (needed.includes("compliance")) {
      fetches.compliance = supabaseAdmin
        .from("library_compliance_standards")
        .select("*");
    }

    // What was actually read, named for the caller. The registry's section
    // list under-reported: summary always loads expression, and products or
    // audience also load partners.
    const FETCH_SECTION: Record<string, string> = {
      bk: "brand", core: "core", expression: "expression", governance: "governance", antiSlop: "anti_slop_rules",
      audience: "audience", products: "products", partners: "partners", personality: "personality",
      competitors: "competitors", personas: "personas", examples: "examples", knowledge: "knowledge_index",
      visuals: "visuals", logos: "logos", compliance: "compliance",
    };
    const sectionsLoaded = Object.keys(fetches).map((k) => FETCH_SECTION[k] ?? k);

    const resolved: Record<string, unknown> = {};
    for (const [key, promise] of Object.entries(fetches)) {
      const { data } = await promise;
      resolved[key] = data;
    }
    // Active cards only, everywhere below: archived cards never reach an agent.
    Object.assign(resolved, withActiveCardsAll({ core: resolved.core, personality: resolved.personality, expression: resolved.expression }));

    // Platform overrides live on social_profiles.expression_overrides. A caller
    // that names a platform gets the voice the user configured for it, not the
    // global voice with platform-shaped filtering applied on top.
    let platformOverrideInfo: { overridden_fields: string[]; profile_type: string | null } | null = null;
    if (platformLc && resolved.expression !== undefined) {
      const { overrides, profileType } = await fetchPlatformOverrides(supabaseAdmin, brand_kit_id, platformLc);
      if (overrides) {
        const merged = applyPlatformOverrides(
          resolved.expression as Record<string, unknown> | null,
          overrides,
          platformLc,
          profileType,
        );
        resolved.expression = merged.expression;
        platformOverrideInfo = { overridden_fields: merged.overridden_fields, profile_type: merged.profile_type };
      }
    }



    // Reorder verbal_style slots for platform if provided
    const rawExpression = resolved.expression as Record<string, unknown> | null;
    const expression = rawExpression ? resolveExpressionTone(rawExpression) : null;
    if (expression && platformLc && expression.verbal_style && typeof expression.verbal_style === "object") {
      const vs = expression.verbal_style as Record<string, unknown>;
      const entries = Object.entries(vs);
      const matches = (v: unknown) => {
        if (!v || typeof v !== "object") return false;
        const rec = v as Record<string, unknown>;
        const hay = `${rec.name ?? ""} ${rec.use_when ?? ""}`.toLowerCase();
        return hay.includes(platformLc);
      };
      entries.sort(([, a], [, b]) => Number(matches(b)) - Number(matches(a)));
      expression.verbal_style = Object.fromEntries(entries);
    }

    // Apply platform filter to governance arrays
    const rawGov = normalizeGovernanceForRead(resolved.governance as Record<string, unknown> | null);
    const governance: Record<string, unknown> | null = rawGov ? { ...rawGov } : null;
    if (governance) {
      // Anti-slop rules are part of the writing rules an agent must obey.
      const slop = Array.isArray(resolved.antiSlop) ? (resolved.antiSlop as Array<{ platforms?: string[] | null }>) : [];
      governance.anti_slop_rules = slop.filter((r) => !platformLc || !r.platforms?.length || r.platforms.some((p) => p.toLowerCase() === platformLc));
    }
    if (governance && platformLc) {
      for (const key of ["behavioral_constraints", "writing_constraints", "drift_prevention_prompts"]) {
        const arr = governance[key];
        if (Array.isArray(arr)) governance[key] = arr.filter(matchesPlatform);
      }
    }

    // Knowledge index client-side filter by platform / tags
    let knowledgeFiltered = resolved.knowledge as Array<Record<string, unknown>> | undefined;
    if (Array.isArray(knowledgeFiltered) && platformLc) {
      knowledgeFiltered = knowledgeFiltered.filter((f) => {
        const pc = f.platform_context ? String(f.platform_context).toLowerCase() : null;
        if (!pc) return true;
        if (pc === platformLc) return true;
        const tags = Array.isArray(f.tags) ? (f.tags as unknown[]).map((t) => String(t).toLowerCase()) : [];
        return tags.includes(platformLc);
      });
    }

    const bk = resolved.bk as Record<string, string> | null;
    const core = resolved.core as Record<string, string> | null;
    const lines: string[] = [
      `# Brand Context: ${bk?.name || "Unknown Brand"}`,
      bk?.tagline ? `**Tagline:** ${bk.tagline}` : "",
      bk?.brand_voice ? `**Brand Voice:** ${bk.brand_voice}` : "",
      core?.mission ? `**Mission:** ${core.mission}` : "",
      core?.vision ? `**Vision:** ${core.vision}` : "",
      platformLc ? `**Platform:** ${platformLc}` : "",
      platformOverrideInfo
        ? `**Platform voice overrides applied:** ${platformOverrideInfo.overridden_fields.join(", ")}${platformOverrideInfo.profile_type ? ` (from the ${platformOverrideInfo.profile_type} profile)` : ""}`
        : "",
    ].filter(Boolean);

    if (expression) {
      lines.push(`\n${VOICE_TONE_SEMANTICS.voice}\n${VOICE_TONE_SEMANTICS.tone}`);
      if (expression.tone_of_voice) lines.push(`\n## Tone of Voice\n${JSON.stringify(expression.tone_of_voice)}`);
      if (expression.tone_dimensions) {
        const described = describeToneDimensions(expression.tone_dimensions as Record<string, unknown>);
        const payload = Object.keys(described).length ? described : expression.tone_dimensions;
        lines.push(`**Tone Dimensions:** ${JSON.stringify(payload)}`);
      }
      if (expression.verbal_style) lines.push(`**Verbal Style:** ${JSON.stringify(expression.verbal_style)}`);
      if (expression.preferred_terminology) lines.push(`**Preferred Terms:** ${JSON.stringify(Array.isArray(expression.preferred_terminology) ? (expression.preferred_terminology as Record<string, unknown>[]).map((t) => (t && typeof t === "object" ? (({ id: _id, ...rest }) => rest)(t) : t)) : expression.preferred_terminology)}`);
    }


    if (governance) {
      lines.push("\n## Governance Rules");
      if (Array.isArray(governance.behavioral_constraints) && governance.behavioral_constraints.length) {
        lines.push(`**Constraints:**\n${(governance.behavioral_constraints as Record<string, string>[]).map((c) => `- ${cardText(c, cardListSpec("brand_kit_governance.behavioral_constraints"))}`).join("\n")}`);
      }
      if (Array.isArray(governance.writing_constraints) && governance.writing_constraints.length) {
        lines.push(`**Writing Rules:** ${JSON.stringify(governance.writing_constraints)}`);
      }
      if (Array.isArray(governance.drift_prevention_prompts) && governance.drift_prevention_prompts.length) {
        lines.push(`**Drift Prevention:**\n${(governance.drift_prevention_prompts as unknown[]).map((d) => `- ${cardText(d, cardListSpec("brand_kit_governance.drift_prevention_prompts"))}`).join("\n")}`);
      }
      // The canonical shape is Array<{term, category, …}>; the legacy
      // `{forbidden_words: []}` object is converted to it by
      // normalizeNegativeDirectoryForRead. Reading `.forbidden_words` off the
      // canonical array yielded undefined, so this line was never emitted and
      // every agent pulling brand context received zero banned terms.
      const slopRules = Array.isArray(governance.anti_slop_rules) ? (governance.anti_slop_rules as Array<{ rule_type: string; value: string; severity?: string; replacement?: string | null }>) : [];
      if (slopRules.length) {
        lines.push(`**Anti-slop rules:** ${slopRules.map((r) => `${r.severity === "soft" ? "[soft]" : "[hard]"} ${r.rule_type}: ${r.value}${r.replacement ? ` -> ${r.replacement}` : ""}`).join("; ")}`);
      }
      const negativeDirectory = normalizeNegativeDirectoryForRead(governance.negative_directory);
      if (negativeDirectory.length) {
        lines.push(
          `**Never use:** ${negativeDirectory.map((item) => item.reason ? `${item.term} (${item.reason})` : item.term).join(", ")}`,
        );
      }
    }

    const personality = resolved.personality as Record<string, unknown[]> | null;
    if (personality) {
      if (Array.isArray(personality.personality_traits) && personality.personality_traits.length) {
        // A trait with its "but not" line and an example is something an agent can
        // apply; a bare label is not, so render the pair whenever the kit has one.
        const traits = (personality.personality_traits as Record<string, string>[])
          .map((t) => {
            const title = t.title || t.name;
            if (!title) return null;
            let line = t.but_not ? `- **${title}**, but not ${t.but_not}` : `- **${title}**`;
            if (t.description) line += `: ${t.description}`;
            if (t.example) line += ` Sounds like: "${t.example}"`;
            return line;
          })
          .filter(Boolean)
          .join("\n");
        if (traits) lines.push(`\n## Personality Traits\n${traits}`);
      }
      if (Array.isArray(personality.brand_values) && personality.brand_values.length) {
        const values = (personality.brand_values as Record<string, string>[]).map((v) => v.name).filter(Boolean).join(", ");
        if (values) lines.push(`**Brand Values:** ${values}`);
      }
    }

    if (Array.isArray(resolved.audience) && resolved.audience.length) {
      lines.push("\n## Target Audience");
      (resolved.audience as Record<string, unknown>[]).forEach((a) => {
        // Anything not human-authored is marked, so downstream copy can hedge
        // on an inferred persona instead of treating it as established fact.
        const provenance = typeof a.source === "string" && a.source && a.source !== "manual" ? ` [${a.source}]` : "";
        lines.push(`**${a.persona_name}** (${a.persona_type})${provenance}: ${a.core_motivation || ""} — Goals: ${(toJsonArray(a.goals_motivations) as string[]).slice(0, 2).join("; ")}`);
      });
    }

    if (Array.isArray(resolved.products) && resolved.products.length) {
      lines.push("\n## Products & Services");
      (resolved.products as Record<string, unknown>[]).forEach((p) => {
        lines.push(`**${p.name}** (${p.type || "N/A"}): ${p.usp || p.short_description || p.description || ""}`);
        if(Array.isArray(p.product_urls)) for(const value of p.product_urls){const source=value as Record<string,unknown>;lines.push(`Source: ${source.url}${source.is_primary?' (primary)':''}`);}
      });
    }

    if(Array.isArray(resolved.partners)&&resolved.partners.length){
      lines.push('\n## Partners');
      for(const value of resolved.partners){const p=value as Record<string,unknown>;lines.push(`**${p.name}** (${p.partner_type}): ${p.description??''} — ${p.website_url??''}`);}
    }
    if (Array.isArray(resolved.examples) && resolved.examples.length) {
      lines.push(`\n## Example Content${platformLc ? ` (${platformLc})` : ""}`);
      (resolved.examples as Record<string, unknown>[]).slice(0, 5).forEach((e) => {
        lines.push(`- [${e.platform}/${e.context_type || "n/a"}] ${String(e.user_response ?? "").slice(0, 200)}`);
      });
    }

    if (Array.isArray(knowledgeFiltered) && knowledgeFiltered.length) {
      lines.push("\n## Knowledge Files (metadata only — call get_knowledge_file for bodies)");
      knowledgeFiltered.forEach((f) => {
        lines.push(`- **${f.title}** (${f.category ?? "uncategorized"}, platform=${f.platform_context ?? "any"}): ${f.relevance_hint ?? f.description ?? ""} [id=${f.id}]`);
      });
    }

    if (Array.isArray(resolved.personas) && resolved.personas.length) {
      const persona = persona_name
        ? (resolved.personas as Record<string, unknown>[]).find((p) => String(p.name).toLowerCase().includes(String(persona_name).toLowerCase()))
        : (resolved.personas as Record<string, unknown>[])[0];

      if (persona) {
        lines.push(`\n## Active Persona: ${persona.name}`);
        if (persona.role_definition) lines.push(`**Role:** ${persona.role_definition}`);
        if (persona.function_description) lines.push(`**Function:** ${persona.function_description}`);
        if (Array.isArray(persona.behavioral_rules) && persona.behavioral_rules.length) {
          lines.push(`**Rules:**\n${(persona.behavioral_rules as string[]).map((r) => `- ${r}`).join("\n")}`);
        }
        if (Array.isArray(persona.negative_guardrails) && persona.negative_guardrails.length) {
          lines.push(`**Never:**\n${(persona.negative_guardrails as string[]).map((r) => `- ${r}`).join("\n")}`);
        }
      }
    }

    if (Array.isArray(resolved.competitors) && resolved.competitors.length) {
      lines.push("\n## Competitive Landscape");
      (resolved.competitors as Record<string, unknown>[]).forEach((c) => {
        lines.push(`**${c.name}:** ${c.tagline || ""} — ${(toJsonArray(c.value_propositions) as string[]).slice(0, 1).join("")}`);
      });
    }

    const visuals = resolved.visuals as Record<string, unknown> | null;
    const logos = (resolved.logos as unknown[]) ?? [];
    const compliance = (resolved.compliance as unknown[]) ?? [];
    const personas = (resolved.personas as unknown[]) ?? [];
    const competitors = (resolved.competitors as unknown[]) ?? [];
    const products = (resolved.products as unknown[]) ?? [];
    const audience = (resolved.audience as unknown[]) ?? [];

    let bundle: Record<string, unknown> | undefined;
    if (isBundleTaskType(task_type)) {
      switch (task_type) {
        case "content_generation":
          bundle = {
            expression,
            governance,
            examples: (resolved.examples as unknown[]) ?? [],
            audience,
            personality,
            knowledge_files: knowledgeFiltered ?? [],
          };
          break;
        case "visual":
          bundle = {
            visuals,
            logos,
            personality,
            knowledge_files: knowledgeFiltered ?? [],
          };
          break;
        case "audience":
          bundle = {
            audience,
            personas,
            personality,
            knowledge_files: knowledgeFiltered ?? [],
          };
          break;
        case "competitive":
          bundle = {
            core,
            brand: bk,
            products,
            competitors,
            positioning: expression ? { tone_of_voice: expression.tone_of_voice, preferred_terminology: expression.preferred_terminology } : null,
            knowledge_files: knowledgeFiltered ?? [],
          };
          break;
        case "governance":
          bundle = {
            governance,
            compliance_library: compliance,
            // writing_constraints used to carry expression.preferred_terminology.
            writing_constraints: governance?.writing_constraints ?? null,
            preferred_terminology: expression?.preferred_terminology ?? null,
            knowledge_files: knowledgeFiltered ?? [],
          };
          break;
        case "health": {
          const section = (name: string, present: boolean, count?: number) => ({ name, present, ...(count !== undefined ? { count } : {}) });
          bundle = {
            summary: {
              brand_kit_id,
              name: bk?.name ?? null,
              has_tagline: Boolean(bk?.tagline),
              has_description: Boolean(bk?.description),
            },
            sections: [
              section("core", Boolean(core?.mission || core?.vision)),
              section("expression", Boolean(expression?.tone_of_voice || expression?.verbal_style)),
              section("governance", Boolean(governance && Object.keys(governance).length > 0)),
              section("personality", Boolean(personality?.personality_traits || personality?.brand_values)),
              section("visuals", Boolean(visuals?.primary_color || visuals?.heading_font)),
              section("logos", logos.length > 0, logos.length),
              section("audience", audience.length > 0, audience.length),
              section("personas", personas.length > 0, personas.length),
              section("products", products.length > 0, products.length),
              section("competitors", competitors.length > 0, competitors.length),
              section("knowledge_files", (knowledgeFiltered?.length ?? 0) > 0, knowledgeFiltered?.length ?? 0),
            ],
          };
          break;
        }
      }
    }

    return {
      content: [{
        type: "text",
        text: JSON.stringify({
          task_type,
          platform: platformLc,
          brand_kit_id,
          sections_requested: needed,
          sections_loaded: platformOverrideInfo ? [...sectionsLoaded, "platform_overrides"] : sectionsLoaded,
          ...(bundle ? { bundle: {...bundle, ...(resolved.partners?{partners:resolved.partners}:{})} } : {}),
          context: lines.join("\n"),
        }, null, 2),
      }],
    };
  },

  get_persona_system_prompt: async (ctx) => {
    const { args, userId, supabaseAdmin } = ctx;
    const { brand_kit_id, persona_name } = args;
    if (!brand_kit_id || !persona_name) {
      return toolError("brand_kit_id and persona_name are required", {
        code: "validation_error",
        recovery: "Call get_brand_kit_personas first to find a valid persona_name.",
      });
    }
    const hasAccess = await verifyBrandKitAccess(brand_kit_id, userId, supabaseAdmin);
    if (!hasAccess) {
      return toolError("Access denied to this brand kit", { code: "access_denied", recovery: ACCESS_DENIED_RECOVERY });
    }

    const { data: personas } = await supabaseAdmin
      .from("brand_kit_personas")
      .select("*")
      .eq("brand_kit_id", brand_kit_id)
      .eq("is_active", true)
      .is("archived_at", null)
      .eq("exclude_from_agent_context", false)
      .ilike("name", `%${persona_name}%`);

    if (!personas?.length) {
      return toolError(`No active persona found matching "${persona_name}"`, {
        code: "not_found",
        recovery: "Call get_brand_kit_personas to list available personas in this brand kit.",
      });
    }
    const persona = personas[0];

    const { data: bk } = await supabaseAdmin
      .from("brand_kits")
      .select("name, brand_voice")
      .eq("id", brand_kit_id)
      .maybeSingle();

    const lines: string[] = [
      `You are ${persona.name}, ${bk?.name || "the brand"}'s ${persona.role_definition || "AI assistant"}.`,
      "",
    ];

    if (persona.function_description) {
      lines.push(`Your purpose: ${persona.function_description}`, "");
    }

    if (Array.isArray(persona.tasks) && persona.tasks.length) {
      lines.push("Your primary tasks:");
      (persona.tasks as string[]).forEach((t) => lines.push(`- ${t}`));
      lines.push("");
    }

    if (Array.isArray(persona.behavioral_rules) && persona.behavioral_rules.length) {
      lines.push("You must always:");
      (persona.behavioral_rules as string[]).forEach((r) => lines.push(`- ${r}`));
      lines.push("");
    }

    if (Array.isArray(persona.negative_guardrails) && persona.negative_guardrails.length) {
      lines.push("You must never:");
      (persona.negative_guardrails as string[]).forEach((r) => lines.push(`- ${r}`));
      lines.push("");
    }

    const voiceProfile = persona.voice_profile as { personality_pillars?: string[] } | null;
    if (voiceProfile?.personality_pillars?.length) {
      lines.push(`Your personality is defined by: ${voiceProfile.personality_pillars.join(", ")}.`, "");
    }

    const lexicon = persona.lexicon_syntax as { allowed_terms?: string[]; forbidden_terms?: string[] } | null;
    if (lexicon?.allowed_terms?.length) {
      lines.push(`Preferred language: ${lexicon.allowed_terms.join(", ")}`);
    }
    if (lexicon?.forbidden_terms?.length) {
      lines.push(`Never use: ${lexicon.forbidden_terms.join(", ")}`);
    }

    if (bk?.brand_voice) lines.push("", `Brand voice: ${bk.brand_voice}`);

    return {
      content: [{
        type: "text",
        text: JSON.stringify({
          persona_id: persona.id,
          persona_name: persona.name,
          purpose_type: persona.purpose_type,
          system_prompt: lines.join("\n").replace(/\n{3,}/g, "\n\n").trim(),
          persona_summary: {
            role: persona.role_definition,
            tasks: persona.tasks,
            tone_overrides: persona.tone_overrides,
          },
        }, null, 2),
      }],
    };
  },
};
