/**
 * MCP 3.0 write tool definitions, and the switch that puts them in tools/list.
 *
 * Descriptions follow the 3.0 labeling standard: what the tool does, when to
 * use it, what it returns, and what it costs. The dry-run and review-queue
 * rules live once in the server instructions (instructions.ts).
 *
 * Input schemas are assembled at load time from the 2.x definitions of the
 * handlers each router reaches (tools/v3-write-fields.ts), so a field added to
 * a 2.x handler's schema shows up here and in the router's argument check
 * together. Every name below is a literal `name: "..."` so
 * scripts/lib/mcp-surface.mjs can read the advertised set without Deno.
 */
import { CARD_LIST_RULES } from "./card-list-schema.ts";
import { writeAnnotation } from "./constants.ts";
import { MCP_V3_WRITE_SURFACE, V3_RETIRED_WRITE_TOOLS } from "./surface-v3.ts";
import { COMMON_ARGS, HIDDEN_INNER_KEYS, makeFieldHelpers } from "./tools/v3-write-fields.ts";
import {
  COMPANY_PROFILE_KINDS,
  GENERATE_PERSIST_KINDS,
  UPDATE_SECTION_KEYS,
  UPDATE_SECTIONS,
  V3_ROUTERS,
} from "../_shared/mcp/v3-write-routes.ts";
import { OVERRIDABLE_EXPRESSION_FIELDS } from "./tools/platform-expression.ts";
import { OUTCOME_EVIDENCE_KIND_VALUES, OUTCOME_KIND_VALUES } from "../_shared/competitor-intel.ts";
import { MAX_REVIEW_IDS, MAX_WAIT_REVIEW_IDS, REVIEW_DECISIONS, REVIEW_RECORD_TYPES } from "./tools/v3-new-handlers.ts";
import type { ToolDef } from "./tools-catalog-v3-read.ts";
import { translateRetiredNames } from "./retired-names.ts";
import { withProvenanceSchema } from "./provenance.ts";

const kitId = { type: "string", description: "Brand kit UUID from list_brand_kits." };
const dryRun = { type: "boolean", description: "Preview only: returns what would change, writes and charges nothing." };
const confirm = { type: "boolean", description: "Commit flag. Required by jobs that spend credits and when the account requires confirmation; send after the user approves the dry_run preview." };

const WRITE = { ...writeAnnotation };
const WRITE_IDEMPOTENT = { ...writeAnnotation, idempotentHint: true };
/** Reaches outside Brand Kit OS (a live scrape or a third-party data provider). */
const WRITE_OPEN = { ...writeAnnotation, openWorldHint: true };

