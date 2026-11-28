/**
 * MCP 3.0 consolidated write tools.
 *
 * Every tool here is a router: it validates its selector (action, kind,
 * source or target) against _shared/mcp/v3-write-routes.ts, rejects any
 * argument the chosen action does not take (naming the valid ones), and calls
 * the 2.x handler with the caller's own context. No write logic is copied, so
 * each handler's scope check, membership and MCP-write gate, confirmation
 * contract, review-queue routing, credit charge and audit fields apply
 * unchanged.
 *
 * Gates keyed on a tool name are applied to the inner name here, because the
 * outer name would match none of them:
 *   - lock and archive guard: rejectIfLocked(inner, innerArgs) before the call;
 *   - credit rate limit: creditUnitsFor resolves the same route table
 *     (credential-limits.ts), so it counts what actually runs.
 *
 * update_brand_kit is the one router that calls several handlers per call.
 * Its contract (owner concern, 2026-10-21):
 *   - every field is checked against its section's fields before anything is
 *     written; a field in the wrong section, or one no section has, is
 *     rejected with the section's valid fields, never dropped or moved;
 *   - every section's write scope is checked before anything is written;
 *   - sections apply in a fixed order and atomically: if one fails, the ones
 *     already written are restored from snapshots taken just before, and the
 *     response reports each section's status.
 */
import type { ToolArgs, ToolHandler, ToolHandlerContext, ToolHandlerResult } from "./types.ts";
import { toolError } from "../tool-errors.ts";
import { auditColumns, type AuditColumns, parkAuditRows, popPendingAuditFields, recordAuditFields, type AuditOperation } from "../audit.ts";
import { rejectIfLocked } from "../record-flags.ts";
import { fingerprint } from "../write-fingerprint.ts";
import { assertBrandKitSectionScope } from "../scope-gate.ts";
import { legacyTools } from "../tools-catalog.ts";
import { V3_REPLACEMENTS } from "../surface-v3.ts";
import {
  COMPANY_PROFILE_KINDS,
  GENERATE_PERSIST_KINDS,
  HUMAN_ONLY_KIT_FIELDS,
  resolveV3Inner,
  UPDATE_SECTION_KEYS,
  UPDATE_SECTIONS,
  V3_ROUTERS,
} from "../../_shared/mcp/v3-write-routes.ts";
import { COMMON_ARGS, HIDDEN_INNER_KEYS, makeFieldHelpers, REFUSED_ARG_NOTES, ROUTER_KEYS } from "./v3-write-fields.ts";
import { BATCH_CALL_ROUTERS, BATCH_CALL_TOOLS } from "./batch-handlers.ts";
import { lintKitWrite } from "../../_shared/kit-writing-rules.ts";

export { BATCH_CALL_ROUTERS };

type HandlerTable = Record<string, ToolHandler>;

// deno-lint-ignore no-explicit-any
const FIELDS = makeFieldHelpers(new Map<string, any>((legacyTools as Array<{ name: string }>).map((t) => [t.name, t])));
export const { innerFields, fieldsForAction, updateSectionFields } = FIELDS;
const { sectionsTaking } = FIELDS;

// ------------------------------------------------------------------ helpers

function invalidChoice(field: string, got: unknown, valid: readonly string[], tool: string): ToolHandlerResult {
  return toolError(`${field} ${JSON.stringify(got)} is not valid. Valid values: ${valid.join(", ")}.`, {
    code: "validation_error",
    tool,
    field,
    recovery: `Use one of: ${valid.join(", ")}.`,
  });
}

