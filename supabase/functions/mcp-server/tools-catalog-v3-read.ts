/**
 * MCP 3.0 read tool definitions, and the switch that puts them in tools/list.
 *
 * Descriptions follow the 3.0 labeling standard: what the tool does, when to
 * use it, what it returns, and what it costs. Every read is free: none of the
 * 2.x handlers these route to spends credits or calls a paid AI provider.
 *
 * Tools that keep their 2.x name and arguments (list_brand_kits,
 * get_knowledge_file, doctor, get_brand_context_for_agent) take their
 * inputSchema from the 2.x definition at runtime, so a schema change made
 * there (for example a new task_type) flows through without editing this file.
 */
import { readOnlyAnnotation } from "./constants.ts";
import { MCP_V3_READ_SURFACE, V3_RETIRED_READ_TOOLS } from "./surface-v3.ts";
import {
  AUDIT_VIEW_NAMES,
  BRIEFING_INCLUDES,
  CONTEXT_OUTPUTS,
  GET_BRAND_KIT_SECTION_KEYS,
  MAX_LOGO_IDS,
  REFERENCE_LIBRARIES,
  SOURCE_KINDS,
  WRITE_HISTORY_ACTIONS,
} from "./tools/v3-read-handlers.ts";

export interface ToolDef {
  name: string;
  title?: string;
  description?: string;
  // deno-lint-ignore no-explicit-any
  inputSchema?: any;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
  [key: string]: unknown;
}

const kitId = { type: "string", description: "Brand kit UUID from list_brand_kits." };

/** Read-only, no side effects, same answer twice, nothing fetched from the web. */
const READ = { ...readOnlyAnnotation };

