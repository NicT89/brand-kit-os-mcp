/**
 * Tool-schema side of card lists: every card-list field on the section
 * upserts (and so on update_brand_kit) accepts either the documented array
 * or an operations object. Applied to the catalog once, so the 11 field
 * definitions keep their item schemas in one place.
 */
import { CARD_LISTS } from "../_shared/card-ops.ts";

/** Short on purpose: the full card-list rules are in update_brand_kit's description, once. */
const OPS_DESCRIPTION = "Card list: send { add, update: [{ id, ...fields }], archive: [ids], restore: [ids] }, or the full array.";

/** Appended once to update_brand_kit's description. */
export const CARD_LIST_RULES =
  " Lists are edited card by card: { add: [cards], update: [{ id, ...only the fields to change }], archive: [ids], restore: [ids] }. Ids come from any read. There is no delete; archive hides a card and restore brings it back. A full array is accepted only if it keeps every current card. Objects merge: omitted keys are kept.";

const SECTION_TOOLS: Record<string, string> = {
  upsert_brand_kit_core: "brand_kit_core",
  upsert_brand_kit_personality: "brand_kit_personality",
  upsert_brand_kit_expression: "brand_kit_expression",
  upsert_brand_kit_governance: "brand_kit_governance",
};

// deno-lint-ignore no-explicit-any
type ToolDef = { name: string; inputSchema?: { properties?: Record<string, any> } };

export function withCardListSchemas<T extends ToolDef>(tools: T[]): T[] {
  return tools.map((tool) => {
    const table = SECTION_TOOLS[tool.name];
    const props = tool.inputSchema?.properties;
    if (!table || !props) return tool;
    const next = { ...props };
    for (const field of Object.keys(props)) {
      if (!CARD_LISTS[`${table}.${field}`]) continue;
      const list = props[field];
      const item = { ...(list.items ?? { type: "object" }) };
      // Cards carry ids; an item may also be a plain string for text lists.
      const card = item.type === "object"
        ? { ...item, properties: { id: { type: "string" }, ...(item.properties ?? {}) } }
        : item;
      next[field] = {
        // The card-list rules are stated once, on update_brand_kit.
        description: list.description ?? OPS_DESCRIPTION,
        anyOf: [
          {
            type: "object",
            properties: {
              add: { type: "array", items: card },
              update: { type: "array", items: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } },
              archive: { type: "array", items: { type: "string" } },
              restore: { type: "array", items: { type: "string" } },
            },
          },
          { type: "array" },
        ],
      };
    }
    return { ...tool, inputSchema: { ...tool.inputSchema, properties: next } };
  });
}
