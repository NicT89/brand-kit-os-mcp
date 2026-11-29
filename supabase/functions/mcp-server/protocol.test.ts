// Dual-era protocol contract (MCP 2024-11-05 + 2026-07-28), added in 2.19.0.
// Everything under test is pure (protocol.ts, discover.ts, instructions.ts,
// tools-list.ts), and index.ts calls exactly these functions.
import { assert, assertEquals } from "../_shared/asserts.ts";
import { MODERN_PROTOCOL_VERSION, PROTOCOL_VERSION, SERVER_VERSION } from "./constants.ts";
import { buildDiscoverResult, buildInitializeResult, DISCOVER_TTL_MS, SERVER_CAPABILITIES } from "./discover.ts";
import {
  GENERATE_TOOL_RULE,
  REVIEW_QUEUE_RULE,
  SERVER_INSTRUCTIONS,
  WRITE_TOOL_RULE,
} from "./instructions.ts";
import {
  cacheHintFor,
  decodeHeaderValue,
  HEADER_MISMATCH,
  INVALID_PARAMS,
  isModernNotification,
  MAX_LOGGED_ORIGIN_LENGTH,
  META_SERVER_INFO,
  MODERN_METHODS,
  originForLog,
  protocolLogNote,
  RESOURCE_LIST_TTL_MS,
  resolveEra,
  sessionIdForRequest,
  shapeModernResult,
  shouldLogRequest,
  sortByName,
  STATIC_LIST_TTL_MS,
  UNLOGGED_ON_SUCCESS_METHODS,
  UNSUPPORTED_PROTOCOL_VERSION,
} from "./protocol.ts";
import { LISTED_TOOLS } from "./tools-list.ts";
import { legacyTools, prompts, resourceTemplates, tools } from "./tools-catalog.ts";
import { buildNotifyContext } from "./notify.ts";
import { SseWriter } from "./sse-writer.ts";

const SERVER_INFO = { name: "brand-kit-os", version: SERVER_VERSION };

/** A well-formed 2026-07-28 request: envelope in params._meta plus the headers. */
function modern(method: string, extra: Record<string, unknown> = {}, meta: Record<string, unknown> = {}) {
  const params = {
    ...extra,
    _meta: {
      "io.modelcontextprotocol/protocolVersion": MODERN_PROTOCOL_VERSION,
      "io.modelcontextprotocol/clientInfo": { name: "test-client", version: "1.0.0" },
      "io.modelcontextprotocol/clientCapabilities": {},
      ...meta,
    },
  };
  const headers = new Headers({ "MCP-Protocol-Version": MODERN_PROTOCOL_VERSION, "Mcp-Method": method });
  const name = (extra as { name?: string; uri?: string }).name ?? (extra as { uri?: string }).uri;
  if (name !== undefined && (method === "tools/call" || method === "prompts/get" || method === "resources/read")) {
    headers.set("Mcp-Name", name);
  }
  return { params, headers };
}

function rejection(method: string, params: unknown, headers: Headers) {
  const r = resolveEra(method, params, headers);
  assert(r.era === "rejected", `expected a rejection, got ${r.era}`);
  return r.rejection;
}

// ------------------------------------------------------------- discover

Deno.test("discover advertises both eras, newest first, with instructions and a public cache hint", () => {
  const r = buildDiscoverResult(SERVER_INFO);
  assertEquals(r.supportedVersions, ["2026-07-28", "2024-11-05"]);
  assertEquals(r.resultType, "complete");
  assertEquals(r.instructions, SERVER_INSTRUCTIONS);
  assertEquals(r.ttlMs, DISCOVER_TTL_MS);
  assertEquals(r.cacheScope, "public");
  assertEquals(r._meta["io.modelcontextprotocol/serverInfo"], SERVER_INFO);
});