export const V3_READ_TOOLS: ToolDef[] = [
  {
    name: "list_brand_kits",
    title: "List Brand Kits",
    description:
      "Lists every brand kit the user can access, owned or shared. Use it first when you do not have a brand_kit_id; never guess one. Returns id, name and metadata per kit, membership_role, and whether this credential can write the kit and its knowledge files. Free.",
    annotations: READ,
  },
  {
    name: "get_agent_briefing",
    title: "Get Agent Briefing",
    description:
      "Session bootstrap: call once at the start of a session. Without brand_kit_id it returns the accessible kits. With brand_kit_id it returns kit metadata, per-section health, the canonical next step and a ranked backlog. Always includes account_settings (whether writes need confirm: true, plus known issues). include: [\"tool_map\"] adds the section-to-tool map. Free.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: { type: "string", description: "Optional. Omit to list kits; pass for the full briefing on one kit." },
        include: {
          type: "array",
          items: { type: "string", enum: [...BRIEFING_INCLUDES] },
          description: "Optional extras. tool_map: which tools read and write each section.",
        },
      },
      required: [],
    },
    annotations: READ,
  },
  {
    name: "get_brand_kit",
    title: "Get Brand Kit Sections",
    description:
      "Reads any part of a brand kit. Use it whenever a task needs brand data, asking only for the sections the task needs. With no sections it returns the compact summary plus available_sections, a list of every section and what it holds. Returns { brand_kit_id, sections: { <name>: data } } and an errors map if a section failed. sections: [\"all\"] returns the whole kit and is large. Free.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: kitId,
        sections: {
          type: "array",
          items: { type: "string", enum: GET_BRAND_KIT_SECTION_KEYS },
          description: "Sections to return. Omit for the summary. Before drafting content, ask for expression and governance.",
        },
        fields: {
          type: "array",
          items: { type: "string" },
          description: "Optional subset of top-level field names, applied by sections that support it (core, personality, expression, governance, visuals, seo, products, audience, ai_personas, competitors, customers, company_icps). audience rejects unknown names and lists the valid ones (job_title is inside professional_context).",
        },
        view: { type: "string", enum: ["full", "index"], description: "ai_personas only: index returns a slim list. Default full." },
        ids: {
          type: "array",
          items: { type: "string" },
          maxItems: MAX_LOGO_IDS,
          description: "logo_assets or visual_assets (one per call): return the full rows for these asset ids. visual_assets full rows add ai_analysis, vgl_schema and source_metadata.",
        },
        platform: { type: "string", description: "platform_expressions: the expression merged with this platform's overrides, e.g. linkedin. reviews: one review site, e.g. g2." },
        filter: {
          type: "object",
          description: "Optional list filters. knowledge_files: category, platform_context, tags (any match). customer_quotes: company_profile_id, include_proposed (also quotes waiting for review; not usable proof). attack_angles: persona_id, status. content_drafts: limit. visual_assets: media (image, video, audio), asset_type, tags (any match), limit (default 100, max 500). reviews: competitor_id (\"own\" for the brand's sites), limit (reviews per site, default 20, max 100).",
          properties: {
            category: { type: "string" },
            platform_context: { type: "string" },
            tags: { type: "array", items: { type: "string" } },
            company_profile_id: { type: "string" },
            include_proposed: { type: "boolean" },
            persona_id: { type: "string" },
            status: { type: "string", enum: ["hypothesis", "testing", "winner", "killed"] },
            limit: { type: "number" },
            media: { type: "string", enum: ["image", "video", "audio"] },
            asset_type: { type: "string", enum: ["logo", "product", "icon", "photo", "other"] },
            competitor_id: { type: "string" },
          },
          additionalProperties: false,
        },
      },
      required: ["brand_kit_id"],
    },
    annotations: READ,
  },
  {
    name: "get_brand_context_for_agent",
    title: "Get Brand Context for a Task",
    description:
      "Assembles the brand context a task needs in one call. Use it before writing or reviewing anything for the brand: task_type content_generation with the target platform returns voice, governance (banned terms, hard constraints), examples, audience and the knowledge-file index. output: \"system_prompt\" with persona_name returns a ready-to-use system prompt for one AI persona. Free.",
    annotations: READ,
  },
  {
    name: "audit_brand_kit",
    title: "Audit Brand Kit",
    description:
      "Analyzes a kit and reports what to fix. view: completeness (default) scores every section and lists gaps; next_step returns the next action in dependency order; consistency cross-checks the kit against itself; customer_base summarizes real customers; lookalikes suggests companies like the best customers; governance_lint lists authored fields that break the kit's writing rules (read-only). Free. To check a draft, use check_draft.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: kitId,
        view: { type: "string", enum: [...AUDIT_VIEW_NAMES], description: "Which analysis to run. Default completeness." },
      },
      required: ["brand_kit_id"],
    },
    annotations: READ,
  },
  {
    name: "check_draft",
    title: "Check Draft Against Brand Rules",
    description:
      "Checks writing against the kit's own rules (anti-slop rules, negative directory, writing constraints) plus the house and baseline rules. Use it on every draft before showing it. Banned terms match common forms. Returns hard and soft violations with the match and a fix, passed (no hard violation), not_checked (prose rules it cannot test: review the draft against those yourself), house_rules (applied and switched off) and next_step. Deterministic, no AI call. Free.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: kitId,
        draft_text: { type: "string", description: "The draft, as plain text (up to 50,000 characters)." },
        platform: { type: "string", description: "Optional target platform, so platform-scoped rules apply, e.g. linkedin." },
        apply_operator_rules: { type: "boolean", description: "Apply house and baseline writing rules. Default true." },
      },
      required: ["brand_kit_id", "draft_text"],
    },
    annotations: READ,
  },
  {
    name: "get_knowledge_file",
    title: "Get Knowledge File",
    description:
      "Returns the full content and metadata of one knowledge file. Use it after the knowledge-file index (get_brand_kit sections: [\"knowledge_files\"], or the context bundle) shows a file whose relevance_hint matches the task. Returns extracted text or the raw markdown/JSON body. Free.",
    annotations: READ,
  },
  {
    name: "get_source_content",
    title: "Get Scraped Source Content",
    description:
      "Reads source material the kit has already captured; it never fetches the web. source: scrape_runs (social scrape status, id = run id), social_posts (scraped posts with up to 20 comments each and media paths; platform, limit), content_library (blog index; limit, offset, search, import_status; or one article by id, url or slug), raw_scrape (stored website scrape; id = post id, path, fields). Returns the stored rows. Free.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: kitId,
        source: { type: "string", enum: [...SOURCE_KINDS], description: "Which store to read." },
        id: { type: "string", description: "scrape_runs: run id. content_library: post id for one article. raw_scrape: post id." },
        url: { type: "string", description: "content_library: one article by URL." },
        slug: { type: "string", description: "content_library: one article by slug." },
        include_html: { type: "boolean", description: "content_library article: also return the HTML body." },
        search: { type: "string", description: "content_library: text search over titles." },
        import_status: { type: "string", description: "content_library: filter by import status." },
        platform: { type: "string", enum: ["instagram", "linkedin", "facebook", "tiktok", "youtube", "twitter"], description: "social_posts: one platform." },
        path: { type: "string", description: "raw_scrape: storage path of the scrape." },
        fields: { type: "array", items: { type: "string" }, description: "raw_scrape: fields to return; omit for a map of what exists." },
        limit: { type: "number", description: "Page size for lists." },
        offset: { type: "number", description: "content_library: page offset." },
      },
      required: ["brand_kit_id", "source"],
    },
    annotations: READ,
  },
  {
    name: "get_reference",
    title: "Get Reference Library",
    description:
      "Returns platform reference data that writes must conform to; needs no brand_kit_id. library: archetypes (voice archetypes, with id for one, category to filter), governance_platforms, persona_vocabulary (allowed persona field values), compliance_standards, disclosure_questions (AI diligence question sets), expression_example_options (allowed platform and context_type values), objections (shared B2B objection library). Free.",
    inputSchema: {
      type: "object",
      properties: {
        library: { type: "string", enum: Object.keys(REFERENCE_LIBRARIES), description: "Which library to read." },
        id: { type: "string", description: "archetypes only: one archetype by id." },
        category: { type: "string", enum: ["core", "functional_collective", "relational_emotional"], description: "archetypes only: filter by category." },
      },
      required: ["library"],
    },
    annotations: READ,
  },
  {
    name: "get_write_history",
    title: "Get Write History",
    description:
      "Shows what MCP writes changed. action: history (default) returns the recent audit trail for a kit (tool, operation, section, row, changed columns, status, time; 30-day retention; section and limit filter it). action: verify reads a table now and reports whether a write's fields actually persisted. Free.",
    inputSchema: {
      type: "object",
      properties: {
        brand_kit_id: kitId,
        action: { type: "string", enum: [...WRITE_HISTORY_ACTIONS], description: "Default history." },
        section: { type: "string", description: "history: section filter, e.g. core, expression, products." },
        limit: { type: "number", description: "history: max entries (default 25, max 100)." },
        include_dry_runs: { type: "boolean", description: "history: include dry runs. Default false." },
        table: { type: "string", description: "verify: the table the write targeted." },
        record_id: { type: "string", description: "verify: the row id, for collection tables." },
        fields: { type: "array", items: { type: "string" }, description: "verify: fields to check." },
      },
      required: ["brand_kit_id"],
    },
    annotations: READ,
  },
  {
    name: "doctor",
    title: "Connector Health Check",
    description:
      "Checks the connection: database reachability, whether the website reader answers, and the error rate over your last 50 calls split by who can fix each error. Use it when calls start failing, before retrying. Returns healthy or degraded with the evidence. Free.",
    // Pings the website reader's API, so it reaches outside this server.
    annotations: { ...READ, openWorldHint: true },
  },
  {
    name: "get_run",
    title: "Get Job Run Status",
    description:
      "Reports a background job (scrape_source, enrich_record, generate_records and the other credit jobs) from the run_id its tool returned. Returns status, done, stalled, progress, steps, credits spent, what was written, sources, error and next_step. Call it until done is true. Free.",
    inputSchema: {
      type: "object",
      properties: { run_id: { type: "string", description: "The run_id a job tool returned." } },
      required: ["run_id"],
    },
    annotations: READ,
  },
];

