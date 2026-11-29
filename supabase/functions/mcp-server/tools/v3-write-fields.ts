/**
 * Which arguments each 3.0 write router action takes, derived from the 2.x
 * inputSchema of the handler behind it. One source for both the router's
 * unknown-argument check (v3-write-handlers.ts) and the advertised schema
 * (tools-catalog-v3-write.ts), so the two cannot disagree.
 *
 * Takes the 2.x definitions as a parameter instead of importing the catalog,
 * so the catalog can call it without an import cycle.
 */
import {
  GENERATE_PERSIST_KINDS,
  UPDATE_SECTION_KEYS,
  UPDATE_SECTIONS,
  V3_ROUTERS,
} from "../../_shared/mcp/v3-write-routes.ts";
import {
  CANCEL_VISUAL_UPLOAD_FIELDS,
  CREATE_QUOTE_FIELDS,
  CREATE_VISUAL_UPLOAD_FIELDS,
  EXTRACT_QUOTE_FIELDS,
  FINALIZE_VISUAL_UPLOAD_FIELDS,
  REFUSED_QUOTE_ARGS,
} from "./v3-new-handlers.ts";
import { ADD_OUTCOME_FIELDS, REMOVE_OUTCOME_FIELDS } from "./competitor-outcome-handlers.ts";
import { SWITCH_HOUSE_RULE_FIELDS } from "./rule-override-handlers.ts";

/** Arguments every write accepts besides its own fields. */
export const COMMON_ARGS = ["brand_kit_id", "dry_run", "confirm"];

/** Inner handlers that are not 2.x tools declare their fields here. */
export const NEW_INNER_FIELDS: Record<string, readonly string[]> = {
  create_customer_quote: CREATE_QUOTE_FIELDS,
  extract_review_quotes: EXTRACT_QUOTE_FIELDS,
  set_platform_expression_overrides: ["platform_overrides"],
  create_visual_asset_upload: CREATE_VISUAL_UPLOAD_FIELDS,
  finalize_visual_asset_upload: FINALIZE_VISUAL_UPLOAD_FIELDS,
  cancel_visual_asset_upload: CANCEL_VISUAL_UPLOAD_FIELDS,
  create_competitor_outcome: ADD_OUTCOME_FIELDS,
  delete_competitor_outcome: REMOVE_OUTCOME_FIELDS,
  set_rule_override: SWITCH_HOUSE_RULE_FIELDS,
};

/** Router-level arguments the router consumes and never forwards. */
export const ROUTER_KEYS: Record<string, string[]> = {
  manage_company_profile: ["kind", "profile_id"],
  generate_records: ["persist"],
};

/** Inner arguments a router replaces with its own (named in the error if sent). */
export const HIDDEN_INNER_KEYS: Record<string, Record<string, string>> = {
  manage_company_profile: { customer_id: "profile_id", icp_id: "profile_id" },
  generate_records: { preview: "persist", persist: "persist" },
};

/**
 * Arguments a router refuses with a reason of its own, on top of the usual
 * "not an argument" error: they name something the server deliberately does
 * not take from an assistant (pasted source text, a verified flag).
 */
export const REFUSED_ARG_NOTES: Record<string, Record<string, string>> = {
  manage_customer_quote: REFUSED_QUOTE_ARGS,
};

// deno-lint-ignore no-explicit-any
export type LegacyDefs = Map<string, any>;

export function makeFieldHelpers(defs: LegacyDefs) {
  /** Fields an inner handler takes, from its 2.x inputSchema. */
  function innerFields(tool: string): string[] {
    if (NEW_INNER_FIELDS[tool]) return [...NEW_INNER_FIELDS[tool]];
    const def = defs.get(tool);
    if (!def) throw new Error(`No 2.x definition for inner tool ${tool}`);
    return Object.keys(def.inputSchema?.properties ?? {}).filter((k) => !COMMON_ARGS.includes(k) && k !== "confirm_token");
  }

  /** The handler a router action is declared against (generate_records ai_persona: the persisting one). */
  function declaredInner(router: string, value: string, kind?: string): string {
    const spec = V3_ROUTERS[router];
    return spec.kindRoutes && value !== "recompute_fit" ? spec.kindRoutes[kind ?? "customer"][value] : spec.routes[value];
  }

  /** Fields a router action accepts (not counting the selector and COMMON_ARGS). */
  function fieldsForAction(router: string, value: string, kind?: string): string[] {
    const hidden = HIDDEN_INNER_KEYS[router] ?? {};
    const own = innerFields(declaredInner(router, value, kind)).filter((k) => !(k in hidden));
    const extra = (ROUTER_KEYS[router] ?? []).filter((k) => {
      if (router === "manage_company_profile") return value !== "recompute_fit" && (k === "kind" || value === "update");
      if (router === "generate_records") return GENERATE_PERSIST_KINDS.has(value);
      return true;
    });
    return [...extra, ...own];
  }

  /** Fields each update_brand_kit section takes, from the 2.x handler(s) behind it. */
  function updateSectionFields(section: string): string[] {
    const spec = UPDATE_SECTIONS[section];
    return [...innerFields(spec.tool), ...Object.keys(spec.extras ?? {})];
  }

  /** For a misplaced field: the section(s) that do take it. */
  function sectionsTaking(field: string): string[] {
    return UPDATE_SECTION_KEYS.filter((s) => updateSectionFields(s).includes(field));
  }

  return { innerFields, declaredInner, fieldsForAction, updateSectionFields, sectionsTaking };
}
