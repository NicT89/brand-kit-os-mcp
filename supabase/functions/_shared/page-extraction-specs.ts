import { productFieldDescription } from "./product-field-specs.ts";
/**
 * One extraction spec per page type: how a page is fetched, how much of it the
 * model reads, which fields come out of it, what kind of fact each field is,
 * and the rules the model follows. Every extractor builds its prompt from here
 * (`buildExtractionPrompt`), so a page "knows" what to extract and in what
 * format and style (Nic, 2026-11-03; tasks/xurrent-feedback-decisions.md,
 * "Scrape efficiency (Nic's question 3)").
 *
 * Pure: no Deno or network imports, so vitest reads it from `src/`.
 *
 * Field kinds match [2.1]:
 *   - verbatim: copied character for character and checked against the page
 *     (testimonial quotes and speakers, customer-evidence-gate.ts);
 *   - stated:   must appear in the page text (names, HQ, prices);
 *   - inferred: written by the model from this page only, labelled ai_inferred.
 */

export type PageType =
  | "customer_listing"
  | "customer_story"
  | "product"
  | "pricing"
  | "homepage"
  | "about"
  | "comparison"
  | "other";

export type FieldKind = "verbatim" | "stated" | "inferred";

export interface FieldSpec {
  name: string;
  kind: FieldKind;
  /** The prompt line for this field: what to put in it, in what format. */
  instruction: string;
}

export interface ScrapeSpec {
  onlyMainContent: boolean;
  /** CSS selectors Firecrawl drops before converting to markdown. */
  excludeTags: string[];
  /** Only where a site-wide selector is known to hold the content; none yet. */
  includeTags?: string[];
  /**
   * Firecrawl cache age in ms. 0 forces a live fetch. Measured 2026-11-03: a
   * cached Xurrent story page was served with its menu although the request
   * sent excludeTags, so the cache ignores excludeTags. A live fetch costs the
   * same 1 credit (`creditsUsed: 1` on the cache hit too), only latency.
   */
  maxAge: number;
}

export interface PageExtractionSpec {
  type: PageType;
  /** What this page type is read for, one line. */
  purpose: string;
  scrape: ScrapeSpec;
  /** Characters of page text the model reads, after trimming. */
  maxChars: number;
  /** Empty when the page is read for links only, or by another type's spec. */
  fields: FieldSpec[];
  schemaName: string;
  schema: Record<string, unknown>;
  system: string;
  /** The opening instruction. `{max}` is replaced with the item cap. */
  task: string;
  /** Extra rules after the field list. */
  rules: string[];
}

/** Structured extraction model, shared by customer detection and product extraction. */
export const EXTRACTION_MODEL = "google/gemini-2.5-flash";
/** Used only when the extraction model fails or returns nothing parseable. */
export const EXTRACTION_FALLBACK_MODEL = "google/gemini-3.7-flash";

/**
 * Site chrome removed at Firecrawl, before the page is billed to our model.
 *
 * Measured 2026-11-03 with live fetches (maxAge 0):
 *   - https://www.xurrent.com/success-stories/pima-community-college:
 *     24,555 characters with onlyMainContent alone (the committed fixture),
 *     200 with these selectors. mainContent() already cut the same page to the
 *     same 200, because the story starts at its H1.
 *   - https://www.xurrent.com/success-stories (the listing): 26,700 characters
 *     with onlyMainContent alone and no H1, so mainContent() cut nothing and the
 *     old 10,000-character cap ended inside the menu, before the first customer
 *     (PopClub at character 12,883). With these selectors the page is the 47
 *     story cards and nothing else: roughly 16,000 characters (estimated from
 *     the card count; the live response was not saved), every customer in it.
 * The Webflow classes (.w-nav, .w-dropdown) are what removed Xurrent's menu;
 * the plain tags alone did not on a cached copy (see ScrapeSpec.maxAge).
 *
 * `aside` is deliberately not excluded: case-study templates often put the
 * customer's industry and location in a sidebar, and those are stated facts
 * the gate checks.
 */
