/**
 * Loads a kit's writing rules (anti-slop rows plus the legacy governance
 * columns) and merges in the baseline and the account's house rules (Nic's
 * decision 2026-11-04, "On by default, opt out"; house-rules.ts).
 *
 * Every AI-written output uses the same merge: content a person or agent
 * produces (`check_draft`, `draft-brand-content`, via `loadDraftRules`), an AI
 * writer saving authored fields (`lintKitWrite`, warn only), the generator
 * prompt block (`loadWritingRulesPrompt`) and the read-only report over what a
 * kit already holds (`lintExistingContent`).
 *
 * Whose house rules: the caller's account when the caller is known, else the
 * account that owns the kit. Every loader here degrades instead of throwing:
 * a lint or rule lookup that fails must never fail the write or the draft it
 * rides on. Before migration 20261105100000 is applied the overrides table
 * does not exist; every kit then reads as having switched nothing off.
 */
import type { SupabaseClient } from "npm:@supabase/supabase-js@2.110.2";
import type { AntiSlopRules } from "./anti-slop-check.ts";
import { mergeAntiSlopRules, ruleCount, rulesFromLegacyGovernance, rulesFromRows } from "./anti-slop-rules.ts";
import {
  type HouseRulePlan,
  houseRulesReport,
  planHouseRules,
  type ResolvedWritingRules,
  resolveWritingRules,
  type RuleOverride,
} from "./house-rules.ts";
import { type LintWarning, lintAuthoredFields, MAX_LINT_WARNINGS, summarizeLintWarnings, writingRulesPromptBlock } from "./write-lint.ts";

type Client = SupabaseClient;

export interface KitRules {
  rules: AntiSlopRules;
  structured: AntiSlopRules;
  legacy: AntiSlopRules;
}

/** Every rule the kit stores, all owners, structured rows winning over legacy ones. */
export async function loadKitRules(client: Client, kitId: string): Promise<KitRules> {
  const [{ data: rows, error: rowsError }, { data: governance, error: govError }] = await Promise.all([
    client.from("brand_kit_anti_slop_rules").select("*").eq("brand_kit_id", kitId).is("archived_at", null).eq("exclude_from_agent_context", false),
    client.from("brand_kit_governance").select("negative_directory, writing_constraints").eq("brand_kit_id", kitId).maybeSingle(),
  ]);
  if (rowsError || govError) throw new Error(`Could not load writing rules: ${(rowsError ?? govError)?.message}`);
  const structured = rulesFromRows((rows ?? []) as Record<string, unknown>[]);
  const legacy = rulesFromLegacyGovernance(
    (governance as Record<string, unknown> | null)?.negative_directory,
    (governance as Record<string, unknown> | null)?.writing_constraints,
  );
  return { rules: mergeAntiSlopRules(structured, legacy), structured, legacy };
}

/** The account's house rules kit (`profiles.operator_brand_kit_id`), or null. */
export async function loadOperatorKitId(client: Client, userId: string | null | undefined): Promise<string | null> {
  if (!userId) return null;
  const { data, error } = await client.from("profiles").select("operator_brand_kit_id").eq("id", userId).maybeSingle();
  if (error || !data) return null;
  const id = (data as Record<string, unknown>).operator_brand_kit_id;
  return typeof id === "string" && id ? id : null;
}

/** The house and baseline rules a kit switched off. [] when there are none or the table is not there yet. */
export async function loadRuleOverrides(client: Client, kitId: string): Promise<RuleOverride[]> {
  try {
    const { data, error } = await client.from("brand_kit_rule_overrides").select("rule_key, disabled, reason, set_by, set_at").eq("brand_kit_id", kitId);
    if (error || !Array.isArray(data)) return [];
    return (data as Record<string, unknown>[])
      .filter((r) => typeof r.rule_key === "string")
      .map((r) => ({
        rule_key: r.rule_key as string,
        disabled: r.disabled === true,
        reason: typeof r.reason === "string" ? r.reason : null,
        set_by: typeof r.set_by === "string" ? r.set_by : null,
        set_at: typeof r.set_at === "string" ? r.set_at : null,
      }));
  } catch {
    return [];
  }
}

