import { assert, assertEquals } from "../_shared/asserts.ts";
import { legacyTools as TOOLS } from "./tools-catalog.ts";
import { v3NewHandlers } from "./tools/v3-new-handlers.ts";
import {
  CREDIT_SPENDING_TOOLS,
  creditUnitsFor,
  credentialBucket,
  enforceCredentialLimits,
  limitsForTier,
} from "./credential-limits.ts";

// 3.0: credit-spending names are the handlers behind the routers (2.x names,
// plus the 3.0-only inner handlers), never the advertised router names.
const catalogNames = new Set([...(TOOLS as Array<{ name: string }>).map((t) => t.name), ...Object.keys(v3NewHandlers)]);

Deno.test("every credit-spending tool exists in the catalog", () => {
  const missing = [...CREDIT_SPENDING_TOOLS].filter((n) => !catalogNames.has(n));
  assertEquals(missing, []);
});

Deno.test("creditUnitsFor counts one unit per credit-spending call", () => {
  assertEquals(creditUnitsFor("tools/call", { name: "scrape_customer_profile", arguments: { confirm: true } }), 1);
  assertEquals(creditUnitsFor("tools/call", { name: "get_brand_kit", arguments: {} }), 0);
  assertEquals(creditUnitsFor("tools/list", {}), 0);
});

Deno.test("creditUnitsFor ignores dry runs", () => {
  assertEquals(creditUnitsFor("tools/call", { name: "scrape_customer_profile", arguments: { dry_run: true } }), 0);
});

Deno.test("creditUnitsFor counts each credit-spending op in a batch_call", () => {
  const params = {
    name: "batch_call",
    arguments: {
      operations: [
        { tool: "enrich_company_profile", args: {} },
        { tool: "update_customer_profile", args: {} },
        { tool: "scrape_customer_profile", args: {} },
      ],
    },
  };
  assertEquals(creditUnitsFor("tools/call", params), 2);
});

Deno.test("credentialBucket separates API keys from OAuth users", () => {
  assertEquals(credentialBucket("key-1", "user-1"), "mcp:key:key-1");
  assertEquals(credentialBucket(null, "user-1"), "mcp:oauth:user-1");
});

Deno.test("limitsForTier falls back to base for unknown tiers", () => {
  assertEquals(limitsForTier("enterprise-ish"), limitsForTier("base"));
  assert(limitsForTier("max").requests > limitsForTier("base").requests);
});

type Call = { key: string; max: number; opts: Record<string, unknown> };

function fakeConsume(deny: Set<string>) {
  const calls: Call[] = [];
  const consume = (_s: unknown, key: string, max: number, windowMs: number, opts: Record<string, unknown> = {}) => {
    calls.push({ key, max, opts });
    const allowed = ![...deny].some((d) => key.endsWith(d));
    return Promise.resolve({ allowed, remaining: allowed ? max - 1 : 0, resetAt: new Date(Date.now() + windowMs) });
  };
  return { calls, consume: consume as never };
}

Deno.test("enforceCredentialLimits skips the credit bucket for reads", async () => {
  const f = fakeConsume(new Set());
  const v = await enforceCredentialLimits({} as never, {
    apiKeyId: "k", userId: "u", tier: "premium", method: "tools/call", params: { name: "get_brand_kit", arguments: {} },
  }, f.consume);
  assert(v.allowed);
  assertEquals(f.calls.map((c) => c.key), ["mcp:key:k:requests"]);
  assertEquals(f.calls[0].opts.failOpen, true);
});

Deno.test("enforceCredentialLimits charges the credit bucket, failing closed", async () => {
  const f = fakeConsume(new Set());
  await enforceCredentialLimits({} as never, {
    apiKeyId: "k", userId: "u", tier: "base", method: "tools/call",
    params: { name: "draft_brand_content", arguments: { confirm: true } },
  }, f.consume);
  assertEquals(f.calls[1], { key: "mcp:key:k:credits", max: 20, opts: { cost: 1, failOpen: false } });
});

Deno.test("enforceCredentialLimits reports which bucket denied", async () => {
  const f = fakeConsume(new Set([":credits"]));
  const v = await enforceCredentialLimits({} as never, {
    apiKeyId: null, userId: "u", tier: "base", method: "tools/call",
    params: { name: "scrape_brand_kit_website", arguments: { confirm: true } },
  }, f.consume);
  assertEquals(v.allowed, false);
  if (!v.allowed) assertEquals(v.bucket, "credits");
});
