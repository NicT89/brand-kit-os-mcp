import { toolError } from "./tool-errors.ts";
import type { BrandKitWriteSection } from "../_shared/mcp-scopes.ts";

/**
 * Records the user can lock, hide from agents, or soft-archive.
 * `kind` is the public name agents pass; `table` is the storage table.
 * Every table here carries archived_at, archive_batch_id, locked and
 * exclude_from_agent_context (migration 20261021000000 added the last nine).
 */
export const FLAGGABLE: Record<string, string> = {
  customer: "brand_kit_company_profiles",
  company_icp: "brand_kit_company_profiles",
  audience_persona: "brand_kit_target_audience",
  ai_persona: "brand_kit_personas",
  product: "brand_kit_products",
  competitor: "brand_kit_competitors",
  expression_example: "expression_examples",
  logo_asset: "brand_kit_logo_assets",
  knowledge_file: "user_knowledge_file_uploads",
  objection: "brand_kit_objections",
  anti_slop_rule: "brand_kit_anti_slop_rules",
  attack_angle: "brand_kit_attack_angles",
  partner: "brand_kit_partners",
};

/** The record_type values the archive, restore and flag tools accept. */
export const FLAGGABLE_KINDS = Object.keys(FLAGGABLE);

/**
 * Kinds that share a table with another kind, and the profile_kind value that
 * tells them apart. Archive, restore and flag calls filter on it so a customer
 * id passed as company_icp is not touched.
 */
export const FLAGGABLE_PROFILE_KIND: Record<string, string> = {
  customer: "customer",
  company_icp: "company_icp",
};

/**
 * The write scope each kind needs, matching the section the kind's own
 * create/update/delete tools gate on (company-profile-handlers.ts,
 * mutate-handlers.ts, delete-handlers.ts, gtm-handlers.ts, partner-handlers.ts).
 * Flagging, archiving and restoring change what agents see, so they need the
 * same write scope as editing the record. knowledge_file is absent on purpose:
 * its tools gate on knowledge_files:write, not a kit section (see
 * FLAGGABLE_NEEDS_KNOWLEDGE_SCOPE).
 */
export const FLAGGABLE_SECTION: Record<string, BrandKitWriteSection> = {
  customer: "audience",
  company_icp: "audience",
  audience_persona: "audience",
  ai_persona: "personas",
  product: "products",
  competitor: "competitors",
  expression_example: "expression",
  logo_asset: "visuals",
  objection: "audience",
  anti_slop_rule: "governance",
  attack_angle: "audience",
  partner: "audience",
};

/** Kinds whose own tools need knowledge_files:write, like delete_knowledge_file. */
export const FLAGGABLE_NEEDS_KNOWLEDGE_SCOPE = new Set(["knowledge_file"]);

