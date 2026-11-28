/**
 * Whole-row proposals for the GTM tables (objections, objection links,
 * anti-slop rules, attack angles).
 *
 * Validation mode C (decision 2.3, `gtm-provenance.ts`) sends an agent's write
 * to an item a person already accepted or edited into `brand_kit_proposals`
 * instead of the table. This module is the contract between the two ends:
 *
 *   - `mcp-server` stages one proposal per create, update or delete, using
 *     `gtmRowProposal`.
 *   - `accept-field-proposals` turns an approved proposal back into one
 *     insert, update or delete, using `gtmRowWrite`.
 *
 * Both ends filter through the same column allowlist, so a proposal row is
 * data, never an instruction: `brand_kit_id`, `id`, `review_state` and any
 * column not listed here are ignored whatever the row says.
 *
 * Pure: no Deno globals, no Supabase client.
 */
import {
  DEFAULT_VALIDATION_MODE,
  REVIEW_STATES,
  VALIDATION_MODES,
  routeWrite,
  type ReviewState,
  type ValidationMode,
  type WriteRoute,
} from "./gtm-provenance.ts";

/** Target field for a create (no target row) or an update (target row set). */
export const GTM_ROW_FIELD = "row";
/** Target field for a delete. */
export const GTM_DELETE_FIELD = "row_delete";

/** Columns an agent may set on each GTM table. */
export const GTM_ROW_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  brand_kit_objections: [
    "objection_text", "category", "response", "landmine_question", "proof_points",
    "library_id", "product_id", "origin", "source_detail", "as_of_date",
  ],
  brand_kit_objection_links: [
    "objection_id", "target_type", "company_profile_id", "persona_id", "rationale",
    "verbatim", "response_angle", "origin", "as_of_date",
  ],
  brand_kit_objection_evidence: [
    "objection_id", "excerpt", "source_type", "source_url", "occurred_at", "origin",
  ],
  brand_kit_anti_slop_rules: [
    "rule_type", "value", "replacement", "reason", "severity", "limit_count",
    "every_n_paragraphs", "platforms", "owner", "origin", "source_detail", "as_of_date", "conflict_flag",
  ],
  brand_kit_attack_angles: [
    "persona_id", "pain", "opener_angle", "channel", "status", "evidence",
    "copy_frame_notes", "kill_or_win_date", "origin", "source_detail", "as_of_date",
  ],
  // Win and loss reasons against a competitor (decision C2).
  brand_kit_competitor_outcomes: [
    "competitor_id", "kind", "reason", "evidence_kind", "evidence_ref", "observed_at", "origin",
  ],
};

/** Evidence is append-only and carries no review state of its own. */
const NO_REVIEW_STATE: ReadonlySet<string> = new Set(["brand_kit_objection_evidence"]);

export function isGtmRowTable(table: string): boolean {
  return Object.prototype.hasOwnProperty.call(GTM_ROW_COLUMNS, table);
}

/** Keeps only allowlisted columns. Unknown tables yield an empty object. */
export function pickGtmColumns(table: string, value: unknown): Record<string, unknown> {
  const allowed = GTM_ROW_COLUMNS[table] ?? [];
  const src = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  const out: Record<string, unknown> = {};
  for (const col of allowed) if (col in src) out[col] = src[col];
  return out;
}

export type GtmRowOperation = "create" | "update" | "delete";

/** What a reviewer sees for each table: the item noun and the column that names it. */
const DISPLAY: Readonly<Record<string, { noun: string; title: string }>> = {
  brand_kit_objections: { noun: "objection", title: "objection_text" },
  brand_kit_objection_links: { noun: "objection link", title: "rationale" },
  brand_kit_objection_evidence: { noun: "objection evidence", title: "excerpt" },
  brand_kit_anti_slop_rules: { noun: "anti-slop rule", title: "value" },
  brand_kit_attack_angles: { noun: "attack angle", title: "opener_angle" },
  brand_kit_competitor_outcomes: { noun: "win or loss reason", title: "reason" },
};

const MAX_LABEL = 120;

function clip(text: string): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > MAX_LABEL ? `${t.slice(0, MAX_LABEL - 1)}\u2026` : t;
}

/**
 * The `label` and `detail` the review queue shows for a staged GTM write.
 * `label` leads with the operation, so a delete reads as one ("Delete
 * objection: ...") rather than as another item to keep. Neither key is in any
 * table's allowlist, so applying the proposal never writes them.
 */
