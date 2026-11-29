/**
 * Dual-era protocol handling: MCP 2024-11-05 (legacy, `initialize` handshake)
 * and MCP 2026-07-28 (modern, stateless) on the same endpoint.
 *
 * The spec allows this explicitly: "A dual-era server MAY serve both eras
 * concurrently on the same endpoint", and it "selects its behavior from how the
 * client opens": "A request carrying modern per-request `_meta` is served
 * statelessly according to this revision" while "An `initialize` request
 * selects legacy semantics".
 * https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning
 *
 * Everything here is pure (no database, no Deno.serve), so the contract tests
 * exercise exactly what index.ts runs.
 *
 * A legacy request takes no path through this module except `resolveEra`
 * returning `{ era: "legacy" }`; index.ts then behaves as it did before 2.19.0.
 */
import { MODERN_PROTOCOL_VERSION, SERVER_VERSION, SUPPORTED_PROTOCOL_VERSIONS } from "./constants.ts";
import { isLogLevel, type LogLevel } from "./notify.ts";

export const META_PROTOCOL_VERSION = "io.modelcontextprotocol/protocolVersion";
export const META_CLIENT_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";
export const META_CLIENT_INFO = "io.modelcontextprotocol/clientInfo";
export const META_LOG_LEVEL = "io.modelcontextprotocol/logLevel";
export const META_SERVER_INFO = "io.modelcontextprotocol/serverInfo";

/** https://modelcontextprotocol.io/specification/2026-07-28/basic/index#error-codes */
export const HEADER_MISMATCH = -32020;
export const UNSUPPORTED_PROTOCOL_VERSION = -32022;
export const INVALID_PARAMS = -32602;
export const METHOD_NOT_FOUND = -32601;

/**
 * 403 "subscription required" code for modern-era requests. The legacy answer
 * uses -32002, which 2026-07-28 says implementations "MUST NOT emit" (it was
 * the old resource-not-found code). New application codes "SHOULD be allocated
 * outside the JSON-RPC reserved range (-32768 to -32000)".
 */
export const SUBSCRIPTION_REQUIRED_MODERN = -31002;

/**
 * Methods the modern era defines and we implement. Anything else on a modern
 * request is `404` + `-32601`, per the Streamable HTTP binding. This is how
 * `ping`, `logging/setLevel` and `resources/subscribe` (all removed in
 * 2026-07-28) are refused on the modern path while legacy clients keep them.
 */
export const MODERN_METHODS: ReadonlySet<string> = new Set([
  "server/discover",
  "tools/list",
  "tools/call",
  "resources/list",
  "resources/templates/list",
  "resources/read",
  "prompts/list",
  "prompts/get",
]);

/**
 * Connection housekeeping: what a client sends to connect, reconnect and list
 * what the server offers, not work on a brand kit. A successful one is not
 * written to `mcp_request_logs`. Measured 2026-11-04: these were ~75% of all
 * log rows (server/discover alone 47%), mostly one OAuth client reconnecting
 * every five minutes, and they filled the "Account-level (no brand kit)" usage
 * bucket. Failures on these methods are still logged.
 */
export const UNLOGGED_ON_SUCCESS_METHODS: ReadonlySet<string> = new Set([
  "initialize",
  "ping",
  "server/discover",
  "tools/list",
  "prompts/list",
  "resources/list",
  "resources/templates/list",
]);

/** True when a request's terminal log row should be written. */
export function shouldLogRequest(method: unknown, status: string): boolean {
  if (status !== "success" || typeof method !== "string") return true;
  if (method.startsWith("notifications/")) return false;
  return !UNLOGGED_ON_SUCCESS_METHODS.has(method);
}

export interface ProtocolRejection {
  status: number;
  error: { code: number; message: string; data?: unknown };
}

export type EraResolution =
  | { era: "legacy" }
  | {
    era: "modern";
    protocolVersion: string;
    /** Per-request log level. null = the client did not opt in, so no notifications/message. */
    logLevel: LogLevel | null;
    /**
     * Standard headers the spec requires but this request did not send. Not
     * fatal (see resolveEra); index.ts logs them so we can see whether real
     * clients send them.
     */
    missingHeaders: string[];
  }
  | { era: "rejected"; rejection: ProtocolRejection };

