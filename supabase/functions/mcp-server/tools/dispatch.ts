import { partnerHandlers } from "./partner-handlers.ts";
import type { ToolHandler, ToolHandlerContext, ToolHandlerResult } from "./types.ts";
import { sectionReadHandlers } from "./section-read-handlers.ts";
import { listHandlers } from "./list-handlers.ts";
import { previewHandlers } from "./preview-handlers.ts";
import { readAggregateHandlers } from "./read-aggregate-handlers.ts";
import { knowledgeHandlers } from "./knowledge-handlers.ts";
import { upsertHandlers } from "./upsert-handlers.ts";
import { mutateHandlers } from "./mutate-handlers.ts";
import { generateHandlers } from "./generate-handlers.ts";
import { brandWriteHandlers } from "./brand-write-handlers.ts";
import { competitorHandlers } from "./competitor-handlers.ts";
import { deleteHandlers } from "./delete-handlers.ts";
import { briefingHandlers } from "./briefing-handlers.ts";
import { historyHandlers } from "./history-handlers.ts";
import { batchHandlers } from "./batch-handlers.ts";
import { companyProfileHandlers } from "./company-profile-handlers.ts";
import { webDiscoveryHandlers } from "./web-discovery-handlers.ts";
import { socialHandlers } from "./social-handlers.ts";
import { aiWorkflowHandlers } from "./ai-workflow-handlers.ts";
import { platformExpressionHandlers } from "./platform-expression-handlers.ts";
import { recordFlagHandlers, reliabilityHandlers } from "./reliability-handlers.ts";
import { contentLibraryHandlers } from "./content-library-handlers.ts";
import { gtmHandlers } from "./gtm-handlers.ts";
import { quoteSuggestionHandlers } from "./quote-suggestion-handlers.ts";
import { buildV3ReadHandlers } from "./v3-read-handlers.ts";
import { buildV3WriteHandlers } from "./v3-write-handlers.ts";
import { v3NewHandlers } from "./v3-new-handlers.ts";
import { competitorOutcomeHandlers } from "./competitor-outcome-handlers.ts";
import { ruleOverrideHandlers } from "./rule-override-handlers.ts";
import { MCP_V3_READ_SURFACE, MCP_V3_WRITE_SURFACE } from "../surface-v3.ts";



/**
 * Every 2.x handler by name. The 3.0 read routers call these directly, which is
 * why retired read names stay here even though tools/call no longer accepts them.
 */
export const LEGACY_HANDLERS: Record<string, ToolHandler> = {
  ...partnerHandlers,
  ...sectionReadHandlers,
  ...listHandlers,
  ...previewHandlers,
  ...readAggregateHandlers,
  ...knowledgeHandlers,
  ...upsertHandlers,
  ...mutateHandlers,
  ...generateHandlers,
  ...brandWriteHandlers,
  ...competitorHandlers,
  ...deleteHandlers,
  ...briefingHandlers,
  ...historyHandlers,
  ...batchHandlers,
  ...companyProfileHandlers,
  ...webDiscoveryHandlers,
  ...socialHandlers,
  ...aiWorkflowHandlers,
  ...platformExpressionHandlers,
  ...reliabilityHandlers,
  ...recordFlagHandlers,
  ...contentLibraryHandlers,
  ...gtmHandlers,
  ...quoteSuggestionHandlers,

};

/**
 * What the 3.0 read and write routers may call: every 2.x handler plus the
 * 3.0-only inner handlers (quote create and extraction, platform voice
 * overrides, review decisions, run status, visual asset upload and list). The inner-only names are not in
 * ALL_HANDLERS, so nothing but a router reaches them.
 */
export const INNER_HANDLERS: Record<string, ToolHandler> = { ...LEGACY_HANDLERS, ...v3NewHandlers, ...competitorOutcomeHandlers, ...ruleOverrideHandlers };

/** 3.0 routers shadow the 2.x handlers that share their names. */
const ALL_HANDLERS: Record<string, ToolHandler> = {
  ...LEGACY_HANDLERS,
  ...(MCP_V3_READ_SURFACE ? buildV3ReadHandlers(INNER_HANDLERS) : {}),
  ...(MCP_V3_WRITE_SURFACE ? { ...buildV3WriteHandlers(INNER_HANDLERS), get_run: v3NewHandlers.get_run } : {}),
};


export async function dispatchTool(
  toolName: string,
  ctx: ToolHandlerContext,
): Promise<ToolHandlerResult | undefined> {
  const handler = ALL_HANDLERS[toolName];
  if (!handler) return undefined;
  return handler(ctx);
}
