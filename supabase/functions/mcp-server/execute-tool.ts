import { TOOLS_WITHOUT_BRAND_KIT_ID_ARG } from "./constants.ts";
import { dispatchTool } from "./tools/dispatch.ts";
import type { ToolHandlerContext, ToolHandlerResult } from "./tools/types.ts";
import { toolError } from "./tool-errors.ts";
import { hashConfirmToken, mcpWriteConfirmationRequired, validateUuidParam } from "./validation.ts";
import { NOOP_NOTIFY, type NotifyContext } from "./notify.ts";
import { fingerprint } from "./write-fingerprint.ts";
import { knownIssuesForTool } from "./known-issues.ts";
import { rejectIfLocked } from "./record-flags.ts";
import { DATA_TOOLS, translateGuidance } from "./retired-names.ts";
import { tools } from "./tools-catalog.ts";
import { encodeProvenanceHeader, parseProvenance, PROVENANCE_ARGS, withProvenanceHeader } from "./provenance.ts";

/**
 * Tools that change brand-kit state, from the catalog's own readOnlyHint, so a
 * new write tool is covered without a second list. approve_write_batch only
 * mints a confirmation token.
 */
const PROVENANCE_WRITE_TOOLS = new Set(
  tools
    .filter((t: { name: string; annotations?: { readOnlyHint?: boolean } }) => t.annotations?.readOnlyHint === false)
    .map((t: { name: string }) => t.name)
    .filter((name: string) => name !== "approve_write_batch"),
);

/** Whether a tool's writes carry change-log context and accept basis / source_ref / run_id. */
export function isProvenanceWriteTool(toolName: string): boolean {
  return PROVENANCE_WRITE_TOOLS.has(toolName);
}