Deno.test("a modern server/discover request is accepted and keeps the full serverInfo", () => {
  const { params, headers } = modern("server/discover");
  const era = resolveEra("server/discover", params, headers);
  assertEquals(era.era, "modern");
  const shaped = shapeModernResult("server/discover", buildDiscoverResult(SERVER_INFO), params);
  // The handler's own serverInfo wins over the compact stamp.
  assertEquals((shaped._meta as Record<string, unknown>)[META_SERVER_INFO], SERVER_INFO);
  assertEquals(shaped.ttlMs, DISCOVER_TTL_MS);
});

// ------------------------------------------------------ legacy unchanged

Deno.test("legacy: initialize is always the legacy handshake, answered with 2024-11-05", () => {
  const plain = { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "c", version: "1" } };
  assertEquals(resolveEra("initialize", plain, new Headers()).era, "legacy");
  // Even an initialize that (oddly) carries the modern envelope selects legacy.
  const { params, headers } = modern("initialize");
  assertEquals(resolveEra("initialize", params, headers).era, "legacy");

  const result = buildInitializeResult(SERVER_INFO);
  assertEquals(result.protocolVersion, PROTOCOL_VERSION);
  assertEquals(result.protocolVersion, "2024-11-05");
  assertEquals(result.capabilities, SERVER_CAPABILITIES);
  assertEquals(result.serverInfo, SERVER_INFO);
  assertEquals(result.instructions, SERVER_INSTRUCTIONS);
  // No modern-only fields leak into the legacy handshake.
  assertEquals(Object.keys(result).sort(), ["capabilities", "instructions", "protocolVersion", "serverInfo"]);
});

Deno.test("legacy: requests without the envelope stay legacy, whatever headers they send", () => {
  const headers = new Headers({ "MCP-Protocol-Version": "2025-06-18", "Mcp-Session-Id": "abc123" });
  for (const method of ["tools/list", "tools/call", "ping", "logging/setLevel", "resources/read"]) {
    assertEquals(resolveEra(method, { name: "x", _meta: { progressToken: 7 } }, headers).era, "legacy");
    assertEquals(resolveEra(method, undefined, new Headers()).era, "legacy");
  }
  // Legacy sessions are untouched: the header is echoed as before.
  assertEquals(sessionIdForRequest("legacy", "abc123"), "abc123");
  assertEquals(sessionIdForRequest("legacy", null), "");
});

Deno.test("legacy: notifications keep the legacy answer; modern ones are recognised", () => {
  assert(!isModernNotification(undefined, new Headers()));
  assert(!isModernNotification({}, new Headers({ "MCP-Protocol-Version": "2025-06-18" })));
  assert(isModernNotification(undefined, new Headers({ "MCP-Protocol-Version": MODERN_PROTOCOL_VERSION })));
  assert(isModernNotification(modern("notifications/cancelled").params, new Headers()));
});

// ------------------------------------------------------ modern, stateless

Deno.test("modern: a request is served statelessly, from its own _meta only", () => {
  const first = modern("tools/list", {}, { "io.modelcontextprotocol/logLevel": "warning" });
  first.headers.set("Mcp-Session-Id", "stale-session-from-a-legacy-client");
  const a = resolveEra("tools/list", first.params, first.headers);
  assert(a.era === "modern");
  assertEquals(a.protocolVersion, "2026-07-28");
  assertEquals(a.logLevel, "warning");
  // No session is used, minted or echoed, even when the header is sent.
  assertEquals(sessionIdForRequest("modern", first.headers.get("Mcp-Session-Id")), "");

  // The next request is judged on its own: nothing carries over from the first.
  const second = modern("tools/list");
  const b = resolveEra("tools/list", second.params, second.headers);
  assert(b.era === "modern");
  assertEquals(b.logLevel, null);
  // Re-resolving the first request gives the same answer (pure function).
  assertEquals(resolveEra("tools/list", first.params, first.headers), a);
});