/** Owner of the kit or a member of it. Re-checked at use: access can be revoked after the pointer was set. */
async function userCanReadKit(client: Client, kitId: string, userId: string): Promise<boolean> {
  const [{ data: kit }, { data: member }] = await Promise.all([
    client.from("brand_kits").select("user_id").eq("id", kitId).maybeSingle(),
    client.from("brand_kit_members").select("user_id").eq("brand_kit_id", kitId).eq("user_id", userId).maybeSingle(),
  ]);
  return (kit as Record<string, unknown> | null)?.user_id === userId || Boolean(member);
}

async function kitOwnerId(client: Client, kitId: string): Promise<string | null> {
  const { data } = await client.from("brand_kits").select("user_id").eq("id", kitId).maybeSingle();
  const owner = (data as Record<string, unknown> | null)?.user_id;
  return typeof owner === "string" ? owner : null;
}

export interface LoadedWritingRules extends ResolvedWritingRules {
  /** Rule counts by source, for the response. */
  sources: { anti_slop_rules: number; governance: number; house: number; baseline: number; switched_off: number };
}

/**
 * The kit's own rules merged with the baseline and the account's house rules,
 * minus the ones this kit switched off. `userId` names the account (the
 * caller); without it, the kit owner's account. `requested` is the caller's
 * apply_operator_rules flag (undefined = default, on).
 */
export async function loadResolvedRules(
  client: Client,
  input: { targetKitId: string; userId?: string | null; requested?: boolean | null },
): Promise<LoadedWritingRules> {
  const account = input.userId || await kitOwnerId(client, input.targetKitId);
  let houseKitId = await loadOperatorKitId(client, account);
  let note = "";
  if (houseKitId && houseKitId !== input.targetKitId && account && !(await userCanReadKit(client, houseKitId, account))) {
    houseKitId = null;
    note = " You no longer have access to your house rules kit, so its rules were not applied.";
  }
  let plan: HouseRulePlan = planHouseRules({ targetKitId: input.targetKitId, houseKitId, requested: input.requested });
  const [target, overrides] = await Promise.all([
    loadKitRules(client, input.targetKitId),
    plan.applied ? loadRuleOverrides(client, input.targetKitId) : Promise.resolve([] as RuleOverride[]),
  ]);
  let houseRules: AntiSlopRules | null = null;
  if (plan.applied && houseKitId && !plan.target_is_house_kit) {
    try {
      houseRules = (await loadKitRules(client, houseKitId)).rules;
    } catch {
      note += " Your house rules could not be loaded, so only this kit's rules and the baseline were applied.";
    }
  }
  if (note) plan = { ...plan, reason: `${plan.reason}${note}` };
  const resolved = resolveWritingRules({ kitRules: target.rules, houseRules, plan, overrides });
  return {
    ...resolved,
    sources: {
      anti_slop_rules: ruleCount(target.structured),
      governance: ruleCount(target.legacy),
      house: resolved.applied.filter((r) => r.origin === "house").length,
      baseline: resolved.applied.filter((r) => r.origin === "baseline").length,
      switched_off: resolved.switched_off.length,
    },
  };
}

/** The rules content the caller produces for `targetKitId` is held to (check_draft, draft generation). */
export function loadDraftRules(
  client: Client,
  input: { targetKitId: string; userId: string | null | undefined; requested?: boolean | null },
): Promise<LoadedWritingRules> {
  return loadResolvedRules(client, input);
}

/** The rules write-time lint checks a kit's authored fields against. */
export function loadLintRules(client: Client, kitId: string, opts: { userId?: string | null } = {}): Promise<LoadedWritingRules> {
  return loadResolvedRules(client, { targetKitId: kitId, userId: opts.userId });
}

/**
 * The kit's rules (its own, house and baseline) as a prompt block, so a
 * generator sees banned terms and hard punctuation rules before it writes,
 * not only as warnings after (Xurrent feedback section 3, D-20261103-2a8b).
 * Never throws: "" on any failure.
 */
export async function loadWritingRulesPrompt(client: Client, kitId: string, opts: { userId?: string | null } = {}): Promise<string> {
  try {
    return writingRulesPromptBlock((await loadLintRules(client, kitId, opts)).rules);
  } catch {
    return "";
  }
}