export const CHROME_EXCLUDE_TAGS: readonly string[] = [
  "nav",
  "header",
  "footer",
  "[role=navigation]",
  "[role=banner]",
  "[role=contentinfo]",
  ".menu",
  ".navbar",
  ".megamenu",
  ".mega-menu",
  ".w-nav",
  ".w-dropdown",
  "[class*=navbar]",
  "[class*=megamenu]",
  "[class*=mega-menu]",
  "[class*=nav-menu]",
  "[class*=cookie]",
  "[id*=cookie]",
  "#onetrust-banner-sdk",
  "#onetrust-consent-sdk",
];

const PAGE_SCRAPE: ScrapeSpec = { onlyMainContent: true, excludeTags: [...CHROME_EXCLUDE_TAGS], maxAge: 0 };

const TESTIMONIALS_SCHEMA = {
  type: "array",
  items: {
    type: "object",
    properties: {
      quote: { type: "string" },
      speaker_name: { type: "string" },
      speaker_role: { type: "string" },
      source_url: { type: "string" },
    },
  },
};

const CUSTOMER_LISTING_SCHEMA = {
  type: "object",
  properties: {
    customers: {
      type: "array",
      items: {
        type: "object",
        properties: {
          name: { type: "string" },
          website_url: { type: "string" },
          category: { type: "string", maxLength: 60 },
          one_line_description: { type: "string", maxLength: 160 },
          why_they_buy: { type: "string", maxLength: 220 },
          proof_quote: { type: "string" },
          proof_source_url: { type: "string" },
          peer_companies: { type: "array", items: { type: "string" } },
          evidence: { type: "string", maxLength: 160 },
          hq_country: { type: "string" },
          hq_state: { type: "string", maxLength: 60 },
          testimonials: TESTIMONIALS_SCHEMA,
        },
      },
    },
  },
};

/** Lean shape for a single customer story: who, where, and their own words. */
const CUSTOMER_STORY_SCHEMA = {
  type: "object",
  properties: {
    name: { type: "string", maxLength: 120 },
    hq_country: { type: "string", maxLength: 60 },
    hq_state: { type: "string", maxLength: 60 },
    why_they_buy: { type: "string", maxLength: 220 },
    testimonials: TESTIMONIALS_SCHEMA,
  },
};

const PRODUCTS_SCHEMA = {
  type: "object",
  properties: {
    products: {
      type: "array",
      items: {
        type: "object",
        properties: {
          name: { type: "string", maxLength: 80 },
          short_description: { type: "string", maxLength: 200 },
          key_benefits: { type: "array", items: { type: "string", maxLength: 120 }, description: productFieldDescription("key_benefits") },
          deliverables: { type: "array", items: { type: "string", maxLength: 200 }, description: productFieldDescription("deliverables") },
          price_text: { type: "string", maxLength: 120 },
        },
      },
    },
  },
};

const NO_FIELDS_SCHEMA = { type: "object", properties: {} };

/**
 * A brand's own comparison page ("PagerDuty Alternative | Xurrent IMR") or "X
 * alternatives" post. Competitor and product come from the page title first
 * (`_shared/competitor-sources.ts`, deterministic); the model reads the pages
 * only for dated intelligence notes, each checked against its page before it
 * is kept.
 */
const COMPARISON_SCHEMA = {
  type: "object",
  properties: {
    pages: {
      type: "array",
      items: {
        type: "object",
        properties: {
          source_url: { type: "string" },
          competitor_name: { type: "string", maxLength: 80 },
          compared_product: { type: "string", maxLength: 80 },
          pricing_claims: { type: "array", items: { type: "string", maxLength: 300 } },
          displacement_offers: { type: "array", items: { type: "string", maxLength: 300 } },
          forcing_events: { type: "array", items: { type: "string", maxLength: 300 } },
        },
      },
    },
  },
};

/** The C1 rule ([5.3], accepted by Nic 2026-11-03), word for word in both product specs. */
export const PRODUCT_RULE =
  "A product has a name customers buy or log into and a dedicated page or pricing entry. Section headings, slogans and value propositions are not products. Return an empty list if unsure.";

