import { tools } from "./tools-catalog.ts";
import { V3_REPLACEMENTS } from "./surface-v3.ts";
import { toolError } from "./tool-errors.ts";

const ADVERTISED = new Set(tools.map((t: { name: string }) => t.name));

/**
 * tools/call accepts only names tools/list advertises. The 2.x handlers behind
 * retired names stay in the dispatch table for the 3.0 routers, so without
 * this check every retired name would still work as a hidden alias, which the
 * 3.0 decision rules out. Internal callers (routers, resources, batch_call)
 * go through dispatch directly and are unaffected.
 */
export function rejectUnadvertisedTool(name: unknown) {
  if (typeof name === "string" && ADVERTISED.has(name)) return null;
  const replacement = typeof name === "string" ? V3_REPLACEMENTS[name] : undefined;
  if (replacement) {
    return toolError(`Tool '${name}' was removed in Brand Kit OS MCP 3.0. Use ${replacement}.`, {
      code: "validation_error",
      tool: String(name),
      recovery: `Call ${replacement}. tools/list has the current tools.`,
    });
  }
  return toolError(`Unknown tool: ${String(name)}`, {
    code: "validation_error",
    recovery: "Call tools/list to see the available tools.",
  });
}