/** Write/delete tools that target one flaggable row, and the arg naming it. */
const LOCK_GUARDED: Record<string, { table: string; idArg: string }> = {
  update_customer_profile: { table: "brand_kit_company_profiles", idArg: "customer_id" },
  delete_customer_profile: { table: "brand_kit_company_profiles", idArg: "customer_id" },
  update_company_icp: { table: "brand_kit_company_profiles", idArg: "icp_id" },
  delete_company_icp: { table: "brand_kit_company_profiles", idArg: "icp_id" },
  update_audience_persona: { table: "brand_kit_target_audience", idArg: "persona_id" },
  delete_audience_persona: { table: "brand_kit_target_audience", idArg: "persona_id" },
  update_ai_persona: { table: "brand_kit_personas", idArg: "persona_id" },
  delete_brand_kit_persona: { table: "brand_kit_personas", idArg: "persona_id" },
  enrich_audience_persona: { table: "brand_kit_target_audience", idArg: "persona_id" },
  enrich_company_profile: { table: "brand_kit_company_profiles", idArg: "profile_id" },
  update_brand_kit_product: { table: "brand_kit_products", idArg: "product_id" },
  delete_brand_kit_product: { table: "brand_kit_products", idArg: "product_id" },
  enrich_product_details: { table: "brand_kit_products", idArg: "product_id" },
  update_brand_kit_competitor: { table: "brand_kit_competitors", idArg: "competitor_id" },
  delete_brand_kit_competitor: { table: "brand_kit_competitors", idArg: "competitor_id" },
  enrich_competitor_long_description: { table: "brand_kit_competitors", idArg: "competitor_id" },
  enrich_competitor_icp: { table: "brand_kit_competitors", idArg: "competitor_id" },
  refresh_competitor_intelligence: { table: "brand_kit_competitors", idArg: "competitor_id" },
  update_expression_example: { table: "expression_examples", idArg: "example_id" },
  delete_expression_example: { table: "expression_examples", idArg: "example_id" },
  update_logo_asset: { table: "brand_kit_logo_assets", idArg: "asset_id" },
  delete_logo_asset: { table: "brand_kit_logo_assets", idArg: "asset_id" },
  update_knowledge_file: { table: "user_knowledge_file_uploads", idArg: "file_id" },
  delete_knowledge_file: { table: "user_knowledge_file_uploads", idArg: "file_id" },
  update_objection: { table: "brand_kit_objections", idArg: "objection_id" },
  delete_objection: { table: "brand_kit_objections", idArg: "objection_id" },
  update_anti_slop_rule: { table: "brand_kit_anti_slop_rules", idArg: "rule_id" },
  delete_anti_slop_rule: { table: "brand_kit_anti_slop_rules", idArg: "rule_id" },
  update_attack_angle: { table: "brand_kit_attack_angles", idArg: "angle_id" },
  delete_attack_angle: { table: "brand_kit_attack_angles", idArg: "angle_id" },
  update_brand_kit_partner: { table: "brand_kit_partners", idArg: "partner_id" },
  delete_brand_kit_partner: { table: "brand_kit_partners", idArg: "partner_id" },
};

/** Which table a guarded tool checks, for tests. */
export function lockGuardTable(toolName: string): string | undefined {
  return LOCK_GUARDED[toolName]?.table;
}

/**
 * For read-by-id tools: an archived row, or one the user hid from assistants,
 * is not returned. List and context reads drop these rows with
 * `.is("archived_at", null).eq("exclude_from_agent_context", false)`; this is
 * the same rule for a caller that already knows the id.
 */
export function hiddenRecordError(
  row: { archived_at?: string | null; exclude_from_agent_context?: boolean | null },
  toolName: string,
) {
  if (row.archived_at) {
    return toolError("This record is archived.", {
      code: "record_archived",
      tool: toolName,
      recovery: "Ask the user whether to restore it with restore_archived_records.",
    });
  }
  if (row.exclude_from_agent_context === true) {
    return toolError("The user has hidden this record from assistants.", {
      code: "record_hidden",
      tool: toolName,
      recovery: "Do not use it. Ask the user if they want set_record_flags with exclude_from_agent_context: false.",
    });
  }
  return null;
}

/** Rejects assistant writes to a locked or archived row before the handler runs. */
export async function rejectIfLocked(
  toolName: string,
  args: Record<string, unknown>,
  supabaseAdmin: any,
) {
  const guard = LOCK_GUARDED[toolName];
  if (!guard) return null;
  const id = args[guard.idArg];
  if (typeof id !== "string") return null;
  const { data } = await supabaseAdmin.from(guard.table).select("locked, archived_at").eq("id", id).maybeSingle();
  if (!data) return null;
  if (data.locked === true) {
    return toolError("This record is locked by the user, so assistants cannot change or delete it.", {
      code: "record_locked",
      tool: toolName,
      recovery: "Ask the user to unlock it, or call set_record_flags with locked: false after they agree.",
    });
  }
  if (data.archived_at) {
    return toolError("This record is archived.", {
      code: "record_archived",
      tool: toolName,
      recovery: "Restore it with restore_archived_records first.",
    });
  }
  return null;
}
