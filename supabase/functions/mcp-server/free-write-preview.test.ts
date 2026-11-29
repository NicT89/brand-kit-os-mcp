import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { freeWritePreview, supportsFreeWritePreview } from "./free-write-preview.ts";

const kitId = "550e8400-e29b-41d4-a716-446655440000";
function db(role = "admin") {
  const state = { writes: 0 };
  return {
    state,
    from(table: string) {
      const query = {
        select: (_fields: string) => query,
        eq: (_key: string, _value: unknown) => query,
        maybeSingle: () => Promise.resolve({ data: table === "brand_kit_members" ? { role } : null, error: null }),
        insert: () => { state.writes++; throw new Error("Preview attempted an insert"); },
        update: () => { state.writes++; throw new Error("Preview attempted an update"); },
      };
      return query;
    },
    rpc: () => Promise.resolve({ data: true, error: null }),
  };
}
const payload = (r: Record<string, unknown>) => JSON.parse((r.content as Array<{ text: string }>)[0].text);

Deno.test("free external admin gets a research plan with no paid call or write", async () => {
  const database = db();
  const result = await freeWritePreview("enrich_record", { brand_kit_id: kitId, target: "product", product_id: kitId, confirm: true }, "external", database, ["brand_kit:write"], "preview-test");
  const body = payload(result);
  assertEquals(body.saved, false);
  assertEquals(body.generated, false);
  assertEquals(body.preview_kind, "research_plan");
  assertEquals(body.preview.credits_estimate, 1);
  assertEquals(database.state.writes, 0);
  assertEquals(body.upgrade_url, "https://www.brandkitos.com/upgrade?plan=base");
});
Deno.test("free preview cannot bypass viewer role", async () => {
  const result = await freeWritePreview("enrich_record", { brand_kit_id: kitId, target: "product", product_id: kitId }, "viewer", db("viewer"), ["brand_kit:write"], "viewer-test");
  assertEquals(result.isError, true);
});
Deno.test("free preview cannot bypass write scopes", async () => {
  const result = await freeWritePreview("enrich_record", { brand_kit_id: kitId, target: "product", product_id: kitId }, "admin", db(), ["read"], "scope-test");
  assertEquals(result.isError, true);
});
Deno.test("free research preview validates real record identifiers", async () => {
  const result = await freeWritePreview("enrich_record", { brand_kit_id: kitId, target: "product", product_id: "wrong" }, "admin", db(), ["brand_kit:write"], "invalid-test");
  assertEquals(result.isError, true);
});
Deno.test("unsafe paid previews never opt into free execution", () => {
  assert(!supportsFreeWritePreview("manage_competitor", { action: "create" }));
  assert(!supportsFreeWritePreview("generate_records", { kind: "ai_persona" }));
  assert(!supportsFreeWritePreview("enrich_record", { target: "color_usage" }));
});