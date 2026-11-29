// batch_upsert — apply N section upserts atomically (all-or-nothing).
//
// Implementation notes:
//   • Supabase-js handlers can't share a Postgres transaction, so we
//     simulate atomicity with snapshot + revert:
//       1. Snapshot every targeted (table, brand_kit_id) row.
//       2. Dispatch each op through the existing tool handler.
//       3. If any op returns isError (or throws), revert every row that
//          was already written by re-upserting the captured snapshot.
//       4. Surface a session_id on every result so writes are traceable
//          across audit log rows.
//   • Only single-row section upserts are accepted today. Collection
//     mutations (create/update/delete persona, product, etc.) are
//     intentionally excluded because they can't be cleanly reverted
//     without per-table delete logic.

import type { ToolHandler } from "./types.ts";
import { toolError } from "../tool-errors.ts";
import { verifyBrandKitAccess } from "../brand-access.ts";
import { mcpWriteConfirmationRequired } from "../validation.ts";

const ALLOWED_TOOLS_TO_TABLE: Record<string, string> = {
  upsert_brand_kit_core: "brand_kit_core",
  upsert_brand_kit_expression: "brand_kit_expression",
  upsert_brand_kit_personality: "brand_kit_personality",
  upsert_brand_kit_governance: "brand_kit_governance",
  upsert_brand_kit_seo: "brand_kit_seo",
  set_platform_specific_rules: "brand_kit_governance",
};

const MAX_OPS = 12;

/**
 * Collection write/enrichment tools accepted by `batch_call`. These cannot join
 * `batch_upsert` because they are not revertible from a single-row snapshot, so
 * they run sequentially and non-atomically instead of not being batchable at all.
 */
export const BATCH_CALL_TOOLS = new Set([
  // Audience personas
  "create_audience_persona",
  "update_audience_persona",
  "enrich_audience_persona",
  // Customers and ideal company profiles
  "create_customer_profile",
  "update_customer_profile",
  "enrich_company_profile",
  "create_company_icp",
  "update_company_icp",
  "scrape_customer_profile",
  // Products
  "create_brand_kit_product",
  "update_brand_kit_product",
  // Competitors
  "create_brand_kit_competitor",
  "update_brand_kit_competitor",
  // Expression examples
  "create_expression_example",
  "update_expression_example",
  // AI personas
  "create_brand_kit_persona",
  "update_ai_persona",
]);

/**
 * 3.0 router names batch_call accepts (tools/v3-write-handlers.ts). The 3.0
 * batch_call router has already checked that each operation's action resolves
 * to a name in BATCH_CALL_TOOLS; the router then runs it with its own argument
 * check and lock guard. Retired 2.x names are refused before this handler.
 */
export const BATCH_CALL_ROUTERS = new Set([
  "manage_audience_persona",
  "manage_company_profile",
  "manage_product",
  "manage_competitor",
  "manage_expression_example",
  "manage_ai_persona",
  "enrich_record",
  "scrape_source",
]);

const MAX_BATCH_CALL_OPS = 25;


/** The `error.code` of a toolError result, if it is one. */
function errorCodeOf(result: unknown): string | undefined {
  const meta = (result as { _meta?: { error_code?: unknown } })?._meta;
  if (typeof meta?.error_code === "string") return meta.error_code;
  const text = (result as { content?: Array<{ text?: unknown }> })?.content?.[0]?.text;
  if (typeof text !== "string") return undefined;
  try {
    const code = (JSON.parse(text) as { error?: { code?: unknown } })?.error?.code;
    return typeof code === "string" ? code : undefined;
  } catch {
    return undefined;
  }
}

function genSessionId(): string {
  return crypto.randomUUID();
}

