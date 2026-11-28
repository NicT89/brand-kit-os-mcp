/**
 * Canonical schema for company-level audience records
 * (`public.brand_kit_company_profiles`).
 *
 * Shared by the AI edge functions (scrape / enrich / generate) and the legacy
 * MCP server so the model, the MCP write contract, and the UI all agree on
 * exactly which fields exist and which are array-valued.
 */

import { clampText, clampTextFields } from "./field-text.ts";

export type CompanyProfileKind = "customer" | "company_icp";

/** Every writable column, excluding brand_kit_id / profile_kind / timestamps. */
export const COMPANY_PROFILE_FIELDS = [
  "name",
  "website_url",
  "logo_url",
  "one_line_description",
  "description",
  "category",
  "sub_category",
  "business_model",
  "company_size",
  "revenue_range",
  "geography",
  "positioning",
  "differentiators",
  "buying_triggers",
  "pain_points",
  "objections",
  "decision_makers",
  "commercial_upside",
  "fit_rationale",
  "evidence_sources",
  "representative_customers",
  "relationship_status",
  "why_they_buy",
  "proof_quote",
  "proof_source_url",
  "hq_country",
  "hq_state",
  "peer_companies",
  "employee_min",
  "employee_max",
  "anti_icp",
  "signals",
  "is_primary",
  "source",
] as const;

export type CompanyProfileField = (typeof COMPANY_PROFILE_FIELDS)[number];

/**
 * Columns no API or MCP caller may write: identity, the kind discriminator,
 * timestamps, and enrichment/vocabulary bookkeeping owned by the edge functions.
 * Declared so `mcp:check`'s field-registry-coverage gate can tell "deliberately
 * not writable" apart from "someone forgot to add it".
 */
export const COMPANY_PROFILE_SYSTEM_FIELDS = [
  "id",
  "brand_kit_id",
  "profile_kind",
  "fit_factors",
  "created_at",
  "updated_at",
  "enrichment_error",
  "enrichment_status",
  "vocabulary_report",
  // Fit block: computed by _shared/company-fit-score.ts and written only by
  // the kit fan-out. A caller-supplied score would be overwritten on the next
  // write anyway, and could violate the fit_complete CHECK in the meantime.
  "fit_score",
  "fit_tier",
  "fit_scored_at",
  "fit_score_version",
  "fit_matched_icp_id",
  // User-controlled flags, changed only via set_record_flags / archive_records.
  "locked",
  "exclude_from_agent_context",
  "archived_at",
  "archive_batch_id",
] as const;

/** Columns stored as text[] — a bare string is coerced to a one-item array. */
export const COMPANY_PROFILE_ARRAY_FIELDS: readonly string[] = [
  "business_model",
  "company_size",
  "geography",
  "differentiators",
  "buying_triggers",
  "pain_points",
  "objections",
  "decision_makers",
  "evidence_sources",
  "representative_customers",
  "peer_companies",
];

/**
 * Fields that only apply to one kind of record.
 *
 * `website_url` and `peer_companies` were undeclared until 2026-09-15 even
 * though both are empty on all 10 ICPs and widely used by customers: an ICP is
 * an abstract archetype, not a real company, so it has no homepage and no peer
 * list. Declaring them here is what keeps that a rule rather than a coincidence.
 */
export const CUSTOMER_ONLY_FIELDS = [
  "relationship_status",
  "why_they_buy",
  "proof_quote",
  "proof_source_url",
  "hq_country",
  "hq_state",
  "website_url",
  "peer_companies",
];
export const ICP_ONLY_FIELDS = ["representative_customers", "commercial_upside", "anti_icp", "signals"];

const strList = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => x.trim()) : [];