Deno.test("modern: no logLevel in _meta means no notifications/message; progress needs a token", async () => {
  const chunks: string[] = [];
  const controller = {
    enqueue: (c: Uint8Array) => chunks.push(new TextDecoder().decode(c)),
    close: () => {},
  } as unknown as ReadableStreamDefaultController<Uint8Array>;
  const writer = new SseWriter(controller);
  const ctx = buildNotifyContext({
    writer,
    requestId: "r1",
    progressToken: undefined,
    sessionLogLevel: null,
    progressRequiresToken: true,
  });
  await ctx.log("emergency", "would have been sent under a session level");
  await ctx.progress(1, 1, "done");
  assertEquals(chunks.length, 0);

  const withToken = buildNotifyContext({
    writer,
    requestId: "r2",
    progressToken: "tok",
    sessionLogLevel: "info",
    progressRequiresToken: true,
  });
  await withToken.log("info", "hello");
  await withToken.progress(1, 1);
  assertEquals(chunks.length, 2);
  assert(chunks[1].includes('"progressToken":"tok"'));
});

Deno.test("modern: methods removed in 2026-07-28 are not served on the modern path", () => {
  for (const removed of ["ping", "logging/setLevel", "initialize", "resources/subscribe", "resources/unsubscribe"]) {
    assert(!MODERN_METHODS.has(removed), `${removed} must 404 on the modern path`);
  }
  for (const kept of ["server/discover", "tools/list", "tools/call", "resources/list", "resources/templates/list", "resources/read", "prompts/list", "prompts/get"]) {
    assert(MODERN_METHODS.has(kept), kept);
  }
});

// --------------------------------------------------- modern validation

Deno.test("modern: an ABSENT standard header is accepted (body is the authority) and reported", () => {
  // Deliberate deviation from the spec's MUST, see protocol.ts: a client that
  // omits a header must not lose every call.
  const { params, headers } = modern("tools/call", { name: "get_brand_kit", arguments: {} });
  const full = resolveEra("tools/call", params, headers);
  assert(full.era === "modern");
  assertEquals(full.missingHeaders, []);

  for (const drop of ["MCP-Protocol-Version", "Mcp-Method", "Mcp-Name"]) {
    const h = new Headers(headers);
    h.delete(drop);
    const r = resolveEra("tools/call", params, h);
    assert(r.era === "modern", `dropping ${drop} must not reject`);
    assertEquals(r.missingHeaders, [drop]);
  }

  const none = resolveEra("tools/call", params, new Headers());
  assert(none.era === "modern");
  assertEquals(none.missingHeaders, ["MCP-Protocol-Version", "Mcp-Method", "Mcp-Name"]);

  // Methods without a name source never report Mcp-Name as missing.
  const list = modern("tools/list");
  const l = resolveEra("tools/list", list.params, new Headers());
  assert(l.era === "modern");
  assertEquals(l.missingHeaders, ["MCP-Protocol-Version", "Mcp-Method"]);
});

Deno.test("modern: a PRESENT header that disagrees with the body is still rejected (-32020, 400)", () => {
  const { params, headers } = modern("tools/call", { name: "get_brand_kit", arguments: {} });

  const wrongMethod = new Headers(headers);
  wrongMethod.set("Mcp-Method", "tools/list");
  const rm = rejection("tools/call", params, wrongMethod);
  assertEquals([rm.status, rm.error.code], [400, HEADER_MISMATCH]);

  const wrongName = new Headers(headers);
  wrongName.set("Mcp-Name", "delete_brand_kit_product");
  assertEquals(rejection("tools/call", params, wrongName).error.code, HEADER_MISMATCH);

  const wrongVersion = new Headers(headers);
  wrongVersion.set("MCP-Protocol-Version", "2025-11-25");
  assertEquals(rejection("tools/call", params, wrongVersion).error.code, HEADER_MISMATCH);
});

