import type { ToolHandler } from "./types.ts";
import { ACCESS_DENIED_RECOVERY, SCOPE_DENIED_RECOVERY, toolError } from "../tool-errors.ts";
import { AI_GATEWAY_TIMEOUT_MS } from "../constants.ts";
import { callAIGateway, formatPersonality } from "../ai-gateway.ts";
import { dryRunPreview, filterFields, refundTokens, withTimeout } from "../helpers.ts";
import { wrapWritingConstraintsForWrite } from "../json-helpers.ts";
import { verifyBrandKitAccess } from "../brand-access.ts";
import { normalizeStyleForWriteOrError } from "../validation.ts";
import {
  buildAiPersonaPayload,
  buildAudiencePersonaPayload,
  generateAiPersonaProposal,
  generateAudiencePersonaProposal,
  PersonaGenerationError,
} from "./generate-handlers.ts";

const AI_TIMEOUT_RECOVERY = "Retry the call after a short delay; if the failure repeats, the AI provider may be degraded.";

/** Map a PersonaGenerationError (or unknown error) to a tool error result. */
// deno-lint-ignore no-explicit-any
function aiGenerationToolError(err: any) {
  const isTimeout = err instanceof PersonaGenerationError ? err.isTimeout : String(err?.message || "").includes("timed out");
  return toolError(
    isTimeout
      ? `AI gateway timed out after ${Math.round(AI_GATEWAY_TIMEOUT_MS / 1000)}s.`
      : `AI generation failed: ${err?.message}.`,
    { code: isTimeout ? "timeout" : "ai_gateway_failed", retryable: true, recovery: AI_TIMEOUT_RECOVERY },
  );
}