/** Schemas for the 3.0-only inner handlers (they have no 2.x definition). */
const NEW_PROPS: Record<string, Record<string, unknown>> = {
  create_customer_quote: {
    quote: { type: "string", description: "create: the quote text as it appears in the source, at most 2,000 characters." },
    company_profile_id: { type: "string", description: "create/update: the current customer the quote belongs to (get_brand_kit sections: [\"customers\"])." },
    speaker_name: { type: "string", description: "create: the speaker's full name as the source states it." },
    speaker_role: { type: "string", description: "create: the speaker's role or title as the source states it." },
    source_url: { type: "string", description: "create: public page or PDF with the quote (server reads it, 1 credit)." },
    knowledge_file_id: { type: "string", description: "create: kit knowledge file with the quote (free): PDF, markdown, text, or a call transcript with source_kind call. Not Word or scanned PDFs." },
    source_kind: {
      type: "string",
      enum: ["web_page", "pdf", "review", "document", "call", "email"],
      description: "create: web_page|pdf (source_url), document|call|email (knowledge_file_id), call (external_ref). A transcript is checked by turn.",
    },
    call_time: { type: "string", description: "create, call: mm:ss in the call; defaults to the turn's timestamp." },
    external_ref: { type: "string", description: "create: recorder reference, e.g. plaud:<file_id>. Alone, the quote waits for review (transcript_not_stored)." },
    speaker_linkedin_url: { type: "string" },
    speaker_email: { type: "string" },
    company_domain: { type: "string" },
    audience_id: { type: "string", description: "Optional target audience persona the speaker represents." },
  },
  create_visual_asset_upload: {
    file_name: { type: "string", description: "create_upload_url: the file's name with its extension, e.g. launch.mp4." },
    mime_type: { type: "string", description: "The file's type: image/*, video/* or audio/* (MP4 video is video/mp4). Documents go to manage_knowledge_file." },
    size_bytes: { type: "integer", description: "create_upload_url: exact size in bytes. Up to 2 GB per file; the kit and account storage quota also applies." },
    asset_type: { type: "string", enum: ["logo", "product", "icon", "photo", "other"], description: "Kind of asset; video and audio use other (the default)." },
  },
  finalize_visual_asset_upload: {
    path: { type: "string", description: "finalize/cancel: the path create_upload_url returned." },
    title: { type: "string" },
    description: { type: "string" },
    tags: { type: "array", items: { type: "string" } },
    product_id: { type: "string", description: "finalize: a product of this kit the asset shows." },
    is_private: { type: "boolean" },
    generation: {
      type: "object",
      description: "finalize: send whenever you generated the file with AI. Shown on the asset so the prompt can be reused. prompt, model, provider required.",
      properties: {
        prompt: { type: "string", description: "The exact final prompt sent to the model." },
        model: { type: "string", description: "Model id, e.g. seedance_2_0." },
        provider: { type: "string", description: "e.g. Higgsfield, Bria, Google." },
        prompt_structure: { description: "How the prompt is built, e.g. a list of shots with start_s, end_s, subject, action, camera, lighting, style, audio, on_screen_text." },
        brand_kit_inputs: { type: "array", items: { type: "string" }, description: "Brand kit fields the prompt used, e.g. core.taglines, visuals.primary_color." },
        reference_assets: { type: "array", items: { type: "string" }, description: "Visual asset ids of this kit used as references." },
        parameters: { type: "object", description: "e.g. duration, aspect_ratio, resolution, seed, audio." },
        negative_prompt: { type: "string" },
        job_id: { type: "string", description: "The provider's generation id." },
        generated_by: { type: "string", description: "Agent and tool, e.g. Claude Code via Higgsfield MCP." },
      },
      required: ["prompt", "model", "provider"],
      additionalProperties: false,
    },
  },
  create_competitor_outcome: {
    kind: { type: "string", enum: [...OUTCOME_KIND_VALUES] },
    reason: { type: "string", description: "add_outcome: why we won or lost." },
    evidence_kind: { type: "string", enum: [...OUTCOME_EVIDENCE_KIND_VALUES] },
    evidence_ref: { type: "string", description: "add_outcome: URL, CRM id, document title or call." },
    observed_at: { type: "string", description: "YYYY-MM-DD" },
    origin: { type: "string", enum: ["page_verbatim", "scrape_inferred", "ai_generated", "customer_stated", "operator_entered"] },
  },
  delete_competitor_outcome: {
    outcome_id: { type: "string", description: "remove_outcome: id from the competitor's outcomes." },
  },
  set_rule_override: {
    rule_key: { type: "string", description: "A key from check_draft house_rules." },
    disabled: { type: "boolean", description: "true (default): off." },
  },
  extract_review_quotes: {
    review_ids: { type: "array", items: { type: "string" }, maxItems: MAX_WAIT_REVIEW_IDS, description: `create_from_review: up to ${MAX_WAIT_REVIEW_IDS} stored own-brand review ids to read now (returns the quotes). Omit to read unread reviews in the background (returns run_id).` },
    limit: { type: "number", description: "create_from_review without review_ids: reviews to read (default 50, max 200)." },
    force: { type: "boolean", description: "create_from_review: re-read reviews already read." },
  },
};

// deno-lint-ignore no-explicit-any
type Defs = Map<string, any>;

function routerSchema(router: string, defs: Defs, extraProps: Record<string, unknown> = {}) {
  const spec = V3_ROUTERS[router];
  const hidden = HIDDEN_INNER_KEYS[router] ?? {};
  const inners = new Set<string>();
  for (const v of Object.keys(spec.routes)) {
    if (spec.kindRoutes && v !== "recompute_fit") for (const k of Object.keys(spec.kindRoutes)) inners.add(spec.kindRoutes[k][v]);
    else inners.add(spec.routes[v]);
  }
  const props: Record<string, unknown> = {};
  for (const inner of inners) {
    const source = NEW_PROPS[inner] ?? defs.get(inner)?.inputSchema?.properties ?? {};
    for (const [k, v] of Object.entries(source)) {
      if (COMMON_ARGS.includes(k) || k === "confirm_token" || k in hidden || k in props) continue;
      props[k] = v;
    }
  }
  return {
    type: "object",
    properties: {
      brand_kit_id: kitId,
      [spec.selector]: { type: "string", enum: Object.keys(spec.routes) },
      ...extraProps,
      ...props,
      dry_run: dryRun,
      confirm,
    },
    required: ["brand_kit_id", spec.selector],
  };
}

