/**
 * MCP 3.0 write surface: which 2.x handler each router selector reaches.
 *
 * Pure data plus one resolver, with no imports, so every name-keyed gate can
 * see through a router to the handler that actually runs:
 *
 *   - the credit rate limit (credential-limits.ts creditUnitsFor) counts the
 *     inner tool, so manage_competitor action=dismiss_suggestions costs 0 and
 *     action=accept_suggestions costs 1, exactly as the 2.x tools did;
 *   - the lock and archive guard (record-flags.ts rejectIfLocked) runs on the
 *     inner tool name and the inner arguments, inside the router;
 *   - batch_call resolves each operation the same way.
 *
 * The router handlers (mcp-server/tools/v3-write-handlers.ts) and the tool
 * definitions (mcp-server/tools-catalog-v3-write.ts) read these tables, so the
 * selector enums, the routing and the gates cannot drift apart.
 *
 * Inner names that are not 2.x tools (create_customer_quote,
 * extract_review_quotes, set_platform_expression_overrides) are 3.0 handlers
 * reachable only through a router; they never appear in tools/list.
 */

export interface RouterSpec {
  /** The argument that picks the inner handler. */
  selector: "action" | "source" | "target" | "kind";
  /** Selector value to inner handler name. */
  routes: Record<string, string>;
  /** manage_company_profile also takes kind; the inner name depends on both. */
  kindRoutes?: Record<string, Record<string, string>>;
}

export const V3_ROUTERS: Record<string, RouterSpec> = {
  manage_product: { selector: "action", routes: { create: "create_brand_kit_product", update: "update_brand_kit_product" } },
  manage_partner: { selector: "action", routes: { create: "create_brand_kit_partner", update: "update_brand_kit_partner" } },
  manage_audience_persona: { selector: "action", routes: { create: "create_audience_persona", update: "update_audience_persona" } },
  manage_ai_persona: { selector: "action", routes: { create: "create_brand_kit_persona", update: "update_ai_persona" } },
  manage_expression_example: { selector: "action", routes: { create: "create_expression_example", update: "update_expression_example" } },
  manage_logo_asset: { selector: "action", routes: { create: "create_logo_asset", update: "update_logo_asset" } },
  manage_visual_asset: {
    selector: "action",
    routes: { create_upload_url: "create_visual_asset_upload", finalize: "finalize_visual_asset_upload", cancel: "cancel_visual_asset_upload" },
  },
  manage_anti_slop_rule: {
    selector: "action",
    // switch_house_rule: one house or baseline rule off or on for this kit, with a reason (house rules, round 3).
    routes: { create: "create_anti_slop_rule", update: "update_anti_slop_rule", switch_house_rule: "set_rule_override" },
  },
  manage_attack_angle: { selector: "action", routes: { create: "create_attack_angle", update: "update_attack_angle" } },
  manage_company_profile: {
    selector: "action",
    routes: { create: "", update: "", recompute_fit: "recompute_fit" },
    kindRoutes: {
      customer: { create: "create_customer_profile", update: "update_customer_profile" },
      company_icp: { create: "create_company_icp", update: "update_company_icp" },
    },
  },
  manage_competitor: {
    selector: "action",
    routes: {
      create: "create_brand_kit_competitor",
      update: "update_brand_kit_competitor",
      accept_suggestions: "accept_brand_kit_competitors",
      dismiss_suggestions: "dismiss_competitor_suggestions",
      // Win and loss reasons with evidence (decision C2); 3.0-only inner handlers.
      add_outcome: "create_competitor_outcome",
      remove_outcome: "delete_competitor_outcome",
    },
  },
  manage_customer_quote: {
    selector: "action",
    routes: { create: "create_customer_quote", update: "update_customer_quote", create_from_review: "extract_review_quotes" },
  },
  manage_knowledge_file: {
    selector: "action",
    routes: { upload: "upload_knowledge_file", create_upload_url: "create_knowledge_file_upload_url", update: "update_knowledge_file" },
  },
  manage_objection: {
    selector: "action",
    routes: {
      create: "create_objection",
      update: "update_objection",
      link: "create_objection_link",
      unlink: "delete_objection_link",
      add_evidence: "create_objection_evidence",
    },
  },
  archive_records: {
    selector: "action",
    routes: { archive: "archive_records", restore: "restore_archived_records", set_flags: "set_record_flags" },
  },
  scrape_source: {
    selector: "source",
    routes: {
      website: "scrape_brand_kit_website",
      reviews: "scrape_brand_kit_reviews",
      social_profile: "scrape_brand_kit_social_profile",
      company_url: "scrape_customer_profile",
      content_library: "scrape_content_library",
      products: "scrape_brand_kit_products",
    },
  },
  enrich_record: {
    selector: "target",
    routes: {
      audience_persona: "enrich_audience_persona",
      company_profile: "enrich_company_profile",
      product: "enrich_product_details",
      competitor_positioning: "enrich_competitor_long_description",
      competitor_icp: "enrich_competitor_icp",
      competitor_refresh: "refresh_competitor_intelligence",
      color_usage: "enrich_color_usage",
    },
  },
  generate_records: {
    selector: "kind",
    routes: {
      audience_candidates: "detect_target_audiences",
      audience_persona: "generate_target_audience",
      customers: "detect_brand_kit_customers",
      company_icps: "generate_company_icp",
      // persist: false (and no dry_run) goes to preview_generate_ai_persona.
      ai_persona: "generate_ai_persona",
      disclosure_statement: "generate_disclosure_statement",
      competitor_suggestions: "discover_brand_kit_competitors",
    },
  },
  draft_brand_content: { selector: "action", routes: { draft: "draft_brand_content", approve: "approve_content_draft" } },
};