Deno.test("modern: Mcp-Name accepts the base64 sentinel form and header names are case-insensitive", () => {
  const uri = "brandkit://9d16945f-2bb4-4186-8dde-64afc707db39/core";
  const { params } = modern("resources/read", { uri });
  const headers = new Headers({
    "mcp-protocol-version": MODERN_PROTOCOL_VERSION,
    "MCP-METHOD": "resources/read",
    "mcp-name": `=?base64?${btoa(uri)}?=`,
  });
  assertEquals(resolveEra("resources/read", params, headers).era, "modern");
  assertEquals(decodeHeaderValue("=?base64?SGVsbG8sIOS4lueVjA==?="), "Hello, 世界");
  assertEquals(decodeHeaderValue("=?base64?!!!?="), "=?base64?!!!?="); // not a sentinel: compared as-is
  assertEquals(decodeHeaderValue("=?base64?/w==?="), null); // invalid UTF-8
});

Deno.test("modern: an unsupported version is refused with -32022 listing what is supported", () => {
  const { params, headers } = modern("tools/list");
  (params._meta as Record<string, unknown>)["io.modelcontextprotocol/protocolVersion"] = "2099-01-01";
  headers.set("MCP-Protocol-Version", "2099-01-01");
  const r = rejection("tools/list", params, headers);
  assertEquals(r.status, 400);
  assertEquals(r.error.code, UNSUPPORTED_PROTOCOL_VERSION);
  assertEquals(r.error.data, { supported: ["2026-07-28", "2024-11-05"], requested: "2099-01-01" });
});

Deno.test("modern: a malformed envelope is invalid params (-32602, 400)", () => {
  const noCaps = modern("tools/list");
  delete (noCaps.params._meta as Record<string, unknown>)["io.modelcontextprotocol/clientCapabilities"];
  const r1 = rejection("tools/list", noCaps.params, noCaps.headers);
  assertEquals([r1.status, r1.error.code], [400, INVALID_PARAMS]);

  const badLevel = modern("tools/list", {}, { "io.modelcontextprotocol/logLevel": "loud" });
  assertEquals(rejection("tools/list", badLevel.params, badLevel.headers).error.code, INVALID_PARAMS);

  const badInfo = modern("tools/list", {}, { "io.modelcontextprotocol/clientInfo": "me" });
  assertEquals(rejection("tools/list", badInfo.params, badInfo.headers).error.code, INVALID_PARAMS);

  const badVersion = modern("tools/list", {}, { "io.modelcontextprotocol/protocolVersion": 20260728 });
  assertEquals(rejection("tools/list", badVersion.params, badVersion.headers).error.code, INVALID_PARAMS);

  // clientInfo is a SHOULD, not a MUST: its absence is served.
  const noInfo = modern("tools/list");
  delete (noInfo.params._meta as Record<string, unknown>)["io.modelcontextprotocol/clientInfo"];
  assertEquals(resolveEra("tools/list", noInfo.params, noInfo.headers).era, "modern");
});

// ------------------------------------------------ tools/list ordering

Deno.test("tools/list is sorted by name and complete", () => {
  const names = LISTED_TOOLS.map((t) => t.name);
  assertEquals(names, [...names].sort());
  assertEquals(new Set(names).size, names.length);
  assertEquals(names.length, tools.length);
  assertEquals(new Set(names), new Set(tools.map((t: { name: string }) => t.name)));
});

Deno.test("tools/list is byte-stable across calls and independent of catalog order", () => {
  const { params } = modern("tools/list");
  const once = JSON.stringify(shapeModernResult("tools/list", { tools: LISTED_TOOLS }, params));
  const twice = JSON.stringify(shapeModernResult("tools/list", { tools: LISTED_TOOLS }, params));
  assertEquals(once, twice);
  const fromReversedCatalog = sortByName([...tools].reverse());
  assertEquals(JSON.stringify({ tools: fromReversedCatalog }), JSON.stringify({ tools: LISTED_TOOLS }));
  // Legacy clients get the same order (and so the same bytes) for the list itself.
  assertEquals(JSON.stringify({ tools: LISTED_TOOLS }), JSON.stringify({ tools: sortByName(tools) }));
});

