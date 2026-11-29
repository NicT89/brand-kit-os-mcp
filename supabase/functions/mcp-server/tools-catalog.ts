import { withCardListSchemas } from "./card-list-schema.ts";
import { BRAND_CONTEXT_TASK_TYPE_IDS } from "../_shared/brand-context-task-types.ts";
import { COMPETITOR_SOURCE_VALUES, INTELLIGENCE_NOTE_FORMAT } from "../_shared/competitor-intel.ts";
import {
  deleteAnnotation,
  readOnlyAnnotation,
  writeAnnotation,
  fieldsParam,
  dryRunParam,
  confirmParam,
  WRITE_GOVERNANCE_PREFIX,
  GENERATE_PREFIX,
} from "./constants.ts";
import {
  AGE_RANGE_OPTIONS,
  COMPANY_SIZE_OPTIONS,
  COMPANY_TYPE_OPTIONS,
  EDUCATION_OPTIONS,
  GENDER_OPTIONS,
  INCOME_LEVEL_OPTIONS,
} from "../_shared/persona-vocabulary.ts";
import {
  EXPRESSION_EXAMPLE_CONTEXT_TYPE_VALUES,
  EXPRESSION_EXAMPLE_PLATFORM_VALUES,
} from "./expression-example-options.ts";
import {
  OBJECT_TYPES,
  RELATIONSHIP_TYPES,
  RELATIONSHIPS_BY_TARGET_TYPE,
} from "../_shared/object-associations.ts";
import {
  PRODUCT_MATURITY_STAGE_VALUES,
  PRODUCT_PRICING_MODEL_VALUES,
  OFFERING_TYPE_VALUES,
  ENGAGEMENT_MODEL_VALUES,
  PRODUCT_CATALOG_ROLE_VALUES,
} from "./product-field-options.ts";
import {
  ANTI_SLOP_RULE_TYPE_VALUES,
  ATTACK_ANGLE_CHANNEL_VALUES,
  ATTACK_ANGLE_STATUS_VALUES,
  EVIDENCE_SOURCE_VALUES,
  GTM_ORIGIN_VALUES,
  OBJECTION_CATEGORY_VALUES,
  RULE_OWNER_VALUES,
} from "./tools/gtm-handlers.ts";
import { applyV3ReadSurface } from "./tools-catalog-v3-read.ts";
import { applyV3WriteSurface } from "./tools-catalog-v3-write.ts";
import { BUYING_ROLE_VALUES, VALIDATION_STATUS_VALUES } from "../_shared/persona-evidence-rules.ts";

/**
 * Audience persona fields from the Xurrent feedback decisions B3, B4, B5,
 * shared by create_audience_persona and update_audience_persona.
 */
const PERSONA_EVIDENCE_PROPERTIES = {
  representative_quote: { type: "string", description: "Written stand-in when no customer quote fits; read back labelled. \"\" clears." },
  representative_testimonial_id: { type: ["string", "null"], description: "An approved quote in this kit (get_brand_kit customer_quotes); speaker and source come with it. null clears." },
  objections: { type: "array", items: { type: "string" }, description: "Likely objections; inferred, not quotes. Verbatim ones go to manage_objection add_evidence (call_log, review or email)." },
  objections_verbatim: { type: "array", items: { type: "string" }, description: "Legacy alias of objections." },
  buying_role: { type: ["string", "null"], description: `${BUYING_ROLE_VALUES.join(" | ")}; null clears.` },
  validation_status: { type: "string", enum: [...VALIDATION_STATUS_VALUES], description: "draft (default); partially_validated needs validation_evidence_ref; validated is set by a person in the app." },
  validation_evidence_ref: { type: ["string", "null"], description: "call:<id>, interview:<ref> or evidence:<id>." },
} as const;

/** B5 note on the personal fields that invite invention on a B2B persona. */
const B2B_SOURCED_FIELDS_NOTE =
  "B2B: demographics.age_range, gender, location and personal_background are saved only when claim_provenance cites a source for that path.";


/**
 * Generic object-association edits. Shared by every object type that grows an
 * `associations` parameter; products are the first.
 */
// Columns enrich_product_details also writes. Exposed here so a wrong AI
// value can be corrected by hand and product_url can be set at all.
const productManualFieldProperties = {
  catalog_role: { type: ["string", "null"], enum: [...PRODUCT_CATALOG_ROLE_VALUES, null], description: "Source-stated platform, product, module or add_on; null clears. Distinct from offering_type." },
  parent_product_id: { type: ["string", "null"], description: "Parent offering UUID in this kit; null clears. Cannot reference itself." },
  product_url: { type: "string", description: "Canonical product page, an absolute http(s) URL. Pass \"\" to clear it." },
  maturity_stage: { type: "string", enum: [...PRODUCT_MATURITY_STAGE_VALUES], description: "Product lifecycle stage." },
  pricing_model: { type: "string", enum: [...PRODUCT_PRICING_MODEL_VALUES], description: "How the product is sold. Use quote-based for sales-led pricing with no published price, bundled when only sold as part of a wider platform." },
  use_cases: { type: "array", items: { type: "string" }, description: "Concrete situations this product is bought for. Replaces the stored list; [] clears it." },
  offering_type: { type: "string", enum: [...OFFERING_TYPE_VALUES], description: "Whether this entry is a product or a service. Defaults to product. The database marks the other kind's fields as not applicable (listed in inapplicable_fields on read): services drop cost and maturity_stage, products drop the four service fields below." },
  deliverables: { type: ["array", "null"], items: { type: "string" }, description: "Service handoff items, not buyer outcomes. Replaces the list; null clears." },
  engagement_model: { type: "string", enum: [...ENGAGEMENT_MODEL_VALUES], description: "Service only. How the service is engaged." },
  duration_sla: { type: "string", description: "Service only. Typical duration or SLA, e.g. '6-week engagement' or '24h response'." },
  pricing_structure: { type: "string", description: "Service only. How the service is priced, e.g. 'Monthly retainer from $5k'." },
};

const ASSOCIATION_TARGET_TYPES = OBJECT_TYPES.filter((t) => RELATIONSHIPS_BY_TARGET_TYPE[t].length > 0);

const ASSOCIATION_ENTRY_SCHEMA = {
  type: "object",
  properties: {
    target_type: {
      type: "string",
      enum: [...ASSOCIATION_TARGET_TYPES],
      description: "What kind of object to link to. 'competitor_product' resolves to a row in this brand kit's tracked competitors.",
    },
    target_id: { type: "string", description: "UUID of the target object. It MUST belong to the same brand kit as the product, or the call is rejected with a validation_error." },
    relationship_type: {
      type: "string",
      enum: [...RELATIONSHIP_TYPES],
      description: `Optional. Defaults per target_type: ${ASSOCIATION_TARGET_TYPES.map((t) => `${t} → ${RELATIONSHIPS_BY_TARGET_TYPE[t][0]}`).join(", ")}. A mismatched pairing is rejected.`,
    },
  },
  required: ["target_type", "target_id"],
} as const;

/**
 * Customer-only columns the handler accepts (pickCompanyProfileFields, kept by
 * CUSTOMER_ONLY_FIELDS) plus the headcount range. Missing from both customer
 * schemas until 3.0.0-alpha.10, so the 3.0 router, which derives its argument
 * check from these schemas, rejected them ([4.1]).
 */
const CUSTOMER_EVIDENCE_PROPS = {
  hq_country: { type: "string", description: "HQ country, as the customer's own site or case study states it." },
  hq_state: { type: "string", description: "State or province, never a city; needs hq_country." },
  why_they_buy: { type: "string", description: "One sentence: the problem or outcome, from the customer's own story; unset if not stated." },
  proof_quote: { type: "string", description: "Short proof line; attributed quotes go in manage_customer_quote." },
  proof_source_url: { type: "string", description: "Page evidencing this customer." },
  peer_companies: { type: "array", items: { type: "string" }, description: "Companies named alongside it on its own site." },
  employee_min: { type: "integer", description: "Smallest stated headcount." },
  employee_max: { type: "integer", description: "Largest stated headcount (>= employee_min)." },
} as const;

const ASSOCIATIONS_SCHEMA = {
  type: "object",
  description:
    "Links to other objects in the SAME kit, as add/remove diffs against the current set (never a full replace, so concurrent edits survive). " +
    "Re-adding an existing link is a validation_error; a remove matching nothing is reported, not an error. " +
    "Current set: the `associations` array on get_brand_kit_products.",
  properties: {
    add: { type: "array", items: ASSOCIATION_ENTRY_SCHEMA, description: "Links to create." },
    remove: { type: "array", items: ASSOCIATION_ENTRY_SCHEMA, description: "Links to delete. relationship_type is optional and defaults as above." },
  },
} as const;

const SELECTION_RULE =
  "Each array entry is exactly ONE option, never a comma-joined list such as 'Food & Beverage, Supplements'. Live options: list_persona_field_options.";

/** Persona demographics with the same controlled vocabularies the UI dropdowns use. */
const DEMOGRAPHICS_SCHEMA = {
  type: "object",
  description: `Demographics. ${SELECTION_RULE} Attainment/bracket fields are closed lists; other values are rejected with suggestions. ${B2B_SOURCED_FIELDS_NOTE}`,
  properties: {
    age_range: { type: "array", items: { type: "string", enum: AGE_RANGE_OPTIONS }, description: "Age brackets the persona spans. A numeric range like '28-42' is expanded into the brackets it overlaps." },
    gender: { type: "string", enum: GENDER_OPTIONS, description: "Single gender-skew value." },
    location: { type: "string", description: "Free text, e.g. 'Urban, US'." },
    income_level: { type: "array", items: { type: "string", enum: INCOME_LEVEL_OPTIONS }, description: "B2C only. Household-income brackets — not prose like 'middle to upper-middle'." },
    education: { type: "array", items: { type: "string", examples: EDUCATION_OPTIONS }, description: "One degree per entry: a listed level, optionally with \"in <discipline>\" (\"Master's Degree in Food Science\")." },
  },
} as const;

/** Persona professional context; `industry` is the one open (library-backed) vocabulary. */
const PROFESSIONAL_CONTEXT_SCHEMA = {
  type: "object",
  description: `Professional context (B2B personas). ${SELECTION_RULE}`,
  properties: {
    job_title: { type: "string" },
    industry: { type: "array", items: { type: "string" }, description: "Open vocabulary from the shared industry library (built-ins and saved values: list_persona_field_options). New industries are allowed and saved for reuse; reuse an existing value before adding a near-duplicate. One industry per entry." },
    company_size: { type: "array", items: { type: "string", enum: COMPANY_SIZE_OPTIONS }, description: "Employee-count brackets. Prose like 'small to large CPG brands' is rejected; '50-500' is expanded into the brackets it overlaps." },
    company_type: { type: "array", items: { type: "string", examples: COMPANY_TYPE_OPTIONS }, description: "Maturity or structure only, one per entry. Open: the examples are suggestions, any short label is accepted. Sectors go in industry." },
    daily_responsibilities: { type: "string" },
  },
} as const;

/** Decision C2 (2026-11-03): who named the competitor, and which of our products it meets. */
const COMPETITOR_SOURCE_DESCRIPTION =
  "brand_named (default), analyst, or ai_suggested (proposed by discovery or an assistant).";
const COMPETES_WITH_DESCRIPTION = "Ids of this kit's products this competitor goes up against. Replaces the list.";
const INTELLIGENCE_NOTES_DESCRIPTION = `Dated intelligence with no column. ${INTELLIGENCE_NOTE_FORMAT} Keep existing lines.`;

/**
 * Competitor write fields, shared by `create_brand_kit_competitor` and its
 * read-only sibling `preview_brand_kit_competitor_create`. Kept in one place
 * so the preview cannot accept a narrower payload than the tool it previews.
 */
const competitorWriteProperties = {
        target_icp: { type: "object", description: "Who the competitor sells to." },
        ownership_status: { type: "string", enum: ["private", "public", "subsidiary", "private_equity_owned", "nonprofit", "unknown"] },
        funding_status: { type: "string" },
        market_position: { type: "string", enum: ["market_leader", "strong_challenger", "niche_specialist", "budget_alternative", "emerging", "unknown"] },
        target_market_overlap: { type: "string", enum: ["high", "medium", "low", "unknown"] },
        last_verified_at: { type: "string", description: "ISO date the facts were last checked. Set automatically when sources are sent." },
        pricing_summary: { type: "string", description: "Short summary of the competitor's pricing." },
        customer_count_claim: { type: "string", description: "Customer count as the competitor states it, e.g. \"10,000+ teams\"." },
        competitor_source: { type: "string", enum: [...COMPETITOR_SOURCE_VALUES], description: COMPETITOR_SOURCE_DESCRIPTION },
        competes_with_product_ids: { type: "array", items: { type: "string" }, description: COMPETES_WITH_DESCRIPTION },
        sources: { type: "array", description: "Where these facts came from.", items: { type: "object", properties: { url: { type: "string" }, retrieved_at: { type: "string" } }, required: ["url"] } },
        brand_kit_id: { type: "string", description: "The UUID of the brand kit." },
        name: { type: "string", description: "Competitor name." },
        url: { type: "string", description: "Competitor website URL." },
        logo_url: { type: "string", description: "Competitor logo image URL." },
        short_description: { type: "string", description: "Concise competitor summary, 150–300 characters. Shown in competitor list cards." },
        long_description: { type: "string", description: "Detailed competitor analysis, 1,000–4,000 characters. Shown in the competitor detail view." },
        intelligence_notes: { type: "string", description: INTELLIGENCE_NOTES_DESCRIPTION },

        description: { type: "string", description: "DEPRECATED alias for short_description. Prefer short_description." },
        tagline: { type: "string", description: "Competitor tagline." },
        value_propositions: { type: "array", items: { type: "string" }, description: "Competitor value propositions." },
        brand_personality: { type: "object", description: "Competitor brand personality analysis." },
        brand_colors: { type: "array", items: { type: "string" }, description: "Competitor brand colors (hex values)." },
        fonts: { type: "array", items: { type: "string" }, description: "Competitor fonts." },
        color_scheme: { type: "string", description: "Overall color scheme, e.g. 'light' or 'dark'." },
        design_framework: { type: "string", description: "Detected design system or framework (e.g. 'Tailwind', 'Material', 'custom')." },
        social_profiles: {
          type: "array",
          description: "Competitor social profiles linked from the live site.",
          items: {
            type: "object",
            properties: {
              platform: { type: "string", description: "Social platform name, e.g. 'linkedin', 'twitter', 'instagram'." },
              url: { type: "string", description: "Full URL of the social profile." },
            },
            required: ["platform", "url"],
          },
        },
        typography: {
          type: "object",
          description: "Typography usage observed on the competitor's site.",
          properties: {
            heading: { type: "string", description: "Heading typeface and sizing notes." },
            body: { type: "string", description: "Body typeface and sizing notes." },
          },
        },
        button_styles: {
          type: "object",
          description: "CTA button appearance observed on the competitor's site.",
          properties: {
            background_color: { type: "string", description: "Button background color (hex or token)." },
            text_color: { type: "string", description: "Button text color (hex or token)." },
            border_radius: { type: "string", description: "Button corner radius (e.g. '8px', 'full')." },
            font_weight: { type: "string", description: "Button font weight (e.g. '500', 'bold')." },
          },
        },
        spacing: {
          type: "object",
          description: "Layout spacing conventions observed on the competitor's site.",
          properties: {
            base_unit: { type: "string", description: "Base spacing unit (e.g. '4px', '8px')." },
            padding: { type: "string", description: "Typical container padding." },
            margin: { type: "string", description: "Typical section margin." },
          },
        },
        color_roles: { type: "object", description: "Semantic color roles (primary, secondary, accent, surface, border, text_primary, text_muted, success, error)." },
        font_scale: { type: "object", description: "Font size scale (xs, sm, base, lg, xl, display) in px." },
        line_heights: { type: "object", description: "Line height scale (heading, body)." },
        letter_spacing: { type: "object", description: "Letter spacing scale (heading, body)." },
        shadow_scale: { type: "object", description: "Box shadow scale (sm, md, lg)." },
        border_radius_scale: { type: "object", description: "Border radius scale (sm, md, lg, full)." },
        input_styles: { type: "object", description: "Input field styles (border_color, border_radius, focus_color, background)." },
        card_styles: { type: "object", description: "Card styles (background, border_radius, shadow, border)." },
        nav_styles: { type: "object", description: "Navigation styles (background, link_color, hover_color, sticky)." },
        max_container_width: { type: "string", description: "Max content container width (e.g. '1200px')." },
        breakpoints: { type: "object", description: "Responsive breakpoints (mobile, tablet, desktop)." },
        dark_mode_support: { type: "boolean", description: "Whether the site offers dark mode." },
        gradient_usage: { type: "string", description: "Plain-language note on gradient usage observed on the site." },
        animation_style: { type: "string", description: "Observed animation style: 'minimal' | 'smooth' | 'aggressive' | 'none'." },
} as const;

// ---- Objections, anti-slop rules and attack angles ----
const gtmKit = { type: "string", description: "The UUID of the brand kit." };
const gtmOrigin = { type: "string", enum: [...GTM_ORIGIN_VALUES], description: "Where this came from. Defaults to ai_generated for assistant writes." };
const gtmAsOf = { type: "string", description: "Date the information was true, YYYY-MM-DD." };
const gtmWriteSuffix = " Requires the 'brand_kit:write' scope or the matching section scope.";
// GTM tables whose writes follow the kit's validation mode (gtm-handlers.ts):
// objection, objection_link, objection_evidence, anti_slop_rule, attack_angle.
// What happens when such a write is routed to review is explained once in the
// server instructions (instructions.ts), not appended to each description.

const objectionFields = {
  objection_text: { type: "string", description: "The objection in the buyer's words, e.g. 'We already use a spreadsheet for this.'" },
  category: { type: "string", enum: [...OBJECTION_CATEGORY_VALUES] },
  response: { type: "string", description: "How the brand answers it." },
  landmine_question: { type: "string", description: "A question to ask early that defuses it." },
  proof_points: { type: "array", items: {}, description: "Proof supporting the response (strings or objects)." },
  library_id: { type: "string", description: "Optional objection_library id this was started from." },
  product_id: { type: "string", description: "Optional product the objection is about." },
  origin: gtmOrigin, source_detail: { type: "string" }, as_of_date: gtmAsOf,
};
const ruleFields = {
  rule_type: { type: "string", enum: [...ANTI_SLOP_RULE_TYPE_VALUES] },
  value: { type: "string", description: "The term, phrase or rule text." },
  replacement: { type: "string", description: "What to use instead." },
  reason: { type: "string" },
  severity: { type: "string", enum: ["hard", "soft"], description: "hard = never break; soft = default." },
  limit_count: { type: "number", description: "Max uses per piece (e.g. 0 em dashes)." },
  every_n_paragraphs: { type: "number", description: "Scope for limit_count, per N paragraphs." },
  platforms: { type: "array", items: { type: "string" }, description: "Limit the rule to these platforms; empty = all." },
  owner: { type: "string", enum: [...RULE_OWNER_VALUES], description: "operator: a house rule when set on your house rules kit." },
  origin: gtmOrigin, source_detail: { type: "string" }, as_of_date: gtmAsOf,
};
const angleFields = {
  persona_id: { type: "string", description: "Target audience persona id (from get_brand_kit_audience)." },
  pain: { type: "string" },
  opener_angle: { type: "string", description: "The opening line or hook." },
  channel: { type: "string", enum: [...ATTACK_ANGLE_CHANNEL_VALUES] },
  status: { type: "string", enum: [...ATTACK_ANGLE_STATUS_VALUES] },
  evidence: { type: "string", description: "Results so far, e.g. reply rate." },
  copy_frame_notes: { type: "string" },
  kill_or_win_date: gtmAsOf,
  origin: gtmOrigin, source_detail: { type: "string" }, as_of_date: gtmAsOf,
};

interface GtmWriteSpec {
  name: string;
  title: string;
  description: string;
  properties: Record<string, unknown>;
  required: string[];
}

function gtmWrite({ name, title, description, properties, required }: GtmWriteSpec) {
  return {
    name,
    title,
    description: WRITE_GOVERNANCE_PREFIX + description + gtmWriteSuffix,
    inputSchema: { type: "object", properties: { brand_kit_id: gtmKit, ...properties, ...dryRunParam, ...confirmParam }, required: ["brand_kit_id", ...required] },
    // Hard deletes are irreversible, so clients should treat them that way.
    annotations: name.startsWith("delete_") ? deleteAnnotation : writeAnnotation,
  };
}

// record_type for archive_records, restore_archived_records and set_record_flags.
// Must match FLAGGABLE in record-flags.ts (contract.test.ts asserts it).
const RECORD_TYPE_ENUM = [
  "customer", "company_icp", "audience_persona", "ai_persona", "product", "competitor",
  "expression_example", "logo_asset", "knowledge_file", "objection", "anti_slop_rule",
  "attack_angle", "partner",
];
const RECORD_TYPE_DESCRIPTION =
  "Kind of record the ids are (customer and company_icp are both company profiles: pass the kind each was created as). " +
  "Scope: brand_kit:write, or the record's section: audience (customer, company_icp, audience_persona, objection, attack_angle, partner), " +
  "personas (ai_persona), products, competitors, expression (expression_example), visuals (logo_asset), governance (anti_slop_rule). " +
  "knowledge_file needs knowledge_files:write.";