function updateBrandKitSchema(defs: Defs) {
  const fields = makeFieldHelpers(defs);
  const sectionProps: Record<string, unknown> = {};
  for (const s of UPDATE_SECTION_KEYS) {
    const spec = UPDATE_SECTIONS[s];
    const inner = defs.get(spec.tool)?.inputSchema?.properties ?? {};
    const props: Record<string, unknown> = {};
    for (const k of fields.innerFields(spec.tool)) props[k] = inner[k];
    if (s === "expression") {
      props.platform_overrides = {
        type: "object",
        description: `Per-platform voice overrides, keyed by platform (e.g. linkedin), each an object of ${OVERRIDABLE_EXPRESSION_FIELDS.join(", ")}. Merged field by field; null clears one override. The platform's social profile must be connected.`,
        additionalProperties: { type: "object" },
      };
    }
    if (s === "governance") {
      props.platform_rules = {
        type: "object",
        description: "Platform-specific writing rules: { enabled: boolean, rules?: [{ platform, rule, isHard? }] }. Patches writing_constraints only.",
        properties: { enabled: { type: "boolean" }, rules: { type: "array", items: { type: "object" } } },
        required: ["enabled"],
      };
    }
    sectionProps[s] = { type: "object", additionalProperties: false, properties: props };
  }
  (sectionProps.basics as { description?: string }).description = "Kit basics: name, description, long_summary, tagline, website_url, social URLs, industry_details, og_image_url, additional_colors.";
  return {
    type: "object",
    properties: { brand_kit_id: kitId, ...sectionProps, dry_run: dryRun, confirm },
    required: ["brand_kit_id"],
  };
}