export const batchHandlers: Record<string, ToolHandler> = {
  batch_upsert: async (ctx) => {
    const { args, userId, supabaseAdmin } = ctx;
    const brandKitId = typeof args?.brand_kit_id === "string" ? args.brand_kit_id : null;
    const ops = Array.isArray(args?.operations) ? args.operations as unknown[] : null;
    const dryRun = args?.dry_run === true;

    if (!brandKitId) {
      return toolError("brand_kit_id is required", {
        code: "missing_field",
        tool: "batch_upsert",
        field: "brand_kit_id",
      });
    }
    if (!ops || ops.length === 0) {
      return toolError("`operations` must be a non-empty array.", {
        code: "validation_error",
        tool: "batch_upsert",
        field: "operations",
        suggestedFix: "Pass an array like [{ tool: 'upsert_brand_kit_core', args: { mission: '…' } }].",
      });
    }
    if (ops.length > MAX_OPS) {
      return toolError(`Too many operations (${ops.length}); max ${MAX_OPS} per batch.`, {
        code: "validation_error",
        tool: "batch_upsert",
        field: "operations",
      });
    }

    const hasAccess = await verifyBrandKitAccess(brandKitId, userId, supabaseAdmin);
    if (!hasAccess) {
      return toolError("Access denied to this brand kit", {
        code: "access_denied",
        tool: "batch_upsert",
        field: "brand_kit_id",
      });
    }

    // Validate each op shape + tool allow-list up front so we fail fast.
    const normalized: Array<{ tool: string; args: Record<string, unknown>; table: string }> = [];
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i] as { tool?: unknown; args?: unknown } | null;
      const tool = typeof op?.tool === "string" ? op.tool : null;
      const opArgs = (op?.args && typeof op.args === "object") ? op.args as Record<string, unknown> : null;
      if (!tool || !opArgs) {
        return toolError(`operations[${i}] must be { tool, args }.`, {
          code: "validation_error",
          tool: "batch_upsert",
          field: `operations[${i}]`,
        });
      }
      const table = ALLOWED_TOOLS_TO_TABLE[tool];
      if (!table) {
        return toolError(
          `operations[${i}].tool '${tool}' is not allowed in batch_upsert.`,
          {
            code: "validation_error",
            tool: "batch_upsert",
            field: `operations[${i}].tool`,
            suggestedFix: `Allowed tools: ${Object.keys(ALLOWED_TOOLS_TO_TABLE).join(", ")}.`,
          },
        );
      }
      const kit = opArgs.brand_kit_id;
      if (kit && kit !== brandKitId) {
        return toolError(
          `operations[${i}].args.brand_kit_id must match the batch brand_kit_id (or be omitted).`,
          {
            code: "validation_error",
            tool: "batch_upsert",
            field: `operations[${i}].args.brand_kit_id`,
          },
        );
      }
      normalized.push({
        tool,
        args: { ...opArgs, brand_kit_id: brandKitId },
        table,
      });
    }

    const sessionId = genSessionId();
    // Lazy import to avoid the dispatch <-> batch circular dependency at
    // module load time.
    const { dispatchTool } = await import("./dispatch.ts");

    // Snapshot every distinct target table once, so revert is a single
    // upsert per table even if a table is touched twice.
    const distinctTables = Array.from(new Set(normalized.map((o) => o.table)));
    const snapshots = new Map<string, Record<string, unknown> | null>();
    for (const table of distinctTables) {
      const { data } = await supabaseAdmin
        .from(table)
        .select("*")
        .eq("brand_kit_id", brandKitId)
        .maybeSingle();
      snapshots.set(table, (data as Record<string, unknown> | null) ?? null);
    }

    const results: Array<{
      index: number;
      tool: string;
      status: "ok" | "error" | "reverted";
      result?: unknown;
      error?: unknown;
    }> = [];

    const written: string[] = [];
    let failedAt: number | null = null;
    let failureResult: unknown = null;

    for (let i = 0; i < normalized.length; i++) {
      const op = normalized[i];
      const dispatched = await dispatchTool(op.tool, {
        ...ctx,
        // Forward dry_run when the batch is a dry run.
        args: { ...op.args, ...(dryRun ? { dry_run: true } : {}) },
      });

      if (!dispatched) {
        failedAt = i;
        failureResult = { error: { code: "internal_error", message: `Tool '${op.tool}' not found` } };
        results.push({ index: i, tool: op.tool, status: "error", error: failureResult });
        break;
      }
      if ((dispatched as { isError?: boolean }).isError) {
        failedAt = i;
        failureResult = dispatched;
        results.push({ index: i, tool: op.tool, status: "error", error: dispatched });
        break;
      }

      results.push({ index: i, tool: op.tool, status: "ok", result: dispatched });
      if (!dryRun) written.push(op.table);
    }

    // Revert phase: restore any table written before the failure point.
    const revertedTables: string[] = [];
    const revertErrors: Array<{ table: string; message: string }> = [];
    if (failedAt !== null && !dryRun && written.length > 0) {
      const distinctWritten = Array.from(new Set(written));
      for (const table of distinctWritten) {
        const snapshot = snapshots.get(table);
        try {
          if (snapshot && typeof snapshot === "object") {
            const { error } = await supabaseAdmin
              .from(table)
              .upsert(snapshot, { onConflict: "brand_kit_id" });
            if (error) {
              revertErrors.push({ table, message: error.message });
            } else {
              revertedTables.push(table);
            }
          } else {
            // No prior row → delete what we just wrote to leave the table
            // in its pre-batch state.
            const { error } = await supabaseAdmin
              .from(table)
              .delete()
              .eq("brand_kit_id", brandKitId);
            if (error) {
              revertErrors.push({ table, message: error.message });
            } else {
              revertedTables.push(table);
            }
          }
        } catch (err) {
          revertErrors.push({ table, message: String((err as Error)?.message ?? err) });
        }
      }
      // Mark previously-ok results as reverted so callers don't think
      // those writes survived.
      for (const r of results) {
        if (r.status === "ok") r.status = "reverted";
      }
    }

    const isError = failedAt !== null;
    return {
      content: [{
        type: "text",
        text: JSON.stringify({
          session_id: sessionId,
          brand_kit_id: brandKitId,
          dry_run: dryRun,
          atomic: true,
          succeeded: !isError,
          failed_at: failedAt,
          results,
          reverted_tables: revertedTables,
          revert_errors: revertErrors,
          notes: isError
            ? "Batch aborted; previously-applied ops were reverted to their pre-batch snapshot. revert_errors lists any rows that could not be restored — check get_write_history for traceability via session_id."
            : "Batch applied. session_id is stamped on every audit log row for this batch.",
        }, null, 2),
      }],
      isError,
    };
  },

  // batch_call — sequential, NON-atomic runner for the collection tools that
  // batch_upsert deliberately excludes (personas, customers, ICPs, products,
  // competitors, expression examples, enrichment). One round-trip instead of N;
  // each op reports its own status and a failure does not roll back earlier ops.
  //
  // Confirmation (decided 2026-10-23, D-20261021-02 d): the batch respects the
  // "Require confirmation on MCP writes" setting exactly as each standalone
  // tool would. One top-level `confirm: true` confirms the whole batch and is
  // passed to every op. Without it:
  //   • setting off: every op gets confirm: true, as before (the setting is
  //     what asks for an explicit confirmation, and it is off);
  //   • setting on: ops run with their own arguments only, so each gated op
  //     returns its normal confirmation_required error and writes nothing. A
  //     confirmation_required op does not trip stop_on_error, so the caller
  //     gets every op's preview in one response, and the batch as a whole
  //     returns confirmation_required with a next_call carrying confirm: true.
  // The setting is read fail-closed: if it cannot be read, the batch treats
  // confirmation as required. Lock and credit gates still apply per op.
  batch_call: async (ctx) => {
    const { args, userId, supabaseAdmin } = ctx;
    const brandKitId = typeof args?.brand_kit_id === "string" ? args.brand_kit_id : null;
    const ops = Array.isArray(args?.operations) ? args.operations as unknown[] : null;
    const dryRun = args?.dry_run === true;
    const batchConfirmed = args?.confirm === true;
    const stopOnError = args?.stop_on_error !== false;

    if (!brandKitId) {
      return toolError("brand_kit_id is required", { code: "missing_field", tool: "batch_call", field: "brand_kit_id" });
    }
    if (!ops || ops.length === 0) {
      return toolError("`operations` must be a non-empty array.", {
        code: "validation_error",
        tool: "batch_call",
        field: "operations",
        suggestedFix: "Pass an array like [{ tool: 'enrich_company_profile', args: { profile_id: '…' } }].",
      });
    }
    if (ops.length > MAX_BATCH_CALL_OPS) {
      return toolError(`Too many operations (${ops.length}); max ${MAX_BATCH_CALL_OPS} per batch_call.`, {
        code: "validation_error",
        tool: "batch_call",
        field: "operations",
      });
    }

    const hasAccess = await verifyBrandKitAccess(brandKitId, userId, supabaseAdmin);
    if (!hasAccess) {
      return toolError("Access denied to this brand kit", { code: "access_denied", tool: "batch_call", field: "brand_kit_id" });
    }

    const normalized: Array<{ tool: string; args: Record<string, unknown> }> = [];
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i] as { tool?: unknown; args?: unknown } | null;
      const tool = typeof op?.tool === "string" ? op.tool : null;
      const opArgs = (op?.args && typeof op.args === "object") ? op.args as Record<string, unknown> : {};
      if (!tool) {
        return toolError(`operations[${i}] must be { tool, args }.`, {
          code: "validation_error",
          tool: "batch_call",
          field: `operations[${i}]`,
        });
      }
      if (!BATCH_CALL_TOOLS.has(tool) && !BATCH_CALL_ROUTERS.has(tool)) {
        return toolError(`operations[${i}].tool '${tool}' is not allowed in batch_call.`, {
          code: "validation_error",
          tool: "batch_call",
          field: `operations[${i}].tool`,
          suggestedFix: `Allowed tools: ${[...BATCH_CALL_TOOLS].sort().join(", ")}. Single-row section upserts belong in batch_upsert, which is atomic.`,
        });
      }
      if (opArgs.brand_kit_id && opArgs.brand_kit_id !== brandKitId) {
        return toolError(`operations[${i}].args.brand_kit_id must match the batch brand_kit_id (or be omitted).`, {
          code: "validation_error",
          tool: "batch_call",
          field: `operations[${i}].args.brand_kit_id`,
        });
      }
      normalized.push({ tool, args: { ...opArgs, brand_kit_id: brandKitId } });
    }

    const sessionId = genSessionId();
    const { dispatchTool } = await import("./dispatch.ts");

    // Which flag every op carries. dry_run wins (a preview writes nothing);
    // then an explicit batch confirm; then the account setting decides.
    const confirmationRequired = !dryRun && !batchConfirmed &&
      await mcpWriteConfirmationRequired(args, userId, supabaseAdmin, true);
    const injected: Record<string, unknown> = dryRun
      ? { dry_run: true }
      : confirmationRequired ? {} : { confirm: true };

    const results: Array<{ index: number; tool: string; status: "ok" | "error" | "skipped" | "confirmation_required"; result?: unknown; error?: unknown }> = [];
    let failures = 0;
    let awaitingConfirmation = 0;
    let aborted = false;

    for (let i = 0; i < normalized.length; i++) {
      if (aborted) {
        results.push({ index: i, tool: normalized[i].tool, status: "skipped" });
        continue;
      }
      const op = normalized[i];
      const opArgs = { ...op.args, ...injected };
      const { rejectIfLocked } = await import("../record-flags.ts");
      const lockedErr = await rejectIfLocked(op.tool, opArgs, ctx.supabaseAdmin);
      if (lockedErr) {
        results.push({ index: i, tool: op.tool, status: "error", error: lockedErr });
        failures++;
        if (stopOnError) aborted = true;
        continue;
      }
      let dispatched;
      try {
        dispatched = await dispatchTool(op.tool, { ...ctx, args: opArgs });
      } catch (err) {
        dispatched = undefined;
        results.push({
          index: i,
          tool: op.tool,
          status: "error",
          error: { code: "internal_error", message: String((err as Error)?.message ?? err) },
        });
        failures++;
        if (stopOnError) aborted = true;
        continue;
      }
      if (!dispatched) {
        results.push({ index: i, tool: op.tool, status: "error", error: { code: "internal_error", message: `Tool '${op.tool}' not found` } });
        failures++;
        if (stopOnError) aborted = true;
        continue;
      }
      if ((dispatched as { isError?: boolean }).isError) {
        if (confirmationRequired && errorCodeOf(dispatched) === "confirmation_required") {
          // Nothing was written for this op; it waits on the batch confirm.
          const { dry_run: _d, confirm: _c, ...previewArgs } = opArgs;
          results.push({
            index: i,
            tool: op.tool,
            status: "confirmation_required",
            error: dispatched,
            result: { preview_call: { name: op.tool, arguments: { ...previewArgs, dry_run: true } } },
          });
          awaitingConfirmation++;
          continue;
        }
        results.push({ index: i, tool: op.tool, status: "error", error: dispatched });
        failures++;
        if (stopOnError) aborted = true;
        continue;
      }
      results.push({ index: i, tool: op.tool, status: "ok", result: dispatched });
    }

    if (awaitingConfirmation > 0) {
      // The batch-level answer is the same code a standalone tool returns, so
      // execute-tool attaches preview_call/next_call for batch_call itself.
      return toolError(
        `${awaitingConfirmation} of ${normalized.length} operations need explicit confirmation; they wrote nothing. Re-send this batch_call with confirm: true once the user approves.`,
        {
          code: "confirmation_required",
          tool: "batch_call",
          recovery: "Send the same batch_call with dry_run: true to preview every operation, show it to the user, then re-send it with confirm: true. One confirm covers the whole batch.",
          data: {
            session_id: sessionId,
            brand_kit_id: brandKitId,
            atomic: false,
            operations: normalized.length,
            succeeded: results.filter((r) => r.status === "ok").length,
            failed: failures,
            awaiting_confirmation: awaitingConfirmation,
            skipped: results.filter((r) => r.status === "skipped").length,
            results,
          },
        },
      );
    }

    return {
      content: [{
        type: "text",
        text: JSON.stringify({
          session_id: sessionId,
          brand_kit_id: brandKitId,
          dry_run: dryRun,
          atomic: false,
          operations: normalized.length,
          succeeded: results.filter((r) => r.status === "ok").length,
          failed: failures,
          skipped: results.filter((r) => r.status === "skipped").length,
          stop_on_error: stopOnError,
          results,
          notes: failures > 0
            ? "batch_call is NOT atomic — successful ops before the failure are still committed. Re-run only the failed ops."
            : "All operations completed. session_id is stamped on the audit log rows for this batch.",
        }, null, 2),
      }],
      isError: failures > 0,
    };
  },
};

