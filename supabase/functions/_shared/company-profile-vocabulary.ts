/**
 * Controlled-vocabulary resolution for `brand_kit_company_profiles`.
 *
 * `company_size` and `revenue_range` are closed lists. Every other
 * company-profile column is free text, so this module is deliberately small.
 *
 * It exists because the resolver used to live inside
 * `mcp-server/tools/persona-vocabulary-gate.ts`, which meant only the two MCP
 * write handlers could reach it. The four AI write paths — scrape, enrich,
 * generate-company-icp, detect-current-customers — build their payloads from
 * model output against `companyProfileJsonSchema`, where `company_size` is an
 * unconstrained `string[]` and `revenue_range` an unconstrained `string`. The
 * vocabulary reached those paths only as prompt text in
 * `companyProfileVocabulary()`, which is a suggestion, not a constraint. That
 * asymmetry is why a value like `enterprise-b1bdc21a` can be stored on this
 * table and on no other: personas resolve against the same lists and reject,
 * company profiles did not.
 *
 * Callers choose what an unresolvable value means, because the right answer
 * differs by path:
 *
 *   - An MCP write is explicit and retryable, so it is REJECTED with
 *     `allowed_values` and suggestions. The agent fixes it and calls again.
 *   - An AI write is one field of a long enrichment run, so failing the run
 *     over one bad bracket is worse than the bad bracket. Those callers DROP
 *     the value and record it in `vocabulary_report`. The column ends up empty
 *     rather than wrong, which is the behaviour the fit tier needs.
 *
 * Dropping is not silence: `unresolved` carries every rejected value with the
 * options it was measured against, and `buildVocabularyReport` persists it.
 *
 * Deliberately free of Deno globals beyond the injected Supabase client, so the
 * resolution rules stay unit-testable with no environment — see
 * `.claude/rules/ci.md`.
 */

import {
  buildVocabularyReport,
  effectiveVocabularies,
  loadVocabularySnapshot,
  splitCompositeValue,
  suggestOptions,
  type VocabularyError,
  type VocabularyResult,
} from "./persona-vocabulary.ts";
import { COMPANY_SIZE_VALUES, REVENUE_RANGE_VALUES } from "./company-profile-schema.ts";
import {
  createJevVocabularyClassifier,
  JEV_CONFIDENCE_FLOOR,
  type JevVocabularyClassifier,
} from "./ai-jev.ts";

/** The company-profile columns backed by a closed vocabulary. */
export const COMPANY_PROFILE_VOCABULARY_FIELDS = ["company_size", "revenue_range"] as const;

/** True when a payload touches anything this module governs. */
export function touchesCompanyProfileVocabulary(payload: Record<string, unknown>): boolean {
  return COMPANY_PROFILE_VOCABULARY_FIELDS.some((f) => payload[f] !== undefined);
}

/** Fixed size words resolved before any model call. Labelled rule-resolved. */
export const SIZE_ALIASES: Readonly<Record<string, string>> = {
  "enterprise": "1000+ employees",
  "large enterprise": "1000+ employees",
  "enterprises": "1000+ employees",
  "startup": "1-10 employees",
  "start-up": "1-10 employees",
  "startups": "1-10 employees",
  "smb": "11-50 employees",
  "small business": "11-50 employees",
  "small businesses": "11-50 employees",
  "mid-market": "201-500 employees",
  "midmarket": "201-500 employees",
  "mid market": "201-500 employees",
};

export function resolveSizeAlias(value: string): string | null {
  return SIZE_ALIASES[value.trim().toLowerCase()] ?? null;
}

const isEmpty = (value: unknown): boolean =>
  value === undefined || value === null || value === "" ||
  (Array.isArray(value) && value.length === 0);

/**
 * Resolve `company_size` and `revenue_range` against the live option lists.
 *
 * Returns the payload with resolved values substituted. Values that could not
 * be resolved are REMOVED from the returned payload and reported in `errors`;
 * the caller decides whether that is a rejection or a drop.
 */
export interface CompanyProfileVocabularyOptions {
  /**
   * Model assist for misses. AI write paths only; MCP writes must leave this
   * unset so agents get an actionable rejection rather than a guess.
   */
  assist?: JevVocabularyClassifier;
}

