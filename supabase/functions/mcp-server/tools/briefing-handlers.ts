import { withActiveCards } from "../../_shared/section-writes.ts";
import type { ToolHandler } from "./types.ts";
import { VOICE_TONE_SEMANTICS } from "../../_shared/tone-dimensions.ts";
import { ACCESS_DENIED_RECOVERY, toolError } from "../tool-errors.ts";
import { verifyBrandKitAccess } from "../brand-access.ts";
import { buildBrandKitSectionToolMap } from "./section-map.ts";
import { normalizeGovernanceForRead } from "../json-helpers.ts";
import { readCompletenessHandlers } from "./read-completeness-handlers.ts";

/**
 * The briefing's own gap list is presence-based per section. The canonical
 * sequence (scrape → extract → analyze → build) lives in one place, so the
 * briefing borrows it rather than re-deriving an order of its own.
 */
async function canonicalNextStep(ctx: Parameters<ToolHandler>[0]): Promise<Record<string, unknown> | null> {
  try {
    const result = await readCompletenessHandlers.get_recommended_next_step(ctx);
    if (result.isError) return null;
    const parsed = JSON.parse((result.content as Array<{ text?: string }> | undefined)?.[0]?.text ?? "{}") as Record<string, unknown>;
    return {
      sequence: parsed.sequence,
      next_step: parsed.next_step,
      remaining_steps: parsed.remaining_steps,
      remaining_count: parsed.remaining_count,
      field_presence_pct: parsed.field_presence_pct,
      quality_score: parsed.quality_score,
      data_integrity_issues: parsed.data_integrity_issues,
    };
  } catch {
    return null;
  }
}

const SECTIONS = [
  "core",
  "personality",
  "expression",
  "governance",
  "products",
  "audience",
  "personas",
  "competitors",
  "seo",
  "expression_examples",
  "logos",
  "social_profiles",
  "knowledge_files",
  "visuals",
];

/**
 * Design-token fields on the kit that exist for a future developer-token
 * export. They are optional by design, so they are reported separately rather
 * than counted as missing brand data.
 */
const DEVELOPER_TOKEN_FIELDS = [
  "css_custom_properties", "color_roles", "font_scale", "line_heights", "letter_spacing",
  "shadow_scale", "border_radius_scale", "spacing_scale", "button_variants", "card_styles",
  "max_container_width", "breakpoints", "dark_mode_tokens", "tailwind_config", "css_variables_export",
];

/** Brand-facing visual fields that a real kit should carry. */
const BRAND_VISUAL_FIELDS = [
  "logo_url", "primary_color", "secondary_color", "accent_color", "background_color",
  "heading_font", "body_font", "color_details",
];

/**
 * A tone/dimension set where every value is the same round number is almost
 * always unseeded default data (the old 50/50/50 seed), not a measurement.
 */
export function looksLikeDefaultDimensions(values: unknown): boolean {
  if (!values || typeof values !== "object") return false;
  // Two live shapes: a flat map ({ energy: 50 }) and the UI's array of
  // { attribute, value } entries.
  const numbers = Array.isArray(values)
    ? (values as Array<Record<string, unknown>>)
      .map((entry) => entry?.value)
      .filter((v): v is number => typeof v === "number")
    : Object.values(values as Record<string, unknown>).filter(
      (v): v is number => typeof v === "number",
    );
  if (numbers.length < 2) return false;
  const first = numbers[0];
  return numbers.every((n) => n === first) && first % 10 === 0;
}

function fieldFill(value: unknown): boolean {
  if (value === null || value === undefined || value === "") return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") return Object.keys(value as object).length > 0;
  return true;
}

function countFields(row: Record<string, unknown> | null | undefined, fields: string[]) {
  const filled: string[] = [];
  const empty: string[] = [];
  for (const f of fields) {
    if (row && fieldFill(row[f])) filled.push(f);
    else empty.push(f);
  }
  return { filled, empty };
}