/** Single-text-part JSON payloads are the shape every handler returns. */
function readJsonPayload(result: ToolHandlerResult): Record<string, unknown> | null {
  const parts = (result as { content?: unknown }).content;
  if (!Array.isArray(parts) || parts.length !== 1) return null;
  const part = parts[0] as { type?: string; text?: string };
  if (part?.type !== "text" || typeof part.text !== "string") return null;
  try {
    const parsed = JSON.parse(part.text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

function replaceJsonPayload(result: ToolHandlerResult, payload: Record<string, unknown>): ToolHandlerResult {
  return {
    ...(result as Record<string, unknown>),
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
  } as ToolHandlerResult;
}

/**
 * Post-processing every tool response passes through:
 *   • dry-run previews say up front whether the commit will need `confirm: true`
 *   • committed writes carry a fingerprint of the persisted row
 *   • tools with a documented known issue carry that warning inline
 */
async function annotateResult(
  toolName: string,
  result: ToolHandlerResult,
  args: Record<string, unknown>,
  userId: string,
  supabaseAdmin: any,
  provenanceWarnings: string[] = [],
): Promise<ToolHandlerResult> {
  if ((result as { isError?: boolean }).isError === true) return result;
  const payload = readJsonPayload(result);
  if (!payload) return result;

  let changed = false;

  if (provenanceWarnings.length > 0) {
    const existing = Array.isArray(payload.warnings) ? payload.warnings : [];
    payload.warnings = [...existing, ...provenanceWarnings];
    changed = true;
  }

  if (payload.dry_run === true && payload.confirmation_required === undefined) {
    payload.confirmation_required = await mcpWriteConfirmationRequired(args, userId, supabaseAdmin);
    payload.next_call = payload.confirmation_required
      ? "Re-send the same arguments with confirm: true and no dry_run. This account requires explicit confirmation."
      : "Re-send the same arguments without dry_run to commit.";
    changed = true;
  }

  if (payload.success === true && payload.data && typeof payload.data === "object") {
    payload.write_fingerprint = fingerprint(payload.data);
    changed = true;
  }

  const issues = knownIssuesForTool(toolName);
  if (issues.length > 0) {
    payload.known_issues = issues;
    changed = true;
  }

  return changed ? replaceJsonPayload(result, payload) : result;
}

const CONFIRMATION_WINDOW_MS = 10 * 60 * 1000;

/**
 * Turn a bare confirmation_required error into an object a client can render
 * as an approval card: the tool, the preview call to show the user, and the
 * exact commit call to send once they approve.
 */
function annotateError(toolName: string, result: ToolHandlerResult, args: Record<string, unknown>): ToolHandlerResult {
  const payload = readJsonPayload(result);
  const err = payload?.error as Record<string, unknown> | undefined;
  if (!payload || !err || err.code !== "confirmation_required") return result;
  const { dry_run: _d, confirm: _c, ...rest } = args;
  err.tool = toolName;
  err.instructions = "Send dry_run: true, show the diff to the user, then re-send with confirm: true. For many writes, get one user approval and call approve_write_batch, then pass its confirm_token on each write.";
  err.preview_call = { name: toolName, arguments: { ...rest, dry_run: true } };
  err.next_call = { name: toolName, arguments: { ...rest, confirm: true } };
  err.expires_at = new Date(Date.now() + CONFIRMATION_WINDOW_MS).toISOString();
  const meta = (result as { _meta?: Record<string, unknown> })._meta ?? {};
  return { ...replaceJsonPayload(result, payload), _meta: { ...meta, tool: toolName, next_call: err.next_call, preview_call: err.preview_call } } as ToolHandlerResult;
}

/**
 * 3.0: server-authored guidance in any response (next steps, recovery hints,
 * notes, completeness suggestions, error envelopes) names the 3.0 call, not
 * the retired 2.x tool the inner handler was written against. Stored data is
 * left alone (retired-names.ts DATA_KEYS); tools whose payload is data get
 * only their guidance keys rewritten.
 */
export function translateResult(toolName: string, result: ToolHandlerResult): ToolHandlerResult {
  const payload = readJsonPayload(result);
  if (!payload) return result;
  const translated = translateGuidance(payload, !DATA_TOOLS.has(toolName)) as Record<string, unknown>;
  const meta = (result as { _meta?: Record<string, unknown> })._meta;
  const metaOut = meta ? translateGuidance(meta, true) as Record<string, unknown> : undefined;
  if (JSON.stringify(translated) === JSON.stringify(payload) && JSON.stringify(metaOut) === JSON.stringify(meta)) return result;
  const out = replaceJsonPayload(result, translated);
  return metaOut ? { ...out, _meta: metaOut } as ToolHandlerResult : out;
}

/** Every response body carries request_id so users can report failures. */
function withRequestId(result: ToolHandlerResult, requestId?: string): ToolHandlerResult {
  if (!requestId) return result;
  const payload = readJsonPayload(result);
  if (!payload) return result;
  if (payload.error && typeof payload.error === "object") {
    (payload.error as Record<string, unknown>).request_id = requestId;
  } else {
    payload.request_id = requestId;
  }
  const meta = (result as { _meta?: Record<string, unknown> })._meta;
  const out = replaceJsonPayload(result, payload);
  return meta ? { ...out, _meta: { ...meta, request_id: requestId } } as ToolHandlerResult : out;
}

export async function executeTool(
  toolName: string,
  args: Record<string, unknown>,
  userId: string,
  supabaseAdmin: unknown,
  scopes: string[] = [],
  requestId?: string,
  notify: NotifyContext = NOOP_NOTIFY,
) {
  console.log(`Executing tool: ${toolName} with args:`, args);

  if (!TOOLS_WITHOUT_BRAND_KIT_ID_ARG.has(toolName)) {
    const vid = validateUuidParam(args?.brand_kit_id, "brand_kit_id");
    if (!("ok" in vid)) return vid;
    args = { ...args, brand_kit_id: vid.value };
  }

  // A confirm_token stands in for confirm: true on every write tool, including
  // tools with their own confirmation gate (competitors, workflows, discovery).
  // One write consumes one slot here, so handlers never see the token.
  if (typeof args?.confirm_token === "string" && args?.dry_run !== true) {
    const brandKitId = typeof args.brand_kit_id === "string" ? args.brand_kit_id : null;
    const { data: remaining } = brandKitId
      ? await (supabaseAdmin as any).rpc("consume_mcp_write_approval", {
        _token_hash: await hashConfirmToken(args.confirm_token),
        _user_id: userId,
        _brand_kit_id: brandKitId,
      })
      : { data: -1 };
    if (!(typeof remaining === "number" && remaining >= 0)) {
      return withRequestId(toolError("confirm_token is expired, used up, or belongs to another brand kit.", {
        code: "confirmation_required",
        tool: toolName,
        recovery: "Call approve_write_batch again after the user approves the remaining writes, or send confirm: true per write.",
      }), requestId);
    }
    const { confirm_token: _t, ...rest } = args;
    args = { ...rest, confirm: true };
  }

  // Change-log context ([8.2] PR 2a): write tools take basis / source_ref /
  // run_id, lose any trailing inline label from written text, and send the
  // x-bk-provenance header on every table write. Handlers never see the
  // three arguments, so the routers' unknown-argument checks are unchanged.
  let provenanceWarnings: string[] = [];
  let writeClient: unknown = supabaseAdmin;
  let provenanceHeader: string | undefined;
  // The provenance inputs as sent, so a confirmation error's retry calls
  // (preview_call / next_call) carry them back and the retry keeps its basis.
  let provenanceEcho: Record<string, unknown> = {};
  if (isProvenanceWriteTool(toolName)) {
    provenanceEcho = Object.fromEntries(PROVENANCE_ARGS.filter((k) => args[k] !== undefined).map((k) => [k, args[k]]));
    const parsed = parseProvenance(toolName, args, userId, requestId);
    if (!parsed.ok) {
      return withRequestId(toolError(parsed.message, {
        code: "validation_error",
        tool: toolName,
        field: parsed.field,
        recovery: `Fix ${parsed.field} and send the call again.`,
      }), requestId);
    }
    args = parsed.args;
    provenanceWarnings = parsed.warnings;
    provenanceHeader = encodeProvenanceHeader(parsed.context);
    writeClient = withProvenanceHeader(supabaseAdmin, provenanceHeader);
  }

  const locked = await rejectIfLocked(toolName, args, supabaseAdmin);
  if (locked) return withRequestId(locked, requestId);

  const ctx: ToolHandlerContext = {
    args,
    userId,
    supabaseAdmin: writeClient,
    scopes,
    requestId,
    provenanceHeader,
    log: notify.log,
    progress: notify.progress,
  };

  const result = await dispatchTool(toolName, ctx);
  if (result !== undefined) {
    const annotated = (result as { isError?: boolean }).isError === true
      ? annotateError(toolName, result, { ...args, ...provenanceEcho })
      : await annotateResult(toolName, result, args, userId, supabaseAdmin, provenanceWarnings);
    return withRequestId(translateResult(toolName, annotated), requestId);
  }

  return toolError(`Unknown tool: ${toolName}`, {
    code: "validation_error",
    recovery: "Call tools/list to see the available tools.",
  });
}