/** The write tool list, given the 2.x definitions to take field schemas from. */
export function buildV3WriteTools(legacy: ToolDef[]): ToolDef[] {
  const defs: Defs = new Map(legacy.map((t) => [t.name, t]));
  const legacySchema = (name: string) => {
    const d = defs.get(name);
    if (!d) throw new Error(`3.0 write tool ${name} expects a 2.x definition`);
    return d.inputSchema;
  };
  /** A 2.x schema with the 3.0 dry_run and confirm wording (the job rule lives in instructions.ts). */
  const withV3Commit = (schema: Record<string, unknown>) => {
    const props = (schema as { properties?: Record<string, unknown> }).properties ?? {};
    return { ...schema, properties: { ...props, dry_run: dryRun, confirm } };
  };

  // Field descriptions come from the 2.x schemas and name 2.x tools; they are
  // rewritten to the 3.0 call like any other server-authored guidance.
  return translateRetiredNames([
    {
      name: "update_brand_kit",
      title: "Update Brand Kit Sections",
      description:
        `Edits the kit's single-row sections. Pass one object per section to change: ${UPDATE_SECTION_KEYS.join(", ")}; only the fields you send are written. Several sections in one call apply atomically: every field and every section's write scope is checked first, and if one section fails, the sections already written are restored. A field in the wrong section, or in none, is rejected with the valid fields. Returns each section's result. Free.${CARD_LIST_RULES}`,
      inputSchema: updateBrandKitSchema(defs),
      annotations: WRITE_IDEMPOTENT,
    },
    {
      name: "create_brand_kit_from_url",
      title: "Create Brand Kit From URL",
      description:
        "Creates a new brand kit from a website: scrapes name, description, colors, typography, logo and social profiles; in the background reads product and pricing pages (unless products: false) and adds competitors, audience personas, company ICPs and customers. Returns brand_kit_id and run_id (poll get_run). Credits: 1 for the extraction, 1 per product page (up to 7), 1 per competitor and enrichment step, plan-bounded.",
      inputSchema: withV3Commit(legacySchema("create_brand_kit_from_url")),
      annotations: WRITE_OPEN,
    },
    {
      name: "manage_product",
      title: "Create or Update a Product",
      description: "Creates or edits one product or service. action create needs name; update needs product_id and changes only the fields sent (associations add/remove are diffs). Returns the saved row. Free.",
      inputSchema: routerSchema("manage_product", defs),
      annotations: WRITE,
    },
    {
      name: "manage_partner",
      title: "Create or Update a Partner",
      description: "Creates or edits one brand partner or integration. action create needs name and partner_type; update needs partner_id. Returns the saved row. Free.",
      inputSchema: routerSchema("manage_partner", defs),
      annotations: WRITE,
    },
    {
      name: "manage_audience_persona",
      title: "Create or Update an Audience Persona",
      description: "Creates or edits one target audience (buyer) persona. action create needs persona_name and audience_kind; update needs persona_id. Closed vocabularies are in get_reference library: \"persona_vocabulary\". Returns the saved row. Free.",
      inputSchema: routerSchema("manage_audience_persona", defs),
      annotations: WRITE,
    },
    {
      name: "manage_ai_persona",
      title: "Create or Update an AI Persona",
      description: "Creates or edits one AI persona the brand speaks as (not a buyer persona). action create needs name and purpose_type; update needs persona_id. Returns the saved row. Free.",
      inputSchema: routerSchema("manage_ai_persona", defs),
      annotations: WRITE,
    },
    {
      name: "manage_company_profile",
      title: "Create or Update a Customer or Company ICP",
      description: `Creates or edits a company profile. kind: ${COMPANY_PROFILE_KINDS.join(" (a real customer) or ")} (an ideal company archetype). action create needs name; update needs profile_id. action recompute_fit rescores every customer against the ICPs (no kind). Returns the saved row or the fit distribution. Free.`,
      inputSchema: routerSchema("manage_company_profile", defs, {
        kind: { type: "string", enum: [...COMPANY_PROFILE_KINDS], description: "create and update: which kind of profile." },
        profile_id: { type: "string", description: "update: the profile's id." },
      }),
      annotations: WRITE,
    },
    {
      name: "manage_competitor",
      title: "Manage Competitors",
      description: "action create adds a competitor by url (scraped; skip_scrape to skip) and update edits competitor_id; both free. accept_suggestions adds chosen suggestions with enrichment (1 credit each; dry_run, then confirm: true; returns run_id). dismiss_suggestions rejects pending suggestions (suggestion_ids, or all). add_outcome / remove_outcome: win or loss reasons with evidence, free. Pending suggestions: get_brand_kit sections: [\"competitor_suggestions\"].",
      inputSchema: routerSchema("manage_competitor", defs),
      annotations: WRITE_OPEN,
    },
    {
      name: "manage_expression_example",
      title: "Create or Update an Expression Example",
      description: "Creates or edits one approved writing example. action create needs platform, context_type and user_response (values: get_reference library: \"expression_example_options\"); update needs example_id. Returns the saved row. Free.",
      inputSchema: routerSchema("manage_expression_example", defs),
      annotations: WRITE,
    },
    {
      name: "manage_logo_asset",
      title: "Create or Update a Logo Asset",
      description: "Registers a logo or visual asset by public URL (action create: label, url) or edits it (action update: asset_id; url replaces the image). The image is downloaded and stored in the kit's own storage; a URL that does not serve an image is refused. The keys logo, favicon and og_image are the built-in slots: a filled slot is updated, never duplicated. Returns the saved row. Free.",
      inputSchema: routerSchema("manage_logo_asset", defs),
      annotations: WRITE,
    },
    {
      name: "manage_knowledge_file",
      title: "Upload or Update a Knowledge File",
      description: "action upload stores a text, markdown or JSON file sent inline (up to 5 MB); create_upload_url returns a signed URL for a binary file (PDF, DOCX, audio); update edits metadata or text content (file_id). Returns the file row. Needs the knowledge_files:write scope. Free.",
      inputSchema: routerSchema("manage_knowledge_file", defs),
      annotations: WRITE,
    },
    {
      name: "manage_visual_asset",
      title: "Upload a Visual Asset (Image, Video or Audio)",
      description: "Uploads an image, video or audio file to the kit's Visual Assets in three steps. action create_upload_url (file_name, mime_type, size_bytes) checks the type and storage quota and returns upload_url and path; PUT the raw bytes to upload_url with Content-Type set to mime_type; then action finalize (path, optional title, description, tags) checks the file's real format and saves it, returning the asset with public_url. If you generated the file with AI, always pass generation (the exact prompt, its structure, model, provider, and the brand kit inputs and reference assets used). action cancel (path) drops an upload never finalized. Needs a client that can send file bytes (Claude Code, Cowork). MP4 (H.264 and AAC) plays everywhere. Up to 2 GB per file; the storage quota also applies. List what is already there with get_brand_kit sections: [\"visual_assets\"]. Free.",
      inputSchema: routerSchema("manage_visual_asset", defs),
      annotations: WRITE,
    },
    {
      name: "manage_customer_quote",
      title: "Manage Customer Quotes",
      description: "action create saves a customer quote with its source: source_url (page or PDF; 1 credit, dry_run then confirm: true) or knowledge_file_id (attached file or call transcript; free); external_ref alone waits for review. The server checks it: word for word, speaker's full name within 300 characters (in a transcript, the turn holder), role stated. All pass: approved, in the source's wording; otherwise proposed with pending_reasons. Pasted source text and verified flags are refused. update edits quote_id; a text change re-checks it. create_from_review extracts quotes from stored reviews (word for word in a 4-5 star review: approved); 1 credit per 10 reviews; dry_run then confirm: true.",
      inputSchema: routerSchema("manage_customer_quote", defs),
      annotations: WRITE,
    },
    {
      name: "manage_objection",
      title: "Manage Buyer Objections",
      description: "action create or update an objection (objection_id); link it to an ICP or persona (objection_id, target_type, rationale) or unlink (link_id); add_evidence appends a sourced excerpt. Follows the kit's validation mode: a change to something a person reviewed is staged in their review queue. Free.",
      inputSchema: routerSchema("manage_objection", defs),
      annotations: WRITE,
    },
    {
      name: "manage_anti_slop_rule",
      title: "Create or Update an Anti-Slop Rule",
      description: "Creates or edits a banned-term or AI-tell rule (action create: rule_type, value; update: rule_id). check_draft enforces these. Follows the kit's validation mode. switch_house_rule turns a house rule off here (rule_key, reason). Free.",
      inputSchema: routerSchema("manage_anti_slop_rule", defs),
      annotations: WRITE,
    },
    {
      name: "manage_attack_angle",
      title: "Create or Update an Attack Angle",
      description: "Creates or edits one outreach attack angle with its test status (action create: pain, opener_angle; update: angle_id). Follows the kit's validation mode. Free.",
      inputSchema: routerSchema("manage_attack_angle", defs),
      annotations: WRITE,
    },
    {
      name: "review_records",
      title: "Approve or Reject Records Waiting for Review",
      description: `Decides items waiting on a person: customer quotes with status proposed, competitor suggestions, scraped social posts (review_state pending) and staged changes in the review queue (proposal). decision reject always works. decision approve is refused unless the record passes a machine check (a quote still found word for word in its 4 or 5 star linked review); otherwise a person must approve it in the app. Returns a result per id. Free.`,
      inputSchema: {
        type: "object",
        properties: {
          brand_kit_id: kitId,
          record_type: { type: "string", enum: [...REVIEW_RECORD_TYPES] },
          ids: { type: "array", items: { type: "string" }, minItems: 1, maxItems: MAX_REVIEW_IDS, description: "Record ids from get_brand_kit (customer_quotes with include_proposed, competitor_suggestions) or get_source_content (social_posts)." },
          decision: { type: "string", enum: [...REVIEW_DECISIONS] },
          note: { type: "string", description: "Optional reason, kept with a rejected quote." },
          dry_run: dryRun,
          confirm,
        },
        required: ["brand_kit_id", "record_type", "ids", "decision"],
      },
      annotations: WRITE,
    },
    {
      name: "archive_records",
      title: "Archive, Restore or Flag Records",
      description: "action archive soft-deletes records (hidden from reads, restorable; this replaces every hard delete); restore brings back ids or a whole archive_batch_id; set_flags locks records against assistant edits or hides them from assistants. Works on all thirteen record kinds. Returns the affected ids. Free.",
      inputSchema: routerSchema("archive_records", defs),
      annotations: WRITE_IDEMPOTENT,
    },
    {
      name: "scrape_source",
      title: "Scrape a Source Into the Kit",
      description: "Fetches live web content into the kit. source: website (the brand's site, read by audience and customer detection), reviews (own or a competitor's review sites), social_profile (a profile or its posts), company_url (a customer or ICP company's site, saved as a profile), content_library (blog articles), products (product, platform and pricing pages; each offering saved with its kind and parent). Returns what was stored and run_id for background jobs. Credits: 1 for website and company_url, 1 per products page (up to 7), per item for reviews, posts and articles.",
      inputSchema: routerSchema("scrape_source", defs),
      annotations: WRITE_OPEN,
    },
    {
      name: "enrich_record",
      title: "Enrich a Record With AI Research",
      description: "Fills one record's fields with server-side research. target: audience_persona (persona_id), company_profile (profile_id), product (product_id), competitor_positioning, competitor_icp, competitor_refresh (competitor_id; refresh re-scrapes and chains both), color_usage (free, no AI). mode initial or augment. Returns written fields and run_id. 1 credit (refresh up to 3). dry_run first, then confirm: true.",
      inputSchema: routerSchema("enrich_record", defs),
      annotations: WRITE_OPEN,
    },
    {
      name: "generate_records",
      title: "Generate Records With AI",
      description: `Generates new records from the kit. kind: audience_candidates, audience_persona, customers (from the stored website scrape), company_icps, ai_persona, disclosure_statement, competitor_suggestions (staged for review, returns run_id). For ${[...GENERATE_PERSIST_KINDS].join(", ")}, persist: false (the default) returns the draft without saving. 1 credit per call except competitor_suggestions. dry_run first, then confirm: true.`,
      inputSchema: routerSchema("generate_records", defs, {
        persist: { type: "boolean", description: `${[...GENERATE_PERSIST_KINDS].join(", ")} only: save the generated records. Default false.` },
      }),
      annotations: WRITE_OPEN,
    },
    {
      name: "draft_brand_content",
      title: "Draft or Approve Brand Content",
      description: "action draft writes on-brand content from a brief and checks it against the kit's rules (2 credits, nothing saved; dry_run returns the free brief). action approve saves the user-approved title and body to the kit's content history (free). Returns the draft and its check report.",
      inputSchema: routerSchema("draft_brand_content", defs),
      annotations: WRITE,
    },
    {
      name: "approve_write_batch",
      title: "Approve a Batch of Writes",
      description: "When writes need explicit confirmation, show the user the planned writes for one kit and, after they approve, call this for a confirm_token to pass on each write instead of confirm: true. Covers up to max_writes writes (default 25, max 50) for 10 minutes. Never call it without the user's approval. Free.",
      inputSchema: legacySchema("approve_write_batch"),
      annotations: WRITE,
    },
    {
      name: "batch_call",
      title: "Batch Record Writes (Sequential, Not Atomic)",
      description: "Up to 25 record writes in one request: manage_audience_persona, manage_company_profile, manage_product, manage_competitor (create, update), manage_expression_example, manage_ai_persona, enrich_record (audience_persona, company_profile), scrape_source (company_url). Each operation is { tool, args }, action inside args. Not atomic: each reports its own status; a failure does not undo earlier ones. dry_run previews all. If the user requires confirmation, one top-level confirm: true covers the batch; without it nothing is written.",
      inputSchema: {
        ...legacySchema("batch_call"),
        properties: {
          ...legacySchema("batch_call").properties,
          operations: {
            type: "array",
            maxItems: 25,
            items: {
              type: "object",
              properties: {
                tool: { type: "string", description: "A 3.0 tool name, e.g. manage_product." },
                args: { type: "object", description: "That tool's arguments, including its action/target/source; brand_kit_id is taken from the batch." },
              },
              required: ["tool", "args"],
            },
          },
        },
      },
      annotations: WRITE,
    },
  ]);
}

/**
 * The advertised list with the 3.0 write surface applied: retired write names
 * gone, the 3.0 write tools added. Kept names (update_brand_kit,
 * create_brand_kit_from_url, archive_records, draft_brand_content,
 * approve_write_batch, batch_call) take their 3.0 definition.
 */
export function applyV3WriteSurface(advertised: ToolDef[], legacy: ToolDef[], enabled = MCP_V3_WRITE_SURFACE): ToolDef[] {
  if (!enabled) return advertised;
  const writes = buildV3WriteTools(legacy);
  const names = new Set(writes.map((t) => t.name));
  const retired = new Set<string>(V3_RETIRED_WRITE_TOOLS);
  return [...advertised.filter((t) => !retired.has(t.name) && !names.has(t.name)), ...writes].map((t) =>
    // Every tool that changes kit state takes the change-log inputs
    // (provenance.ts); executeTool applies the same rule from readOnlyHint.
    t.annotations?.readOnlyHint === false && t.name !== "approve_write_batch"
      ? { ...t, inputSchema: withProvenanceSchema(t.inputSchema) }
      : t
  );
}
