import { assertEquals } from "../_shared/asserts.ts";
import { clusterRoles, uncoveredDecisionMakerClusters } from "./role-clusters.ts";

Deno.test("marketing VP variants collapse into one group", () => {
  const c = clusterRoles(["VP of Marketing", "VP/Director of Marketing", "Vice President, Marketing", "Head of Growth"]);
  assertEquals(c.length, 1);
  assertEquals(c[0].mentions, 4);
});

Deno.test("directors stay separate from VPs", () => {
  const c = clusterRoles(["Director of Digital Marketing", "VP of Marketing"]);
  assertEquals(c.length, 2);
});

Deno.test("a persona with the same role family covers the group", () => {
  const gaps = uncoveredDecisionMakerClusters(
    [{ decision_makers: ["VP of Marketing", "Director of CRM", "CTO"] }],
    [{ persona_name: "Marketing VP Maya", job_title: "Vice President of Marketing" }],
  );
  assertEquals(gaps.map((g) => g.key).sort(), ["c-level engineering", "director crm/lifecycle"]);
});