export const previewHandlers: Record<string, ToolHandler> = {
  preview_brand_kit_core_update: async (ctx) => {
    const { args, userId, supabaseAdmin, scopes } = ctx;
          const { brand_kit_id, mission, vision, brand_story, brand_promises, taglines, storytelling_elements } = args;
          if (!brand_kit_id) return toolError("brand_kit_id is required", { code: "validation_error", recovery: "Pass the UUID returned by list_brand_kits as the brand_kit_id argument." });
          const hasAccess = await verifyBrandKitAccess(brand_kit_id, userId, supabaseAdmin);
          if (!hasAccess) return toolError("Access denied to this brand kit", { code: "access_denied", recovery: ACCESS_DENIED_RECOVERY });
    
          const coreData: Record<string, any> = {};
          if (mission !== undefined) coreData.mission = mission;
          if (vision !== undefined) coreData.vision = vision;
          if (brand_story !== undefined) coreData.brand_story = brand_story;
          if (brand_promises !== undefined) coreData.brand_promises = brand_promises;
          if (taglines !== undefined) coreData.taglines = taglines;
          if (storytelling_elements !== undefined) coreData.storytelling_elements = storytelling_elements;
    
          if (Object.keys(coreData).length === 0) {
            return toolError("At least one field must be provided to preview.", { code: "validation_error", recovery: "Include at least one optional argument (e.g. mission, vision, brand_story)." });
          }
    
          const { data: currentCore } = await supabaseAdmin.from("brand_kit_core").select("*").eq("brand_kit_id", brand_kit_id).maybeSingle();
          return dryRunPreview("brand_kit_core", currentCore || {}, coreData);
  },

  preview_brand_kit_personality_update: async (ctx) => {
    const { args, userId, supabaseAdmin, scopes } = ctx;
          const { brand_kit_id, personality_traits, brand_values, brand_principles, brand_moods } = args;
          if (!brand_kit_id) return toolError("brand_kit_id is required", { code: "validation_error", recovery: "Pass the UUID returned by list_brand_kits as the brand_kit_id argument." });
          const hasAccess = await verifyBrandKitAccess(brand_kit_id, userId, supabaseAdmin);
          if (!hasAccess) return toolError("Access denied to this brand kit", { code: "access_denied", recovery: ACCESS_DENIED_RECOVERY });
    
          const personalityData: Record<string, any> = {};
          if (personality_traits !== undefined) personalityData.personality_traits = personality_traits;
          if (brand_values !== undefined) personalityData.brand_values = brand_values;
          if (brand_principles !== undefined) personalityData.brand_principles = brand_principles;
          if (brand_moods !== undefined) personalityData.brand_moods = brand_moods;
    
          if (Object.keys(personalityData).length === 0) {
            return toolError("At least one field must be provided to preview.", { code: "validation_error", recovery: "Include at least one optional argument (e.g. personality_traits)." });
          }
    
          const { data: currentPersonality } = await supabaseAdmin.from("brand_kit_personality").select("*").eq("brand_kit_id", brand_kit_id).maybeSingle();
          const proposed = formatPersonality(personalityData);
          const current = formatPersonality(currentPersonality || {});
          return dryRunPreview("brand_kit_personality", current, proposed);
  },

  preview_brand_kit_expression_update: async (ctx) => {
    const { args, userId, supabaseAdmin, scopes } = ctx;
          const { brand_kit_id, brand_voice, tone_of_voice, tone_dimensions, voice_archetypes, verbal_style, visual_style, preferred_terminology } = args;
          if (!brand_kit_id) return toolError("brand_kit_id is required", { code: "validation_error", recovery: "Pass the UUID returned by list_brand_kits as the brand_kit_id argument." });
          const hasAccess = await verifyBrandKitAccess(brand_kit_id, userId, supabaseAdmin);
          if (!hasAccess) return toolError("Access denied to this brand kit", { code: "access_denied", recovery: ACCESS_DENIED_RECOVERY });
    
          const expressionData: Record<string, any> = {};
          if (tone_of_voice !== undefined) expressionData.tone_of_voice = tone_of_voice;
          if (tone_dimensions !== undefined) expressionData.tone_dimensions = tone_dimensions;
          if (voice_archetypes !== undefined) expressionData.voice_archetypes = voice_archetypes;
          const hasBrandVoice = brand_voice !== undefined;

          // Fetched before the style fields are shaped: the slot merge needs the
          // stored slots, and a preview that skipped the merge would show the
          // caller a one-slot result for a write that actually keeps the rest.
          const [{ data: currentExpression }, { data: currentBk }] = await Promise.all([
            supabaseAdmin.from("brand_kit_expression").select("*").eq("brand_kit_id", brand_kit_id).maybeSingle(),
            hasBrandVoice ? supabaseAdmin.from("brand_kits").select("brand_voice").eq("id", brand_kit_id).maybeSingle() : Promise.resolve({ data: null }),
          ]);

          if (tone_dimensions !== undefined) {
            if (!tone_dimensions || typeof tone_dimensions !== 'object' || Array.isArray(tone_dimensions)) {
              return toolError('tone_dimensions must be an object of numeric 0–100 values.', { code: 'validation_error' });
            }
            const incoming = tone_dimensions as Record<string, unknown>;
            const keys = ['formality', 'energy', 'warmth', 'confidence', 'complexity', 'humor'];
            if (Object.entries(incoming).some(([key, value]) => !keys.includes(key) || typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100)) {
              return toolError('Use formality, energy, warmth, confidence, complexity or humor with numeric values from 0 to 100.', { code: 'validation_error' });
            }
            const stored = currentExpression?.tone_dimensions;
            expressionData.tone_dimensions = { ...(stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {}), ...incoming };
          }

          // Preview the value the upsert would actually store, not the raw
          // payload: styles are slot-normalized and merged over the stored
          // slots on write, so echoing the input showed a diff that never
          // matched the result. Rejecting a destructive shape here stops the
          // preview green-lighting a write that would erase every stored slot.
          if (verbal_style !== undefined) {
            const res = normalizeStyleForWriteOrError(verbal_style, "verbal_style", currentExpression?.verbal_style);
            if (!("value" in res)) return res;
            expressionData.verbal_style = res.value;
          }
          if (visual_style !== undefined) {
            const res = normalizeStyleForWriteOrError(visual_style, "visual_style", currentExpression?.visual_style);
            if (!("value" in res)) return res;
            expressionData.visual_style = res.value;
          }
          if (preferred_terminology !== undefined) expressionData.preferred_terminology = preferred_terminology;

          const hasExpressionData = Object.keys(expressionData).length > 0;

          if (!hasBrandVoice && !hasExpressionData) {
            return toolError("At least one field must be provided to preview.", { code: "validation_error", recovery: "Include at least one optional argument (e.g. brand_voice, tone_of_voice)." });
          }

          const proposed: Record<string, any> = { ...expressionData };
          if (hasBrandVoice) proposed.brand_voice = brand_voice;
          const current = { ...(currentExpression || {}), ...(currentBk ? { brand_voice: currentBk.brand_voice } : {}) };
          return dryRunPreview("brand_kit_expression + brand_kits.brand_voice", current, proposed);
  },

  preview_brand_kit_governance_update: async (ctx) => {
    const { args, userId, supabaseAdmin, scopes } = ctx;
          const { brand_kit_id, behavioral_constraints, negative_directory, writing_constraints, usage_guidelines, disclosure_statements, compliance_selections, disclosure_policy, compliance_notes, drift_prevention_prompts } = args;
          if (!brand_kit_id) return toolError("brand_kit_id is required", { code: "validation_error", recovery: "Pass the UUID returned by list_brand_kits as the brand_kit_id argument." });
          const hasAccess = await verifyBrandKitAccess(brand_kit_id, userId, supabaseAdmin);
          if (!hasAccess) return toolError("Access denied to this brand kit", { code: "access_denied", recovery: ACCESS_DENIED_RECOVERY });
    
          const governanceData: Record<string, any> = {};
          if (behavioral_constraints !== undefined) governanceData.behavioral_constraints = behavioral_constraints;
          if (negative_directory !== undefined) governanceData.negative_directory = negative_directory;
          if (writing_constraints !== undefined) governanceData.writing_constraints = wrapWritingConstraintsForWrite(writing_constraints);
          if (usage_guidelines !== undefined) governanceData.usage_guidelines = usage_guidelines;
          if (disclosure_statements !== undefined) governanceData.disclosure_statements = disclosure_statements;
          if (compliance_selections !== undefined) governanceData.compliance_selections = compliance_selections;
          if (disclosure_policy !== undefined) governanceData.disclosure_policy = disclosure_policy;
          if (compliance_notes !== undefined) governanceData.compliance_notes = compliance_notes;
          if (drift_prevention_prompts !== undefined) governanceData.drift_prevention_prompts = drift_prevention_prompts;

    
          if (Object.keys(governanceData).length === 0) {
            return toolError("At least one field must be provided to preview.", { code: "validation_error", recovery: "Include at least one optional argument (e.g. behavioral_constraints)." });
          }
    
          const { data: currentGovernance } = await supabaseAdmin.from("brand_kit_governance").select("*").eq("brand_kit_id", brand_kit_id).maybeSingle();
          return dryRunPreview("brand_kit_governance", currentGovernance || {}, governanceData);
  },

  /**
   * Competitors were the one major section without a read-only preview, which
   * made every review of a competitor change look like a write to MCP clients.
   * Diffs proposed fields against the stored row; never scrapes, never writes.
   */
  preview_brand_kit_competitor_update: async (ctx) => {
    const { args, userId, supabaseAdmin } = ctx;
    const { brand_kit_id, competitor_id, dry_run: _dryRun, confirm: _confirm, ...fields } = args;
    if (!brand_kit_id) {
      return toolError("brand_kit_id is required", { code: "validation_error", recovery: "Pass the UUID returned by list_brand_kits as the brand_kit_id argument." });
    }
    const hasAccess = await verifyBrandKitAccess(brand_kit_id, userId, supabaseAdmin);
    if (!hasAccess) return toolError("Access denied to this brand kit", { code: "access_denied", recovery: ACCESS_DENIED_RECOVERY });

    const allowed = [
      "name", "url", "logo_url", "description", "short_description", "long_description", "intelligence_notes",
      "tagline", "value_propositions", "brand_personality", "brand_colors", "fonts", "color_scheme",
      "design_framework", "social_profiles", "typography", "button_styles", "spacing", "color_roles",
      "target_icp", "ownership_status", "funding_status", "market_position",
      "target_market_overlap", "last_verified_at", "pricing_summary", "customer_count_claim", "sources",
    ];
    const proposed: Record<string, unknown> = {};
    for (const key of allowed) {
      if (fields[key] !== undefined) proposed[key] = fields[key];
    }
    if (Object.keys(proposed).length === 0) {
      return toolError("At least one field must be provided to preview.", { code: "validation_error", recovery: "Include at least one competitor field (e.g. name, url, long_description)." });
    }

    let current: Record<string, unknown> = {};
    if (typeof competitor_id === "string" && competitor_id) {
      const { data: existing } = await supabaseAdmin
        .from("brand_kit_competitors")
        .select("*")
        .eq("id", competitor_id)
        .eq("brand_kit_id", brand_kit_id)
        .maybeSingle();
      if (!existing) return toolError("Competitor not found or does not belong to this brand kit", { code: "not_found" });
      current = existing;
    }

    const preview = dryRunPreview("brand_kit_competitors", current, proposed);
    const enriched = JSON.parse(preview.content[0].text);
    enriched.message = competitor_id
      ? "Preview only — no data written. Call update_brand_kit_competitor with confirm: true to commit."
      : "Preview only — no data written. Call create_brand_kit_competitor with confirm: true to commit.";
    enriched.next_call = { confirm: true };
    preview.content[0].text = JSON.stringify(enriched, null, 2);
    return preview;
  },



  preview_generate_audience_persona: async (ctx) => {
    const { args, userId, supabaseAdmin, log } = ctx;
    const { brand_kit_id, persona_name, persona_type, description } = args;
    if (!brand_kit_id || !persona_name || !persona_type) {
      return toolError("brand_kit_id, persona_name, and persona_type are required", { code: "validation_error" });
    }
    if (!["b2b", "b2c"].includes(persona_type as string)) {
      return toolError("persona_type must be 'b2b' or 'b2c'", { code: "validation_error" });
    }
    const hasAccess = await verifyBrandKitAccess(brand_kit_id as string, userId, supabaseAdmin);
    if (!hasAccess) return toolError("Access denied to this brand kit", { code: "access_denied", recovery: ACCESS_DENIED_RECOVERY });

    await log("info", "Starting preview_generate_audience_persona", { persona_name, persona_type });
    // deno-lint-ignore no-explicit-any
    let generated: any;
    let hasPrimaryAlready: boolean;
    try {
      ({ generated, hasPrimaryAlready } = await generateAudiencePersonaProposal(supabaseAdmin, {
        brand_kit_id: brand_kit_id as string,
        persona_name: persona_name as string,
        persona_type: persona_type as string,
        description: description as string | undefined,
      }));
    } catch (err) {
      await log("error", "AI gateway failed for audience persona preview", { error: (err as Error)?.message });
      return aiGenerationToolError(err);
    }

    const proposed = buildAudiencePersonaPayload(generated, { persona_name: persona_name as string, persona_type: persona_type as string }, hasPrimaryAlready);
    await log("info", "preview_generate_audience_persona done", { persona_name });
    return {
      content: [{
        type: "text",
        text: JSON.stringify({
          status: "preview_ready",
          persona_name,
          proposed_persona: proposed,
          next_step: "Review the proposed persona above. Call create_audience_persona with brand_kit_id and the proposed_persona fields to save it.",
        }, null, 2),
      }],
    };
  },

  preview_generate_ai_persona: async (ctx) => {
    const { args, userId, supabaseAdmin, log } = ctx;
    const { brand_kit_id, name, purpose_type, description } = args;
    if (!brand_kit_id || !name || !purpose_type) {
      return toolError("brand_kit_id, name, and purpose_type are required", { code: "validation_error" });
    }
    const hasAccess = await verifyBrandKitAccess(brand_kit_id as string, userId, supabaseAdmin);
    if (!hasAccess) return toolError("Access denied to this brand kit", { code: "access_denied", recovery: ACCESS_DENIED_RECOVERY });

    await log("info", "Starting preview_generate_ai_persona", { name, purpose_type });
    // deno-lint-ignore no-explicit-any
    let generated: any;
    let governedTerms: string[] = [];
    try {
      ({ generated, governedTerms } = await generateAiPersonaProposal(supabaseAdmin, {
        brand_kit_id: brand_kit_id as string,
        name: name as string,
        purpose_type: purpose_type as string,
        description: description as string | undefined,
      }));
    } catch (err) {
      await log("error", "AI gateway failed for AI persona preview", { error: (err as Error)?.message });
      return aiGenerationToolError(err);
    }

    const proposed = buildAiPersonaPayload(generated, { name: name as string, purpose_type: purpose_type as string, governedTerms });
    await log("info", "preview_generate_ai_persona done", { name });
    return {
      content: [{
        type: "text",
        text: JSON.stringify({
          status: "preview_ready",
          persona_name: name,
          proposed_persona: proposed,
          next_step: "Review the proposed AI persona above. Call create_brand_kit_persona with brand_kit_id and the proposed_persona fields to save it.",
        }, null, 2),
      }],
    };
  },
};