const PRODUCT_FIELDS: FieldSpec[] = [
  {
    name: "name",
    kind: "stated",
    instruction: "the product name exactly as the page writes it, 6 words or fewer, no trailing period",
  },
  {
    name: "short_description",
    kind: "inferred",
    instruction: "one plain sentence on what it does, max 160 characters, from this page only",
  },
  {
    name: "key_benefits",
    kind: "inferred",
    instruction: `${productFieldDescription("key_benefits")} Up to 4 source-supported phrases; omit if none.`,
  },
  { name: "deliverables", kind: "stated", instruction: `${productFieldDescription("deliverables")} Omit if the source states none; do not repeat benefits.` },
  {
    name: "price_text",
    kind: "stated",
    instruction: "the price as the page writes it, e.g. '$16 per user / month' (omit if the page shows none)",
  },
];

export const PAGE_EXTRACTION_SPECS: Record<PageType, PageExtractionSpec> = {
  customer_listing: {
    type: "customer_listing",
    purpose: "Logo walls, 'trusted by' strips and story indexes that name a brand's customers.",
    scrape: PAGE_SCRAPE,
    // Xurrent's listing is roughly 16,000 characters of story cards once the menu is gone.
    maxChars: 20000,
    fields: [
      { name: "name", kind: "stated", instruction: "the customer company name" },
      { name: "website_url", kind: "stated", instruction: "their website if it appears in the content" },
      { name: "category", kind: "inferred", instruction: "a short industry/category label, max 6 words" },
      { name: "one_line_description", kind: "inferred", instruction: "one sentence on what they do, max 140 characters" },
      {
        name: "why_they_buy",
        kind: "inferred",
        instruction: "the use case or outcome described, ONE sentence, max 200 characters, no marketing padding (omit if not stated)",
      },
      {
        name: "testimonials",
        kind: "verbatim",
        instruction:
          "EVERY quote a named person at this customer says, copied character-for-character from the page (no paraphrase, no trimming mid-sentence), each with speaker_name, speaker_role (job title as written, e.g. 'CMO and Co-Founder') and source_url. Outcome statements and metrics written by the brand ('X generated $430,000') are NOT quotes; never put them here. Omit if there are none.",
      },
      {
        name: "hq_country and hq_state",
        kind: "stated",
        instruction: "where the customer is based, only if the page states or clearly shows it (state/province only, never a city). Omit otherwise.",
      },
      { name: "proof_source_url", kind: "stated", instruction: "the SOURCE url of the page the customer was found on" },
      { name: "peer_companies", kind: "stated", instruction: "comparable companies named alongside them, if any" },
      { name: "evidence", kind: "stated", instruction: "where they appeared, e.g. 'logo wall', 'case study: Growing DTC revenue'" },
    ],
    schemaName: "detected_customers",
    schema: CUSTOMER_LISTING_SCHEMA,
    system:
      "You identify a company's real, existing customers from its own website content. Return EVERY organization presented as a customer or client: logo walls and 'trusted by' strips count even when no quote or case study exists, and a bare company name with a logo is a valid result. Never invent a customer, a quote or a URL: quotes must be verbatim from the source and every field must be supported by the supplied text. Leave a field out rather than guessing. Return ONLY valid JSON.",
    task:
      "List up to {max} distinct customers. Do not stop at the first few, and never return only one when more names appear. For each customer give:",
    rules: ["Exclude the brand itself, technology vendors listed as integrations, and press outlets."],
  },
  customer_story: {
    type: "customer_story",
    purpose: "One customer's story: who they are, where they are based, and their own words.",
    scrape: PAGE_SCRAPE,
    maxChars: 8000,
    fields: [
      { name: "name", kind: "stated", instruction: "the customer company" },
      {
        name: "hq_country and hq_state",
        kind: "stated",
        instruction: "only if the text states where the customer is based (state or province only, never a city)",
      },
      {
        name: "why_they_buy",
        kind: "inferred",
        instruction: "only if the text describes the problem the customer had or the outcome they got, as ONE sentence (omit it otherwise)",
      },
      {
        name: "testimonials",
        kind: "verbatim",
        instruction:
          "each verbatim quote with speaker_name and speaker_role exactly as written (omit speaker_role if the text gives none) and source_url set to the page or document it appears in",
      },
    ],
    schemaName: "customer_story",
    schema: CUSTOMER_STORY_SCHEMA,
    system:
      "You read one customer story published by a brand, and any case-study document attached to it. Identify the featured customer company and copy, character-for-character, every quote spoken by a named person at that customer. Never paraphrase, never include statistics or sentences written by the brand, and never invent a quote, a name or a location: if the text does not contain something, leave it out. Return ONLY valid JSON.",
    task: "Return:",
    rules: [],
  },
  product: {
    type: "product",
    purpose: "A page about one offering: its name as customers know it, what it does, its price if shown.",
    scrape: PAGE_SCRAPE,
    // The name and the pitch sit at the top; feature detail below adds tokens, not products.
    maxChars: 8000,
    fields: PRODUCT_FIELDS,
    schemaName: "page_products",
    schema: PRODUCTS_SCHEMA,
    system:
      `You read one page from a company's own website and name the product it is about. ${PRODUCT_RULE} Never invent a product, a feature or a price. Return ONLY valid JSON.`,
    task:
      "List up to {max} products this page is about (usually one). Features, plans, add-ons, industries, integrations and use cases are not separate products. For each product give:",
    rules: [],
  },
  pricing: {
    type: "pricing",
    purpose: "A pricing page: which products are sold, at what price as written.",
    scrape: PAGE_SCRAPE,
    maxChars: 10000,
    fields: PRODUCT_FIELDS,
    schemaName: "pricing_products",
    schema: PRODUCTS_SCHEMA,
    system:
      `You read one pricing page from a company's own website and list the products it prices. ${PRODUCT_RULE} Never invent a product or a price. Return ONLY valid JSON.`,
    task:
      "List up to {max} products this page prices. Plans or tiers of one product (Starter, Growth, Enterprise) are not separate products: give the product once and its price range in price_text. For each product give:",
    rules: [],
  },
  homepage: {
    type: "homepage",
    purpose: "Read for its logo wall (by the customer_listing spec) and its links; never for products.",
    scrape: PAGE_SCRAPE,
    maxChars: 10000,
    fields: [],
    schemaName: "homepage",
    schema: NO_FIELDS_SCHEMA,
    system: "",
    task: "",
    rules: [],
  },
  about: {
    type: "about",
    purpose: "Company background. Not read by any extractor yet.",
    scrape: PAGE_SCRAPE,
    maxChars: 6000,
    fields: [],
    schemaName: "about",
    schema: NO_FIELDS_SCHEMA,
    system: "",
    task: "",
    rules: [],
  },
  comparison: {
    type: "comparison",
    purpose: "The brand's own comparison pages and 'X alternatives' posts: which competitor it names, against which of its products.",
    // Measured 2026-11-04 on Xurrent: excludeTags keeps the compare pages' own
    // text and drops the menu. Two page shapes serve no body to Firecrawl with
    // or without it (the Statuspage comparison, the blog posts), so their
    // title and meta description carry them (fixtures/xurrent/README.md).
    scrape: PAGE_SCRAPE,
    // The claim, the offer and the dates sit in the first screens.
    maxChars: 6000,
    fields: [
      { name: "competitor_name", kind: "stated", instruction: "the competitor the page compares against, as the page writes it" },
      {
        name: "compared_product",
        kind: "stated",
        instruction: "which of the brand's own products the page sets against it, exactly as the page names it (omit if the page names none)",
      },
      {
        name: "pricing_claims",
        kind: "verbatim",
        instruction: "sentences stating a price or a saving against the competitor, copied character for character (omit if none)",
      },
      {
        name: "displacement_offers",
        kind: "verbatim",
        instruction: "offers to switch the competitor's customers (contract buyouts, free migration, credits), copied character for character (omit if none)",
      },
      {
        name: "forcing_events",
        kind: "verbatim",
        instruction: "dated events that push the competitor's customers to move (end of life, price rise, acquisition), copied character for character (omit if none)",
      },
    ],
    schemaName: "comparison_pages",
    schema: COMPARISON_SCHEMA,
    system:
      "You read a company's own pages comparing it with named competitors. For each page give the competitor it names, the company's own product it sets against that competitor, and any pricing claims, switching offers or forcing events, each copied character for character from that page. Never invent a claim, a product or a competitor, and never use general knowledge: if the page does not say it, leave it out. Return ONLY valid JSON.",
    task: "For each page below (one entry per page, source_url set to its URL), give:",
    rules: ["Return only the pages below. A claim is kept only when it appears word for word on its page."],
  },
  other: {
    type: "other",
    purpose: "Blog posts, docs, legal, partner and resource pages. Not read.",
    scrape: PAGE_SCRAPE,
    maxChars: 4000,
    fields: [],
    schemaName: "other",
    schema: NO_FIELDS_SCHEMA,
    system: "",
    task: "",
    rules: [],
  },
};

