import { toolError } from "../tool-errors.ts";
import {
  buildVocabularyReport,
  loadLibraryIndustryNames,
  PERSONA_VOCABULARIES,
  persistNewIndustryNames,
  validatePersonaPayloadWithLibrary,
  type VocabularyError,
  type VocabularyResult,
} from "../../_shared/persona-vocabulary.ts";

import { resolveCompanyProfileVocabulary } from "../../_shared/company-profile-vocabulary.ts";


/**
 * Vocabulary guardrail shared by create_audience_persona / update_audience_persona.
 *
 * Every controlled persona field is resolved against the same option lists the
 * UI renders, so an MCP write can never produce a selection a user could not
 * have made by hand. Open vocabularies (industry) may grow, and new values are
 * persisted to the shared library so later calls reuse them.
 */

/** Distinct industry names already in the shared library. */
// deno-lint-ignore no-explicit-any
export async function loadLibraryIndustries(supabaseAdmin: any): Promise<string[]> {
  return await loadLibraryIndustryNames(supabaseAdmin);
}


export function vocabularyToolError(errors: VocabularyError[]) {
  const summary = errors.map((e) => `${e.field}: ${e.reason}`).join(" ");
  return toolError(`Rejected ${errors.length} value(s) that are not valid selections. ${summary}`, {
    code: "validation_error",
    recovery:
      "Call list_persona_field_options to see the accepted values for each field, then re-send one canonical value per array entry. Never combine several concepts into a single entry, and move sector/industry descriptions out of company_type.",
    data: {
      invalid_values: errors,
      field_guidance: PERSONA_VOCABULARIES.map((v) => ({
        field: `${v.parent}.${v.field}`,
        mode: v.mode,
        guidance: v.guidance,
      })),
    },
  });
}

/** Persist newly-discovered industries so the next MCP call can reuse them. */
export async function persistNewIndustries(
  // deno-lint-ignore no-explicit-any
  supabaseAdmin: any,
  names: string[],
  userId: string,
): Promise<string[]> {
  return await persistNewIndustryNames(supabaseAdmin, names, userId);
}


export interface VocabularyGateOutcome {
  /** Present when the write must be rejected. */
  error?: ReturnType<typeof toolError>;
  result?: VocabularyResult;
}

/** Validate a persona payload; returns a tool error when any value is invalid. */
export async function applyPersonaVocabularyGate(
  payload: Record<string, unknown>,
  // deno-lint-ignore no-explicit-any
  supabaseAdmin: any,
): Promise<VocabularyGateOutcome> {
  const result = await validatePersonaPayloadWithLibrary(payload, supabaseAdmin);
  if (result.errors.length > 0) return { error: vocabularyToolError(result.errors), result };
  return { result };
}


export { buildVocabularyReport };


/**
 * Company-profile equivalent of the persona gate: reject-mode.
 *
 * The resolution rules live in `_shared/company-profile-vocabulary.ts` so the
 * AI write paths can apply the same ones without importing mcp-server
 * internals. This wrapper adds only the MCP-specific part, which is what an
 * unresolvable value means here: an MCP write is explicit and retryable, so it
 * is rejected with `allowed_values` and suggestions rather than dropped.
 */
export async function applyCompanyProfileVocabularyGate(
  payload: Record<string, unknown>,
  // deno-lint-ignore no-explicit-any
  supabaseAdmin: any,
): Promise<VocabularyGateOutcome> {
  const result = await resolveCompanyProfileVocabulary(payload, supabaseAdmin);
  if (result.errors.length > 0) return { error: vocabularyToolError(result.errors), result };
  return { result };
}