/** Shape anti_icp into { summary, exclusions } or null. */
export function normalizeAntiIcp(v: unknown): { summary: string; exclusions: string[] } | null {
  if (v === null) return null;
  if (typeof v !== "object" || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  return { summary: typeof o.summary === "string" ? o.summary.trim() : "", exclusions: strList(o.exclusions) };
}

/** Shape signals into the three structured lists or null. */
export function normalizeSignals(v: unknown) {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  return {
    buying_signals: strList(o.buying_signals),
    timing_triggers: strList(o.timing_triggers),
    negative_signals: strList(o.negative_signals),
  };
}

/** Integer >= 0 or null; anything else becomes null. */
export function normalizeEmployeeCount(v: unknown): number | null {
  const n = typeof v === "string" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
}


const toArray = (value: unknown): string[] => {
  if (Array.isArray(value)) {
    return value
      .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      .map((item) => item.trim());
  }
  if (typeof value === "string" && value.trim().length > 0) return [value.trim()];
  return [];
};

/**
 * Maximum characters for free-text company-profile columns. Cards render these
 * at a fixed height, so an AI or MCP write that rambles is trimmed at a
 * sentence or word boundary instead of stretching the layout.
 */
export const COMPANY_PROFILE_TEXT_LIMITS: Readonly<Record<string, number>> = {
  name: 120,
  category: 80,
  sub_category: 80,
  one_line_description: 160,
  why_they_buy: 220,
  proof_quote: 320,
  positioning: 320,
  commercial_upside: 320,
  fit_rationale: 480,
  description: 1000,
  relationship_status: 60,
};

/**
 * Trim to `limit`, preferring the last sentence end, then the last word.
 * Kept as a named export for existing callers; the rule itself lives in
 * `field-text.ts` so the persona schema applies the identical one.
 */
export const clampCompanyProfileText = clampText;

/** Coerce array-valued company-profile columns; string-or-array input is accepted. */
export function normalizeCompanyProfileValues<T extends Record<string, unknown>>(payload: T): T {
  const next = clampTextFields(payload, COMPANY_PROFILE_TEXT_LIMITS) as Record<string, unknown>;
  for (const key of COMPANY_PROFILE_ARRAY_FIELDS) {
    if (next[key] !== undefined) next[key] = toArray(next[key]);
  }
  if (next.is_primary !== undefined) next.is_primary = Boolean(next.is_primary);
  if (next.employee_min !== undefined) next.employee_min = normalizeEmployeeCount(next.employee_min);
  if (next.employee_max !== undefined) next.employee_max = normalizeEmployeeCount(next.employee_max);
  if (next.anti_icp !== undefined) next.anti_icp = normalizeAntiIcp(next.anti_icp);
  if (next.signals !== undefined) next.signals = normalizeSignals(next.signals);
  return next as T;
}

/** Keep only known columns; drop anything the caller invented. */
export function pickCompanyProfileFields(fields: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of COMPANY_PROFILE_FIELDS) {
    if (fields[key] !== undefined) out[key] = fields[key];
  }
  return out;
}

/** Remove values that do not apply to the given record kind. */
export function stripInapplicableCompanyFields(
  fields: Record<string, unknown>,
  kind: CompanyProfileKind,
): void {
  const drop = kind === "customer" ? ICP_ONLY_FIELDS : CUSTOMER_ONLY_FIELDS;
  for (const key of drop) delete fields[key];
}

const stringArray = { type: "array", items: { type: "string" } };

/** JSON schema used for AI structured output. */
export function companyProfileJsonSchema(kind: CompanyProfileKind): Record<string, unknown> {
  const properties: Record<string, unknown> = {
    name: { type: "string" },
    one_line_description: { type: "string" },
    description: { type: "string" },
    category: { type: "string" },
    sub_category: { type: "string" },
    business_model: stringArray,
    company_size: stringArray,
    revenue_range: { type: "string" },
    geography: stringArray,
    positioning: { type: "string" },
    differentiators: stringArray,
    buying_triggers: stringArray,
    pain_points: stringArray,
    objections: stringArray,
    decision_makers: stringArray,
    fit_rationale: { type: "string" },
    evidence_sources: stringArray,
  };
  // Kind-scoped properties mirror CUSTOMER_ONLY_FIELDS / ICP_ONLY_FIELDS. Asking
  // the model for a field that stripInapplicableCompanyFields then deletes wastes
  // tokens and teaches it the wrong shape.
  if (kind === "customer") {
    properties.website_url = { type: "string" };
    properties.peer_companies = stringArray;
    properties.relationship_status = { type: "string" };
    properties.why_they_buy = { type: "string" };
    properties.proof_quote = { type: "string" };
    properties.proof_source_url = { type: "string" };
    properties.hq_country = { type: "string" };
    properties.hq_state = { type: "string", description: "State or province only, never a city" };
  } else {
    properties.commercial_upside = { type: "string" };
    properties.representative_customers = stringArray;
  }

  return { type: "object", properties };
}

export const COMPANY_SIZE_VALUES = [
  "1-10 employees",
  "11-50 employees",
  "51-200 employees",
  "201-500 employees",
  "501-1000 employees",
  "1000+ employees",
];

export const REVENUE_RANGE_VALUES = [
  "Pre-revenue",
  "Under $1M",
  "$1M - $10M",
  "$10M - $50M",
  "$50M - $250M",
  "$250M+",
];

export const BUSINESS_MODEL_VALUES = [
  "DTC",
  "Subscription",
  "Marketplace / Amazon",
  "Mass retail",
  "Specialty retail",
  "B2B / Wholesale",
  "Co-manufacturer",
  "SaaS",
  "Services",
];

/** Shared vocabulary block so the model returns values the UI selects render. */
export function companyProfileVocabulary(): string {
  return [
    `company_size must use only these values: ${COMPANY_SIZE_VALUES.join(", ")}.`,
    `revenue_range must be one of: ${REVENUE_RANGE_VALUES.join(", ")}.`,
    `business_model values should come from: DTC, Subscription, Marketplace / Amazon, Mass retail, Specialty retail, B2B / Wholesale, Co-manufacturer, SaaS, Services.`,
    `geography values should come from: North America, United States, Canada, United Kingdom, Europe, APAC, LATAM, Global. ` +
      `Use a subregion only when the source names one: DACH, Benelux, Nordics, EU, UK and Ireland, ANZ, Southeast Asia, GCC. A subregion counts only for its own countries.`,
  ].join("\n");
}
