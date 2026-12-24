import { assert, assertEquals } from "../_shared/asserts.ts";
import {
  brandKitSectionScope,
  MCP_SCOPES,
  normalizeMcpScopes,
} from "../_shared/mcp-scopes.ts";
import { toolErrorToRpc } from "./tool-rpc.ts";
import { executeTool } from "./execute-tool.ts";
import { extractStylesheetLinks } from "./scrape-visual-identity.ts";
import { validateUuidParam } from "./validation.ts";
import { authorizeMcpRequest } from "./authorize.ts";
import { LAST_USED_THROTTLE_MS, RATE_LIMIT_MAX_REQUESTS, RATE_LIMIT_WINDOW_MS } from "./constants.ts";
import { normalizeGovernanceForRead, toJsonArray, wrapWritingConstraintsForWrite } from "./json-helpers.ts";
import { summarizeRawScrape } from "./helpers.ts";
import { scrapeVisualIdentity } from "./scrape-visual-identity.ts";
import { buildBrandKitSectionToolMap } from "./tools/section-map.ts";
import { legacyTools, tools } from "./tools-catalog.ts";
import { FREE_TIER_TOOL_NAMES, isToolAllowedForTier, PAID_READ_ONLY_TOOL_NAMES } from "./tier-gate.ts";
import { SseWriter } from "./sse-writer.ts";
import { buildNotifyContext, DEFAULT_LOG_LEVEL, isLogLevel } from "./notify.ts";

Deno.test("toolErrorToRpc returns null for success-shaped results", () => {
  assertEquals(toolErrorToRpc({ content: [{ type: "text", text: "ok" }] }), null);
  assertEquals(toolErrorToRpc(null), null);
});

Deno.test("toolErrorToRpc maps isError tool results to JSON-RPC error envelope", () => {
  const rpc = toolErrorToRpc({
    content: [{ type: "text", text: "Scope denied" }],
    isError: true,
    _meta: { error_code: "scope_denied", retryable: false },
  });
  assert(rpc !== null && rpc !== undefined);
  assertEquals(rpc.error.code, -32603);
  assertEquals(rpc.error.message, "Scope denied");
  assertEquals((rpc.error.data as { error_code: string }).error_code, "scope_denied");
});


Deno.test("toolErrorToRpc merges extra data into error.data", () => {
  const rpc = toolErrorToRpc(
    {
      content: [{ type: "text", text: "Denied" }],
      isError: true,
      _meta: { error_code: "access_denied" },
    },
    { request_id: "req-1", tool_name: "upsert_brand_kit_governance" },
  );
  assert(rpc !== null && rpc !== undefined);
  const data = rpc.error.data as { error_code: string; request_id: string; tool_name: string };
  assertEquals(data.error_code, "access_denied");
  assertEquals(data.request_id, "req-1");
  assertEquals(data.tool_name, "upsert_brand_kit_governance");
});

Deno.test("validateUuidParam normalizes valid RFC4122 UUID", () => {
  const r = validateUuidParam("550E8400-E29B-41D4-A716-446655440000", "brand_kit_id");
  assert("ok" in r);
  assertEquals(r.value, "550e8400-e29b-41d4-a716-446655440000");
});

Deno.test("validateUuidParam returns tool error for placeholder id", () => {
  const r = validateUuidParam("PASTE_UUID_HERE", "brand_kit_id");
  assert("isError" in r && r.isError === true);
});

function createEditorMemberSupabase() {
  return {
    from(table: string) {
      const state = { table, columns: "" };
      const builder = {
        select(columns: string) {
          state.columns = columns;
          return builder;
        },
        eq(_field: string, _value: unknown) {
          return builder;
        },
        order(_column: string, _opts?: unknown) {
          return builder;
        },
        async maybeSingle() {
          const key = `${state.table}:${state.columns}`;
          if (key === "brand_kits:id") return { data: null, error: null };
          if (key === "brand_kit_members:id") return { data: { id: "member-1" }, error: null };
          if (key === "brand_kit_members:role") return { data: { role: "editor" }, error: null };
          // rejectIfLocked (record-flags.ts) reads the target row's flags
          // before the handler; an unknown row lets the handler's own gates run.
          if (state.columns === "locked, archived_at") return { data: null, error: null };
          throw new Error(`Unexpected maybeSingle call for ${key}`);
        },
        async insert(_payload: unknown) {
          throw new Error("Unexpected write call (insert)");
        },
        update(_payload: unknown) {
          throw new Error("Unexpected write call (update)");
        },
        async upsert(_payload: unknown, _opts?: unknown) {
          throw new Error("Unexpected write call (upsert)");
        },
      };
      return builder;
    },
  };
}

Deno.test("write tools deny non-admin member roles", async () => {
  const brandKitId = "550e8400-e29b-41d4-a716-446655440000";
  const scopes = [MCP_SCOPES.BRAND_KIT_WRITE];
  const writeCases: Array<{ tool: string; args: Record<string, unknown> }> = [
    { tool: "update_brand_kit", args: { brand_kit_id: brandKitId, basics: { name: "Updated name" } } },
    { tool: "update_brand_kit_visuals", args: { brand_kit_id: brandKitId, primary_color: "#111111" } },
    { tool: "upsert_brand_kit_seo", args: { brand_kit_id: brandKitId, keywords: [] } },
    {
      tool: "create_expression_example",
      args: { brand_kit_id: brandKitId, platform: "linkedin", context_type: "post", user_response: "Example" },
    },
    {
      tool: "create_brand_kit_competitor",
      args: { brand_kit_id: brandKitId, url: "https://example.com", tagline: "Tagline", confirm: true },
    },
    {
      tool: "update_brand_kit_competitor",
      args: { brand_kit_id: brandKitId, competitor_id: "comp-1", name: "Updated competitor", confirm: true },
    },
    {
      tool: "update_logo_asset",
      args: { brand_kit_id: brandKitId, asset_id: "asset-1", label: "Updated label" },
    },
  ];

  for (const testCase of writeCases) {
    const supabase = createEditorMemberSupabase();
    const result = await executeTool(testCase.tool, testCase.args, "user-1", supabase, scopes);
    assert((result as { isError?: boolean }).isError === true, `Expected tool error for ${testCase.tool}`);
    const meta = (result as { _meta?: Record<string, unknown> })._meta ?? {};
    assertEquals(meta.error_code, "access_denied");
    assertEquals(meta.membership_role, "editor");
  }
});

Deno.test("preview tools do not require brand_kit:write scope", async () => {
  const brandKitId = "550e8400-e29b-41d4-a716-446655440000";
  const supabase = {
    from(table: string) {
      const builder = {
        select(_columns: string) {
          return builder;
        },
        eq(_field: string, _value: unknown) {
          return builder;
        },
        async maybeSingle() {
          if (table === "brand_kits") return { data: { id: brandKitId, user_id: "user-1" }, error: null };
          if (table === "brand_kit_members") return { data: null, error: null };
          if (table === "brand_kit_personality") return { data: null, error: null };
          return { data: null, error: null };
        },
      };
      return builder;
    },
  };

  const result = await executeTool(
    "preview_brand_kit_personality_update",
    { brand_kit_id: brandKitId, personality_traits: [{ title: "Direct", description: "Clear and concise." }] },
    "user-1",
    supabase,
    ["read"],
  );

  assert((result as { isError?: boolean }).isError !== true, "Preview should succeed with read-only scope");
  const text = (result as { content: { text: string }[] }).content[0].text;
  assert(text.includes("dry_run") || text.includes("proposed") || text.includes("preview"), "Expected dry-run preview payload");
});

Deno.test("extractStylesheetLinks blocks localhost, metadata, and private networks", () => {
  const html = `
    <link rel="stylesheet" href="/styles/site.css">
    <link rel="stylesheet" href="https://cdn.example.com/app.css">
    <link rel="stylesheet" href="http://127.0.0.1:8080/admin.css">
    <link rel="stylesheet" href="http://169.254.169.254/latest/meta-data/iam/security-credentials/">
    <link rel="stylesheet" href="http://metadata.google.internal/computeMetadata/v1/">
    <link rel="stylesheet" href="http://[::1]/loopback.css">
    <link rel="stylesheet" href="file:///etc/passwd">
  `;

  const urls = extractStylesheetLinks(html, "https://brand.example");
  assertEquals(urls, [
    "https://brand.example/styles/site.css",
    "https://cdn.example.com/app.css",
  ]);
});

Deno.test("extractStylesheetLinks blocks private-link-local relative targets", () => {
  const html = `<link rel="stylesheet" href="/internal.css">`;
  const urls = extractStylesheetLinks(html, "http://192.168.1.50");
  assertEquals(urls, []);
});

type RpcResponse = { data: unknown; error: unknown };

function createAuthorizeRpcSupabase(response: RpcResponse) {
  const calls: { fn: string; args: Record<string, unknown> }[] = [];
  return {
    calls,
    rpc(fn: string, args: Record<string, unknown>) {
      calls.push({ fn, args });
      return Promise.resolve(response);
    },
  };
}

function createLegacyFallbackSupabase(opts: {
  authorizeRpc: "missing_function" | "empty_row";
  oauthTokenExists?: boolean;
  rateLimitRpcFails?: boolean;
}) {
  const resetAt = new Date(Date.now() + 60_000).toISOString();
  const calls: { fn: string; args: Record<string, unknown> }[] = [];
  return {
    calls,
    rpc(fn: string, args: Record<string, unknown>) {
      calls.push({ fn, args });
      if (fn === "authorize_mcp_request") {
        if (opts.authorizeRpc === "missing_function") {
          return Promise.resolve({
            data: null,
            error: {
              code: "PGRST202",
              message: "Could not find the function public.authorize_mcp_request",
            },
          });
        }
        return Promise.resolve({ data: [], error: null });
      }
      if (fn === "consume_rate_limit") {
        if (opts.rateLimitRpcFails) {
          return Promise.resolve({ data: null, error: { message: "rate limiter unavailable" } });
        }
        return Promise.resolve({
          data: [{ allowed: true, remaining: RATE_LIMIT_MAX_REQUESTS - 2, reset_at: resetAt }],
          error: null,
        });
      }
      return Promise.resolve({ data: null, error: { message: `Unexpected RPC ${fn}` } });
    },
    from(table: string) {
      if (table === "api_keys") {
        const state: { keyHash?: unknown; mode: "read" | "update" } = { mode: "read" };
        const builder = {
          select(_columns: string) {
            return builder;
          },
          eq(field: string, value: unknown) {
            if (state.mode === "read" && field === "key_hash") state.keyHash = value;
            return builder;
          },
          async maybeSingle() {
            if (!state.keyHash) return { data: null, error: null };
            return {
              data: {
                id: "key-legacy-1",
                user_id: "user-legacy-1",
                scopes: ["read", "brand_kit:write"],
                expires_at: new Date(Date.now() + 3600_000).toISOString(),
                last_used_at: new Date(Date.now() - (LAST_USED_THROTTLE_MS + 1000)).toISOString(),
              },
              error: null,
            };
          },
          update(_payload: Record<string, unknown>) {
            state.mode = "update";
            return {
              eq(_field: string, _value: unknown) {
                return Promise.resolve({ error: null });
              },
            };
          },
        };
        return builder;
      }

      if (table === "oauth_access_tokens") {
        const builder = {
          select(_columns: string) {
            return builder;
          },
          eq(_field: string, _value: unknown) {
            return builder;
          },
          async maybeSingle() {
            if (opts.oauthTokenExists === false) return { data: null, error: null };
            return {
              data: {
                user_id: "oauth-user-1",
                scopes: ["read"],
                expires_at: new Date(Date.now() + 3600_000).toISOString(),
              },
              error: null,
            };
          },
        };
        return builder;
      }

      if (table === "user_subscriptions") {
        const builder = {
          select(_columns: string) {
            return builder;
          },
          eq(_field: string, _value: unknown) {
            return builder;
          },
          async maybeSingle() {
            return { data: { subscription_tier: "base" }, error: null };
          },
        };
        return builder;
      }

      throw new Error(`Unexpected table ${table}`);
    },
  };
}

// authorizeMcpRequest consolidates validateAuth + checkSubscription +
// checkRateLimit into one authorize_mcp_request RPC. These tests prove the
// verdict -> result mapping preserves the prior status codes / messages /
// rate-limit semantics exactly.

Deno.test("authorizeMcpRequest rejects a missing/non-Bearer header without hitting the DB", async () => {
  const supabase = createAuthorizeRpcSupabase({ data: null, error: null });
  const result = await authorizeMcpRequest(null, supabase as never);
  assertEquals(result.kind, "unauthorized");
  assert(result.kind === "unauthorized" && result.error === "Missing or invalid Authorization header");
  assertEquals(supabase.calls.length, 0);
});