function json(data: unknown): ToolHandlerResult {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

/** The parsed JSON body of a handler result, or the raw text when it is not JSON. */
function payloadOf(result: ToolHandlerResult): unknown {
  const parts = (result as { content?: Array<{ type?: string; text?: string }> }).content;
  const text = Array.isArray(parts) && parts[0]?.type === "text" ? parts[0].text ?? "" : "";
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function withPayload(result: ToolHandlerResult, payload: unknown): ToolHandlerResult {
  return { ...result, content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] };
}

function opFor(value: string): AuditOperation {
  if (value === "archive") return "archive";
  if (value === "restore") return "restore";
  if (/^(create|upload|link|add_evidence|add_outcome|accept_suggestions|create_upload_url|finalize|create_from_review|approve)$/.test(value)) return "create";
  // Needs migration 20261021180000 (adds 'delete' to mcp_request_logs_operation_check).
  if (value === "unlink" || value === "cancel" || value === "remove_outcome") return "delete";
  if (/^(update|set_flags|dismiss_suggestions|recompute_fit|switch_house_rule)$/.test(value)) return "update";
  return "generate";
}

/**
 * Parks the router's selector on the request's log row (resource_type), the
 * same way the 3.0 read routers do. A handler that records its own audit
 * fields replaces these with the table it wrote, which is what
 * get_write_history and the app's change log key on; the selector then stays
 * recoverable from tool_name plus that table and operation.
 */
async function logSelector(ctx: ToolHandlerContext, operation: AuditOperation, selector: string): Promise<void> {
  await recordAuditFields(ctx.supabaseAdmin, ctx.requestId, {
    operation,
    resource_type: selector.slice(0, 200),
    was_dry_run: ctx.args.dry_run === true,
  });
}

/** Runs one inner handler with the lock guard applied to the inner name. */
async function callInner(table: HandlerTable, tool: string, ctx: ToolHandlerContext, args: ToolArgs): Promise<ToolHandlerResult> {
  const locked = await rejectIfLocked(tool, args, ctx.supabaseAdmin);
  if (locked) return locked;
  const handler = table[tool];
  if (!handler) return toolError(`Internal routing error: no handler for ${tool}.`, { code: "internal_error" });
  return handler({ ...ctx, args });
}

/**
 * Job responses name their agent_runs row in several ways (run_id, runId,
 * activityRunId). Every job tool's response carries it as run_id, so the
 * caller can poll get_run. discover-competitors' runId is the proposal batch,
 * not an agent run, so activityRunId wins over it.
 */
export function surfaceRunId(result: ToolHandlerResult): ToolHandlerResult {
  if (result.isError === true) return result;
  const body = payloadOf(result);
  if (!body || typeof body !== "object" || Array.isArray(body)) return result;
  const b = body as Record<string, unknown>;
  if (b.dry_run === true) return result;
  const pick = (o: Record<string, unknown>) =>
    [o.run_id, o.activityRunId, o.runId, o.agent_run_id].find((v) => typeof v === "string" && v.length > 0) as string | undefined;
  const data = b.data && typeof b.data === "object" && !Array.isArray(b.data) ? b.data as Record<string, unknown> : {};
  const runId = pick(b) ?? pick(data);
  if (!runId) return result;
  return withPayload(result, { ...b, run_id: runId, poll: "Call get_run with run_id for status, progress, steps, credits and what was written." });
}

/** Routers whose inner handler starts a job that reports to agent_runs. */
const JOB_ROUTERS = new Set(["scrape_source", "enrich_record", "generate_records", "manage_competitor", "manage_customer_quote"]);

// ------------------------------------------------------------------ write-time lint (Xurrent B6)

/**
 * Router actions that write authored prose an agent wrote, so the write is
 * linted against the kit's brand rules. Warn only: the write goes through
 * unchanged and the response carries lint_warnings.
 *
 * Not linted, on purpose: quotes, expression examples, knowledge files and
 * competitors (verbatim or about another company), anti-slop rules (they
 * contain the banned terms), assets, archive, scrape, enrich and generate
 * (the edge functions lint their own saves).
 */
export const LINTED_WRITES: Record<string, ReadonlySet<string>> = {
  manage_product: new Set(["create", "update"]),
  manage_partner: new Set(["create", "update"]),
  manage_audience_persona: new Set(["create", "update"]),
  manage_ai_persona: new Set(["create", "update"]),
  manage_company_profile: new Set(["create", "update"]),
  manage_objection: new Set(["create", "update", "link"]),
  manage_attack_angle: new Set(["create", "update"]),
};

/**
 * update_brand_kit sections that hold authored prose. governance holds the
 * rules themselves, visuals and seo hold tokens, keywords and meta copy.
 */
export const LINTED_SECTIONS = ["basics", "core", "personality", "expression"] as const;
/** Fields inside linted sections that are vocabulary, not prose. */
const UNLINTED_SECTION_FIELDS = new Set(["preferred_terminology"]);

const LINT_NOTE =
  "lint_warnings: text in this write breaks the kit's writing rules (origin house or baseline marks a house rule; a kit can switch those off in Governance). The write was saved as sent; nothing was blocked. Revise the field if the wording is yours, or keep it if it is the brand's own copy.";

/** Adds lint_warnings to a successful (or dry-run) write's JSON body. */
async function withLintWarnings(
  ctx: ToolHandlerContext,
  result: ToolHandlerResult,
  kitId: unknown,
  fields: Record<string, unknown>,
  label: string,
): Promise<ToolHandlerResult> {
  if (result.isError === true || typeof kitId !== "string" || Object.keys(fields).length === 0) return result;
  const body = payloadOf(result);
  if (!body || typeof body !== "object" || Array.isArray(body)) return result;
  const warnings = await lintKitWrite(ctx.supabaseAdmin, kitId, fields, label, { userId: ctx.userId });
  if (warnings.length === 0) return result;
  return withPayload(result, { ...(body as Record<string, unknown>), lint_warnings: warnings, lint_note: LINT_NOTE });
}

/** The authored fields of a router call: its arguments minus the selector, ids and flags. */
function authoredFields(args: ToolArgs): Record<string, unknown> {
  return Object.fromEntries(Object.entries(args).filter(([k]) => !COMMON_ARGS.includes(k) && k !== "kind"));
}

// ------------------------------------------------------------------ action routers

function makeRouter(name: string, table: HandlerTable): ToolHandler {
  const spec = V3_ROUTERS[name];
  return async (ctx) => {
    const a = ctx.args;
    const values = Object.keys(spec.routes);
    const value = a[spec.selector];
    if (typeof value !== "string" || !values.includes(value)) return invalidChoice(spec.selector, value, values, name);

    let kind: string | undefined;
    if (spec.kindRoutes && value !== "recompute_fit") {
      if (typeof a.kind !== "string" || !(COMPANY_PROFILE_KINDS as readonly string[]).includes(a.kind)) {
        return invalidChoice("kind", a.kind, COMPANY_PROFILE_KINDS, name);
      }
      kind = a.kind;
    }

    // Every argument must belong to this action.
    const accepted = new Set([...COMMON_ARGS, spec.selector, ...fieldsForAction(name, value, kind)]);
    const hidden = HIDDEN_INNER_KEYS[name] ?? {};
    for (const key of Object.keys(a)) {
      if (accepted.has(key)) continue;
      const use = hidden[key] ? ` Use ${hidden[key]} instead.` : "";
      const why = REFUSED_ARG_NOTES[name]?.[key] ? ` ${REFUSED_ARG_NOTES[name][key]}` : "";
      const valid = [...accepted].filter((k) => !COMMON_ARGS.includes(k) && k !== spec.selector);
      return toolError(
        `${key} is not an argument of ${name} ${spec.selector}: "${value}".${use}${why} Valid arguments: ${valid.join(", ")} (plus brand_kit_id, dry_run, confirm).`,
        { code: "validation_error", tool: name, field: key, data: { [spec.selector]: value, valid_arguments: valid } },
      );
    }

    if (name === "generate_records" && a.persist !== undefined) {
      if (!GENERATE_PERSIST_KINDS.has(value)) {
        return toolError(`kind "${value}" does not take persist.`, { code: "validation_error", tool: name, field: "persist" });
      }
      if (typeof a.persist !== "boolean") return toolError("persist must be a boolean.", { code: "validation_error", tool: name, field: "persist" });
    }

    const inner = resolveV3Inner(name, a) as string;
    const { [spec.selector]: _sel, ...rest } = a;
    const innerArgs: ToolArgs = { ...rest };
    for (const k of ROUTER_KEYS[name] ?? []) delete innerArgs[k];

    if (name === "manage_company_profile" && value === "update") {
      if (typeof a.profile_id !== "string") {
        return toolError("profile_id is required for action \"update\".", { code: "validation_error", tool: name, field: "profile_id", recovery: "Take the id from get_brand_kit sections: [\"customers\"] or [\"company_icps\"]." });
      }
      innerArgs[kind === "customer" ? "customer_id" : "icp_id"] = a.profile_id;
    }
    if (name === "generate_records") {
      const persist = a.persist === true;
      if (value === "company_icps") innerArgs.preview = !persist;
      if (value === "customers" || value === "audience_persona") innerArgs.persist = persist;
    }

    await logSelector(ctx, opFor(value), `${spec.selector}:${value}${kind ? `;kind:${kind}` : ""}`);
    const result = await callInner(table, inner, ctx, innerArgs);
    if (LINTED_WRITES[name]?.has(value)) {
      return withLintWarnings(ctx, result, a.brand_kit_id, authoredFields(innerArgs), `mcp:${name}:${value}`);
    }
    return JOB_ROUTERS.has(name) ? surfaceRunId(result) : result;
  };
}

// ------------------------------------------------------------------ update_brand_kit

interface Problem {
  section: string | null;
  field: string;
  problem: "wrong_section" | "unknown_field" | "human_only" | "not_an_object" | "empty_section";
  belongs_to?: string[];
  valid_fields?: string[];
  message: string;
}

/** Every field-placement problem in the call, so one error can list them all. */
export function validateUpdateSections(args: Record<string, unknown>): Problem[] {
  const problems: Problem[] = [];
  for (const [key, value] of Object.entries(args)) {
    if (COMMON_ARGS.includes(key)) continue;
    if (HUMAN_ONLY_KIT_FIELDS[key]) {
      problems.push({ section: null, field: key, problem: "human_only", message: HUMAN_ONLY_KIT_FIELDS[key] });
      continue;
    }
    if (!UPDATE_SECTION_KEYS.includes(key)) {
      const home = sectionsTaking(key);
      problems.push(home.length
        ? { section: null, field: key, problem: "wrong_section", belongs_to: home, message: `${key} is a field of section ${home.join(" or ")}; send it inside that object, e.g. { ${home[0]}: { ${key}: ... } }.` }
        : { section: null, field: key, problem: "unknown_field", valid_fields: UPDATE_SECTION_KEYS, message: `${key} is not a section of update_brand_kit. Sections: ${UPDATE_SECTION_KEYS.join(", ")}.` });
      continue;
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      problems.push({ section: key, field: key, problem: "not_an_object", message: `${key} must be an object of ${key} fields.` });
      continue;
    }
    if (Object.keys(value).length === 0) {
      problems.push({ section: key, field: key, problem: "empty_section", message: `${key} is empty; omit it or add fields.` });
      continue;
    }
    const valid = updateSectionFields(key);
    for (const field of Object.keys(value)) {
      if (valid.includes(field)) continue;
      if (HUMAN_ONLY_KIT_FIELDS[field]) {
        problems.push({ section: key, field, problem: "human_only", message: HUMAN_ONLY_KIT_FIELDS[field] });
        continue;
      }
      const home = sectionsTaking(field);
      problems.push(home.length
        ? { section: key, field, problem: "wrong_section", belongs_to: home, valid_fields: valid, message: `${key}.${field}: ${field} belongs to section ${home.join(" or ")}, not ${key}. Valid ${key} fields: ${valid.join(", ")}.` }
        : { section: key, field, problem: "unknown_field", valid_fields: valid, message: `${key}.${field}: ${key} has no field ${field}. Valid ${key} fields: ${valid.join(", ")}.` });
    }
  }
  return problems;
}

type SectionStatus = "ok" | "error" | "reverted" | "not_run";

/** A row snapshot, so a write can be undone when a later section fails. */
interface Snapshot {
  table: string;
  key: "id" | "brand_kit_id";
  rows: Array<Record<string, unknown>>;
}

const SNAPSHOT_KEY: Record<string, "id" | "brand_kit_id"> = { brand_kits: "id", social_profiles: "brand_kit_id" };
/** Columns triggers maintain; restoring them would fight the trigger. */
const DERIVED_COLUMNS = new Set(["updated_at", "created_at", "version", "completion_percentage"]);

async function takeSnapshot(ctx: ToolHandlerContext, kitId: string, table: string): Promise<Snapshot> {
  const key = SNAPSHOT_KEY[table] ?? "brand_kit_id";
  const { data } = await ctx.supabaseAdmin.from(table).select("*").eq(key, kitId);
  return { table, key, rows: (Array.isArray(data) ? data : data ? [data] : []) as Array<Record<string, unknown>> };
}

/**
 * Put a table back the way the snapshot found it. Returns the error, if any,
 * and what the restore changed (the values it replaced and the values it
 * put back), which becomes the revert's own audit row.
 */
async function restoreSnapshot(
  ctx: ToolHandlerContext,
  kitId: string,
  snap: Snapshot,
): Promise<{ error: string | null; replaced: unknown; restored: unknown }> {
  try {
    if (snap.table === "brand_kits" || snap.table === "social_profiles") {
      // Shared rows: put back only the columns the write changed.
      const replaced: Record<string, unknown> = {};
      const restored: Record<string, unknown> = {};
      for (const before of snap.rows) {
        const { data: now } = await ctx.supabaseAdmin.from(snap.table).select("*").eq("id", before.id).maybeSingle();
        const patch: Record<string, unknown> = {};
        const was: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(before)) {
          if (DERIVED_COLUMNS.has(k)) continue;
          if (JSON.stringify(now?.[k]) !== JSON.stringify(v)) {
            patch[k] = v;
            was[k] = now?.[k] ?? null;
          }
        }
        if (Object.keys(patch).length === 0) continue;
        const { error } = await ctx.supabaseAdmin.from(snap.table).update(patch).eq("id", before.id);
        if (error) return { error: error.message, replaced, restored };
        const key = snap.table === "brand_kits" ? "" : String(before.id);
        if (key) {
          replaced[key] = was;
          restored[key] = patch;
        } else {
          Object.assign(replaced, was);
          Object.assign(restored, patch);
        }
      }
      return { error: null, replaced, restored };
    }
    // Section tables hold one row per kit.
    const { data: current } = await ctx.supabaseAdmin.from(snap.table).select("*").eq("brand_kit_id", kitId).maybeSingle();
    if (snap.rows.length > 0) {
      // A column the snapshot lacks was empty before the write: clear it,
      // since an upsert only sets the columns it is given.
      const cleared = Object.fromEntries(
        Object.keys(current ?? {}).filter((k) => !(k in snap.rows[0]) && !DERIVED_COLUMNS.has(k)).map((k) => [k, null]),
      );
      const { error } = await ctx.supabaseAdmin.from(snap.table).upsert({ ...cleared, ...snap.rows[0] }, { onConflict: "brand_kit_id" });
      return { error: error ? error.message : null, replaced: current ?? null, restored: snap.rows[0] };
    }
    const { error } = await ctx.supabaseAdmin.from(snap.table).delete().eq("brand_kit_id", kitId);
    return { error: error ? error.message : null, replaced: current ?? null, restored: null };
  } catch (err) {
    return { error: String((err as Error)?.message ?? err), replaced: null, restored: null };
  }
}