/**
 * Lint what an AI writer is saving. Never throws: on any failure it returns no
 * warnings, because a lint problem must not fail the write. Logs a one-line
 * summary when something was found.
 */
export async function lintKitWrite(
  client: Client,
  kitId: string,
  fields: Record<string, unknown> | null | undefined,
  label: string,
  opts: { prefix?: string; rules?: AntiSlopRules; userId?: string | null } = {},
): Promise<LintWarning[]> {
  try {
    const rules = opts.rules ?? (await loadLintRules(client, kitId, { userId: opts.userId })).rules;
    const warnings = lintAuthoredFields(fields, rules, { prefix: opts.prefix });
    if (warnings.length > 0) {
      const s = summarizeLintWarnings(warnings);
      console.warn(`[write-lint] ${label} kit=${kitId}: ${s.count} warning(s), ${s.hard} hard, fields: ${s.fields.join(", ")}`);
    }
    return warnings;
  } catch (err) {
    console.error(`[write-lint] ${label} kit=${kitId}: lint skipped`, (err as Error)?.message ?? err);
    return [];
  }
}

export interface ExistingContentWarning extends LintWarning {
  record_type: string;
  record_id: string | null;
  record_label: string | null;
}

/** Authored columns per table. `*` tables rely on isNeverLintField to skip names, quotes and machine data. */
const EXISTING_CONTENT_SOURCES: Array<{ table: string; record_type: string; select: string; byKitColumn: "id" | "brand_kit_id"; archived: boolean; label: string }> = [
  { table: "brand_kits", record_type: "brand_kit", select: "id, name, description, summary, long_summary, brand_voice", byKitColumn: "id", archived: false, label: "name" },
  { table: "brand_kit_core", record_type: "core", select: "id, mission, vision, brand_story, brand_promises, storytelling_elements", byKitColumn: "brand_kit_id", archived: false, label: "" },
  { table: "brand_kit_products", record_type: "product", select: "id, name, description, short_description, long_description, usp, key_benefits, competitive_differentiation, use_cases", byKitColumn: "brand_kit_id", archived: true, label: "name" },
  { table: "brand_kit_target_audience", record_type: "audience_persona", select: "*", byKitColumn: "brand_kit_id", archived: true, label: "persona_name" },
  { table: "brand_kit_company_profiles", record_type: "company_profile", select: "*", byKitColumn: "brand_kit_id", archived: true, label: "name" },
];

/**
 * Read-only review list: every authored field the kit already holds, linted
 * against its rules (its own, house and baseline). Meant for the moment
 * governance is first saved, when existing content predates the rules.
 * Writes nothing.
 */
export async function lintExistingContent(client: Client, kitId: string, opts: { max?: number; userId?: string | null } = {}) {
  const loaded = await loadLintRules(client, kitId, { userId: opts.userId });
  const rules = loaded.rules;
  const max = opts.max ?? 200;
  const warnings: ExistingContentWarning[] = [];
  const skipped: string[] = [];
  let records = 0;
  for (const src of EXISTING_CONTENT_SOURCES) {
    let q = client.from(src.table).select(src.select).eq(src.byKitColumn, kitId);
    if (src.archived) q = q.is("archived_at", null);
    const { data, error } = await q.limit(500);
    if (error) {
      skipped.push(`${src.table}: ${error.message}`);
      continue;
    }
    for (const row of (data ?? []) as unknown as Record<string, unknown>[]) {
      records++;
      if (warnings.length >= max) break;
      const label = src.label && typeof row[src.label] === "string" ? row[src.label] as string : null;
      for (const w of lintAuthoredFields(row, rules, { max: Math.min(MAX_LINT_WARNINGS, max - warnings.length) })) {
        warnings.push({ ...w, record_type: src.record_type, record_id: typeof row.id === "string" ? row.id : null, record_label: label });
      }
    }
  }
  return {
    rules_checked: ruleCount(rules),
    house_rules: houseRulesReport(loaded),
    records_checked: records,
    warnings,
    truncated: warnings.length >= max,
    summary: summarizeLintWarnings(warnings),
    ...(skipped.length ? { skipped_tables: skipped } : {}),
  };
}