Deno.test("authorizeMcpRequest calls authorize_mcp_request with bk_ flag and limit params", async () => {
  const resetAt = new Date(Date.now() + 60_000).toISOString();
  const supabase = createAuthorizeRpcSupabase({
    data: [{
      verdict: "authorized",
      user_id: "user-1",
      api_key_id: "key-1",
      scopes: ["read", "brand_kit:write"],
      subscription_tier: "base",
      rate_remaining: RATE_LIMIT_MAX_REQUESTS - 4,
      rate_reset_at: resetAt,
    }],
    error: null,
  });

  const result = await authorizeMcpRequest("Bearer bk_live_secret", supabase as never);

  assertEquals(supabase.calls.length, 1);
  assertEquals(supabase.calls[0].fn, "authorize_mcp_request");
  assertEquals(supabase.calls[0].args._is_api_key, true);
  assertEquals(supabase.calls[0].args._function_name, "mcp-server");
  assertEquals(supabase.calls[0].args._max, RATE_LIMIT_MAX_REQUESTS);
  assertEquals(supabase.calls[0].args._window_ms, RATE_LIMIT_WINDOW_MS);
  assertEquals(supabase.calls[0].args._last_used_throttle_ms, LAST_USED_THROTTLE_MS);
  // token is hashed edge-side, never sent raw.
  assert(supabase.calls[0].args._token_hash !== "bk_live_secret");
  assert(result.kind === "authorized");
  assertEquals(result.userId, "user-1");
  assertEquals(result.apiKeyId, "key-1");
  assertEquals(result.tier, "base");
  assertEquals(result.scopes, ["read", "brand_kit:write"]);
  assertEquals(result.remaining, RATE_LIMIT_MAX_REQUESTS - 4);
  assertEquals(result.resetAt.toISOString(), resetAt);
});

// The subscription gate lives in authorize_mcp_request and admits base/premium/max
// (see the RPC migration). A 'max'-tier key must resolve to an authorized verdict —
// regression guard for the max-tier access fix folded into the consolidated path.
Deno.test("authorizeMcpRequest authorizes the max subscription tier", async () => {
  const resetAt = new Date(Date.now() + 60_000).toISOString();
  const supabase = createAuthorizeRpcSupabase({
    data: [{
      verdict: "authorized",
      user_id: "user-max",
      api_key_id: "key-max",
      scopes: ["read"],
      subscription_tier: "max",
      rate_remaining: RATE_LIMIT_MAX_REQUESTS - 1,
      rate_reset_at: resetAt,
    }],
    error: null,
  });

  const result = await authorizeMcpRequest("Bearer bk_max_tier", supabase as never);

  assert(result.kind === "authorized");
  assertEquals(result.tier, "max");
  assertEquals(result.userId, "user-max");
});

Deno.test("authorizeMcpRequest flags non-bk tokens as OAuth (_is_api_key false)", async () => {
  const supabase = createAuthorizeRpcSupabase({
    data: [{ verdict: "invalid_token", user_id: null, api_key_id: null, scopes: null, subscription_tier: null, rate_remaining: null, rate_reset_at: null }],
    error: null,
  });
  const result = await authorizeMcpRequest("Bearer oauth_abc", supabase as never);
  assertEquals(supabase.calls[0].args._is_api_key, false);
  assert(result.kind === "unauthorized" && result.error === "Invalid access token");
});

Deno.test("authorizeMcpRequest maps credential verdicts to the exact prior messages", async () => {
  const cases: Array<[string, string]> = [
    ["invalid_key", "Invalid API key"],
    ["expired_key", "API key has expired"],
    ["invalid_token", "Invalid access token"],
    ["expired_token", "Access token has expired"],
  ];
  for (const [verdict, message] of cases) {
    const supabase = createAuthorizeRpcSupabase({
      data: [{ verdict, user_id: null, api_key_id: null, scopes: null, subscription_tier: null, rate_remaining: null, rate_reset_at: null }],
      error: null,
    });
    const result = await authorizeMcpRequest("Bearer bk_x", supabase as never);
    assert(result.kind === "unauthorized" && result.error === message);
  }
});

Deno.test("authorizeMcpRequest maps subscription_required (carries user/tier for logging)", async () => {
  const supabase = createAuthorizeRpcSupabase({
    data: [{ verdict: "subscription_required", user_id: "user-2", api_key_id: "key-2", scopes: ["read"], subscription_tier: "free", rate_remaining: null, rate_reset_at: null }],
    error: null,
  });
  const result = await authorizeMcpRequest("Bearer bk_y", supabase as never);
  assert(result.kind === "subscription_required");
  assertEquals(result.userId, "user-2");
  assertEquals(result.apiKeyId, "key-2");
  assertEquals(result.tier, "free");
  assertEquals(result.scopes, ["read"]);
});

Deno.test("authorizeMcpRequest maps rate_limited with remaining 0 and reset time", async () => {
  const resetAt = new Date(Date.now() + 60_000).toISOString();
  const supabase = createAuthorizeRpcSupabase({
    data: [{ verdict: "rate_limited", user_id: "user-3", api_key_id: "key-3", scopes: ["read"], subscription_tier: "base", rate_remaining: 0, rate_reset_at: resetAt }],
    error: null,
  });
  const result = await authorizeMcpRequest("Bearer bk_z", supabase as never);
  assert(result.kind === "rate_limited");
  assertEquals(result.remaining, 0);
  assertEquals(result.resetAt.toISOString(), resetAt);
});

Deno.test("authorizeMcpRequest fails closed when the RPC errors", async () => {
  const supabase = createAuthorizeRpcSupabase({ data: null, error: { message: "rpc unavailable" } });
  const result = await authorizeMcpRequest("Bearer bk_q", supabase as never);
  assert(result.kind === "unauthorized" && result.error === "Invalid API key");
});

Deno.test("authorizeMcpRequest falls back to legacy auth when authorize RPC is missing", async () => {
  const supabase = createLegacyFallbackSupabase({ authorizeRpc: "missing_function" });
  const result = await authorizeMcpRequest("Bearer bk_legacy_valid", supabase as never);
  assert(result.kind === "authorized");
  assertEquals(result.userId, "user-legacy-1");
  assertEquals(result.apiKeyId, "key-legacy-1");
  assertEquals(result.tier, "base");
  assert(supabase.calls.some((c) => c.fn === "consume_rate_limit"));
});

Deno.test("authorizeMcpRequest legacy path fails open when consume_rate_limit errors", async () => {
  const supabase = createLegacyFallbackSupabase({ authorizeRpc: "missing_function", rateLimitRpcFails: true });
  const result = await authorizeMcpRequest("Bearer bk_legacy_valid", supabase as never);
  assert(result.kind === "authorized");
  assertEquals(result.userId, "user-legacy-1");
  assertEquals(result.remaining, RATE_LIMIT_MAX_REQUESTS);
});

Deno.test("authorizeMcpRequest fallback still rejects unknown OAuth token", async () => {
  const supabase = createLegacyFallbackSupabase({ authorizeRpc: "empty_row", oauthTokenExists: false });
  const result = await authorizeMcpRequest("Bearer oauth_missing", supabase as never);
  assert(result.kind === "unauthorized" && result.error === "Invalid access token");
});

function createBrandKitSummarySupabase(opts: {
  writingConstraints: unknown;
  behavioralConstraints?: unknown;
  personalityTraits?: unknown;
  brandValues?: unknown;
}) {
  return {
    from(table: string) {
      const state = { table, columns: "" };
      const builder = {
        select(columns: string) {
          state.columns = columns;
          return builder;
        },
        eq(_field: string, _value: unknown) {
          return builder;
        },
        is(_field: string, _value: unknown) {
          return builder;
        },
        async maybeSingle() {
          const key = `${state.table}:${state.columns}`;
          if (key === "brand_kits:id") return { data: { id: "bk-1" }, error: null };
          if (key === "brand_kits:name, tagline, description, brand_voice") {
            return {
              data: {
                name: "Kit",
                tagline: "Tagline",
                description: "Desc",
                brand_voice: "Voice",
              },
              error: null,
            };
          }
          if (key === "brand_kit_core:mission, vision") {
            return { data: { mission: "Mission", vision: "Vision" }, error: null };
          }
          if (key === "brand_kit_personality:personality_traits, brand_values") {
            return {
              data: {
                personality_traits: opts.personalityTraits ?? [{ title: "Bold" }],
                brand_values: opts.brandValues ?? [{ name: "Transparency" }],
              },
              error: null,
            };
          }
          if (key === "brand_kit_expression:tone_of_voice, tone_dimensions") {
            return {
              data: { tone_of_voice: { primary: "Direct" }, tone_dimensions: { formality: 60 } },
              error: null,
            };
          }
          if (key === "brand_kit_governance:behavioral_constraints, writing_constraints") {
            return {
              data: {
                behavioral_constraints: opts.behavioralConstraints ?? [{ rule: "No hype" }],
                writing_constraints: opts.writingConstraints,
              },
              error: null,
            };
          }
          throw new Error(`Unexpected maybeSingle call for ${key}`);
        },
        async insert(_payload: unknown) {
          throw new Error("Unexpected write call (insert)");
        },
        update(_payload: unknown) {
          throw new Error("Unexpected write call (update)");
        },
        async upsert(_payload: unknown, _opts?: unknown) {
          throw new Error("Unexpected write call (upsert)");
        },
        order(_column: string, _opts?: unknown) {
          return builder;
        },
        then(resolve: (v: unknown) => void, _reject?: (e: unknown) => void) {
          const key = `${state.table}:${state.columns}`;
          if (key === "brand_kit_products:name, type, usp") {
            return Promise.resolve(resolve({ data: [{ name: "Product", type: "Service", usp: "Fast" }], error: null }));
          }
          if (key === "brand_kit_target_audience:persona_name, persona_type, is_primary, demographics") {
            return Promise.resolve(
              resolve({
                data: [{ persona_name: "Primary", persona_type: "b2b", is_primary: true, demographics: {} }],
                error: null,
              }),
            );
          }
          return Promise.resolve(resolve({ data: [], error: null }));
        },
      };
      return builder;
    },
  };
}

Deno.test("get_brand_kit_summary does not crash when writing_constraints is an array", async () => {
  const brandKitId = "550e8400-e29b-41d4-a716-446655440000";
  const supabase = createBrandKitSummarySupabase({
    writingConstraints: [{ rule: "Max 25 words" }],
  });
  const result = await executeTool("get_brand_kit_summary", { brand_kit_id: brandKitId }, "user-1", supabase, [
    MCP_SCOPES.READ,
  ]);
  assert((result as { isError?: boolean }).isError !== true);
});

Deno.test("get_brand_kit_summary does not crash when writing_constraints is a plain object", async () => {
  const brandKitId = "550e8400-e29b-41d4-a716-446655440000";
  const supabase = createBrandKitSummarySupabase({
    writingConstraints: { max_sentence_length: 25, active_voice_preference: true },
  });
  const result = await executeTool("get_brand_kit_summary", { brand_kit_id: brandKitId }, "user-1", supabase, [
    MCP_SCOPES.READ,
  ]);
  assert((result as { isError?: boolean }).isError !== true);
});

Deno.test("get_brand_kit_summary does not crash when writing_constraints is wrapped {constraints:[...]}", async () => {
  const brandKitId = "550e8400-e29b-41d4-a716-446655440000";
  const supabase = createBrandKitSummarySupabase({
    writingConstraints: { constraints: [{ rule: "No slang" }] },
  });
  const result = await executeTool("get_brand_kit_summary", { brand_kit_id: brandKitId }, "user-1", supabase, [
    MCP_SCOPES.READ,
  ]);
  assert((result as { isError?: boolean }).isError !== true);
});

Deno.test("get_brand_kit_summary does not crash when personality fields are plain objects", async () => {
  const brandKitId = "550e8400-e29b-41d4-a716-446655440000";
  const supabase = createBrandKitSummarySupabase({
    writingConstraints: [{ rule: "No slang" }],
    personalityTraits: { primary: { title: "Bold" } },
    brandValues: { north_star: "Trust" },
  });
  const result = await executeTool("get_brand_kit_summary", { brand_kit_id: brandKitId }, "user-1", supabase, [
    MCP_SCOPES.READ,
  ]);
  assert((result as { isError?: boolean }).isError !== true);
  const text = (result as { content: Array<{ text: string }> }).content[0].text;
  const payload = JSON.parse(text);
  assert(Array.isArray(payload.top_personality_traits));
  assert(Array.isArray(payload.top_values));
});

Deno.test("normalizeGovernanceForRead preserves the writing_constraints wrapper (G-3)", () => {
  const normalized = normalizeGovernanceForRead({
    writing_constraints: { constraints: [{ rule: "Short sentences" }], platformSpecificEnabled: true },
    behavioral_constraints: { constraints: [{ rule: "No hype" }] },
  });
  // G-3: writing_constraints round-trips as the full wrapper object (not a bare
  // array), so platformSpecificEnabled and other wrapper keys survive the read.
  const wc = normalized?.writing_constraints as { constraints: unknown[]; platformSpecificEnabled?: boolean };
  assert(wc !== null && typeof wc === "object" && !Array.isArray(wc));
  assert(Array.isArray(wc.constraints));
  assertEquals(wc.constraints.length, 1);
  assertEquals(wc.platformSpecificEnabled, true);
  // behavioral_constraints is still coerced to a bare array.
  assert(Array.isArray(normalized?.behavioral_constraints));
});


Deno.test("toJsonArray returns empty array for nullish values", () => {
  assertEquals(toJsonArray(null), []);
  assertEquals(toJsonArray(undefined), []);
});

Deno.test("wrapWritingConstraintsForWrite leaves null/undefined alone", () => {
  assertEquals(wrapWritingConstraintsForWrite(null), null);
  assertEquals(wrapWritingConstraintsForWrite(undefined), undefined);
});

Deno.test("wrapWritingConstraintsForWrite wraps a bare array into {constraints:[...]}", () => {
  const wrapped = wrapWritingConstraintsForWrite([{ rule: "Sentences <= 18 words" }]) as { constraints: unknown[] };
  assertEquals(Array.isArray(wrapped.constraints), true);
  assertEquals(wrapped.constraints.length, 1);
});

