/**
 * Win and loss reasons against a competitor (decision C2, 2026-11-03), one row
 * each in `brand_kit_competitor_outcomes`, every one carrying an evidence
 * reference (call, review, crm, document or web, a ref and a date).
 *
 * Reached only through manage_competitor (action add_outcome / remove_outcome);
 * there is no 2.x tool. The write path is the GTM one (gtm-handlers.ts): the
 * same gates, the kit's validation mode, the review queue for a reason a person
 * already reviewed, and audit fields. The competitor ICP enricher reads these
 * rows to write "where we can win".
 */
import type { ToolHandler } from "./types.ts";
import { createRow, deleteRow, ORIGIN, type TableSpec } from "./gtm-handlers.ts";
import { recordAuditFields } from "../audit.ts";
import { OUTCOME_EVIDENCE_KIND_VALUES, OUTCOME_KIND_VALUES } from "../../_shared/competitor-intel.ts";

export const COMPETITOR_OUTCOME_SPEC: TableSpec = {
  table: "brand_kit_competitor_outcomes",
  section: "competitors",
  idArg: "outcome_id",
  label: "Win or loss reason",
  listTool: "get_brand_kit (sections: [\"competitors\"], each competitor's outcomes)",
  updatable: false,
  required: ["competitor_id", "kind", "reason", "evidence_kind", "evidence_ref"],
  fields: {
    competitor_id: { kind: "uuid" },
    kind: { kind: "enum", values: OUTCOME_KIND_VALUES },
    reason: { kind: "text", max: 2000 },
    evidence_kind: { kind: "enum", values: OUTCOME_EVIDENCE_KIND_VALUES },
    evidence_ref: { kind: "text", max: 2000 },
    observed_at: { kind: "date" },
    origin: ORIGIN,
  },
};

/** Arguments of each action, for the router's argument check (v3-write-fields.ts). */
export const ADD_OUTCOME_FIELDS = Object.keys(COMPETITOR_OUTCOME_SPEC.fields);
export const REMOVE_OUTCOME_FIELDS = ["outcome_id"] as const;

export const competitorOutcomeHandlers: Record<string, ToolHandler> = {
  create_competitor_outcome: async (ctx) => {
    return await createRow(ctx, COMPETITOR_OUTCOME_SPEC, recordAuditFields, "create_competitor_outcome");
  },
  delete_competitor_outcome: async (ctx) => {
    return await deleteRow(ctx, COMPETITOR_OUTCOME_SPEC, recordAuditFields, "delete_competitor_outcome");
  },
};