function metaOf(params: unknown): Record<string, unknown> | null {
  if (!params || typeof params !== "object") return null;
  const meta = (params as { _meta?: unknown })._meta;
  return meta && typeof meta === "object" && !Array.isArray(meta) ? meta as Record<string, unknown> : null;
}

/** True when the request carries the modern per-request envelope claim. */
export function hasModernEnvelope(params: unknown): boolean {
  const meta = metaOf(params);
  return meta !== null && META_PROTOCOL_VERSION in meta;
}

/**
 * A notification POST from a modern client. It gets `202 Accepted` with no
 * body; header requirements for notification POSTs "are not defined by this
 * revision", so the header or the envelope alone is enough to recognise one.
 */
export function isModernNotification(params: unknown, headers: Headers): boolean {
  return hasModernEnvelope(params) || headers.get("MCP-Protocol-Version") === MODERN_PROTOCOL_VERSION;
}

const BASE64_SENTINEL = /^=\?base64\?([A-Za-z0-9+/=]*)\?=$/;

/**
 * Decode an `Mcp-Name` value: plain ASCII as-is, or the `=?base64?...?=`
 * sentinel form. Returns null for a malformed sentinel.
 * https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http#value-encoding
 */
export function decodeHeaderValue(value: string): string | null {
  const m = value.match(BASE64_SENTINEL);
  if (!m) return value;
  try {
    const bytes = Uint8Array.from(atob(m[1]), (c) => c.charCodeAt(0));
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** The body value `Mcp-Name` mirrors for this method, or undefined if none. */
function nameSourceFor(method: string, params: unknown): string | undefined {
  const p = (params && typeof params === "object" ? params : {}) as { name?: unknown; uri?: unknown };
  if (method === "tools/call" || method === "prompts/get") return typeof p.name === "string" ? p.name : undefined;
  if (method === "resources/read") return typeof p.uri === "string" ? p.uri : undefined;
  return undefined;
}

function reject(status: number, code: number, message: string, data?: unknown): EraResolution {
  return { era: "rejected", rejection: { status, error: data === undefined ? { code, message } : { code, message, data } } };
}

/**
 * Pick the era for one request and validate a modern one. Pure: the answer
 * depends only on this request's method, params and headers, never on an
 * earlier request (2026-07-28 "Servers MUST NOT rely on prior requests").
 *
 * Order of checks for a modern request:
 *  1. the envelope's protocolVersion is a string        else -32602 / 400
 *  2. MCP-Protocol-Version, Mcp-Method, Mcp-Name headers
 *     match the body when present                        else -32020 / 400
 *     (an ABSENT header is accepted and reported in missingHeaders)
 *  3. the version is one we implement                    else -32022 / 400
 *  4. clientCapabilities present; clientInfo and
 *     logLevel well-formed when present                  else -32602 / 400
 */
export function resolveEra(method: string, params: unknown, headers: Headers): EraResolution {
  if (method === "initialize" || !hasModernEnvelope(params)) return { era: "legacy" };
  const meta = metaOf(params)!;

  const version = meta[META_PROTOCOL_VERSION];
  if (typeof version !== "string" || version.length === 0) {
    return reject(400, INVALID_PARAMS, `Invalid params: _meta["${META_PROTOCOL_VERSION}"] must be a non-empty string.`);
  }

  // DELIBERATE DEVIATION FROM THE SPEC: the spec says a missing standard header
  // is a validation failure (400, -32020). We accept it and treat the body as
  // the authority, because this connector is production and a dual-era client
  // does not fall back on a recognised modern error: if Claude's client omitted
  // one header, every call would break. A header that is present but disagrees
  // with the body is still refused, which keeps the protection the rule exists
  // for (an intermediary routing on a header the server would not execute).
  // Absences are logged (missingHeaders) so the decision can be revisited.
  const missingHeaders: string[] = [];
  const headerVersion = headers.get("MCP-Protocol-Version");
  if (headerVersion === null) {
    missingHeaders.push("MCP-Protocol-Version");
  } else if (headerVersion !== version) {
    return reject(400, HEADER_MISMATCH, `Header mismatch: MCP-Protocol-Version header value '${headerVersion}' does not match body value '${version}'.`);
  }
  const headerMethod = headers.get("Mcp-Method");
  if (headerMethod === null) {
    missingHeaders.push("Mcp-Method");
  } else if (headerMethod !== method) {
    return reject(400, HEADER_MISMATCH, `Header mismatch: Mcp-Method header value '${headerMethod}' does not match body value '${method}'.`);
  }
  const expectedName = nameSourceFor(method, params);
  if (expectedName !== undefined) {
    const rawName = headers.get("Mcp-Name");
    if (rawName === null) {
      missingHeaders.push("Mcp-Name");
    } else if (decodeHeaderValue(rawName) !== expectedName) {
      return reject(400, HEADER_MISMATCH, `Header mismatch: Mcp-Name header value '${rawName}' does not match body value '${expectedName}'.`);
    }
  }

  if (version !== MODERN_PROTOCOL_VERSION) {
    return reject(400, UNSUPPORTED_PROTOCOL_VERSION, "Unsupported protocol version", {
      supported: SUPPORTED_PROTOCOL_VERSIONS,
      requested: version,
    });
  }

  const caps = meta[META_CLIENT_CAPABILITIES];
  if (!caps || typeof caps !== "object" || Array.isArray(caps)) {
    return reject(400, INVALID_PARAMS, `Invalid params: _meta["${META_CLIENT_CAPABILITIES}"] is required on every request.`);
  }
  const clientInfo = meta[META_CLIENT_INFO];
  if (clientInfo !== undefined && (!clientInfo || typeof clientInfo !== "object" || Array.isArray(clientInfo))) {
    return reject(400, INVALID_PARAMS, `Invalid params: _meta["${META_CLIENT_INFO}"] must be an object.`);
  }
  const logLevel = meta[META_LOG_LEVEL];
  if (logLevel !== undefined && !isLogLevel(logLevel)) {
    return reject(400, INVALID_PARAMS, `Invalid params: _meta["${META_LOG_LEVEL}"] must be a log level (debug through emergency).`);
  }

  return { era: "modern", protocolVersion: version, logLevel: logLevel === undefined ? null : logLevel, missingHeaders };
}

/**
 * The session id this request runs under. Modern requests have none: the
 * transport removed sessions, so an `Mcp-Session-Id` header is ignored and
 * never echoed or minted ("ignore it, and do not mint or echo session IDs").
 */
export function sessionIdForRequest(era: "legacy" | "modern", sessionHeader: string | null): string {
  return era === "modern" ? "" : (sessionHeader || "");
}

// ------------------------------------------------------------------ Origin

/** Longest Origin value recorded; a real origin is far shorter. */
export const MAX_LOGGED_ORIGIN_LENGTH = 256;

/**
 * Origin is recorded, never enforced (decided 2026-10-23, D-20261021-05).
 * Streamable HTTP says servers MUST validate `Origin`, but this endpoint has
 * always served wildcard CORS behind bearer auth and some browser connectors
 * call it directly, so an allowlist written blind could cut off a real client.
 * Every request that sends `Origin` therefore proceeds, and its value lands on
 * the request's `mcp_request_logs` row so the allowlist can be decided from
 * what real clients send. Returns null when there is no usable header.
 */
export function originForLog(headers: Headers): string | null {
  const raw = headers.get("Origin");
  if (raw === null) return null;
  const value = raw.trim();
  if (!value) return null;
  return value.length > MAX_LOGGED_ORIGIN_LENGTH ? value.slice(0, MAX_LOGGED_ORIGIN_LENGTH) : value;
}

/**
 * The protocol note a request log row carries in `after_state` when no write
 * audit has claimed that column: missing standard headers (lenient header
 * rule, resolveEra) and the request's Origin. Null when there is nothing to
 * record. No migration: it reuses the existing jsonb column.
 */
export function protocolLogNote(missingHeaders: readonly string[], origin: string | null): Record<string, unknown> | null {
  const note: Record<string, unknown> = {};
  if (missingHeaders.length > 0) {
    note.protocol_warning = "missing_headers";
    note.missing_headers = [...missingHeaders];
  }
  if (origin !== null) note.origin = origin;
  return Object.keys(note).length > 0 ? note : null;
}

// ------------------------------------------------------------------ caching

/** How long a list that only changes on deploy stays fresh: one hour. */
export const STATIC_LIST_TTL_MS = 60 * 60 * 1000;

/** The user's own kits can be created in the app at any time. */
export const RESOURCE_LIST_TTL_MS = 60 * 1000;

export interface CacheHint {
  ttlMs: number;
  cacheScope: "public" | "private";
}

/**
 * `ttlMs` + `cacheScope`, which 2026-07-28 makes REQUIRED on complete results
 * of these methods ("Servers MUST include caching hints").
 * https://modelcontextprotocol.io/specification/2026-07-28/server/utilities/caching
 *
 * - tools/list, prompts/list, resources/templates/list: identical for every
 *   user (tier gating happens at call time), change only on deploy: public.
 * - resources/list: the caller's own kits: private, short.
 * - resources/read: a brand kit is the caller's data and an agent often reads
 *   it right after writing it: private, 0 (always stale). The shared libraries
 *   (fonts, persona vocabulary) are the same for everyone: public.
 * - server/discover already carries its own hint (discover.ts).
 */
export function cacheHintFor(method: string, params: unknown): CacheHint | null {
  switch (method) {
    case "tools/list":
    case "prompts/list":
    case "resources/templates/list":
      return { ttlMs: STATIC_LIST_TTL_MS, cacheScope: "public" };
    case "resources/list":
      return { ttlMs: RESOURCE_LIST_TTL_MS, cacheScope: "private" };
    case "resources/read": {
      const uri = (params as { uri?: unknown } | null)?.uri;
      if (typeof uri === "string" && uri.startsWith("library://")) {
        return { ttlMs: STATIC_LIST_TTL_MS, cacheScope: "public" };
      }
      return { ttlMs: 0, cacheScope: "private" };
    }
    default:
      return null;
  }
}

// --------------------------------------------------------- result shaping

/** Compact identity stamped on every modern result (the full one is in discover). */
export const SERVER_INFO_STAMP = { name: "brand-kit-os", title: "Brand Kit OS", version: SERVER_VERSION };

/**
 * Turn a successful dispatch result into a 2026-07-28 result:
 * - `resultType: "complete"` ("The `result` MUST include a `resultType` field")
 * - `_meta["io.modelcontextprotocol/serverInfo"]` (servers SHOULD identify
 *   themselves in each result's `_meta`); a value the handler set wins
 * - `ttlMs` + `cacheScope` on cacheable methods, unless already present
 *
 * Never called for JSON-RPC errors, which carry no resultType.
 */
export function shapeModernResult(method: string, result: unknown, params: unknown): Record<string, unknown> {
  const base = (result && typeof result === "object" ? result : {}) as Record<string, unknown>;
  const existingMeta = base._meta && typeof base._meta === "object" ? base._meta as Record<string, unknown> : {};
  const shaped: Record<string, unknown> = {
    resultType: "complete",
    ...base,
    _meta: { [META_SERVER_INFO]: SERVER_INFO_STAMP, ...existingMeta },
  };
  const hint = cacheHintFor(method, params);
  if (hint) {
    if (shaped.ttlMs === undefined) shaped.ttlMs = hint.ttlMs;
    if (shaped.cacheScope === undefined) shaped.cacheScope = hint.cacheScope;
  }
  return shaped;
}

// --------------------------------------------------------- deterministic order

/**
 * Sort by `name`, comparing UTF-16 code units (not localeCompare, whose order
 * depends on the runtime's ICU data). 2026-07-28: "Servers SHOULD return tools
 * from `tools/list` in a deterministic order to enable client-side caching and
 * improve LLM prompt cache hit rates." Name order also stays stable when the
 * catalog file is rearranged.
 */
export function sortByName<T extends { name: string }>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}