Deno.test("wrapWritingConstraintsForWrite normalizes bare-string array items into {rule}", () => {
  const wrapped = wrapWritingConstraintsForWrite(["No slang", "Active voice"]) as { constraints: Array<{ rule: string }> };
  assertEquals(wrapped.constraints[0].rule, "No slang");
  assertEquals(wrapped.constraints[1].rule, "Active voice");
});

Deno.test("wrapWritingConstraintsForWrite passes through canonical shape (and normalizes items)", () => {
  const wrapped = wrapWritingConstraintsForWrite({
    constraints: ["No slang", { rule: "Active voice" }],
    preferences: { active_voice: true },
  }) as { constraints: Array<{ rule: string }>; preferences: Record<string, unknown> };
  assertEquals(wrapped.constraints.length, 2);
  assertEquals(wrapped.constraints[0].rule, "No slang");
  assertEquals(wrapped.preferences.active_voice, true);
});

Deno.test("wrapWritingConstraintsForWrite rewrites {rules:[...]} into {constraints:[...]} preserving extras", () => {
  const wrapped = wrapWritingConstraintsForWrite({
    rules: [{ rule: "Be concise" }],
    active_voice: true,
  }) as { constraints: unknown[]; preferences: Record<string, unknown> };
  assertEquals(wrapped.constraints.length, 1);
  assertEquals(wrapped.preferences.active_voice, true);
});

Deno.test("wrapWritingConstraintsForWrite merges existing preferences instead of nesting", () => {
  const wrapped = wrapWritingConstraintsForWrite({
    rules: [{ rule: "Be concise" }],
    preferences: { active_voice: true, readability_level: "grade 8" },
    extra_top_level: "kept",
  }) as { constraints: unknown[]; preferences: Record<string, unknown> };
  assertEquals(wrapped.constraints.length, 1);
  assertEquals(wrapped.preferences.active_voice, true);
  assertEquals(wrapped.preferences.readability_level, "grade 8");
  assertEquals(wrapped.preferences.extra_top_level, "kept");
  // The inner preferences object should NOT be nested under a second preferences key.
  assertEquals((wrapped.preferences as { preferences?: unknown }).preferences, undefined);
});

Deno.test("wrapWritingConstraintsForWrite buckets flat key/value objects under preferences", () => {
  const wrapped = wrapWritingConstraintsForWrite({
    active_voice_preference: true,
    max_sentence_length: "20 words",
  }) as { constraints: unknown[]; preferences: Record<string, unknown> };
  assertEquals(wrapped.constraints.length, 0);
  assertEquals(wrapped.preferences.active_voice_preference, true);
  assertEquals(wrapped.preferences.max_sentence_length, "20 words");
});

Deno.test("wrapWritingConstraintsForWrite wraps a bare string as a single rule", () => {
  const wrapped = wrapWritingConstraintsForWrite("Sentences must be short") as { constraints: Array<{ rule: string }> };
  assertEquals(wrapped.constraints.length, 1);
  assertEquals(wrapped.constraints[0].rule, "Sentences must be short");
});

Deno.test("summarizeRawScrape strips css_tokens and reports a count", () => {
  const summarized = summarizeRawScrape({
    competitor: "x",
    raw_scrape_data: {
      css_tokens: { "--a": "1", "--b": "2", "--c": "3" },
      extraction_confidence: { brand_colors: "high" },
      scraped_at: "2026-05-28T00:00:00Z",
      scrape_status: "success",
    },
  }) as { raw_scrape_data: Record<string, unknown> };
  assertEquals(summarized.raw_scrape_data.css_token_count, 3);
  assertEquals((summarized.raw_scrape_data as Record<string, unknown>).css_tokens, undefined);
  assertEquals(summarized.raw_scrape_data.scrape_status, "success");
  assertEquals((summarized.raw_scrape_data.extraction_confidence as Record<string, string>).brand_colors, "high");
});

Deno.test("summarizeRawScrape is a no-op when raw_scrape_data is missing", () => {
  const input = { competitor: "x" } as const;
  assertEquals(summarizeRawScrape(input), input);
});

Deno.test("scrapeVisualIdentity returns scrape_status: 'no_api_key' when key missing", async () => {
  // Whitespace explicit apiKey forces the no-key branch even if CI has
  // FIRECRAWL_API_KEY set — the caller-supplied param is authoritative.
  const result = await scrapeVisualIdentity("https://brandkitos.com", { apiKey: "   " });
  assertEquals(result.scrape_status, "no_api_key");
  assertEquals(result.brand_colors, []);
  assertEquals(result.fonts, []);
});

Deno.test("scrapeVisualIdentity returns scrape_status: 'blocked' on HTTP 403", async () => {
  const fakeFetch = (() => Promise.resolve(new Response("forbidden", { status: 403 }))) as unknown as typeof fetch;
  const result = await scrapeVisualIdentity("https://example.com", { apiKey: "test", fetchImpl: fakeFetch });
  assertEquals(result.scrape_status, "blocked");
  assert(typeof result.scrape_status_reason === "string");
});

Deno.test("buildBrandKitSectionToolMap covers core read/preview/write", () => {
  const map = buildBrandKitSectionToolMap();
  assert(map.core?.read?.includes("get_brand_kit_core"));
  assert(map.core?.preview?.includes("preview_brand_kit_core_update"));
  assert(map.core?.write?.includes("upsert_brand_kit_core"));
});

Deno.test("buildBrandKitSectionToolMap references only tools that exist in the catalog", () => {
  const map = buildBrandKitSectionToolMap();
  const knownToolNames = new Set(legacyTools.map((t: { name: string }) => t.name));
  for (const [section, group] of Object.entries(map)) {
    for (const bucket of ["read", "preview", "write", "generate"] as const) {
      for (const name of group[bucket] ?? []) {
        assert(knownToolNames.has(name), `section '${section}' bucket '${bucket}' references unknown tool '${name}'`);
      }
    }
  }
});

Deno.test("list_brand_kit_tools tool is registered as read-only", () => {
  const t = legacyTools.find((x: { name: string }) => x.name === "list_brand_kit_tools") as
    | { annotations?: { readOnlyHint?: boolean } }
    | undefined;
  assert(t !== undefined);
  assertEquals(t!.annotations?.readOnlyHint, true);
});

Deno.test("list_brand_kit_tools returns the section map without a brand_kit_id", async () => {
  const result = await executeTool("list_brand_kit_tools", {}, "user-1", {} as Record<string, unknown>, [MCP_SCOPES.READ]);
  assert((result as { isError?: boolean }).isError !== true);
  const text = (result as { content: Array<{ text: string }> }).content[0].text;
  const payload = JSON.parse(text);
  assertEquals(typeof payload.sections, "object");
  assert(Array.isArray(payload.sections.core.read));
});

Deno.test("list_brand_kit_tools scopes to a single section when requested", async () => {
  const result = await executeTool(
    "list_brand_kit_tools",
    { section: "competitors" },
    "user-1",
    {} as Record<string, unknown>,
    [MCP_SCOPES.READ],
  );
  const payload = JSON.parse((result as { content: Array<{ text: string }> }).content[0].text);
  assertEquals(payload.section, "competitors");
  // 3.0: the 2.x tool map is guidance, so its retired names come back as the
  // 3.0 call (execute-tool.ts translateResult).
  assert(payload.tools.write.includes("manage_competitor with action: \"create\""));
});

Deno.test("formatPersonality no longer emits short-key aliases", async () => {
  // Use the live module rather than re-importing to ensure we test the deployed shape.
  const { formatPersonality } = await import("./ai-gateway.ts");
  const out = formatPersonality({
    personality_traits: [{ title: "Bold" }],
    brand_values: [{ name: "Honesty" }],
    brand_principles: [{ name: "Do good" }],
    brand_moods: [{ name: "Bright" }],
  }) as Record<string, unknown>;
  assertEquals(out.traits, undefined);
  assertEquals(out.values, undefined);
  assertEquals(out.principles, undefined);
  assertEquals(out.moods, undefined);
  assertEquals(Array.isArray(out.personality_traits), true);
});

Deno.test("get_brand_kit_governance returns normalized constraint arrays", async () => {
  const brandKitId = "550e8400-e29b-41d4-a716-446655440000";
  const supabase = {
    from(table: string) {
      const state = { table, columns: "" };
      const builder = {
        select(columns: string) {
          state.columns = columns;
          return builder;
        },
        eq(_field: string, _value: unknown) {
          return builder;
        },
        async maybeSingle() {
          const key = `${state.table}:${state.columns}`;
          if (key === "brand_kits:id") return { data: { id: brandKitId }, error: null };
          if (key === "brand_kit_governance:*") {
            return {
              data: {
                brand_kit_id: brandKitId,
                writing_constraints: { constraints: [{ rule: "Active voice" }] },
                behavioral_constraints: [{ rule: "Be concise" }],

              },
              error: null,
            };
          }
          return { data: null, error: null };
        },
      };
      return builder;
    },
  };

  const result = await executeTool(
    "get_brand_kit_governance",
    { brand_kit_id: brandKitId },
    "user-1",
    supabase,
    [MCP_SCOPES.READ],
  );
  assert((result as { isError?: boolean }).isError !== true);
  const text = (result as { content: Array<{ text: string }> }).content[0].text;
  const payload = JSON.parse(text);
  // G-3: writing_constraints is the wrapper object with an inner constraints array.
  assert(payload.writing_constraints && typeof payload.writing_constraints === "object" && !Array.isArray(payload.writing_constraints));
  assert(Array.isArray(payload.writing_constraints.constraints));
  assert(Array.isArray(payload.behavioral_constraints));

});

Deno.test("normalizeMcpScopes accepts granular section write scopes", () => {
  const scopes = normalizeMcpScopes([
    MCP_SCOPES.READ,
    brandKitSectionScope("core"),
    brandKitSectionScope("expression"),
  ]);
  assert(scopes.includes(brandKitSectionScope("core")));
  assert(scopes.includes(brandKitSectionScope("expression")));
  assert(!scopes.includes(MCP_SCOPES.BRAND_KIT_WRITE));
});

Deno.test("section scope allows matching upsert and denies other sections", async () => {
  const brandKitId = "550e8400-e29b-41d4-a716-446655440000";
  const coreOnly = [MCP_SCOPES.READ, brandKitSectionScope("core")];

  const ownerSupabase = {
    from(table: string) {
      const builder = {
        select(_columns: string) {
          return builder;
        },
        eq(_field: string, _value: unknown) {
          return builder;
        },
        async maybeSingle() {
          if (table === "brand_kits") return { data: { id: brandKitId, user_id: "user-1" }, error: null };
          if (table === "brand_kit_members") return { data: null, error: null };
          return { data: null, error: null };
        },
        async upsert(_payload: unknown, _opts?: unknown) {
          return { data: null, error: null };
        },
        async selectAfterUpsert() {
          return { data: { brand_kit_id: brandKitId, mission: "Test" }, error: null };
        },
      };
      return builder;
    },
  };

  const denied = await executeTool(
    "upsert_brand_kit_expression",
    { brand_kit_id: brandKitId, tone_of_voice: { professional: 80 }, dry_run: true },
    "user-1",
    ownerSupabase,
    coreOnly,
  );
  assert((denied as { isError?: boolean }).isError === true);
  const deniedMeta = (denied as { _meta?: Record<string, unknown> })._meta ?? {};
  assertEquals(deniedMeta.error_code, "scope_denied");
  assertEquals(deniedMeta.required_section, "expression");

  const supabaseWithCore = {
    from(table: string) {
      const builder = {
        select(_columns: string) {
          return builder;
        },
        eq(_field: string, _value: unknown) {
          return builder;
        },
        async maybeSingle() {
          if (table === "brand_kits") return { data: { id: brandKitId, user_id: "user-1" }, error: null };
          if (table === "brand_kit_members") return { data: { role: "owner" }, error: null };
          if (table === "brand_kit_core") return { data: { mission: "Old" }, error: null };
          return { data: null, error: null };
        },
        upsert(_payload: unknown, _opts?: unknown) {
          return {
            select() {
              return {
                async maybeSingle() {
                  return { data: { brand_kit_id: brandKitId, mission: "New" }, error: null };
                },
              };
            },
          };
        },
      };
      return builder;
    },
  };

  const allowed = await executeTool(
    "upsert_brand_kit_core",
    { brand_kit_id: brandKitId, mission: "New", dry_run: true },
    "user-1",
    supabaseWithCore,
    coreOnly,
  );
  assert((allowed as { isError?: boolean }).isError !== true);
});

