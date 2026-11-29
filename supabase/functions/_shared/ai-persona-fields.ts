/**
 * Legacy → canonical field mapping for `brand_kit_personas` writes.
 *
 * Older MCP clients and AI prompts still send names that never existed as
 * columns (`forbidden_moves`, `prime_directive`, `role`). Map them onto the real
 * columns instead of dropping the data silently.
 */
const LEGACY_AI_PERSONA_ALIASES: Record<string, string> = {
  forbidden_moves: "negative_guardrails",
  forbidden_actions: "negative_guardrails",
  guardrails: "negative_guardrails",
  prime_directive: "function_description",
  role: "role_definition",
  rules: "behavioral_rules",
};

/** Canonical `brand_kit_personas` columns writable through the API/MCP layer. */
export const AI_PERSONA_WRITABLE_COLUMNS = [
  "name",
  "purpose_type",
  "role_definition",
  "function_description",
  "tasks",
  "behavioral_rules",
  "tone_overrides",
  "voice_profile",
  "lexicon_syntax",
  "negative_guardrails",
  "target_audience_context",
  "is_active",
  "personality_description",
  "is_default",
  "safety_compliance",
  "execution_protocol",
  "reference_protocols",
  "interaction_context",
  "few_shot_examples",
  "base_archetype_id",
  "source",
] as const;

/**
 * Rewrite legacy AI-persona field names to their canonical column names.
 * Canonical values always win when both are supplied.
 */
export function normalizeAiPersonaFields(
  fields: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...fields };
  for (const [legacy, canonical] of Object.entries(LEGACY_AI_PERSONA_ALIASES)) {
    if (out[legacy] === undefined) continue;
    if (out[canonical] === undefined) out[canonical] = out[legacy];
    delete out[legacy];
  }
  return out;
}
