/**
 * MCP 3.0 consolidated read tools.
 *
 * Every tool here is a thin router: it validates its selector (`sections`,
 * `view`, `source`, `library`, `action`, `output`), rewrites the arguments into
 * the shape the existing 2.x handler expects, and calls that handler with the
 * caller's own context. No read logic is duplicated, so each handler's access
 * check, scope handling and archived/agent-excluded filtering apply unchanged.
 *
 * The handlers are passed in (buildV3ReadHandlers) rather than imported from
 * dispatch.ts, so this module has no import cycle and tests can drive it with
 * the real table: the 2.x handlers plus the 3.0-only inner reads
 * (list_visual_assets), the same INNER_HANDLERS the write routers get.
 *
 * Usage resolution: `mcp_request_logs.tool_name` records only the outer name,
 * so each router parks its selector on the same row as `operation: 'read'`
 * plus `resource_type: '<key>:<values>'` (audit.ts). Reads with
 * operation='read' are already excluded from get_write_history and the app's
 * write log, so this adds resolution without leaking reads into write history.
 */
import type { ToolArgs, ToolHandler, ToolHandlerContext, ToolHandlerResult } from "./types.ts";
import { toolError } from "../tool-errors.ts";
import { recordAuditFields } from "../audit.ts";
import { translateRetiredNames } from "../retired-names.ts";
import { requireBrandKitReadAccess } from "./access-helpers.ts";
import { lintExistingContent } from "../../_shared/kit-writing-rules.ts";

type LegacyTable = Record<string, ToolHandler>;

interface SectionSpec {
  /** What the section holds, quoted back in the default response. */
  holds: string;
  /** The 2.x handler (and its arguments) that serves this section. */
  route: (input: SectionInput) => { tool: string; args: ToolArgs };
}

interface SectionInput {
  brand_kit_id: string;
  fields?: string[];
  view?: string;
  platform?: string;
  filter: Record<string, unknown>;
  ids?: string[];
}

const withFields = (tool: string) => (i: SectionInput) => ({
  tool,
  args: { brand_kit_id: i.brand_kit_id, ...(i.fields ? { fields: i.fields } : {}) },
});
const plain = (tool: string) => (i: SectionInput) => ({ tool, args: { brand_kit_id: i.brand_kit_id } });
const pick = (filter: Record<string, unknown>, keys: string[]) =>
  Object.fromEntries(keys.filter((k) => filter[k] !== undefined).map((k) => [k, filter[k]]));