export function gtmProposalDisplay(
  operation: GtmRowOperation,
  table: string,
  values: Record<string, unknown>,
  before: Record<string, unknown> | null,
): { label: string; detail: string } {
  const d = DISPLAY[table] ?? { noun: "item", title: "id" };
  const name = String(values[d.title] ?? before?.[d.title] ?? "").trim();
  const verb = operation === "create" ? "New" : operation === "update" ? "Change" : "Delete";
  const label = clip(name ? `${verb} ${d.noun}: ${name}` : `${verb} ${d.noun}`);
  const changed = Object.keys(pickGtmColumns(table, values)).filter((c) => c !== "conflict_flag");
  const detail = operation === "delete"
    ? `Keeping this deletes the ${d.noun} from the kit. A person had already reviewed it.`
    : operation === "update"
    ? `An agent wants to change ${changed.join(", ") || "this item"}. A person had already reviewed it.`
    : `An agent wants to add this ${d.noun}.`;
  return { label, detail };
}

/** The `brand_kit_proposals` fields for one staged GTM write. */
export function gtmRowProposal(
  operation: GtmRowOperation,
  table: string,
  rowId: string | null,
  values: Record<string, unknown>,
  before: Record<string, unknown> | null = null,
): { targetTable: string; targetRowId: string | null; targetField: string; proposedValue: Record<string, unknown> } {
  const display = gtmProposalDisplay(operation, table, values, before);
  if (operation === "delete") {
    return { targetTable: table, targetRowId: rowId, targetField: GTM_DELETE_FIELD, proposedValue: { ...display } };
  }
  return {
    targetTable: table,
    targetRowId: operation === "create" ? null : rowId,
    targetField: GTM_ROW_FIELD,
    proposedValue: { ...pickGtmColumns(table, values), ...display },
  };
}

export type GtmRowWrite =
  | { kind: "insert"; row: Record<string, unknown> }
  | { kind: "update"; id: string; patch: Record<string, unknown> }
  | { kind: "delete"; id: string }
  | { kind: "skip"; reason: string };

/**
 * What applying one approved proposal writes. A person approved it, so a
 * created or changed row becomes `accepted`.
 */
export function gtmRowWrite(
  brandKitId: string,
  proposal: { target_table: string; target_field: string | null; target_row_id: string | null; proposed_value: unknown },
): GtmRowWrite {
  const { target_table: table, target_field: field, target_row_id: rowId } = proposal;
  if (!isGtmRowTable(table)) return { kind: "skip", reason: `not a GTM table: ${table}` };
  if (field === GTM_DELETE_FIELD) {
    return rowId ? { kind: "delete", id: rowId } : { kind: "skip", reason: "delete without a target row" };
  }
  if (field !== GTM_ROW_FIELD) return { kind: "skip", reason: `unknown target field: ${field}` };
  const values = pickGtmColumns(table, proposal.proposed_value);
  const reviewed = NO_REVIEW_STATE.has(table) ? {} : { review_state: "accepted" };
  if (rowId) {
    if (Object.keys(values).length === 0) return { kind: "skip", reason: "update with no allowed columns" };
    return { kind: "update", id: rowId, patch: { ...values, ...reviewed } };
  }
  return { kind: "insert", row: { ...values, ...reviewed, brand_kit_id: brandKitId } };
}

// ---------------------------------------------------------------------------
// Routing one MCP write (decision 2.3)
// ---------------------------------------------------------------------------

/** A stored value outside the CHECK lists falls back to hybrid, never to write-through. */
export function parseValidationMode(value: unknown): ValidationMode {
  return typeof value === "string" && (VALIDATION_MODES as readonly string[]).includes(value)
    ? (value as ValidationMode)
    : DEFAULT_VALIDATION_MODE;
}

/** Evidence rows carry no review state; treat a missing value as unreviewed. */
export function reviewStateOf(row: Record<string, unknown> | null): ReviewState | null {
  if (!row) return null;
  const s = row.review_state;
  return typeof s === "string" && (REVIEW_STATES as readonly string[]).includes(s) ? (s as ReviewState) : "unreviewed";
}

/** Where one write goes: directly to the table, or to the review queue. */
export function routeGtmWrite(mode: unknown, before: Record<string, unknown> | null): WriteRoute {
  return routeWrite(parseValidationMode(mode), reviewStateOf(before));
}
