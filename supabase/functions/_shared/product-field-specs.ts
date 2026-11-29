/** Pure offering contract shared by browser, extraction and MCP. */
export const PRODUCT_MATURITY_STAGE_VALUES = ["new", "beta", "established", "sunsetting"] as const;
export const PRODUCT_PRICING_MODEL_VALUES = ["subscription", "usage-based", "tiered", "quote-based", "one-time", "freemium", "bundled"] as const;
export const OFFERING_TYPE_VALUES = ["product", "service", "solution", "pricing_tier"] as const;
export const ENGAGEMENT_MODEL_VALUES = ["retainer", "fixed_scope", "hourly", "advisory", "project_based"] as const;
export const PRODUCT_CATALOG_ROLE_VALUES = ["platform", "product", "module", "add_on"] as const;

export const PRODUCT_FIELD_SPECS = {
  name: { label: "Name", kind: "text", max: 200, definition: "The offering name buyers recognize, not a slogan or call to action." },
  type: { label: "Category", kind: "text", max: 200, definition: "Category such as SaaS or training; not offering kind or catalogue role." },
  offering_type: { label: "Offering kind", kind: "text", max: 30, definition: "Product, service, audience-facing solution, or pricing tier." },
  short_description: { label: "Short description", kind: "text", max: 300, definition: "What the offering does and who it serves. Length is a ceiling, not a reason to invent." },
  long_description: { label: "Long description", kind: "text", max: 4000, definition: "Source-supported explanation of the offering; never pad to meet a length target." },
  usp: { label: "Unique selling proposition", kind: "text", max: 2000, definition: "One source-supported reason to choose this offering, not a benefit list." },
  key_benefits: { label: "Key benefits", kind: "list", max: 20, definition: "Buyer outcomes: what changes for the buyer, not what is handed over.", include: "Stop guessing about what to build first", exclude: "Ranked friction list", notToBeConfusedWith: "Deliverables, software features, USP, use-case situations or commercial terms." },
  deliverables: { label: "Deliverables", kind: "list", max: 30, definition: "Concrete handoff items: documents, sessions, tools and support periods that fit a checklist.", include: "Ranked friction list", exclude: "Clarity on AI", notToBeConfusedWith: "Buyer outcomes or software features." },
  use_cases: { label: "Use cases", kind: "list", max: 20, definition: "Situations in which the buyer needs this offering, not results or handoff items." },
  competitive_differentiation: { label: "Competitive differentiation", kind: "text", max: 2000, definition: "Source-supported contrast with alternatives; leave empty without evidence." },
  pricing_model: { label: "Pricing model", kind: "text", max: 40, definition: "How it is sold; quote-based means source-stated bespoke or contact-sales pricing. Leave empty when unstated." },
  price_text: { label: "Price", kind: "text", max: 500, definition: "The price exactly as stated, including currency and billing period." },
  special_pricing: { label: "Special pricing", kind: "text", max: 1000, definition: "Exceptions, discounts and special commercial terms, not the ordinary price." },
  pricing_structure: { label: "Pricing structure", kind: "text", max: 2000, definition: "Service fee structure and credit policy; not a buyer benefit or deliverable." },
  engagement_model: { label: "Engagement model", kind: "text", max: 40, definition: "How the service engagement is structured." },
  duration_sla: { label: "Duration or SLA", kind: "text", max: 1000, definition: "Source-stated timeline or service commitment; never guess." },
  product_url: { label: "Source URL", kind: "text", max: 2048, definition: "The offering's own absolute HTTP(S) page URL." },
  maturity_stage: { label: "Maturity stage", kind: "text", max: 30, definition: "Source-supported lifecycle stage; leave empty when unclear." },
  catalog_role: { label: "Catalogue role", kind: "text", max: 30, definition: "Source-stated platform, product, module or add-on; distinct from offering kind." },
} as const;

export type ProductContentField = keyof typeof PRODUCT_FIELD_SPECS;
export const PRODUCT_CONTENT_FIELDS = Object.keys(PRODUCT_FIELD_SPECS) as ProductContentField[];
export const PRODUCT_BENEFIT_DELIVERABLE_RULES = [
  "key_benefits are buyer outcomes (what changes for me); deliverables are concrete handoff items (what do I get handed).",
  "A ranked friction list is a deliverable, not a benefit. Stop guessing about what to build first is a benefit, not a deliverable.",
  "Never repeat a line in both lists. Each service benefit should trace to a stated deliverable.",
  "Commercial credits, discounts and guarantees belong in commercial terms, never in either list.",
  "Use only source-supported content. Empty fields are preferable to invented scope, pricing or competitor claims.",
].join(" ");

export function productFieldDescription(field: ProductContentField): string {
  return PRODUCT_FIELD_SPECS[field].definition;
}

/** Unstated document values produce no patch; validates every staged content field. */
export function normalizeProductContent(field: string, value: unknown): unknown {
  if (!(field in PRODUCT_FIELD_SPECS)) return undefined;
  const spec = PRODUCT_FIELD_SPECS[field as ProductContentField];
  if (spec.kind === "list") {
    if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) return undefined;
    const items = [...new Set(value.map((item: string) => item.trim()).filter(Boolean))].slice(0, spec.max);
    return items.length ? items : undefined;
  }
  if (typeof value !== "string" || !value.trim()) return undefined;
  const text = value.trim().slice(0, spec.max);
  const options: Partial<Record<ProductContentField, readonly string[]>> = {
    offering_type: OFFERING_TYPE_VALUES, catalog_role: PRODUCT_CATALOG_ROLE_VALUES,
    engagement_model: ENGAGEMENT_MODEL_VALUES, pricing_model: PRODUCT_PRICING_MODEL_VALUES,
    maturity_stage: PRODUCT_MATURITY_STAGE_VALUES,
  };
  const canonical = field === "pricing_model" && text.toLowerCase() === "custom" ? "quote-based" : text.toLowerCase();
  const allowed = options[field as ProductContentField];
  if (allowed) return allowed.includes(canonical) ? canonical : undefined;
  if (field === "product_url") {
    try { if (!["http:", "https:"].includes(new URL(text).protocol)) return undefined; } catch { return undefined; }
  }
  return text;
}

/**
 * The hover text in the app: the definition every AI writer is given, plus the
 * example and the near-miss where the registry has them.
 */
export function productFieldHelp(field: ProductContentField): string {
  const spec = PRODUCT_FIELD_SPECS[field] as { definition: string; include?: string; exclude?: string; notToBeConfusedWith?: string };
  const parts = [spec.definition];
  if (spec.include) parts.push(`Example: "${spec.include}".`);
  if (spec.exclude) parts.push(`Not: "${spec.exclude}".`);
  if (spec.notToBeConfusedWith) parts.push(`Not to be confused with: ${spec.notToBeConfusedWith}`);
  return parts.join(" ");
}