/** The 2.x catalog. tools/list serves `tools`, which applies the 3.0 read surface on top. */
export const legacyTools = [

  {
    name: "get_agent_briefing",
    title: "Get Agent Briefing (Session Bootstrap)",
    description: "Canonical session-bootstrap tool. Call this FIRST in every new MCP session. TOOL ORDER: if you do not already have a brand_kit_id, call list_brand_kits first (or call this tool with no arguments, which returns the same list) — brand_kit_id is OPTIONAL here, never guess one. Without brand_kit_id: returns the list of brand kits the user can access plus the canonical section→tools map. With brand_kit_id: returns brand kit metadata, per-section health (last_updated_at, fields_filled/empty, flagged_gaps), the section→tools map, and a ranked recommended_next_steps list in dependency order (scrape → real customers/competitors → enrich firmographics → ICPs → cross-check personas against customer decision-makers → governance). Replaces the fragmented list_brand_kits → list_brand_kit_tools → get_brand_kit_completeness sequence with one call.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: {
          type: "string",
          description: "Optional. Omit for a list of accessible brand kits; pass to receive a full per-section briefing for that kit.",
        },
      },
      required: [],
    },
    annotations: readOnlyAnnotation,
  },
  {
    name: "get_write_history",
    title: "Get Write History",
    description: "Also known as: write history, audit trail, change log, who changed what, recent writes, get_write_history. Returns the recent MCP write audit trail for a brand kit, sourced from mcp_request_logs. Each entry includes tool, operation, section, resource_id, updated_by, changed/added/removed columns, status, error_code, and timestamp. Filter with `section` and cap with `limit` (default 25, max 100). Dry runs are excluded unless `include_dry_runs: true`. Retention is 30 days.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "Brand kit UUID." },
        section: { type: "string", description: "Optional section filter (core, expression, governance, personality, seo, products, audience, personas, competitors, logos, knowledge_files, expression_examples, root)." },
        limit: { type: "number", description: "Max rows to return. Default 25, max 100." },
        include_dry_runs: { type: "boolean", description: "Include dry-run preview rows. Default false." },
      },
      required: ["brand_kit_id"],
    },
    annotations: readOnlyAnnotation,
  },
  {
    name: "batch_upsert",
    title: "Batch Upsert (All-or-Nothing)",
    description: "Apply multiple section upserts against one brand kit with all-or-nothing SEMANTICS: ops are written SEQUENTIALLY, one statement per section — this is NOT a single database transaction. Atomicity is simulated: if an op fails, every already-applied op is reverted to its pre-batch snapshot. Consequence for version numbers: each section written bumps the kit version, so a 4-section batch bumps the version up to 4 times; batching reduces tool calls, not version bumps. Use get_write_history for the granular per-write audit log. Returns a `session_id` stamped on every audit row for traceability. Allowed tools per op: upsert_brand_kit_core, upsert_brand_kit_expression, upsert_brand_kit_personality, upsert_brand_kit_governance, upsert_brand_kit_seo, set_platform_specific_rules. Max 12 ops per batch. Pass `dry_run: true` to preview without writing.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "Brand kit UUID. Applies to every op." },
        operations: {
          type: "array",
          minItems: 1,
          maxItems: 12,
          items: {
            type: "object",
            properties: {
              tool: { type: "string", description: "One of: upsert_brand_kit_core, upsert_brand_kit_expression, upsert_brand_kit_personality, upsert_brand_kit_governance, upsert_brand_kit_seo, set_platform_specific_rules." },
              args: { type: "object", description: "Args object passed to that tool. `brand_kit_id` is auto-injected from the batch." },
            },
            required: ["tool", "args"],
          },
        },
        dry_run: { type: "boolean", description: "If true, every op runs as a preview and nothing is persisted." },
      },
      required: ["brand_kit_id", "operations"],
    },
    annotations: writeAnnotation,
  },
  {
    name: "list_brand_kits",
    title: "List Brand Kits",
    description: "List all brand kits the user has access to (owned and shared). Each entry includes id, kit metadata, membership_role (owner | admin | editor | viewer), can_read (always true when present), and can_write_brand_kit / can_write_knowledge_files derived from the token's scopes and membership (only owners and admin members may write via MCP). Call this first to discover kits and permissions.",
    inputSchema: { type: "object", properties: {}, required: [] },
    annotations: readOnlyAnnotation,
  },
  {
    name: "list_brand_kit_tools",
    title: "List Brand Kit Tools by Section",
    description: "Return the canonical mapping from brand-kit section to the tools that read, preview, and write that section. Use this to discover all tools for a given section in one call instead of running multiple tool_search queries. Optional `section` filter restricts the result to one of: core, personality, expression, governance, products, audience, personas, competitors, seo, expression_examples, logos, knowledge_files, root, visuals, social_profiles, archetypes, platforms.",
    inputSchema: {
      type: "object",
      properties: {
        section: {
          type: "string",
          enum: ["core", "personality", "expression", "governance", "products", "audience", "personas", "competitors", "seo", "expression_examples", "logos", "knowledge_files", "root", "visuals", "social_profiles", "archetypes", "platforms"],
          description: "Optional section to scope the result. Omit to return all sections.",
        },
      },
      required: [],
    },
    annotations: readOnlyAnnotation,
  },
  {
    name: "get_brand_kit",
    title: "Get Brand Kit",
    description: "Also known as: get_brand_kit, full brand kit, whole kit, everything, raw record (includes raw_scrape_path). Get the complete brand kit with ALL sections (core, personality, expression, governance, products, audience, personas, competitors, social profiles, logo assets). Returns a large payload. For most tasks, prefer get_brand_kit_summary first, then load specific sections as needed to conserve context window. Pass `include` to inline optional sections (seo, expression_examples, knowledge_files) that are omitted by default.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit" },
        include: {
          type: "array",
          items: { type: "string", enum: ["seo", "expression_examples", "knowledge_files"] },
          description: "Optional list of extra sections to inline in the response. Default: none.",
        },
      },
      required: ["brand_kit_id"]
    },

    annotations: readOnlyAnnotation,
  },
  {
    name: "get_brand_kit_summary",
    title: "Get Brand Kit Summary",
    description: "Get a compact overview (~500 tokens) of a brand kit: name, tagline, mission, vision, top personality traits, top values, tone dimensions, key constraints, products, and primary audiences. Start here for any brand-related task, then layer additional section tools only when the task requires deeper data.",
    inputSchema: {
      type: "object",
      properties: { brand_kit_id: { type: "string", description: "The UUID of the brand kit" } },
      required: ["brand_kit_id"]
    },
    annotations: readOnlyAnnotation,
  },
  {
    name: "get_brand_kit_completeness",
    title: "Get Brand Kit Completeness Report",
    description: "THE canonical full audit of a brand kit — every section in the schema is covered, including customers and company_icps. Returns THREE distinct numbers plus a `metrics_explained` block: `field_presence_pct` (presence only — does the section hold any value at all), `quality_score` (quality-weighted — minimum lengths, minimum counts, library-linked archetypes, product descriptions, competitor long_descriptions), and `completeness_score` (DEPRECATED alias of field_presence_pct). `flagged_gaps[]` lists checks that fail quality. `data_integrity_issues` reports live corruption a presence check cannot see: personas marked primary with no content, corrupted company_size values, and customer decision-maker roles with no matching audience persona. Use this before proposing fills or writing to any section. `audit_brand_kit` is an alias of this tool.",
    inputSchema: {
      type: "object",
      properties: { brand_kit_id: { type: "string", description: "The UUID of the brand kit" } },
      required: ["brand_kit_id"]
    },
    annotations: readOnlyAnnotation,
  },
  {
    name: "audit_brand_kit",
    title: "Audit Brand Kit (Full Coverage)",
    description: "Also known as: audit_brand_kit, audit brand kit, full audit, brand kit audit, gap analysis, completeness audit, quality audit. Alias of get_brand_kit_completeness, named for the job it does: list every empty, thin, or invalid field across every section of the kit, with no sections out of scope. Use this when you want a single trustworthy audit rather than a per-section check.",
    inputSchema: {
      type: "object",
      properties: { brand_kit_id: { type: "string", description: "The UUID of the brand kit" } },
      required: ["brand_kit_id"]
    },
    annotations: readOnlyAnnotation,
  },
  {
    name: "get_recommended_next_step",
    title: "Get Recommended Next Step",
    description: "Read the full audit and return the ONE next action to take, in dependency order: scrape → extract → analyze → build. Enforces sequencing — it will not recommend inferring ICPs or personas before the website scrape, products and real customers exist, because those stages are the evidence the later ones interpret. Returns `next_step` ({ stage, action, tool, why, closes_gap }), the next few `remaining_steps`, `remaining_count` and `data_integrity_issues`. Call this at the start of a working session (after list_brand_kits) instead of guessing which section to fill. Synonyms: what next, next action, where should I start, sequencing, priority.",
    inputSchema: {
      type: "object",
      properties: { brand_kit_id: { type: "string", description: "The UUID of the brand kit (from list_brand_kits)." } },
      required: ["brand_kit_id"]
    },
    annotations: readOnlyAnnotation,
  },


  {
    name: "get_brand_context_for_agent",
    title: "Get Brand Context for Agent",
    description: "Assemble a task-specific brand context bundle from a brand kit. Bundle task_types return a pre-assembled `bundle` object in ONE call: content_generation (writing — expression+governance+examples+audience+personality+knowledge), visual (colors+typography+logos+moods), audience (personas+target_audience+personality), competitive (products+competitors+positioning+core), governance (governance+compliance library+writing constraints), health (completeness snapshot of every section). Legacy task_types (content_creation, voice_check, campaign_planning, product_messaging, persona_embodiment, competitive_analysis) return a compact markdown context string only.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit" },
        task_type: {
          type: "string",
          // From the task-type registry (_shared/brand-context-task-types.ts).
          enum: [...BRAND_CONTEXT_TASK_TYPE_IDS],
          description: "Task the context will support. Prefer a bundle task (content_generation, visual, audience, competitive, governance, health) — those return `bundle` with pre-assembled data."
        },
        platform: {
          type: "string",
          description: "Target platform for content_generation / governance (e.g. 'reddit', 'linkedin', 'blog', 'email', 'ads', 'instagram', 'twitter', 'youtube', 'ghost'). Filters governance rules, expression examples, verbal-style slots, and the knowledge-file index. Free-string — unknown platforms are accepted and matched case-insensitively."
        },
        persona_name: {
          type: "string",
          description: "For persona_embodiment tasks: the name of the AI persona to embody. Optional for other task types."
        },
        include_knowledge_index: {
          type: "boolean",
          description: "For bundle tasks. Default true. Set false to skip the knowledge-file metadata index."
        }
      },
      required: ["brand_kit_id", "task_type"]
    },
    annotations: readOnlyAnnotation,
  },
  {
    name: "get_persona_system_prompt",
    title: "Get Persona System Prompt",
    description: "Returns a formatted system prompt string for a specific AI persona stored in the brand kit. Use this when you need to embody a persona for content creation, customer support, or any agent task. The returned system_prompt is ready to prepend to your context. More reliable than reading raw persona JSON.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit" },
        persona_name: {
          type: "string",
          description: "Name or partial name of the persona to retrieve. If multiple match, the first active result is returned."
        }
      },
      required: ["brand_kit_id", "persona_name"]
    },
    annotations: readOnlyAnnotation,
  },
  {name:"get_brand_kit_partners",description:"Read brand partners and integrations, separate from Brand Kit OS connector settings.",inputSchema:{type:"object",properties:{brand_kit_id:{type:"string"}},required:["brand_kit_id"]}},
  {name:"create_brand_kit_partner",description:"Preview or explicitly confirm create of a brand partner. Links to products and company ICPs use association add/remove diffs.",inputSchema:{type:"object",properties:{brand_kit_id:{type:"string"},dry_run:{type:"boolean"},confirm:{type:"boolean"},confirm_token:{type:"string"},name: {type:"string"}, partner_type:{type:"string",enum:["carrier","agency","logistics_provider","platform_integration","technology_partner","reseller","other"]}, description:{type:"string"},website_url:{type:"string"},logo_url:{type:"string"},relationship_status:{type:"string",enum:["active","pilot","past"]},evidence_sources:{type:"array",items:{type:"string"}},source:{type:"string",enum:["manual","extracted","ai_generated"]},associations:ASSOCIATIONS_SCHEMA},required:["brand_kit_id","name","partner_type"]}},
  {name:"update_brand_kit_partner",description:"Preview or explicitly confirm update of a brand partner. Links to products and company ICPs use association add/remove diffs.",inputSchema:{type:"object",properties:{brand_kit_id:{type:"string"},dry_run:{type:"boolean"},confirm:{type:"boolean"},confirm_token:{type:"string"},partner_id:{type:"string"},name: {type:"string"}, partner_type:{type:"string",enum:["carrier","agency","logistics_provider","platform_integration","technology_partner","reseller","other"]}, description:{type:"string"},website_url:{type:"string"},logo_url:{type:"string"},relationship_status:{type:"string",enum:["active","pilot","past"]},evidence_sources:{type:"array",items:{type:"string"}},source:{type:"string",enum:["manual","extracted","ai_generated"]},associations:ASSOCIATIONS_SCHEMA},required:["brand_kit_id","partner_id"]}},
  {name:"delete_brand_kit_partner",annotations:{readOnlyHint:false,destructiveHint:true,idempotentHint:true,openWorldHint:false},description:"Preview or explicitly confirm delete of a brand partner. Links to products and company ICPs use association add/remove diffs.",inputSchema:{type:"object",properties:{brand_kit_id:{type:"string"},dry_run:{type:"boolean"},confirm:{type:"boolean"},confirm_token:{type:"string"},partner_id:{type:"string"}},required:["brand_kit_id","partner_id"]}},
  {
    name: "get_brand_kit_core",
    title: "Get Brand Core Identity",
    description: "Get core identity: mission, vision, brand story, brand promises, taglines, storytelling elements (origin story, milestones, themes, metaphors, hero narrative, transformation arc), and industry_classification ({ primary, secondary? }). Use when creating brand introductions, about pages, elevator pitches, or content that needs the brand's narrative foundation.",
    inputSchema: {
      type: "object",
      properties: { brand_kit_id: { type: "string", description: "The UUID of the brand kit" }, ...fieldsParam },
      required: ["brand_kit_id"]
    },
    annotations: readOnlyAnnotation,
  },
  {
    name: "get_brand_kit_personality",
    title: "Get Brand Personality",
    description: "Get personality traits (with strength ratings), brand values, guiding principles, and brand moods. Use alongside get_brand_kit_expression when creating content that must reflect the brand's character. Essential for brand voice enforcement.",
    inputSchema: {
      type: "object",
      properties: { brand_kit_id: { type: "string", description: "The UUID of the brand kit" }, ...fieldsParam },
      required: ["brand_kit_id"]
    },
    annotations: readOnlyAnnotation,
  },
  {
    name: "get_brand_kit_expression",
    title: "Get Brand Expression",
    description: "Get tone of voice, tone dimensions (each returned with its scale poles and qualitative reading), voice archetypes, verbal style, visual style, preferred terminology, and content categories. This is the global voice; per-platform overrides come from get_platform_expression.",
    inputSchema: {
      type: "object",
      properties: { brand_kit_id: { type: "string", description: "The UUID of the brand kit" }, ...fieldsParam },
      required: ["brand_kit_id"]
    },
    annotations: readOnlyAnnotation,
  },
  {
    name: "get_platform_expression",
    title: "Get Platform Expression",
    description: "Get the brand's expression for one platform, with that platform's overrides already merged over the global voice. Also reports which fields were overridden and their base values. Overrides are configured per social profile in the app.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit" },
        platform: { type: "string", description: "Platform slug, e.g. linkedin, instagram, facebook, tiktok, youtube, reddit." },
      },
      required: ["brand_kit_id", "platform"]
    },
    annotations: readOnlyAnnotation,
  },
  {
    name: "list_platform_expressions",
    title: "List Platform Expressions",
    description: "Lists which platforms have expression overrides configured for a brand kit and which fields each one touches.",
    inputSchema: {
      type: "object",
      properties: { brand_kit_id: { type: "string", description: "The UUID of the brand kit" } },
      required: ["brand_kit_id"]
    },
    annotations: readOnlyAnnotation,
  },

  {
    name: "get_brand_kit_products",
    title: "Get Brand Products",
    description: "Get products and services with names, descriptions, types, USPs, key benefits, competitive differentiation, and pricing. Use when creating product-focused content, sales copy, feature announcements, or when the user mentions specific offerings. BREAKING CHANGE in server v2.0.0: the flat `target_company_icp_id` and `target_persona_ids` fields are GONE. Targeting now comes back as an `associations` array per product — [{ target_type, target_id, relationship_type }] — covering personas, company ICPs and competitor products. Edit it with update_brand_kit_product's `associations` parameter.",
    inputSchema: {
      type: "object",
      properties: { brand_kit_id: { type: "string", description: "The UUID of the brand kit" }, ...fieldsParam },
      required: ["brand_kit_id"]
    },
    annotations: readOnlyAnnotation,
  },
  {
    name: "get_brand_kit_audience",
    title: "Get Target Audience",
    description: "Get target audience personas with demographics, goals, motivations, pain points, preferred channels, buying behavior, expertise level, and psychographics. Use when creating audience-targeted content or campaign planning. Combine with get_brand_kit_expression for tone-matched, persona-aware messaging.",
    inputSchema: {
      type: "object",
      properties: { brand_kit_id: { type: "string", description: "The UUID of the brand kit" }, ...fieldsParam },
      required: ["brand_kit_id"]
    },
    annotations: readOnlyAnnotation,
  },
  {
    name: "get_brand_kit_governance",
    title: "Get Brand Governance",
    description: "Get behavioral constraints, negative directory (blacklisted words/phrases), writing constraints (sentence length, readability, active voice), compliance rules, disclosure policies, and usage guidelines. ALWAYS load this alongside get_brand_kit_expression for any content creation to ensure outputs respect brand guardrails and legal requirements.",
    inputSchema: {
      type: "object",
      properties: { brand_kit_id: { type: "string", description: "The UUID of the brand kit" }, ...fieldsParam },
      required: ["brand_kit_id"]
    },
    annotations: readOnlyAnnotation,
  },
  {
    name: "get_brand_kit_personas",
    title: "Get AI Personas",
    description: "Get AI persona configurations with role definitions, personality descriptions, tone overrides, behavioral rules, and negative guardrails. Use when the user wants to adopt a specific brand persona (e.g., customer support bot, social media manager, content creator) for their interaction.",
    inputSchema: {
      type: "object",
      properties: { brand_kit_id: { type: "string", description: "The UUID of the brand kit" }, ...fieldsParam },
      required: ["brand_kit_id"]
    },
    annotations: readOnlyAnnotation,
  },
  {
    name: "list_brand_kit_personas",
    title: "List AI Personas (slim)",
    description: "Lightweight index of AI personas in a brand kit. Returns one row per persona with persona_id, name, fields_filled[], fields_empty[], completeness_pct, and updated_at — without loading full persona content. Use this to decide which personas need work before pulling full records via get_brand_kit_personas.",
    inputSchema: {
      type: "object",
      properties: { brand_kit_id: { type: "string", description: "The UUID of the brand kit" } },
      required: ["brand_kit_id"],
    },
    annotations: readOnlyAnnotation,
  },
  {
    name: "get_brand_kit_competitors",
    title: "Get Competitors",
    description: "Get competitor analysis: names, URLs, descriptions, taglines, value propositions, brand personality, colors, fonts, and design frameworks. Use for competitive positioning analysis, differentiation messaging, or providing market context in strategic content.",
    inputSchema: {
      type: "object",
      properties: { brand_kit_id: { type: "string", description: "The UUID of the brand kit" }, ...fieldsParam },
      required: ["brand_kit_id"]
    },
    annotations: readOnlyAnnotation,
  },
  {
    name: "get_brand_kit_social_profiles",
    title: "Get Social Profiles",
    description: "Get linked social media profiles (LinkedIn, Instagram, Facebook, TikTok, YouTube, Reddit) with bios, headlines, follower counts, and account metadata. Use when creating platform-specific content or analyzing the brand's social presence.",
    inputSchema: {
      type: "object",
      properties: { brand_kit_id: { type: "string", description: "The UUID of the brand kit" } },
      required: ["brand_kit_id"]
    },
    annotations: readOnlyAnnotation,
  },
  {
    name: "get_brand_kit_logo_assets",
    title: "Get Logo Assets (Deprecated)",
    description: "DEPRECATED — prefer list_logo_assets + get_logo_asset for the metadata-first pattern. Get logo and visual asset metadata including URLs, dimensions, file types, usage guidelines, and default variants. Use when the user needs asset references, visual identity information, or logo specifications.",
    inputSchema: {
      type: "object",
      properties: { brand_kit_id: { type: "string", description: "The UUID of the brand kit" } },
      required: ["brand_kit_id"]
    },
    annotations: readOnlyAnnotation,
  },
  {
    name: "list_logo_assets",
    title: "List Logo Assets",
    description: "Returns metadata for all logo and visual assets in a brand kit: label, usage guidelines, file type, dimensions, and long description. Does NOT return URLs. Read this first to identify which asset is relevant to your task, then call get_logo_asset to retrieve the URL and full details for a specific asset.",
    inputSchema: {
      type: "object",
      properties: { brand_kit_id: { type: "string", description: "The UUID of the brand kit" } },
      required: ["brand_kit_id"]
    },
    annotations: readOnlyAnnotation,
  },
  {
    name: "get_logo_asset",
    title: "Get Logo Asset",
    description: "Retrieve the URL and full metadata for a specific logo asset by its ID. Call list_logo_assets first to identify the correct asset ID based on usage guidelines and description. Returns the asset URL which can be passed to image generation tools as a reference image.",
    inputSchema: {
      type: "object",
      properties: {
        asset_id: { type: "string", description: "UUID of the logo asset from list_logo_assets" }
      },
      required: ["asset_id"]
    },
    annotations: readOnlyAnnotation,
  },
  {
    name: "list_knowledge_files",
    title: "List Knowledge Files",
    description: "List knowledge files attached to a brand kit. Returns metadata only — title, description, relevance_hint, tags, platform_context, and category. Use relevance_hint to decide whether fetching the body is necessary; call get_knowledge_file only when the file is relevant. For content tasks prefer calling get_brand_context_for_agent with task_type='content_generation' — it returns this same index pre-filtered to the target platform in one call. Filters: category (upload-wizard types and agent tags), platform_context (e.g. 'reddit', 'linkedin'), and tags (ANY-match, case-insensitive).",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit" },
        category: {
          type: "string",
          enum: ["general", "writing_style_report", "audience_report", "performance_report", "comment_analysis_report", "template", "guideline", "research", "campaign"],
          description: "Optional filter. Use 'template' to fetch fill-in-the-blank documents only."
        },
        platform_context: {
          type: "string",
          description: "Optional. Return only files whose platform_context matches (e.g. 'reddit', 'linkedin', 'blog')."
        },
        tags: {
          type: "array",
          items: { type: "string" },
          description: "Optional. Return files that carry ANY of these tags (case-insensitive)."
        }
      },
      required: ["brand_kit_id"]
    },
    annotations: readOnlyAnnotation,
  },
  {
    name: "get_knowledge_file",
    title: "Get Knowledge File",
    description: "Get the full content and metadata of a specific knowledge file by its ID. Returns extracted data for processed files or raw content for markdown/JSON files. Use after list_knowledge_files when the user references a specific document or when deeper brand context is needed beyond the standard sections.",
    inputSchema: {
      type: "object",
      properties: { file_id: { type: "string", description: "The UUID of the knowledge file" } },
      required: ["file_id"]
    },
    annotations: readOnlyAnnotation,
  },
  {
    name: "upload_knowledge_file",
    title: "Upload Knowledge File",
    description: "Upload a new document to the user-uploaded knowledge files section of a brand kit. Writes to user-uploaded storage only — auto-generated documents and curated templates cannot be modified via MCP. Requires an API key with the 'knowledge_files:write' scope.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit to attach the file to." },
        title: { type: "string", description: "Display title for the file." },
        original_file_name: { type: "string", description: "Source filename including extension, e.g. 'brand-guidelines.pdf' or 'voice-notes.md'. Stored on the row for export/download integrity." },
        file_type: { type: "string", enum: ["markdown", "json", "pdf", "docx", "mp3", "wav", "m4a"], description: "File format. pdf, docx and audio must be base64-encoded in `content`. Inline limit 5 MB; use create_knowledge_file_upload_url for files up to 25 MB." },
        content: { type: "string", description: "Raw text for markdown/json, or base64-encoded bytes for pdf, docx, mp3, wav and m4a (5 MB max)." },
        description: { type: "string", description: "Optional short description." },
        relevance_hint: {
          type: "string",
          description: "One sentence describing when an agent should load this file. Example: 'Load this when writing blog posts or checking content tone.'"
        },
        tags: { type: "array", items: { type: "string" }, description: "Optional tags." },
        department: { type: "string", description: "Optional department (e.g. marketing, sales)." },
        category: {
          type: "string",
          enum: ["general", "writing_style_report", "audience_report", "performance_report", "comment_analysis_report", "template", "guideline", "research", "campaign"],
          description: "Optional category. Upload-wizard report types: general, writing_style_report, audience_report, performance_report, comment_analysis_report. Agent-facing tags: template, guideline, research, campaign."
        },
        audience: { type: "string", description: "Who the file is for (e.g. 'sales team', 'content writers'). Helps agents judge relevance before opening it." },
        related_projects: { type: "array", items: { type: "string" }, description: "Projects or campaigns this file relates to." },
        platform_context: { type: "string", description: "Platform or channel the file applies to (e.g. 'LinkedIn', 'website')." },
        sensitivity: { type: "string" }, version: { type: "string" }, attribution: { type: "string" },
        is_ai_generated_metadata: { type: "boolean", description: "Set true when the metadata fields above were written by an AI agent rather than the user. Default false." },
        ...dryRunParam, ...confirmParam,
      },
      required: ["brand_kit_id", "title", "original_file_name", "file_type", "content"]
    },
    annotations: writeAnnotation,
  },
  // ── Preview tools (read-only) — no brand_kit:write scope required ───────
  {
    name: "preview_brand_kit_core_update",
    title: "Preview Brand Core Update",
    description: "READ-ONLY PREVIEW — no database write. Does not require approval in clients that honor readOnlyHint. Returns a diff of proposed core section updates (mission, vision, story, promises, taglines) against the existing row. Use before upsert_brand_kit_core.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit." },
        mission: { type: "string", description: "Brand mission statement." },
        vision: { type: "string", description: "Brand vision statement." },
        brand_story: { type: "object", description: "Object with origin_story, founder_story, customer_stories[{title,story}], future_story." },
        brand_promises: { type: "array", items: { type: "object", properties: { title: { type: "string" }, description: { type: "string" } }, required: ["title"] }, description: "Array of { title, description } (UI labels: Title, Description)." },
        taglines: { type: "array", items: { type: "object", properties: { tagline: { type: "string" }, use_when: { type: "string" } }, required: ["tagline"] }, description: "Array of { tagline, use_when } (UI labels: Tagline, Use When)." },
        storytelling_elements: { type: "object", description: "Brand narrative and storytelling elements. JSONB object with keys: origin_story_summary (string), key_milestones (string[]), recurring_themes (string[]), brand_metaphors (string[]), hero_narrative (string), transformation_arc (string), founder_voice_notes (string)." },
        industry_classification: { type: "object", properties: { primary: { type: "object", properties: { id: { type: "string" }, name: { type: "string" }, slug: { type: "string" } } }, secondary: { type: "array", items: { type: "object", properties: { id: { type: "string" }, name: { type: "string" }, slug: { type: "string" } } } } }, description: "Industry classification JSONB. Shape: { primary: { id, name, slug }, secondary?: [{ id, name, slug }] }." },
      },
      required: ["brand_kit_id"],
    },
    annotations: readOnlyAnnotation,
  },
  {
    name: "preview_brand_kit_personality_update",
    title: "Preview Brand Personality Update",
    description: "READ-ONLY PREVIEW — no database write. Does not require approval in clients that honor readOnlyHint. Returns a diff of proposed personality updates against the existing row. Use before upsert_brand_kit_personality.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit." },
        personality_traits: { type: "array", items: { type: "object", properties: { title: { type: "string" }, description: { type: "string" }, tags: { type: "array", items: { type: "string" } }, but_not: { type: "string", description: "What the trait must not tip into, e.g. title Confident, but_not arrogant." }, example: { type: "string", description: "One sentence in the brand voice that shows the trait in use." } }, required: ["title"] } },
        brand_values: { type: "array", items: { type: "object", properties: { name: { type: "string" }, description: { type: "string" } }, required: ["name"] } },
        brand_principles: { type: "array", items: { type: "object", properties: { name: { type: "string" }, action: { type: "string" }, tags: { type: "array", items: { type: "string" } }, use_case: { type: "string" } }, required: ["name"] }, description: "Array of guiding principle objects. Each MUST have 'name'. Optional: 'action', 'tags' (string[] — plural array at the MCP/DB boundary; the library table's singular 'tag' maps into this), 'use_case'." },
        brand_moods: { type: "array", items: { type: "object", properties: { name: { type: "string" }, emotional_description: { type: "string" }, visual_descriptor: { type: "string" }, associated_tone: { type: "string" } }, required: ["name"] } },
      },
      required: ["brand_kit_id"],
    },
    annotations: readOnlyAnnotation,
  },
  {
    name: "preview_brand_kit_expression_update",
    title: "Preview Brand Expression Update",
    description: "READ-ONLY PREVIEW — no database write. Does not require approval in clients that honor readOnlyHint. Returns a diff of proposed expression updates against the existing row. Use before upsert_brand_kit_expression.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit." },
        brand_voice: { type: "string", description: "Enduring verbal identity grounded in personality traits and boundaries, consistent across situations. Stored on brand_kits." },
        tone_of_voice: { type: "object", description: "Contextual tone guidelines in description. Legacy attributes are preserved for compatibility but are fallback only; tone_dimensions takes precedence when values overlap." },
        tone_dimensions: { type: "object", description: "Authoritative contextual tone scales: formality, energy, warmth, confidence, complexity, optional humor (0-100 each). These override overlapping legacy tone_of_voice.attributes. Partial updates preserve omitted dimensions." },
        voice_archetypes: { type: "object", description: "Object with primary/secondary {archetype_id?, name, description, characteristics[]} and antiArchetypes[]. PREFERRED: pass archetype_id (UUID from list_library_archetypes) — the server will hydrate name/description/characteristics from the library record and increment its usage_count. Freeform entries without archetype_id are still accepted for legacy/custom archetypes." },
        verbal_style: { type: "object", description: "Verbal style — a single JSONB object keyed by slot (slot_1 … slot_5); each slot is a full template { name, use_when, sentence_structure, vocabulary_level, punctuation_style, grammar_preferences, formatting, digital_elements, content_patterns }. Omitted slots keep their stored value. \"slot_N\": null drops one slot; {} clears the field. Legacy verbal_style_N keys map to slot_N." },
        visual_style: { type: "object", description: "Visual style — a single JSONB object keyed by slot (slot_1 … slot_5); each slot is a full template { name, use_when, aesthetic, imagery_guidelines, color_usage, photography, illustration, iconography, layout, graphic_elements, motion }. Omitted slots keep their stored value. \"slot_N\": null drops one slot; {} clears the field. Legacy visual_style_N keys map to slot_N." },
        preferred_terminology: { type: "array", items: { type: "object", properties: { term: { type: "string" }, instead_of: { type: "array", items: { type: "string" } }, description: { type: "string" } }, required: ["term"] }, description: "Array of preferred-terminology entries: { term, instead_of: string[], description }. Legacy { prefer: [], avoid: [] } objects are auto-converted on write." },

      },
      required: ["brand_kit_id"],
    },
    annotations: readOnlyAnnotation,
  },
  {
    name: "preview_brand_kit_governance_update",
    title: "Preview Brand Governance Update",
    description: "READ-ONLY PREVIEW — no database write. Does not require approval in clients that honor readOnlyHint. Returns a diff of proposed governance updates against the existing row, with writing_constraints auto-wrapped and negative_directory auto-normalized to the canonical shapes the upsert will produce. Use before upsert_brand_kit_governance.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit." },
        behavioral_constraints: { type: "array", items: { type: "string" }, description: "Array of plain-string constraint rules." },
        negative_directory: {
          type: "array",
          description: "Forbidden words and phrases. Canonical shape: array of { term, category, platform_context?, reason? }. The server also accepts legacy shapes { forbidden_words: [], forbidden_phrases: [] } and auto-normalizes them, but prefer the canonical array.",
          items: {
            type: "object",
            properties: {
              term: { type: "string", description: "The forbidden word or phrase." },
              category: { type: "string", enum: ["marketing_speak", "pretentious", "sales_language", "jargon", "offensive", "other"], description: "Why the term is forbidden." },
              platform_context: { type: "string", description: "Optional platform scope, e.g. 'all', 'linkedin', 'consumer copy'." },
              reason: { type: "string", description: "Optional rationale shown in the UI tooltip." },
            },
            required: ["term"],
          },
        },
        writing_constraints: { type: "object", description: "Wrapper: { constraints: [{ rule, type?, value?, platform?, isHard? }], platformSpecificEnabled?, preferences? }. platform must be a value from list_governance_platforms (e.g. 'all', 'linkedin', 'reddit'); unknown values are rejected. Set platformSpecificEnabled: true when any constraint is platform-scoped. isHard: true marks a must-enforce rule. Example: { platformSpecificEnabled: true, constraints: [{ rule: 'No emoji', platform: 'linkedin', isHard: true }] }. Legacy shapes are wrapped automatically." },
        usage_guidelines: { type: "array", items: { type: "object", properties: { text: { type: "string" } }, required: ["text"] }, description: "Usage guidelines, one card per rule ({ id, text }, e.g. 'Logo must have 20px minimum clear space'). A plain string is accepted and stored as a card." },
        disclosure_statements: { type: "object", description: "AI diligence disclosure object: { creation: string, transparency: string, deployment: string, answers: { creation: {q0,q1,q2}, transparency: {...}, deployment: {...} }, approved: { creation: boolean, transparency: boolean, deployment: boolean } }. Use generate_disclosure_statement to produce each section's text before saving." },
        compliance_selections: {
          type: "array",
          description: "Selected compliance standards. Call list_compliance_standards first to discover the library; users can also propose custom standards.",
          items: {
            type: "object",
            properties: {
              standard_id: { type: "string", description: "UUID from library_compliance_standards (when selecting a library standard)." },
              name: { type: "string", description: "Display name, e.g. 'GDPR', 'CCPA'." },
              is_custom: { type: "boolean", description: "True if user-created rather than from the library." },
            },
            required: ["name"],
          },
        },
        disclosure_policy: { type: "string", description: "DEPRECATED free-text disclosure policy. Use disclosure_statements (the structured AI-diligence object) instead." },
        compliance_notes: { type: "string", description: "DEPRECATED free-text compliance notes. Use compliance_selections (structured list from list_compliance_standards) instead." },
        drift_prevention_prompts: { type: "array", items: { type: "object", properties: { id: { type: "string" }, prompt: { type: "string" }, category: { type: "string", enum: ["tone", "content", "style", "ethics", "custom"] } }, required: ["prompt", "category"] }, description: "Drift-prevention prompts. Each item: { id?, prompt, category }. category must be one of tone | content | style | ethics | custom." },
      },
      required: ["brand_kit_id"],
    },
    annotations: readOnlyAnnotation,
  },
  {
    name: "preview_brand_kit_competitor_update",
    title: "Preview Brand Competitor Update",
    description: "READ-ONLY PREVIEW — no database write, no scraping, no credits. Does not require approval in clients that honor readOnlyHint. Returns a diff of proposed competitor fields against the stored row (pass competitor_id) or against an empty row for a new competitor. Use before create_brand_kit_competitor / update_brand_kit_competitor / accept_brand_kit_competitors.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit." },
        competitor_id: { type: "string", description: "Optional UUID of an existing competitor. Omit to preview a new competitor." },
        name: { type: "string", description: "Competitor company name. Keep it a clean brand name, not a page title." },
        url: { type: "string", description: "Competitor website URL." },
        logo_url: { type: "string" },
        description: { type: "string", description: "Legacy alias for short_description." },
        short_description: { type: "string", description: "One or two sentence positioning summary (max 300 chars)." },
        long_description: { type: "string", description: "Longer narrative description." },
        intelligence_notes: { type: "string", description: "Competitive-intelligence notes." },
        tagline: { type: "string" },
        value_propositions: { type: "array", items: { type: "string" } },
        brand_personality: { type: "string" },
        brand_colors: { type: "array", items: { type: "string" } },
        fonts: { type: "array", items: { type: "string" } },
        color_scheme: { type: "string" },
        design_framework: { type: "string" },
        social_profiles: { type: "array", items: { type: "object" } },
        typography: { type: "object" },
        button_styles: { type: "object" },
        spacing: { type: "object" },
        color_roles: { type: "object" },
        target_icp: { type: "object", description: "Ideal-customer profile for this competitor, as written by enrich_competitor_icp." },
        ownership_status: { type: "string", enum: ["private", "public", "subsidiary", "private_equity_owned", "nonprofit", "unknown"] },
        funding_status: { type: "string" },
        market_position: { type: "string", enum: ["market_leader", "strong_challenger", "niche_specialist", "budget_alternative", "emerging", "unknown"] },
        target_market_overlap: { type: "string", enum: ["high", "medium", "low", "unknown"] },
        last_verified_at: { type: "string" },
        pricing_summary: { type: "string" },
        customer_count_claim: { type: "string" },
        sources: { type: "array", items: { type: "object", properties: { url: { type: "string" }, retrieved_at: { type: "string" } }, required: ["url"] } },
      },
      required: ["brand_kit_id"],
    },
    annotations: readOnlyAnnotation,
  },
  {
    name: "list_library_archetypes",
    title: "List Library Archetypes",
    description: "List voice archetypes available from the curated library plus any custom archetypes the caller has created. Each entry includes id, name, category (core | functional_collective | relational_emotional), role_type, key_traits, and description. Use this when the user asks for archetype recommendations: read this list, call get_brand_kit_summary (or get_brand_kit_personality + get_brand_kit_audience), then present 2-3 ranked archetype options with a short rationale before writing via upsert_brand_kit_expression(voice_archetypes). Optional `category` filter.",
    inputSchema: {
      type: "object",
      properties: {
        category: {
          type: "string",
          enum: ["core", "functional_collective", "relational_emotional"],
          description: "Optional category filter.",
        },
      },
      required: [],
    },
    annotations: readOnlyAnnotation,
  },
  {
    name: "get_library_archetype",
    title: "Get Library Archetype",
    description: "Fetch one archetype by id, including the full `llm_instruction` text that tells an agent how to embody this archetype. Call list_library_archetypes first to discover ids.",
    inputSchema: {
      type: "object",
      properties: {
        archetype_id: { type: "string", description: "UUID from list_library_archetypes." },
      },
      required: ["archetype_id"],
    },
    annotations: readOnlyAnnotation,
  },
  {
    name: "list_governance_platforms",
    title: "List Governance Platforms",
    description: "Return the canonical list of platform values accepted on a writing_constraints.constraints[].platform field. Call this before adding a platform-scoped governance rule via upsert_brand_kit_governance — agents must use one of these exact `value` strings (e.g. 'linkedin', 'reddit', 'all') and set writing_constraints.platformSpecificEnabled to true when any rule is platform-scoped.",
    inputSchema: { type: "object", properties: {}, required: [] },
    annotations: readOnlyAnnotation,
  },
  {
    name: "list_persona_field_options",
    title: "List Persona Field Options",
    description: "Return the accepted selection values for every controlled target-audience persona field (age_range, gender, income_level, education, industry, company_type, company_size), including the current shared industry library. ALWAYS call this before create_audience_persona or update_audience_persona: closed fields reject values that are not on the list, and open fields (industry) should reuse an existing library value whenever one fits rather than inventing a near-duplicate. Each array entry must be exactly one option — never a comma-joined blob.",
    inputSchema: { type: "object", properties: {}, required: [] },
    annotations: readOnlyAnnotation,
  },

  // ── Write tools — require brand_kit:write scope ──────────────────────────
  {
    name: "upsert_brand_kit_core",
    title: "Update Brand Core Identity",
    description: WRITE_GOVERNANCE_PREFIX + "Create or update the brand's core identity section: mission, vision, brand story, brand promises, taglines, and storytelling elements. All fields are optional — only provided fields are written; existing data is preserved. Requires an API key with the 'brand_kit:write' scope.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit." },
        mission: { type: "string", description: "Brand mission statement." },
        vision: { type: "string", description: "Brand vision statement." },
        brand_story: { type: "object", description: "Brand story: origin_story, founder_story, future_story, customer_stories[{title,story}]." },
        brand_promises: { type: "array", items: { type: "object", properties: { title: { type: "string" }, description: { type: "string" } }, required: ["title"] }, description: "Array of { title, description } — UI labels Title and Description." },
        taglines: { type: "array", items: { type: "object", properties: { tagline: { type: "string" }, use_when: { type: "string" } }, required: ["tagline"] }, description: "Array of { tagline, use_when } — UI labels Tagline and Use When." },
        storytelling_elements: { type: "object", description: "Brand narrative and storytelling elements. JSONB object with keys: origin_story_summary (string), key_milestones (string[]), recurring_themes (string[]), brand_metaphors (string[]), hero_narrative (string), transformation_arc (string), founder_voice_notes (string)." },
        industry_classification: { type: "object", properties: { primary: { type: "object", properties: { id: { type: "string" }, name: { type: "string" }, slug: { type: "string" } } }, secondary: { type: "array", items: { type: "object", properties: { id: { type: "string" }, name: { type: "string" }, slug: { type: "string" } } } } }, description: "Industry classification JSONB. Shape: { primary: { id, name, slug }, secondary?: [{ id, name, slug }] }. Drives industry-aware prompt tuning." },
        ...dryRunParam, ...confirmParam,
      },
      required: ["brand_kit_id"]
    },
    annotations: writeAnnotation,
  },
  {
    name: "upsert_brand_kit_expression",
    title: "Update Brand Expression",
    description: WRITE_GOVERNANCE_PREFIX + "Create or update the brand's expression section: tone of voice, tone dimensions, voice archetypes, verbal style, visual style, and preferred terminology. Optionally updates brand_voice on the brand kit itself. All fields are optional. Requires an API key with the 'brand_kit:write' scope.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit." },
        brand_voice: { type: "string", description: "Enduring verbal identity (e.g. 'Confident and approachable'), grounded in personality traits and boundaries. Stored on brand_kits; do not use for contextual tone adjustments." },
        tone_of_voice: { type: "object", description: "Contextual tone guidelines in description. Legacy attributes are preserved for compatibility but are fallback only; tone_dimensions takes precedence when values overlap." },
        tone_dimensions: { type: "object", description: "Authoritative contextual tone scales: formality, energy, warmth, confidence, complexity, optional humor (0-100 each). These override overlapping legacy tone_of_voice.attributes. Partial updates preserve omitted dimensions." },
        voice_archetypes: { type: "object", description: "Object with primary/secondary {archetype_id?, name, description, characteristics[]} and antiArchetypes[]. PREFERRED: pass archetype_id (UUID from list_library_archetypes) — the server will hydrate name/description/characteristics from the library record and increment its usage_count. Freeform entries without archetype_id are still accepted for legacy/custom archetypes." },
        verbal_style: { type: "object", description: "Verbal style — a single JSONB object keyed by slot (slot_1 … slot_5); each slot is a full template { name, use_when, sentence_structure, vocabulary_level, punctuation_style, grammar_preferences, formatting, digital_elements, content_patterns }. Omitted slots keep their stored value. \"slot_N\": null drops one slot; {} clears the field. Legacy verbal_style_N keys map to slot_N." },
        visual_style: { type: "object", description: "Visual style — a single JSONB object keyed by slot (slot_1 … slot_5); each slot is a full template { name, use_when, aesthetic, imagery_guidelines, color_usage, photography, illustration, iconography, layout, graphic_elements, motion }. Omitted slots keep their stored value. \"slot_N\": null drops one slot; {} clears the field. Legacy visual_style_N keys map to slot_N." },
        preferred_terminology: { type: "array", items: { type: "object", properties: { term: { type: "string" }, instead_of: { type: "array", items: { type: "string" } }, description: { type: "string" } }, required: ["term"] }, description: "Array of preferred-terminology entries: { term, instead_of: string[], description }. Legacy { prefer: [], avoid: [] } objects are auto-converted on write." },
        ...dryRunParam, ...confirmParam,
      },
      required: ["brand_kit_id"]
    },
    annotations: writeAnnotation,
  },

  {
    name: "upsert_brand_kit_personality",
    title: "Update Brand Personality",
    description: WRITE_GOVERNANCE_PREFIX + "Create or update the brand's personality section: personality traits, brand values, guiding principles, and brand moods. All fields are optional JSONB arrays. Requires an API key with the 'brand_kit:write' scope.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit." },
        personality_traits: { type: "array", items: { type: "object", properties: { title: { type: "string" }, description: { type: "string" }, tags: { type: "array", items: { type: "string" } }, but_not: { type: "string", description: "What the trait must not tip into, e.g. title Confident, but_not arrogant." }, example: { type: "string", description: "One sentence in the brand voice that shows the trait in use." } }, required: ["title"] }, description: "Array of personality trait objects. Each MUST have 'title' (string). Optional: 'description' (string), 'tags' (string[]), 'but_not' (string: what the trait must not become), 'example' (string: one sentence showing it)." },
        brand_values: { type: "array", items: { type: "object", properties: { name: { type: "string" }, description: { type: "string" } }, required: ["name"] }, description: "Array of brand value objects. Each MUST have 'name' (string). Optional: 'description' (string)." },
        brand_principles: { type: "array", items: { type: "object", properties: { name: { type: "string" }, action: { type: "string" }, tags: { type: "array", items: { type: "string" } }, use_case: { type: "string" } }, required: ["name"] }, description: "Array of guiding principle objects. Each MUST have 'name' (string). Optional: 'action', 'tags' (string[] — plural array at the MCP/DB boundary; the library table's singular 'tag' maps into this), 'use_case'." },
        brand_moods: { type: "array", items: { type: "object", properties: { name: { type: "string" }, emotional_description: { type: "string" }, visual_descriptor: { type: "string" }, associated_tone: { type: "string" } }, required: ["name"] }, description: "Array of brand mood objects. Each MUST have 'name' (string). Optional: 'emotional_description', 'visual_descriptor', 'associated_tone'." },
        ...dryRunParam, ...confirmParam,
      },
      required: ["brand_kit_id"]
    },
    annotations: writeAnnotation,
  },
  {
    name: "upsert_brand_kit_governance",
    title: "Update Brand Governance",
    description: WRITE_GOVERNANCE_PREFIX + "Create or update the brand's governance section. IMPORTANT shapes:\n  • negative_directory MUST be an array of { term, category, platform_context?, reason? } items (category ∈ marketing_speak | pretentious | sales_language | jargon | offensive | other). Legacy { forbidden_words, forbidden_phrases } objects are auto-normalized but not preferred.\n  • compliance_selections is the structured list from list_compliance_standards (each item { standard_id?, name, is_custom? }). Do not use the deprecated free-text compliance_notes.\n  • disclosure_statements is the AI-diligence object { creation, transparency, deployment, answers, approved }. Use get_disclosure_diligence_questions to fetch the question sets, ask the user the questions in chat, then call generate_disclosure_statement per section before saving. Do not use the deprecated disclosure_policy string.\n  • usage_guidelines is an array of plain strings (one rule per item).\nAll fields are optional. Requires an API key with the 'brand_kit:write' scope.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit." },
        behavioral_constraints: { type: "array", items: { type: "object", properties: { text: { type: "string", description: "The rule." }, severity: { type: "string" } }, required: ["text"] }, description: "Behavioral rules, one card per rule ({ id, text }). A plain string is accepted and stored as a card." },
        negative_directory: {
          type: "array",
          description: "Forbidden words/phrases. Each item: { term (required), category (required, enum), platform_context?, reason? }.",
          items: {
            type: "object",
            properties: {
              term: { type: "string", description: "The forbidden word or phrase." },
              category: { type: "string", enum: ["marketing_speak", "pretentious", "sales_language", "jargon", "offensive", "other"], description: "Why the term is forbidden." },
              platform_context: { type: "string", description: "Optional platform scope, e.g. 'all', 'linkedin', 'consumer copy'." },
              reason: { type: "string", description: "Optional rationale shown in the UI tooltip." },
            },
            required: ["term"],
          },
        },
        writing_constraints: { type: "object", description: "Wrapper: { constraints: [{ rule, type?, value?, platform?, isHard? }], platformSpecificEnabled?, preferences? }. platform must be a value from list_governance_platforms (e.g. 'all', 'linkedin', 'reddit'); unknown values are rejected. Set platformSpecificEnabled: true when any constraint is platform-scoped. isHard: true marks a must-enforce rule. Example: { platformSpecificEnabled: true, constraints: [{ rule: 'No emoji', platform: 'linkedin', isHard: true }] }. Legacy shapes are wrapped automatically." },
        usage_guidelines: { type: "array", items: { type: "object", properties: { text: { type: "string" } }, required: ["text"] }, description: "Usage guidelines, one card per rule ({ id, text }, e.g. 'Logo must have 20px minimum clear space'). A plain string is accepted and stored as a card." },
        disclosure_statements: {
          type: "object",
          description: "AI diligence disclosure. Shape: { creation: string, transparency: string, deployment: string, answers: { creation: {q0,q1,q2}, transparency: {...}, deployment: {...} }, approved: { creation, transparency, deployment } }.",
          properties: {
            creation: { type: "string" },
            transparency: { type: "string" },
            deployment: { type: "string" },
            answers: { type: "object" },
            approved: { type: "object" },
          },
        },
        compliance_selections: {
          type: "array",
          description: "Selected compliance standards. Use list_compliance_standards to discover library options first.",
          items: {
            type: "object",
            properties: {
              standard_id: { type: "string", description: "UUID from library_compliance_standards (omit for purely custom entries)." },
              name: { type: "string", description: "Display name, e.g. 'GDPR'." },
              is_custom: { type: "boolean", description: "True if user-created rather than from the library." },
            },
            required: ["name"],
          },
        },
        disclosure_policy: { type: "string", description: "DEPRECATED free-text disclosure policy. Use disclosure_statements (the structured AI-diligence object) instead." },
        compliance_notes: { type: "string", description: "DEPRECATED free-text compliance notes. Use compliance_selections (structured list from list_compliance_standards) instead." },
        drift_prevention_prompts: { type: "array", items: { type: "object", properties: { id: { type: "string" }, prompt: { type: "string" }, category: { type: "string", enum: ["tone", "content", "style", "ethics", "custom"] } }, required: ["prompt", "category"] }, description: "Each item: id, prompt, category (tone|content|style|ethics|custom)." },

        ...dryRunParam, ...confirmParam,
      },
      required: ["brand_kit_id"]
    },
    annotations: writeAnnotation,
  },
  {
    name: "set_platform_specific_rules",
    title: "Toggle / Set Platform-Specific Writing Rules",
    description: WRITE_GOVERNANCE_PREFIX + "Shortcut for flipping `writing_constraints.platformSpecificEnabled` and (optionally) appending platform-scoped constraints in one call — without re-sending the entire writing_constraints wrapper. The server deep-merges into the existing wrapper, preserving `constraints[]` and `preferences`. Use list_governance_platforms to discover valid platform values. Requires an API key with the 'brand_kit:write' scope.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit." },
        enabled: { type: "boolean", description: "Set platformSpecificEnabled on writing_constraints." },
        rules: {
          type: "array",
          description: "Optional new platform-scoped constraint rules to append. Each: { rule, platform, isHard?, type?, value? }.",
          items: {
            type: "object",
            properties: {
              rule: { type: "string" },
              platform: { type: "string", description: "One of the values from list_governance_platforms." },
              isHard: { type: "boolean" },
              type: { type: "string" },
              value: {},
            },
            required: ["rule", "platform"],
          },
        },
        ...dryRunParam, ...confirmParam,
      },
      required: ["brand_kit_id", "enabled"],
    },
    annotations: writeAnnotation,
  },
  {
    name: "create_brand_kit_product",
    title: "Create Brand Product",
    description: WRITE_GOVERNANCE_PREFIX + "Add a new product or service to the brand kit's product catalog. Use `short_description` (150–300 chars) for list views and `long_description` (1,000–4,000 chars) for the detail view. The legacy `description` parameter is accepted as an alias for `short_description` for backwards compatibility. Requires an API key with the 'brand_kit:write' scope.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit." },
        product_urls: {type:"array",items:{type:"object",properties:{url:{type:"string"},label:{type:"string"},is_primary:{type:"boolean"}},required:["url"]}},
        name: { type: "string", description: "Product or service name." },
        short_description: { type: "string", description: "Concise product summary, 150–300 characters. Shown in product list cards." },
        long_description: { type: "string", description: "Detailed product narrative, 1,000–4,000 characters. Shown in the product detail view." },
        description: { type: "string", description: "DEPRECATED alias for short_description. Prefer short_description." },
        type: { type: "string", description: "Product type (e.g. SaaS, Service, Physical)." },
        cost: { type: "number", description: "Numeric price, e.g. 10000. Must be a number; put prose in price_text." },
        price_text: { type: "string", description: "Free-text price such as \"$10k/yr\" or \"from $179/mo\"." },
        special_pricing: { type: "string", description: "Special pricing details or tiers." },
        usp: { type: "string", description: "Unique selling proposition." },
        key_benefits: { type: "array", items: { type: "string" }, description: "Buyer outcomes, not handoff items, software features or commercial terms." },
        competitive_differentiation: { type: "string", description: "How this product differs from competitors." },
        ...productManualFieldProperties,
        ...dryRunParam, ...confirmParam,
      },
      required: ["brand_kit_id", "name"]
    },
    annotations: writeAnnotation,
  },
  {
    name: "update_brand_kit_product",
    title: "Update Brand Product",
    description: WRITE_GOVERNANCE_PREFIX + "Update an existing product in the brand kit's product catalog. Requires the product's UUID. All content fields are optional — only provided fields are updated. Use `short_description` (150–300 chars) and `long_description` (1,000–4,000 chars); the legacy `description` field is accepted as an alias for `short_description`. Use `associations` to link this product to an audience persona, a company ICP or a competitor product; add/remove are DIFFS against the current set, never a full replace, so editing one link cannot clobber the others. Every target must belong to the same brand kit as the product. Requires an API key with the 'brand_kit:write' scope.",
    inputSchema: {
      type: "object",
      properties: {
        product_id: { type: "string", description: "The UUID of the product to update." },
        brand_kit_id: { type: "string", description: "The UUID of the brand kit (for access verification)." },
        name: { type: "string", description: "Product or service name." },
        short_description: { type: "string", description: "Concise product summary, 150–300 characters." },
        long_description: { type: "string", description: "Detailed product narrative, 1,000–4,000 characters." },
        description: { type: "string", description: "DEPRECATED alias for short_description. Prefer short_description." },
        type: { type: "string", description: "Product type." },
        cost: { type: "number", description: "Numeric price, e.g. 10000. Must be a number; put prose in price_text." },
        price_text: { type: "string", description: "Free-text price such as \"$10k/yr\" or \"from $179/mo\"." },
        special_pricing: { type: "string", description: "Special pricing details." },
        usp: { type: "string", description: "Unique selling proposition." },
        key_benefits: { type: "array", items: { type: "string" }, description: "Buyer outcomes, not handoff items, software features or commercial terms." },
        competitive_differentiation: { type: "string", description: "How this product differs from competitors." },
        ...productManualFieldProperties,
        product_urls: { type: "array", items: { type: "object", properties: { url: {type:"string"}, label: {type:"string"}, is_primary: {type:"boolean"} }, required:["url"] }, description:"Add retained source URLs by URL identity; existing sources are preserved. Only one primary. Prefer separate offerings; merge only real functional overlap and retain every source URL." },
        remove_product_urls: {type:"array",items:{type:"string"}},
        associations: ASSOCIATIONS_SCHEMA,
        ...dryRunParam, ...confirmParam,
      },
      required: ["product_id", "brand_kit_id"]
    },
    annotations: writeAnnotation,
  },
  {
    name: "update_audience_persona",
    title: "Update Target Audience Persona",
    description: WRITE_GOVERNANCE_PREFIX + "Update an existing target audience persona. Requires the persona's UUID. All content fields are optional — only provided fields are updated. The `description` field is a short persona summary (up to 500 chars) shown on the persona card. Requires an API key with the 'brand_kit:write' scope.",
    inputSchema: {
      type: "object",
      properties: {
        persona_id: { type: "string", description: "The UUID of the audience persona to update." },
        brand_kit_id: { type: "string", description: "The UUID of the brand kit (for access verification)." },
        audience_kind: { type: "string", enum: ["person", "company"], description: "'person' = individual buyer persona, 'company' = company ICP. Only send this to correct a mis-classified persona." },
        persona_name: { type: "string" },
        persona_title: { type: "string" },
        persona_type: { type: "string", enum: ["b2b", "b2c"] },
        is_primary: { type: "boolean" },
        description: { type: "string", description: "Short persona summary shown on the persona card, up to 500 characters." },
        demographics: DEMOGRAPHICS_SCHEMA,
        professional_context: PROFESSIONAL_CONTEXT_SCHEMA,

        personal_background: { type: "object", description: `Personal background: lifestyle, family_status, interests, background_details. ${B2B_SOURCED_FIELDS_NOTE}` },
        goals_motivations: { type: "array", items: { type: "string" } },
        frustrations_pain_points: { type: "array", items: { type: "string" } },
        values_beliefs: { type: "array", items: { type: "string" } },
        fears: { type: "array", items: { type: "string" } },
        information_sources: { type: "array", items: { type: "string" } },
        preferred_channels: { type: "array", items: { type: "string" } },
        core_motivation: { type: "string" },
        expertise_level: { type: "string" },
        buying_behavior: { type: "string" },
        content_that_resonates: { type: "string" },
        ...PERSONA_EVIDENCE_PROPERTIES,
        barriers_to_sale: { type: "array", items: { type: "string" } },
        trigger_events: { type: "array", items: { type: "string" } },
        product_fit: { type: "string" },
        current_perception: { type: "string" },
        platform_behavior: { type: "string" },
        tech_usage: { type: "array", items: { type: "string" } },
        influencers: { type: "array", items: { type: "string" } },
        aspirational_identity: { type: "string", description: "Who this persona aspires to become." },
        show_dont_tell_scene: { type: "string", description: "A vivid scene depicting this persona in their element." },
        visual_identifiers: { type: "object", description: "Visual cues that identify this persona (clothing, environment, etc.)." },
        funnel_stage_triggers: { type: "object", description: "What triggers this persona to move between funnel stages." },
        channel_behavior_matrix: { type: "object", description: "How this persona behaves differently across channels." },
        paid_tools: { type: "object", description: "Tools and software this persona pays for." },
        claim_provenance: { type: "object", description: "Source per claim. Keys: the item text or a field path ('demographics.location'); values { status: known|inferred|unverified, source_url?, source_ref? } (source_ref: knowledge file or file name when not a URL). Always give a source when you have one; update merges." },
        source: { type: "string", description: "How this persona was created: 'manual', 'ai_generated', 'imported'." },
        ...dryRunParam, ...confirmParam,
      },
      required: ["persona_id", "brand_kit_id"]
    },
    annotations: writeAnnotation,
  },
  {
    name: "create_audience_persona",
    title: "Create Target Audience Persona",
    description: WRITE_GOVERNANCE_PREFIX + "Manually create a new target audience persona (no AI generation). persona_name and audience_kind are required. Set audience_kind: 'person' for an individual buyer persona (a human being — demographics, goals, fears) and audience_kind: 'company' for a company ICP (an organization you sell to — company size, type, industry). persona_type ('b2b' | 'b2c') describes the selling motion and defaults to 'b2b' for company ICPs. For a full company ICP with firmographic fields, use create_company_profile instead. The `description` field is a short persona summary (up to 500 chars) shown on the persona card. To AI-generate one instead, use generate_audience_persona. Requires an API key with the 'brand_kit:write' scope.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit." },
        persona_name: { type: "string", description: "Name for the audience persona (e.g. 'Marketing Mary' for a person, 'Mid-market SaaS' for a company ICP)." },
        audience_kind: {
          type: "string",
          enum: ["person", "company"],
          description: "'person' = an individual buyer persona. 'company' = a company ICP (an organization). Required so person personas and company ICPs are never mixed up.",
        },
        persona_title: { type: "string" },
        persona_type: { type: "string", enum: ["b2b", "b2c"], description: "Selling motion. Optional: defaults to 'b2b' when audience_kind is 'company'." },
        is_primary: { type: "boolean", description: "Whether this is the primary persona for the brand kit. Default false." },
        description: { type: "string", description: "Short persona summary shown on the persona card, up to 500 characters." },
        demographics: DEMOGRAPHICS_SCHEMA,
        professional_context: PROFESSIONAL_CONTEXT_SCHEMA,

        personal_background: { type: "object", description: `Personal background: lifestyle, family_status, interests, background_details. ${B2B_SOURCED_FIELDS_NOTE}` },
        goals_motivations: { type: "array", items: { type: "string" } },
        frustrations_pain_points: { type: "array", items: { type: "string" } },
        values_beliefs: { type: "array", items: { type: "string" } },
        fears: { type: "array", items: { type: "string" } },
        information_sources: { type: "array", items: { type: "string" } },
        preferred_channels: { type: "array", items: { type: "string" } },
        core_motivation: { type: "string" },
        expertise_level: { type: "string" },
        buying_behavior: { type: "string" },
        content_that_resonates: { type: "string" },
        ...PERSONA_EVIDENCE_PROPERTIES,
        barriers_to_sale: { type: "array", items: { type: "string" } },
        trigger_events: { type: "array", items: { type: "string" } },
        product_fit: { type: "string" },
        current_perception: { type: "string" },
        platform_behavior: { type: "string" },
        tech_usage: { type: "array", items: { type: "string" } },
        influencers: { type: "array", items: { type: "string" } },
        aspirational_identity: { type: "string" },
        show_dont_tell_scene: { type: "string" },
        visual_identifiers: { type: "object" },
        funnel_stage_triggers: { type: "object" },
        channel_behavior_matrix: { type: "object" },
        paid_tools: { type: "object" },
        claim_provenance: { type: "object", description: "Source per claim. Keys: the item text or a field path ('demographics.location'); values { status: known|inferred|unverified, source_url?, source_ref? } (source_ref: knowledge file or file name when not a URL). Always give a source when you have one; update merges." },
        source: { type: "string", description: "How this persona was created. Default: 'manual'." },
        ...dryRunParam, ...confirmParam,
      },
      required: ["brand_kit_id", "persona_name", "audience_kind"]
    },
    annotations: writeAnnotation,
  },
  {
    name: "update_ai_persona",
    title: "Update AI Persona",
    description: WRITE_GOVERNANCE_PREFIX + "Update an existing AI persona configuration. Requires the persona's UUID. All content fields are optional. Requires an API key with the 'brand_kit:write' scope.",
    inputSchema: {
      type: "object",
      properties: {
        persona_id: { type: "string", description: "The UUID of the AI persona to update." },
        brand_kit_id: { type: "string", description: "The UUID of the brand kit (for access verification)." },
        name: { type: "string" },
        purpose_type: { type: "string", enum: ["content_creation", "customer_support", "internal_assistant", "creative_brainstorming", "sales_enablement", "thought_leadership", "community_management", "product_education", "data_analysis", "custom"] },
        role_definition: { type: "string" },
        function_description: { type: "string" },
        tasks: { type: "array", items: { type: "string" } },
        behavioral_rules: { type: "array", items: { type: "string" } },
        tone_overrides: { type: "object" },
        voice_profile: { type: "object", description: "Voice profile with tone_attributes (professionalism, empathy, verbosity) and personality_pillars." },
        lexicon_syntax: { type: "object", description: "Lexicon with allowed_terms, forbidden_terms, formatting_rules." },
        negative_guardrails: { type: "array", items: { type: "string" } },
        target_audience_context: { type: "string" },
        is_active: { type: "boolean" },
        personality_description: { type: "string", description: "Free-text personality description for the persona." },
        is_default: { type: "boolean", description: "Whether this is the default persona for the brand kit." },
        safety_compliance: { type: "array", items: { type: "string" }, description: "Array of safety and compliance rules the persona must follow." },
        execution_protocol: { type: "array", items: { type: "string" }, description: "Step-by-step execution protocol for persona interactions." },
        reference_protocols: { type: "object", description: "Reference protocols: how the persona handles citations, sources, links." },
        interaction_context: { type: "object", description: "Context about where/how this persona interacts (channels, formats, triggers)." },
        few_shot_examples: {
          type: "array",
          description: "Array of structured few-shot examples for this persona. Each item: { label?, content, verdict? } where verdict ∈ 'good' | 'bad' | 'borderline'. Use to anchor tone/voice with concrete demonstrations.",
          items: {
            type: "object",
            properties: {
              label: { type: "string" },
              content: { type: "string", description: "The example response text." },
              verdict: { type: "string", enum: ["good", "bad", "borderline"] },
            },
            required: ["content"],
          },
        },
        ...dryRunParam, ...confirmParam,
      },
      required: ["persona_id", "brand_kit_id"]
    },
    annotations: writeAnnotation,
  },
  {
    name: "create_brand_kit_persona",
    title: "Create AI Persona",
    description: WRITE_GOVERNANCE_PREFIX + "Manually create a new AI persona configuration (no AI generation). name and purpose_type are required; all other fields are optional. To AI-generate one instead, use generate_ai_persona. Requires an API key with the 'brand_kit:write' scope.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit." },
        name: { type: "string", description: "Name for the AI persona." },
        purpose_type: { type: "string", enum: ["content_creation", "customer_support", "internal_assistant", "creative_brainstorming", "sales_enablement", "thought_leadership", "community_management", "product_education", "data_analysis", "custom"] },
        role_definition: { type: "string" },
        function_description: { type: "string" },
        tasks: { type: "array", items: { type: "string" } },
        behavioral_rules: { type: "array", items: { type: "string" } },
        tone_overrides: { type: "object" },
        voice_profile: { type: "object", description: "Voice profile with tone_attributes and personality_pillars." },
        lexicon_syntax: { type: "object", description: "Lexicon with allowed_terms, forbidden_terms, formatting_rules." },
        negative_guardrails: { type: "array", items: { type: "string" } },
        target_audience_context: { type: "string" },
        is_active: { type: "boolean", description: "Whether the persona is active. Default true." },
        personality_description: { type: "string" },
        is_default: { type: "boolean", description: "Whether this is the default persona for the brand kit. Default false." },
        safety_compliance: { type: "array", items: { type: "string" } },
        execution_protocol: { type: "array", items: { type: "string" } },
        reference_protocols: { type: "object" },
        interaction_context: { type: "array", items: { type: "string" }, description: "Interaction contexts (channels/formats), e.g. ['email','landing_page','support_ticket']. Default []." },
        source: { type: "string", enum: ["ai_generated", "manual", "imported"], description: "How this persona was created. Pass 'ai_generated' when saving the output of preview_generate_ai_persona. Default: 'manual'." },
        few_shot_examples: {
          type: "array",
          description: "Array of structured few-shot examples for this persona. Each item: { label?, content, verdict? } where verdict ∈ 'good' | 'bad' | 'borderline'.",
          items: {
            type: "object",
            properties: {
              label: { type: "string" },
              content: { type: "string" },
              verdict: { type: "string", enum: ["good", "bad", "borderline"] },
            },
            required: ["content"],
          },
        },
        ...dryRunParam, ...confirmParam,
      },
      required: ["brand_kit_id", "name", "purpose_type"]
    },
    annotations: writeAnnotation,
  },
  {
    name: "preview_generate_audience_persona",
    title: "Preview Generated Audience Persona",
    description: "READ-ONLY PREVIEW — no database write. Does not require approval in clients that honor readOnlyHint. Runs the AI audience-persona generation against the brand's context and returns the proposed persona for review (source: 'ai_generated'). Nothing is saved. Pass the returned proposed_persona fields to create_audience_persona to save it.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "UUID of the brand kit to generate the persona for." },
        persona_name: { type: "string", description: "Name for the persona (e.g. 'Solo Creator Sarah')." },
        persona_type: { type: "string", enum: ["b2b", "b2c"], description: "Whether this is a B2B or B2C persona." },
        description: { type: "string", description: "Free-form description of who this persona is. The more detail provided, the higher quality the generated persona. Include role, behaviors, pain points, tech usage, and goals." },
      },
      required: ["brand_kit_id", "persona_name", "persona_type", "description"]
    },
    annotations: readOnlyAnnotation,
  },
  {
    name: "preview_generate_ai_persona",
    title: "Preview Generated AI Persona",
    description: "READ-ONLY PREVIEW — no database write. Does not require approval in clients that honor readOnlyHint. Runs the AI persona-config generation against the brand's expression, personality, and governance context and returns the proposed config for review (source: 'ai_generated'). Nothing is saved. Pass the returned proposed_persona fields to create_brand_kit_persona to save it.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "UUID of the brand kit to generate the AI persona for." },
        name: { type: "string", description: "Name for the AI persona (e.g. 'Brand Voice Agent')." },
        purpose_type: { type: "string", enum: ["content_creation", "customer_support", "internal_assistant", "creative_brainstorming", "sales_enablement", "thought_leadership", "community_management", "product_education", "data_analysis", "custom"], description: "Primary function of this AI persona." },
        description: { type: "string", description: "What this AI persona should do, how it should behave, its role in the workflow, and any specific constraints or capabilities it should have." },
      },
      required: ["brand_kit_id", "name", "purpose_type", "description"]
    },
    annotations: readOnlyAnnotation,
  },
  {
    name: "generate_audience_persona",
    title: "Generate Audience Persona (Deprecated, Writes Immediately)",

    description: GENERATE_PREFIX + "DEPRECATED: This tool writes immediately with no preview step and will be removed in a future release. Use preview_generate_audience_persona to review the proposed persona first, then create_audience_persona to save it. Existing integrations will continue to work until the deprecation window closes. (Legacy behavior: AI-generates a target audience persona using brand context and saves it. Costs 1 token. Requires an API key with the 'brand_kit:write' scope.)",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit." },
        persona_name: { type: "string", description: "Name for the audience persona (e.g. 'Marketing Mary', 'Enterprise IT Director')." },
        persona_type: { type: "string", enum: ["b2b", "b2c"], description: "Whether this is a B2B or B2C audience persona." },
        description: { type: "string", description: "Optional additional context to guide persona generation (e.g. specific industry focus, seniority level, use case)." },
        ...confirmParam,
      },
      required: ["brand_kit_id", "persona_name", "persona_type"]
    },
    annotations: writeAnnotation,
  },
  {
    name: "generate_ai_persona",
    title: "Generate AI Persona",
    description: GENERATE_PREFIX + "DEPRECATED: on a committed call this tool WRITES THE PERSONA IMMEDIATELY and charges 1 token — there is no AI preview here. For a preview of the generated content, call preview_generate_ai_persona (no write), then create_brand_kit_persona to save it. Passing dry_run: true to THIS tool returns an echo of what would be written and does not generate, write, or charge anything. (Legacy behavior: AI-generates an AI persona configuration using brand context and saves it. Costs 1 token. Requires an API key with the 'brand_kit:write' scope.)",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit." },
        name: { type: "string", description: "Name for the AI persona (e.g. 'Brand Ambassador', 'Customer Support Agent')." },
        purpose_type: { type: "string", enum: ["content_creation", "customer_support", "internal_assistant", "creative_brainstorming", "sales_enablement", "thought_leadership", "community_management", "product_education", "data_analysis", "custom"], description: "The primary purpose of this AI persona." },
        description: { type: "string", description: "Optional additional context or specific requirements for the persona." },
        base_archetype_name: { type: "string", description: "Optional base archetype name to ground the persona's voice and style." },
        base_archetype_traits: { type: "array", items: { type: "string" }, description: "Optional key traits from the base archetype." },
        target_audience_context: { type: "string", description: "Optional target audience this persona will serve (e.g. 'Marketing Managers - Enterprise')." },
        interaction_contexts: { type: "array", items: { type: "string" }, description: "Optional interaction contexts: formal_meeting, casual_chat, support_ticket, social_media, email, landing_page, documentation." },
        dry_run: { type: "boolean", description: "true = write nothing, generate nothing, charge nothing; returns the fields that would be written plus a pointer to preview_generate_ai_persona for AI-generated content." },
        ...confirmParam,

      },
      required: ["brand_kit_id", "name", "purpose_type"]
    },
    annotations: writeAnnotation,
  },
  // ── Phase 2: Brand Kit Root & Visuals write tools ──────────────────────────
  {
    name: "update_brand_kit",
    title: "Update Brand Kit",
    description: WRITE_GOVERNANCE_PREFIX + "Update the brand kit's root-level metadata: name, description, tagline, website URL, social URLs, and industry details. All fields are optional. Requires an API key with the 'brand_kit:write' scope.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit." },
        name: { type: "string", description: "Brand name." },
        description: { type: "string", description: "Brand description (short)." },
        long_summary: { type: "string", description: "Long-form brand summary (1,000–4,000 chars) typically generated via generate-brand-long-summary." },

        tagline: { type: "string", description: "Brand tagline." },
        website_url: { type: "string", description: "Brand website URL." },
        brand_kit_social_urls: { type: "array", items: { type: "object" }, description: "Array of social media URL objects with platform (string) and url (string)." },
        industry_details: { type: "object", description: "Industry classification details (sector, sub_sector, niche)." },
        og_image_url: { type: "string", description: "Open Graph share image URL for the brand." },
        additional_colors: { type: "array", items: { type: "object" }, description: "Additional brand colors beyond the core palette (array of color objects, e.g. { name, value })." },
        ...dryRunParam, ...confirmParam,
      },
      required: ["brand_kit_id"]
    },
    annotations: writeAnnotation,
  },
  {
    name: "update_brand_kit_visuals",
    title: "Update Brand Visual Identity",
    description: WRITE_GOVERNANCE_PREFIX + "Update the brand kit's visual identity: colors (primary, secondary, accent, background, text, link, custom 1-4), fonts (heading, body, paragraph, sizes, weights, list), spacing, button styles, and logo URLs. All fields are optional. Requires an API key with the 'brand_kit:write' scope.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit." },
        primary_color: { type: "string", description: "Primary brand color (hex)." },
        secondary_color: { type: "string", description: "Secondary brand color (hex)." },
        accent_color: { type: "string", description: "Accent color (hex)." },
        background_color: { type: "string", description: "Background color (hex)." },
        text_primary_color: { type: "string", description: "Primary text color (hex)." },
        text_secondary_color: { type: "string", description: "Secondary text color (hex)." },
        link_color: { type: "string", description: "Link color (hex)." },
        color_scheme: { type: "string", description: "Color scheme name (e.g. 'light', 'dark', 'vibrant')." },
        color_details: { type: "object", description: "Additional color detail metadata." },
        custom_1_color: { type: "string" }, custom_1_name: { type: "string" },
        custom_2_color: { type: "string" }, custom_2_name: { type: "string" },
        custom_3_color: { type: "string" }, custom_3_name: { type: "string" },
        custom_4_color: { type: "string" }, custom_4_name: { type: "string" },
        heading_font: { type: "string", description: "Heading font family." },
        body_font: { type: "string", description: "Body font family." },
        paragraph_font: { type: "string", description: "Paragraph font family." },
        font_sizes: { type: "object", description: "Font size scale object." },
        font_weights: { type: "object", description: "Font weight mappings." },
        fonts_list: { type: "array", items: { type: "object" }, description: "Array of font objects with name and usage." },
        spacing: { type: "object", description: "Spacing scale object." },
        button_styles: { type: "object", description: "Button style configurations." },
        logo_url: { type: "string", description: "Primary logo URL." },
        logo_dark_url: { type: "string", description: "Dark-mode logo URL." },
        favicon_url: { type: "string", description: "Favicon URL." },
        css_custom_properties: { type: "object", description: "Raw :root design tokens dump (CSS custom properties). Typically auto-populated from a website scrape." },
        color_roles: { type: "object", description: "Semantic color roles (primary, secondary, accent, surface, border, text_primary, text_muted, success, error)." },
        font_scale: { type: "object", description: "Font size scale (xs, sm, base, lg, xl, display)." },
        line_heights: { type: "object", description: "Line height scale (heading, body)." },
        letter_spacing: { type: "object", description: "Letter spacing scale (heading, body)." },
        shadow_scale: { type: "object", description: "Box shadow scale (sm, md, lg)." },
        border_radius_scale: { type: "object", description: "Border radius scale (sm, md, lg, full)." },
        spacing_scale: { type: "object", description: "Full spacing scale array [4,8,12,16,24,32,48,64,96]." },
        button_variants: { type: "object", description: "Button variants (primary, secondary, ghost) each with full styles." },
        input_styles: { type: "object", description: "Input field styles." },
        card_styles: { type: "object", description: "Card styles." },
        max_container_width: { type: "string", description: "Max content container width." },
        breakpoints: { type: "object", description: "Responsive breakpoints (mobile, tablet, desktop)." },
        dark_mode_tokens: { type: "object", description: "Dark mode variant of css_custom_properties." },
        ...dryRunParam, ...confirmParam,
      },
      required: ["brand_kit_id"]
    },
    annotations: writeAnnotation,
  },
  {
    name: "get_brand_kit_visuals",
    title: "Get Brand Visual Identity",
    description: "Get the brand kit's visual identity: colors, fonts, spacing, button styles, logo/favicon/OG URLs, semantic color roles, design-token scales, and the server-computed tailwind_config / css_variables_export. Mirrors everything update_brand_kit_visuals can write. Use when generating on-brand designs or exporting design tokens.",
    inputSchema: {
      type: "object",
      properties: { brand_kit_id: { type: "string", description: "The UUID of the brand kit." }, ...fieldsParam },
      required: ["brand_kit_id"]
    },
    annotations: readOnlyAnnotation,
  },
  // ── Phase 3: New table tools ───────────────────────────────────────────────
  {
    name: "get_brand_kit_seo",
    title: "Get Brand SEO",
    description: "Get the brand kit's SEO data: keywords, tags, and suggested keywords. Use when creating SEO-optimized content or analyzing keyword strategy.",
    inputSchema: {
      type: "object",
      properties: { brand_kit_id: { type: "string", description: "The UUID of the brand kit" }, ...fieldsParam },
      required: ["brand_kit_id"]
    },
    annotations: readOnlyAnnotation,
  },
  {
    name: "upsert_brand_kit_seo",
    title: "Update Brand SEO",
    description: WRITE_GOVERNANCE_PREFIX + "Create or update the brand kit's SEO section: keywords, tags, and suggested keywords. All fields are optional. Requires an API key with the 'brand_kit:write' scope.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit." },
        keywords: { type: "array", items: { type: "object" }, description: "Array of keyword objects with keyword (string), volume (number), difficulty (string)." },
        tags: { type: "array", items: { type: "object" }, description: "Array of tag objects." },
        suggested_keywords: { type: "array", items: { type: "object" }, description: "Array of AI-suggested keyword objects." },
        ...dryRunParam, ...confirmParam,
      },
      required: ["brand_kit_id"]
    },
    annotations: writeAnnotation,
  },
  {
    name: "request_social_profile_scrape",
    title: "Request Social Profile Scrape",
    description: WRITE_GOVERNANCE_PREFIX + "Trigger Brand Kit OS to scrape a social profile (the same server-side APIFY/n8n workflow the app UI runs) and populate the brand's social_profiles. You provide the profile URL; the server owns the scrape, formatting, storage, and token charging — agents cannot write profile fields directly. The scrape runs in the BACKGROUND (usually < ~45s) and does not block: do not wait on it. The row is marked 'pending' immediately; after ~90 seconds call get_brand_kit_social_profiles to see status flip to 'active' (or 'error') and read the populated data. 'profile' and 'posts' are separate scrapes. Posts scraping is metered (1 token per 10 posts); the server caps the request to the credits the user can afford (including overage). Only Instagram and Facebook are supported today. Requires an API key with the brand-kit write scope.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit." },
        platform: { type: "string", enum: ["instagram", "facebook"], description: "Social platform (Instagram and Facebook only for now)." },
        profile_type: { type: "string", enum: ["company"], description: "Company profiles only; personal accounts are not tied to brand kits." },
        profile_url: { type: "string", description: "Public URL of the social profile to scrape (required)." },
        scrape_type: { type: "string", enum: ["profile", "posts"], description: "Which scrape to run: 'profile' (profile details — not metered) or 'posts' (recent posts — metered). Default 'profile'." },
        results_limit: { type: "number", description: "Posts-only. Max posts to scrape (default 200). The server caps this to what the user's credits cover." },
        ...dryRunParam, ...confirmParam,
      },
      required: ["brand_kit_id", "platform", "profile_type", "profile_url"],
    },
    annotations: { ...writeAnnotation, openWorldHint: true },
  },

  {
    name: "list_expression_examples",
    title: "List Expression Examples",
    description: "List all expression examples (content samples demonstrating brand voice) for a brand kit. Returns platform, context type, user response, and original content. Use when reviewing voice consistency or finding reference content.",
    inputSchema: {
      type: "object",
      properties: { brand_kit_id: { type: "string", description: "The UUID of the brand kit" } },
      required: ["brand_kit_id"]
    },
    annotations: readOnlyAnnotation,
  },
  {
    name: "create_expression_example",
    title: "Create Expression Example",
    description: WRITE_GOVERNANCE_PREFIX + "Add a new expression example (brand voice content sample) to the brand kit. Requires an API key with the 'brand_kit:write' scope.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit." },
        platform: { type: "string", enum: [...EXPRESSION_EXAMPLE_PLATFORM_VALUES], description: `Closed vocabulary, enforced by a database CHECK constraint. One of: ${EXPRESSION_EXAMPLE_PLATFORM_VALUES.join(", ")}. There is no 'blog' value — use 'other' for blog and website copy. Call list_expression_example_platforms for labels and descriptions.` },
        context_type: { type: "string", enum: [...EXPRESSION_EXAMPLE_CONTEXT_TYPE_VALUES], description: `Closed vocabulary, enforced by a database CHECK constraint. One of: ${EXPRESSION_EXAMPLE_CONTEXT_TYPE_VALUES.join(", ")}. Values like 'headline' and 'cta' are NOT valid. Call list_expression_example_context_types for labels and descriptions.` },

        user_response: { type: "string", description: "The brand-voice content example text." },
        original_content: { type: "string", description: "Optional: the original content being responded to or adapted." },
        platform_metadata: { type: "object", description: "Optional platform-specific metadata (e.g. character limits, hashtags, formatting notes) stored alongside the example." },
        source: { type: "string", enum: ["manual", "n8n", "import"], description: "How this example was created (must match the DB CHECK on expression_examples.source). Default: 'manual'." },
        ...dryRunParam, ...confirmParam,
      },
      required: ["brand_kit_id", "platform", "context_type", "user_response"]
    },
    annotations: writeAnnotation,
  },
  {
    name: "update_expression_example",
    title: "Update Expression Example",
    description: WRITE_GOVERNANCE_PREFIX + "Update an existing expression example (brand voice content sample). Requires the example's UUID. All content fields are optional — only provided fields are updated. Requires an API key with the 'brand_kit:write' scope.",
    inputSchema: {
      type: "object",
      properties: {
        example_id: { type: "string", description: "The UUID of the expression example to update." },
        brand_kit_id: { type: "string", description: "The UUID of the brand kit (for access verification)." },
        platform: { type: "string", enum: [...EXPRESSION_EXAMPLE_PLATFORM_VALUES], description: `Closed vocabulary, enforced by a database CHECK constraint. One of: ${EXPRESSION_EXAMPLE_PLATFORM_VALUES.join(", ")}. There is no 'blog' value — use 'other'.` },
        context_type: { type: "string", enum: [...EXPRESSION_EXAMPLE_CONTEXT_TYPE_VALUES], description: `Closed vocabulary, enforced by a database CHECK constraint. One of: ${EXPRESSION_EXAMPLE_CONTEXT_TYPE_VALUES.join(", ")}. 'headline' and 'cta' are NOT valid.` },

        user_response: { type: "string", description: "The brand-voice content example text." },
        original_content: { type: "string", description: "The original content being responded to or adapted." },
        platform_metadata: { type: "object", description: "Platform-specific metadata (e.g. character limits, hashtags, formatting notes)." },
        source: { type: "string", enum: ["manual", "n8n", "import"], description: "How this example was created (must match the DB CHECK on expression_examples.source)." },
        ...dryRunParam, ...confirmParam,
      },
      required: ["example_id", "brand_kit_id"]
    },
    annotations: writeAnnotation,
  },
  {
    name: "preview_brand_kit_competitor_create",
    title: "Preview Competitor (Read-Only)",
    description: "READ-ONLY PREVIEW — no database write. Does not require approval in clients that honor readOnlyHint. Returns exactly the diff create_brand_kit_competitor would produce, by running that tool's dry-run path; `confirm` is stripped, so this tool cannot write under any arguments. Use it instead of create_brand_kit_competitor with dry_run: true when the client blocks write-annotated tools (\"No approval received\"). By default it scrapes the competitor's live site, which takes time; pass skip_scrape: true for an immediate shape-and-access check that reflects only the fields you supplied. Unlike the section preview_* tools this one still requires the brand_kit:write scope, because building the preview spends a real Firecrawl scrape.",
    inputSchema: {
      type: "object",
      properties: {
        ...competitorWriteProperties,
        skip_scrape: { type: "boolean", description: "Skip the live Firecrawl scrape and return immediately. The preview then reflects only the fields you passed, reports scrape_status 'skipped', and defers visual-identity validation to the commit." },
      },
      required: ["brand_kit_id", "url"]
    },
    annotations: { ...readOnlyAnnotation, openWorldHint: true },
  },
  {
    name: "create_brand_kit_competitor",
    title: "Create Competitor",
    description: "[WRITE TOOL] Two-step confirmation, server-enforced. Send EXACTLY one of these two calls, never both flags together:\n  1) Preview: { dry_run: true, ...args }   — returns a diff. No DB write. This still scrapes the live site, so it is NOT a cheap call; add skip_scrape: true for a fast shape-and-access check.\n  2) Commit:  { confirm: true,  ...args }   — writes to DB. Do NOT include dry_run on this call.\nPassing { dry_run: true, confirm: true } is rejected as a validation_error. Passing neither flag is rejected as confirmation_required.\n\nAdd a new competitor to the brand kit. Before calling, scrape the competitor URL to extract all available fields: brand_colors (hex values), fonts (heading and body typefaces), color_scheme (light or dark), design_framework, tagline, value_propositions, and brand_personality. Also extract social_profiles, typography details, button_styles, and spacing if visible. At least one visual-identity field must be non-empty — populate from the live site or explicitly flag what could not be found and why. The server also runs its own Firecrawl scrape and returns a scrape_status (success | partial | blocked | timeout | no_api_key | no_data | error | skipped). The server read has a hard 60-second limit and a failed read never fails the call on the response so you can tell the user when the scraper failed and the write proceeded with manual fields only. Example commit payload: {\"brand_kit_id\":\"<uuid>\",\"url\":\"https://example.com\",\"name\":\"Example\",\"tagline\":\"Better, faster\",\"brand_colors\":[\"#0a0a0a\",\"#ffffff\"],\"fonts\":[\"Inter\",\"Source Serif\"],\"color_scheme\":\"light\",\"design_framework\":\"custom\",\"social_profiles\":[{\"platform\":\"linkedin\",\"url\":\"https://linkedin.com/company/example\"}],\"typography\":{\"heading\":\"Inter 600 48px\",\"body\":\"Inter 400 16px\"},\"button_styles\":{\"background_color\":\"#0a0a0a\",\"text_color\":\"#ffffff\",\"border_radius\":\"8px\",\"font_weight\":\"600\"},\"spacing\":{\"base_unit\":\"8px\",\"padding\":\"24px\",\"margin\":\"48px\"},\"confirm\":true}. Requires an API key with the brand_kit:write scope.",
    inputSchema: {
      type: "object",
      properties: {
        ...competitorWriteProperties,
        ...dryRunParam, ...confirmParam,
        confirm: { type: "boolean", description: "Set to true to commit the write after the user has approved the dry_run preview. Required when dry_run is false." },
        skip_scrape: { type: "boolean", description: "Skip the live Firecrawl scrape. On a preview (dry_run: true) it returns immediately and defers visual-identity validation. On a commit it is allowed only when you supply at least one visual-identity field (brand_colors, fonts, color_scheme, design_framework, typography, button_styles or logo_url); the row is stored with scrape_status 'skipped'. Use it when a site cannot be read." },
      },
      required: ["brand_kit_id", "url"]
    },
    annotations: { ...writeAnnotation, openWorldHint: true },
  },
  {
    name: "update_brand_kit_competitor",
    title: "Update Competitor",
    description: "[WRITE TOOL] Two-step confirmation, server-enforced. Send EXACTLY one of these two calls, never both flags together:\n  1) Preview: { dry_run: true, ...args }   — returns a diff. No DB write.\n  2) Commit:  { confirm: true,  ...args }   — writes to DB. Do NOT include dry_run on this call.\nPassing { dry_run: true, confirm: true } is rejected as a validation_error. Passing neither flag is rejected as confirmation_required.\n\nUpdate an existing competitor in the brand kit. All fields are optional — only provided fields are updated. When updating visual identity fields, source values from the competitor's live site. Example commit payload: {\"competitor_id\":\"<uuid>\",\"brand_kit_id\":\"<uuid>\",\"social_profiles\":[{\"platform\":\"twitter\",\"url\":\"https://twitter.com/example\"}],\"typography\":{\"heading\":\"Söhne 700 56px\",\"body\":\"Söhne 400 17px\"},\"button_styles\":{\"background_color\":\"#1a73e8\",\"text_color\":\"#ffffff\",\"border_radius\":\"6px\",\"font_weight\":\"500\"},\"spacing\":{\"base_unit\":\"4px\",\"padding\":\"16px\",\"margin\":\"32px\"},\"confirm\":true}. Requires an API key with the brand_kit:write scope.",
    inputSchema: {
      type: "object",
      properties: {
        competitor_id: { type: "string", description: "The UUID of the competitor to update." },
        target_icp: { type: "object", description: "Who the competitor sells to." },
        ownership_status: { type: "string", enum: ["private", "public", "subsidiary", "private_equity_owned", "nonprofit", "unknown"] },
        funding_status: { type: "string" },
        market_position: { type: "string", enum: ["market_leader", "strong_challenger", "niche_specialist", "budget_alternative", "emerging", "unknown"] },
        target_market_overlap: { type: "string", enum: ["high", "medium", "low", "unknown"] },
        last_verified_at: { type: "string", description: "ISO date the facts were last checked. Set automatically when sources are sent." },
        pricing_summary: { type: "string", description: "Short summary of the competitor's pricing." },
        customer_count_claim: { type: "string", description: "Customer count as the competitor states it, e.g. \"10,000+ teams\"." },
        competitor_source: { type: "string", enum: [...COMPETITOR_SOURCE_VALUES], description: COMPETITOR_SOURCE_DESCRIPTION },
        competes_with_product_ids: { type: "array", items: { type: "string" }, description: COMPETES_WITH_DESCRIPTION },
        sources: { type: "array", description: "Where these facts came from.", items: { type: "object", properties: { url: { type: "string" }, retrieved_at: { type: "string" } }, required: ["url"] } },
        brand_kit_id: { type: "string", description: "The UUID of the brand kit (for access verification)." },
        name: { type: "string" },
        url: { type: "string" },
        logo_url: { type: "string" },
        short_description: { type: "string", description: "Concise competitor summary, 150–300 characters." },
        long_description: { type: "string", description: "Detailed competitor analysis, 1,000–4,000 characters." },
        intelligence_notes: { type: "string", description: INTELLIGENCE_NOTES_DESCRIPTION },

        description: { type: "string", description: "DEPRECATED alias for short_description. Prefer short_description." },
        tagline: { type: "string" },
        value_propositions: { type: "array", items: { type: "string" } },
        brand_personality: { type: "object" },
        brand_colors: { type: "array", items: { type: "string" } },
        fonts: { type: "array", items: { type: "string" } },
        color_scheme: { type: "string" },
        design_framework: { type: "string" },
        social_profiles: {
          type: "array",
          description: "Competitor social profiles linked from the live site.",
          items: {
            type: "object",
            properties: {
              platform: { type: "string", description: "Social platform name, e.g. 'linkedin', 'twitter', 'instagram'." },
              url: { type: "string", description: "Full URL of the social profile." },
            },
            required: ["platform", "url"],
          },
        },
        typography: {
          type: "object",
          description: "Typography usage observed on the competitor's site.",
          properties: {
            heading: { type: "string", description: "Heading typeface and sizing notes." },
            body: { type: "string", description: "Body typeface and sizing notes." },
          },
        },
        button_styles: {
          type: "object",
          description: "CTA button appearance observed on the competitor's site.",
          properties: {
            background_color: { type: "string", description: "Button background color (hex or token)." },
            text_color: { type: "string", description: "Button text color (hex or token)." },
            border_radius: { type: "string", description: "Button corner radius (e.g. '8px', 'full')." },
            font_weight: { type: "string", description: "Button font weight (e.g. '500', 'bold')." },
          },
        },
        spacing: {
          type: "object",
          description: "Layout spacing conventions observed on the competitor's site.",
          properties: {
            base_unit: { type: "string", description: "Base spacing unit (e.g. '4px', '8px')." },
            padding: { type: "string", description: "Typical container padding." },
            margin: { type: "string", description: "Typical section margin." },
          },
        },
        color_roles: { type: "object", description: "Semantic color roles." },
        font_scale: { type: "object", description: "Font size scale (xs, sm, base, lg, xl, display)." },
        line_heights: { type: "object", description: "Line height scale." },
        letter_spacing: { type: "object", description: "Letter spacing scale." },
        shadow_scale: { type: "object", description: "Box shadow scale." },
        border_radius_scale: { type: "object", description: "Border radius scale." },
        input_styles: { type: "object", description: "Input field styles." },
        card_styles: { type: "object", description: "Card styles." },
        nav_styles: { type: "object", description: "Navigation styles." },
        max_container_width: { type: "string", description: "Max content container width." },
        breakpoints: { type: "object", description: "Responsive breakpoints." },
        dark_mode_support: { type: "boolean", description: "Whether the site offers dark mode." },
        gradient_usage: { type: "string", description: "Note on gradient usage observed on the site." },
        animation_style: { type: "string", description: "Observed animation style: 'minimal' | 'smooth' | 'aggressive' | 'none'." },
        ...dryRunParam, ...confirmParam,
        confirm: { type: "boolean", description: "Set to true to commit the write after the user has approved the dry_run preview. Required when dry_run is false." },
      },
      required: ["competitor_id", "brand_kit_id"]
    },
    annotations: writeAnnotation,
  },
  {
    name: "update_logo_asset",
    title: "Update Logo Asset Metadata",
    description: WRITE_GOVERNANCE_PREFIX + "Update an existing logo asset: its metadata (label, description, usage guidelines, default status, sort order) and, with url, its image. A new url is downloaded and stored in the brand kit's own storage; a URL that does not serve an image (for example a dead link returning 404) is refused. Requires an API key with the 'brand_kit:write' scope.",
    inputSchema: {
      type: "object",
      properties: {
        asset_id: { type: "string", description: "The UUID of the logo asset to update." },
        brand_kit_id: { type: "string", description: "The UUID of the brand kit (for access verification)." },
        url: { type: "string", description: "Replacement image: a public URL, or a data: URL. Downloaded and stored in the kit's own storage." },
        label: { type: "string", description: "Display label for the asset." },
        description: { type: "string", description: "Short description." },
        long_description: { type: "string", description: "Detailed description of the asset." },
        usage_guidelines: { type: "string", description: "When and how to use this asset." },
        is_default: { type: "boolean", description: "Whether this is the default logo." },
        sort_order: { type: "integer", description: "Display sort order." },
        ...dryRunParam, ...confirmParam,
      },
      required: ["asset_id", "brand_kit_id"]
    },
    annotations: writeAnnotation,
  },
  {
    name: "create_logo_asset",
    title: "Create Logo Asset",
    description: WRITE_GOVERNANCE_PREFIX + "Add a logo asset to the brand kit's logo library from a publicly reachable image URL (or a data: URL). The server downloads the image and stores it in the kit's own storage, so the kit does not depend on the source site keeping the file; a URL that does not serve an image (for example a dead link returning 404) is refused. Use update_logo_asset afterwards to refine metadata or replace the image. Requires an API key with the 'brand_kit:write' scope.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit." },
        label: { type: "string", description: "Display label for the asset (e.g. 'Primary logo — dark')." },
        url: { type: "string", description: "Publicly reachable image URL for the logo." },
        asset_key: { type: "string", description: "Stable machine key (e.g. 'primary-dark'); defaults to a slugified label. Built-in slots: 'logo', 'favicon', 'og_image'. Their spellings ('og-image', 'primary-logo') fill the slot instead of adding a card; a filled slot is refused, so replace it with update_logo_asset." },
        file_type: { type: "string", description: "MIME type of the image. Defaults to 'image/png'." },
        description: { type: "string", description: "Short description." },
        long_description: { type: "string", description: "Detailed description of the asset." },
        usage_guidelines: { type: "string", description: "When and how to use this asset." },
        is_default: { type: "boolean", description: "Whether this is the default logo." },
        sort_order: { type: "integer", description: "Display sort order." },
        ...dryRunParam, ...confirmParam,
      },
      required: ["brand_kit_id", "label", "url"]
    },
    annotations: writeAnnotation,
  },
  {
    name: "list_compliance_standards",
    title: "List Compliance Standards",
    description: "List the library of compliance standards available to attach to a brand kit's governance section (GDPR, CCPA, HIPAA, etc.) plus any custom standards the user has previously added. Use this BEFORE calling upsert_brand_kit_governance with compliance_selections so each selection includes a valid standard_id and name. Returns: id, name, full_name, description, region, category, is_library, website_url.",
    inputSchema: { type: "object", properties: {}, required: [] },
    annotations: readOnlyAnnotation,
  },
  {
    name: "get_disclosure_diligence_questions",
    title: "Get AI Disclosure Diligence Questions",
    description: "Return the three sets of AI-diligence questions (creation, transparency, deployment) the user should answer before generating disclosure statements. Use this to drive an interactive Q&A in chat: ask the user each question, collect answers, then call generate_disclosure_statement per section. The answers and generated statements both go into upsert_brand_kit_governance.disclosure_statements.",
    inputSchema: { type: "object", properties: {}, required: [] },
    annotations: readOnlyAnnotation,
  },
  {
    name: "generate_disclosure_statement",
    title: "Generate AI Disclosure Statement",
    description: GENERATE_PREFIX + "Generate a single AI-diligence disclosure statement (creation, transparency, OR deployment) from the user's answers to that section's questions. Costs 1 token. Returns { statement, category } — merge into disclosure_statements[category] and the matching answers into disclosure_statements.answers[category] before calling upsert_brand_kit_governance. Requires an API key with the 'brand_kit:write:governance' scope.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit." },
        category: { type: "string", enum: ["creation", "transparency", "deployment"], description: "Which diligence category this statement covers." },
        answers: {
          type: "object",
          description: "Map of question id (q0, q1, q2) to the user's answer text. Get the questions via get_disclosure_diligence_questions.",
          additionalProperties: { type: "string" },
        },
        ...dryRunParam, ...confirmParam,
      },
      required: ["brand_kit_id", "category", "answers"],
    },
    annotations: writeAnnotation,
  },
  {
    name: "delete_brand_kit_product",
    title: "Delete Brand Product",
    description: WRITE_GOVERNANCE_PREFIX + "Permanently delete a product/service from the brand kit. Call get_brand_kit_products first to find the product_id. Requires an API key with the 'brand_kit:write' scope.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit." },
        product_id: { type: "string", description: "The UUID of the product to delete." },
        ...dryRunParam, ...confirmParam,
      },
      required: ["brand_kit_id", "product_id"],
    },
    annotations: deleteAnnotation,
  },
  {
    name: "delete_brand_kit_competitor",
    title: "Delete Competitor",
    description: WRITE_GOVERNANCE_PREFIX + "Permanently delete a competitor from the brand kit. Call get_brand_kit_competitors first to find the competitor_id. Requires an API key with the 'brand_kit:write' scope.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit." },
        competitor_id: { type: "string", description: "The UUID of the competitor to delete." },
        ...dryRunParam, ...confirmParam,
      },
      required: ["brand_kit_id", "competitor_id"],
    },
    annotations: deleteAnnotation,
  },
  {
    name: "delete_audience_persona",
    title: "Delete Audience Persona",
    description: WRITE_GOVERNANCE_PREFIX + "Permanently delete an audience persona from the brand kit. Call get_brand_kit_audience first to find the persona_id. Requires an API key with the 'brand_kit:write' scope.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit." },
        persona_id: { type: "string", description: "The UUID of the audience persona to delete." },
        ...dryRunParam, ...confirmParam,
      },
      required: ["brand_kit_id", "persona_id"],
    },
    annotations: deleteAnnotation,
  },
  {
    name: "delete_brand_kit_persona",
    title: "Delete AI Persona",
    description: WRITE_GOVERNANCE_PREFIX + "Permanently delete an AI persona from the brand kit. Call get_brand_kit_personas first to find the persona_id. Requires an API key with the 'brand_kit:write' scope.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit." },
        persona_id: { type: "string", description: "The UUID of the AI persona to delete." },
        ...dryRunParam, ...confirmParam,
      },
      required: ["brand_kit_id", "persona_id"],
    },
    annotations: deleteAnnotation,
  },
  {
    name: "delete_expression_example",
    title: "Delete Expression Example",
    description: WRITE_GOVERNANCE_PREFIX + "Permanently delete an expression example from the brand kit. Call list_expression_examples first to find the example_id. Requires an API key with the 'brand_kit:write' scope.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit." },
        example_id: { type: "string", description: "The UUID of the expression example to delete." },
        ...dryRunParam, ...confirmParam,
      },
      required: ["brand_kit_id", "example_id"],
    },
    annotations: deleteAnnotation,
  },
  {
    name: "delete_logo_asset",
    title: "Delete Logo Asset",
    description: WRITE_GOVERNANCE_PREFIX + "Permanently delete a logo asset from the brand kit. Call list_logo_assets first to find the asset_id. Requires an API key with the 'brand_kit:write' scope.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit." },
        asset_id: { type: "string", description: "The UUID of the logo asset to delete." },
        ...dryRunParam, ...confirmParam,
      },
      required: ["brand_kit_id", "asset_id"],
    },
    annotations: deleteAnnotation,
  },
  {
    name: "delete_knowledge_file",
    title: "Delete Knowledge File",
    description: WRITE_GOVERNANCE_PREFIX + "Permanently delete a knowledge file (row + stored object) from the brand kit. Call list_knowledge_files first to find the file_id. Requires an API key with the 'brand_kit:write' scope.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit the file belongs to." },
        file_id: { type: "string", description: "The UUID of the knowledge file to delete." },
        ...dryRunParam, ...confirmParam,
      },
      required: ["brand_kit_id", "file_id"],
    },
    annotations: deleteAnnotation,
  },
  {
    name: "get_brand_kit_customers",
    title: "Get Current Customers",
    description: "Returns the brand kit's current customer company profiles — real, existing customers described at the company level (category, business model, size, positioning, why they bought, evidence). For person-level personas use get_brand_kit_audience instead.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit." },
        ...fieldsParam,
      },
      required: ["brand_kit_id"],
    },
    annotations: readOnlyAnnotation,
  },
  {
    name: "get_brand_kit_company_icps",
    title: "Get Company ICPs",
    description: "Returns the brand kit's Ideal Company Profiles — company archetypes the brand should sell to (defining traits, buying triggers, objections, decision makers, commercial upside, representative customers). These are archetypes, not named accounts.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit." },
        ...fieldsParam,
      },
      required: ["brand_kit_id"],
    },
    annotations: readOnlyAnnotation,
  },
  {
    name: "analyze_customer_base",
    title: "Analyze Customer Base",
    description: "Reads the brand kit's current customers as a pattern rather than a list: how the base concentrates by category, business model, company size and market (counts plus percentage share), how many customers have a verbatim quote or a recorded reason they buy, and where the stated Ideal Company Profiles disagree with who actually buys. Use before writing positioning, case studies or an ICP.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit." },
      },
      required: ["brand_kit_id"],
    },
    annotations: readOnlyAnnotation,
  },
  {
    name: "suggest_lookalike_companies",
    title: "Suggest Lookalike Companies",
    description: "Returns companies named alongside the brand kit's current customers on those customers' own sites, excluding companies already recorded as customers — a sourced prospecting list. Add one with scrape_customer_profile or create_customer_profile.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit." },
      },
      required: ["brand_kit_id"],
    },
    annotations: readOnlyAnnotation,
  },

  {
    name: "create_customer_profile",
    title: "Create Current Customer",
    description: WRITE_GOVERNANCE_PREFIX + "Create a current customer company profile. `name` is required; every other field is optional. Multi-value fields accept an array of strings; a single string is coerced to a one-item array. Requires an API key with the 'brand_kit:write' (or 'brand_kit:write:audience') scope.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit." },
        name: { type: "string", description: "The customer's company name." },
        website_url: { type: "string" },
        logo_url: { type: "string" },
        one_line_description: { type: "string", description: "One sentence describing what this company does." },
        description: { type: "string" },
        category: { type: "string" },
        sub_category: { type: "string" },
        business_model: { type: "array", items: { type: "string" }, description: "e.g. DTC, Subscription, B2B / Wholesale, SaaS." },
        company_size: { type: "array", items: { type: "string" }, description: "e.g. '11-50 employees'." },
        revenue_range: { type: "string", description: "e.g. '$1M - $10M'." },
        geography: { type: "array", items: { type: "string" } },
        positioning: { type: "string" },
        differentiators: { type: "array", items: { type: "string" } },
        buying_triggers: { type: "array", items: { type: "string" } },
        pain_points: { type: "array", items: { type: "string" } },
        objections: { type: "array", items: { type: "string" } },
        decision_makers: { type: "array", items: { type: "string" } },
        fit_rationale: { type: "string", description: "Why this company is a good fit for the brand." },
        evidence_sources: { type: "array", items: { type: "string" }, description: "Where this customer is evidenced (logo wall, case study, testimonial)." },
        relationship_status: { type: "string", description: "Active customer, Pilot / trial, Churned, or Prospect." },
        ...CUSTOMER_EVIDENCE_PROPS,
        is_primary: { type: "boolean", description: "Whether this is a flagship customer. Default false." },
        source: { type: "string", description: "'manual', 'extracted', or 'ai_generated'. Default 'manual'." },
        ...dryRunParam, ...confirmParam,
      },
      required: ["brand_kit_id", "name"],
    },
    annotations: writeAnnotation,
  },
  {
    name: "update_customer_profile",
    title: "Update Current Customer",
    description: WRITE_GOVERNANCE_PREFIX + "Update an existing current customer company profile. Requires the customer's UUID from get_brand_kit_customers. Only provided fields are updated. Requires an API key with the 'brand_kit:write' (or 'brand_kit:write:audience') scope.",
    inputSchema: {
      type: "object",
      properties: {
        associations: ASSOCIATIONS_SCHEMA,
        customer_id: { type: "string", description: "The UUID of the customer profile to update." },
        brand_kit_id: { type: "string", description: "The UUID of the brand kit (for access verification)." },
        name: { type: "string" },
        website_url: { type: "string" },
        logo_url: { type: "string" },
        one_line_description: { type: "string" },
        description: { type: "string" },
        category: { type: "string" },
        sub_category: { type: "string" },
        business_model: { type: "array", items: { type: "string" } },
        company_size: { type: "array", items: { type: "string" } },
        revenue_range: { type: "string" },
        geography: { type: "array", items: { type: "string" } },
        positioning: { type: "string" },
        differentiators: { type: "array", items: { type: "string" } },
        buying_triggers: { type: "array", items: { type: "string" } },
        pain_points: { type: "array", items: { type: "string" } },
        objections: { type: "array", items: { type: "string" } },
        decision_makers: { type: "array", items: { type: "string" } },
        fit_rationale: { type: "string" },
        evidence_sources: { type: "array", items: { type: "string" } },
        relationship_status: { type: "string" },
        ...CUSTOMER_EVIDENCE_PROPS,
        is_primary: { type: "boolean" },
        source: { type: "string" },
        ...dryRunParam, ...confirmParam,
      },
      required: ["customer_id", "brand_kit_id"],
    },
    annotations: writeAnnotation,
  },
  {
    name: "delete_customer_profile",
    title: "Delete Current Customer",
    description: WRITE_GOVERNANCE_PREFIX + "Permanently delete a current customer company profile. Two-step: call with dry_run: true to preview, then again with confirm: true (omit dry_run) to delete. Requires an API key with the 'brand_kit:write' (or 'brand_kit:write:audience') scope.",
    inputSchema: {
      type: "object",
      properties: {
        customer_id: { type: "string", description: "The UUID of the customer profile to delete." },
        brand_kit_id: { type: "string", description: "The UUID of the brand kit (for access verification)." },
        ...dryRunParam, ...confirmParam,
      },
      required: ["customer_id", "brand_kit_id"],
    },
    annotations: deleteAnnotation,
  },
  {
    name: "create_company_icp",
    title: "Create Company ICP",
    description: WRITE_GOVERNANCE_PREFIX + "Create an Ideal Company Profile (a company archetype, not a named account). `name` is the archetype label, e.g. 'Founder-Led Purity Challenger'. Requires an API key with the 'brand_kit:write' (or 'brand_kit:write:audience') scope.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit." },
        name: { type: "string", description: "Archetype label for this ideal company profile." },
        one_line_description: { type: "string" },
        description: { type: "string" },
        category: { type: "string" },
        sub_category: { type: "string" },
        business_model: { type: "array", items: { type: "string" } },
        company_size: { type: "array", items: { type: "string" } },
        revenue_range: { type: "string" },
        geography: { type: "array", items: { type: "string" } },
        positioning: { type: "string" },
        differentiators: { type: "array", items: { type: "string" } },
        buying_triggers: { type: "array", items: { type: "string" } },
        pain_points: { type: "array", items: { type: "string" } },
        objections: { type: "array", items: { type: "string" } },
        decision_makers: { type: "array", items: { type: "string" } },
        commercial_upside: { type: "string", description: "The commercial value of winning this archetype." },
        fit_rationale: { type: "string" },
        evidence_sources: { type: "array", items: { type: "string" } },
        representative_customers: { type: "array", items: { type: "string" }, description: "Existing customers that exemplify this archetype." },
        employee_min: { type: "integer", description: "Smallest headcount this archetype covers. Scored alongside company_size." },
        employee_max: { type: "integer", description: "Largest headcount; must be >= employee_min." },
        anti_icp: { type: "object", description: "Who this ICP is NOT. Example: { summary: 'Not agencies', exclusions: ['agency', 'franchise'] }. A customer whose name, category, business model or geography contains an exclusion scores 0 against this ICP.", properties: { summary: { type: "string" }, exclusions: { type: "array", items: { type: "string" } } } },
        signals: { type: "object", description: "Structured buying signals. Example: { buying_signals: ['hiring a CMO'], timing_triggers: ['new funding'], negative_signals: ['recent replatform'] }.", properties: { buying_signals: { type: "array", items: { type: "string" } }, timing_triggers: { type: "array", items: { type: "string" } }, negative_signals: { type: "array", items: { type: "string" } } } },
        is_primary: { type: "boolean" },
        source: { type: "string", description: "'manual', 'extracted', or 'ai_generated'. Default 'manual'." },
        ...dryRunParam, ...confirmParam,
      },
      required: ["brand_kit_id", "name"],
    },
    annotations: writeAnnotation,
  },
  {
    name: "update_company_icp",
    title: "Update Company ICP",
    description: WRITE_GOVERNANCE_PREFIX + "Update an existing Ideal Company Profile. Every write rescores fit for the whole kit synchronously and returns fit_recomputed. Requires the ICP's UUID from get_brand_kit_company_icps. Only provided fields are updated. Requires an API key with the 'brand_kit:write' (or 'brand_kit:write:audience') scope.",
    inputSchema: {
      type: "object",
      properties: {
        icp_id: { type: "string", description: "The UUID of the ideal company profile to update." },
        brand_kit_id: { type: "string", description: "The UUID of the brand kit (for access verification)." },
        name: { type: "string" },
        one_line_description: { type: "string" },
        description: { type: "string" },
        category: { type: "string" },
        sub_category: { type: "string" },
        business_model: { type: "array", items: { type: "string" } },
        company_size: { type: "array", items: { type: "string" } },
        revenue_range: { type: "string" },
        geography: { type: "array", items: { type: "string" } },
        positioning: { type: "string" },
        differentiators: { type: "array", items: { type: "string" } },
        buying_triggers: { type: "array", items: { type: "string" } },
        pain_points: { type: "array", items: { type: "string" } },
        objections: { type: "array", items: { type: "string" } },
        decision_makers: { type: "array", items: { type: "string" } },
        commercial_upside: { type: "string" },
        fit_rationale: { type: "string" },
        evidence_sources: { type: "array", items: { type: "string" } },
        representative_customers: { type: "array", items: { type: "string" } },
        employee_min: { type: "integer", description: "Smallest headcount this archetype covers. Scored alongside company_size." },
        employee_max: { type: "integer", description: "Largest headcount; must be >= employee_min." },
        anti_icp: { type: "object", description: "Who this ICP is NOT. Example: { summary: 'Not agencies', exclusions: ['agency', 'franchise'] }. A customer whose name, category, business model or geography contains an exclusion scores 0 against this ICP.", properties: { summary: { type: "string" }, exclusions: { type: "array", items: { type: "string" } } } },
        signals: { type: "object", description: "Structured buying signals. Example: { buying_signals: ['hiring a CMO'], timing_triggers: ['new funding'], negative_signals: ['recent replatform'] }.", properties: { buying_signals: { type: "array", items: { type: "string" } }, timing_triggers: { type: "array", items: { type: "string" } }, negative_signals: { type: "array", items: { type: "string" } } } },
        is_primary: { type: "boolean" },
        source: { type: "string" },
        ...dryRunParam, ...confirmParam,
      },
      required: ["icp_id", "brand_kit_id"],
    },
    annotations: writeAnnotation,
  },
  {
    name: "delete_company_icp",
    title: "Delete Company ICP",
    description: WRITE_GOVERNANCE_PREFIX + "Permanently delete an Ideal Company Profile. Two-step: call with dry_run: true to preview, then again with confirm: true (omit dry_run) to delete. Requires an API key with the 'brand_kit:write' (or 'brand_kit:write:audience') scope.",
    inputSchema: {
      type: "object",
      properties: {
        icp_id: { type: "string", description: "The UUID of the ideal company profile to delete." },
        brand_kit_id: { type: "string", description: "The UUID of the brand kit (for access verification)." },
        ...dryRunParam, ...confirmParam,
      },
      required: ["icp_id", "brand_kit_id"],
    },
    annotations: deleteAnnotation,
  },
  {
    name: "create_brand_kit_from_url",
    title: "Create Brand Kit From URL",
    description: WRITE_GOVERNANCE_PREFIX + "Create a brand new brand kit from a website URL, the same flow as 'Extract from URL' in the app. Scrapes the site for name, description, summary, colors, typography, logo and social profiles, then, in the background, reads its product, platform and pricing pages (products: false skips them) and enriches the kit with competitors, target audience personas, company ICPs and current customers. Charges 1 credit for the extraction, 1 per product page read (up to 7), and 1 credit per competitor and per AI enrichment step. Enrichment is bounded by the account's plan: categories the plan does not include are skipped without spending a credit, so a free account's kit costs less and contains less. Steps are also skipped automatically when the account runs out of credits. The response reports the plan it ran under. Two-step: call with dry_run: true to show what will be created, then again with confirm: true (omit dry_run). Requires an API key with the 'brand_kit:write' scope.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "Public website URL of the brand, e.g. 'https://www.example.com'." },
        name: { type: "string", description: "Optional brand kit name. Defaults to the brand name found on the site." },
        enrich: { type: "boolean", description: "Run the background enrichment (competitors, personas, company ICPs, customers). Default true." },
        products: { type: "boolean", description: "Read product and pricing pages. Default true." },
        ...dryRunParam, ...confirmParam,
      },
      required: ["url"],
    },
    annotations: { ...writeAnnotation, openWorldHint: true },
  },
  {
    name: "discover_brand_kit_competitors",
    title: "Discover Competitors",
    description: "Find up to 10 competitor candidates for a brand kit. Read-only: nothing is written and no credits are spent. Each candidate returns name, url, logo_url and a short reason. Provider 'ai' works on every plan; provider 'semrush' requires a paid plan and returns organic-search competitors. Present the candidate list to the user and let them choose before calling accept_brand_kit_competitors — adding a competitor costs 1 credit each.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit." },
        provider: { type: "string", enum: ["ai", "semrush"], description: "Discovery source. Defaults to 'ai'." },
        limit: { type: "number", description: "Maximum candidates to return (1-10). Defaults to 10." },
      },
      required: ["brand_kit_id"],
    },
    annotations: { ...readOnlyAnnotation, openWorldHint: true },
  },
  {
    name: "accept_brand_kit_competitors",
    title: "Accept Competitors",
    description: WRITE_GOVERNANCE_PREFIX + "Add competitors returned by discover_brand_kit_competitors to the brand kit and enrich each one from its live site. Charges 1 credit per competitor, maximum 10 per call. Two-step: call with dry_run: true to preview the exact competitors and credit cost, then again with confirm: true (omit dry_run) after the user approves. Requires an API key with the 'brand_kit:write' (or 'brand_kit:write:competitors') scope.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit." },
        competitors: {
          type: "array",
          description: "Competitors to add, at most 10. Use the candidates returned by discover_brand_kit_competitors unchanged.",
          items: {
            type: "object",
            properties: {
              name: { type: "string", description: "Competitor name." },
              url: { type: "string", description: "Competitor website URL." },
              logo_url: { type: "string", description: "Competitor logo image URL, when known." },
            },
            required: ["url"],
          },
        },
        ...dryRunParam, ...confirmParam,
      },
      required: ["brand_kit_id", "competitors"],
    },
    annotations: { ...writeAnnotation, openWorldHint: true },
  },
  {
    name: "scrape_brand_kit_reviews",
    title: "Scrape Review Sites",
    description: WRITE_GOVERNANCE_PREFIX + "Import public reviews for the brand (or one of its competitors) from G2, TrustRadius, Capterra, Gartner and Trustpilot in a single run, saving one review-site card per platform found. Charges 1 credit per 10 reviews saved, rounded up, and imports at most 100 reviews. Two-step: call with dry_run: true to show the query, platforms and maximum credit cost, then again with confirm: true (omit dry_run) after the user approves. Competitor runs ignore sort/star filters and always import the first 100 most recent reviews. Requires an API key with the 'brand_kit:write' (or 'brand_kit:write:competitors') scope.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit." },
        query: { type: "string", description: "Company name, domain, or a direct review-page URL. Defaults to the brand kit website." },
        platforms: {
          type: "array",
          items: { type: "string", enum: ["g2", "trustradius", "capterra", "gartner", "trustpilot"] },
          description: "Leave empty for all platforms; otherwise provide at least two.",
        },
        sort: { type: "string", enum: ["most_recent", "most_helpful", "highest_rated", "lowest_rated"], description: "Review sort order. Defaults to 'most_recent'." },
        star_ratings: { type: "array", items: { type: "string", enum: ["1", "2", "3", "4", "5"] }, description: "Leave empty for all ratings." },
        competitor_id: { type: "string", description: "Import reviews for this competitor instead of the brand. Sort and star filters are ignored." },
        ...dryRunParam, ...confirmParam,
      },
      required: ["brand_kit_id"],
    },
    annotations: { ...writeAnnotation, openWorldHint: true },
  },
  {
    name: "scrape_brand_kit_social_profile",
    title: "Scrape Social Profile",
    description: WRITE_GOVERNANCE_PREFIX + "Scrape a public social profile (Instagram, LinkedIn, Facebook, TikTok, YouTube or X) for the brand kit. scrape_type 'profile' returns the normalized profile immediately and charges 1 credit. scrape_type 'posts' starts a background run, charges 1 credit per 10 posts collected (rounded up) and returns a scrape_run_id — poll get_brand_kit_social_scrape_run until status is 'succeeded', then read results with list_brand_kit_social_posts. Two-step: call with dry_run: true to show the platform, target and credit estimate, then again with confirm: true (omit dry_run) after the user approves. Requires an API key with the 'brand_kit:write' (or 'brand_kit:write:social_profiles') scope.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit." },
        platform: { type: "string", enum: ["instagram", "linkedin", "facebook", "tiktok", "youtube", "twitter"], description: "Social platform to scrape." },
        profile_url: { type: "string", description: "Public profile URL to scrape." },
        profile_type: { type: "string", enum: ["company"], description: "Company profiles only." },
        scrape_type: { type: "string", enum: ["profile", "posts"], description: "'profile' for profile metadata (synchronous), 'posts' for recent posts (background run). Defaults to 'profile'." },
        results_limit: { type: "number", description: "Maximum posts to collect when scrape_type is 'posts' (1-200). Defaults to 50." },
        ...dryRunParam, ...confirmParam,
      },
      required: ["brand_kit_id", "platform", "profile_url"],
    },
    annotations: { ...writeAnnotation, openWorldHint: true },
  },
  {
    name: "get_brand_kit_social_scrape_run",
    title: "Get Social Scrape Run",
    description: "Check the status of background social scrape runs for a brand kit. Returns platform, scrape kind, status ('pending', 'running', 'succeeded', 'failed', 'timed_out'), items collected, credits spent and any error message. Omit scrape_run_id to list the 10 most recent runs. Read-only: no credits are spent.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit." },
        scrape_run_id: { type: "string", description: "The UUID returned by scrape_brand_kit_social_profile. Omit to list recent runs." },
      },
      required: ["brand_kit_id"],
    },
    annotations: readOnlyAnnotation,
  },
  {
    name: "list_brand_kit_social_posts",
    title: "List Social Posts",
    description: "List social posts collected for a brand kit, newest first. Returns caption, post type, hashtags, mentions, engagement metrics and the post URL for each. Use this after a 'posts' scrape run succeeds to analyze content themes and voice. Read-only: no credits are spent.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit." },
        platform: { type: "string", enum: ["instagram", "linkedin", "facebook", "tiktok", "youtube", "twitter"], description: "Filter to one platform. Omit for all platforms." },
        limit: { type: "number", description: "Maximum posts to return (1-100). Defaults to 25." },
      },
      required: ["brand_kit_id"],
    },
    annotations: readOnlyAnnotation,
  },
  {
    name: "scrape_brand_kit_website",
    title: "Scrape Brand Website",
    description: WRITE_GOVERNANCE_PREFIX + "Scrape the brand's own website and store the raw result against the brand kit — the same scrape the app's 'Extract from URL' flow runs. This stored scrape is the input that detect_brand_kit_customers and detect_target_audiences read, so run it first when either reports 'no_website_scrape'. Charges 1 credit. Two-step: call with dry_run: true to show the URL and cost, then again with confirm: true (omit dry_run). Requires an API key with the 'brand_kit:write' (or 'brand_kit:write:core') scope.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit the scrape is stored against." },
        url: { type: "string", description: "Public URL to scrape (website: required; products: defaults to the kit's site)." },
        ...dryRunParam, ...confirmParam,
      },
      required: ["brand_kit_id", "url"],
    },
    annotations: { ...writeAnnotation, openWorldHint: true },
  },
  {
    name: "scrape_brand_kit_products",
    title: "Scrape Products and Pricing",
    description: WRITE_GOVERNANCE_PREFIX + "Read the brand's product, platform and pricing pages and save each offering with its kind (platform, product, module, add-on, solution, service) and what it is part of, as the site states them. The same products path as the app's 'Products and pricing' option. Names that fail a check go to the review queue. Charges 1 credit per page read, at most 7. Runs in the background and returns run_id. Two-step: dry_run: true, then confirm: true. Requires the 'brand_kit:write' (or 'brand_kit:write:products') scope.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit." },
        url: { type: "string", description: "Optional site to read; defaults to the kit's website." },
        ...dryRunParam, ...confirmParam,
      },
      required: ["brand_kit_id"],
    },
    annotations: { ...writeAnnotation, openWorldHint: true },
  },
  {
    name: "detect_target_audiences",
    title: "Detect Target Audiences",
    description: GENERATE_PREFIX + "Propose distinct target audiences for the brand from its stored website scrape and brand kit content — the app's 'Detect audiences' action. Creates nothing: it returns candidates for the user to choose from. Charges 1 credit. Two-step: call with dry_run: true, then confirm: true (omit dry_run). After the user picks, create each persona with create_audience_persona and fill it out with enrich_audience_persona. Requires an API key with the 'brand_kit:write' (or 'brand_kit:write:audience') scope.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit." },
        seed_text: { type: "string", description: "Optional hint to steer detection, e.g. 'focus on enterprise buyers'." },
        ...dryRunParam, ...confirmParam,
      },
      required: ["brand_kit_id"],
    },
    annotations: writeAnnotation,
  },
  {
    name: "generate_target_audience",
    title: "Generate Target Audience Persona (Draft First)",
    description: GENERATE_PREFIX + "Generate one full target audience persona from the brand kit — the app's 'Generate with AI' action on the Target audience card. By default nothing is saved: show the returned personaDraft to the user and write it with create_audience_persona, or pass persist: true to save it immediately. Charges 1 credit. Two-step: call with dry_run: true, then confirm: true (omit dry_run). Requires an API key with the 'brand_kit:write' (or 'brand_kit:write:audience') scope.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit." },
        persona_type: { type: "string", enum: ["b2b", "b2c"], description: "Selling motion. Defaults to 'b2b'." },
        inputs: { type: "object", description: "Optional seed values, e.g. { persona_name: 'Ops Olivia', description: 'Runs fulfilment for a mid-market DTC brand' }." },
        persist: { type: "boolean", description: "Save the persona immediately instead of returning a draft. Defaults to false." },
        ...dryRunParam, ...confirmParam,
      },
      required: ["brand_kit_id"],
    },
    annotations: writeAnnotation,
  },
  {
    name: "enrich_audience_persona",
    title: "Enrich Target Audience Persona",
    description: GENERATE_PREFIX + "Fill out an existing target audience persona section by section (demographics, psychographics, behavior, product fit, triggers) — the app's 'Enrich with AI' action. mode 'initial' fills everything; mode 'augment' only fills empty fields, which is what you want after a partial run. The response reports `partial`, `failedSections`, `sectionsCompleted` and `sectionsTotal`, so a run that times out on some sections is visible instead of silent. Charges 1 credit. Two-step: call with dry_run: true, then confirm: true (omit dry_run). Requires an API key with the 'brand_kit:write' (or 'brand_kit:write:audience') scope.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit." },
        persona_id: { type: "string", description: "The UUID of the persona from get_brand_kit_audience." },
        mode: { type: "string", enum: ["initial", "augment"], description: "'initial' rewrites every section; 'augment' fills only empty fields. Defaults to 'initial'." },
        seed_text: { type: "string", description: "Optional extra context for the enrichment prompt." },
        ...dryRunParam, ...confirmParam,
      },
      required: ["brand_kit_id", "persona_id"],
    },
    annotations: writeAnnotation,
  },
  {
    name: "detect_brand_kit_customers",
    title: "Detect Current Customers",
    description: GENERATE_PREFIX + "Read the brand kit's stored website scrape and propose current-customer company profiles (logo walls, case studies, testimonials) — the app's 'Find from my website' action. Saves the candidates by default; pass persist: false to preview them only. When no scrape is stored the response carries reason: 'no_website_scrape' — run scrape_brand_kit_website first. Charges 1 credit. Two-step: call with dry_run: true, then confirm: true (omit dry_run). Requires an API key with the 'brand_kit:write' (or 'brand_kit:write:audience') scope.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit." },
        persist: { type: "boolean", description: "Save the detected customers. Defaults to true; pass false for a candidate list only." },
        ...dryRunParam, ...confirmParam,
      },
      required: ["brand_kit_id"],
    },
    annotations: writeAnnotation,
  },
  {
    name: "scrape_customer_profile",
    title: "Scrape Customer Company Profile",
    description: WRITE_GOVERNANCE_PREFIX + "Scrape a company's public website and save it as a current customer (or an ideal company profile) — the app's 'Add from URL' action on the Current customers card. Returns the saved profile; follow with enrich_company_profile to fill the remaining firmographic fields. Charges 1 credit. Two-step: call with dry_run: true, then confirm: true (omit dry_run). Requires an API key with the 'brand_kit:write' (or 'brand_kit:write:audience') scope.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit." },
        url: { type: "string", description: "The company's public website URL." },
        profile_kind: { type: "string", enum: ["customer", "company_icp"], description: "'customer' for a real existing customer, 'company_icp' for an ideal-profile archetype. Defaults to 'customer'." },
        ...dryRunParam, ...confirmParam,
      },
      required: ["brand_kit_id", "url"],
    },
    annotations: { ...writeAnnotation, openWorldHint: true },
  },
  {
    name: "enrich_company_profile",
    title: "Enrich Company Profile",
    description: GENERATE_PREFIX + "AI-fill an existing current customer or ideal company profile (category, business model, size, positioning, buying triggers, objections) — the app's 'Enrich with AI' action on a company card. mode 'augment' fills only empty fields; 'initial' rewrites the profile. Charges 1 credit. Two-step: call with dry_run: true, then confirm: true (omit dry_run). Read the result with get_brand_kit_customers or get_brand_kit_company_icps. Requires an API key with the 'brand_kit:write' (or 'brand_kit:write:audience') scope.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit." },
        profile_id: { type: "string", description: "The UUID from get_brand_kit_customers or get_brand_kit_company_icps." },
        mode: { type: "string", enum: ["initial", "augment"], description: "'augment' fills only empty fields (default), 'initial' rewrites the profile." },
        ...dryRunParam, ...confirmParam,
      },
      required: ["brand_kit_id", "profile_id"],
    },
    annotations: writeAnnotation,
  },
  {
    name: "generate_company_icp",
    title: "Generate Ideal Company Profiles",
    description: GENERATE_PREFIX + "Generate ideal company profile archetypes from the brand kit, its current customers and its personas — the app's 'Generate ICPs' action. Pass preview: true to return proposals without saving them. Charges 1 credit. Two-step: call with dry_run: true, then confirm: true (omit dry_run). Requires an API key with the 'brand_kit:write' (or 'brand_kit:write:audience') scope.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit." },
        count: { type: "number", description: "How many archetypes to generate (1-3). Defaults to 3." },
        preview: { type: "boolean", description: "Return proposals without saving them. Defaults to false." },
        ...dryRunParam, ...confirmParam,
      },
      required: ["brand_kit_id"],
    },
    annotations: writeAnnotation,
  },

  {

    name: "enrich_competitor_long_description",
    title: "Enrich Competitor Positioning",
    description: GENERATE_PREFIX + "Research and WRITE a competitor's positioning analysis server-side — short_description, long_description (3-6 paragraphs on what they sell, who they target, how they position, strengths, weaknesses and where this brand can win) and dated intelligence_notes. Grounded in the stored competitor website scrape, so run create_brand_kit_competitor / the competitor scrape first. mode 'augment' (default) fills only empty fields; 'initial' rewrites them. Charges 1 credit. Two-step: call with dry_run: true, then confirm: true (omit dry_run). Response lists written_fields and skipped_because_already_filled. Synonyms: write competitor description, competitor positioning, competitive analysis writeup. Requires an API key with the 'brand_kit:write' (or 'brand_kit:write:competitors') scope.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit." },
        competitor_id: { type: "string", description: "The UUID from get_brand_kit_competitors." },
        mode: { type: "string", enum: ["initial", "augment"], description: "'augment' fills only empty fields (default), 'initial' rewrites them." },
        ...dryRunParam, ...confirmParam,
      },
      required: ["brand_kit_id", "competitor_id"],
    },
    annotations: { ...writeAnnotation, openWorldHint: true },
  },
  {
    name: "enrich_competitor_icp",
    title: "Enrich Competitor Ideal-Customer Profile",
    description: GENERATE_PREFIX + "Research and WRITE who a competitor sells to, server-side, into their `target_icp` field: a summary plus 2-4 segments with industries, company_size, geographies, buyer_roles, pain_points, why_they_choose_this_competitor and where_we_can_win. Segments are grounded in the stored competitor website scrape and compared against this brand's current customers. where_we_can_win is written only from the competitor's stored reviews (scrape_source reviews with competitor_id) and recorded win or loss reasons (manage_competitor add_outcome), and each segment lists the items it cites in where_we_can_win_evidence; with neither it is \"unknown\" and where_we_can_win_basis says why. It never paraphrases the brand's own website. mode 'augment' (default) skips competitors that already have an ICP; 'initial' rewrites it. Optional guidance (buyer_roles, company_size, industries, geographies, notes) steers the research. The dry_run preview is free. Charges 1 credit. Two-step: call with dry_run: true, then confirm: true (omit dry_run). Read the result with get_brand_kit_competitors. Synonyms: competitor ICP, who does this competitor target, competitor ideal customer, competitor audience. Requires an API key with the 'brand_kit:write' (or 'brand_kit:write:competitors') scope.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit." },
        competitor_id: { type: "string", description: "The UUID from get_brand_kit_competitors." },
        mode: { type: "string", enum: ["initial", "augment"], description: "'augment' skips an already-researched ICP (default), 'initial' rewrites it." },
        guidance: {
          type: "object",
          description: "Optional hints from the user that the research must respect, e.g. known buyer roles or company sizes. Recorded on target_icp.guidance.",
          properties: {
            buyer_roles: { type: "array", items: { type: "string" } },
            company_size: { type: "array", items: { type: "string" }, description: "Employee or revenue bands, e.g. '200-1000 employees'." },
            industries: { type: "array", items: { type: "string" } },
            geographies: { type: "array", items: { type: "string" } },
            notes: { type: "string" },
          },
          additionalProperties: false,
        },
        ...dryRunParam, ...confirmParam,
      },
      required: ["brand_kit_id", "competitor_id"],
    },
    annotations: { ...writeAnnotation, openWorldHint: true },
  },

  {
    name: "enrich_product_details",
    title: "Enrich Product Details",
    description: GENERATE_PREFIX + "Research and WRITE a product's or service's details server-side: short_description (150-300 chars), long_description, usp, key_benefits, competitive_differentiation, pricing_model, maturity_stage and use_cases. Grounded in the brand's own record, this offering's page and the brand's audience, and consistent with the brand's other offerings — so run the website scrape first. mode 'augment' (default) fills only empty fields; 'initial' rewrites them. Labels the written fields as AI-written. Charges 1 credit. Two-step: call with dry_run: true, then confirm: true (omit dry_run). Read the result with get_brand_kit_products. Synonyms: write product description, generate product copy, product USP, product benefits, enrich service, enrich offering. Requires an API key with the 'brand_kit:write' (or 'brand_kit:write:products') scope.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit." },
        product_id: { type: "string", description: "The UUID from get_brand_kit_products." },
        mode: { type: "string", enum: ["initial", "augment"], description: "'augment' fills only empty fields (default), 'initial' rewrites them." },
        fields_to_regenerate: { type: "array", items: { type: "string", enum: ["short_description", "long_description", "usp", "key_benefits", "competitive_differentiation", "pricing_model", "maturity_stage", "use_cases"] }, description: "Rewrite only these fields, even if already filled, and leave all others untouched. Overrides mode. Example: [\"maturity_stage\"]." },
        ...dryRunParam, ...confirmParam,
      },
      required: ["brand_kit_id", "product_id"],
    },
    annotations: { ...writeAnnotation, openWorldHint: true },
  },
  {
    name: "enrich_color_usage",
    title: "Enrich Colour Usage Guidance",
    description: GENERATE_PREFIX + "Fill each brand colour's `useWhen` and `description` inside color_details, so the palette carries usage rules instead of bare hex values. Deterministic: the guidance comes from the colour's role plus which element the colour actually paints on the live site (cross-referenced against the captured button_styles), so it costs 0 credits and makes no model call. mode 'augment' (default) only fills colours with no guidance yet; 'initial' rewrites all of them. Read the result with get_brand_kit_visuals. Synonyms: colour use when, when to use this colour, colour usage rules, populate color_details guidance, colour descriptions. Requires an API key with the 'brand_kit:write' (or 'brand_kit:write:visuals') scope.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit." },
        mode: { type: "string", enum: ["initial", "augment"], description: "'augment' fills only colours with no guidance (default); 'initial' rewrites all of them." },
        ...dryRunParam, ...confirmParam,
      },
      required: ["brand_kit_id"],
    },
    annotations: writeAnnotation,
  },
  {
    name: "refresh_competitor_intelligence",
    title: "Refresh Competitor Intelligence",
    description: GENERATE_PREFIX + "Bring one competitor's file up to date in a single call: re-scrape their website, then WRITE ownership_status, funding_status, market_position, target_market_overlap and dated intelligence_notes, and stamp last_verified_at. By default it also chains enrich_competitor_long_description and enrich_competitor_icp, so positioning and ICP are refreshed at the same time — pass chain_description: false / chain_icp: false to skip them. last_verified_at is only stamped when the fresh scrape succeeded, which is what clears the competitor off audit_brand_kit's 'not verified in 90 days' list. mode 'augment' (default) preserves existing non-empty values; 'initial' overwrites them. Charges 1 credit, plus 1 per chained enricher. Two-step: call with dry_run: true, then confirm: true (omit dry_run). Synonyms: re-verify competitor, update competitor, competitor funding status, competitor ownership, market position, stale competitor, competitor last verified. Requires an API key with the 'brand_kit:write' (or 'brand_kit:write:competitors') scope.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit." },
        competitor_id: { type: "string", description: "The UUID from get_brand_kit_competitors." },
        mode: { type: "string", enum: ["initial", "augment"], description: "'augment' fills only empty fields (default), 'initial' overwrites them." },
        chain_description: { type: "boolean", description: "Also run the positioning write-up enricher. Default true." },
        chain_icp: { type: "boolean", description: "Also run the competitor ICP enricher. Default true." },
        ...dryRunParam, ...confirmParam,
      },
      required: ["brand_kit_id", "competitor_id"],
    },
    annotations: { ...writeAnnotation, openWorldHint: true },
  },

  // ── Content library: the brand's own published writing ─────────────────────
  {
    name: "list_content_library",
    title: "List Content Library",
    description:
      "List the brand's own published writing — blog posts, newsletters and articles crawled from their website — with title, URL, publish date, author, tags, reading time and import status. Article bodies are NOT included here; call get_content_library_item for the full clean markdown of one piece. Use this when you need the brand's real voice at length, rather than the short samples in list_expression_examples or the uploaded documents in list_knowledge_files. Items with import_status 'mapped' are discovered URLs with no body yet — run scrape_content_library to fill them. Synonyms: blog posts, articles, newsletter archive, published content, content repository, blog archive, list articles.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit." },
        limit: { type: "number", description: "Items to return, 1-200. Default 50." },
        offset: { type: "number", description: "Items to skip, for paging. Default 0." },
        import_status: { type: "string", description: "Filter by status: 'mapped' (URL only), 'scraped' (content stored) or 'failed'." },
        search: { type: "string", description: "Match against title and description." },
      },
      required: ["brand_kit_id"],
    },
    annotations: readOnlyAnnotation,
  },
  {
    name: "get_content_library_item",
    title: "Get Content Library Item",
    description:
      "Read one piece of the brand's published writing in full, as clean markdown with its own heading and list structure preserved. Identify it by post_id, url or slug from list_content_library. The HTML version is omitted unless include_html: true. This is the tool to use when you need to study or match the brand's long-form voice. Synonyms: read blog post, get article, article content, blog markdown, read newsletter.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit." },
        post_id: { type: "string", description: "The UUID from list_content_library." },
        url: { type: "string", description: "The article's URL, as an alternative to post_id." },
        slug: { type: "string", description: "The article's slug, as an alternative to post_id." },
        include_html: { type: "boolean", description: "Also return content_html. Large — default false." },
      },
      required: ["brand_kit_id"],
    },
    annotations: readOnlyAnnotation,
  },
  {
    name: "scrape_content_library",
    title: "Scrape Content Library",
    description: GENERATE_PREFIX + "Build the brand's content library: crawl their blog/newsletter index for article URLs, then scrape each one and store it as its own record with title, publish date, tags and full clean markdown. blog_index_url defaults to the brand kit's stored blog index, or its website + '/blog'. max_posts (default 10, max 50) caps how many articles are scraped in this run; re-run with skip_map: true to work through the rest without paying to crawl the index again. Charges 1 credit for the index crawl plus 1 per article. Two-step: call with dry_run: true, then confirm: true (omit dry_run). Synonyms: crawl blog, scrape articles, import blog posts, build content library, newsletter crawl. Requires an API key with the 'brand_kit:write' (or 'brand_kit:write:core') scope.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit." },
        blog_index_url: { type: "string", description: "The blog or newsletter index URL, e.g. https://example.com/blog. Defaults to the stored index or website + '/blog'." },
        max_posts: { type: "number", description: "How many articles to scrape this run, 1-50. Default 10." },
        skip_map: { type: "boolean", description: "Skip the index crawl and only scrape already-discovered URLs. Default false." },
        ...dryRunParam, ...confirmParam,
      },
      required: ["brand_kit_id"],
    },
    annotations: { ...writeAnnotation, openWorldHint: true },
  },
  {
    name: "get_raw_scrape",
    title: "Get Raw Scrape File",
    description:
      "Open the stored raw scrape file that the brand kit's extracted fields came from — the unprocessed source behind brand_story, the colour palette, the customer logo wall and the rest. Use it to answer 'why did the extraction produce this?' instead of guessing. Resolves the brand kit's own raw_scrape_path by default; pass post_id to read the raw file behind one content-library article instead. Because these files are large, the default response is a MAP of what the file contains (its keys, types and sizes); pass fields: ['markdown'] (or ['raw'] for non-JSON) to read specific parts, each capped at 40,000 characters. Synonyms: raw_scrape_path, read scrape file, scrape json, original scrape, source material, why was this extracted.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit." },
        post_id: { type: "string", description: "Read the raw file behind this content-library article instead of the brand kit's own scrape." },
        path: { type: "string", description: "An explicit storage path. Must belong to this brand kit." },
        fields: { type: "array", items: { type: "string" }, description: "Top-level keys to return in full, e.g. ['markdown', 'metadata']. Use ['raw'] for the whole file as text." },
      },
      required: ["brand_kit_id"],
    },
    annotations: readOnlyAnnotation,
  },

  // ── Vocabulary lookups for expression examples ─────────────────────────────
  {
    name: "list_expression_example_platforms",

    title: "List Expression Example Platforms",
    description:
      "List the valid `platform` values for expression examples (voice samples) — the closed vocabulary enforced by the database CHECK constraint on expression_examples.platform. Call this BEFORE create_expression_example or update_expression_example to avoid a constraint error. Note there is no 'blog' value; use 'other' for blog and website copy. Synonyms: expression example platform options, allowed platforms, voice sample channels, valid channel values.",
    inputSchema: { type: "object", properties: {} },
    annotations: readOnlyAnnotation,
  },
  {
    name: "list_expression_example_context_types",
    title: "List Expression Example Context Types",
    description:
      "List the valid `context_type` values for expression examples — the closed vocabulary enforced by the database CHECK constraint on expression_examples.context_type. 'headline' and 'cta' are NOT valid values. Call this BEFORE create_expression_example or update_expression_example. Synonyms: expression example context type options, allowed content types, voice sample content kinds.",
    inputSchema: { type: "object", properties: {} },
    annotations: readOnlyAnnotation,
  },

  // ── Reliability: settings, write verification, cross-section consistency ───
  {
    name: "approve_write_batch",
    title: "Approve a Batch of Writes",
    description:
      "[WRITE TOOL] When writes require explicit confirmation, show the user the full list of planned writes for one brand kit, and only after they approve it call this to get a confirm_token. Pass confirm_token on each of those writes instead of confirm: true. The token covers up to max_writes writes (default 25, max 50) on that brand kit and expires after 10 minutes. Never call this without the user's approval of the batch. Synonyms: batch confirm, approve many writes, confirm token, bulk approval.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The brand kit the approved writes target." },
        max_writes: { type: "integer", minimum: 1, maximum: 50, description: "How many writes the token covers. Default 25." },
        note: { type: "string", description: "Optional short summary of what the user approved, kept for the audit trail." },
      },
      required: ["brand_kit_id"],
    },
    annotations: writeAnnotation,
  },
  {
    name: "set_record_flags",
    title: "Lock or Hide Records",
    description: "[WRITE TOOL] Set locked and/or exclude_from_agent_context on up to 100 records of one kind: customers, company ICPs, audience personas, AI personas, products, competitors, expression examples, logo assets, knowledge files, objections, anti-slop rules, attack angles or partners. Locked records reject every assistant update and delete (error code record_locked) but stay editable in the app. Excluded records are left out of MCP reads (get_brand_context_for_agent, get_agent_briefing, get_brand_kit and the per-kind get and list tools) but stay visible in the app. Only set these when the user asks. Supports dry_run and confirm/confirm_token. Synonyms: lock record, protect persona, hide from agent, do not use this customer.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit." },
        record_type: { type: "string", enum: RECORD_TYPE_ENUM, description: RECORD_TYPE_DESCRIPTION },
        ids: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 100 },
        locked: { type: "boolean" },
        exclude_from_agent_context: { type: "boolean" },
        ...dryRunParam, ...confirmParam,
      },
      required: ["brand_kit_id", "record_type", "ids"],
    },
    annotations: writeAnnotation,
  },
  {
    name: "archive_records",
    title: "Archive Records (with Undo)",
    description: "[WRITE TOOL] Soft-archive up to 100 records of one kind in one call: customers, company ICPs, audience personas, AI personas, products, competitors, expression examples, logo assets, knowledge files, objections, anti-slop rules, attack angles or partners. Archived rows disappear from reads and the app but are not deleted. Locked rows are skipped. Returns archive_batch_id and a ready undo call for restore_archived_records. Prefer this over delete tools for cleanup. Supports dry_run and confirm/confirm_token. Archive is the restorable replacement for the delete_* tools. Synonyms: bulk archive, clean up duplicates, remove many customers, soft delete.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit." },
        record_type: { type: "string", enum: RECORD_TYPE_ENUM, description: RECORD_TYPE_DESCRIPTION },
        ids: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 100 },
        ...dryRunParam, ...confirmParam,
      },
      required: ["brand_kit_id", "record_type", "ids"],
    },
    annotations: writeAnnotation,
  },
  {
    name: "restore_archived_records",
    title: "Restore Archived Records",
    description: "[WRITE TOOL] Undo archive_records. Pass the archive_batch_id it returned, or specific ids. Supports dry_run and confirm/confirm_token. Synonyms: undo archive, unarchive, restore customers, restore products, bring back an archived record.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit." },
        record_type: { type: "string", enum: RECORD_TYPE_ENUM, description: RECORD_TYPE_DESCRIPTION },
        archive_batch_id: { type: "string" },
        ids: { type: "array", items: { type: "string" } },
        ...dryRunParam, ...confirmParam,
      },
      required: ["brand_kit_id", "record_type"],
    },
    annotations: writeAnnotation,
  },
  {
    name: "get_account_settings",
    title: "Get Account Settings (MCP Write Behaviour)",
    description:
      "Return the caller's MCP write settings — most importantly whether writes require an explicit `confirm: true` — plus any currently known issues with specific tools or fields. Call this ONCE at the start of a session so you do not discover the confirmation requirement by having a write rejected. Synonyms: account settings, write confirmation required, do writes need confirm, mcp preferences, known issues.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "Optional. Pass a brand kit id to see the effective setting for that kit (an owner can require confirmation for a specific kit)." },
      },
    },
    annotations: readOnlyAnnotation,
  },
  {
    name: "recompute_fit",
    title: "Recompute Fit Scores",
    description: "Required: brand_kit_id. Rescores every customer against the kit's company ICPs (and each ICP against its customers) right now, and returns the tier distribution plus the scoring formula. Example: { brand_kit_id: '<uuid>' }. Tiers are closed: A (70+), B (45+), C (20+), D. Free; ICP and customer writes already do this automatically.",
    inputSchema: { type: "object", properties: { brand_kit_id: { type: "string", description: "The UUID of the brand kit." } }, required: ["brand_kit_id"] },
    annotations: { ...writeAnnotation, idempotentHint: true },
  },
  {
    name: "doctor",
    title: "Connector Health Check",
    description: "No required fields. Checks database reachability, whether the website reader is reachable, and your error rate over your last 50 calls. Returns status healthy or degraded. Example: {}. Use it when tools start failing before retrying.",
    inputSchema: { type: "object", properties: { brand_kit_id: { type: "string", description: "Optional, ignored for now." } } },
    annotations: readOnlyAnnotation,
  },
  {
    name: "create_knowledge_file_upload_url",
    title: "Create Knowledge File Upload Link",
    description: WRITE_GOVERNANCE_PREFIX + "Required: brand_kit_id, title, original_file_name, file_type, file_size_bytes. For files over 5 MB (up to 25 MB). Creates the knowledge file row and doc_id now and returns a signed upload_url valid for 2 hours; PUT the raw bytes there. file_type is closed: markdown, json, pdf, docx, mp3, wav, m4a. Example: { brand_kit_id, title: 'Sales call', original_file_name: 'call.m4a', file_type: 'm4a', file_size_bytes: 18000000 }.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string" },
        title: { type: "string" },
        original_file_name: { type: "string" },
        file_type: { type: "string", enum: ["markdown", "json", "pdf", "docx", "mp3", "wav", "m4a"] },
        file_size_bytes: { type: "integer", description: "Exact size in bytes; at most 26214400 (25 MB)." },
        description: { type: "string" },
        relevance_hint: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
        ...dryRunParam, ...confirmParam,
      },
      required: ["brand_kit_id", "title", "original_file_name", "file_type", "file_size_bytes"],
    },
    annotations: writeAnnotation,
  },
  {
    name: "update_knowledge_file",
    title: "Update Knowledge File",
    description: WRITE_GOVERNANCE_PREFIX + "Required: brand_kit_id, file_id. Updates a knowledge file in place and keeps its doc_id. Metadata fields are optional; `content` replaces the body of markdown or json files only (5 MB max). Example: { brand_kit_id, file_id, title: 'Voice guide v3', content: '# ...' }.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string" },
        file_id: { type: "string", description: "The knowledge file row UUID from list_knowledge_files." },
        title: { type: "string" }, description: { type: "string" }, relevance_hint: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
        department: { type: "string" }, category: { type: "string" }, platform_context: { type: "string" },
        sensitivity: { type: "string" }, audience: { type: "string" }, version: { type: "string" }, attribution: { type: "string" },
        related_projects: { type: "array", items: { type: "string" }, description: "Projects or campaigns this file relates to." },
        is_ai_generated_metadata: { type: "boolean", description: "True when the metadata was written by an AI agent." },
        content: { type: "string", description: "New body for markdown/json files." },
        ...dryRunParam, ...confirmParam,
      },
      required: ["brand_kit_id", "file_id"],
    },
    annotations: writeAnnotation,
  },
  {
    name: "verify_write",
    title: "Verify Write Persisted",
    description:
      "Cheap confirmation that a write actually persisted. Re-reads the target row and reports, per field, whether it holds a value — plus updated_at and a write_fingerprint you can compare between calls. Use it after any write that returned success but whose data you have not read back, especially on array/JSON fields. Synonyms: confirm write saved, check persisted, did my update save, validate write, read back after write.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit that owns the record." },
        table: { type: "string", description: "Table to verify: brand_kit_core, brand_kit_expression, brand_kit_personality, brand_kit_governance, brand_kit_seo, brand_kits, brand_kit_products, brand_kit_personas, brand_kit_target_audience, brand_kit_company_profiles, brand_kit_competitors, expression_examples, brand_kit_logo_assets." },
        record_id: { type: "string", description: "The row UUID. Required for per-row tables (products, personas, competitors, customers, expression examples, logo assets); omit for the one-row-per-kit section tables." },
        fields: { type: "array", items: { type: "string" }, description: "Optional list of fields to check and echo back. Omit to summarize every column." },
      },
      required: ["brand_kit_id", "table"],
    },
    annotations: readOnlyAnnotation,
  },
  {
    name: "check_brand_kit_consistency",
    title: "Check Brand Kit Cross-Section Consistency",
    description:
      "Cross-check sections against each other and report gaps a single-section read cannot see: decision-maker roles named in real customer data that no audience persona covers, ideal company profiles with no matching personas (and the reverse), products with no description or canonical URL, and persona-type mismatches. Returns findings with evidence and a suggested tool for each. TWO MODES: without draft_text it checks the kit against itself (above). With draft_text it checks that draft against the kit's anti-slop rules instead (banned terms, AI-tell phrases, punctuation limits such as em dashes, the specificity rule) and returns violations with rule, severity, matched text and a suggestion, plus structure warnings. Draft mode is deterministic and free: run it on every draft before presenting it, fix all hard violations, and re-check. Synonyms: consistency check, cross-section audit, do my personas match my customers, brand kit gaps, coverage check, check my draft, banned words check, anti-slop check, lint copy.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit." },
        draft_text: { type: "string", description: "Optional. A draft to check against the kit's anti-slop rules. Passing it switches the tool to draft mode; omit it to check the kit itself. Up to 50,000 characters." },
        platform: { type: "string", description: "Optional, draft mode only. Target platform (e.g. linkedin, reddit, email) so platform-specific rules apply." },
      },
      required: ["brand_kit_id"],
    },
    annotations: readOnlyAnnotation,
  },
  {
    name: "batch_call",
    title: "Batch Collection Writes (Sequential, Not Atomic)",
    description:
      "[WRITE TOOL] Run up to 25 collection write/enrichment calls in ONE request instead of one round-trip each — personas, customers, ideal company profiles, products, competitors and expression examples. Use this when you have many similar writes queued (e.g. enriching 14 customer profiles). NOT atomic: ops run in order, each reports its own status, and a failure does not roll back earlier ops (set stop_on_error: false to keep going). For the six single-row section upserts use batch_upsert instead, which IS atomic. Send dry_run: true first to preview every op. If the user requires confirmation on MCP writes, commit with one top-level confirm: true for the whole batch; without it nothing is written and each op returns confirmation_required. Allowed tools: create_audience_persona, update_audience_persona, enrich_audience_persona, create_customer_profile, update_customer_profile, enrich_company_profile, create_company_icp, update_company_icp, scrape_customer_profile, create_brand_kit_product, update_brand_kit_product, create_brand_kit_competitor, update_brand_kit_competitor, create_expression_example, update_expression_example, create_brand_kit_persona, update_ai_persona. Synonyms: bulk write, batch personas, bulk enrich customers, multiple calls at once.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit every operation targets." },
        operations: {
          type: "array",
          description: "Ordered list of { tool, args } objects. brand_kit_id is filled in for you and may be omitted from each op.",
          items: {
            type: "object",
            properties: {
              tool: { type: "string", description: "One of the allowed tool names listed in this tool's description." },
              args: { type: "object", description: "The arguments for that tool, minus brand_kit_id." },
            },
            required: ["tool", "args"],
          },
        },
        stop_on_error: { type: "boolean", description: "Stop at the first failing operation and mark the rest as skipped. Defaults to true." },
        ...dryRunParam,
        confirm: {
          type: "boolean",
          description: "One explicit confirmation for the whole batch, passed to every operation. Required when the user has 'Require confirmation on MCP writes' on: without it each operation returns confirmation_required and nothing is written. With the setting off it is not needed.",
        },
      },
      required: ["brand_kit_id", "operations"],
    },
    annotations: writeAnnotation,
  },

  {
    name: "preview_brand_content_draft",
    title: "Preview Brand Content Draft (free)",
    description: "Free, read-only preview of a brand content draft: returns the voice, tone, audience, preferred terms, hard and soft writing rules and banned terms the draft will be held to, plus what is missing from the kit. No AI call and no credits. Step 1 of 3: preview_brand_content_draft, then draft_brand_content (2 credits, nothing saved), then approve_content_draft to save it. Synonyms: write blog post, LinkedIn post, draft email, on-brand copy, content brief.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit." },
        content_type: { type: "string", enum: ["blog_post", "linkedin_post", "social_post", "email", "landing_copy", "ad_copy", "other"] },
        platform: { type: "string", description: "Optional channel, e.g. LinkedIn, newsletter, website." },
        audience_id: { type: "string", description: "Optional target audience persona id from get_brand_kit_audience." },
        brief: { type: "string", description: "What the piece should say." },
      },
      required: ["brand_kit_id", "content_type", "brief"],
    },
    annotations: readOnlyAnnotation,
  },
  {
    name: "draft_brand_content",
    title: "Draft Brand Content",
    description: GENERATE_PREFIX + "Write one on-brand draft from the kit's voice, tone, audience and governance rules, and check it against the banned-term list and hard rules (returned as check). Charges 2 credits. Nothing is saved: show the draft to the user and, if they approve it (edited or not), call approve_content_draft. Two-step: call with dry_run: true (free, same as preview_brand_content_draft), then confirm: true. Requires the 'brand_kit:write' (or 'brand_kit:write:expression') scope.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "The UUID of the brand kit." },
        content_type: { type: "string", enum: ["blog_post", "linkedin_post", "social_post", "email", "landing_copy", "ad_copy", "other"] },
        platform: { type: "string" },
        audience_id: { type: "string" },
        brief: { type: "string" },
        apply_operator_rules: { type: "boolean", description: "Apply house and baseline writing rules. Default true." },
        ...dryRunParam, ...confirmParam,
      },
      required: ["brand_kit_id", "content_type", "brief"],
    },
    annotations: writeAnnotation,
  },
  {
    name: "approve_content_draft",
    title: "Approve And Save Content Draft",
    description: "[WRITE TOOL] Save a draft the user has approved to the kit's approved content history (visible in the app's Write content page). Only call after the user says yes. Re-runs the banned-term check on the final text. Free. Supports dry_run and confirm/confirm_token. Requires the 'brand_kit:write' (or 'brand_kit:write:expression') scope.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string" },
        content_type: { type: "string", enum: ["blog_post", "linkedin_post", "social_post", "email", "landing_copy", "ad_copy", "other"] },
        platform: { type: "string" },
        audience_id: { type: "string" },
        brief: { type: "string" },
        title: { type: "string" },
        body: { type: "string", description: "The final approved text." },
        apply_operator_rules: { type: "boolean", description: "Apply house and baseline writing rules. Default true." },
        ...dryRunParam, ...confirmParam,
      },
      required: ["brand_kit_id", "content_type", "body"],
    },
    annotations: writeAnnotation,
  },
  {
    name: "list_content_drafts",
    title: "List Approved Content Drafts",
    description: "Read the brand kit's approved content drafts, newest first (up to 50). Use as on-brand examples. Free.",
    inputSchema: {
      type: "object",
      properties: { brand_kit_id: { type: "string" }, limit: { type: "number" } },
      required: ["brand_kit_id"],
    },
    annotations: readOnlyAnnotation,
  },
  {
    name: "list_objection_library",
    title: "List Objection Library",
    description: "Shared library of common B2B objections to start from. Free, read-only.",
    inputSchema: { type: "object", properties: {}, required: [] },
    annotations: readOnlyAnnotation,
  },
  {
    name: "list_customer_quotes",
    title: "List Customer Quotes",
    description: "Read the kit's approved customer quotes: quote text, speaker name and role, source link, the current customer it belongs to (company_profile_id), the target audience persona it speaks for (audience_id), status and approval_source (system_verbatim, human or agent; empty for older quotes). Only approved quotes are returned unless include_proposed is true; rejected quotes are never returned. Includes speaker lookup details (speaker_linkedin_url, speaker_email, company_domain) and person_lookup guidance for finding the speaker via Apollo or Clay when the client has those tools and the user agrees. Optional company_profile_id filter. Free.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: gtmKit,
        company_profile_id: { type: "string", description: "Optional. Only quotes for this customer." },
        include_proposed: { type: "boolean", description: "Optional, default false. Also return quotes waiting for review (status 'proposed', with pending_reasons). For review workflows only: a proposed quote is not usable proof." },
      },
      required: ["brand_kit_id"],
    },
    annotations: readOnlyAnnotation,
  },
  gtmWrite({
    name: "update_customer_quote",
    title: "Update Customer Quote",
    description: "Correct a customer quote: quote text, speaker_name, speaker_role, source_url, speaker lookup details (speaker_linkedin_url, speaker_email, company_domain), the linked customer (company_profile_id, must be a current customer) or persona (audience_id, null to unlink). Changing the quote text of an approved quote re-checks it word for word against its source review: if it still matches it stays approved, otherwise (or if it has no linked review) it goes back to status 'proposed' for a person to approve in the app. Call list_customer_quotes for the quote_id.",
    properties: {
      quote_id: { type: "string" },
      quote: { type: "string" },
      speaker_name: { type: ["string", "null"] },
      speaker_role: { type: ["string", "null"] },
      source_url: { type: ["string", "null"] },
      speaker_linkedin_url: { type: ["string", "null"], description: "Speaker LinkedIn profile URL." },
      speaker_email: { type: ["string", "null"], description: "Speaker work email." },
      company_domain: { type: ["string", "null"], description: "Speaker company domain, e.g. acme.com." },
      company_profile_id: { type: "string" },
      audience_id: { type: ["string", "null"] },
    },
    required: ["quote_id"],
  }),
  {
    name: "list_competitor_suggestions",
    title: "List Competitor Suggestions",
    description: "Read competitor suggestions waiting for the user's approval. Nothing here is saved to the kit yet. Free.",
    inputSchema: { type: "object", properties: { brand_kit_id: gtmKit }, required: ["brand_kit_id"] },
    annotations: readOnlyAnnotation,
  },
  gtmWrite({
    name: "dismiss_competitor_suggestions",
    title: "Dismiss Competitor Suggestions",
    description: "Reject pending competitor suggestions so they are never added and are not suggested again. Pass suggestion_ids to dismiss specific ones, or omit to dismiss all pending.",
    properties: { suggestion_ids: { type: "array", items: { type: "string" } } },
    required: [],
  }),
  {
    name: "list_objections",
    title: "List Objections",
    description: "Read the kit's buyer objections, each with its response, the ICPs and personas that raise it (links), and evidence. Use before sales copy or objection handling. Free.",
    inputSchema: { type: "object", properties: { brand_kit_id: gtmKit }, required: ["brand_kit_id"] },
    annotations: readOnlyAnnotation,
  },
  gtmWrite({
    name: "create_objection",
    title: "Create Objection",
    description: "Add a buyer objection to the kit.",
    properties: objectionFields,
    required: ["objection_text"],
  }),
  gtmWrite({
    name: "update_objection",
    title: "Update Objection",
    description: "Change fields on an objection. Call list_objections for the objection_id.",
    properties: { objection_id: { type: "string" }, ...objectionFields },
    required: ["objection_id"],
  }),
  gtmWrite({
    name: "delete_objection",
    title: "Delete Objection",
    description: "Permanently delete an objection with its links and evidence.",
    properties: { objection_id: { type: "string" } },
    required: ["objection_id"],
  }),
  gtmWrite({
    name: "create_objection_link",
    title: "Link Objection to ICP or Persona",
    description: "Record which ICP or persona raises an objection. target_type icp needs company_profile_id; persona needs persona_id. rationale is required.",
    properties: {
      objection_id: { type: "string" },
      target_type: { type: "string", enum: ["icp", "persona"] },
      company_profile_id: { type: "string", description: "Company ICP id (get_brand_kit_company_icps)." },
      persona_id: { type: "string", description: "Target audience persona id." },
      rationale: { type: "string", description: "Why this ICP or persona raises it." },
      verbatim: { type: "string", description: "The buyer's exact words. Accepted only when an evidence row on this objection (add_evidence, source_type call_log, review or email) contains them." },
      response_angle: { type: "string" },
      origin: gtmOrigin, as_of_date: gtmAsOf,
    },
    required: ["objection_id", "target_type", "rationale"],
  }),
  gtmWrite({
    name: "delete_objection_link",
    title: "Unlink Objection",
    description: "Remove an objection link. Call list_objections for the link_id.",
    properties: { link_id: { type: "string" } },
    required: ["link_id"],
  }),
  gtmWrite({
    name: "create_objection_evidence",
    title: "Add Objection Evidence",
    description: "Append evidence that buyers raise an objection (append-only). Quote only what the source says; verbatim origins need a call_log, review or email source.",
    properties: {
      objection_id: { type: "string" },
      excerpt: { type: "string", description: "Exact words from the source." },
      source_type: { type: "string", enum: [...EVIDENCE_SOURCE_VALUES] },
      source_url: { type: "string" },
      occurred_at: gtmAsOf,
      origin: gtmOrigin,
    },
    required: ["objection_id", "excerpt", "source_type"],
  }),
  {
    name: "list_anti_slop_rules",
    title: "List Anti-Slop Rules",
    description: "Read the kit's anti-slop writing rules: banned terms, AI-tell phrases, punctuation, structure and specificity rules. Check every draft against hard rules before presenting it. Free.",
    inputSchema: { type: "object", properties: { brand_kit_id: gtmKit }, required: ["brand_kit_id"] },
    annotations: readOnlyAnnotation,
  },
  gtmWrite({
    name: "create_anti_slop_rule",
    title: "Create Anti-Slop Rule",
    description: "Add a writing rule. Banned terms that also appear in preferred terminology are flagged with conflict_flag; surface that to the user.",
    properties: ruleFields,
    required: ["rule_type", "value"],
  }),
  gtmWrite({
    name: "update_anti_slop_rule",
    title: "Update Anti-Slop Rule",
    description: "Change an anti-slop rule. Call list_anti_slop_rules for the rule_id.",
    properties: { rule_id: { type: "string" }, ...ruleFields },
    required: ["rule_id"],
  }),
  gtmWrite({
    name: "delete_anti_slop_rule",
    title: "Delete Anti-Slop Rule",
    description: "Permanently delete an anti-slop rule.",
    properties: { rule_id: { type: "string" } },
    required: ["rule_id"],
  }),
  {
    name: "list_attack_angles",
    title: "List Attack Angles",
    description: "Read outreach attack angles (pain + opener per persona and channel) with their test status. Prefer winners; avoid killed angles. Free.",
    inputSchema: {
      type: "object",
      properties: { brand_kit_id: gtmKit, persona_id: { type: "string" }, status: { type: "string", enum: [...ATTACK_ANGLE_STATUS_VALUES] } },
      required: ["brand_kit_id"],
    },
    annotations: readOnlyAnnotation,
  },
  gtmWrite({
    name: "create_attack_angle",
    title: "Create Attack Angle",
    description: "Add an outreach angle to test.",
    properties: angleFields,
    required: ["pain", "opener_angle"],
  }),
  gtmWrite({
    name: "update_attack_angle",
    title: "Update Attack Angle",
    description: "Change an attack angle, e.g. mark it winner or killed. Call list_attack_angles for the angle_id.",
    properties: { angle_id: { type: "string" }, ...angleFields },
    required: ["angle_id"],
  }),
  gtmWrite({
    name: "delete_attack_angle",
    title: "Delete Attack Angle",
    description: "Permanently delete an attack angle.",
    properties: { angle_id: { type: "string" } },
    required: ["angle_id"],
  }),
];

