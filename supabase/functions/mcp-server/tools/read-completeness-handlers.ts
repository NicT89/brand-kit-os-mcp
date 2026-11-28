import { withActiveCards } from "../../_shared/section-writes.ts";
import { resolveToneDimensions } from "../../_shared/tone-dimensions.ts";
import type { ToolHandler } from "./types.ts";
import { ACCESS_DENIED_RECOVERY, toolError } from "../tool-errors.ts";
import { getMcpFieldMeta, MCP_AGENT_HINTS } from "../../_shared/brand-field-schemas.ts";
import { splitCompanyProfiles } from "../../_shared/company-profile-kinds.ts";
import { normalizeGovernanceForRead } from "../json-helpers.ts";
import { verifyBrandKitAccess } from "../brand-access.ts";
import { uncoveredDecisionMakerClusters } from "../role-clusters.ts";

export const readCompletenessHandlers: Record<string, ToolHandler> = {
  get_brand_kit_completeness: async (ctx) => {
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
      { data: bk }, { data: coreRow }, { data: personalityRow },
      { data: expressionRow }, { data: governance }, { data: products },
      { data: audience }, { data: personas }, { data: seo },
      { data: competitors }, { data: socialProfiles }, { data: logoAssets },
      { data: expressionExamples }, { data: companyProfiles },
    ] = await Promise.all([
      supabaseAdmin.from("brand_kits").select("name, tagline, description, brand_voice, primary_color, heading_font, body_font, color_details, logo_url").eq("id", brand_kit_id).maybeSingle(),
      supabaseAdmin.from("brand_kit_core").select("*").eq("brand_kit_id", brand_kit_id).maybeSingle(),
      supabaseAdmin.from("brand_kit_personality").select("*").eq("brand_kit_id", brand_kit_id).maybeSingle(),
      supabaseAdmin.from("brand_kit_expression").select("*").eq("brand_kit_id", brand_kit_id).maybeSingle(),
      supabaseAdmin.from("brand_kit_governance").select("*").eq("brand_kit_id", brand_kit_id).maybeSingle(),
      supabaseAdmin.from("brand_kit_products").select("id, name, description, short_description, long_description, product_url").eq("brand_kit_id", brand_kit_id),
      supabaseAdmin.from("brand_kit_target_audience").select("id, persona_name, is_primary, demographics, professional_context, frustrations_pain_points, goals_motivations").eq("brand_kit_id", brand_kit_id),
      supabaseAdmin.from("brand_kit_personas").select("id, name").eq("brand_kit_id", brand_kit_id),
      supabaseAdmin.from("brand_kit_seo").select("*").eq("brand_kit_id", brand_kit_id).maybeSingle(),
      // last_verified_at/updated_at are what the 90-day staleness check reads;
      // without them every competitor looked stale.
      supabaseAdmin.from("brand_kit_competitors").select(
        "id, name, long_description, intelligence_notes, target_icp, last_verified_at, updated_at, ownership_status, funding_status, market_position, target_market_overlap",
      ).eq("brand_kit_id", brand_kit_id),
      supabaseAdmin.from("social_profiles").select("id, platform").eq("brand_kit_id", brand_kit_id),
      supabaseAdmin.from("brand_kit_logo_assets").select("id, label").eq("brand_kit_id", brand_kit_id),
      supabaseAdmin.from("expression_examples").select("id").eq("brand_kit_id", brand_kit_id),
      // Customers and ideal company profiles share one table, split by kind.
      // Both were previously outside this report entirely, so live data problems
      // in them (an empty primary persona, corrupted company_size) were never
      // surfaced to a caller using this as a checklist.
      supabaseAdmin.from("brand_kit_company_profiles").select("id, name, profile_kind, company_size, decision_makers, description").eq("brand_kit_id", brand_kit_id),
    ]);
    // Completeness counts active cards only: an all-archived list is empty.
    const core = withActiveCards("brand_kit_core", coreRow);
    const personality = withActiveCards("brand_kit_personality", personalityRow);
    const expression = withActiveCards("brand_kit_expression", expressionRow);

    const { customers, companyIcps } = splitCompanyProfiles(
      (companyProfiles || []) as Record<string, unknown>[],
    );


    const isEmpty = (val: unknown) =>
      val === null || val === undefined || val === "" ||
      (Array.isArray(val) && val.length === 0) ||
      (typeof val === "object" && !Array.isArray(val) && Object.keys(val as object).length === 0);

    const fieldEntry = (field: string, upsertTool: string) => {
      const meta = getMcpFieldMeta(field, upsertTool);
      return {
        field,
        tool: meta.tool,
        preview_tool: meta.preview_tool,
        type: meta.type,
        example: meta.example,
        guidance: meta.guidance,
      };
    };

    const report: Record<string, unknown> = {
      brand_kit_id,
      brand_kit_name: bk?.name,
      mcp_hints: MCP_AGENT_HINTS,
      sections: {},
    };

    const rootMissing: unknown[] = [];
    if (isEmpty(bk?.tagline)) rootMissing.push(fieldEntry("tagline", "update_brand_kit"));
    if (isEmpty(bk?.description)) rootMissing.push(fieldEntry("description", "update_brand_kit"));
    if (isEmpty(bk?.brand_voice)) rootMissing.push(fieldEntry("brand_voice", "upsert_brand_kit_expression"));
    (report.sections as Record<string, unknown>).root = { status: rootMissing.length === 0 ? "complete" : "partial", missing_fields: rootMissing };

    const visualMissing: unknown[] = [];
    if (isEmpty(bk?.primary_color)) visualMissing.push(fieldEntry("primary_color", "update_brand_kit_visuals"));
    if (isEmpty(bk?.heading_font)) visualMissing.push(fieldEntry("heading_font", "update_brand_kit_visuals"));
    if (isEmpty(bk?.logo_url)) visualMissing.push(fieldEntry("logo_url", "update_brand_kit_visuals"));
    (report.sections as Record<string, unknown>).visual_identity = { status: visualMissing.length === 0 ? "complete" : "partial", missing_fields: visualMissing };

    const coreMissing: unknown[] = [];
    if (isEmpty(core?.mission)) coreMissing.push(fieldEntry("mission", "upsert_brand_kit_core"));
    if (isEmpty(core?.vision)) coreMissing.push(fieldEntry("vision", "upsert_brand_kit_core"));
    if (isEmpty(core?.brand_story)) coreMissing.push(fieldEntry("brand_story", "upsert_brand_kit_core"));
    if (isEmpty(core?.brand_promises)) coreMissing.push(fieldEntry("brand_promises", "upsert_brand_kit_core"));
    if (isEmpty(core?.taglines)) coreMissing.push(fieldEntry("taglines", "upsert_brand_kit_core"));
    if (isEmpty(core?.storytelling_elements)) coreMissing.push(fieldEntry("storytelling_elements", "upsert_brand_kit_core"));
    (report.sections as Record<string, unknown>).core = { status: !core ? "empty" : coreMissing.length === 0 ? "complete" : "partial", missing_fields: coreMissing };

    const personalityMissing: unknown[] = [];
    if (isEmpty(personality?.personality_traits)) personalityMissing.push(fieldEntry("personality_traits", "upsert_brand_kit_personality"));
    if (isEmpty(personality?.brand_values)) personalityMissing.push(fieldEntry("brand_values", "upsert_brand_kit_personality"));
    if (isEmpty(personality?.brand_principles)) personalityMissing.push(fieldEntry("brand_principles", "upsert_brand_kit_personality"));
    if (isEmpty(personality?.brand_moods)) personalityMissing.push(fieldEntry("brand_moods", "upsert_brand_kit_personality"));
    (report.sections as Record<string, unknown>).personality = { status: !personality ? "empty" : personalityMissing.length === 0 ? "complete" : "partial", missing_fields: personalityMissing };

    const expressionMissing: unknown[] = [];
    if (isEmpty(expression?.tone_of_voice)) expressionMissing.push(fieldEntry("tone_of_voice", "upsert_brand_kit_expression"));
    if (isEmpty(expression?.tone_dimensions)) expressionMissing.push(fieldEntry("tone_dimensions", "upsert_brand_kit_expression"));
    if (isEmpty(expression?.voice_archetypes)) expressionMissing.push(fieldEntry("voice_archetypes", "upsert_brand_kit_expression"));
    if (isEmpty(expression?.verbal_style)) expressionMissing.push(fieldEntry("verbal_style", "upsert_brand_kit_expression"));
    // visual_style is quality-checked below, so omitting it here surfaced the
    // field as a flagged gap with no matching guidance in missing_fields.
    if (isEmpty(expression?.visual_style)) expressionMissing.push(fieldEntry("visual_style", "upsert_brand_kit_expression"));
    if (isEmpty(expression?.preferred_terminology)) expressionMissing.push(fieldEntry("preferred_terminology", "upsert_brand_kit_expression"));

    (report.sections as Record<string, unknown>).expression = { status: !expression ? "empty" : expressionMissing.length === 0 ? "complete" : "partial", missing_fields: expressionMissing };

    const governanceMissing: unknown[] = [];
    const normalizedGov = normalizeGovernanceForRead(governance);
    if (isEmpty(normalizedGov?.behavioral_constraints)) governanceMissing.push(fieldEntry("behavioral_constraints", "upsert_brand_kit_governance"));
    if (isEmpty(normalizedGov?.negative_directory)) governanceMissing.push(fieldEntry("negative_directory", "upsert_brand_kit_governance"));
    if (isEmpty(normalizedGov?.writing_constraints)) governanceMissing.push(fieldEntry("writing_constraints", "upsert_brand_kit_governance"));

    if (isEmpty(normalizedGov?.drift_prevention_prompts)) governanceMissing.push(fieldEntry("drift_prevention_prompts", "upsert_brand_kit_governance"));
    (report.sections as Record<string, unknown>).governance = { status: !governance ? "empty" : governanceMissing.length === 0 ? "complete" : "partial", missing_fields: governanceMissing };

    const seoMissing: unknown[] = [];
    if (isEmpty(seo?.keywords)) seoMissing.push(fieldEntry("keywords", "upsert_brand_kit_seo"));
    (report.sections as Record<string, unknown>).seo = { status: !seo ? "empty" : seoMissing.length === 0 ? "complete" : "partial", missing_fields: seoMissing };

    (report.sections as Record<string, unknown>).products = { status: (products || []).length === 0 ? "empty" : "populated", count: (products || []).length };
    (report.sections as Record<string, unknown>).target_audience = { status: (audience || []).length === 0 ? "empty" : "populated", count: (audience || []).length };
    (report.sections as Record<string, unknown>).ai_personas = { status: (personas || []).length === 0 ? "empty" : "populated", count: (personas || []).length };
    (report.sections as Record<string, unknown>).competitors = { status: (competitors || []).length === 0 ? "empty" : "populated", count: (competitors || []).length };
    (report.sections as Record<string, unknown>).social_profiles = { status: (socialProfiles || []).length === 0 ? "empty" : "populated", count: (socialProfiles || []).length };
    (report.sections as Record<string, unknown>).logo_assets = { status: (logoAssets || []).length === 0 ? "empty" : "populated", count: (logoAssets || []).length };
    (report.sections as Record<string, unknown>).expression_examples = { status: (expressionExamples || []).length === 0 ? "empty" : "populated", count: (expressionExamples || []).length };
    (report.sections as Record<string, unknown>).customers = { status: customers.length === 0 ? "empty" : "populated", count: customers.length };
    (report.sections as Record<string, unknown>).company_icps = { status: companyIcps.length === 0 ? "empty" : "populated", count: companyIcps.length };

    const sectionStatuses = Object.values(report.sections as Record<string, { status: string }>);
    const complete = sectionStatuses.filter((s) => s.status === "complete" || s.status === "populated").length;
    // Two deliberately different metrics. `field_presence_pct` only asks "is
    // this section non-empty"; `quality_score` asks "does the content meet a
    // content bar". They diverge on purpose — a kit can be 93% present and 40%
    // good. `completeness_score` is kept as a deprecated alias of the presence
    // metric so existing callers keep working.
    report.field_presence_pct = Math.round((complete / sectionStatuses.length) * 100);
    report.presence_score = report.field_presence_pct;
    report.completeness_score = report.field_presence_pct;
    report.metrics_explained = {
      field_presence_pct: "Presence only: share of sections that have any content at all. Does not judge content quality.",
      quality_score: "Quality-weighted: share of quality checks passed (minimum lengths, minimum counts, valid references, no corrupted values). This is the number to track when building a kit out.",
      completeness_score: "DEPRECATED alias of field_presence_pct. Use field_presence_pct or quality_score explicitly.",
      ui_percentage: "The '% complete' shown in the Brand Kit OS app is computed in the database across every section and updates live; it is quality-weighted, not presence-only.",
    };


    // Quality scoring: stricter than presence. A field is "quality-filled" when
    // it is present AND meaningful (string length ≥ 10 chars, non-empty objects
    // for tone_dimensions, ≥ 2 populated slots for verbal_style/visual_style,
    // ≥ 1 archetype with archetype_id for voice_archetypes, etc.).
    const minStringLen = (v: unknown, n = 10) => typeof v === "string" && v.trim().length >= n;
    // brand_story is written by upsert_brand_kit_core as an object
    // ({ origin_story, founder_story, ... }), but older rows hold a plain
    // string. A string-only length check failed every object-shaped story.
    const storyTextLength = (v: unknown): number => {
      if (typeof v === "string") return v.trim().length;
      if (Array.isArray(v)) return v.reduce((sum: number, item) => sum + storyTextLength(item), 0);
      if (v && typeof v === "object") {
        return Object.values(v as Record<string, unknown>).reduce((sum: number, item) => sum + storyTextLength(item), 0);
      }
      return 0;
    };
    const populatedSlots = (obj: unknown, prefix: string) => {
      if (!obj || typeof obj !== "object" || Array.isArray(obj)) return 0;
      const o = obj as Record<string, unknown>;
      let count = 0;
      for (let i = 1; i <= 5; i++) {
        const slot = o[`${prefix}_${i}`] ?? o[`slot_${i}`];
        if (slot && typeof slot === "object" && Object.keys(slot as object).length > 1) count++;
      }
      return count;
    };
    const archetypesLinked = (() => {
      const raw = (expression as { voice_archetypes?: unknown } | null)?.voice_archetypes;
      if (!raw || typeof raw !== "object") return 0;
      // Canonical shape is { primary, secondary, antiArchetypes[] }; legacy rows
      // may still hold an array. Count linked entries in either shape.
      const entries: unknown[] = Array.isArray(raw)
        ? raw
        : [
          (raw as Record<string, unknown>).primary,
          (raw as Record<string, unknown>).secondary,
          ...(Array.isArray((raw as Record<string, unknown>).antiArchetypes) ? ((raw as Record<string, unknown>).antiArchetypes as unknown[]) : []),
        ];
      return entries.filter((a) => !!a && typeof a === "object" && !!(a as { archetype_id?: string }).archetype_id).length;
    })();

    // Data-integrity checks. These catch live corruption that a presence check
    // cannot see: a persona marked primary with no content, and normalization
    // garbage such as "enterprise-b1bdc21a" in a company_size value.
    const personaHasContent = (p: Record<string, unknown>) => {
      const filled = (v: unknown) => !isEmpty(v);
      return filled(p.professional_context) || filled(p.demographics) || filled(p.frustrations_pain_points) || filled(p.goals_motivations);
    };
    const emptyPrimaryPersonas = (audience || [])
      .filter((p: Record<string, unknown>) => p.is_primary === true && !personaHasContent(p))
      .map((p: Record<string, unknown>) => String(p.persona_name ?? p.id));
    // `company_size` is a text[] in the database, so a string-only test never
    // fired and the invented tokens this check exists to catch went unreported.
    const CORRUPT_TOKEN = /-[0-9a-f]{6,}$/i;
    const corruptSizeValues = (value: unknown): string[] => {
      const values = Array.isArray(value) ? value : [value];
      return values.filter((v): v is string => typeof v === "string" && CORRUPT_TOKEN.test(v));
    };
    // `allProfiles` was referenced here without ever being declared, which
    // threw ReferenceError and crashed both get_brand_kit_completeness and
    // get_recommended_next_step (it parses this report) on every call.
    const corruptedCompanySizes = (companyProfiles || [])
      .map((p: Record<string, unknown>) => ({
        company_name: p.name,
        company_size: corruptSizeValues(p.company_size),
      }))
      .filter((row: { company_size: string[] }) => row.company_size.length > 0);

    // Cross-section consistency: every decision-maker role named on a real
    // customer should be represented by an audience persona.
    const uncoveredRoleClusters = uncoveredDecisionMakerClusters(
      customers as Record<string, unknown>[],
      (audience || []) as Record<string, unknown>[],
    );
    const uncoveredRoles = uncoveredRoleClusters.map((c) => c.label);

    // Colour usage guidance: a bare hex tells a content generator nothing about
    // when to use it, so an entry with neither `useWhen` nor `description` is a
    // real gap rather than cosmetic.
    const colorDetails = (bk?.color_details ?? null) as Record<string, Record<string, unknown>> | null;
    const colorsMissingUsage = colorDetails && typeof colorDetails === "object"
      ? Object.entries(colorDetails)
        .filter(([, entry]) => {
          const light = (entry?.light ?? {}) as Record<string, unknown>;
          return isEmpty(light.useWhen) && isEmpty(light.description);
        })
        .map(([role]) => role)
      : [];

    // A dimension set where every value is the same round number is almost
    // certainly the old 50/50/50 seed, not a measurement. A silent default that
    // passes a presence check is worse than an empty field.
    const looksDefaultSeeded = (value: unknown): boolean => {
      if (!value || typeof value !== "object") return false;
      // Two live shapes: a flat map ({ energy: 50 }) and the UI's array of
      // { attribute, value } entries. Both have to be checked or the seeded
      // 50/50/50 rows slip through as if they were measured.
      const numbers = Array.isArray(value)
        ? (value as Array<Record<string, unknown>>)
          .map((entry) => entry?.value)
          .filter((v): v is number => typeof v === "number")
        : Object.values(value as Record<string, unknown>).filter(
          (v): v is number => typeof v === "number",
        );
      if (numbers.length < 2) return false;
      const first = numbers[0];
      return numbers.every((n) => n === first) && first % 10 === 0;
    };
    const canonicalTone = resolveToneDimensions(expression?.tone_dimensions, expression?.tone_of_voice);
    const toneOfVoiceLooksDefault = Object.keys(canonicalTone).length === 0 && looksDefaultSeeded(
      (expression?.tone_of_voice as Record<string, unknown> | null)?.attributes,
    );
    const toneDimensionsLookDefault = looksDefaultSeeded(expression?.tone_dimensions);

    // Competitor facts go stale fast (an acquisition can land mid-session), so
    // anything not verified against the competitor's own site in 90 days is
    // flagged for a re-scrape. Only `last_verified_at` counts: `updated_at`
    // moves on any edit, which is not the same as checking the source.
    const NINETY_DAYS_MS = 90 * 24 * 60 * 60 * 1000;
    const staleCompetitors = (competitors || [])
      .filter((c: Record<string, unknown>) => {
        const stamp = c.last_verified_at as string | null | undefined;
        if (!stamp) return true;
        const ts = Date.parse(stamp);
        return Number.isFinite(ts) ? Date.now() - ts > NINETY_DAYS_MS : true;
      })
      .map((c: Record<string, unknown>) => String(c.name ?? c.id));

    const qualityChecks: Array<{ section: string; field: string; pass: boolean }> = [
      { section: "core", field: "mission", pass: minStringLen(core?.mission, 20) },
      { section: "core", field: "vision", pass: minStringLen(core?.vision, 20) },
      { section: "core", field: "brand_story", pass: storyTextLength(core?.brand_story) >= 100 },
      { section: "expression", field: "tone_of_voice", pass: !!expression?.tone_of_voice && typeof expression.tone_of_voice === "object" && Object.keys(expression.tone_of_voice as object).length > 0 },
      { section: "expression", field: "tone_dimensions", pass: !!expression?.tone_dimensions && typeof expression.tone_dimensions === "object" && Object.keys(expression.tone_dimensions as object).length >= 3 },
      { section: "expression", field: "voice_archetypes_linked", pass: archetypesLinked >= 1 },
      // One fully-filled style profile is a legitimate answer. Requiring two
      // slots kept flagging kits that had just written a complete profile, which
      // read as "you never wrote this".
      { section: "expression", field: "verbal_style", pass: populatedSlots(expression?.verbal_style, "verbal_style") >= 1 },
      { section: "expression", field: "visual_style", pass: populatedSlots(expression?.visual_style, "visual_style") >= 1 },
      { section: "personality", field: "personality_traits", pass: Array.isArray(personality?.personality_traits) && (personality!.personality_traits as unknown[]).length >= 3 },
      { section: "personality", field: "brand_values", pass: Array.isArray(personality?.brand_values) && (personality!.brand_values as unknown[]).length >= 3 },
      { section: "governance", field: "writing_constraints", pass: Array.isArray((normalizedGov as { writing_constraints?: { constraints?: unknown[] } } | null)?.writing_constraints?.constraints) && ((normalizedGov as { writing_constraints?: { constraints?: unknown[] } } | null)?.writing_constraints?.constraints as unknown[]).length > 0 },
      { section: "governance", field: "behavioral_constraints", pass: Array.isArray(normalizedGov?.behavioral_constraints) && (normalizedGov!.behavioral_constraints as unknown[]).length >= 2 },
      { section: "audience", field: "has_audience_personas", pass: (audience || []).length > 0 },
      { section: "audience", field: "primary_persona_has_content", pass: emptyPrimaryPersonas.length === 0 },
      { section: "audience", field: "personas_cover_customer_decision_makers", pass: uncoveredRoles.length === 0 },
      { section: "personas", field: "has_ai_personas", pass: (personas || []).length > 0 },
      { section: "products", field: "has_products", pass: (products || []).length > 0 },
      // Product writes go to short_description/long_description; `description`
      // is a legacy alias new rows leave null, so reading it alone flagged
      // fully described catalogs as empty. Any one of the three counts.
      { section: "products", field: "products_have_descriptions", pass: (products || []).length > 0 && (products || []).every((p: Record<string, unknown>) => [p.short_description, p.long_description, p.description].some((v) => minStringLen(v, 40))) },
      { section: "customers", field: "has_customers", pass: customers.length > 0 },
      { section: "customers", field: "company_size_values_valid", pass: corruptedCompanySizes.length === 0 },
      { section: "company_icps", field: "has_company_icps", pass: companyIcps.length > 0 },
      { section: "competitors", field: "competitors_have_long_descriptions", pass: (competitors || []).length > 0 && (competitors || []).every((c: Record<string, unknown>) => minStringLen(c.long_description, 200)) },
      {
        section: "competitors",
        field: "competitors_have_target_icps",
        pass: (competitors || []).length > 0 &&
          (competitors || []).every((c: Record<string, unknown>) => {
            const icp = c.target_icp as { segments?: unknown } | null;
            return !!icp && typeof icp === "object" && Array.isArray(icp.segments) && icp.segments.length > 0;
          }),
      },
      { section: "expression_examples", field: "has_expression_examples", pass: (expressionExamples || []).length > 0 },
      { section: "seo", field: "has_keywords", pass: !isEmpty(seo?.keywords) },
      { section: "visuals", field: "has_brand_colors", pass: !isEmpty(bk?.primary_color) },
      { section: "visuals", field: "has_fonts", pass: !isEmpty(bk?.heading_font) && !isEmpty(bk?.body_font) },
      { section: "visuals", field: "has_logo", pass: !isEmpty(bk?.logo_url) },
      { section: "visuals", field: "colors_have_usage_guidance", pass: colorsMissingUsage.length === 0 },
      { section: "expression", field: "tone_of_voice_not_default_seeded", pass: !toneOfVoiceLooksDefault },
      { section: "expression", field: "tone_dimensions_not_default_seeded", pass: !toneDimensionsLookDefault },
      {
        section: "competitors",
        field: "competitors_verified_within_90_days",
        pass: staleCompetitors.length === 0,
      },
    ];
    const qualityPass = qualityChecks.filter((c) => c.pass).length;
    report.quality_score = Math.round((qualityPass / qualityChecks.length) * 100);
    report.flagged_gaps = qualityChecks.filter((c) => !c.pass).map((c) => `${c.section}.${c.field}`);

    // A quality gap on a populated field reads as "you never wrote this" unless
    // the threshold is stated. Each failing check explains what it wants and
    // what it found, so a thin field is distinguishable from an empty one.
    const QUALITY_REQUIREMENTS: Record<string, string> = {
      "core.mission": "at least 20 characters",
      "core.vision": "at least 20 characters",
      "core.brand_story": "at least 100 characters",
      "expression.tone_of_voice": "a non-empty tone_of_voice object",
      "expression.tone_dimensions": "at least 3 tone dimensions",
      "expression.voice_archetypes_linked": "at least 1 archetype linked by archetype_id",
      "expression.verbal_style": "at least 1 populated verbal_style slot (slot_1 … slot_5); a flat payload is stored as slot_1",
      "expression.visual_style": "at least 1 populated visual_style slot (slot_1 … slot_5); a flat payload is stored as slot_1",
      "expression.tone_of_voice_not_default_seeded": "measured tone values rather than the identical seeded defaults",
      "expression.tone_dimensions_not_default_seeded": "measured dimension values rather than the identical seeded defaults",
      "personality.personality_traits": "at least 3 traits",
      "personality.brand_values": "at least 3 values",
      "governance.writing_constraints": "at least 1 writing constraint",
      "governance.behavioral_constraints": "at least 2 behavioural constraints",
      "products.products_have_descriptions": "every product described in at least 40 characters",
      "competitors.competitors_verified_within_90_days": "every competitor verified against its own site within 90 days",
      "competitors.competitors_have_target_icps": "every competitor with at least 1 ICP segment",
      "visuals.colors_have_usage_guidance": "every colour role with useWhen or description guidance",
      "visuals.has_fonts": "both a heading font and a body font",
    };
    const observedFor = (key: string): string | null => {
      if (key === "expression.verbal_style") return `${populatedSlots(expression?.verbal_style, "verbal_style")} populated slot(s)`;
      if (key === "expression.visual_style") return `${populatedSlots(expression?.visual_style, "visual_style")} populated slot(s)`;
      if (key === "expression.voice_archetypes_linked") return `${archetypesLinked} linked archetype(s)`;
      return null;
    };
    report.flagged_gap_details = qualityChecks.filter((c) => !c.pass).map((c) => {
      const key = `${c.section}.${c.field}`;
      const observed = observedFor(key);
      return {
        gap: key,
        kind: "quality",
        requires: QUALITY_REQUIREMENTS[key] ?? "a meaningful value",
        ...(observed ? { found: observed } : {}),
      };
    });
    report.flagged_gaps_note =
      "flagged_gaps are QUALITY thresholds, not presence checks. A field can be written and still be flagged when it is below the threshold — see flagged_gap_details for what each check wants and what it found.";
    report.data_integrity_issues = {
      empty_primary_personas: emptyPrimaryPersonas,
      corrupted_company_size_values: corruptedCompanySizes,
      // One entry per role family; `variants` lists every spelling found.
      customer_decision_maker_roles_without_persona: uncoveredRoleClusters.map(({ label, variants, mentions }) => ({ role: label, variants, mentions })),
      colors_missing_usage_guidance: colorsMissingUsage,
      tone_values_that_look_like_unseeded_defaults: [
        ...(toneOfVoiceLooksDefault ? ["expression.tone_of_voice.attributes"] : []),
        ...(toneDimensionsLookDefault ? ["expression.tone_dimensions"] : []),
      ],
      competitors_not_verified_in_90_days: staleCompetitors,
    };
    report.coverage = {
      sections_audited: Object.keys(report.sections as Record<string, unknown>),
      note: "Every section of the schema is audited here, including customers and company_icps. Use this tool as the single canonical audit.",
    };
    report.summary = `${complete} of ${sectionStatuses.length} sections present (${report.field_presence_pct}%) · quality ${report.quality_score}% · ${(report.flagged_gaps as unknown[]).length} flagged gap(s)`;


    return { content: [{ type: "text", text: JSON.stringify(report, null, 2) }] };
  },
};

