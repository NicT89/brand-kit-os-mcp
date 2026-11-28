import { assert, assertEquals } from "jsr:@std/assert@1";
import { COMPETITOR_INTEL_SPEC, PRODUCT_FIELD_SPEC, pickCompetitorIntel, validateFieldTypes } from "./field-validation.ts";

function body(res: unknown) {
  const text = (res as { content: { text: string }[] }).content[0].text;
  return JSON.parse(text).error;
}

Deno.test("cost as prose is rejected with a price_text hint", () => {
  const err = body(validateFieldTypes({ cost: "$10k/yr" }, PRODUCT_FIELD_SPEC, "create_brand_kit_product"));
  assertEquals(err.code, "validation_error");
  assertEquals(err.field, "cost");
  assertEquals(err.data.expected, "number");
  assertEquals(err.data.received, "string");
  assert(String(err.suggested_fix).includes("price_text"));
});

Deno.test("numeric cost and null pass", () => {
  assertEquals(validateFieldTypes({ cost: 10000, price_text: "$10k/yr" }, PRODUCT_FIELD_SPEC, "t"), null);
  assertEquals(validateFieldTypes({ cost: null }, PRODUCT_FIELD_SPEC, "t"), null);
});

Deno.test("closed lists return allowed values", () => {
  const err = body(validateFieldTypes({ market_position: "leader" }, COMPETITOR_INTEL_SPEC, "t"));
  assertEquals(err.field, "market_position");
  assert(err.data.allowed_values.includes("market_leader"));
});

Deno.test("sources stamp last_verified_at", () => {
  const out = pickCompetitorIntel({ sources: [{ url: "https://vendr.com/pricing" }], name: "x" });
  assert(typeof out.last_verified_at === "string");
  assertEquals((out.sources as { url: string }[])[0].url, "https://vendr.com/pricing");
  assertEquals(out.name, undefined);
});

Deno.test("bad sources rejected", () => {
  const err = body(validateFieldTypes({ sources: ["https://x.com"] }, COMPETITOR_INTEL_SPEC, "t"));
  assertEquals(err.field, "sources");
});