// ------------------------------------------------------- instructions

Deno.test("instructions carry each rule that was repeated in tool descriptions, once", () => {
  assert(SERVER_INSTRUCTIONS.length > 0 && SERVER_INSTRUCTIONS.length < 2048, `length ${SERVER_INSTRUCTIONS.length}`);
  assert(SERVER_INSTRUCTIONS.includes("get_agent_briefing"));
  for (const rule of [WRITE_TOOL_RULE, GENERATE_TOOL_RULE, REVIEW_QUEUE_RULE]) {
    assert(SERVER_INSTRUCTIONS.includes(rule), rule);
    const stillRepeated = tools.filter((t: { description: string }) => t.description.includes(rule));
    assertEquals(stillRepeated.map((t: { name: string }) => t.name), [], `moved rule is still in descriptions: ${rule}`);
  }
  // 3.0: the instructions key the write rule on read-only vs not, not on a
  // description marker. The 2.x handlers behind the routers keep theirs.
  const legacyMarked = legacyTools.filter((t: { description: string }) => t.description.startsWith("[WRITE TOOL]"));
  assert(legacyMarked.length >= 54, `only ${legacyMarked.length} 2.x write tools are marked`);
  assert(SERVER_INSTRUCTIONS.includes("not read-only"));
  assert(!SERVER_INSTRUCTIONS.includes("\u2014"), "no em dashes in instructions");
});

Deno.test("instructions are the same in the legacy handshake and in discover", () => {
  assertEquals(buildInitializeResult(SERVER_INFO).instructions, buildDiscoverResult(SERVER_INFO).instructions);
});

// --------------------------------------------- modern result shape + cache

Deno.test("modern list results carry ttlMs and cacheScope; tools/call does not", () => {
  const { params } = modern("tools/list");
  const tl = shapeModernResult("tools/list", { tools: LISTED_TOOLS }, params);
  assertEquals([tl.resultType, tl.ttlMs, tl.cacheScope], ["complete", STATIC_LIST_TTL_MS, "public"]);

  const pl = shapeModernResult("prompts/list", { prompts }, params);
  assertEquals([pl.ttlMs, pl.cacheScope], [STATIC_LIST_TTL_MS, "public"]);

  const rt = shapeModernResult("resources/templates/list", { resourceTemplates }, params);
  assertEquals([rt.ttlMs, rt.cacheScope], [STATIC_LIST_TTL_MS, "public"]);

  const rl = shapeModernResult("resources/list", { resources: [] }, params);
  assertEquals([rl.ttlMs, rl.cacheScope], [RESOURCE_LIST_TTL_MS, "private"]);

  assertEquals(cacheHintFor("resources/read", { uri: "brandkit://abc" }), { ttlMs: 0, cacheScope: "private" });
  assertEquals(cacheHintFor("resources/read", { uri: "library://fonts" }), { ttlMs: STATIC_LIST_TTL_MS, cacheScope: "public" });

  const call = shapeModernResult("tools/call", { content: [{ type: "text", text: "ok" }], _meta: { request_id: "r" } }, params);
  assertEquals(call.resultType, "complete");
  assertEquals(call.ttlMs, undefined);
  assertEquals(call.cacheScope, undefined);
  // The handler's own _meta survives next to the server identity.
  const meta = call._meta as Record<string, unknown>;
  assertEquals(meta.request_id, "r");
  assertEquals((meta[META_SERVER_INFO] as { version: string }).version, SERVER_VERSION);

  for (const ttl of [tl.ttlMs, pl.ttlMs, rt.ttlMs, rl.ttlMs]) assert(typeof ttl === "number" && ttl >= 0);
});

