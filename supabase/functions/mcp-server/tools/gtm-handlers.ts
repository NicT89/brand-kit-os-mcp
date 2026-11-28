/**
 * Go-to-market records: objections (with ICP/persona links and append-only
 * evidence), anti-slop writing rules, and per-persona attack angles.
 *
 * All three are plain kit-scoped tables, so the handlers share one generic
 * list/create/update/delete path driven by a per-table spec. Every write runs
 * the same gates as the rest of the server: section scope, kit membership,
 * MCP write permission, confirmation, and audit fields.
 *
 * Every write also honours the kit's validation mode (decision 2.3,
 * `_shared/gtm-provenance.ts`). In the default hybrid mode a write lands
 * directly only while the item is unreviewed; once a person has accepted or
 * edited it, the write is staged in `brand_kit_proposals` for them to approve
 * and is applied by `accept-field-proposals`. An agent never silently replaces
 * or deletes something a person signed off on.
 */
import type { ToolHandler, ToolHandlerContext, ToolHandlerResult } from "./types.ts";
import { toolError } from "../tool-errors.ts";
import { assertBrandKitMcpWriteAllowed, assertMcpWriteConfirmation, validateUuidParam } from "../validation.ts";
import { assertBrandKitSectionScope } from "../scope-gate.ts";
import type { BrandKitWriteSection } from "../../_shared/mcp-scopes.ts";
import { requireBrandKitReadAccess, jsonContent } from "./access-helpers.ts";
import { recordAuditFields } from "../audit.ts";
import type { WriteRoute } from "../../_shared/gtm-provenance.ts";
import { gtmRowProposal, routeGtmWrite, type GtmRowOperation } from "../../_shared/gtm-row-proposals.ts";
import { verbatimEvidenceError, verbatimLinkError } from "./objection-verbatim.ts";

export const OBJECTION_CATEGORY_VALUES = ["price", "timing", "trust", "competitor", "status_quo", "security", "need", "authority", "other"] as const;
// "email" added for Xurrent B4: a verbatim objection comes from a call, a review or an email.
export const EVIDENCE_SOURCE_VALUES = ["website", "social", "review", "call_log", "email", "support_ticket", "survey", "other"] as const;
export const ANTI_SLOP_RULE_TYPE_VALUES = ["banned_term", "ai_tell_phrase", "punctuation", "structure", "specificity", "guidance"] as const;
export const ATTACK_ANGLE_CHANNEL_VALUES = ["email", "linkedin", "reddit", "x", "call", "other"] as const;
export const ATTACK_ANGLE_STATUS_VALUES = ["hypothesis", "testing", "winner", "killed"] as const;
export const GTM_ORIGIN_VALUES = ["page_verbatim", "scrape_inferred", "ai_generated", "customer_stated", "operator_entered"] as const;
const SEVERITY_VALUES = ["hard", "soft"] as const;
/** Whose rule it is (Xurrent B7): the brand's own, or the operator's house style. */
export const RULE_OWNER_VALUES = ["brand", "operator"] as const;

export type FieldKind =
  | { kind: "text"; max?: number }
  | { kind: "enum"; values: readonly string[] }
  | { kind: "int"; min: number }
  | { kind: "uuid" }
  | { kind: "date" }
  | { kind: "text_array" }
  | { kind: "json_array" };

export interface TableSpec {
  table: string;
  section: BrandKitWriteSection;
  idArg: string;
  label: string;
  listTool: string;
  fields: Record<string, FieldKind>;
  required: string[];
  updatable: boolean;
}

export const ORIGIN: FieldKind = { kind: "enum", values: GTM_ORIGIN_VALUES };

export const OBJECTION_SPEC: TableSpec = {
  table: "brand_kit_objections",
  section: "audience",
  idArg: "objection_id",
  label: "Objection",
  listTool: "list_objections",
  updatable: true,
  required: ["objection_text"],
  fields: {
    objection_text: { kind: "text", max: 1000 },
    category: { kind: "enum", values: OBJECTION_CATEGORY_VALUES },
    response: { kind: "text", max: 4000 },
    landmine_question: { kind: "text", max: 1000 },
    proof_points: { kind: "json_array" },
    library_id: { kind: "uuid" },
    product_id: { kind: "uuid" },
    origin: ORIGIN,
    source_detail: { kind: "text", max: 2000 },
    as_of_date: { kind: "date" },
  },
};