function createBrandContextSupabase(opts: { goalsMotivations?: unknown; valuePropositions?: unknown; personalityTraits?: unknown }) {
  return {
    from(table: string) {
      const state = { table, columns: "" };
      const builder = {
        select(columns: string) {
          state.columns = columns;
          return builder;
        },
        eq(_field: string, _value: unknown) {
          return builder;
        },
        is(_field: string, _value: unknown) {
          return builder;
        },
        async maybeSingle() {
          const key = `${state.table}:${state.columns}`;
          if (key === "brand_kits:id") return { data: { id: "bk-1" }, error: null };
          if (key === "brand_kits:name, tagline, description, brand_voice") {
            return { data: { name: "Kit", tagline: "T", description: "D", brand_voice: "V" }, error: null };
          }
          if (key === "brand_kit_core:mission, vision") {
            return { data: { mission: "M", vision: "Vi" }, error: null };
          }
          if (key === "brand_kit_expression:tone_of_voice, tone_dimensions, verbal_style, preferred_terminology") {
            return { data: { tone_of_voice: { primary: "Direct" } }, error: null };
          }
          if (key === "brand_kit_personality:personality_traits, brand_values" && opts.personalityTraits) {
            return { data: { personality_traits: opts.personalityTraits, brand_values: [] }, error: null };
          }
          if (key === "brand_kit_governance:behavioral_constraints, negative_directory, writing_constraints") {
            return {
              data: { behavioral_constraints: [], writing_constraints: [], negative_directory: {} },
              error: null,
            };
          }
          return { data: null, error: null };
        },
        then(resolve: (v: unknown) => void, _reject?: (e: unknown) => void) {
          const key = `${state.table}:${state.columns}`;
          if (key.startsWith("brand_kit_target_audience:")) {
            return Promise.resolve(
              resolve({
                data: [{
                  persona_name: "Primary",
                  persona_type: "b2b",
                  is_primary: true,
                  demographics: {},
                  goals_motivations: opts.goalsMotivations,
                  core_motivation: "Save time",
                }],
                error: null,
              }),
            );
          }
          if (key.startsWith("brand_kit_competitors:")) {
            return Promise.resolve(
              resolve({
                data: [{
                  name: "Acme",
                  tagline: "We build things",
                  value_propositions: opts.valuePropositions,
                  brand_personality: {},
                }],
                error: null,
              }),
            );
          }
          return Promise.resolve(resolve({ data: [], error: null }));
        },
      };
      return builder;
    },
  };
}

Deno.test("get_brand_context_for_agent does not crash when goals_motivations is a plain object", async () => {
  const brandKitId = "550e8400-e29b-41d4-a716-446655440000";
  const supabase = createBrandContextSupabase({
    goalsMotivations: { primary: "Save time", secondary: "Reduce cost" },
  });
  const result = await executeTool(
    "get_brand_context_for_agent",
    { brand_kit_id: brandKitId, task_type: "content_creation" },
    "user-1",
    supabase,
    [MCP_SCOPES.READ],
  );
  assert((result as { isError?: boolean }).isError !== true);
});

Deno.test("get_brand_context_for_agent does not crash when goals_motivations is wrapped {constraints:[...]}", async () => {
  const brandKitId = "550e8400-e29b-41d4-a716-446655440000";
  const supabase = createBrandContextSupabase({
    goalsMotivations: { constraints: ["Grow revenue", "Improve retention"] },
  });
  const result = await executeTool(
    "get_brand_context_for_agent",
    { brand_kit_id: brandKitId, task_type: "content_creation" },
    "user-1",
    supabase,
    [MCP_SCOPES.READ],
  );
  assert((result as { isError?: boolean }).isError !== true);
});

Deno.test("get_brand_context_for_agent does not crash when value_propositions is a plain object", async () => {
  const brandKitId = "550e8400-e29b-41d4-a716-446655440000";
  const supabase = createBrandContextSupabase({
    valuePropositions: { primary: "Speed", secondary: "Reliability" },
  });
  const result = await executeTool(
    "get_brand_context_for_agent",
    { brand_kit_id: brandKitId, task_type: "competitive_analysis" },
    "user-1",
    supabase,
    [MCP_SCOPES.READ],
  );
  assert((result as { isError?: boolean }).isError !== true);
});

Deno.test("get_brand_context_for_agent does not crash when value_propositions is wrapped {constraints:[...]}", async () => {
  const brandKitId = "550e8400-e29b-41d4-a716-446655440000";
  const supabase = createBrandContextSupabase({
    valuePropositions: { constraints: ["Faster than competitor X", "10x cheaper"] },
  });
  const result = await executeTool(
    "get_brand_context_for_agent",
    { brand_kit_id: brandKitId, task_type: "competitive_analysis" },
    "user-1",
    supabase,
    [MCP_SCOPES.READ],
  );
  assert((result as { isError?: boolean }).isError !== true);
});

Deno.test("get_brand_context_for_agent renders personality traits as pairs, not bare names", async () => {
  const supabase = createBrandContextSupabase({
    personalityTraits: [
      { title: "Confident", but_not: "arrogant", description: "States positions plainly.", example: "We built this. It works." },
      { title: "Warm" },
    ],
  });
  const result = await executeTool(
    "get_brand_context_for_agent",
    { brand_kit_id: "550e8400-e29b-41d4-a716-446655440000", task_type: "voice_check" },
    "user-1",
    supabase,
    [MCP_SCOPES.READ],
  );
  const text = JSON.stringify(result);
  assert(text.includes("**Confident**, but not arrogant: States positions plainly. Sounds like:"));
  assert(text.includes("- **Warm**"));
});

function createGenerateAudiencePersonaSupabase(opts: { personalityTraits: unknown }) {
  return {
    // Credits are charged and refunded through atomic RPCs (2026-12-14).
    rpc(fn: string) {
      if (fn === "spend_tokens") {
        return Promise.resolve({ data: [{ allowed: true, subscription_found: true, balance: 99 }], error: null });
      }
      if (fn === "refund_tokens") return Promise.resolve({ data: 100, error: null });
      return Promise.resolve({ data: null, error: { message: `unexpected rpc ${fn}` } });
    },
    from(table: string) {
      const state = { table, columns: "", mode: "" as "" | "update" | "insert" };
      const builder = {
        select(columns: string) {
          state.columns = columns;
          return builder;
        },
        eq(_field: string, _value: unknown) {
          return builder;
        },
        update(_payload: unknown) {
          state.mode = "update";
          return builder;
        },
        insert(_payload: unknown) {
          state.mode = "insert";
          return Promise.resolve({ data: null, error: null });
        },
        async maybeSingle() {
          const key = `${state.table}:${state.columns}`;
          if (key === "brand_kits:id") return { data: { id: "bk-1" }, error: null };
          if (key === "brand_kits:name, tagline, description, brand_voice") {
            return { data: { name: "Kit", tagline: "T", description: "D", brand_voice: "V" }, error: null };
          }
          if (key === "brand_kit_core:mission, vision") {
            return { data: { mission: "M", vision: "Vi" }, error: null };
          }
          if (key === "brand_kit_expression:tone_of_voice") {
            return { data: { tone_of_voice: { primary: "Direct" } }, error: null };
          }
          if (key === "brand_kit_personality:personality_traits") {
            return { data: { personality_traits: opts.personalityTraits }, error: null };
          }
          if (key === "user_subscriptions:tokens_balance, tokens_used_this_period") {
            return { data: { tokens_balance: 99, tokens_used_this_period: 1 }, error: null };
          }
          return { data: null, error: null };
        },
        async single() {
          const key = `${state.table}:${state.columns}`;
          if (key === "user_subscriptions:*") {
            return {
              data: {
                tokens_balance: 100,
                monthly_token_allowance: 100,
                tokens_used_this_period: 0,
                overage_limit_percent: 0,
              },
              error: null,
            };
          }
          return { data: null, error: null };
        },
        then(resolve: (v: unknown) => void, _reject?: (e: unknown) => void) {
          return Promise.resolve(resolve({ data: null, error: null }));
        },
      };
      return builder;
    },
  };
}