/** Section key to 2.x handler. Order is the order the default response lists them. */
export const GET_BRAND_KIT_SECTIONS: Record<string, SectionSpec> = {
  summary: { holds: "compact overview (~500 tokens): name, tagline, mission, vision, top traits and values, tone, key constraints, products, primary audiences", route: plain("get_brand_kit_summary") },
  core: { holds: "mission, vision, brand story, promises, taglines, storytelling elements, industry classification", route: withFields("get_brand_kit_core") },
  personality: { holds: "personality traits, brand values, archetypes", route: withFields("get_brand_kit_personality") },
  expression: { holds: "tone of voice, tone dimensions, verbal and visual style, preferred terminology", route: withFields("get_brand_kit_expression") },
  platform_expressions: {
    holds: "per-platform expression overrides; pass platform for the merged view of one platform",
    route: (i) => i.platform
      ? { tool: "get_platform_expression", args: { brand_kit_id: i.brand_kit_id, platform: i.platform } }
      : { tool: "list_platform_expressions", args: { brand_kit_id: i.brand_kit_id } },
  },
  governance: { holds: "behavioral and writing constraints, negative directory (banned terms), compliance, disclosure", route: withFields("get_brand_kit_governance") },
  visuals: { holds: "colors, typography, logo URLs and visual identity fields on the kit row", route: withFields("get_brand_kit_visuals") },
  seo: { holds: "SEO keywords, meta defaults and search positioning", route: withFields("get_brand_kit_seo") },
  products: { holds: "products and services with USPs, benefits, pricing and associations", route: withFields("get_brand_kit_products") },
  partners: { holds: "brand partners and integrations with associations", route: plain("get_brand_kit_partners") },
  audience: { holds: "target audience (buyer) personas", route: withFields("get_brand_kit_audience") },
  ai_personas: {
    holds: "AI personas the brand speaks as; view: \"index\" returns a slim list",
    route: (i) => i.view === "index"
      ? { tool: "list_brand_kit_personas", args: { brand_kit_id: i.brand_kit_id } }
      : withFields("get_brand_kit_personas")(i),
  },
  competitors: { holds: "tracked competitors with positioning, visual identity, source, products they meet and win/loss outcomes", route: withFields("get_brand_kit_competitors") },
  customers: { holds: "real customer companies with why they bought and evidence", route: withFields("get_brand_kit_customers") },
  company_icps: { holds: "ideal company profiles (archetypes, not named accounts)", route: withFields("get_brand_kit_company_icps") },
  social_profiles: { holds: "linked company social profiles: bio, tagline, industry, headquarters, size, founded, website and audience counts", route: plain("get_brand_kit_social_profiles") },
  reviews: {
    holds: "review sites (G2, Capterra, Gartner, TrustRadius...) for the brand and its competitors, with rating, review count and the reviews; filter: competitor_id (or \"own\"), limit (reviews per site, default 20, max 100); platform narrows to one site",
    route: (i) => ({
      tool: "list_review_sites",
      args: { brand_kit_id: i.brand_kit_id, ...(i.platform ? { platform: i.platform } : {}), ...pick(i.filter, ["competitor_id", "limit"]) },
    }),
  },
  logo_assets: { holds: "logo and visual asset metadata; pass ids for full rows", route: plain("list_logo_assets") },
  visual_assets: {
    holds: "Visual Assets library (images, video, audio) with URLs and metadata; filter: media, asset_type, tags, limit; pass ids for full rows with ai_analysis and the generation record (prompt, structure, model) of AI-generated assets",
    route: (i) => ({
      tool: "list_visual_assets",
      args: { brand_kit_id: i.brand_kit_id, ...(i.ids ? { ids: i.ids } : pick(i.filter, ["media", "asset_type", "tags", "limit"])) },
    }),
  },
  expression_examples: { holds: "approved writing examples per platform and context", route: plain("list_expression_examples") },
  knowledge_files: {
    holds: "knowledge file index with relevance_hint (bodies via get_knowledge_file); filter: category, platform_context, tags",
    route: (i) => ({ tool: "list_knowledge_files", args: { brand_kit_id: i.brand_kit_id, ...pick(i.filter, ["category", "platform_context", "tags"]) } }),
  },
  customer_quotes: {
    holds: "approved customer quotes; filter: company_profile_id, include_proposed (also quotes waiting for review)",
    route: (i) => ({ tool: "list_customer_quotes", args: { brand_kit_id: i.brand_kit_id, ...pick(i.filter, ["company_profile_id", "include_proposed"]) } }),
  },
  objections: { holds: "buyer objections with responses, links and evidence", route: plain("list_objections") },
  anti_slop_rules: { holds: "banned terms and AI-tell rules for drafts", route: plain("list_anti_slop_rules") },
  attack_angles: {
    holds: "outreach attack angles with test status; filter: persona_id, status",
    route: (i) => ({ tool: "list_attack_angles", args: { brand_kit_id: i.brand_kit_id, ...pick(i.filter, ["persona_id", "status"]) } }),
  },
  content_drafts: {
    holds: "saved content drafts; filter: limit",
    route: (i) => ({ tool: "list_content_drafts", args: { brand_kit_id: i.brand_kit_id, ...pick(i.filter, ["limit"]) } }),
  },
  competitor_suggestions: {
    holds: "competitor suggestions waiting for approval (nothing saved yet); accept or dismiss with manage_competitor",
    route: plain("list_competitor_suggestions"),
  },
  all: { holds: "the full kit in one object (large; the 2.x get_brand_kit shape)", route: plain("get_brand_kit") },
};