export const OBJECTION_LINK_SPEC: TableSpec = {
  table: "brand_kit_objection_links",
  section: "audience",
  idArg: "link_id",
  label: "Objection link",
  listTool: "list_objections",
  updatable: false,
  required: ["objection_id", "target_type", "rationale"],
  fields: {
    objection_id: { kind: "uuid" },
    target_type: { kind: "enum", values: ["icp", "persona"] },
    company_profile_id: { kind: "uuid" },
    persona_id: { kind: "uuid" },
    rationale: { kind: "text", max: 2000 },
    verbatim: { kind: "text", max: 2000 },
    response_angle: { kind: "text", max: 2000 },
    origin: ORIGIN,
    as_of_date: { kind: "date" },
  },
};

export const OBJECTION_EVIDENCE_SPEC: TableSpec = {
  table: "brand_kit_objection_evidence",
  section: "audience",
  idArg: "evidence_id",
  label: "Objection evidence",
  listTool: "list_objections",
  updatable: false,
  required: ["objection_id", "excerpt", "source_type"],
  fields: {
    objection_id: { kind: "uuid" },
    excerpt: { kind: "text", max: 4000 },
    source_type: { kind: "enum", values: EVIDENCE_SOURCE_VALUES },
    source_url: { kind: "text", max: 2000 },
    occurred_at: { kind: "date" },
    origin: ORIGIN,
  },
};

export const ANTI_SLOP_SPEC: TableSpec = {
  table: "brand_kit_anti_slop_rules",
  section: "governance",
  idArg: "rule_id",
  label: "Anti-slop rule",
  listTool: "list_anti_slop_rules",
  updatable: true,
  required: ["rule_type", "value"],
  fields: {
    rule_type: { kind: "enum", values: ANTI_SLOP_RULE_TYPE_VALUES },
    value: { kind: "text", max: 500 },
    replacement: { kind: "text", max: 500 },
    reason: { kind: "text", max: 2000 },
    severity: { kind: "enum", values: SEVERITY_VALUES },
    limit_count: { kind: "int", min: 0 },
    every_n_paragraphs: { kind: "int", min: 1 },
    platforms: { kind: "text_array" },
    owner: { kind: "enum", values: RULE_OWNER_VALUES },
    origin: ORIGIN,
    source_detail: { kind: "text", max: 2000 },
    as_of_date: { kind: "date" },
  },
};

export const ATTACK_ANGLE_SPEC: TableSpec = {
  table: "brand_kit_attack_angles",
  section: "audience",
  idArg: "angle_id",
  label: "Attack angle",
  listTool: "list_attack_angles",
  updatable: true,
  required: ["pain", "opener_angle"],
  fields: {
    persona_id: { kind: "uuid" },
    pain: { kind: "text", max: 2000 },
    opener_angle: { kind: "text", max: 2000 },
    channel: { kind: "enum", values: ATTACK_ANGLE_CHANNEL_VALUES },
    status: { kind: "enum", values: ATTACK_ANGLE_STATUS_VALUES },
    evidence: { kind: "text", max: 4000 },
    copy_frame_notes: { kind: "text", max: 4000 },
    kill_or_win_date: { kind: "date" },
    origin: ORIGIN,
    source_detail: { kind: "text", max: 2000 },
    as_of_date: { kind: "date" },
  },
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}/;