function errorBody(result: ToolHandlerResult): unknown {
  const body = payloadOf(result) as { error?: unknown } | string;
  return typeof body === "object" && body && "error" in body ? body.error : body;
}

/** Adds the failing section to an inner error envelope. */
function tagSection(result: ToolHandlerResult, section: string): ToolHandlerResult {
  const body = payloadOf(result);
  if (!body || typeof body !== "object" || !("error" in (body as object))) return result;
  const err = (body as { error: Record<string, unknown> }).error;
  return withPayload(result, { ...(body as object), error: { ...err, section, data: { ...(err.data as object ?? {}), section } } });
}

function updateBrandKitRouter(table: HandlerTable): ToolHandler {
  return async (ctx) => {
    const T = "update_brand_kit";
    const a = ctx.args;
    const kitId = a.brand_kit_id as string;
    const dryRun = a.dry_run === true;

    const problems = validateUpdateSections(a);
    const sections = UPDATE_SECTION_KEYS.filter((s) => a[s] !== undefined);
    if (problems.length === 0 && sections.length === 0) {
      problems.push({ section: null, field: "sections", problem: "empty_section", message: `Pass at least one section: ${UPDATE_SECTION_KEYS.join(", ")}.` });
    }
    if (problems.length > 0) {
      const humanOnly = problems.some((p) => p.problem === "human_only");
      return toolError(
        problems.length === 1 ? problems[0].message : `${problems.length} problems, nothing written. First: ${problems[0].message}`,
        {
          code: humanOnly && problems.every((p) => p.problem === "human_only") ? "access_denied" : "validation_error",
          tool: T,
          field: problems[0].section ? `${problems[0].section}.${problems[0].field}` : problems[0].field,
          recovery: "Nothing was written. Move each field into the section that owns it (see problems[].belongs_to and valid_fields) and call again.",
          data: { problems, sections: Object.fromEntries(UPDATE_SECTION_KEYS.map((s) => [s, updateSectionFields(s)])) },
        },
      );
    }

    // Scope for every section before anything is written: a key with only
    // expression scope cannot write expression and then fail on core.
    for (const s of sections) {
      const denied = assertBrandKitSectionScope(ctx.scopes, UPDATE_SECTIONS[s].scope);
      if (denied) return tagSection(denied, s);
    }

    await logSelector(ctx, "update", `sections:${sections.join(",")}`);

    // Calls in order: each section's main handler, then its extras.
    const calls: Array<{ section: string; tool: string; args: ToolArgs; tables: string[] }> = [];
    for (const s of sections) {
      const spec = UPDATE_SECTIONS[s];
      const fields = a[s] as Record<string, unknown>;
      const extras = spec.extras ?? {};
      const main = Object.fromEntries(Object.entries(fields).filter(([k]) => !(k in extras)));
      const base = { brand_kit_id: kitId, ...(dryRun ? { dry_run: true } : {}), ...(a.confirm === true ? { confirm: true } : {}) };
      if (Object.keys(main).length > 0) calls.push({ section: s, tool: spec.tool, args: { ...base, ...main }, tables: spec.tables });
      for (const [k, extra] of Object.entries(extras)) {
        if (fields[k] === undefined) continue;
        const extraArgs = k === "platform_rules" && fields[k] && typeof fields[k] === "object"
          ? { ...(fields[k] as Record<string, unknown>) }
          : { [k]: fields[k] };
        calls.push({ section: s, tool: extra.tool, args: { ...base, ...extraArgs }, tables: extra.tables });
      }
    }

    // Snapshot every table a call may write, once, before the first write.
    const snapshots = new Map<string, Snapshot>();
    if (!dryRun) {
      for (const t of new Set(calls.flatMap((c) => c.tables))) snapshots.set(t, await takeSnapshot(ctx, kitId, t));
    }

    const status: Record<string, SectionStatus> = Object.fromEntries(sections.map((s) => [s, "not_run"]));
    const results: Record<string, unknown[]> = Object.fromEntries(sections.map((s) => [s, []]));
    const written = new Set<string>();
    let failure: { section: string; result: ToolHandlerResult; index: number } | null = null;

    // One audit row per section call, so get_write_history shows every
    // section's before/after under this request id, not just the last one
    // (each handler parks its own row; the next would overwrite it).
    const auditRows: AuditColumns[] = [];

    for (let i = 0; i < calls.length; i++) {
      const c = calls[i];
      const r = await callInner(table, c.tool, ctx, c.args);
      if (r.isError === true) {
        failure = { section: c.section, result: r, index: i };
        status[c.section] = "error";
        break;
      }
      const cols = popPendingAuditFields(ctx.requestId);
      if (cols && cols.operation !== "read") auditRows.push(cols);
      results[c.section].push(payloadOf(r));
      status[c.section] = "ok";
      if (!dryRun) c.tables.forEach((t) => written.add(t));
    }

    // Nothing written yet: the inner error is the answer, with its code intact
    // (confirmation_required keeps its preview_call/next_call annotations).
    if (failure && written.size === 0) return tagSection(failure.result, failure.section);

    const revertErrors: Array<{ table: string; message: string }> = [];
    if (failure) {
      for (const t of written) {
        const res = await restoreSnapshot(ctx, kitId, snapshots.get(t)!);
        if (res.error) revertErrors.push({ table: t, message: res.error });
        // The revert is a write too: it gets its own history row.
        auditRows.push(auditColumns({
          operation: "restore",
          resource_type: t,
          resource_id: null,
          before_state: res.replaced,
          after_state: res.error ? { revert_failed: res.error } : res.restored,
          was_dry_run: false,
        }));
      }
      for (const s of sections) if (status[s] === "ok") status[s] = "reverted";
    }
    parkAuditRows(ctx.requestId, auditRows);

    const body: Record<string, unknown> = {
      brand_kit_id: kitId,
      ...(dryRun ? { dry_run: true } : {}),
      atomic: true,
      succeeded: failure === null,
      sections: Object.fromEntries(sections.map((s) => [s, {
        status: status[s],
        ...(results[s].length === 1 ? { result: results[s][0] } : results[s].length > 1 ? { results: results[s] } : {}),
        ...(failure?.section === s ? { error: errorBody(failure.result) } : {}),
      }])),
    };
    if (failure) {
      body.failed_section = failure.section;
      body.reverted_tables = [...written].filter((t) => !revertErrors.some((e) => e.table === t));
      body.revert_errors = revertErrors;
      body.note = revertErrors.length
        ? "A section failed and the earlier sections could not all be restored; revert_errors lists what may still hold the new values. Check get_write_history."
        : "A section failed, so every section written before it was restored. Nothing from this call persists.";
      return { ...json(body), isError: true };
    }
    if (!dryRun) {
      // The written row per section, and its fingerprint, so each section can
      // be checked on its own with get_write_history action: "verify".
      body.success = true;
      const data: Record<string, unknown> = {};
      const fingerprints: Record<string, string> = {};
      for (const s of sections) {
        const first = results[s][0] as { data?: unknown } | undefined;
        if (first?.data !== undefined) {
          data[s] = first.data;
          fingerprints[s] = fingerprint(first.data);
        }
      }
      body.data = data;
      body.write_fingerprints = fingerprints;
      body.verify = Object.fromEntries(sections.map((s) => {
        const t = UPDATE_SECTIONS[s].tables[0];
        return [s, { table: t, ...(t === "brand_kits" ? { record_id: kitId } : {}) }];
      }));
    }
    // Write-time lint (B6), warn only: one load of the kit's brand rules for
    // every linted section in the call.
    const linted = sections.filter((s) => (LINTED_SECTIONS as readonly string[]).includes(s));
    if (linted.length > 0) {
      const fields = Object.fromEntries(linted.map((s) => [
        s,
        Object.fromEntries(Object.entries(a[s] as Record<string, unknown>).filter(([k]) => !UNLINTED_SECTION_FIELDS.has(k))),
      ]));
      const warnings = await lintKitWrite(ctx.supabaseAdmin, kitId, fields, "mcp:update_brand_kit", { userId: ctx.userId });
      if (warnings.length > 0) {
        body.lint_warnings = warnings;
        body.lint_note = LINT_NOTE;
      }
    }
    return json(body);
  };
}