export const GET_BRAND_KIT_SECTION_KEYS = Object.keys(GET_BRAND_KIT_SECTIONS);
export const GET_BRAND_KIT_FILTER_KEYS = ["category", "platform_context", "tags", "company_profile_id", "include_proposed", "persona_id", "status", "limit", "media", "asset_type", "competitor_id"];
/** Sections that take ids (full rows for those asset ids). One per call, so an id is never ambiguous. */
export const ID_SECTIONS = ["logo_assets", "visual_assets"] as const;
export const MAX_LOGO_IDS = 20;

export const AUDIT_VIEWS: Record<string, string> = {
  completeness: "get_brand_kit_completeness",
  next_step: "get_recommended_next_step",
  consistency: "check_brand_kit_consistency",
  customer_base: "analyze_customer_base",
  lookalikes: "suggest_lookalike_companies",
};

/**
 * audit_brand_kit views with no 2.x handler behind them. governance_lint
 * (Xurrent B6): the kit's authored fields checked against its own brand
 * rules, as a read-only review list.
 */
export const AUDIT_EXTRA_VIEWS = ["governance_lint"] as const;
export const AUDIT_VIEW_NAMES: readonly string[] = [...Object.keys(AUDIT_VIEWS), ...AUDIT_EXTRA_VIEWS];

export const SOURCE_KINDS = ["scrape_runs", "social_posts", "content_library", "raw_scrape"] as const;

export const REFERENCE_LIBRARIES: Record<string, string | null> = {
  archetypes: "list_library_archetypes",
  governance_platforms: "list_governance_platforms",
  persona_vocabulary: "list_persona_field_options",
  compliance_standards: "list_compliance_standards",
  disclosure_questions: "get_disclosure_diligence_questions",
  expression_example_options: null, // two handlers, combined below
  objections: "list_objection_library",
};

export const WRITE_HISTORY_ACTIONS = ["history", "verify"] as const;
export const BRIEFING_INCLUDES = ["tool_map"] as const;
export const CONTEXT_OUTPUTS = ["bundle", "system_prompt"] as const;

// ------------------------------------------------------------------ helpers

function invalidChoice(field: string, got: unknown, valid: readonly string[], tool: string): ToolHandlerResult {
  return toolError(`${field} ${JSON.stringify(got)} is not valid. Valid values: ${valid.join(", ")}.`, {
    code: "validation_error",
    tool,
    field,
    recovery: `Use one of: ${valid.join(", ")}.`,
  });
}

function badArg(message: string, field: string, tool: string, recovery: string): ToolHandlerResult {
  return toolError(message, { code: "validation_error", tool, field, recovery });
}