/** Validates and normalizes the spec's fields from tool args. Pure; exported for tests. */
export function buildRowFromArgs(
  spec: TableSpec,
  args: Record<string, unknown>,
  mode: "create" | "update",
): { row: Record<string, unknown> } | { error: string } {
  const row: Record<string, unknown> = {};
  for (const [name, kind] of Object.entries(spec.fields)) {
    if (!(name in args)) continue;
    const raw = args[name];
    if (raw === null) {
      if (spec.required.includes(name)) return { error: `${name} cannot be null` };
      row[name] = kind.kind === "json_array" ? [] : null;
      continue;
    }
    switch (kind.kind) {
      case "text": {
        if (typeof raw !== "string") return { error: `${name} must be a string` };
        const v = raw.trim();
        if (kind.max && v.length > kind.max) return { error: `${name} is longer than ${kind.max} characters` };
        row[name] = v || null;
        break;
      }
      case "enum":
        if (typeof raw !== "string" || !kind.values.includes(raw)) {
          return { error: `${name} must be one of: ${kind.values.join(", ")}` };
        }
        row[name] = raw;
        break;
      case "int": {
        const n = typeof raw === "number" ? raw : Number(raw);
        if (!Number.isInteger(n) || n < kind.min) return { error: `${name} must be a whole number of at least ${kind.min}` };
        row[name] = n;
        break;
      }
      case "uuid":
        if (typeof raw !== "string" || !UUID_RE.test(raw)) return { error: `${name} must be a UUID` };
        row[name] = raw;
        break;
      case "date":
        if (typeof raw !== "string" || !DATE_RE.test(raw)) return { error: `${name} must be a date like 2026-10-08` };
        row[name] = raw;
        break;
      case "text_array":
        if (!Array.isArray(raw) || raw.some((x) => typeof x !== "string")) return { error: `${name} must be a list of strings` };
        row[name] = raw.map((x) => (x as string).trim()).filter(Boolean);
        break;
      case "json_array":
        if (!Array.isArray(raw)) return { error: `${name} must be a list` };
        row[name] = raw;
        break;
    }
  }
  if (mode === "create") {
    for (const r of spec.required) {
      if (row[r] === undefined || row[r] === null) return { error: `${r} is required` };
    }
  } else if (Object.keys(row).length === 0) {
    return { error: `Pass at least one field to change: ${Object.keys(spec.fields).join(", ")}` };
  }
  return { row };
}

/** Banned terms that also appear in preferred terminology. Pure; exported for tests. */
export function bannedTermConflicts(value: string, preferredTerminology: unknown): boolean {
  const v = value.trim().toLowerCase();
  if (!v) return false;
  // Archived preferred terms are not in force, so they cannot conflict.
  const list = Array.isArray(preferredTerminology)
    ? preferredTerminology.filter((item) => !(item && typeof item === "object" && (item as { archived_at?: unknown }).archived_at))
    : preferredTerminology && typeof preferredTerminology === "object" && Array.isArray((preferredTerminology as { preferred?: unknown }).preferred)
      ? (preferredTerminology as { preferred: unknown[] }).preferred
      : [];
  return list.some((item) => {
    const term = typeof item === "string" ? item : item && typeof item === "object" ? String((item as { term?: unknown }).term ?? "") : "";
    const t = term.trim().toLowerCase();
    return t !== "" && (t === v || t.includes(v));
  });
}

type AuditFn = typeof recordAuditFields;

export async function writeGates(ctx: ToolHandlerContext, spec: TableSpec): Promise<{ kitId: string } | ToolHandlerResult> {
  const scopeDenied = assertBrandKitSectionScope(ctx.scopes, spec.section);
  if (scopeDenied) return scopeDenied;
  const kitId = String(ctx.args.brand_kit_id ?? "");
  const read = await requireBrandKitReadAccess(kitId, ctx.userId, ctx.supabaseAdmin);
  if (read) return read;
  const write = await assertBrandKitMcpWriteAllowed(kitId, ctx.userId, ctx.supabaseAdmin);
  if (write) return write;
  const confirm = await assertMcpWriteConfirmation(ctx.args, ctx.userId, ctx.supabaseAdmin);
  if (confirm) return confirm;
  return { kitId };
}

export const isGateResult = (v: { kitId: string } | ToolHandlerResult): v is ToolHandlerResult => !("kitId" in v);

async function ensureOwnedRow(ctx: ToolHandlerContext, table: string, id: string, kitId: string) {
  const { data } = await ctx.supabaseAdmin.from(table).select("*").eq("id", id).eq("brand_kit_id", kitId).maybeSingle();
  return data as Record<string, unknown> | null;
}