Deno.test("generate_audience_persona does not crash when personality_traits is a plain object", async () => {
  const brandKitId = "550e8400-e29b-41d4-a716-446655440000";
  const supabase = createGenerateAudiencePersonaSupabase({
    personalityTraits: { primary: { title: "Bold" }, secondary: { title: "Direct" } },
  });

  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => Promise.reject(new Error("stubbed: AI gateway unreachable in tests"));
  try {
    const result = await executeTool(
      "generate_audience_persona",
      {
        brand_kit_id: brandKitId,
        persona_name: "Test Persona",
        persona_type: "b2b",
      },
      "user-1",
      supabase,
      [MCP_SCOPES.BRAND_KIT_WRITE],
    );
    const meta = (result as { _meta?: { error_code?: string } })._meta;
    assertEquals(meta?.error_code, "ai_gateway_failed");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test("preview_generate_* tools are registered as read-only", () => {
  for (const n of ["preview_generate_audience_persona", "preview_generate_ai_persona"]) {
    const t = legacyTools.find((x: { name: string }) => x.name === n) as
      | { annotations?: { readOnlyHint?: boolean } }
      | undefined;
    assert(t !== undefined, `${n} missing from catalog`);
    assertEquals(t!.annotations?.readOnlyHint, true);
  }
});

Deno.test("buildBrandKitSectionToolMap exposes preview_generate tools in preview buckets", () => {
  const map = buildBrandKitSectionToolMap();
  assert(map.audience?.preview?.includes("preview_generate_audience_persona"));
  assert(map.personas?.preview?.includes("preview_generate_ai_persona"));
});

Deno.test("preview_generate_audience_persona is reachable with read scope (not write-gated)", async () => {
  const brandKitId = "550e8400-e29b-41d4-a716-446655440000";
  const supabase = createGenerateAudiencePersonaSupabase({ personalityTraits: [] });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => Promise.reject(new Error("stubbed: AI gateway unreachable in tests"));
  try {
    const result = await executeTool(
      "preview_generate_audience_persona",
      { brand_kit_id: brandKitId, persona_name: "Solo Creator Sarah", persona_type: "b2c", description: "Indie maker" },
      "user-1",
      supabase,
      [MCP_SCOPES.READ],
    );
    // Read scope reaches the AI gateway (it is not blocked by a write-scope
    // gate); the stubbed gateway then fails. A scope gate would have returned
    // scope_denied before any gateway call.
    const meta = (result as { _meta?: { error_code?: string } })._meta;
    assertEquals(meta?.error_code, "ai_gateway_failed");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// A minimal write-tool mock: ownership checks pass, dry_run short-circuits
// before any insert. Throws if insert is ever called.
function createDryRunWriteSupabase() {
  return {
    from(_table: string) {
      // deno-lint-ignore no-explicit-any
      const builder: any = {
        select() { return builder; },
        eq() { return builder; },
        insert() { throw new Error("insert must not be called during dry_run"); },
        update() { return builder; },
        maybeSingle() { return Promise.resolve({ data: { id: "bk-1", role: "admin" }, error: null }); },
        single() { return Promise.resolve({ data: { id: "bk-1" }, error: null }); },
        then(resolve: (v: unknown) => void) { return Promise.resolve(resolve({ data: null, error: null })); },
      };
      return builder;
    },
  };
}

Deno.test("create_audience_persona carries source: ai_generated through to the insert payload", async () => {
  const result = await executeTool(
    "create_audience_persona",
    { brand_kit_id: "550e8400-e29b-41d4-a716-446655440000", persona_name: "Solo Creator Sarah", persona_type: "b2c", audience_kind: "person", source: "ai_generated", dry_run: true },
    "user-1",
    createDryRunWriteSupabase(),
    [MCP_SCOPES.BRAND_KIT_WRITE],
  );
  assert((result as { isError?: boolean }).isError !== true);
  const payload = JSON.parse((result as { content: Array<{ text: string }> }).content[0].text);
  assertEquals(payload.proposed_changes.source, "ai_generated");
});

Deno.test("create_brand_kit_persona carries source: ai_generated through to the insert payload", async () => {
  const result = await executeTool(
    "create_brand_kit_persona",
    { brand_kit_id: "550e8400-e29b-41d4-a716-446655440000", name: "Brand Voice Agent", purpose_type: "content_creation", source: "ai_generated", dry_run: true },
    "user-1",
    createDryRunWriteSupabase(),
    [MCP_SCOPES.BRAND_KIT_WRITE],
  );
  assert((result as { isError?: boolean }).isError !== true);
  const payload = JSON.parse((result as { content: Array<{ text: string }> }).content[0].text);
  assertEquals(payload.proposed_changes.source, "ai_generated");
});

Deno.test("create_brand_kit_persona defaults source to manual when omitted", async () => {
  const result = await executeTool(
    "create_brand_kit_persona",
    { brand_kit_id: "550e8400-e29b-41d4-a716-446655440000", name: "Manual Agent", purpose_type: "content_creation", dry_run: true },
    "user-1",
    createDryRunWriteSupabase(),
    [MCP_SCOPES.BRAND_KIT_WRITE],
  );
  const payload = JSON.parse((result as { content: Array<{ text: string }> }).content[0].text);
  assertEquals(payload.proposed_changes.source, "manual");
});

// ---------- Live notifications (notify.ts + sse-writer.ts) ----------

function makeCollectingWriter() {
  const events: Array<{ method: string; params: Record<string, unknown> }> = [];
  const finals: unknown[] = [];
  const decoder = new TextDecoder();

  function parseChunk(chunk: Uint8Array) {
    const text = decoder.decode(chunk);
    // Each SSE event is `[id: X\n]data: <json>\n\n`.
    for (const block of text.split("\n\n")) {
      const dataLine = block.split("\n").find((l) => l.startsWith("data: "));
      if (!dataLine) continue;
      const payload = JSON.parse(dataLine.slice(6));
      if (payload && typeof payload === "object" && "method" in payload) {
        events.push({ method: payload.method as string, params: payload.params as Record<string, unknown> });
      } else {
        finals.push(payload);
      }
    }
  }

  const controller: ReadableStreamDefaultController<Uint8Array> = {
    enqueue: parseChunk,
    close: () => {},
    error: () => {},
    desiredSize: null,
  } as unknown as ReadableStreamDefaultController<Uint8Array>;

  return {
    writer: new SseWriter(controller),
    events,
    finals,
  };
}

Deno.test("SseWriter collects notifications and final envelope in wire order", () => {
  const { writer, events, finals } = makeCollectingWriter();
  writer.notification("notifications/message", { level: "info", data: "first" });
  writer.notification("notifications/progress", { progressToken: "tok-1", progress: 50, total: 100 });
  writer.write({ jsonrpc: "2.0", result: { ok: true }, id: 1 }, 1);

  assertEquals(events.length, 2);
  assertEquals(events[0].method, "notifications/message");
  assertEquals(events[1].method, "notifications/progress");
  assertEquals((events[1].params as { progressToken: string }).progressToken, "tok-1");
  assertEquals(finals.length, 1);
  assertEquals((finals[0] as { result: { ok: boolean } }).result.ok, true);
});

Deno.test("SseWriter no-ops after enqueue throws (client disconnect)", () => {
  let calls = 0;
  const controller: ReadableStreamDefaultController<Uint8Array> = {
    enqueue: () => {
      calls += 1;
      throw new Error("controller closed");
    },
    close: () => {},
    error: () => {},
    desiredSize: null,
  } as unknown as ReadableStreamDefaultController<Uint8Array>;

  const writer = new SseWriter(controller);
  writer.notification("notifications/message", { level: "info", data: "x" });
  assertEquals(writer.isClosed(), true);
  // Subsequent calls must not throw and must not retry the enqueue.
  writer.notification("notifications/message", { level: "info", data: "y" });
  writer.write({ jsonrpc: "2.0", result: null, id: 1 });
  assertEquals(calls, 1);
});

Deno.test("buildNotifyContext: setLevel='warning' filters info but not warning", async () => {
  const { writer, events } = makeCollectingWriter();
  const notify = buildNotifyContext({
    writer,
    requestId: "req-1",
    progressToken: undefined,
    sessionLogLevel: "warning",
  });
  await notify.log("info", "should be dropped");
  await notify.log("debug", "should be dropped");
  await notify.log("warning", "should pass");
  assertEquals(events.length, 1);
  assertEquals((events[0].params as { level: string }).level, "warning");
});

Deno.test("buildNotifyContext: 100 info logs in 1ms produce <= 2 wire events (throttle)", async () => {
  const { writer, events } = makeCollectingWriter();
  const notify = buildNotifyContext({
    writer,
    requestId: "req-1",
    progressToken: undefined,
    sessionLogLevel: "info",
  });
  for (let i = 0; i < 100; i++) {
    await notify.log("info", `msg ${i}`);
  }
  // First one passes (lastLog starts at 0), the rest fall inside the 100ms window.
  // Upper bound is 2 to give a tiny tolerance if the test process stalls
  // across the throttle boundary mid-loop.
  assert(events.length <= 2, `expected <= 2 events, got ${events.length}`);
  assert(events.length >= 1, "first log should always pass");
});

Deno.test("buildNotifyContext: urgent log levels bypass throttle", async () => {
  const { writer, events } = makeCollectingWriter();
  const notify = buildNotifyContext({
    writer,
    requestId: "req-1",
    progressToken: undefined,
    sessionLogLevel: "info",
  });
  await notify.log("info", "first");
  // Without bypass the next call would be throttled (same handler, same tick).
  await notify.log("error", "urgent");
  assertEquals(events.length, 2);
  assertEquals((events[1].params as { level: string }).level, "error");
});

Deno.test("buildNotifyContext: progress completion bypasses throttle", async () => {
  const { writer, events } = makeCollectingWriter();
  const notify = buildNotifyContext({
    writer,
    requestId: "req-1",
    progressToken: undefined,
    sessionLogLevel: "info",
  });
  await notify.progress(10, 100, "starting");
  // Sub-throttle window — would normally drop, but completion bypasses.
  await notify.progress(100, 100, "done");
  assertEquals(events.length, 2);
  assertEquals((events[1].params as { progress: number; total: number }).progress, 100);
});

Deno.test("buildNotifyContext: progressToken from _meta passes through", async () => {
  const { writer, events } = makeCollectingWriter();
  const notify = buildNotifyContext({
    writer,
    requestId: "req-uuid",
    progressToken: "client-token-42",
    sessionLogLevel: "info",
  });
  await notify.progress(50, 100, "halfway");
  assertEquals(events.length, 1);
  assertEquals(
    (events[0].params as { progressToken: string }).progressToken,
    "client-token-42",
  );
});

Deno.test("buildNotifyContext: progressToken falls back to requestId when _meta absent", async () => {
  const { writer, events } = makeCollectingWriter();
  const notify = buildNotifyContext({
    writer,
    requestId: "req-uuid-fallback",
    progressToken: undefined,
    sessionLogLevel: "info",
  });
  await notify.progress(50, 100, "halfway");
  assertEquals(events.length, 1);
  assertEquals(
    (events[0].params as { progressToken: string }).progressToken,
    "req-uuid-fallback",
  );
});

Deno.test("buildNotifyContext: large data payloads are truncated to 8KB", async () => {
  const { writer, events } = makeCollectingWriter();
  const notify = buildNotifyContext({
    writer,
    requestId: "req-1",
    progressToken: undefined,
    sessionLogLevel: "info",
  });
  const big = "x".repeat(20 * 1024);
  await notify.log("info", "big payload", { blob: big });
  assertEquals(events.length, 1);
  const meta = (events[0].params as { meta: { _truncated?: boolean } }).meta;
  assertEquals(meta._truncated, true);
});

Deno.test("buildNotifyContext: no writer means no-op", async () => {
  const notify = buildNotifyContext({
    writer: null,
    requestId: "req-1",
    progressToken: undefined,
    sessionLogLevel: "info",
  });
  // No throw, no observable side effects.
  await notify.log("info", "dropped");
  await notify.progress(10, 100, "dropped");
});

Deno.test("isLogLevel accepts canonical levels and rejects junk", () => {
  assertEquals(isLogLevel("info"), true);
  assertEquals(isLogLevel("emergency"), true);
  assertEquals(isLogLevel("trace"), false);
  assertEquals(isLogLevel(""), false);
  assertEquals(isLogLevel(null), false);
  assertEquals(DEFAULT_LOG_LEVEL, "info");
});


import { TOOLS_WITHOUT_BRAND_KIT_ID_ARG } from "./constants.ts";

Deno.test("list_compliance_standards is callable without brand_kit_id", async () => {
  const rows = [
    { id: "std-1", name: "WCAG 2.2", category: "accessibility" },
    { id: "std-2", name: "GDPR", category: "privacy" },
  ];
  const supabase = {
    from(_table: string) {
      const builder = {
        select(_columns: string) { return builder; },
        order(_col: string, _opts?: unknown) { return Promise.resolve({ data: rows, error: null }); },
      };
      return builder;
    },
  };
  const result = await executeTool("list_compliance_standards", {}, "user-1", supabase, [MCP_SCOPES.READ]);
  assert((result as { isError?: boolean }).isError !== true, "list_compliance_standards must not require brand_kit_id");
});

Deno.test("invariant: tools requiring brand_kit_id ⟺ NOT in TOOLS_WITHOUT_BRAND_KIT_ID_ARG", () => {
  const violations: string[] = [];
  for (const t of tools) {
    const required = Array.isArray(t.inputSchema?.required) ? t.inputSchema.required : [];
    const requiresBkId = required.includes("brand_kit_id");
    const isInExempt = TOOLS_WITHOUT_BRAND_KIT_ID_ARG.has(t.name);
    if (requiresBkId && isInExempt) violations.push(`${t.name}: required brand_kit_id but listed in TOOLS_WITHOUT_BRAND_KIT_ID_ARG`);
    if (!requiresBkId && !isInExempt) violations.push(`${t.name}: not required brand_kit_id and missing from TOOLS_WITHOUT_BRAND_KIT_ID_ARG`);
  }
  assertEquals(violations, []);
});

Deno.test("registry exposes request_social_profile_scrape (trigger tool, not a direct write)", () => {
  // 2.x definition (behind scrape_source in 3.0, not advertised).
  const t = legacyTools.find((tool) => tool.name === "request_social_profile_scrape");
  assert(t, "request_social_profile_scrape must be registered");
  assertEquals(t!.annotations?.readOnlyHint, false);
  const required = (t!.inputSchema?.required ?? []) as string[];
  assertEquals(required.sort(), ["brand_kit_id", "platform", "profile_type", "profile_url"].sort());
  // Only Instagram and Facebook are supported today.
  const platformEnum = (t!.inputSchema?.properties?.platform as { enum?: string[] })?.enum ?? [];
  assertEquals(platformEnum.sort(), ["facebook", "instagram"].sort());
  const sectionMap = buildBrandKitSectionToolMap();
  const socialBucket = sectionMap.social_profiles;
  assert(socialBucket.write?.includes("request_social_profile_scrape"), "request_social_profile_scrape must be in social_profiles write bucket");
  // The direct-write tool must be gone.
  assert(!tools.some((tool) => tool.name === "upsert_social_profile"), "upsert_social_profile direct-write tool must be removed");
});

Deno.test("update_brand_kit catalog exposes long_summary property", () => {
  const t = tools.find((tool) => tool.name === "update_brand_kit");
  assert(t, "update_brand_kit must be registered");
  // 3.0: root fields live in the basics section object.
  const basics = ((t!.inputSchema?.properties ?? {}) as Record<string, { properties?: Record<string, unknown> }>).basics;
  assert(basics?.properties && "long_summary" in basics.properties, "update_brand_kit basics must include long_summary");
});


// ── competitor preview / approval contract ──────────────────────────────────
//
// MCP clients decide whether to raise a write-approval prompt from a tool's
// `readOnlyHint`, per tool and never per argument. That is why
// `{ dry_run: true }` on a write-annotated tool still prompts, and why
// `preview_brand_kit_competitor_create` exists at all. A regression in these
// annotations silently restores the bug: previewing a competitor costing the
// same approval as writing one, with no approval-free path to a diff.

type CatalogEntry = {
  name: string;
  description: string;
  inputSchema: {
    properties: Record<string, { type?: string; description?: string }>;
    required?: string[];
  };
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
};

function catalogEntry(name: string): CatalogEntry {
  const t = (legacyTools as unknown as CatalogEntry[]).find((x) => x.name === name);
  assert(t, `tool ${name} should exist in catalog`);
  return t as CatalogEntry;
}

Deno.test("preview_brand_kit_competitor_create is annotated read-only", () => {
  const a = catalogEntry("preview_brand_kit_competitor_create").annotations;
  assert(a, "preview tool should declare annotations");
  assertEquals(a?.readOnlyHint, true);
  assertEquals(a?.destructiveHint, false);
});

Deno.test("create_brand_kit_competitor stays write-annotated", () => {
  // The other half of the pair: the commit path must never become readOnly.
  assertEquals(catalogEntry("create_brand_kit_competitor").annotations?.readOnlyHint, false);
});

Deno.test("competitor preview accepts every field its commit accepts", () => {
  const preview = catalogEntry("preview_brand_kit_competitor_create");
  const create = catalogEntry("create_brand_kit_competitor");
  // `dry_run`/`confirm` are commit-only: the preview forces one and strips the
  // other, so it deliberately does not advertise them.
  const commitOnly = new Set(["dry_run", "confirm"]);
  const missing = Object.keys(create.inputSchema.properties)
    .filter((k) => !commitOnly.has(k))
    .filter((k) => !(k in preview.inputSchema.properties));
  assertEquals(missing, [], `preview schema is narrower than create: ${missing.join(", ")}`);
  assertEquals(preview.inputSchema.required, ["brand_kit_id", "url"]);
});

Deno.test("skip_scrape is exposed on both competitor entry points", () => {
  for (const name of ["create_brand_kit_competitor", "preview_brand_kit_competitor_create"]) {
    const p = catalogEntry(name).inputSchema.properties.skip_scrape;
    assert(p, `${name} should expose skip_scrape`);
    assertEquals(p.type, "boolean");
  }
  // A commit may skip the scrape only with caller-supplied visual identity.
  assert(
    catalogEntry("create_brand_kit_competitor")
      .inputSchema.properties.skip_scrape.description?.includes("visual-identity field"),
  );
});

// get_brand_kit_completeness shipped a ReferenceError (`allProfiles is not
// defined`) because every deno test here runs with --no-check and nothing
// executed the handler body. This drives it end to end against an in-memory
// client so an undefined identifier anywhere in the report path fails CI.
import { readCompletenessHandlers } from "./tools/read-completeness-handlers.ts";

function fakeSupabase(tables: Record<string, unknown[]>) {
  return {
    from(table: string) {
      const rows = tables[table] ?? [];
      const q: Record<string, unknown> = {
        select: () => q,
        eq: () => q,
        maybeSingle: () => Promise.resolve({ data: rows[0] ?? null, error: null }),
        then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) =>
          Promise.resolve({ data: rows, error: null }).then(res, rej),
      };
      return q;
    },
  };
}

function completenessCtx(tables: Record<string, unknown[]>) {
  return {
    args: { brand_kit_id: "00000000-0000-0000-0000-000000000001" },
    userId: "u1",
    supabaseAdmin: fakeSupabase(tables),
    scopes: [],
    log: () => Promise.resolve(),
    progress: () => Promise.resolve(),
  } as unknown as Parameters<typeof readCompletenessHandlers.get_brand_kit_completeness>[0];
}

const completenessTables = {
  brand_kits: [{ id: "bk", name: "Kit", primary_color: "#000", heading_font: "Inter", body_font: "Inter", logo_url: "x" }],
  brand_kit_company_profiles: [
    { id: "c1", name: "Acme", profile_kind: "customer", company_size: ["enterprise-b1bdc21a"], decision_makers: ["CMO"] },
    { id: "i1", name: "Mid-market SaaS", profile_kind: "company_icp", company_size: ["51-200"], decision_makers: [] },
  ],
};

Deno.test("get_brand_kit_completeness executes and reports company-profile integrity", async () => {
  const result = await readCompletenessHandlers.get_brand_kit_completeness(completenessCtx(completenessTables));
  assert(!result.isError, `handler errored: ${JSON.stringify(result)}`);
  const report = JSON.parse(result.content[0].text);
  assertEquals(report.sections.customers.count, 1);
  assertEquals(report.sections.company_icps.count, 1);
  assertEquals(report.data_integrity_issues.corrupted_company_size_values, [
    { company_name: "Acme", company_size: ["enterprise-b1bdc21a"] },
  ]);
  // body_font was read but never selected, so has_fonts failed on every kit.
  assert(!report.flagged_gaps.includes("visuals.has_fonts"), "has_fonts should pass when body_font is set");
});

Deno.test("get_recommended_next_step executes on top of the completeness audit", async () => {
  const result = await readCompletenessHandlers.get_recommended_next_step(completenessCtx(completenessTables));
  assert(!result.isError, `handler errored: ${JSON.stringify(result)}`);
});

Deno.test("free tier: read-only tools pass, writes and unmetered AI/scrape previews are blocked", () => {
  assert(isToolAllowedForTier("get_brand_kit", "free"));
  assert(isToolAllowedForTier("get_reference", "free"));
  // 3.0 retires the previews from tools/list, so they are no longer free-tier names.
  assert(!isToolAllowedForTier("preview_brand_kit_core_update", "free"));
  assert(!isToolAllowedForTier("upsert_brand_kit_core", "free"));
  for (const name of PAID_READ_ONLY_TOOL_NAMES) {
    assert(!isToolAllowedForTier(name, "free"), `${name} spends AI or scrape credits and must be paid-only`);
    assert(isToolAllowedForTier(name, "base"));
    assert(isToolAllowedForTier(name, "trial"));
  }
  // A paid-only name that stops existing would silently stop being gated.
  const names = new Set(legacyTools.map((t: { name: string }) => t.name));
  for (const name of PAID_READ_ONLY_TOOL_NAMES) assert(names.has(name), `${name} is not in the tool catalog`);
  for (const name of FREE_TIER_TOOL_NAMES) assert(!PAID_READ_ONLY_TOOL_NAMES.has(name));
});

// ---------------------------------------------------------------- server/discover
// MCP 2026-07-28 says servers MUST implement it. Since 2.19.0 the server is
// dual-era, so it advertises both versions it speaks (protocol.test.ts covers
// the modern path end to end).
import { buildDiscoverResult, DISCOVER_TTL_MS, SERVER_CAPABILITIES } from "./discover.ts";
import { MODERN_PROTOCOL_VERSION as DISCOVER_MODERN_VERSION, PROTOCOL_VERSION as DISCOVER_PROTOCOL_VERSION } from "./constants.ts";

Deno.test("server/discover advertises exactly the protocol versions the server speaks", () => {
  const result = buildDiscoverResult({ name: "brand-kit-os", version: "test" });
  assertEquals(result.resultType, "complete");
  assertEquals(result.supportedVersions, [DISCOVER_MODERN_VERSION, DISCOVER_PROTOCOL_VERSION]);
  assertEquals(result.capabilities, SERVER_CAPABILITIES);
  assertEquals(result._meta["io.modelcontextprotocol/serverInfo"], { name: "brand-kit-os", version: "test" });
});

Deno.test("server/discover is cacheable across users", () => {
  const result = buildDiscoverResult({ name: "brand-kit-os" });
  assertEquals(result.cacheScope, "public");
  assertEquals(result.ttlMs, DISCOVER_TTL_MS);
  assert(result.ttlMs > 0);
});

// ------------------------------------------------- record flags need write scope
// D-20261016-08: archive/restore/flag checked ownership but not the credential's
// scope, so a read-only key could archive records or hide them from agents.
function noDbSupabase() {
  return {
    from(table: string) {
      throw new Error(`Unexpected DB call (${table}): the scope check must run first`);
    },
  };
}

Deno.test("archive, restore and flag tools refuse a read-only credential", async () => {
  const brandKitId = "550e8400-e29b-41d4-a716-446655440000";
  const id = "6ba7b810-9dad-11d1-80b4-00c04fd430c8";
  const cases: Array<{ tool: string; args: Record<string, unknown>; section: string }> = [
    { tool: "archive_records", args: { brand_kit_id: brandKitId, action: "archive", record_type: "customer", ids: [id] }, section: "audience" },
    { tool: "archive_records", args: { brand_kit_id: brandKitId, action: "restore", record_type: "audience_persona", ids: [id] }, section: "audience" },
    { tool: "archive_records", args: { brand_kit_id: brandKitId, action: "set_flags", record_type: "ai_persona", ids: [id], locked: true }, section: "personas" },
  ];
  for (const c of cases) {
    const result = await executeTool(c.tool, c.args, "user-1", noDbSupabase(), [MCP_SCOPES.READ]);
    assert((result as { isError?: boolean }).isError === true, `Expected ${c.tool} to refuse a read-only scope`);
    const meta = (result as { _meta?: Record<string, unknown> })._meta ?? {};
    assertEquals(meta.error_code, "scope_denied", `${c.tool} error_code`);
    const text = JSON.stringify(result);
    assert(text.includes(`brand_kit:write:${c.section}`), `${c.tool} should name the ${c.section} scope`);
  }
});

Deno.test("archive tools let a write-scoped credential past the scope check", async () => {
  const brandKitId = "550e8400-e29b-41d4-a716-446655440000";
  const id = "6ba7b810-9dad-11d1-80b4-00c04fd430c8";
  let reachedDb = false;
  const supabase = {
    from(_table: string) {
      reachedDb = true;
      throw new Error("stop here: the scope check passed");
    },
  };
  await executeTool("archive_records", { brand_kit_id: brandKitId, action: "archive", record_type: "customer", ids: [id] }, "user-1", supabase, [MCP_SCOPES.BRAND_KIT_WRITE]).catch(() => null);
  assert(reachedDb, "a brand_kit:write credential should get past the scope check");
});

// ------------------------------------------- archive covers all thirteen kinds
// MCP 3.0 replaces the thirteen delete_* tools with archive. Every kind a delete
// tool removes must be archivable, restorable and flaggable, through the same
// table its own tools write, behind the same scope.
import {
  FLAGGABLE,
  FLAGGABLE_KINDS,
  FLAGGABLE_NEEDS_KNOWLEDGE_SCOPE,
  FLAGGABLE_PROFILE_KIND,
  FLAGGABLE_SECTION,
  hiddenRecordError,
  lockGuardTable,
} from "./record-flags.ts";
import { recordFlagHandlers } from "./tools/reliability-handlers.ts";

const ARCHIVE_KINDS: Record<string, { table: string; deleteTool: string; scope: string }> = {
  customer: { table: "brand_kit_company_profiles", deleteTool: "delete_customer_profile", scope: "brand_kit:write:audience" },
  company_icp: { table: "brand_kit_company_profiles", deleteTool: "delete_company_icp", scope: "brand_kit:write:audience" },
  audience_persona: { table: "brand_kit_target_audience", deleteTool: "delete_audience_persona", scope: "brand_kit:write:audience" },
  ai_persona: { table: "brand_kit_personas", deleteTool: "delete_brand_kit_persona", scope: "brand_kit:write:personas" },
  product: { table: "brand_kit_products", deleteTool: "delete_brand_kit_product", scope: "brand_kit:write:products" },
  competitor: { table: "brand_kit_competitors", deleteTool: "delete_brand_kit_competitor", scope: "brand_kit:write:competitors" },
  expression_example: { table: "expression_examples", deleteTool: "delete_expression_example", scope: "brand_kit:write:expression" },
  logo_asset: { table: "brand_kit_logo_assets", deleteTool: "delete_logo_asset", scope: "brand_kit:write:visuals" },
  knowledge_file: { table: "user_knowledge_file_uploads", deleteTool: "delete_knowledge_file", scope: "knowledge_files:write" },
  objection: { table: "brand_kit_objections", deleteTool: "delete_objection", scope: "brand_kit:write:audience" },
  anti_slop_rule: { table: "brand_kit_anti_slop_rules", deleteTool: "delete_anti_slop_rule", scope: "brand_kit:write:governance" },
  attack_angle: { table: "brand_kit_attack_angles", deleteTool: "delete_attack_angle", scope: "brand_kit:write:audience" },
  partner: { table: "brand_kit_partners", deleteTool: "delete_brand_kit_partner", scope: "brand_kit:write:audience" },
};

Deno.test("archive covers every kind a delete tool removes", () => {
  assertEquals(FLAGGABLE_KINDS.length, 13);
  assertEquals([...FLAGGABLE_KINDS].sort(), Object.keys(ARCHIVE_KINDS).sort());
  // The 2.x delete tools are retired from tools/list in 3.0; their kinds must all be archivable.
  const deleteTools = new Set(legacyTools.map((t: { name: string }) => t.name).filter((n: string) => n.startsWith("delete_")));
  // delete_objection_link removes a link row, not a record, so it has no archive kind.
  const covered = new Set(Object.values(ARCHIVE_KINDS).map((k) => k.deleteTool));
  for (const name of deleteTools) {
    if (name === "delete_objection_link") continue;
    assert(covered.has(name), `${name} has no archive record_type`);
  }
  for (const [kind, spec] of Object.entries(ARCHIVE_KINDS)) {
    assertEquals(FLAGGABLE[kind], spec.table, `${kind} table`);
    assert(deleteTools.has(spec.deleteTool), `${spec.deleteTool} is not in the catalog`);
    // A locked or archived row must also stop the old delete tool.
    assertEquals(lockGuardTable(spec.deleteTool), spec.table, `${spec.deleteTool} is not lock-guarded`);
    const hasRule = FLAGGABLE_SECTION[kind] !== undefined || FLAGGABLE_NEEDS_KNOWLEDGE_SCOPE.has(kind);
    assert(hasRule, `${kind} has no scope rule, so any credential could archive it`);
  }
});

Deno.test("archive, restore and flag tools advertise all thirteen record types", () => {
  for (const name of ["archive_records", "restore_archived_records", "set_record_flags"]) {
    const tool = legacyTools.find((t: { name: string }) => t.name === name) as { inputSchema: { properties: { record_type: { enum: string[] } } } };
    assertEquals([...tool.inputSchema.properties.record_type.enum].sort(), [...FLAGGABLE_KINDS].sort(), `${name} enum`);
  }
  // The 3.0 archive_records router advertises the same thirteen kinds and all three actions.
  const v3 = tools.find((t: { name: string }) => t.name === "archive_records") as { inputSchema: { properties: { record_type: { enum: string[] }; action: { enum: string[] } } } };
  assertEquals([...v3.inputSchema.properties.record_type.enum].sort(), [...FLAGGABLE_KINDS].sort());
  assertEquals(v3.inputSchema.properties.action.enum, ["archive", "restore", "set_flags"]);
});

Deno.test("archive tools need each kind's own write scope", async () => {
  const brandKitId = "550e8400-e29b-41d4-a716-446655440000";
  const id = "6ba7b810-9dad-11d1-80b4-00c04fd430c8";
  for (const [kind, spec] of Object.entries(ARCHIVE_KINDS)) {
    for (const action of ["archive", "restore", "set_flags"]) {
      const tool = `archive_records action=${action}`;
      const args = { brand_kit_id: brandKitId, action, record_type: kind, ids: [id], ...(action === "set_flags" ? { locked: true } : {}) };
      const denied = await executeTool("archive_records", args, "user-1", noDbSupabase(), [MCP_SCOPES.READ]);
      assertEquals((denied as { _meta?: Record<string, unknown> })._meta?.error_code, "scope_denied", `${tool} ${kind} read-only`);
      assert(JSON.stringify(denied).includes(spec.scope), `${tool} ${kind} should name ${spec.scope}`);
    }
  }
  // knowledge files follow delete_knowledge_file: brand_kit:write is not enough.
  const kf = await executeTool("archive_records", { brand_kit_id: brandKitId, action: "archive", record_type: "knowledge_file", ids: [id] }, "user-1", noDbSupabase(), [MCP_SCOPES.BRAND_KIT_WRITE]);
  assertEquals((kf as { _meta?: Record<string, unknown> })._meta?.error_code, "scope_denied");
});

/** In-memory client that records every chained call per table. */
function recordingSupabase(rowsByTable: Record<string, Array<Record<string, unknown>>>) {
  const calls: Array<{ table: string; ops: Array<[string, unknown[]]> }> = [];
  return {
    calls,
    from(table: string) {
      const entry = { table, ops: [] as Array<[string, unknown[]]> };
      calls.push(entry);
      const rows = table === "brand_kits" ? [{ id: "owned" }] : (rowsByTable[table] ?? []);
      const q: Record<string, unknown> = {};
      for (const op of ["select", "eq", "in", "is", "not", "update", "order"]) {
        q[op] = (...a: unknown[]) => { entry.ops.push([op, a]); return q; };
      }
      q.maybeSingle = () => Promise.resolve({ data: rows[0] ?? null, error: null });
      q.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) =>
        Promise.resolve({ data: rows, error: null }).then(res, rej);
      return q;
    },
  };
}

function flagCtx(tool: string, args: Record<string, unknown>, supabaseAdmin: unknown) {
  return {
    args: { brand_kit_id: "550e8400-e29b-41d4-a716-446655440000", confirm: true, ...args },
    userId: "user-1",
    supabaseAdmin,
    scopes: [MCP_SCOPES.BRAND_KIT_WRITE, MCP_SCOPES.KNOWLEDGE_FILES_WRITE],
    requestId: undefined,
    log: () => Promise.resolve(),
    progress: () => Promise.resolve(),
  } as unknown as Parameters<typeof recordFlagHandlers.archive_records>[0];
}

const rowId = "6ba7b810-9dad-11d1-80b4-00c04fd430c8";

Deno.test("archive_records soft-archives every kind in its own table", async () => {
  for (const [kind, spec] of Object.entries(ARCHIVE_KINDS)) {
    const sb = recordingSupabase({ [spec.table]: [{ id: rowId, locked: false }] });
    const result = await recordFlagHandlers.archive_records(flagCtx("archive_records", { record_type: kind, ids: [rowId] }, sb));
    assert(!result.isError, `${kind}: ${JSON.stringify(result)}`);
    const body = JSON.parse(result.content[0].text);
    assertEquals(body.archived_ids, [rowId], `${kind} archived_ids`);
    assertEquals(body.undo.arguments.record_type, kind);
    const update = sb.calls.find((c) => c.table === spec.table && c.ops.some(([op]) => op === "update"));
    assert(update, `${kind}: no update on ${spec.table}`);
    const patch = update.ops.find(([op]) => op === "update")![1][0] as Record<string, unknown>;
    assert(typeof patch.archived_at === "string" && typeof patch.archive_batch_id === "string", `${kind} patch ${JSON.stringify(patch)}`);
    // Nothing is deleted.
    assert(!sb.calls.some((c) => c.ops.some(([op]) => op === "delete")), `${kind} deleted a row`);
    const read = sb.calls.find((c) => c.table === spec.table)!;
    const kindFilter = read.ops.some(([op, a]) => op === "eq" && a[0] === "profile_kind" && a[1] === kind);
    assertEquals(kindFilter, FLAGGABLE_PROFILE_KIND[kind] !== undefined, `${kind} profile_kind filter`);
  }
});

Deno.test("archive_records skips locked rows of the new kinds", async () => {
  const sb = recordingSupabase({ brand_kit_products: [{ id: rowId, locked: true }] });
  const result = await recordFlagHandlers.archive_records(flagCtx("archive_records", { record_type: "product", ids: [rowId] }, sb));
  assert(result.isError, "a locked-only batch should be refused");
  assert(!sb.calls.some((c) => c.ops.some(([op]) => op === "update")), "a locked row was updated");
});

Deno.test("restore_archived_records and set_record_flags reach every kind's table", async () => {
  for (const [kind, spec] of Object.entries(ARCHIVE_KINDS)) {
    const sb = recordingSupabase({ [spec.table]: [{ id: rowId, locked: false, exclude_from_agent_context: false }] });
    const restored = await recordFlagHandlers.restore_archived_records(flagCtx("restore_archived_records", { record_type: kind, ids: [rowId] }, sb));
    assert(!restored.isError, `${kind} restore: ${JSON.stringify(restored)}`);
    const restoreUpdate = sb.calls.find((c) => c.table === spec.table && c.ops.some(([op]) => op === "update"))!;
    assertEquals(restoreUpdate.ops.find(([op]) => op === "update")![1][0], { archived_at: null, archive_batch_id: null });

    const sb2 = recordingSupabase({ [spec.table]: [{ id: rowId, locked: false, exclude_from_agent_context: false }] });
    const flagged = await recordFlagHandlers.set_record_flags(flagCtx("set_record_flags", { record_type: kind, ids: [rowId], exclude_from_agent_context: true }, sb2));
    assert(!flagged.isError, `${kind} flags: ${JSON.stringify(flagged)}`);
    const flagUpdate = sb2.calls.find((c) => c.table === spec.table && c.ops.some(([op]) => op === "update"))!;
    assertEquals(flagUpdate.ops.find(([op]) => op === "update")![1][0], { exclude_from_agent_context: true });
  }
});

Deno.test("read-by-id tools refuse archived and agent-hidden records", () => {
  assertEquals(hiddenRecordError({ archived_at: null, exclude_from_agent_context: false }, "t"), null);
  const archived = hiddenRecordError({ archived_at: "2026-10-21T00:00:00Z" }, "get_knowledge_file") as { _meta?: Record<string, unknown> };
  assertEquals(archived._meta?.error_code, "record_archived");
  const hidden = hiddenRecordError({ exclude_from_agent_context: true }, "get_logo_asset") as { _meta?: Record<string, unknown> };
  assertEquals(hidden._meta?.error_code, "record_hidden");
});


// D-20261016-09: clients decide what to confirm from these hints.
Deno.test("every delete tool is annotated destructive", () => {
  // 2.x definitions: 3.0 advertises no hard delete at all.
  assertEquals(tools.filter((t: { name: string }) => t.name.startsWith("delete_")).map((t: { name: string }) => t.name), []);
  const deletes = legacyTools.filter((t: { name: string }) => t.name.startsWith("delete_"));
  assert(deletes.length > 0, "expected delete tools in the catalog");
  for (const t of deletes as Array<{ name: string; annotations: Record<string, boolean> }>) {
    assertEquals(t.annotations.destructiveHint, true, `${t.name} destructiveHint`);
    assertEquals(t.annotations.readOnlyHint, false, `${t.name} readOnlyHint`);
  }
});

Deno.test("tools that fetch the live web are annotated open-world", () => {
  const webTools = [
    "create_brand_kit_from_url", "scrape_brand_kit_website", "scrape_brand_kit_reviews",
    "scrape_brand_kit_social_profile", "scrape_customer_profile", "scrape_content_library",
    "create_brand_kit_competitor", "refresh_competitor_intelligence", "discover_brand_kit_competitors",
  ];
  // 3.0 tools that reach one of the handlers above.
  for (const name of ["create_brand_kit_from_url", "scrape_source", "manage_competitor", "enrich_record", "generate_records"]) {
    const t = (tools as Array<{ name: string; annotations: Record<string, boolean> }>).find((x) => x.name === name);
    assert(t, `${name} missing from tools/list`);
    assertEquals(t.annotations.openWorldHint, true, `${name} openWorldHint`);
  }
  for (const name of webTools) {
    const t = (legacyTools as Array<{ name: string; annotations: Record<string, boolean> }>).find((x) => x.name === name);
    assert(t, `${name} missing from the catalog`);
    assertEquals(t.annotations.openWorldHint, true, `${name} openWorldHint`);
  }
});

// D-20261015-09: the flat colour columns mirror color_details.<role>.light.hex,
// which exports and the completeness check read. Writing only `link_color`
// used to leave color_details.link.light.hex stale.
function createVisualsSupabase(currentColorDetails: Record<string, unknown>) {
  return {
    from(table: string) {
      const state = { columns: "" };
      // deno-lint-ignore no-explicit-any
      const builder: any = {
        select(columns: string) { state.columns = columns; return builder; },
        eq() { return builder; },
        update() { throw new Error("update must not be called during dry_run"); },
        maybeSingle() {
          if (table === "brand_kits" && state.columns.includes("color_details")) {
            return Promise.resolve({ data: { link_color: "#000000", color_details: currentColorDetails }, error: null });
          }
          return Promise.resolve({ data: { id: "bk-1", role: "owner" }, error: null });
        },
      };
      return builder;
    },
  };
}

Deno.test("update_brand_kit_visuals mirrors flat colour columns into color_details", async () => {
  const current = {
    link: { light: { hex: "#000000", description: "Inline links", useWhen: "Body copy links" }, dark: { hex: "#ffffff" } },
    primary: { light: { hex: "#59cbe8", description: "Brand blue", useWhen: "CTAs" } },
    custom_2: { name: "Old name", light: { hex: "#222222" } },
  };
  const result = await executeTool(
    "update_brand_kit_visuals",
    {
      brand_kit_id: "550e8400-e29b-41d4-a716-446655440000",
      link_color: "#0055ff",
      custom_1_color: "#abcdef",
      custom_1_name: "Mint",
      custom_2_color: null,
      dry_run: true,
    },
    "user-1",
    createVisualsSupabase(current),
    [MCP_SCOPES.BRAND_KIT_WRITE],
  );
  assert((result as { isError?: boolean }).isError !== true, JSON.stringify(result));
  const payload = JSON.parse((result as { content: Array<{ text: string }> }).content[0].text);
  const details = payload.proposed_changes.color_details;
  assert(details, "color_details must be part of the proposed write");
  // Hex follows the flat column; guidance and the dark variant survive.
  assertEquals(details.link, {
    light: { hex: "#0055ff", description: "Inline links", useWhen: "Body copy links" },
    dark: { hex: "#ffffff" },
  });
  // A new slot gets the canonical shape plus its name.
  assertEquals(details.custom_1, { name: "Mint", light: { hex: "#abcdef", description: "", useWhen: "" } });
  // Clearing a flat column clears its mirror.
  assertEquals(details.custom_2, undefined);
  // Unrelated roles are untouched.
  assertEquals(details.primary, current.primary);
  // The current value read from the database is not mutated.
  assertEquals(current.link.light.hex, "#000000");
});

Deno.test("update_brand_kit_visuals without colour columns does not write color_details", async () => {
  const result = await executeTool(
    "update_brand_kit_visuals",
    { brand_kit_id: "550e8400-e29b-41d4-a716-446655440000", color_scheme: "dark", dry_run: true },
    "user-1",
    createVisualsSupabase({ primary: { light: { hex: "#59cbe8" } } }),
    [MCP_SCOPES.BRAND_KIT_WRITE],
  );
  assert((result as { isError?: boolean }).isError !== true, JSON.stringify(result));
  const payload = JSON.parse((result as { content: Array<{ text: string }> }).content[0].text);
  assertEquals(payload.proposed_changes.color_details, undefined);
});

// list_customer_quotes: quotes waiting for review (proposed) or turned down
// (rejected) are not usable proof, so the default read returns approved quotes
// only. Driven against a recording client so the status filter itself is
// asserted, not just the shape of the rows a fake chose to return.
import { quoteStatusesFor, quoteSuggestionHandlers, shapeQuoteForRead } from "./tools/quote-suggestion-handlers.ts";

function recordingQuotesClient(rows: Array<Record<string, unknown>>) {
  const calls: Array<[string, ...unknown[]]> = [];
  const client = {
    from(table: string) {
      const filters: Array<[string, unknown]> = [];
      const q: Record<string, unknown> = {
        select: (cols: string) => {
          calls.push(["select", table, cols]);
          return q;
        },
        eq: (col: string, val: unknown) => {
          filters.push([col, val]);
          calls.push(["eq", table, col, val]);
          return q;
        },
        in: (col: string, vals: unknown[]) => {
          filters.push([col, vals]);
          calls.push(["in", table, col, vals]);
          return q;
        },
        order: () => q,
        maybeSingle: () => Promise.resolve({ data: table === "brand_kits" ? { id: "kit" } : null, error: null }),
        then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => {
          // Apply the status filter the way PostgREST would.
          const statusFilter = filters.find(([c]) => c === "status")?.[1] as string[] | undefined;
          const data = table === "brand_kit_testimonials"
            ? rows.filter((r) => !statusFilter || statusFilter.includes(r.status as string))
            : [];
          return Promise.resolve({ data, error: null }).then(res, rej);
        },
      };
      return q;
    },
  };
  return { client, calls };
}

const QUOTE_ROWS = [
  { id: "a", quote: "approved one", status: "approved", approval_source: "system_verbatim", verification: { pending_reasons: [] } },
  { id: "l", quote: "legacy one", status: "approved", approval_source: null, verification: null },
  { id: "p", quote: "proposed one", status: "proposed", approval_source: null, verification: { pending_reasons: ["sentiment:review_rated_3"], proposed_text: "x" } },
  { id: "r", quote: "rejected one", status: "rejected", approval_source: "human", verification: null },
];

function quotesCtx(client: unknown, args: Record<string, unknown> = {}) {
  return {
    args: { brand_kit_id: "00000000-0000-0000-0000-000000000001", ...args },
    userId: "u1",
    supabaseAdmin: client,
    scopes: [],
    log: () => Promise.resolve(),
    progress: () => Promise.resolve(),
  } as unknown as Parameters<typeof quoteSuggestionHandlers.list_customer_quotes>[0];
}

function quotesPayload(result: unknown) {
  return JSON.parse((result as { content: Array<{ text: string }> }).content[0].text);
}

Deno.test("list_customer_quotes returns approved quotes only by default, with status and approval_source", async () => {
  const { client, calls } = recordingQuotesClient(QUOTE_ROWS);
  const payload = quotesPayload(await quoteSuggestionHandlers.list_customer_quotes(quotesCtx(client)));
  assertEquals(payload.quotes.map((q: { id: string }) => q.id), ["a", "l"]);
  assertEquals(payload.statuses_included, ["approved"]);
  assertEquals(payload.quotes[0].status, "approved");
  assertEquals(payload.quotes[0].approval_source, "system_verbatim");
  assertEquals(payload.quotes[0].verification, undefined, "the raw verification blob is not returned");
  assert(calls.some(([m, t, c, v]) => m === "in" && t === "brand_kit_testimonials" && c === "status" && JSON.stringify(v) === '["approved"]'));
  const select = calls.find(([m, t]) => m === "select" && t === "brand_kit_testimonials")?.[2] as string;
  assert(select.includes("status") && select.includes("approval_source"), select);
});

Deno.test("list_customer_quotes include_proposed adds proposed quotes with pending_reasons, never rejected", async () => {
  const { client } = recordingQuotesClient(QUOTE_ROWS);
  const payload = quotesPayload(await quoteSuggestionHandlers.list_customer_quotes(quotesCtx(client, { include_proposed: true })));
  assertEquals(payload.quotes.map((q: { id: string }) => q.id).sort(), ["a", "l", "p"]);
  const proposed = payload.quotes.find((q: { id: string }) => q.id === "p");
  assertEquals(proposed.pending_reasons, ["sentiment:review_rated_3"]);
  assert(typeof payload.note === "string" && payload.note.includes("proposed"));
});

Deno.test("list_customer_quotes treats a non-boolean include_proposed as false", async () => {
  const { client } = recordingQuotesClient(QUOTE_ROWS);
  const payload = quotesPayload(await quoteSuggestionHandlers.list_customer_quotes(quotesCtx(client, { include_proposed: "true" })));
  assertEquals(payload.statuses_included, ["approved"]);
});

Deno.test("quoteStatusesFor and shapeQuoteForRead", () => {
  assertEquals(quoteStatusesFor(false), ["approved"]);
  assertEquals(quoteStatusesFor(true), ["approved", "proposed"]);
  const noSource = { source_kind: null, source_locator: null, evidence_ref: null };
  assertEquals(shapeQuoteForRead({ id: "a", status: "approved", verification: { pending_reasons: ["x"] } }), { id: "a", status: "approved", ...noSource });
  assertEquals(shapeQuoteForRead({ id: "p", status: "proposed", verification: "junk" }), { id: "p", status: "proposed", ...noSource, pending_reasons: [] });
  // Where a quote came from, so an agent can tell a call quote from a web quote (B1).
  const evidenceId = "0b0e7a52-6f51-4d1c-9c55-2f6d1f4f7c11";
  assertEquals(
    shapeQuoteForRead({ id: "c", status: "approved", source_kind: "call", source_url: null, evidence_source_id: evidenceId, source_locator: "#t=02:13&c=40-90" }),
    { id: "c", status: "approved", source_kind: "call", source_url: null, source_locator: "#t=02:13&c=40-90", evidence_ref: `evidence:${evidenceId}#t=02:13&c=40-90` },
  );
  // A row saved before source_kind existed: inferred from what it cites.
  assertEquals(shapeQuoteForRead({ id: "w", status: "approved", source_url: "https://acme.com/customers/pima" }).source_kind, "web_page");
  assertEquals(shapeQuoteForRead({ id: "r", status: "approved", source_url: "https://g2.com/x", review_id: "r1" }).source_kind, "review");
});

Deno.test("list_customer_quotes schema exposes include_proposed as an optional boolean", () => {
  // The 2.x definition: under the 3.0 read surface list_customer_quotes is not
  // advertised, and get_brand_kit sections=[customer_quotes] routes to it. The
  // advertised filter is pinned in tests/mcp/v3-read.test.ts.
  const tool = legacyTools.find((t) => t.name === "list_customer_quotes")!;
  const schema = tool.inputSchema as { properties: Record<string, { type: string }>; required: string[] };
  assertEquals(schema.properties.include_proposed.type, "boolean");
  assert(!schema.required.includes("include_proposed"));
});

// update_customer_quote: an agent changing an approved quote's text keeps the
// approval only when the text is still verbatim in its linked review
// (_shared/quote-edit.ts). Otherwise the quote goes back to 'proposed'.
const EDIT_REVIEW = { title: null, content: "Our first-response time dropped from two days to four hours. Support was great.", rating: 5 };
const EDIT_ORIGINAL = "Our first-response time dropped from two days to four hours.";
const QUOTE_ID = "00000000-0000-4000-8000-0000000000a1";

function quoteEditClient(before: Record<string, unknown>) {
  const updates: Array<Record<string, unknown>> = [];
  const client = {
    from(table: string) {
      let pending: Record<string, unknown> | null = null;
      const q: Record<string, unknown> = {
        select: () => q,
        eq: () => q,
        update: (patch: Record<string, unknown>) => {
          pending = patch;
          updates.push(patch);
          return q;
        },
        maybeSingle: () => {
          if (table === "brand_kits") return Promise.resolve({ data: { id: "kit" }, error: null });
          if (table === "brand_kit_testimonials") return Promise.resolve({ data: before, error: null });
          if (table === "brand_kit_review_site_reviews") return Promise.resolve({ data: EDIT_REVIEW, error: null });
          return Promise.resolve({ data: null, error: null });
        },
        single: () => Promise.resolve({ data: { ...before, ...(pending ?? {}) }, error: null }),
      };
      return q;
    },
  };
  return { client, updates };
}

function editCtx(client: unknown, args: Record<string, unknown>) {
  return {
    args: { brand_kit_id: "00000000-0000-0000-0000-000000000001", quote_id: QUOTE_ID, confirm: true, ...args },
    userId: "u1",
    supabaseAdmin: client,
    scopes: ["brand_kit:write"],
    log: () => Promise.resolve(),
    progress: () => Promise.resolve(),
  } as unknown as Parameters<typeof quoteSuggestionHandlers.update_customer_quote>[0];
}

const linkedApprovedQuote = {
  id: QUOTE_ID,
  quote: EDIT_ORIGINAL,
  status: "approved",
  approval_source: "system_verbatim",
  review_id: "r1",
  review_span_start: 0,
  review_span_end: EDIT_ORIGINAL.length - 1,
  verification: { model_sentiment: "positive" },
};

Deno.test("update_customer_quote keeps a linked quote approved when the new text is still verbatim", async () => {
  const { client, updates } = quoteEditClient(linkedApprovedQuote);
  const payload = quotesPayload(await quoteSuggestionHandlers.update_customer_quote(editCtx(client, { quote: "Support was great." })));
  assertEquals(updates[0].status, "approved");
  assertEquals(updates[0].approval_source, "system_verbatim");
  assertEquals(payload.note, undefined);
});

Deno.test("update_customer_quote demotes a linked quote whose new text is a paraphrase", async () => {
  const { client, updates } = quoteEditClient(linkedApprovedQuote);
  const payload = quotesPayload(await quoteSuggestionHandlers.update_customer_quote(editCtx(client, { quote: "Response went from days to hours." })));
  assertEquals(updates[0].status, "proposed");
  assertEquals(updates[0].approval_source, null);
  assertEquals((updates[0].verification as { pending_reasons: string[] }).pending_reasons[0], "edited_after_approval");
  assert(typeof payload.note === "string" && payload.note.includes("proposed"));
});

Deno.test("update_customer_quote demotes an unlinked approved quote: agents do not self-approve", async () => {
  const { client, updates } = quoteEditClient({ ...linkedApprovedQuote, approval_source: null, review_id: null, review_span_start: null, review_span_end: null, verification: null });
  await quoteSuggestionHandlers.update_customer_quote(editCtx(client, { quote: "Best onboarding we have ever had." }));
  assertEquals(updates[0].status, "proposed");
  assertEquals((updates[0].verification as { edited_via: string }).edited_via, "mcp");
});

Deno.test("update_customer_quote leaves approval alone when the text does not change", async () => {
  const { client, updates } = quoteEditClient(linkedApprovedQuote);
  await quoteSuggestionHandlers.update_customer_quote(editCtx(client, { speaker_role: "CTO" }));
  assertEquals(updates[0], { speaker_role: "CTO" });
});

Deno.test("update_customer_quote dry_run previews the demotion without writing", async () => {
  const { client, updates } = quoteEditClient(linkedApprovedQuote);
  const payload = quotesPayload(await quoteSuggestionHandlers.update_customer_quote(editCtx(client, { quote: "Response went from days to hours.", dry_run: true })));
  assertEquals(updates.length, 0);
  assertEquals(payload.after.status, "proposed");
});

// ── manage_knowledge_file honours dry_run ──────────────────────────────────
// All three knowledge actions used to write on dry_run: true, and update with
// `content` overwrote the stored file in place. A preview must touch nothing.
import { knowledgeHandlers } from "./tools/knowledge-handlers.ts";
import { sectionReadHandlers } from "./tools/section-read-handlers.ts";

function knowledgeFakeSupabase(rows: Record<string, Record<string, unknown>>) {
  const writes: string[] = [];
  const query = (table: string) => {
    const q: Record<string, unknown> = {
      select: () => q,
      eq: () => q,
      insert: () => { writes.push(`insert ${table}`); return q; },
      update: () => { writes.push(`update ${table}`); return q; },
      single: () => Promise.resolve({ data: rows[table] ?? null, error: null }),
      maybeSingle: () => Promise.resolve({ data: rows[table] ?? null, error: null }),
    };
    return q;
  };
  const storage = {
    from: () => ({
      upload: () => { writes.push("storage upload"); return Promise.resolve({ error: null }); },
      createSignedUploadUrl: () => { writes.push("storage sign"); return Promise.resolve({ data: { signedUrl: "u", token: "t" }, error: null }); },
      remove: () => Promise.resolve({ error: null }),
    }),
  };
  return { client: { from: query, storage, rpc: () => Promise.resolve({ data: null, error: null }) }, writes };
}

const KF_KIT = "11111111-1111-4111-8111-111111111111";
const KF_FILE = "22222222-2222-4222-8222-222222222222";
function knowledgeCtx(args: Record<string, unknown>) {
  const { client, writes } = knowledgeFakeSupabase({
    brand_kits: { id: KF_KIT },
    user_knowledge_file_uploads: { id: KF_FILE, doc_id: "DOC-1", file_type: "markdown", storage_path: "p.md", title: "Old" },
  });
  const ctx = { args: { brand_kit_id: KF_KIT, dry_run: true, ...args }, userId: "u1", supabaseAdmin: client, scopes: ["knowledge_files:write"], log: () => Promise.resolve(), progress: () => Promise.resolve() };
  return { ctx: ctx as unknown as Parameters<typeof knowledgeHandlers.update_knowledge_file>[0], writes };
}

Deno.test("update_knowledge_file dry_run writes nothing, even with content", async () => {
  const { ctx, writes } = knowledgeCtx({ file_id: KF_FILE, title: "New", content: "# replaced" });
  const result = await knowledgeHandlers.update_knowledge_file(ctx);
  assert(!result.isError, JSON.stringify(result));
  assertEquals(JSON.parse(result.content[0].text).dry_run, true);
  assertEquals(writes, []);
});

Deno.test("upload_knowledge_file dry_run writes nothing", async () => {
  const { ctx, writes } = knowledgeCtx({ title: "T", original_file_name: "t.md", file_type: "markdown", content: "# hi", sensitivity: "internal" });
  const result = await knowledgeHandlers.upload_knowledge_file(ctx);
  assert(!result.isError, JSON.stringify(result));
  const body = JSON.parse(result.content[0].text);
  assertEquals(body.dry_run, true);
  assertEquals(writes, []);
});

Deno.test("create_knowledge_file_upload_url dry_run writes nothing", async () => {
  const { ctx, writes } = knowledgeCtx({ title: "T", original_file_name: "t.pdf", file_type: "pdf", file_size_bytes: 1000 });
  const result = await knowledgeHandlers.create_knowledge_file_upload_url(ctx);
  assert(!result.isError, JSON.stringify(result));
  assertEquals(JSON.parse(result.content[0].text).dry_run, true);
  assertEquals(writes, []);
});

Deno.test("get_brand_kit_core returns the kit basics update_brand_kit writes", async () => {
  const { client } = knowledgeFakeSupabase({
    brand_kits: { name: "Kit", long_summary: "Long", website_url: "https://x.test" },
    brand_kit_core: { mission: "M" },
  });
  const ctx = { args: { brand_kit_id: KF_KIT }, userId: "u1", supabaseAdmin: client, scopes: [], log: () => Promise.resolve(), progress: () => Promise.resolve() };
  const result = await sectionReadHandlers.get_brand_kit_core(ctx as unknown as Parameters<typeof sectionReadHandlers.get_brand_kit_core>[0]);
  assert(!result.isError, JSON.stringify(result));
  const body = JSON.parse(result.content[0].text);
  assertEquals(body.mission, "M");
  assertEquals(body.basics.long_summary, "Long");
});

Deno.test("get_brand_kit_expression returns brand_voice when the kit has no expression row", async () => {
  const { client } = knowledgeFakeSupabase({ brands_unused: {}, brand_kits: { brand_voice: "Plain and direct" } });
  const ctx = { args: { brand_kit_id: KF_KIT }, userId: "u1", supabaseAdmin: client, scopes: [], log: () => Promise.resolve(), progress: () => Promise.resolve() };
  const result = await sectionReadHandlers.get_brand_kit_expression(ctx as unknown as Parameters<typeof sectionReadHandlers.get_brand_kit_expression>[0]);
  assert(!result.isError, JSON.stringify(result));
  assertEquals(JSON.parse(result.content[0].text).brand_voice, "Plain and direct");
});
