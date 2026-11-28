import { tools } from "./tools-catalog.ts";
import { MCP_FULL_ACCESS_TIERS } from "../_shared/mcp/tiers.ts";

export { MCP_FULL_ACCESS_TIERS };

/**
 * Read-only tools that still spend money: an AI Gateway generation or a
 * Firecrawl scrape, with no token charge (only the committing call charges).
 * `readOnlyHint` says whether a tool changes brand-kit state, not whether it
 * costs anything, so these stay paid-only or a free account could drive
 * unmetered spend bounded only by the MCP rate limit.
 *
 * Keep in sync with read-only handlers that call the AI Gateway or Firecrawl
 * without `checkAndDeductTokens`. `discover_brand_kit_competitors` is not here
 * on purpose: its edge function gates the paid provider (Semrush) by plan and
 * rate-limits the AI one, the same as the web app.
 */
export const PAID_READ_ONLY_TOOL_NAMES = new Set([
  "preview_generate_audience_persona",
  "preview_generate_ai_persona",
  "preview_brand_kit_competitor_create",
]);

/** Tools a free-tier account may call: read-only and free to run. */
export const FREE_TIER_TOOL_NAMES = new Set(
  tools
    .filter((t: { annotations?: { readOnlyHint?: boolean } }) => t.annotations?.readOnlyHint === true)
    .map((t: { name: string }) => t.name)
    .filter((name: string) => !PAID_READ_ONLY_TOOL_NAMES.has(name)),
);

export function isToolAllowedForTier(toolName: string, tier: string): boolean {
  return MCP_FULL_ACCESS_TIERS.has(tier) || FREE_TIER_TOOL_NAMES.has(toolName);
}