// `audit_brand_kit` is the same handler under the name that describes the job.
// Two names, one implementation, so there is no ambiguity about which tool to
// trust for a full audit.
readCompletenessHandlers.audit_brand_kit = readCompletenessHandlers.get_brand_kit_completeness;

/**
 * The dependency order a session should follow. Earlier stages produce the
 * material later stages interpret, so an agent that generates ICPs before a
 * scrape exists is inventing rather than extracting.
 */
const SEQUENCE: Array<{
  stage: "scrape" | "extract" | "analyze" | "build";
  gap: string;
  action: string;
  tool: string;
  why: string;
}> = [
  { stage: "scrape", gap: "no_website_scrape", action: "Scrape the brand's own website", tool: "scrape_brand_kit_website", why: "Everything downstream reads the stored scrape. Without it, extraction and inference have nothing to ground on." },
  { stage: "extract", gap: "products.has_products", action: "Extract the product and service list", tool: "scrape_brand_kit_website (then get_brand_kit_products)", why: "Products anchor messaging, competitor comparison and ICP fit." },
  { stage: "extract", gap: "customers.has_customers", action: "Detect current customers from the stored scrape", tool: "detect_brand_kit_customers", why: "Real customers are the evidence base for ICPs and personas." },
  { stage: "extract", gap: "core.mission", action: "Fill the core section (mission, vision, story)", tool: "upsert_brand_kit_core", why: "Core is the source of truth every other section is checked against." },
  { stage: "extract", gap: "core.brand_story", action: "Write a fuller brand story", tool: "upsert_brand_kit_core", why: "A thin story starves voice, governance and content generation." },
  { stage: "analyze", gap: "customers.company_size_values_valid", action: "Repair invalid company_size values", tool: "update_customer_profile", why: "Corrupted firmographics silently poison ICP and persona reasoning." },
  { stage: "analyze", gap: "competitors.competitors_have_long_descriptions", action: "Enrich competitor positioning write-ups", tool: "enrich_competitor_long_description", why: "Positioning analysis is what makes the competitor file usable." },
  { stage: "analyze", gap: "competitors.competitors_have_target_icps", action: "Research who each competitor sells to", tool: "enrich_competitor_icp", why: "Knowing a competitor's ideal customer is what makes 'where we can win' concrete rather than rhetorical." },
  { stage: "analyze", gap: "company_icps.has_company_icps", action: "Generate ideal company profiles from the real customers", tool: "generate_company_icp", why: "ICPs are inferred from customer evidence, so they come after customers." },
  { stage: "build", gap: "audience.has_audience_personas", action: "Create the audience personas", tool: "create_audience_persona then enrich_audience_persona", why: "Personas are the human layer on top of the company-level ICPs." },
  { stage: "build", gap: "audience.primary_persona_has_content", action: "Fill the primary persona, which is currently empty", tool: "enrich_audience_persona", why: "A primary persona with no content misleads every consumer of the kit." },
  { stage: "build", gap: "audience.personas_cover_customer_decision_makers", action: "Add personas for the decision-maker roles your customers name", tool: "create_audience_persona", why: "Roles that buy but have no persona are the most common blind spot." },
  { stage: "build", gap: "personality.personality_traits", action: "Set personality traits and values", tool: "upsert_brand_kit_personality", why: "Personality feeds tone and voice." },
  { stage: "build", gap: "expression.tone_of_voice", action: "Define tone of voice and tone dimensions", tool: "upsert_brand_kit_expression", why: "Voice is what content generation actually applies." },
  { stage: "build", gap: "expression.voice_archetypes_linked", action: "Link voice archetypes from the shared library", tool: "upsert_brand_kit_expression", why: "Library-linked archetypes carry traits; free text does not." },
  { stage: "build", gap: "expression_examples.has_expression_examples", action: "Add on-brand writing examples", tool: "create_expression_example", why: "Examples outperform instructions for voice matching." },
  { stage: "build", gap: "governance.writing_constraints", action: "Record writing and behavioural constraints", tool: "upsert_brand_kit_governance", why: "Constraints are the guardrails for anything generated from the kit." },
  { stage: "build", gap: "governance.behavioral_constraints", action: "Record behavioural constraints", tool: "upsert_brand_kit_governance", why: "Same guardrail role, behavioural half." },
  { stage: "build", gap: "personas.has_ai_personas", action: "Create at least one AI persona", tool: "create_brand_kit_persona", why: "AI personas are how the kit is consumed by assistants." },
  { stage: "build", gap: "seo.has_keywords", action: "Add search keywords", tool: "upsert_brand_kit_seo", why: "Last, because keywords follow positioning rather than lead it." },
];