/** Checks that referenced ids belong to the same kit, so links can't cross kits. */
async function checkReferences(ctx: ToolHandlerContext, kitId: string, row: Record<string, unknown>): Promise<ToolHandlerResult | null> {
  const refs: Array<[string, string]> = [
    ["objection_id", "brand_kit_objections"],
    ["persona_id", "brand_kit_target_audience"],
    ["company_profile_id", "brand_kit_company_profiles"],
    ["product_id", "brand_kit_products"],
    ["competitor_id", "brand_kit_competitors"],
  ];
  for (const [col, table] of refs) {
    const id = row[col];
    if (typeof id !== "string") continue;
    const found = await ensureOwnedRow(ctx, table, id, kitId);
    if (!found) {
      return toolError(`${col} does not belong to this brand kit`, {
        code: "not_found",
        recovery: "Read the kit's records first and pass an id from the same brand kit.",
      });
    }
  }
  return null;
}

async function kitWriteRoute(ctx: ToolHandlerContext, kitId: string, before: Record<string, unknown> | null): Promise<WriteRoute> {
  const { data } = await ctx.supabaseAdmin.from("brand_kits").select("validation_mode").eq("id", kitId).maybeSingle();
  return routeGtmWrite(data?.validation_mode, before);
}

/**
 * Stage a write for review instead of applying it. A newer proposal for the
 * same row supersedes an older pending one, so the queue holds one decision
 * per row rather than a stack of drafts.
 */
async function proposeRow(
  ctx: ToolHandlerContext,
  spec: TableSpec,
  audit: AuditFn,
  op: GtmRowOperation,
  kitId: string,
  before: Record<string, unknown> | null,
  values: Record<string, unknown>,
  tool: string,
): Promise<ToolHandlerResult> {
  const rowId = before ? String(before.id) : null;
  const p = gtmRowProposal(op, spec.table, rowId, values, before);
  const proposal = {
    brand_kit_id: kitId,
    target_table: p.targetTable,
    target_row_id: p.targetRowId,
    target_field: p.targetField,
    proposed_value: p.proposedValue,
    previous_value: before,
    source: "mcp",
    source_detail: tool,
  };
  const why = before
    ? `This ${spec.label.toLowerCase()} was already reviewed by a person, so the change waits for their approval.`
    : `This brand kit reviews every change before it lands, so the new ${spec.label.toLowerCase()} waits for approval.`;

  if (ctx.args.dry_run === true) {
    await audit(ctx.supabaseAdmin, ctx.requestId, { operation: "create", resource_type: "brand_kit_proposals", after_state: proposal, was_dry_run: true });
    return jsonContent({ dry_run: true, routed_to_review: true, message: `Preview only. ${why}`, will_propose: proposal });
  }
  if (rowId) {
    const { error: supersedeError } = await ctx.supabaseAdmin
      .from("brand_kit_proposals")
      .update({ status: "superseded" })
      .eq("brand_kit_id", kitId)
      .eq("target_table", spec.table)
      .eq("target_row_id", rowId)
      .eq("status", "pending");
    if (supersedeError) return toolError(`Database error: ${supersedeError.message}`, { code: "db_error", retryable: true });
  }
  const { data, error } = await ctx.supabaseAdmin.from("brand_kit_proposals").insert(proposal).select("id").single();
  if (error) return toolError(`Could not stage the change for review: ${error.message}`, { code: "db_error", retryable: true });
  await audit(ctx.supabaseAdmin, ctx.requestId, { operation: "create", resource_type: "brand_kit_proposals", resource_id: data.id, after_state: proposal, was_dry_run: false });
  return jsonContent({
    success: true,
    routed_to_review: true,
    proposal_id: data.id,
    message: `${why} Nothing in ${spec.table} changed yet. Tell the user it is in their review queue.`,
  });
}