const V3_BY_NAME = new Map(V3_READ_TOOLS.map((t) => [t.name, t]));

/** Kept names whose arguments did not change take the 2.x inputSchema. */
const SCHEMA_FROM_LEGACY = new Set(["list_brand_kits", "get_knowledge_file", "doctor", "get_brand_context_for_agent"]);

/** get_brand_context_for_agent gains `output`; everything else is the 2.x schema. */
function contextSchema(legacySchema: ToolDef["inputSchema"]) {
  return {
    ...legacySchema,
    properties: {
      ...(legacySchema?.properties ?? {}),
      persona_name: {
        type: "string",
        description: "AI persona to embody. Required with output: \"system_prompt\" (any task_type; persona_embodiment reads best).",
      },
      output: {
        type: "string",
        enum: [...CONTEXT_OUTPUTS],
        description: "bundle (default): the context bundle. system_prompt: one AI persona's ready-to-use system prompt, needs persona_name.",
      },
    },
  };
}

/**
 * The advertised tool list. With the 3.0 read surface on, the 3.0 read tools
 * come first (reads before writes, in a fixed order), retired names are gone,
 * and everything else keeps its 2.x definition and relative order.
 */
export function applyV3ReadSurface(legacy: ToolDef[], enabled = MCP_V3_READ_SURFACE): ToolDef[] {
  if (!enabled) return legacy;
  const legacyByName = new Map(legacy.map((t) => [t.name, t]));
  const reads = V3_READ_TOOLS.map((def) => {
    const old = legacyByName.get(def.name);
    if (!SCHEMA_FROM_LEGACY.has(def.name)) return def;
    if (!old) throw new Error(`3.0 read tool ${def.name} expects a 2.x definition to take its schema from`);
    const inputSchema = def.name === "get_brand_context_for_agent" ? contextSchema(old.inputSchema) : old.inputSchema;
    return { ...def, inputSchema };
  });
  const retired = new Set<string>(V3_RETIRED_READ_TOOLS);
  const rest = legacy.filter((t) => !retired.has(t.name) && !V3_BY_NAME.has(t.name));
  return [...reads, ...rest];
}
