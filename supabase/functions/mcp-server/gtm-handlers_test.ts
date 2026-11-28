import { assert, assertEquals } from "jsr:@std/assert@1";
import { ANTI_SLOP_SPEC, OBJECTION_LINK_SPEC, ATTACK_ANGLE_SPEC, bannedTermConflicts, buildRowFromArgs } from "./tools/gtm-handlers.ts";
import { tools } from "./tools-catalog.ts";

Deno.test("anti-slop create requires rule_type and value", () => {
  const r = buildRowFromArgs(ANTI_SLOP_SPEC, { rule_type: "banned_term" }, "create");
  assert("error" in r && r.error.includes("value"));
});

Deno.test("anti-slop rejects an unknown rule_type", () => {
  const r = buildRowFromArgs(ANTI_SLOP_SPEC, { rule_type: "vibes", value: "x" }, "create");
  assert("error" in r && r.error.includes("rule_type"));
});

Deno.test("attack angle update needs at least one field and ignores unknown keys", () => {
  const r = buildRowFromArgs(ATTACK_ANGLE_SPEC, { brand_kit_id: "x", angle_id: "y" }, "update");
  assert("error" in r);
  const ok = buildRowFromArgs(ATTACK_ANGLE_SPEC, { status: "winner", junk: 1 }, "update");
  assert("row" in ok);
  assertEquals(ok.row, { status: "winner" });
});

Deno.test("objection link requires a rationale", () => {
  const r = buildRowFromArgs(OBJECTION_LINK_SPEC, { objection_id: crypto.randomUUID(), target_type: "icp" }, "create");
  assert("error" in r && r.error.includes("rationale"));
});

Deno.test("banned term conflicts with preferred terminology in both stored shapes", () => {
  assert(bannedTermConflicts("AI-powered", [{ term: "AI-Powered Brand Management Platform" }]));
  assert(bannedTermConflicts("synergy", { preferred: ["Synergy"] }));
  assert(!bannedTermConflicts("synergy", [{ term: "brand kit" }]));
});

Deno.test("evidence stays append-only: no update or delete evidence tool", () => {
  const names = new Set(tools.map((t) => t.name));
  assert(names.has("create_objection_evidence"));
  assert(!names.has("update_objection_evidence"));
  assert(!names.has("delete_objection_evidence"));
});