export async function resolveCompanyProfileVocabulary(
  payload: Record<string, unknown>,
  // deno-lint-ignore no-explicit-any
  supabaseAdmin: any,
  options: CompanyProfileVocabularyOptions = {},
): Promise<VocabularyResult> {
  const result: VocabularyResult = {
    payload: { ...payload },
    normalizations: [],
    errors: [],
    newLibraryValues: { industry: [] },
  };
  if (!touchesCompanyProfileVocabulary(payload)) return result;

  // `company_size` options are user-extendable through the vocabulary library;
  // `revenue_range` is not, so it always measures against the static list.
  const snapshot = await loadVocabularySnapshot(supabaseAdmin);
  const sizeOptions = effectiveVocabularies(snapshot).find((v) => v.field === "company_size")?.options
    ?? COMPANY_SIZE_VALUES;

  interface Miss { field: string; label: string; part: string; options: readonly string[]; guidance: string }
  const misses: Miss[] = [];
  const resolved: Record<string, string[]> = { company_size: [], revenue_range: [] };

  const resolveClosed = (
    field: string,
    label: string,
    raw: unknown,
    options: readonly string[],
    guidance: string,
  ): void => {
    const inputs = Array.isArray(raw) ? raw.map(String) : [String(raw)];
    for (const input of inputs) {
      const parts = splitCompositeValue(input);
      if (parts.length > 1) {
        result.normalizations.push(`${label}: split "${input}" into ${parts.length} separate selections`);
      }
      for (const part of parts) {
        const match = options.find((o) => o.toLowerCase() === part.trim().toLowerCase());
        if (match) {
          if (match !== part.trim()) result.normalizations.push(`${label}: "${part}" → "${match}"`);
          resolved[field].push(match);
          continue;
        }
        const alias = field === "company_size" ? resolveSizeAlias(part) : null;
        if (alias && options.includes(alias)) {
          resolved[field].push(alias);
          result.normalizations.push(`${label}: "${part}" → "${alias}" (rule-resolved)`);
          continue;
        }
        misses.push({ field, label, part, options, guidance });
      }
    }
  };

  if (!isEmpty(payload.company_size)) {
    resolveClosed(
      "company_size",
      "Company Size",
      payload.company_size,
      sizeOptions,
      "Use employee-count brackets, one per entry — prose like 'small to large brands' is not accepted.",
    );
  }
  if (!isEmpty(payload.revenue_range)) {
    resolveClosed("revenue_range", "Revenue Range", payload.revenue_range, REVENUE_RANGE_VALUES, "Use a single revenue bracket.");
  }

  // One batched Jev call for every miss. Any failure returns {} → drop as before.
  const decisions = options.assist && misses.length > 0
    ? await options.assist(misses.map((m, i) => ({ id: `m${i}`, label: m.label, value: m.part, options: m.options })))
    : {};

  misses.forEach((m, i) => {
    const d = decisions[`m${i}`];
    if (d && d.confidence >= JEV_CONFIDENCE_FLOOR && m.options.includes(d.choice)) {
      resolved[m.field].push(d.choice);
      result.normalizations.push(
        `${m.label}: "${m.part}" → "${d.choice}" (model-resolved, ${d.confidence.toFixed(2)})`,
      );
      return;
    }
    result.errors.push({
      field: m.field,
      value: m.part,
      reason: `"${m.part}" is not one of the accepted ${m.label} options. ${m.guidance}`,
      allowed_values: m.options,
      suggestions: suggestOptions(m.part, m.options),
    });
  });

  if (!isEmpty(payload.company_size)) result.payload.company_size = Array.from(new Set(resolved.company_size));
  if (!isEmpty(payload.revenue_range)) result.payload.revenue_range = resolved.revenue_range[0] ?? "";

  return result;
}

/** Default classifier for AI write paths: Jev through the Lovable AI Gateway. */
function defaultAssist(): JevVocabularyClassifier | undefined {
  // deno-lint-ignore no-explicit-any
  const deno = (globalThis as any).Deno;
  const apiKey: string | undefined = deno?.env?.get?.("LOVABLE_API_KEY");
  return apiKey ? createJevVocabularyClassifier({ apiKey }) : undefined;
}

/**
 * Apply the resolver in drop-mode, for AI write paths.
 *
 * The payload comes back with only resolvable values kept; anything else is
 * removed and recorded in the returned `vocabulary_report`, ready to store on
 * the row. The run is never failed: an empty `company_size` is recoverable by a
 * later enrichment, a wrong one is not recoverable at all, because nothing
 * downstream can tell a plausible wrong bracket from a real answer.
 *
 * Misses get one Jev pass; only answers at or above JEV_CONFIDENCE_FLOOR are
 * kept, and they are labelled model-resolved in the report.
 *
 * `report` is null when nothing needed normalizing or dropping, matching
 * `buildVocabularyReport`, so callers can spread it conditionally.
 */
export async function resolveOrDropCompanyProfileVocabulary(
  payload: Record<string, unknown>,
  // deno-lint-ignore no-explicit-any
  supabaseAdmin: any,
  source: string,
  options: CompanyProfileVocabularyOptions = { assist: defaultAssist() },
): Promise<{ payload: Record<string, unknown>; report: Record<string, unknown> | null; dropped: VocabularyError[] }> {
  const result = await resolveCompanyProfileVocabulary(payload, supabaseAdmin, options);
  return {
    payload: result.payload,
    report: buildVocabularyReport(result, source),
    dropped: result.errors,
  };
}