/** Shared with competitor-outcome-handlers.ts, which reuses this path for win and loss reasons. */
export async function createRow(ctx: ToolHandlerContext, spec: TableSpec, audit: AuditFn, tool: string): Promise<ToolHandlerResult> {
  const gate = await writeGates(ctx, spec);
  if (isGateResult(gate)) return gate;
  const built = buildRowFromArgs(spec, ctx.args, "create");
  if ("error" in built) return toolError(built.error, { code: "validation_error", recovery: "Fix the argument and call again." });
  const row: Record<string, unknown> = { ...built.row, brand_kit_id: gate.kitId };
  if (spec.fields.origin && !row.origin) row.origin = "ai_generated";

  if (spec === OBJECTION_LINK_SPEC) {
    const icp = row.target_type === "icp";
    if (icp ? !row.company_profile_id || row.persona_id : !row.persona_id || row.company_profile_id) {
      return toolError(icp ? "target_type icp needs company_profile_id and no persona_id" : "target_type persona needs persona_id and no company_profile_id", {
        code: "validation_error",
        recovery: "Pass exactly one target id that matches target_type.",
      });
    }
  }
  const refError = await checkReferences(ctx, gate.kitId, row);
  if (refError) return refError;
  // Xurrent B4: "verbatim" only through call, review or email evidence.
  const verbatimError = spec === OBJECTION_EVIDENCE_SPEC ? verbatimEvidenceError(row)
    : spec === OBJECTION_LINK_SPEC ? await verbatimLinkError(ctx.supabaseAdmin, gate.kitId, row) : null;
  if (verbatimError) return toolError(verbatimError, { code: "validation_error", recovery: "Fix the argument and call again." });

  if (spec === ANTI_SLOP_SPEC && row.rule_type === "banned_term") {
    const { data: expr } = await ctx.supabaseAdmin.from("brand_kit_expression").select("preferred_terminology").eq("brand_kit_id", gate.kitId).maybeSingle();
    row.conflict_flag = bannedTermConflicts(String(row.value), expr?.preferred_terminology);
  }

  if ((await kitWriteRoute(ctx, gate.kitId, null)) === "propose") {
    return await proposeRow(ctx, spec, audit, "create", gate.kitId, null, row, tool);
  }

  if (ctx.args.dry_run === true) {
    await audit(ctx.supabaseAdmin, ctx.requestId, { operation: "create", resource_type: spec.table, after_state: row, was_dry_run: true });
    return jsonContent({ dry_run: true, message: `Preview only. ${spec.label} not saved.`, will_create: row });
  }
  const { data, error } = await ctx.supabaseAdmin.from(spec.table).insert(row).select().single();
  if (error) {
    const dup = String(error.code) === "23505";
    return toolError(dup ? `This ${spec.label.toLowerCase()} already exists` : `Database error: ${error.message}`, {
      code: dup ? "validation_error" : "db_error",
      retryable: !dup,
      recovery: dup ? `Call ${spec.listTool} to find the existing record.` : undefined,
    });
  }
  await audit(ctx.supabaseAdmin, ctx.requestId, { operation: "create", resource_type: spec.table, resource_id: data.id, after_state: data, was_dry_run: false });
  const warnings = row.conflict_flag === true ? ["This banned term also appears in preferred_terminology. Resolve the contradiction with the user."] : undefined;
  return jsonContent({ success: true, data, ...(warnings ? { warnings } : {}) });
}

async function updateRow(ctx: ToolHandlerContext, spec: TableSpec, audit: AuditFn, tool: string): Promise<ToolHandlerResult> {
  const gate = await writeGates(ctx, spec);
  if (isGateResult(gate)) return gate;
  const idRes = validateUuidParam(ctx.args[spec.idArg], spec.idArg);
  if (!("ok" in idRes)) return idRes;
  const before = await ensureOwnedRow(ctx, spec.table, idRes.value, gate.kitId);
  if (!before) return toolError(`${spec.label} not found in this brand kit`, { code: "not_found", recovery: `Call ${spec.listTool} to find the id.` });
  const built = buildRowFromArgs(spec, ctx.args, "update");
  if ("error" in built) return toolError(built.error, { code: "validation_error", recovery: "Fix the argument and call again." });
  // "edited" means a person corrected the item. An agent's change is new
  // content nobody has checked yet, so it is unreviewed until someone does.
  const patch: Record<string, unknown> = { ...built.row, review_state: "unreviewed" };
  const refError = await checkReferences(ctx, gate.kitId, patch);
  if (refError) return refError;
  if (spec === ANTI_SLOP_SPEC && (patch.value !== undefined || patch.rule_type !== undefined)) {
    const type = patch.rule_type ?? before.rule_type;
    const value = String(patch.value ?? before.value);
    if (type === "banned_term") {
      const { data: expr } = await ctx.supabaseAdmin.from("brand_kit_expression").select("preferred_terminology").eq("brand_kit_id", gate.kitId).maybeSingle();
      patch.conflict_flag = bannedTermConflicts(value, expr?.preferred_terminology);
    } else {
      patch.conflict_flag = false;
    }
  }
  if ((await kitWriteRoute(ctx, gate.kitId, before)) === "propose") {
    const { review_state: _ignored, ...proposed } = patch;
    return await proposeRow(ctx, spec, audit, "update", gate.kitId, before, proposed, tool);
  }
  if (ctx.args.dry_run === true) {
    await audit(ctx.supabaseAdmin, ctx.requestId, { operation: "update", resource_type: spec.table, resource_id: idRes.value, before_state: before, after_state: { ...before, ...patch }, was_dry_run: true });
    return jsonContent({ dry_run: true, message: `Preview only. ${spec.label} not changed.`, before, after: { ...before, ...patch } });
  }
  const { data, error } = await ctx.supabaseAdmin.from(spec.table).update(patch).eq("id", idRes.value).eq("brand_kit_id", gate.kitId).select().single();
  if (error) return toolError(`Database error: ${error.message}`, { code: "db_error", retryable: true });
  await audit(ctx.supabaseAdmin, ctx.requestId, { operation: "update", resource_type: spec.table, resource_id: idRes.value, before_state: before, after_state: data, was_dry_run: false });
  return jsonContent({ success: true, data });
}

