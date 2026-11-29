// Audit-trail recording for MCP write tools.
//
// `mcp_request_logs` already carries the observability fields (who, when,
// which tool, scopes, error, timing). This helper layers semantic audit
// fields on top: which operation, which row, before/after snapshots, and a
// precomputed column-name diff.
//
// Migration: supabase/migrations/20260608000000_mcp_request_logs_audit_columns.sql
// All writes here are best-effort and wrapped in try/catch — audit failure
// must never fail the user-facing tool call.

export type AuditOperation =
  | "upsert"
  | "update"
  | "create"
  | "archive"
  | "delete"
  | "restore"
  | "generate"
  | "read";

export interface AuditFields {
  operation: AuditOperation;
  resource_type: string;
  resource_id?: string | null;
  before_state?: unknown;
  after_state?: unknown;
  was_dry_run: boolean;
}

const SNAPSHOT_MAX_BYTES = 8 * 1024;
const PREVIEW_CHARS = 500;

/**
 * Keep a single before/after snapshot under SNAPSHOT_MAX_BYTES so the audit
 * log can fit 30 days of writes without the table ballooning. Truncated
 * snapshots keep the original size + a short preview so a human can still
 * tell what the value was.
 */
export function truncateSnapshot(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  let json: string;
  try {
    json = JSON.stringify(value);
  } catch {
    return { _truncated: true, _reason: "not_serializable" };
  }
  if (json.length <= SNAPSHOT_MAX_BYTES) return value;
  return {
    _truncated: true,
    _original_size: json.length,
    _preview: json.slice(0, PREVIEW_CHARS),
  };
}

/**
 * Top-level column-name diff. Operates on the row as a flat record (the
 * dominant shape for brand_kit_* tables). Nested-object diffing isn't
 * computed here — `before_state` and `after_state` are kept verbatim for
 * deeper review.
 */
export function computeDiff(
  before: unknown,
  after: unknown,
): { added: string[]; removed: string[]; changed: string[] } {
  const a = before && typeof before === "object" && !Array.isArray(before)
    ? (before as Record<string, unknown>)
    : {};
  const b = after && typeof after === "object" && !Array.isArray(after)
    ? (after as Record<string, unknown>)
    : {};

  const beforeKeys = new Set(Object.keys(a));
  const afterKeys = new Set(Object.keys(b));
  const added: string[] = [];
  const removed: string[] = [];
  const changed: string[] = [];

  for (const k of afterKeys) {
    if (!beforeKeys.has(k)) {
      added.push(k);
    } else if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) {
      changed.push(k);
    }
  }
  for (const k of beforeKeys) {
    if (!afterKeys.has(k)) removed.push(k);
  }
  return { added, removed, changed };
}

/** The audit columns as they are stored on `mcp_request_logs`. */
export interface AuditColumns {
  operation: AuditOperation;
  resource_type: string;
  resource_id: string | null;
  before_state: unknown;
  after_state: unknown;
  state_diff: unknown;
  was_dry_run: boolean;
}

/**
 * Audit columns waiting to be written, keyed by request id.
 *
 * The request log row is inserted once, AFTER the tool handler returns, so an
 * UPDATE issued from inside the handler matched nothing and every write lost
 * its operation/diff — which is why `get_write_history` came back empty
 * despite hundreds of logged requests. Handlers now park their audit columns
 * here and the terminal insert carries them, with the UPDATE kept only as a
 * fallback for the (rare) call that arrives after the insert.
 */
const pendingAudit = new Map<string, AuditColumns>();
const insertedRequests = new Set<string>();

function buildColumns(fields: AuditFields): AuditColumns {
  const hasBoth = fields.before_state != null && fields.after_state != null;
  return {
    operation: fields.operation,
    resource_type: fields.resource_type,
    resource_id: fields.resource_id ?? null,
    before_state: truncateSnapshot(fields.before_state) ?? null,
    after_state: truncateSnapshot(fields.after_state) ?? null,
    state_diff: hasBoth ? computeDiff(fields.before_state, fields.after_state) : null,
    was_dry_run: fields.was_dry_run,
  };
}

/**
 * Record the audit columns for the in-flight request. Silent on failure — the
 * user-facing call already succeeded by the time we get here.
 */