// ------------------------------------------------------------- Origin (log-only)

Deno.test("Origin: a request from an unknown Origin is still served, in both eras", () => {
  const unknown = "https://unknown-client.example";
  const { params, headers } = modern("tools/list");
  headers.set("Origin", unknown);
  assertEquals(resolveEra("tools/list", params, headers).era, "modern");
  const legacyHeaders = new Headers({ Origin: unknown });
  assertEquals(resolveEra("initialize", { protocolVersion: "2024-11-05" }, legacyHeaders).era, "legacy");
  assertEquals(resolveEra("tools/list", {}, legacyHeaders).era, "legacy");
});

Deno.test("Origin: the value is recorded on the request log note, alone or beside missing headers", () => {
  const headers = new Headers({ Origin: "https://unknown-client.example" });
  const origin = originForLog(headers);
  assertEquals(origin, "https://unknown-client.example");
  assertEquals(protocolLogNote([], origin), { origin: "https://unknown-client.example" });
  assertEquals(protocolLogNote(["Mcp-Method"], origin), {
    protocol_warning: "missing_headers",
    missing_headers: ["Mcp-Method"],
    origin: "https://unknown-client.example",
  });
  // Unchanged when there is no Origin: the 2.19 missing-headers note, or nothing.
  assertEquals(protocolLogNote(["Mcp-Method"], null), { protocol_warning: "missing_headers", missing_headers: ["Mcp-Method"] });
  assertEquals(protocolLogNote([], null), null);
});

Deno.test("Origin: absent, blank and oversized values", () => {
  assertEquals(originForLog(new Headers()), null);
  assertEquals(originForLog(new Headers({ Origin: "   " })), null);
  assertEquals(originForLog(new Headers({ Origin: "null" })), "null");
  const long = "https://" + "a".repeat(400) + ".example";
  assertEquals(originForLog(new Headers({ Origin: long }))?.length, MAX_LOGGED_ORIGIN_LENGTH);
});

Deno.test("Origin: index.ts logs it through protocolLogNote and never refuses a request on it", async () => {
  const src = await Deno.readTextFile(new URL("./index.ts", import.meta.url));
  assert(src.includes("originForLog(req.headers)"), "index.ts must read Origin through originForLog");
  assert(src.includes("protocolLogNote(missingHeaders, requestOrigin)"), "index.ts must log Origin on the request row");
  const reads = src.match(/headers\.get\(\s*['"]origin['"]\s*\)/gi) ?? [];
  assertEquals(reads.length, 0, "Origin is read only via originForLog, so no code path can branch on it");
  const uses = src.split("requestOrigin").length - 1;
  assertEquals(uses, 4, "requestOrigin is declared once and used only for logging");
});

Deno.test("request log: successful connection housekeeping is not logged", () => {
  for (const method of ["initialize", "ping", "server/discover", "tools/list", "prompts/list", "resources/list", "resources/templates/list", "notifications/initialized", "notifications/cancelled"]) {
    assertEquals(shouldLogRequest(method, "success"), false, method);
  }
});

Deno.test("request log: work, failures and unknown methods are still logged", () => {
  for (const method of ["tools/call", "resources/read", "prompts/get", "logging/setLevel", "unknown"]) {
    assertEquals(shouldLogRequest(method, "success"), true, method);
  }
  for (const status of ["error", "rate_limited"]) {
    assertEquals(shouldLogRequest("tools/list", status), true, status);
    assertEquals(shouldLogRequest("notifications/initialized", status), true, status);
  }
  assertEquals(shouldLogRequest(undefined, "success"), true);
});

Deno.test("request log: every unlogged method is one the server answers", () => {
  // A typo here would silently keep logging the method it meant to skip.
  for (const method of UNLOGGED_ON_SUCCESS_METHODS) {
    assert(method === "initialize" || method === "ping" || MODERN_METHODS.has(method), method);
  }
});