export async function deleteRow(ctx: ToolHandlerContext, spec: TableSpec, audit: AuditFn, tool: string): Promise<ToolHandlerResult> {
  const gate = await writeGates(ctx, spec);
  if (isGateResult(gate)) return gate;
  const idRes = validateUuidParam(ctx.args[spec.idArg], spec.idArg);
  if (!("ok" in idRes)) return idRes;
  const before = await ensureOwnedRow(ctx, spec.table, idRes.value, gate.kitId);
  if (!before) return toolError(`${spec.label} not found in this brand kit`, { code: "not_found", recovery: `Call ${spec.listTool} to find the id.` });
  if ((await kitWriteRoute(ctx, gate.kitId, before)) === "propose") {
    return await proposeRow(ctx, spec, audit, "delete", gate.kitId, before, {}, tool);
  }
  if (ctx.args.dry_run === true) {
    await audit(ctx.supabaseAdmin, ctx.requestId, { operation: "delete", resource_type: spec.table, resource_id: idRes.value, before_state: before, after_state: null, was_dry_run: true });
    return jsonContent({ dry_run: true, message: "Preview only. Nothing deleted. Call again with confirm: true to delete.", will_delete: before });
  }
  const { error } = await ctx.supabaseAdmin.from(spec.table).delete().eq("id", idRes.value).eq("brand_kit_id", gate.kitId);
  if (error) return toolError(`Database error: ${error.message}`, { code: "db_error", retryable: true });
  await audit(ctx.supabaseAdmin, ctx.requestId, { operation: "delete", resource_type: spec.table, resource_id: idRes.value, before_state: before, after_state: null, was_dry_run: false });
  return jsonContent({ success: true, deleted: { id: idRes.value, resource: spec.table } });
}

async function readKit(ctx: ToolHandlerContext): Promise<{ kitId: string } | ToolHandlerResult> {
  const kitId = String(ctx.args.brand_kit_id ?? "");
  const gate = await requireBrandKitReadAccess(kitId, ctx.userId, ctx.supabaseAdmin);
  return gate ?? { kitId };
}