export const briefingHandlers: Record<string, ToolHandler> = {
  /**
   * One-call session bootstrap.
   *
   * Without `brand_kit_id`: returns kits the user can access and the
   * canonical next step.
   *
   * With `brand_kit_id`: returns brand kit metadata, a per-section health
   * report (last_updated_at, filled/empty field counts, flagged gaps),
   * the tool catalog scoped to each section, and recommended next steps.
   */
  get_agent_briefing: async (ctx) => {
    const { args, userId, supabaseAdmin } = ctx;
    const brandKitId = typeof args?.brand_kit_id === "string" ? args.brand_kit_id : null;
    const sectionMap = buildBrandKitSectionToolMap();

    if (!brandKitId) {
      const [{ data: owned }, { data: memberOf }] = await Promise.all([
        supabaseAdmin
          .from("brand_kits")
          .select("id, name, tagline, updated_at, completion_percentage")
          .eq("user_id", userId),
        supabaseAdmin
          .from("brand_kit_members")
          .select("role, brand_kits:brand_kit_id(id, name, tagline, updated_at, completion_percentage)")
          .eq("user_id", userId),
      ]);

      const seen = new Set<string>();
      const kits: unknown[] = [];
      for (const k of owned || []) {
        if (!k?.id || seen.has(k.id)) continue;
        seen.add(k.id);
        kits.push({ ...k, membership_role: "owner" });
      }
      for (const m of memberOf || []) {
        const k = m?.brand_kits;
        if (!k?.id || seen.has(k.id)) continue;
        seen.add(k.id);
        kits.push({ ...k, membership_role: String(m.role || "viewer") });
      }

      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            instructions:
              "This is the canonical session-bootstrap response. Pick the most relevant brand_kit_id, then call get_agent_briefing again with brand_kit_id to receive a per-section health report and recommended next steps.",
            brand_kits: kits,
            next_action: kits.length === 1
              ? `Call get_agent_briefing({ brand_kit_id: "${(kits[0] as { id: string }).id}" })`
              : "Call get_agent_briefing({ brand_kit_id }) for the kit the user wants to work on.",
            section_tool_map: sectionMap,
          }, null, 2),
        }],
      };
    }

    const hasAccess = await verifyBrandKitAccess(brandKitId, userId, supabaseAdmin);
    if (!hasAccess) {
      return toolError("Access denied to this brand kit", {
        code: "access_denied",
        tool: "get_agent_briefing",
        field: "brand_kit_id",
        recovery: ACCESS_DENIED_RECOVERY,
      });
    }

    const [
      { data: bk, error: bkError },
      { data: core },
      { data: personality },
      { data: expression },
      { data: governance },
      { data: products },
      { data: audience },
      { data: personas },
      { data: seo },
      { data: competitors },
      { data: socialProfiles },
      { data: logoAssets },
      { data: knowledgeFiles },
      { data: expressionExamples },
    ] = await Promise.all([
      // The visuals health block reads its columns off this row, so the select
      // has to carry them — a short list is what made a fully-populated palette
      // report as empty.
      supabaseAdmin.from("brand_kits").select(
        "id, name, tagline, description, industry_details, updated_at, completion_percentage, version, version_label, " +
        "logo_url, favicon_url, og_image_url, primary_color, secondary_color, accent_color, background_color, " +
        "heading_font, body_font, color_details, " +
        DEVELOPER_TOKEN_FIELDS.join(", "),
      ).eq("id", brandKitId).maybeSingle(),

      supabaseAdmin.from("brand_kit_core").select("*, updated_at").eq("brand_kit_id", brandKitId).maybeSingle(),
      supabaseAdmin.from("brand_kit_personality").select("*, updated_at").eq("brand_kit_id", brandKitId).maybeSingle(),
      supabaseAdmin.from("brand_kit_expression").select("*, updated_at").eq("brand_kit_id", brandKitId).maybeSingle(),
      supabaseAdmin.from("brand_kit_governance").select("*, updated_at").eq("brand_kit_id", brandKitId).maybeSingle(),
      supabaseAdmin.from("brand_kit_products").select("id, name, updated_at").eq("brand_kit_id", brandKitId).is("archived_at", null).eq("exclude_from_agent_context", false),
      supabaseAdmin.from("brand_kit_target_audience").select("id, persona_name, updated_at").eq("brand_kit_id", brandKitId).is("archived_at", null).eq("exclude_from_agent_context", false),
      supabaseAdmin.from("brand_kit_personas").select("id, name, updated_at").eq("brand_kit_id", brandKitId).is("archived_at", null).eq("exclude_from_agent_context", false),
      supabaseAdmin.from("brand_kit_seo").select("*, updated_at").eq("brand_kit_id", brandKitId).maybeSingle(),
      supabaseAdmin.from("brand_kit_competitors").select("id, name, updated_at").eq("brand_kit_id", brandKitId).is("archived_at", null).eq("exclude_from_agent_context", false),
      supabaseAdmin.from("social_profiles").select("id, platform, updated_at").eq("brand_kit_id", brandKitId),
      supabaseAdmin.from("brand_kit_logo_assets").select("id, label, updated_at").eq("brand_kit_id", brandKitId).is("archived_at", null).eq("exclude_from_agent_context", false),
      supabaseAdmin.from("user_knowledge_file_uploads").select("id, original_file_name, created_at").eq("brand_kit_id", brandKitId).is("archived_at", null).eq("exclude_from_agent_context", false),
      supabaseAdmin.from("expression_examples").select("id, updated_at").eq("brand_kit_id", brandKitId).is("archived_at", null).eq("exclude_from_agent_context", false),
    ]);

    if (bkError) {
      return toolError(`Database error: ${bkError.message}`, {
        code: "db_error",
        tool: "get_agent_briefing",
        retryable: true,
      });
    }

    if (!bk) {
      return toolError("Brand kit not found", {
        code: "not_found",
        tool: "get_agent_briefing",
        field: "brand_kit_id",
        suggestedFix: "Call list_brand_kits to get a valid id.",
      });
    }


    const lastUpdatedFromRows = (rows: Array<{ updated_at?: string | null }> | null | undefined) => {
      if (!rows || rows.length === 0) return null;
      return rows
        .map((r) => r.updated_at)
        .filter((d): d is string => !!d)
        .sort()
        .pop() ?? null;
    };

    const gov = normalizeGovernanceForRead(governance);
    // Counts cover active cards only: a list whose cards are all archived is empty.
    const coreActive = withActiveCards("brand_kit_core", core as Record<string, unknown> | null);
    const personalityActive = withActiveCards("brand_kit_personality", personality as Record<string, unknown> | null);
    const expressionActive = withActiveCards("brand_kit_expression", expression as Record<string, unknown> | null);

    const sections: Record<string, unknown> = {
      core: {
        last_updated_at: core?.updated_at ?? null,
        ...countFields(coreActive, [
          "mission", "vision", "brand_story", "brand_promises", "taglines", "storytelling_elements",
        ]),
        flagged_gaps: !core ? ["section_never_populated"] : [],
      },
      personality: {
        last_updated_at: personality?.updated_at ?? null,
        ...countFields(personalityActive, [
          "personality_traits", "brand_values", "brand_principles", "brand_moods",
        ]),
        flagged_gaps: !personality ? ["section_never_populated"] : [],
      },
      expression: {
        last_updated_at: expression?.updated_at ?? null,
        ...countFields(expressionActive, [
          "tone_of_voice", "tone_dimensions", "voice_archetypes", "verbal_style", "visual_style", "preferred_terminology",
        ]),
        flagged_gaps: (() => {
          const gaps: string[] = [];
          if (!expression) gaps.push("section_never_populated");
          // Stored canonically as { primary, secondary, antiArchetypes[] };
          // legacy rows may hold an array. Check entries in either shape.
          const rawArchetypes = (expression as { voice_archetypes?: unknown } | null)?.voice_archetypes;
          const archetypeEntries: unknown[] = Array.isArray(rawArchetypes)
            ? rawArchetypes
            : rawArchetypes && typeof rawArchetypes === "object"
              ? [
                (rawArchetypes as Record<string, unknown>).primary,
                (rawArchetypes as Record<string, unknown>).secondary,
                ...(Array.isArray((rawArchetypes as Record<string, unknown>).antiArchetypes) ? ((rawArchetypes as Record<string, unknown>).antiArchetypes as unknown[]) : []),
              ].filter(Boolean)
              : [];
          if (archetypeEntries.some((a) => !(a as { archetype_id?: string })?.archetype_id)) {
            gaps.push("voice_archetypes_not_linked_to_library");
          }

          return gaps;
        })(),
      },
      governance: {
        last_updated_at: governance?.updated_at ?? null,
        filled: [
          "behavioral_constraints", "writing_constraints", "negative_directory", "drift_prevention_prompts",
        ].filter((f) => fieldFill((gov as Record<string, unknown> | null)?.[f] ?? (governance as Record<string, unknown> | null)?.[f])),
        empty: [
          "behavioral_constraints", "writing_constraints", "negative_directory", "drift_prevention_prompts",
        ].filter((f) => !fieldFill((gov as Record<string, unknown> | null)?.[f] ?? (governance as Record<string, unknown> | null)?.[f])),
        flagged_gaps: !governance ? ["section_never_populated"] : [],
      },
      products: {
        count: (products || []).length,
        last_updated_at: lastUpdatedFromRows(products as Array<{ updated_at?: string }> | null),
        flagged_gaps: (products || []).length === 0 ? ["no_products"] : [],
      },
      audience: {
        count: (audience || []).length,
        last_updated_at: lastUpdatedFromRows(audience as Array<{ updated_at?: string }> | null),
        flagged_gaps: (audience || []).length === 0 ? ["no_audience_personas"] : [],
      },
      personas: {
        count: (personas || []).length,
        last_updated_at: lastUpdatedFromRows(personas as Array<{ updated_at?: string }> | null),
        flagged_gaps: (personas || []).length === 0 ? ["no_ai_personas"] : [],
      },
      competitors: {
        count: (competitors || []).length,
        last_updated_at: lastUpdatedFromRows(competitors as Array<{ updated_at?: string }> | null),
        flagged_gaps: (competitors || []).length === 0 ? ["no_competitors"] : [],
      },
      seo: {
        last_updated_at: seo?.updated_at ?? null,
        ...countFields(seo as Record<string, unknown> | null, ["keywords"]),
        flagged_gaps: !seo ? ["section_never_populated"] : [],
      },
      expression_examples: {
        count: (expressionExamples || []).length,
        last_updated_at: lastUpdatedFromRows(expressionExamples as Array<{ updated_at?: string }> | null),
        flagged_gaps: (expressionExamples || []).length === 0 ? ["no_examples"] : [],
      },
      logos: {
        count: (logoAssets || []).length,
        last_updated_at: lastUpdatedFromRows(logoAssets as Array<{ updated_at?: string }> | null),
        flagged_gaps: (logoAssets || []).length === 0 ? ["no_logo_assets"] : [],
      },
      social_profiles: {
        count: (socialProfiles || []).length,
        last_updated_at: lastUpdatedFromRows(socialProfiles as Array<{ updated_at?: string }> | null),
        flagged_gaps: [],
      },
      knowledge_files: {
        count: (knowledgeFiles || []).length,
        last_updated_at: lastUpdatedFromRows(knowledgeFiles as Array<{ updated_at?: string }> | null),
        flagged_gaps: [],
      },
      visuals: {
        last_updated_at: bk.updated_at ?? null,
        ...countFields(bk as unknown as Record<string, unknown>, BRAND_VISUAL_FIELDS),
        developer_design_tokens: {
          note:
            "Optional. These power the developer token export, not brand identity — an empty value here is not a gap.",
          filled: DEVELOPER_TOKEN_FIELDS.filter((f) => fieldFill((bk as unknown as Record<string, unknown>)[f])),
          empty: DEVELOPER_TOKEN_FIELDS.filter((f) => !fieldFill((bk as unknown as Record<string, unknown>)[f])),
        },
        flagged_gaps: (() => {
          const gaps: string[] = [];
          const details = (bk as unknown as Record<string, unknown>).color_details;
          if (details && typeof details === "object") {
            const missingUsage = Object.entries(details as Record<string, Record<string, unknown>>)
              .filter(([, entry]) => {
                const light = (entry?.light ?? {}) as Record<string, unknown>;
                return !fieldFill(light.useWhen) && !fieldFill(light.description);
              })
              .map(([role]) => role);
            if (missingUsage.length > 0) {
              gaps.push(`color_usage_guidance_missing: ${missingUsage.join(", ")}`);
            }
          }
          return gaps;
        })(),
      },
    };

    // A silently-defaulted tone (all values identical, e.g. 50/50/50) is
    // indistinguishable from a real measurement, so surface it explicitly.
    const expressionRow = expression as Record<string, unknown> | null;
    const toneAttributes = (expressionRow?.tone_of_voice as Record<string, unknown> | null)?.attributes;
    if (looksLikeDefaultDimensions(toneAttributes)) {
      (sections.expression as { flagged_gaps: string[] }).flagged_gaps.push(
        "tone_of_voice_looks_like_unseeded_default (all attributes identical) — needs review",
      );
    }
    if (looksLikeDefaultDimensions(expressionRow?.tone_dimensions)) {
      (sections.expression as { flagged_gaps: string[] }).flagged_gaps.push(
        "tone_dimensions_look_like_unseeded_default (all values identical) — needs review",
      );
    }

    const recommended: string[] = [];
    for (const name of SECTIONS) {
      const s = sections[name] as { flagged_gaps?: string[]; empty?: string[] };
      if (s?.flagged_gaps?.includes("section_never_populated")) {
        const writeTool = sectionMap[name]?.write?.[0];
        if (writeTool) recommended.push(`${name} is empty — call ${writeTool}`);
      } else if (s?.empty && s.empty.length > 0) {
        const writeTool = sectionMap[name]?.write?.[0];
        if (writeTool) recommended.push(`${name} missing fields ${s.empty.join(", ")} — call ${writeTool}`);
      }
    }

    const sequenced = await canonicalNextStep(ctx);

    return {
      content: [{
        type: "text",
        text: JSON.stringify({
          instructions:
            "Use this briefing as the single source of truth for what is filled in, what is missing, and which tool writes each section. Do `sequenced_plan.next_step` FIRST — it is the canonical scrape → extract → analyze → build order. Treat recommended_next_steps as the per-section backlog behind it.",
          brand_kit: {
            id: bk.id,
            name: bk.name,
            tagline: bk.tagline,
            description: bk.description,
            industry_details: bk.industry_details,
            version: bk.version,
            // major.minor display version (identity changes raise major; records and fit scores raise minor).
            version_label: bk.version_label,
            completion_percentage: bk.completion_percentage,
            updated_at: bk.updated_at,
          },
          sections,
          voice_tone_semantics: VOICE_TONE_SEMANTICS,
          tools_by_section: sectionMap,
          sequenced_plan: sequenced ?? { note: "Sequenced plan unavailable — call get_recommended_next_step directly." },
          recommended_next_steps: recommended.slice(0, 8),
        }, null, 2),
      }],
    };
  },
};
