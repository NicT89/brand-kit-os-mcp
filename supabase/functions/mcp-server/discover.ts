import { PROTOCOL_VERSION, SUPPORTED_PROTOCOL_VERSIONS } from "./constants.ts";
import { SERVER_INSTRUCTIONS } from "./instructions.ts";

/**
 * What this server can do. `initialize` and `server/discover` both return it,
 * so the two answers cannot drift apart.
 */
export const SERVER_CAPABILITIES = {
  tools: {},
  resources: { subscribe: false, listChanged: false },
  prompts: {},
  logging: {},
};

/**
 * How long a client may reuse a `server/discover` answer. One hour: the answer
 * only changes when we deploy, and a deploy a client sees an hour late costs
 * nothing, because a version it no longer may use is refused with -32022 and
 * the list of what is supported.
 */
export const DISCOVER_TTL_MS = 60 * 60 * 1000;

/**
 * The legacy `initialize` result. Always 2024-11-05, whatever the client asked
 * for, as before 2.19.0; `instructions` is an optional field of the 2024-11-05
 * InitializeResult, so legacy clients get the same guidance as modern ones.
 * No resultType, no cache hints: those belong to the modern era only.
 */
export function buildInitializeResult(serverInfo: Record<string, unknown>) {
  return {
    protocolVersion: PROTOCOL_VERSION,
    capabilities: SERVER_CAPABILITIES,
    serverInfo,
    instructions: SERVER_INSTRUCTIONS,
  };
}

/**
 * `server/discover` (MCP 2026-07-28, SEP-2575): "Servers MUST implement it."
 * https://modelcontextprotocol.io/specification/2026-07-28/server/discover
 *
 * WHY THIS EXISTS
 *
 * Claude's client sends `server/discover` before every connection. Until
 * 2.18.0 we answered `-32601 Method not found`; 2.18.0 to 2.18.4 answered
 * advertising only 2024-11-05, so the client fell back to the `initialize`
 * handshake. Since 2.19.0 the server is dual-era (protocol.ts), so
 * `supportedVersions` lists both 2026-07-28 and 2024-11-05, newest first, and
 * a modern client stays modern: no handshake, cacheable lists.
 *
 * Keep it honest: a version listed here must be implemented end to end.
 * Advertising one we do not speak makes the client skip `initialize` and then
 * fail on the first real call.
 *
 * `ttlMs` + `cacheScope: "public"` let a client cache the answer: it is the
 * same for every user, since capabilities do not vary by plan (tier gating
 * happens at tool-call time). The instructions are the same for everyone too.
 */
export function buildDiscoverResult(serverInfo: Record<string, unknown>) {
  return {
    resultType: "complete",
    supportedVersions: SUPPORTED_PROTOCOL_VERSIONS,
    capabilities: SERVER_CAPABILITIES,
    instructions: SERVER_INSTRUCTIONS,
    _meta: { "io.modelcontextprotocol/serverInfo": serverInfo },
    ttlMs: DISCOVER_TTL_MS,
    cacheScope: "public",
  };
}