/** What tools/list advertises. See surface-v3.ts for the 3.0 read switch. */
export const tools = applyV3WriteSurface(applyV3ReadSurface(withCardListSchemas(legacyTools)), withCardListSchemas(legacyTools));

export const resourceTemplates = [
  {
    uriTemplate: "brandkit://{brand_kit_id}",
    name: "Brand Kit",
    description: "Root resource for a brand kit. The full payload is large: for targeted data, call the get_brand_kit tool with this brand_kit_id and only the sections the task needs (no sections returns the summary).",
    mimeType: "application/json"
  }
];

// MCP Prompts
export const prompts = [
  {
    name: "brand_voice_check",
    title: "Brand Voice Check",
    description: "Analyze text and evaluate whether it matches the brand's tone, personality, and expression guidelines. Returns feedback on alignment and suggestions for improvement.",
    arguments: [
      { name: "brand_kit_id", description: "The UUID of the brand kit to check against", required: true },
      { name: "text", description: "The text content to evaluate for brand voice alignment", required: true },
    ],
  },
  {
    name: "social_profile_scrape_followup",
    title: "Social Profile Scrape Follow-up",
    description: "Guidance for after scrape_source with source: \"social_profile\": the scrape runs in the background (about a minute). Do not block the user; check the scrape run with get_source_content source: \"scrape_runs\", then read the profile and posts.",
    arguments: [
      { name: "brand_kit_id", description: "The UUID of the brand kit whose social scrape was started", required: true },
    ],
  },
  {
    name: "generate_brand_copy",
    title: "Generate Brand Copy",
    description: "Generate on-brand marketing copy for a specific channel (social, email, web, ad) using the brand kit's voice, tone, and governance guidelines.",
    arguments: [
      { name: "brand_kit_id", description: "The UUID of the brand kit to use", required: true },
      { name: "channel", description: "The target channel: social, email, web, ad, or blog", required: true },
      { name: "topic", description: "The subject or topic for the copy", required: true },
    ],
  },
  {
    name: "brand_intro",
    title: "Brand Introduction",
    description: "Create a concise brand introduction or elevator pitch using the brand kit's core identity, mission, values, and personality.",
    arguments: [
      { name: "brand_kit_id", description: "The UUID of the brand kit", required: true },
      { name: "format", description: "The format: elevator_pitch, bio, about_page, or tagline_options", required: false },
    ],
  },
  {
    name: "competitor_positioning",
    title: "Competitor Positioning Analysis",
    description: "Summarize how the brand differentiates from its competitors based on stored competitor data, value propositions, and brand personality.",
    arguments: [
      { name: "brand_kit_id", description: "The UUID of the brand kit", required: true },
    ],
  },
  {
    name: "audience_persona_brief",
    title: "Audience Persona Brief",
    description: "Generate a concise persona brief for a target audience segment, useful for campaign planning and content strategy.",
    arguments: [
      { name: "brand_kit_id", description: "The UUID of the brand kit", required: true },
      { name: "persona_name", description: "Optional: name of a specific persona to focus on. If omitted, all personas are summarized.", required: false },
    ],
  },
  {
    name: "create_target_audience",
    title: "Create Target Audience Persona (Guided)",
    description: "Guided multi-step interview to create a new target audience persona. Walks the user through demographics, goals, pain points, buying behavior, and preferred channels one question at a time. Presents a confirmation summary before writing to the brand kit, then saves it with manage_audience_persona.",
    arguments: [
      { name: "brand_kit_id", description: "The UUID of the brand kit", required: true },
      { name: "persona_type", description: "b2b or b2c", required: true },
      { name: "persona_name", description: "Name for the persona, e.g. 'Marketing Mary'", required: true },
    ],
  },
  {
    name: "create_ai_persona_guided",
    title: "Create AI Persona (Guided)",
    description: "Guided multi-step interview to create a new AI persona for a brand kit. Covers purpose, tone, behavioral rules, forbidden actions, and target audience. Presents a confirmation summary before writing, then generates it with generate_records kind ai_persona.",
    arguments: [
      { name: "brand_kit_id", description: "UUID of the brand kit", required: true },
      { name: "persona_name", description: "Name for the AI persona", required: true },
      { name: "purpose_type", description: "content_creation, customer_support, internal_assistant, sales_enablement, thought_leadership, community_management, product_education, or custom", required: true },
    ],
  },
];
