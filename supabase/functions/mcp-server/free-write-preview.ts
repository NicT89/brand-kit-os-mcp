import { executeTool } from "./execute-tool.ts";
import { recordAuditFields } from "./audit.ts";
import { assertBrandKitMcpWriteAllowed, validateUuidParam } from "./validation.ts";
import { assertBrandKitSectionScope } from "./scope-gate.ts";
import { V3_ROUTERS } from "../_shared/mcp/v3-write-routes.ts";
import type { ToolHandlerResult } from "./tools/types.ts";

export const MCP_UPGRADE_URL = "https://www.brandkitos.com/upgrade?plan=base";

// These paths return before provider calls or writes when dry_run is true.
// Keep this explicit: a new write tool is not automatically safe to preview.
export function supportsFreeWritePreview(name: string, args: Record<string, unknown>): boolean {
  return name === "update_brand_kit" || (name === "enrich_record" && args.target !== "color_usage" &&
    typeof args.target === "string" && args.target in V3_ROUTERS.enrich_record.routes);
}

export async function freeWritePreview(
  name: string,
  submitted: Record<string, unknown>,
  userId: string,
  supabaseAdmin: unknown,
  scopes: string[],
  requestId: string,
): Promise<ToolHandlerResult> {
  const id = validateUuidParam(submitted.brand_kit_id, "brand_kit_id");
  if (!("ok" in id)) return id;
  const access = await assertBrandKitMcpWriteAllowed(id.value, userId, supabaseAdmin);
  if (access) return access;
  if (name === "enrich_record") {
    const section = submitted.target === "product" ? "products" :
      typeof submitted.target === "string" && submitted.target.startsWith("competitor_") ? "competitors" : "audience";
    const denied = assertBrandKitSectionScope(scopes, section);
    if (denied) return denied;
  }

  const { confirm: _confirm, confirm_token: _token, ...input } = submitted;
  const previewArgs = { ...input, brand_kit_id: id.value, dry_run: true };
  const supported = supportsFreeWritePreview(name, submitted);
  const preview = supported
    ? await executeTool(name, previewArgs, userId, supabaseAdmin, scopes, requestId)
    : null;
  if (preview?.isError) return preview;
  const text = (preview?.content as Array<{ text?: string }> | undefined)?.[0]?.text;
  const details: unknown = text ? JSON.parse(text) : null;

  await recordAuditFields(supabaseAdmin, requestId, {
    operation: "read", resource_type: "mcp_write_preview", was_dry_run: true,
    after_state: { preview_only: true, generated: false, saved: false, tool: name },
  });
  const payload = {
    status: "preview_only", dry_run: true, saved: false, generated: false,
    preview_kind: supported ? (name === "enrich_record" ? "research_plan" : "validated_changes") : "submitted_request",
    message: name === "enrich_record" && supported
      ? "This is a research plan, not generated content. No research ran, no credits were spent, and nothing was saved. Upgrade this account to run the research."
      : supported
        ? "These proposed changes were validated without saving. Upgrade this account to save through MCP."
        : "This submitted request has not been executed or field-validated. No content was generated and nothing was saved. Upgrade this account to execute it.",
    tool: name,
    ...(supported ? { preview: details } : { submitted_arguments: input }),
    upgrade_url: MCP_UPGRADE_URL,
    upgrade_note: "Sign in to the same account used by this connector. After upgrading, repeat the request with write permission and any required confirmation. Refreshing tools does not change the plan or scopes.",
    request_id: requestId,
  };
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    _meta: { preview_only: true, upgrade_url: MCP_UPGRADE_URL, request_id: requestId },
  };
}