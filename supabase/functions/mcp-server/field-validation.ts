import { toolError } from "./tool-errors.ts";
import { COMPETITOR_SOURCE_VALUES } from "../_shared/competitor-intel.ts";

/**
 * Type checks that run before any database write, so a bad value comes back
 * as a validation_error naming the field, the expected type and what was
 * received, instead of a raw Postgres error.
 */
export type FieldType =
  | "string"
  | "number"
  | "boolean"
  | "string[]"
  | "object"
  | "iso_date"
  | "sources"
  | { enum: readonly string[] };

export type FieldSpec = Record<string, FieldType>;

export const OWNERSHIP_VALUES = ["private", "public", "subsidiary", "private_equity_owned", "nonprofit", "unknown"] as const;
export const POSITION_VALUES = ["market_leader", "strong_challenger", "niche_specialist", "budget_alternative", "emerging", "unknown"] as const;
export const OVERLAP_VALUES = ["high", "medium", "low", "unknown"] as const;

export const PRODUCT_FIELD_SPEC: FieldSpec = {
  name: "string",
  short_description: "string",
  long_description: "string",
  description: "string",
  type: "string",
  cost: "number",
  price_text: "string",
  special_pricing: "string",
  usp: "string",
  key_benefits: "string[]",
  competitive_differentiation: "string",
};

export const COMPETITOR_INTEL_SPEC: FieldSpec = {
  target_icp: "object",
  ownership_status: { enum: OWNERSHIP_VALUES },
  funding_status: "string",
  market_position: { enum: POSITION_VALUES },
  target_market_overlap: { enum: OVERLAP_VALUES },
  last_verified_at: "iso_date",
  pricing_summary: "string",
  customer_count_claim: "string",
  sources: "sources",
  // Decision C2. Product ids are also checked against the kit's products by
  // the handler (competitor-handlers.ts) and by a database trigger.
  competitor_source: { enum: COMPETITOR_SOURCE_VALUES },
  competes_with_product_ids: "string[]",
};

export const COMPETITOR_INTEL_FIELDS = Object.keys(COMPETITOR_INTEL_SPEC);

function describe(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function check(type: FieldType, value: unknown): boolean {
  if (typeof type === "object") return typeof value === "string" && type.enum.includes(value);
  switch (type) {
    case "string": return typeof value === "string";
    case "number": return typeof value === "number" && Number.isFinite(value);
    case "boolean": return typeof value === "boolean";
    case "string[]": return Array.isArray(value) && value.every((v) => typeof v === "string");
    case "object": return typeof value === "object" && value !== null && !Array.isArray(value);
    case "iso_date": return typeof value === "string" && !Number.isNaN(Date.parse(value));
    case "sources":
      return Array.isArray(value) && value.every((s) =>
        typeof s === "object" && s !== null &&
        typeof (s as Record<string, unknown>).url === "string" &&
        ((s as Record<string, unknown>).retrieved_at === undefined ||
          !Number.isNaN(Date.parse(String((s as Record<string, unknown>).retrieved_at))))
      );
  }
}

function expectedLabel(type: FieldType): string {
  if (typeof type === "object") return `one of: ${type.enum.join(", ")}`;
  if (type === "sources") return "array of {url, retrieved_at}";
  if (type === "iso_date") return "ISO 8601 date string";
  return type;
}

/** Returns a toolError for the first invalid field, or null. null clears a field and is always allowed. */
export function validateFieldTypes(args: Record<string, unknown>, spec: FieldSpec, tool: string) {
  for (const [field, type] of Object.entries(spec)) {
    const value = args[field];
    if (value === undefined || value === null) continue;
    if (check(type, value)) continue;
    const expected = expectedLabel(type);
    const data: Record<string, unknown> = { field, expected, received: describe(value), received_value: value };
    if (typeof type === "object") data.allowed_values = type.enum;
    let recovery = `Send ${field} as ${expected}.`;
    if (field === "cost") recovery = "cost must be a number (e.g. 10000). Put prose such as \"$10k/yr\" in price_text.";
    return toolError(`Field '${field}' must be ${expected}; received ${describe(value)}.`, {
      code: "validation_error",
      tool,
      field,
      recovery,
      data,
    });
  }
  return null;
}

/** Picks the competitor intel fields present in args; stamps last_verified_at when sources arrive without one. */
export function pickCompetitorIntel(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of COMPETITOR_INTEL_FIELDS) if (args[k] !== undefined) out[k] = args[k];
  if (Array.isArray(out.sources)) {
    const now = new Date().toISOString();
    out.sources = (out.sources as Record<string, unknown>[]).map((s) => ({ url: s.url, retrieved_at: s.retrieved_at ?? now }));
    if (out.last_verified_at === undefined && (out.sources as unknown[]).length > 0) out.last_verified_at = now;
  }
  return out;
}
