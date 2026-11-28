// Tests for the manual product fields added to create/update_brand_kit_product.
// Pure logic only: the DB write path needs service-role credentials.
import { assert, assertEquals } from "../_shared/asserts.ts";
import { normalizeProductFieldArgs } from "./product-field-options.ts";
import { legacyTools as tools } from "./tools-catalog.ts";

const ok = (args: Record<string, unknown>) => {
  const res = normalizeProductFieldArgs(args, "update_brand_kit_product");
  if ("error" in res) throw new Error(`expected success, got ${JSON.stringify(res.error)}`);
  return res.fields;
};
const isError = (args: Record<string, unknown>) => "error" in normalizeProductFieldArgs(args, "update_brand_kit_product");

Deno.test("only keys the caller sent are returned", () => {
  assertEquals(ok({ name: "Canvas" }), {});
});

Deno.test("product_url: accepts http(s), trims, clears on null or empty", () => {
  assertEquals(ok({ product_url: " https://www.braze.com/product/canvas " }), { product_url: "https://www.braze.com/product/canvas" });
  assertEquals(ok({ product_url: null }), { product_url: null });
  assertEquals(ok({ product_url: "" }), { product_url: null });
});

Deno.test("product_url: rejects relative, non-http and non-string values", () => {
  assert(isError({ product_url: "braze.com/canvas" }));
  assert(isError({ product_url: "javascript:alert(1)" }));
  assert(isError({ product_url: 42 }));
});

Deno.test("maturity_stage: normalizes case, rejects unknown values, clears on empty", () => {
  assertEquals(ok({ maturity_stage: "Beta" }), { maturity_stage: "beta" });
  assertEquals(ok({ maturity_stage: "" }), { maturity_stage: null });
  assert(isError({ maturity_stage: "ga" }));
});

Deno.test("pricing_model: accepts the enrich-product-details vocabulary only", () => {
  assertEquals(ok({ pricing_model: "quote-based" }), { pricing_model: "quote-based" });
  assert(isError({ pricing_model: "enterprise" }));
});

Deno.test("use_cases: string array, blanks dropped, null clears", () => {
  assertEquals(ok({ use_cases: ["  Cart recovery ", ""] }), { use_cases: ["Cart recovery"] });
  assertEquals(ok({ use_cases: null }), { use_cases: [] });
  assert(isError({ use_cases: "Cart recovery" }));
  assert(isError({ use_cases: [1] }));
});

Deno.test("create and update product schemas expose the four fields", () => {
  for (const name of ["create_brand_kit_product", "update_brand_kit_product"]) {
    const tool = tools.find((t: { name: string }) => t.name === name);
    assert(tool, `${name} missing from catalog`);
    const props = (tool.inputSchema as { properties: Record<string, unknown> }).properties;
    for (const field of ["product_url", "maturity_stage", "pricing_model", "use_cases"]) {
      assert(field in props, `${name} is missing ${field}`);
    }
  }
});

Deno.test("service fields are validated and passed through", () => {
  const r = normalizeProductFieldArgs({ offering_type: "Service", deliverables: [" Audit ", ""], engagement_model: "retainer", duration_sla: "6 weeks" }, "t");
  if ("error" in r) throw new Error("unexpected error");
  assertEquals(r.fields, { offering_type: "service", deliverables: ["Audit"], engagement_model: "retainer", duration_sla: "6 weeks" });
});

Deno.test("unknown engagement_model is rejected", () => {
  const r = normalizeProductFieldArgs({ engagement_model: "monthly" }, "t");
  assertEquals("error" in r, true);
});

Deno.test("product_url alone yields a field to update", () => {
  const r = normalizeProductFieldArgs({ product_url: "https://www.braze.com/product/content-optimizer" }, "update_brand_kit_product");
  if ("error" in r) throw new Error("unexpected error");
  assertEquals(Object.keys(r.fields), ["product_url"]);
});

Deno.test("catalog role and parent are partial, validated and clearable", () => {
  const id = "a9309e86-904d-4c05-875b-b7c5aeca8fa9";
  assertEquals(ok({ catalog_role: "Module", parent_product_id: id }), { catalog_role: "module", parent_product_id: id });
  assertEquals(ok({ catalog_role: null, parent_product_id: null }), { catalog_role: null, parent_product_id: null });
  assert(isError({ catalog_role: "feature" }));
  assert(isError({ parent_product_id: "not-an-id" }));
});
