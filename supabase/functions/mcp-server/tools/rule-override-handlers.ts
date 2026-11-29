/**
 * Switch one house or baseline writing rule off (or back on) for a kit, with
 * a reason (Nic, 2026-11-04, "On by default, opt out"). One row per kit and
 * rule in `brand_kit_rule_overrides`; the resolver (_shared/house-rules.ts)
 * then drops every house and baseline copy of that rule for the kit, never the
 * kit's own copy.
 *
 * Reached only through manage_anti_slop_rule action switch_house_rule; there
 * is no 2.x tool. Same gates as the anti-slop rule writes (governance scope,
 * kit write access, the account's confirmation setting, dry_run). The rule
 * must be one that applies to this kit today (a key check_draft lists under
 * house_rules), so a typo cannot store a switch that does nothing.
 */
import type { ToolHandler } from "./types.ts";
import { ANTI_SLOP_SPEC, isGateResult, writeGates } from "./gtm-handlers.ts";
import { jsonContent } from "./access-helpers.ts";
import { toolError } from "../tool-errors.ts";
import { recordAuditFields } from "../audit.ts";
import { houseRulesReport, isRuleKey } from "../../_shared/house-rules.ts";
import { loadResolvedRules } from "../../_shared/kit-writing-rules.ts";

/** Arguments of the action, for the router's argument check (v3-write-fields.ts). */
export const SWITCH_HOUSE_RULE_FIELDS = ["rule_key", "disabled", "reason"] as const;

const TABLE = "brand_kit_rule_overrides";

export const ruleOverrideHandlers: Record<string, ToolHandler> = {
  set_rule_override: async (ctx) => {
    const gate = await writeGates(ctx, ANTI_SLOP_SPEC);
    if (isGateResult(gate)) return gate;
    const { rule_key: key, disabled: rawDisabled, reason: rawReason } = ctx.args;
    if (!isRuleKey(key)) {
      return toolError("rule_key must be a house or baseline rule key, such as punctuation:em_dash or term:seamless", {
        code: "validation_error",
        field: "rule_key",
        recovery: "Call check_draft on this kit and copy a key from house_rules.rules or house_rules.switched_off.",
      });
    }
    if (rawDisabled !== undefined && typeof rawDisabled !== "boolean") {
      return toolError("disabled must be true or false", { code: "validation_error", field: "disabled", recovery: "Pass true to switch the rule off, false to switch it back on." });
    }
    const disabled = rawDisabled !== false;
    const reason = typeof rawReason === "string" ? rawReason.trim().slice(0, 500) : "";
    if (disabled && !reason) {
      return toolError("reason is required to switch a house rule off", {
        code: "validation_error",
        field: "reason",
        recovery: "Say why this kit does not follow the rule, for example: the client's style guide uses em dashes. Ask the user if you do not know.",
      });
    }

    const resolved = await loadResolvedRules(ctx.supabaseAdmin, { targetKitId: gate.kitId, userId: ctx.userId });
    const known = [...resolved.applied, ...resolved.switched_off].find((r) => r.key === key);
    if (!known) {
      return toolError(`${key} is not a house or baseline rule on this kit`, {
        code: "not_found",
        field: "rule_key",
        recovery: "Copy a key from check_draft's house_rules. To change the kit's own rules, use update_brand_kit governance or manage_anti_slop_rule update.",
      });
    }

    const row = { brand_kit_id: gate.kitId, rule_key: key, disabled, reason: disabled ? reason : null, set_by: ctx.userId };
    if (ctx.args.dry_run === true) {
      await recordAuditFields(ctx.supabaseAdmin, ctx.requestId, { operation: "update", resource_type: TABLE, after_state: row, was_dry_run: true });
      return jsonContent({ dry_run: true, message: `Preview only. "${known.label}" (${known.origin}) would be switched ${disabled ? "off" : "on"} for this kit.`, will_set: row });
    }
    const { data, error } = await ctx.supabaseAdmin.from(TABLE).upsert(row, { onConflict: "brand_kit_id,rule_key" }).select().single();
    if (error) return toolError(`Database error: ${error.message}`, { code: "db_error", retryable: true });
    await recordAuditFields(ctx.supabaseAdmin, ctx.requestId, { operation: "update", resource_type: TABLE, resource_id: (data as { id?: string } | null)?.id, after_state: data, was_dry_run: false });
    const after = await loadResolvedRules(ctx.supabaseAdmin, { targetKitId: gate.kitId, userId: ctx.userId });
    return jsonContent({ success: true, data, house_rules: houseRulesReport(after) });
  },
};
