/**
 * Writer context for the provenance change log (tasks/provenance-audit-decisions.md,
 * [8.2] PR 2a).
 *
 * The database trigger from 20261025010000_provenance_change_log.sql logs every
 * write to the 26 covered tables and reads who made it from the PostgREST request
 * header `x-bk-provenance`. Without the header an MCP write arrives as the
 * service role and is labelled system / legacy, which hides that an agent wrote it.
 *
 * This module turns an MCP write call into that header:
 *   - author `ai`, `tool` = the MCP tool, `actor_id` = the key's user, and the
 *     MCP `request_id`, so a change-log row joins to its `mcp_request_logs` row;
 *   - `basis`, `source_ref` and `run_id` when the agent sends them ([4.2], [3.5]).
 *
 * [4.2] makes `basis` required for AI writers, with one release of
 * accept-and-warn first: a write without it still saves, labelled ai_inferred,
 * and the result says what to send. An unknown basis value is refused, because
 * the argument is new and no client sends a wrong one by accident.
 *
 * [8.1a] A trailing inline label such as "(inferred)" is removed from written
 * text and recorded as basis ai_inferred instead. The list is fixed on purpose:
 * production text holds plenty of ordinary brackets ("(CMO)", "(HubSpot)").
 */

import { encodeWriterContext, WRITER_CONTEXT_HEADER, withWriterContext } from "../_shared/writer-context.ts";

export const PROVENANCE_HEADER = WRITER_CONTEXT_HEADER;

/** Arguments every write tool accepts; executeTool removes them before dispatch. */
export const PROVENANCE_ARGS = ["basis", "source_ref", "run_id"] as const;

/** The trigger's basis vocabulary minus `legacy`, which only the backfill writes. */
export const AGENT_BASIS_VALUES = [
  "customer_stated",
  "operator_stated",
  "page_verbatim",
  "scrape_inferred",
  "document",
  "call",
  "email",
  "ai_inferred",
] as const;

/** Bases whose evidence lives somewhere: the write must say where ([4.2]). */
export const BASIS_NEEDS_SOURCE = new Set(["page_verbatim", "scrape_inferred", "document", "call", "email"]);

const MAX_SOURCE_REF = 2000;
const MAX_RUN_ID = 200;

/**
 * Trailing labels an agent has written into text in production
 * (2026-11-03: 42 "(inferred)", plus "(to validate)", "(title to validate)",
 * "(model-resolved)"), and their obvious synonyms. Labels that name a source
 * ("(company-authored)", "(stated by X)") are content and stay.
 */
const INLINE_LABEL = new RegExp(
  String.raw`\s*[(\[]\s*(inferred|estimated|assumed|unverified|unconfirmed|guess(?:ed)?|` +
    String.raw`(?:title )?to (?:validate|verify|confirm)|needs? (?:validation|verification)|model[- ]resolved)\s*[)\]]\s*$`,
  "i",
);

export interface ProvenanceContext {
  author: "ai";
  tool: string;
  actor_id?: string;
  request_id?: string;
  run_id?: string;
  basis: string;
  source_ref?: string;
}

export type ProvenanceParse =
  | { ok: true; args: Record<string, unknown>; context: ProvenanceContext; warnings: string[] }
  | { ok: false; message: string; field: string };

interface StripResult {
  value: unknown;
  removed: { path: string; label: string }[];
}

/** Remove a known trailing label from every string in a written value. */
export function stripInlineLabels(value: unknown, path = ""): StripResult {
  if (typeof value === "string") {
    const m = value.match(INLINE_LABEL);
    if (!m) return { value, removed: [] };
    const cleaned = value.slice(0, m.index).trimEnd();
    // A string that is only a label is not content to rescue; leave it.
    if (cleaned.length === 0) return { value, removed: [] };
    return { value: cleaned, removed: [{ path, label: m[0].trim() }] };
  }
  if (Array.isArray(value)) {
    const removed: StripResult["removed"] = [];
    const out = value.map((v, i) => {
      const r = stripInlineLabels(v, `${path}[${i}]`);
      removed.push(...r.removed);
      return r.value;
    });
    return { value: removed.length ? out : value, removed };
  }
  if (value && typeof value === "object") {
    const removed: StripResult["removed"] = [];
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const r = stripInlineLabels(v, path ? `${path}.${k}` : k);
      removed.push(...r.removed);
      out[k] = r.value;
    }
    return { value: removed.length ? out : value, removed };
  }
  return { value, removed: [] };
}

