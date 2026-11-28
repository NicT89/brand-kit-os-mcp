/**
 * Per-credential rate limits for mcp-server, layered under the per-user ceiling
 * that authorize_mcp_request enforces.
 *
 * Two buckets per credential (an API key, or the user for OAuth tokens):
 *   - requests: every JSON-RPC POST, sized by plan tier.
 *   - credits:  units for tools that spend credits (scrapes, AI generation,
 *               enrichment). One unit per credit-spending op, so a batch_call
 *               of 10 enrich ops costs 10, not 1. Fails closed.
 *
 * Before this, every key and OAuth token a user held shared one 100/min bucket,
 * and nothing distinguished a cheap read from a paid scrape. That let a single
 * runaway client (a Clay table, an agent loop) drain both the user's quota and
 * their credits.
 */

import { consumeKeyedRateLimit, type RateLimitResult, retryAfterSeconds } from "../rate-limit.ts";
import { resolveV3Inner } from "./v3-write-routes.ts";

export const CREDENTIAL_WINDOW_MS = 60_000;

export interface TierLimits {
  /** JSON-RPC requests per credential per window. */
  requests: number;
  /** Credit-spending ops per credential per window. */
  credits: number;
}

/** Per-credential limits by plan. Unknown tiers get the base limits. */
export const TIER_LIMITS: Record<string, TierLimits> = {
  free: { requests: 60, credits: 0 },
  trial: { requests: 120, credits: 20 },
  base: { requests: 120, credits: 20 },
  premium: { requests: 300, credits: 60 },
  max: { requests: 600, credits: 120 },
};

export function limitsForTier(tier: string | null | undefined): TierLimits {
  return TIER_LIMITS[tier ?? ""] ?? TIER_LIMITS.base;
}

/**
 * Tools that spend credits when they run for real. Keep in sync with the
 * catalog; credential-limits.test.ts fails on a name the catalog lacks.
 */
export const CREDIT_SPENDING_TOOLS: ReadonlySet<string> = new Set([
  // AI generation / enrichment (tools/ai-workflow-handlers.ts, generate-handlers.ts)
  "detect_brand_kit_customers",
  "scrape_customer_profile",
  "enrich_company_profile",
  "generate_company_icp",
  "generate_target_audience",
  "enrich_audience_persona",
  "detect_target_audiences",
  "scrape_brand_kit_website",
  "enrich_competitor_long_description",
  "enrich_competitor_icp",
  "enrich_product_details",
  "refresh_competitor_intelligence",
  "generate_audience_persona",
  "generate_ai_persona",
  "generate_disclosure_statement",
  "draft_brand_content",
  // Scrapes (tools/web-discovery-handlers.ts, social-handlers.ts, content-library-handlers.ts)
  "create_brand_kit_from_url",
  "accept_brand_kit_competitors",
  "scrape_brand_kit_reviews",
  "scrape_brand_kit_social_profile",
  "request_social_profile_scrape",
  "scrape_content_library",
  "scrape_brand_kit_products",
  // 3.0-only inner handler (manage_customer_quote action=create_from_review): 1 credit per 10 reviews.
  "extract_review_quotes",
]);

/**
 * Whether one call spends credits. A 3.0 router is classified by the handler
 * its selector reaches (v3-write-routes.ts), so manage_competitor
 * action=dismiss_suggestions is free and action=accept_suggestions is not,
 * exactly as the two 2.x tools were. A router call with an invalid selector
 * resolves to nothing and costs nothing: the router rejects it before any
 * handler runs.
 */
export function spendsCredits(name: string, args: unknown): boolean {
  const a = args && typeof args === "object" ? args as Record<string, unknown> : {};
  const inner = resolveV3Inner(name, a);
  // manage_customer_quote action=create reads source_url with one Firecrawl
  // scrape; a knowledge_file_id source is read from storage and is free.
  if (inner === "create_customer_quote") return typeof a.source_url === "string" && a.source_url.trim().length > 0;
  if (inner) return CREDIT_SPENDING_TOOLS.has(inner);
  return CREDIT_SPENDING_TOOLS.has(name);
}

function isDryRun(args: unknown): boolean {
  return !!args && typeof args === "object" && (args as Record<string, unknown>).dry_run === true;
}

/**
 * Credit units a JSON-RPC request will consume. 0 for anything that is not a
 * tools/call of a credit-spending tool, and for dry runs (they never charge).
 */
export function creditUnitsFor(method: string, params: unknown): number {
  if (method !== "tools/call" || !params || typeof params !== "object") return 0;
  const { name, arguments: args } = params as { name?: unknown; arguments?: unknown };
  if (typeof name !== "string" || isDryRun(args)) return 0;

  if (name === "batch_call") {
    const ops = (args as { operations?: unknown } | undefined)?.operations;
    if (!Array.isArray(ops)) return 0;
    return ops.filter((op) => {
      if (!op || typeof op !== "object") return false;
      const { tool, args: opArgs } = op as { tool?: unknown; args?: unknown };
      return spendsCredits(String(tool), opArgs);
    }).length;
  }
  return spendsCredits(name, args) ? 1 : 0;
}

/** Bucket identity: the API key, or the user for OAuth access tokens. */
export function credentialBucket(apiKeyId: string | null, userId: string): string {
  return apiKeyId ? `mcp:key:${apiKeyId}` : `mcp:oauth:${userId}`;
}

export type CredentialLimitVerdict =
  | { allowed: true; limit: number; result: RateLimitResult }
  | { allowed: false; bucket: "requests" | "credits"; limit: number; result: RateLimitResult };

type Consume = typeof consumeKeyedRateLimit;

/**
 * Consume the request bucket, then (for credit-spending calls) the credit
 * bucket. The request bucket fails open: the per-user ceiling still applies.
 * The credit bucket fails closed: it guards spend.
 */
export async function enforceCredentialLimits(
  supabaseAdmin: Parameters<Consume>[0],
  input: { apiKeyId: string | null; userId: string; tier: string; method: string; params: unknown },
  consume: Consume = consumeKeyedRateLimit,
): Promise<CredentialLimitVerdict> {
  const limits = limitsForTier(input.tier);
  const bucket = credentialBucket(input.apiKeyId, input.userId);

  const requests = await consume(supabaseAdmin, `${bucket}:requests`, limits.requests, CREDENTIAL_WINDOW_MS, {
    failOpen: true,
  });
  if (!requests.allowed) {
    return { allowed: false, bucket: "requests", limit: limits.requests, result: requests };
  }

  const units = creditUnitsFor(input.method, input.params);
  if (units > 0) {
    // Free tier never reaches a credit tool (tier-gate), so 0 is not a real cap here.
    const creditLimit = Math.max(limits.credits, 1);
    const credits = await consume(supabaseAdmin, `${bucket}:credits`, creditLimit, CREDENTIAL_WINDOW_MS, {
      cost: units,
      failOpen: false,
    });
    if (!credits.allowed) {
      return { allowed: false, bucket: "credits", limit: creditLimit, result: credits };
    }
  }

  return { allowed: true, limit: limits.requests, result: requests };
}

export function credentialLimitMessage(v: Extract<CredentialLimitVerdict, { allowed: false }>): string {
  const wait = retryAfterSeconds(v.result.resetAt);
  return v.bucket === "credits"
    ? `Credit-spending rate limit exceeded for this credential (${v.limit} credit-spending operations per minute). Retry in ${wait} seconds.`
    : `Rate limit exceeded for this credential (${v.limit} requests per minute). Retry in ${wait} seconds.`;
}
