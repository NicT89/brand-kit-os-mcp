import { toolError } from "./tool-errors.ts";

/**
 * Product columns that only enrich_product_details used to be able to write.
 * With no manual write path, a wrong AI value (e.g. maturity_stage
 * "established" on a product the vendor documents as beta) could not be
 * corrected, and product_url could not be set at all.
 *
 * The enums mirror the output schema in
 * supabase/functions/enrich-product-details/index.ts. The live columns are
 * plain text with no CHECK constraint, so these lists are the only gate.
 */
export { PRODUCT_MATURITY_STAGE_VALUES, PRODUCT_PRICING_MODEL_VALUES, OFFERING_TYPE_VALUES, ENGAGEMENT_MODEL_VALUES, PRODUCT_CATALOG_ROLE_VALUES } from "../_shared/product-field-specs.ts";
import { PRODUCT_MATURITY_STAGE_VALUES, PRODUCT_PRICING_MODEL_VALUES, OFFERING_TYPE_VALUES, ENGAGEMENT_MODEL_VALUES, PRODUCT_CATALOG_ROLE_VALUES } from "../_shared/product-field-specs.ts";

type ProductFieldError = { error: ReturnType<typeof toolError> };
type ProductFieldResult = ProductFieldError | { fields: Record<string, unknown> };

/**
 * Validate the optional product_url / maturity_stage / pricing_model /
 * use_cases arguments. Only keys the caller actually sent appear in `fields`,
 * so an update never touches a column it was not asked to change. `null` or
 * "" clears the text columns; [] clears use_cases.
 */
export function normalizeProductFieldArgs(args: Record<string, unknown>, toolName: string): ProductFieldResult {
  const fail = (message: string, field: string, suggestedFix: string): ProductFieldError => ({
    error: toolError(message, { code: "validation_error", tool: toolName, field, suggestedFix }),
  });
  const fields: Record<string, unknown> = {};

  const { product_url, maturity_stage, pricing_model, use_cases } = args;

  if (product_url !== undefined) {
    if (product_url === null || product_url === "") {
      fields.product_url = null;
    } else if (typeof product_url !== "string") {
      return fail("product_url must be a string.", "product_url", "Pass an absolute http(s) URL, or null to clear it.");
    } else {
      let parsed: URL | null = null;
      try {
        parsed = new URL(product_url.trim());
      } catch {
        parsed = null;
      }
      if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
        return fail(
          `product_url is not an absolute http(s) URL: ${product_url}`,
          "product_url",
          "Pass the full URL including the scheme, e.g. https://www.example.com/product.",
        );
      }
      fields.product_url = product_url.trim();
    }
  }

  const enumField = (value: unknown, field: string, allowed: readonly string[]): ProductFieldError | null => {
    if (value === undefined) return null;
    if (value === null || value === "") {
      fields[field] = null;
      return null;
    }
    const normalized = typeof value === "string" ? value.trim().toLowerCase() : value;
    if (typeof normalized !== "string" || !allowed.includes(normalized)) {
      return fail(
        `${field} must be one of: ${allowed.join(", ")}.`,
        field,
        `Pass one of ${allowed.join(" | ")}, or null to clear it.`,
      );
    }
    fields[field] = normalized;
    return null;
  };
  const stageError = enumField(maturity_stage, "maturity_stage", PRODUCT_MATURITY_STAGE_VALUES);
  if (stageError) return stageError;
  const pricingError = enumField(pricing_model, "pricing_model", PRODUCT_PRICING_MODEL_VALUES);
  if (pricingError) return pricingError;

  if (use_cases !== undefined) {
    if (use_cases === null) {
      fields.use_cases = [];
    } else if (!Array.isArray(use_cases) || use_cases.some((u) => typeof u !== "string")) {
      return fail("use_cases must be an array of strings.", "use_cases", "Pass e.g. [\"Cart abandonment recovery\"], or [] to clear it.");
    } else {
      fields.use_cases = (use_cases as string[]).map((u) => u.trim()).filter((u) => u.length > 0);
    }
  }

  const { offering_type, deliverables, engagement_model, duration_sla, pricing_structure } = args;
  const offeringError = enumField(offering_type, "offering_type", OFFERING_TYPE_VALUES);
  if (offeringError) return offeringError;
  if (fields.offering_type === null) delete fields.offering_type; // NOT NULL column; null means "leave as is"
  const engagementError = enumField(engagement_model, "engagement_model", ENGAGEMENT_MODEL_VALUES);
  if (engagementError) return engagementError;
  for (const [key, value] of [["duration_sla", duration_sla], ["pricing_structure", pricing_structure]] as const) {
    if (value === undefined) continue;
    if (value === null || value === "") fields[key] = null;
    else if (typeof value !== "string") return fail(`${key} must be a string.`, key, "Pass a short text value, or null to clear it.");
    else fields[key] = value.trim();
  }
  if (deliverables !== undefined) {
    if (deliverables === null) fields.deliverables = null;
    else if (!Array.isArray(deliverables) || deliverables.some((d) => typeof d !== "string")) {
      return fail("deliverables must be an array of strings.", "deliverables", "Pass e.g. [\"Monthly report\"], or null to clear it.");
    } else fields.deliverables = (deliverables as string[]).map((d) => d.trim()).filter((d) => d.length > 0);
  }

  const roleError = enumField(args.catalog_role, "catalog_role", PRODUCT_CATALOG_ROLE_VALUES);
  if (roleError) return roleError;
  if (args.parent_product_id !== undefined) {
    if (args.parent_product_id === null || args.parent_product_id === "") fields.parent_product_id = null;
    else if (typeof args.parent_product_id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(args.parent_product_id)) {
      return fail("parent_product_id must be a UUID in this kit.", "parent_product_id", "Use an existing offering ID, or null to clear it.");
    } else fields.parent_product_id = args.parent_product_id;
  }
  return { fields };
}