export const gtmHandlers: Record<string, ToolHandler> = {
  list_objection_library: async (ctx) => {
    const { data, error } = await ctx.supabaseAdmin.from("objection_library").select("id, objection, category, typical_level, why_buyers_raise_it").order("category").order("objection");
    if (error) return toolError(error.message, { code: "internal_error", retryable: true });
    return jsonContent({ objections: data ?? [], count: data?.length ?? 0 });
  },

  list_objections: async (ctx) => {
    const r = await readKit(ctx);
    if (isGateResult(r)) return r;
    const [obj, links, ev] = await Promise.all([
      ctx.supabaseAdmin.from("brand_kit_objections").select("*").eq("brand_kit_id", r.kitId).is("archived_at", null).eq("exclude_from_agent_context", false).order("created_at"),
      ctx.supabaseAdmin.from("brand_kit_objection_links").select("*").eq("brand_kit_id", r.kitId),
      ctx.supabaseAdmin.from("brand_kit_objection_evidence").select("*").eq("brand_kit_id", r.kitId).order("created_at", { ascending: false }),
    ]);
    const err = obj.error ?? links.error ?? ev.error;
    if (err) return toolError(err.message, { code: "internal_error", retryable: true });
    type Row = Record<string, unknown>;
    const objections = ((obj.data ?? []) as Row[]).map((o) => ({
      ...o,
      links: ((links.data ?? []) as Row[]).filter((l) => l.objection_id === o.id),
      evidence: ((ev.data ?? []) as Row[]).filter((e) => e.objection_id === o.id),
    }));
    return jsonContent({ objections, count: objections.length });
  },

  create_objection: async (ctx) => {
    return await createRow(ctx, OBJECTION_SPEC, recordAuditFields, "create_objection");
  },
  update_objection: async (ctx) => {
    return await updateRow(ctx, OBJECTION_SPEC, recordAuditFields, "update_objection");
  },
  delete_objection: async (ctx) => {
    return await deleteRow(ctx, OBJECTION_SPEC, recordAuditFields, "delete_objection");
  },
  create_objection_link: async (ctx) => {
    return await createRow(ctx, OBJECTION_LINK_SPEC, recordAuditFields, "create_objection_link");
  },
  delete_objection_link: async (ctx) => {
    return await deleteRow(ctx, OBJECTION_LINK_SPEC, recordAuditFields, "delete_objection_link");
  },
  // Evidence is append-only: no update or delete tool on purpose.
  create_objection_evidence: async (ctx) => {
    return await createRow(ctx, OBJECTION_EVIDENCE_SPEC, recordAuditFields, "create_objection_evidence");
  },

  list_anti_slop_rules: async (ctx) => {
    const r = await readKit(ctx);
    if (isGateResult(r)) return r;
    const { data, error } = await ctx.supabaseAdmin.from("brand_kit_anti_slop_rules").select("*").eq("brand_kit_id", r.kitId).is("archived_at", null).eq("exclude_from_agent_context", false).neq("review_state", "rejected").order("rule_type");
    if (error) return toolError(error.message, { code: "internal_error", retryable: true });
    return jsonContent({ rules: data ?? [], count: data?.length ?? 0, note: "severity hard = never break; soft = default you may deviate from with a stated reason." });
  },
  create_anti_slop_rule: async (ctx) => {
    return await createRow(ctx, ANTI_SLOP_SPEC, recordAuditFields, "create_anti_slop_rule");
  },
  update_anti_slop_rule: async (ctx) => {
    return await updateRow(ctx, ANTI_SLOP_SPEC, recordAuditFields, "update_anti_slop_rule");
  },
  delete_anti_slop_rule: async (ctx) => {
    return await deleteRow(ctx, ANTI_SLOP_SPEC, recordAuditFields, "delete_anti_slop_rule");
  },

  list_attack_angles: async (ctx) => {
    const r = await readKit(ctx);
    if (isGateResult(r)) return r;
    let q = ctx.supabaseAdmin.from("brand_kit_attack_angles").select("*").eq("brand_kit_id", r.kitId).is("archived_at", null).eq("exclude_from_agent_context", false).order("created_at");
    if (typeof ctx.args.persona_id === "string") q = q.eq("persona_id", ctx.args.persona_id);
    if (typeof ctx.args.status === "string") q = q.eq("status", ctx.args.status);
    const { data, error } = await q;
    if (error) return toolError(error.message, { code: "internal_error", retryable: true });
    return jsonContent({ attack_angles: data ?? [], count: data?.length ?? 0 });
  },
  create_attack_angle: async (ctx) => {
    return await createRow(ctx, ATTACK_ANGLE_SPEC, recordAuditFields, "create_attack_angle");
  },
  update_attack_angle: async (ctx) => {
    return await updateRow(ctx, ATTACK_ANGLE_SPEC, recordAuditFields, "update_attack_angle");
  },
  delete_attack_angle: async (ctx) => {
    return await deleteRow(ctx, ATTACK_ANGLE_SPEC, recordAuditFields, "delete_attack_angle");
  },
};
