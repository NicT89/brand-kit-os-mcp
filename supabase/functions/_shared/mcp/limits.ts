// MCP request-limit settings, shared by mcp-server and public-api. They live in
// _shared because Lovable bundles each edge function from its own folder plus
// _shared only; a public-api import reaching into ../mcp-server/ fails to build.

export const RATE_LIMIT_WINDOW_MS = 60 * 1000;
// Account-wide ceiling across ALL of a user's API keys and OAuth tokens, enforced
// in authorize_mcp_request. Each credential also has its own, smaller bucket by
// plan (credential-limits.ts); this one only protects the database.
export const RATE_LIMIT_MAX_REQUESTS = 600;

/** Throttle `api_keys.last_used_at` writes — only update if older than this. */
export const LAST_USED_THROTTLE_MS = 5 * 60 * 1000;