export async function recordAuditFields(
  // deno-lint-ignore no-explicit-any
  supabaseAdmin: any,
  requestId: string | undefined,
  fields: AuditFields,
): Promise<void> {
  if (!requestId) return;
  const columns = buildColumns(fields);
  if (!insertedRequests.has(requestId)) {
    pendingAudit.set(requestId, columns);
    return;
  }
  if (!supabaseAdmin) return;
  try {
    await supabaseAdmin.from("mcp_request_logs").update(columns).eq("request_id", requestId);
  } catch (err) {
    console.error("[audit] Failed to record audit fields:", err);
  }
}

/**
 * Consume the audit columns for a request so the terminal log insert can carry
 * them in the same row. Marks the request as inserted, so any later
 * `recordAuditFields` call falls back to an UPDATE.
 */
export function takePendingAuditFields(requestId: string | undefined): Partial<AuditColumns> {
  if (!requestId) return {};
  const columns = pendingAudit.get(requestId);
  pendingAudit.delete(requestId);
  insertedRequests.add(requestId);
  // Bound the memory an isolate can accumulate across warm requests.
  if (insertedRequests.size > 500) insertedRequests.clear();
  return columns ?? {};
}

/**
 * Additional audit rows for one request, beyond the one the terminal insert
 * carries. A multi-section update_brand_kit writes one row per section it
 * wrote (and per section it restored), all under the same request_id, so
 * get_write_history and the app's change log show every section's
 * before/after instead of only the last.
 */
const extraAudit = new Map<string, AuditColumns[]>();

/** The audit columns as they would be stored, for a caller that collects several. */
export function auditColumns(fields: AuditFields): AuditColumns {
  return buildColumns(fields);
}

/**
 * Remove and return the columns a handler just parked, without marking the
 * request as inserted. Lets a router that calls several handlers keep each
 * one's audit instead of letting the next overwrite it.
 */
export function popPendingAuditFields(requestId: string | undefined): AuditColumns | null {
  if (!requestId) return null;
  const columns = pendingAudit.get(requestId) ?? null;
  pendingAudit.delete(requestId);
  return columns;
}

/**
 * Park several audit rows for one request: the first rides on the terminal
 * insert like any single write, the rest are inserted alongside it with the
 * same request metadata (index.ts logRequest).
 */
export function parkAuditRows(requestId: string | undefined, rows: AuditColumns[]): void {
  if (!requestId || rows.length === 0) return;
  pendingAudit.set(requestId, rows[0]);
  if (rows.length > 1) extraAudit.set(requestId, rows.slice(1));
  else extraAudit.delete(requestId);
}

const AUDIT_KEYS = ["operation", "resource_type", "resource_id", "before_state", "after_state", "state_diff", "was_dry_run"];

/**
 * The mcp_request_logs rows for one request: the terminal row as built, plus
 * one row per extra audit entry, each carrying the same request metadata
 * (request_id, user, tool, status, timing) with its own audit columns.
 */
export function requestLogRows(payload: Record<string, unknown>, requestId: string | undefined): Record<string, unknown>[] {
  const extras = takeExtraAuditRows(requestId);
  if (extras.length === 0) return [payload];
  const base = Object.fromEntries(Object.entries(payload).filter(([k]) => !AUDIT_KEYS.includes(k)));
  return [payload, ...extras.map((cols) => ({ ...base, ...cols }))];
}

/** Consume the extra rows for a request (index.ts inserts them next to the main row). */
export function takeExtraAuditRows(requestId: string | undefined): AuditColumns[] {
  if (!requestId) return [];
  const rows = extraAudit.get(requestId) ?? [];
  extraAudit.delete(requestId);
  return rows;
}

/**
 * Read a single row to capture as `before_state`. Returns null if the row
 * doesn't exist (which is fine — that's the create case).
 */
export async function captureRowSnapshot(
  // deno-lint-ignore no-explicit-any
  supabaseAdmin: any,
  table: string,
  column: string,
  value: string,
  // deno-lint-ignore no-explicit-any
  extraEq?: { column: string; value: string },
): Promise<unknown> {
  if (!supabaseAdmin) return null;
  try {
    let query = supabaseAdmin.from(table).select("*").eq(column, value);
    if (extraEq) query = query.eq(extraEq.column, extraEq.value);
    const { data } = await query.maybeSingle();
    return data ?? null;
  } catch (err) {
    console.error(`[audit] Failed to capture snapshot from ${table}:`, err);
    return null;
  }
}