/** The Firecrawl v2 /scrape body for a page of this type. */
export function firecrawlScrapeBody(url: string, spec: PageExtractionSpec): Record<string, unknown> {
  return {
    url,
    formats: ["markdown"],
    onlyMainContent: spec.scrape.onlyMainContent,
    excludeTags: spec.scrape.excludeTags,
    ...(spec.scrape.includeTags?.length ? { includeTags: spec.scrape.includeTags } : {}),
    maxAge: spec.scrape.maxAge,
  };
}

export interface PromptSource {
  /** e.g. "PAGE", "CASE STUDY DOCUMENT", "WEBSITE CONTENT". */
  label: string;
  url?: string;
  text: string;
}

export interface PromptContext {
  brand?: string | null;
  brandDescription?: string | null;
  /** Replaces `{max}` in the task. */
  maxItems?: number;
  sources: PromptSource[];
}

/** One line telling the model what each kind of field allows, naming this spec's fields. */
function kindRule(fields: FieldSpec[]): string | null {
  const names = (kind: FieldKind) => fields.filter((f) => f.kind === kind).map((f) => f.name);
  const parts: string[] = [];
  const verbatim = names("verbatim");
  const stated = names("stated");
  const inferred = names("inferred");
  if (verbatim.length) parts.push(`${verbatim.join(", ")}: copied exactly as written`);
  if (stated.length) parts.push(`${stated.join(", ")}: only what the text states`);
  if (inferred.length) parts.push(`${inferred.join(", ")}: your own plain words, from this text only`);
  return parts.length ? `Field rules (${parts.join("; ")}). Omit a field rather than guess.` : null;
}