/** generate_records kinds that take persist, and the default (nothing saved unless asked). */
export const GENERATE_PERSIST_KINDS = new Set(["audience_persona", "customers", "company_icps", "ai_persona"]);

/** Valid selector values for a router, in definition order. */
export function selectorValues(router: string): string[] {
  return Object.keys(V3_ROUTERS[router]?.routes ?? {});
}

export const COMPANY_PROFILE_KINDS = ["customer", "company_icp"] as const;

/**
 * The inner handler a router call reaches, or null when the call is not a
 * router call or its selector is invalid (the router itself reports why).
 * Used by gates that must not trust the outer name.
 */
export function resolveV3Inner(name: string, args: Record<string, unknown> | undefined): string | null {
  const spec = V3_ROUTERS[name];
  if (!spec) return null;
  const a = args ?? {};
  const value = a[spec.selector];
  if (typeof value !== "string" || !(value in spec.routes)) return null;
  if (spec.kindRoutes && value !== "recompute_fit") {
    const kind = a.kind;
    if (typeof kind !== "string" || !spec.kindRoutes[kind]) return null;
    return spec.kindRoutes[kind][value] ?? null;
  }
  if (name === "generate_records" && value === "ai_persona" && a.persist !== true && a.dry_run !== true) {
    return "preview_generate_ai_persona";
  }
  return spec.routes[value] || null;
}

// ------------------------------------------------------------------ update_brand_kit

export interface UpdateSectionSpec {
  /** The 2.x handler that writes this section. */
  tool: string;
  /** Write scope the handler checks (update_brand_kit's root fields have always gated on visuals). */
  scope: "core" | "personality" | "expression" | "governance" | "visuals" | "seo";
  /** Tables the handler writes, snapshotted so a later section's failure can revert this one. */
  tables: string[];
  /** Sub-objects inside the section that a second handler writes. */
  extras?: Record<string, { tool: string; tables: string[] }>;
}

/** Section key to handler, in the order sections are applied. */
export const UPDATE_SECTIONS: Record<string, UpdateSectionSpec> = {
  basics: { tool: "update_brand_kit", scope: "visuals", tables: ["brand_kits"] },
  visuals: { tool: "update_brand_kit_visuals", scope: "visuals", tables: ["brand_kits"] },
  core: { tool: "upsert_brand_kit_core", scope: "core", tables: ["brand_kit_core"] },
  personality: { tool: "upsert_brand_kit_personality", scope: "personality", tables: ["brand_kit_personality"] },
  expression: {
    tool: "upsert_brand_kit_expression",
    scope: "expression",
    tables: ["brand_kit_expression", "brand_kits"],
    extras: { platform_overrides: { tool: "set_platform_expression_overrides", tables: ["social_profiles"] } },
  },
  governance: {
    tool: "upsert_brand_kit_governance",
    scope: "governance",
    tables: ["brand_kit_governance"],
    extras: { platform_rules: { tool: "set_platform_specific_rules", tables: ["brand_kit_governance"] } },
  },
  seo: { tool: "upsert_brand_kit_seo", scope: "seo", tables: ["brand_kit_seo"] },
};

export const UPDATE_SECTION_KEYS = Object.keys(UPDATE_SECTIONS);

/**
 * Kit settings an assistant may not change, with the reason quoted back.
 * validation_mode decides whether an assistant's writes to reviewed records
 * go to a person's review queue; letting the assistant set it to
 * write_through would let it skip that review.
 */
export const HUMAN_ONLY_KIT_FIELDS: Record<string, string> = {
  validation_mode:
    "validation_mode decides whether assistant writes to reviewed records wait in the review queue, so only a person can change it (brand kit settings, Validation, in the app).",
};
