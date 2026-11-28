/**
 * Canonical schema for person-level audience records
 * (`public.brand_kit_target_audience`).
 *
 * The persona counterpart to `company-profile-schema.ts`. Before this module the
 * writable-column list was a 34-entry array literal pasted into both
 * `create_audience_persona` and `update_audience_persona`, so a new column had
 * to be added in two places or it was silently dropped by whichever write path
 * was missed. `npm run mcp:check` (field-registry-coverage) now asserts that
 * every column on the table is either declared writable here or listed in
 * `PERSONA_SYSTEM_FIELDS`, so a new column cannot ship invisible to MCP.
 */

import { clampTextFields } from "./field-text.ts";

export type PersonaType = "b2b" | "b2c";

/** Every writable column. Keep in sync with the table; `npm run mcp:check` enforces it. */
export const PERSONA_FIELDS = [
  "persona_name",
  "persona_title",
  "persona_type",
  "audience_kind",
  "is_primary",
  "description",
  "demographics",
  "professional_context",
  "personal_background",
  "goals_motivations",
  "frustrations_pain_points",
  "values_beliefs",
  "fears",
  "information_sources",
  "preferred_channels",
  "core_motivation",
  "expertise_level",
  "buying_behavior",
  "content_that_resonates",
  // B3 (revised 2026-11-05): a written representative quote, used when no
  // customer quote is linked. Writers run normalizeRepresentativeQuote
  // (persona-evidence-rules.ts); every read labels it as not a customer's words.
  "representative_quote",
  // B3: the approved customer quote that represents this persona.
  "representative_testimonial_id",
  "barriers_to_sale",
  // B4: `objections` is the field. Its legacy name `objections_verbatim` is an
  // input alias only (PERSONA_INPUT_ALIASES), never written.
  "objections",
  "trigger_events",
  "product_fit",
  "current_perception",
  "platform_behavior",
  "tech_usage",
  "influencers",
  "aspirational_identity",
  "show_dont_tell_scene",
  "visual_identifiers",
  "funnel_stage_triggers",
  "channel_behavior_matrix",
  "paid_tools",
  "claim_provenance",
  "source",
  // B5: role in the buying group and how far the persona is validated.
  "buying_role",
  "validation_status",
  "validation_evidence_ref",
] as const;

export type PersonaField = (typeof PERSONA_FIELDS)[number];

/**
 * Columns no API or MCP caller may write: identity, timestamps, and the
 * enrichment/vocabulary bookkeeping the edge functions own. Declared explicitly
 * so the coverage gate can tell "deliberately not writable" apart from
 * "someone forgot to add it".
 */
export const PERSONA_SYSTEM_FIELDS = [
  "id",
  "brand_kit_id",
  "created_at",
  "updated_at",
  "enriched_at",
  "enrichment_error",
  "enrichment_failed_sections",
  "enrichment_started_at",
  "enrichment_status",
  "vocabulary_report",
  // Stamped by the writer when validation_status moves above draft (B5).
  "last_validated_at",
  // User-controlled flags, changed only via set_record_flags / archive_records.
  "locked",
  "exclude_from_agent_context",
  "archived_at",
  "archive_batch_id",
  // LEGACY (B4): kept equal to `objections` by the sync_persona_objections()
  // trigger for code that still reads it; no writer sends it. Remove this entry
  // with the column (tasks/pending-migrations/20261104180000_drop_retired_fields.sql).
  "objections_verbatim",
] as const;

/**
 * Retired input names an agent may still send, and the column each is stored
 * under. Applied before the writable-column filter, so a caller using the old
 * name keeps working after the old column is dropped.
 */
export const PERSONA_INPUT_ALIASES: Readonly<Record<string, PersonaField>> = {
  objections_verbatim: "objections",
};

/**
 * Maximum characters for free-text persona columns, mirroring
 * `COMPANY_PROFILE_TEXT_LIMITS`. The company side has had these since
 * 2026-09-11; the persona side had none, which is why `product_fit` and
 * `buying_behavior` could grow without bound while their company counterparts
 * could not.
 */
export const PERSONA_TEXT_LIMITS: Readonly<Record<string, number>> = {
  persona_name: 120,
  persona_title: 160,
  expertise_level: 60,
  core_motivation: 320,
  representative_quote: 320,
  aspirational_identity: 320,
  buying_behavior: 480,
  content_that_resonates: 480,
  platform_behavior: 480,
  product_fit: 480,
  current_perception: 480,
  show_dont_tell_scene: 1000,
  description: 1000,
};

/**
 * Vocabulary attributes that only make sense for one `persona_type`.
 *
 * Unlike company profiles — where the kind-scoped fields are top-level columns —
 * these live inside a JSONB column, so stripping has to reach into the parent
 * object rather than deleting a key off the payload root.
 */
export const PERSONA_TYPE_SCOPED_ATTRIBUTES: readonly {
  parent: "demographics" | "professional_context";
  field: string;
  appliesTo: readonly PersonaType[];
}[] = [
  { parent: "demographics", field: "income_level", appliesTo: ["b2c"] },
  { parent: "professional_context", field: "industry", appliesTo: ["b2b"] },
];

/** Keep only known columns, renaming retired aliases; drop anything the caller invented. */
export function pickPersonaFields(fields: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of PERSONA_FIELDS) {
    if (fields[key] !== undefined) out[key] = fields[key];
  }
  for (const [alias, column] of Object.entries(PERSONA_INPUT_ALIASES)) {
    if (out[column] === undefined && fields[alias] !== undefined) out[column] = fields[alias];
  }
  return out;
}

/** Clamp the free-text persona columns. Call alongside `normalizePersonaMultiValues`. */
export function normalizePersonaTextValues<T extends Record<string, unknown>>(payload: T): T {
  return clampTextFields(payload, PERSONA_TEXT_LIMITS);
}

/**
 * Remove JSONB attributes that do not apply to `personaType`, mutating `fields`
 * in place. Returns a human-readable note per removal so the caller can surface
 * what happened instead of dropping their input silently — these are
 * caller-supplied values, not fields the tool schema should never have offered.
 *
 * A payload that does not touch the parent column is left alone: an update that
 * never mentions `demographics` must not rewrite it.
 *
 * If stripping empties the parent object, the parent key is removed from the
 * payload as well. These JSONB columns are written whole, so leaving `{}` behind
 * would overwrite every stored attribute in that column — an update whose only
 * content was an inapplicable attribute must write nothing, not wipe the row.
 */
export function stripInapplicablePersonaFields(
  fields: Record<string, unknown>,
  personaType: PersonaType,
): string[] {
  const notes: string[] = [];
  const emptied = new Set<string>();
  for (const attr of PERSONA_TYPE_SCOPED_ATTRIBUTES) {
    if (attr.appliesTo.includes(personaType)) continue;
    const parent = fields[attr.parent];
    if (!parent || typeof parent !== "object" || Array.isArray(parent)) continue;
    const record = parent as Record<string, unknown>;
    if (record[attr.field] === undefined) continue;
    delete record[attr.field];
    notes.push(
      `${attr.parent}.${attr.field}: dropped — it applies to ${attr.appliesTo.join("/")} personas, and this persona is ${personaType}.`,
    );
    if (Object.keys(record).length === 0) emptied.add(attr.parent);
  }
  for (const parent of emptied) {
    delete fields[parent];
    notes.push(`${parent}: left unchanged — stripping emptied it, and writing {} would clear the stored value.`);
  }
  return notes;
}