/**
 * The system and user prompt for a spec. Throws for a spec with no fields:
 * those page types are read for links, not extracted.
 */
export function buildExtractionPrompt(spec: PageExtractionSpec, ctx: PromptContext): { system: string; user: string } {
  if (spec.fields.length === 0) throw new Error(`No extraction fields for page type ${spec.type}`);
  const lines: string[] = [];
  if (ctx.brand !== undefined) lines.push(`BRAND: ${ctx.brand ?? ""}`);
  if (ctx.brandDescription !== undefined) lines.push(`BRAND DESCRIPTION: ${ctx.brandDescription ?? ""}`);
  lines.push(spec.task.replace("{max}", String(ctx.maxItems ?? 20)));
  for (const field of spec.fields) lines.push(`- ${field.name}: ${field.instruction}`);
  const rule = kindRule(spec.fields);
  if (rule) lines.push(rule);
  lines.push(...spec.rules);
  const head = lines.join("\n");
  const blocks = ctx.sources.map((s) => `${s.label}${s.url ? ` (${s.url})` : ""}:\n${s.text}`);
  return { system: spec.system, user: [head, ...blocks].join("\n\n") };
}

/** Kind of a field, for the gate and provenance; undefined for an unknown field. */
export function fieldKind(type: PageType, field: string): FieldKind | undefined {
  return PAGE_EXTRACTION_SPECS[type].fields.find((f) => f.name === field || f.name.split(" and ").includes(field))?.kind;
}
