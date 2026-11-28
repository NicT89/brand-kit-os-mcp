import { tools } from "./tools-catalog.ts";
import { sortByName } from "./protocol.ts";

/**
 * What `tools/list` returns: the catalog in name order, computed once per
 * isolate. The same array every call means the same bytes every call, which is
 * what a client's prompt cache keys on.
 *
 * Prompts keep their catalog order on purpose: that order is what a user sees
 * in a client's prompt menu, and it is already fixed.
 */
export const LISTED_TOOLS = Object.freeze(sortByName(tools));
