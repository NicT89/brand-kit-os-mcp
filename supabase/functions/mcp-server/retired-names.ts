/**
 * Rewrites retired 2.x tool names inside server-authored text to the 3.0 call
 * that replaced them, so no response, prompt or description tells an agent to
 * call a tool that tools/call now refuses.
 *
 * Applied to guidance (next steps, recovery hints, notes, completeness
 * suggestions, the briefing's tool map), never to stored brand data or to
 * rows that legitimately record a 2.x name (the write history).
 */
import { V3_REPLACEMENTS } from "./surface-v3.ts";
import { V3_ROUTERS } from "../_shared/mcp/v3-write-routes.ts";

/**
 * A retired name that is also a 3.0 selector value (recompute_fit is now
 * manage_company_profile action "recompute_fit") is not rewritten: in a
 * response it is almost always the action, e.g. a list of valid actions.
 */
export const SELECTOR_VALUES = new Set(Object.values(V3_ROUTERS).flatMap((r) => Object.keys(r.routes)));

export const TRANSLATED_NAMES = Object.keys(V3_REPLACEMENTS).filter((n) => !SELECTOR_VALUES.has(n));

const RETIRED_NAME_RE = new RegExp(
  `(?<![a-z0-9_])(${[...TRANSLATED_NAMES].sort((a, b) => b.length - a.length).join("|")})(?![a-z0-9_])`,
  "g",
);

/** True when the text names a retired tool. */
export function namesRetiredTool(text: string): string[] {
  return [...new Set([...text.matchAll(RETIRED_NAME_RE)].map((m) => m[1]))];
}

/** Deep string rewrite. Arrays are de-duplicated after rewriting (two retired names can map to one call). */
export function translateRetiredNames<T>(value: T): T {
  if (typeof value === "string") {
    return value.replace(RETIRED_NAME_RE, (name) => V3_REPLACEMENTS[name] ?? name) as T;
  }
  if (Array.isArray(value)) return [...new Set(value.map((v) => translateRetiredNames(v)))] as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, translateRetiredNames(v)])) as T;
  }
  return value;
}

/**
 * Keys whose values are stored data, not guidance: the written or previewed
 * row, before/after snapshots, generated drafts. Left untouched.
 */
const DATA_KEYS = new Set([
  "data", "before", "after", "before_state", "after_state", "current_values", "proposed_changes", "diff",
  "would_insert", "proposed", "proposed_persona", "personaDraft", "draft", "body", "quotes", "candidates",
  "rows", "record", "records", "profile", "bundle", "context", "entries", "history", "suggestions",
  "assets", "items", "posts", "html", "markdown", "platforms",
]);

/** Keys that hold guidance even inside data-bearing reads. */
const GUIDANCE_KEYS = new Set([
  "next_step", "next_steps", "recovery", "suggested_fix", "suggestedFix", "note", "notes", "instructions",
  "how_to_request", "person_lookup", "message", "hint", "tip", "poll", "why", "action_hint",
]);

/** Inner tool responses carried as JSON text (batch_call results) are rewritten inside. */
function translateString(s: string): string {
  const t = s.trimStart();
  if ((t.startsWith("{") || t.startsWith("[")) && s.length < 2_000_000) {
    try {
      return JSON.stringify(translateGuidance(JSON.parse(s)), null, 2);
    } catch {
      // not JSON: plain text
    }
  }
  return translateRetiredNames(s);
}

/**
 * Response-wide rewrite: every string except those under DATA_KEYS. `deep`
 * false limits it to GUIDANCE_KEYS at any depth, for reads that return brand
 * data at the top level.
 */
export function translateGuidance(value: unknown, deep = true): unknown {
  if (typeof value === "string") return deep ? translateString(value) : value;
  if (Array.isArray(value)) return value.map((v) => translateGuidance(v, deep));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (GUIDANCE_KEYS.has(k)) out[k] = translateGuidance(v, true);
      else if (DATA_KEYS.has(k)) out[k] = translateGuidance(v, false);
      else out[k] = translateGuidance(v, deep);
    }
    return out;
  }
  return value;
}

/** Tools whose whole payload is data (or records a 2.x tool name as history); only GUIDANCE_KEYS are rewritten. */
export const DATA_TOOLS = new Set([
  "get_write_history",
  "get_knowledge_file",
  "get_source_content",
  "get_brand_kit",
  "get_brand_context_for_agent",
  "check_draft",
  "list_brand_kits",
]);