/**
 * Validate and remove the provenance arguments, strip inline labels, and build
 * the header context. Called for write tools only.
 */
export function parseProvenance(
  toolName: string,
  args: Record<string, unknown>,
  userId: string | undefined,
  requestId: string | undefined,
): ProvenanceParse {
  const { basis, source_ref, run_id, ...rest } = args;
  const warnings: string[] = [];

  if (basis !== undefined && (typeof basis !== "string" || !(AGENT_BASIS_VALUES as readonly string[]).includes(basis))) {
    return {
      ok: false,
      field: "basis",
      message: `basis must be one of ${AGENT_BASIS_VALUES.join(", ")}.`,
    };
  }
  if (source_ref !== undefined && (typeof source_ref !== "string" || source_ref.trim() === "" || source_ref.length > MAX_SOURCE_REF)) {
    return { ok: false, field: "source_ref", message: `source_ref must be a non-empty string of at most ${MAX_SOURCE_REF} characters (a URL, file id or note).` };
  }
  if (run_id !== undefined && (typeof run_id !== "string" || run_id.trim() === "" || run_id.length > MAX_RUN_ID)) {
    return { ok: false, field: "run_id", message: `run_id must be a non-empty string of at most ${MAX_RUN_ID} characters.` };
  }

  const stripped = stripInlineLabels(rest);
  const cleanArgs = stripped.value as Record<string, unknown>;
  for (const r of stripped.removed) {
    warnings.push(
      `Removed the inline label "${r.label}" from ${r.path}. Labels belong in basis, not in text; this write is recorded as basis ai_inferred unless you sent another.`,
    );
  }

  let effectiveBasis = basis as string | undefined;
  if (!effectiveBasis) {
    effectiveBasis = "ai_inferred";
    warnings.push(
      "basis was not sent, so this write is recorded as ai_inferred. Send basis (customer_stated, operator_stated, page_verbatim, scrape_inferred, document, call, email or ai_inferred) on every write; a later release will require it.",
    );
  } else if (BASIS_NEEDS_SOURCE.has(effectiveBasis) && !source_ref) {
    warnings.push(
      `basis ${effectiveBasis} names evidence but no source_ref was sent. Send source_ref (the URL, file id or record the value came from); a later release will require it.`,
    );
  }

  const context: ProvenanceContext = {
    author: "ai",
    tool: toolName,
    basis: effectiveBasis,
    ...(userId ? { actor_id: userId } : {}),
    ...(requestId ? { request_id: requestId } : {}),
    ...(typeof run_id === "string" ? { run_id: run_id.trim() } : {}),
    ...(typeof source_ref === "string" ? { source_ref: source_ref.trim() } : {}),
  };
  return { ok: true, args: cleanArgs, context, warnings };
}

/** JSON for the header value; one implementation, shared with the edge functions. */
export function encodeProvenanceHeader(context: ProvenanceContext): string {
  return encodeWriterContext(context);
}

/** A view of the Supabase client whose table writes carry the header (_shared/writer-context.ts). */
// deno-lint-ignore no-explicit-any
export function withProvenanceHeader(client: any, headerValue: string): any {
  return withWriterContext(client, headerValue);
}

/**
 * The three inputs as advertised on every write tool's schema. Bare on
 * purpose: 23 write tools carry them, and full descriptions cost ~20KB of
 * every tools/list. The explanation lives once in PROVENANCE_RULE
 * (instructions.ts), and the result warnings repeat it when it is missed.
 */
export const PROVENANCE_SCHEMA_PROPS: Record<string, Record<string, unknown>> = {
  basis: { type: "string" },
  source_ref: { type: "string" },
  run_id: { type: "string" },
};

/** Sent once in the server instructions. */
export const PROVENANCE_RULE =
  `Provenance: send basis on every write (${AGENT_BASIS_VALUES.join(", ")}); without it the write is logged as ai_inferred with a warning. Add source_ref (URL or file id) for evidence bases, and run_id to group one job's calls. Never put "(inferred)" in text.`;

/** Add the provenance inputs to a write tool's input schema. */
// deno-lint-ignore no-explicit-any
export function withProvenanceSchema(inputSchema: any): any {
  if (!inputSchema || typeof inputSchema !== "object" || !inputSchema.properties) return inputSchema;
  return { ...inputSchema, properties: { ...inputSchema.properties, ...PROVENANCE_SCHEMA_PROPS } };
}