/** The parsed JSON body of a handler result, or the raw text when it is not JSON. */
export function payloadOf(result: ToolHandlerResult): unknown {
  const parts = (result as { content?: Array<{ type?: string; text?: string }> }).content;
  const text = Array.isArray(parts) && parts[0]?.type === "text" ? parts[0].text ?? "" : "";
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function json(data: unknown): ToolHandlerResult {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

/**
 * Non-text content blocks (logo images) a 2.x handler returned after its JSON
 * text block. payloadOf reads only the first text block, so a router that
 * re-wraps a result must carry these over or the client loses the images.
 */
function extraBlocksOf(result: ToolHandlerResult): unknown[] {
  const parts = (result as { content?: Array<{ type?: string }> }).content;
  return Array.isArray(parts) ? parts.filter((p) => p?.type !== "text") : [];
}

function errorEnvelope(result: ToolHandlerResult): unknown {
  const body = payloadOf(result) as { error?: unknown } | string;
  return typeof body === "object" && body && "error" in body ? body.error : body;
}

/**
 * Rewrites retired 2.x names inside server-authored guidance (the briefing's
 * section-to-tool map and next steps). Lives in retired-names.ts with the
 * response-wide rewrite; re-exported here for existing imports.
 */
export { translateRetiredNames };

async function logSelector(ctx: ToolHandlerContext, selector: string): Promise<void> {
  await recordAuditFields(ctx.supabaseAdmin, ctx.requestId, {
    operation: "read",
    resource_type: selector.slice(0, 200),
    was_dry_run: false,
  });
}

function call(legacy: LegacyTable, tool: string, ctx: ToolHandlerContext, args: ToolArgs): Promise<ToolHandlerResult> {
  const handler = legacy[tool];
  if (!handler) {
    return Promise.resolve(toolError(`Internal routing error: no handler for ${tool}.`, { code: "internal_error" }));
  }
  return handler({ ...ctx, args });
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v : undefined;
}

// ------------------------------------------------------------------ routers

export function buildV3ReadHandlers(legacy: LegacyTable): Record<string, ToolHandler> {
  return {
    get_brand_kit: async (ctx) => {
      const T = "get_brand_kit";
      const a = ctx.args;
      const brand_kit_id = a.brand_kit_id as string;

      const rawSections = a.sections;
      if (rawSections !== undefined && !Array.isArray(rawSections)) {
        return badArg("sections must be an array of section names.", "sections", T, `Pass e.g. ["core", "products"]. Valid: ${GET_BRAND_KIT_SECTION_KEYS.join(", ")}.`);
      }
      const requested = (rawSections as unknown[] | undefined) ?? [];
      for (const s of requested) {
        if (typeof s !== "string" || !(s in GET_BRAND_KIT_SECTIONS)) return invalidChoice("sections", s, GET_BRAND_KIT_SECTION_KEYS, T);
      }
      const isDefault = requested.length === 0;
      const sections = isDefault ? ["summary"] : [...new Set(requested as string[])];

      if (a.fields !== undefined && (!Array.isArray(a.fields) || a.fields.some((f) => typeof f !== "string"))) {
        return badArg("fields must be an array of field names.", "fields", T, "Omit fields to get every field.");
      }
      if (a.view !== undefined && a.view !== "full" && a.view !== "index") return invalidChoice("view", a.view, ["full", "index"], T);
      if (a.filter !== undefined && (typeof a.filter !== "object" || a.filter === null || Array.isArray(a.filter))) {
        return badArg("filter must be an object.", "filter", T, `Allowed keys: ${GET_BRAND_KIT_FILTER_KEYS.join(", ")}.`);
      }
      const filter = (a.filter ?? {}) as Record<string, unknown>;
      for (const k of Object.keys(filter)) {
        if (!GET_BRAND_KIT_FILTER_KEYS.includes(k)) return invalidChoice("filter key", k, GET_BRAND_KIT_FILTER_KEYS, T);
      }
      let ids: string[] | undefined;
      if (a.ids !== undefined) {
        if (!Array.isArray(a.ids) || a.ids.length === 0 || a.ids.some((i) => typeof i !== "string")) {
          return badArg("ids must be a non-empty array of asset ids.", "ids", T, "Take ids from get_brand_kit sections: [\"logo_assets\"] or [\"visual_assets\"].");
        }
        if (a.ids.length > MAX_LOGO_IDS) return badArg(`ids accepts at most ${MAX_LOGO_IDS} entries.`, "ids", T, "Split the request.");
        const idSections = ID_SECTIONS.filter((k) => sections.includes(k));
        if (idSections.length === 0) {
          return badArg("ids applies only to the logo_assets and visual_assets sections.", "ids", T, "Add \"logo_assets\" or \"visual_assets\" to sections, or drop ids.");
        }
        if (idSections.length > 1) {
          return badArg("ids applies to one of logo_assets or visual_assets per call.", "ids", T, "Request the two sections in separate calls.");
        }
        ids = a.ids as string[];
      }

      await logSelector(ctx, `sections:${sections.join(",")}`);

      const input: SectionInput = {
        brand_kit_id,
        fields: a.fields as string[] | undefined,
        view: a.view as string | undefined,
        platform: str(a.platform),
        filter,
        ids,
      };

      const results = await Promise.all(sections.map(async (section) => {
        if (section === "logo_assets" && ids) return [section, await readLogoAssets(legacy, ctx, brand_kit_id, ids)] as const;
        const { tool, args } = GET_BRAND_KIT_SECTIONS[section].route(input);
        return [section, await call(legacy, tool, ctx, args)] as const;
      }));

      const failed = results.filter(([, r]) => r.isError === true);
      // Every section failed: the cause is almost always kit-level (access
      // denied, bad id), so surface the first error as the tool's error.
      if (failed.length === results.length) return failed[0][1];

      const out: Record<string, unknown> = { brand_kit_id, sections: {} };
      for (const [section, r] of results) {
        if (r.isError === true) continue;
        (out.sections as Record<string, unknown>)[section] = payloadOf(r);
      }
      if (failed.length > 0) {
        out.errors = Object.fromEntries(failed.map(([section, r]) => [section, errorEnvelope(r)]));
      }
      if (isDefault) {
        out.available_sections = Object.fromEntries(
          GET_BRAND_KIT_SECTION_KEYS.filter((k) => k !== "summary").map((k) => [k, GET_BRAND_KIT_SECTIONS[k].holds]),
        );
        out.how_to_request =
          "This is the summary, the default. For more, call get_brand_kit again with sections: [...] naming only what the task needs, e.g. sections: [\"expression\", \"governance\"] before drafting content.";
      }
      const result = json(out);
      const extras = results.flatMap(([, r]) => (r.isError === true ? [] : extraBlocksOf(r)));
      if (extras.length > 0) (result.content as unknown[]).push(...extras);
      return result;
    },

    audit_brand_kit: async (ctx) => {
      const T = "audit_brand_kit";
      const view = ctx.args.view ?? "completeness";
      if (typeof view !== "string" || !AUDIT_VIEW_NAMES.includes(view)) return invalidChoice("view", view, AUDIT_VIEW_NAMES, T);
      await logSelector(ctx, `view:${view}`);
      if (view === "governance_lint") {
        const kitId = ctx.args.brand_kit_id as string;
        const gate = await requireBrandKitReadAccess(kitId, ctx.userId, ctx.supabaseAdmin);
        if (gate) return gate;
        try {
          const report = await lintExistingContent(ctx.supabaseAdmin, kitId, { userId: ctx.userId });
          return json({
            view: "governance_lint",
            brand_kit_id: kitId,
            ...report,
            next_step: report.warnings.length === 0
              ? "No authored field breaks the kit's brand rules."
              : "Read-only review list: nothing was changed. Fix each field with update_brand_kit or the record's manage_ tool, or leave it when it is the brand's own wording.",
          });
        } catch {
          return toolError("Could not lint the kit's content", { code: "internal_error", tool: T, retryable: true });
        }
      }
      // The kit-mode consistency check must not fall into draft mode.
      return call(legacy, AUDIT_VIEWS[view], ctx, { brand_kit_id: ctx.args.brand_kit_id });
    },

    check_draft: async (ctx) => {
      const T = "check_draft";
      const draft = ctx.args.draft_text;
      if (typeof draft !== "string" || draft.trim() === "") {
        return badArg("draft_text is required and must be non-empty text.", "draft_text", T, "Pass the draft as plain text. To check the kit itself, call audit_brand_kit with view: \"consistency\".");
      }
      const platform = str(ctx.args.platform);
      const applyOperator = ctx.args.apply_operator_rules;
      if (applyOperator !== undefined && typeof applyOperator !== "boolean") {
        return badArg("apply_operator_rules must be true or false.", "apply_operator_rules", T, "Omit it to apply the house and baseline rules (the default).");
      }
      await logSelector(ctx, `platform:${platform ?? "any"}`);
      return call(legacy, "check_brand_kit_consistency", ctx, {
        brand_kit_id: ctx.args.brand_kit_id,
        draft_text: draft,
        ...(platform ? { platform } : {}),
        ...(typeof applyOperator === "boolean" ? { apply_operator_rules: applyOperator } : {}),
      });
    },

    get_source_content: async (ctx) => {
      const T = "get_source_content";
      const a = ctx.args;
      const source = a.source;
      if (typeof source !== "string" || !(SOURCE_KINDS as readonly string[]).includes(source)) {
        return invalidChoice("source", source, SOURCE_KINDS, T);
      }
      const brand_kit_id = a.brand_kit_id;
      const id = str(a.id);
      const has = (k: string) => a[k] !== undefined;
      const keep = (keys: string[]) => Object.fromEntries(keys.filter(has).map((k) => [k, a[k]]));

      let tool: string;
      let args: ToolArgs;
      if (source === "scrape_runs") {
        tool = "get_brand_kit_social_scrape_run";
        args = { brand_kit_id, ...(id ? { scrape_run_id: id } : {}) };
      } else if (source === "social_posts") {
        tool = "list_brand_kit_social_posts";
        args = { brand_kit_id, ...keep(["platform", "limit"]) };
      } else if (source === "content_library") {
        if (id || has("url") || has("slug")) {
          tool = "get_content_library_item";
          args = { brand_kit_id, ...(id ? { post_id: id } : {}), ...keep(["url", "slug", "include_html"]) };
        } else {
          tool = "list_content_library";
          args = { brand_kit_id, ...keep(["limit", "offset", "import_status", "search"]) };
        }
      } else {
        tool = "get_raw_scrape";
        args = { brand_kit_id, ...(id ? { post_id: id } : {}), ...keep(["path", "fields"]) };
      }
      await logSelector(ctx, `source:${source}${tool === "get_content_library_item" ? ":item" : ""}`);
      return call(legacy, tool, ctx, args);
    },

    get_reference: async (ctx) => {
      const T = "get_reference";
      const library = ctx.args.library;
      const libs = Object.keys(REFERENCE_LIBRARIES);
      if (typeof library !== "string" || !libs.includes(library)) return invalidChoice("library", library, libs, T);
      const id = str(ctx.args.id);
      if (id && library !== "archetypes") {
        return badArg("id applies only to library: \"archetypes\".", "id", T, "Drop id, or use library: \"archetypes\".");
      }
      await logSelector(ctx, `library:${library}${id ? ":item" : ""}`);

      if (library === "expression_example_options") {
        const [platforms, contexts] = await Promise.all([
          call(legacy, "list_expression_example_platforms", ctx, {}),
          call(legacy, "list_expression_example_context_types", ctx, {}),
        ]);
        if (platforms.isError) return platforms;
        if (contexts.isError) return contexts;
        return json({ platforms: payloadOf(platforms), context_types: payloadOf(contexts) });
      }
      if (library === "archetypes") {
        return id
          ? call(legacy, "get_library_archetype", ctx, { archetype_id: id })
          : call(legacy, "list_library_archetypes", ctx, str(ctx.args.category) ? { category: ctx.args.category } : {});
      }
      return call(legacy, REFERENCE_LIBRARIES[library] as string, ctx, {});
    },

    get_write_history: async (ctx) => {
      const T = "get_write_history";
      const action = ctx.args.action ?? "history";
      if (typeof action !== "string" || !(WRITE_HISTORY_ACTIONS as readonly string[]).includes(action)) {
        return invalidChoice("action", action, WRITE_HISTORY_ACTIONS, T);
      }
      const { action: _a, ...rest } = ctx.args;
      if (action === "verify" && !str(rest.table)) {
        return badArg("action \"verify\" needs table.", "table", T, "Pass the table a write targeted (from the write's response), plus record_id when it wrote one row.");
      }
      await logSelector(ctx, `action:${action}`);
      if (action === "verify") {
        return call(legacy, "verify_write", ctx, {
          brand_kit_id: rest.brand_kit_id,
          table: rest.table,
          ...(rest.record_id !== undefined ? { record_id: rest.record_id } : {}),
          ...(rest.fields !== undefined ? { fields: rest.fields } : {}),
        });
      }
      return call(legacy, "get_write_history", ctx, {
        brand_kit_id: rest.brand_kit_id,
        ...(rest.section !== undefined ? { section: rest.section } : {}),
        ...(rest.limit !== undefined ? { limit: rest.limit } : {}),
        ...(rest.include_dry_runs !== undefined ? { include_dry_runs: rest.include_dry_runs } : {}),
      });
    },

    get_agent_briefing: async (ctx) => {
      const T = "get_agent_briefing";
      const include = ctx.args.include ?? [];
      if (!Array.isArray(include)) return badArg("include must be an array.", "include", T, `Valid entries: ${BRIEFING_INCLUDES.join(", ")}.`);
      for (const i of include) {
        if (!(BRIEFING_INCLUDES as readonly unknown[]).includes(i)) return invalidChoice("include", i, BRIEFING_INCLUDES, T);
      }
      await logSelector(ctx, `include:${include.join(",")}`);
      const kitArgs: ToolArgs = ctx.args.brand_kit_id ? { brand_kit_id: ctx.args.brand_kit_id } : {};
      const [briefing, settings, toolMap] = await Promise.all([
        call(legacy, "get_agent_briefing", ctx, kitArgs),
        call(legacy, "get_account_settings", ctx, kitArgs),
        include.includes("tool_map") ? call(legacy, "list_brand_kit_tools", ctx, {}) : Promise.resolve(null),
      ]);
      if (briefing.isError) return briefing;
      // Briefing and tool map are server-authored guidance that names tools;
      // brand data inside the briefing (name, tagline) is left as is.
      const { brand_kit: kitMeta, brand_kits: kitList, ...guidance } = payloadOf(briefing) as Record<string, unknown>;
      const body: Record<string, unknown> = translateRetiredNames(guidance);
      if (kitMeta !== undefined) body.brand_kit = kitMeta;
      if (kitList !== undefined) body.brand_kits = kitList;
      body.account_settings = settings.isError ? { error: errorEnvelope(settings) } : payloadOf(settings);
      if (toolMap) body.tool_map = translateRetiredNames(toolMap.isError ? { error: errorEnvelope(toolMap) } : payloadOf(toolMap));
      return json(body);
    },

    get_brand_context_for_agent: async (ctx) => {
      const T = "get_brand_context_for_agent";
      const output = ctx.args.output ?? "bundle";
      if (typeof output !== "string" || !(CONTEXT_OUTPUTS as readonly string[]).includes(output)) {
        return invalidChoice("output", output, CONTEXT_OUTPUTS, T);
      }
      const { output: _o, ...rest } = ctx.args;
      if (output === "system_prompt") {
        const persona = str(rest.persona_name);
        if (!persona) {
          return badArg("output \"system_prompt\" needs persona_name.", "persona_name", T, "Pass the AI persona's name, from get_brand_kit sections: [\"ai_personas\"] view: \"index\".");
        }
        await logSelector(ctx, "output:system_prompt");
        return call(legacy, "get_persona_system_prompt", ctx, { brand_kit_id: rest.brand_kit_id, persona_name: persona });
      }
      await logSelector(ctx, `output:bundle;task_type:${String(rest.task_type ?? "")}`);
      return call(legacy, "get_brand_context_for_agent", ctx, rest);
    },
  };
}

/**
 * Full logo rows by id. get_logo_asset takes no brand_kit_id, so an id from
 * another kit the caller can also read would otherwise come back here; the
 * router holds every row to the kit named in the call.
 */
async function readLogoAssets(
  legacy: LegacyTable,
  ctx: ToolHandlerContext,
  brandKitId: string,
  ids: string[],
): Promise<ToolHandlerResult> {
  const rows: unknown[] = [];
  const images: unknown[] = [];
  const missing: string[] = [];
  for (const id of ids) {
    const r = await call(legacy, "get_logo_asset", ctx, { asset_id: id });
    if (r.isError) {
      const env = errorEnvelope(r) as { code?: string };
      if (env?.code === "not_found" || env?.code === "validation_error") {
        missing.push(id);
        continue;
      }
      return r;
    }
    const row = payloadOf(r) as { brand_kit_id?: string };
    if (row?.brand_kit_id !== brandKitId) {
      missing.push(id);
      continue;
    }
    rows.push(row);
    images.push(...extraBlocksOf(r));
  }
  if (rows.length === 0) {
    return toolError("None of the requested logo asset ids exist in this brand kit.", {
      code: "not_found",
      tool: "get_brand_kit",
      field: "ids",
      recovery: "List the kit's assets with get_brand_kit sections: [\"logo_assets\"] and use those ids.",
    });
  }
  const result = json({ assets: rows, not_found: missing });
  (result.content as unknown[]).push(...images);
  return result;
}