// ------------------------------------------------------------------ batch_call

function batchCallRouter(table: HandlerTable): ToolHandler {
  return async (ctx) => {
    const T = "batch_call";
    const ops = ctx.args.operations;
    if (Array.isArray(ops)) {
      for (let i = 0; i < ops.length; i++) {
        const op = ops[i] as { tool?: unknown; args?: unknown } | null;
        const tool = typeof op?.tool === "string" ? op.tool : null;
        if (!tool) continue; // the 2.x handler reports the shape error
        const field = `operations[${i}].tool`;
        if (V3_REPLACEMENTS[tool]) {
          return toolError(`operations[${i}]: '${tool}' was removed in Brand Kit OS MCP 3.0. Use ${V3_REPLACEMENTS[tool]}.`, { code: "validation_error", tool: T, field });
        }
        if (!BATCH_CALL_ROUTERS.has(tool)) {
          return toolError(`operations[${i}].tool '${tool}' is not allowed in batch_call. Allowed: ${[...BATCH_CALL_ROUTERS].sort().join(", ")}.`, { code: "validation_error", tool: T, field });
        }
        const args = (op?.args && typeof op.args === "object" ? op.args : {}) as Record<string, unknown>;
        const inner = resolveV3Inner(tool, args);
        if (inner && !BATCH_CALL_TOOLS.has(inner)) {
          const sel = V3_ROUTERS[tool].selector;
          return toolError(`operations[${i}]: ${tool} ${sel} "${String(args[sel])}" cannot run in batch_call; call it on its own.`, { code: "validation_error", tool: T, field: `operations[${i}].args.${sel}` });
        }
      }
    }
    return callInner(table, "batch_call", ctx, ctx.args);
  };
}

// ------------------------------------------------------------------ assembly

/** Every 3.0 write router, keyed by its advertised name. */
export function buildV3WriteHandlers(table: HandlerTable): HandlerTable {
  const out: HandlerTable = {};
  for (const name of Object.keys(V3_ROUTERS)) out[name] = makeRouter(name, table);
  out.update_brand_kit = updateBrandKitRouter(table);
  out.batch_call = batchCallRouter(table);
  out.review_records = (ctx) => callInner(table, "review_records", ctx, ctx.args);
  return out;
}