/**
 * One next action, chosen from the audit rather than from the agent's guess, in
 * scrape → extract → analyze → build order.
 */
readCompletenessHandlers.get_recommended_next_step = async (ctx) => {
  const audit = await readCompletenessHandlers.get_brand_kit_completeness(ctx);
  if (audit.isError) return audit;

  let report: Record<string, unknown>;
  try {
    report = JSON.parse((audit.content as Array<{ text?: string }> | undefined)?.[0]?.text ?? "{}") as Record<string, unknown>;
  } catch {
    return toolError("Could not read the completeness report", { code: "internal_error", retryable: true });
  }

  const gaps = new Set(Array.isArray(report.flagged_gaps) ? (report.flagged_gaps as string[]) : []);
  const integrity = (report.data_integrity_issues ?? {}) as Record<string, unknown>;

  // The scrape prerequisite is not a quality check, so it is derived: no
  // products and no customers means nothing has been read from the site yet.
  const sections = (report.sections ?? {}) as Record<string, unknown>;
  const scrapeMissing = !gaps.has("products.has_products") ? false : !("customers" in sections);

  const remaining = SEQUENCE.filter((step) =>
    step.gap === "no_website_scrape" ? scrapeMissing : gaps.has(step.gap)
  );
  const next = remaining[0];

  return {
    content: [{
      type: "text",
      text: JSON.stringify({
        brand_kit_id: ctx.args.brand_kit_id,
        field_presence_pct: report.field_presence_pct,
        quality_score: report.quality_score,
        sequence: ["scrape", "extract", "analyze", "build"],
        next_step: next
          ? { stage: next.stage, action: next.action, tool: next.tool, why: next.why, closes_gap: next.gap }
          : null,
        remaining_steps: remaining.slice(1, 6).map((s) => ({ stage: s.stage, action: s.action, tool: s.tool })),
        remaining_count: remaining.length,
        data_integrity_issues: integrity,
        message: next
          ? `Do this next: ${next.action} (${next.tool}).`
          : "Nothing is flagged — every audited check passes. Review data_integrity_issues if present.",
      }, null, 2),
    }],
  };
};


