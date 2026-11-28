// Canonical mapping from brand-kit section to the tools that read,
// preview, and write it. Surfaced via the `list_brand_kit_tools` MCP tool so
// agents can discover all tools for a section in one call instead of running
// multiple tool_search queries.
//
// When adding a new tool, update the matching section entry below.

export type SectionToolGroup = {
  read?: string[];
  preview?: string[];
  write?: string[];
  generate?: string[];
};

export type BrandKitSectionToolMap = Record<string, SectionToolGroup>;

export function buildBrandKitSectionToolMap(): BrandKitSectionToolMap {
  return {
    core: {
      read: ["get_brand_kit_core"],
      preview: ["preview_brand_kit_core_update"],
      write: ["upsert_brand_kit_core"],
      generate: ["scrape_brand_kit_website"],
    },
    // Personality is a tab of "Personality & Expressions" in the app; it keeps its own tools.
    personality: {
      read: ["get_brand_kit_personality"],
      preview: ["preview_brand_kit_personality_update"],
      write: ["upsert_brand_kit_personality"],
    },
    expression: {
      read: ["get_brand_kit_expression", "get_platform_expression", "list_platform_expressions"],
      preview: ["preview_brand_kit_expression_update"],
      write: ["upsert_brand_kit_expression"],
    },

    governance: {
      read: ["get_brand_kit_governance", "list_compliance_standards", "get_disclosure_diligence_questions"],
      preview: ["preview_brand_kit_governance_update"],
      write: ["upsert_brand_kit_governance", "set_platform_specific_rules"],
      generate: ["generate_disclosure_statement"],
    },
    products: {
      read: ["get_brand_kit_products"],
      write: ["create_brand_kit_product", "update_brand_kit_product", "delete_brand_kit_product"],
      generate: ["scrape_brand_kit_products", "enrich_product_details"],
    },
    audience: {
      read: ["get_brand_kit_audience", "list_persona_field_options"],
      preview: ["preview_generate_audience_persona"],
      write: ["create_audience_persona", "update_audience_persona", "delete_audience_persona"],
      generate: ["generate_audience_persona", "generate_target_audience", "detect_target_audiences", "enrich_audience_persona"],
    },

    partners: {
      read: ["get_brand_kit_partners"],
      write: ["create_brand_kit_partner", "update_brand_kit_partner", "delete_brand_kit_partner"],
    },
    customers: {
      read: ["get_brand_kit_customers", "analyze_customer_base", "suggest_lookalike_companies"],
      write: ["create_customer_profile", "update_customer_profile", "delete_customer_profile"],
      generate: ["detect_brand_kit_customers", "scrape_customer_profile", "enrich_company_profile"],
    },
    company_icps: {
      read: ["get_brand_kit_company_icps"],
      write: ["create_company_icp", "update_company_icp", "delete_company_icp", "recompute_fit"],
      generate: ["generate_company_icp", "enrich_company_profile"],
    },
    personas: {
      read: ["list_brand_kit_personas", "get_brand_kit_personas", "get_persona_system_prompt"],
      preview: ["preview_generate_ai_persona"],
      write: ["create_brand_kit_persona", "update_ai_persona", "delete_brand_kit_persona"],
      generate: ["generate_ai_persona"],
    },
    competitors: {
      read: ["get_brand_kit_competitors", "list_competitor_suggestions"],
      preview: ["preview_brand_kit_competitor_update"],
      write: ["create_brand_kit_competitor", "update_brand_kit_competitor", "delete_brand_kit_competitor", "dismiss_competitor_suggestions"],
      generate: ["refresh_competitor_intelligence", "enrich_competitor_long_description", "enrich_competitor_icp"],
    },

    seo: {
      read: ["get_brand_kit_seo"],
      write: ["upsert_brand_kit_seo"],
    },
    content_drafts: {
      read: ["list_content_drafts"],
      preview: ["preview_brand_content_draft"],
      write: ["approve_content_draft"],
      generate: ["draft_brand_content"],
    },
    expression_examples: {
      read: ["list_expression_examples"],
      write: ["create_expression_example", "update_expression_example", "delete_expression_example"],
    },
    logos: {
      read: ["list_logo_assets", "get_logo_asset", "get_brand_kit_logo_assets"],
      write: ["create_logo_asset", "update_logo_asset", "delete_logo_asset"],
    },
    knowledge_files: {
      read: ["list_knowledge_files", "get_knowledge_file"],
      write: ["upload_knowledge_file", "delete_knowledge_file", "create_knowledge_file_upload_url", "update_knowledge_file"],
    },
    root: {
      read: ["get_agent_briefing", "list_brand_kits", "get_brand_kit", "get_brand_kit_summary", "get_brand_kit_completeness", "audit_brand_kit", "get_recommended_next_step", "get_brand_context_for_agent", "get_write_history"],
      write: ["update_brand_kit", "batch_upsert"],
    },
    visuals: {
      read: ["get_brand_kit_visuals"],
      write: ["update_brand_kit_visuals"],
      generate: ["enrich_color_usage"],
    },
    content_library: {
      read: ["list_content_library", "get_content_library_item", "get_raw_scrape"],
      generate: ["scrape_content_library"],
    },
    social_profiles: {
      read: ["get_brand_kit_social_profiles"],
      write: ["request_social_profile_scrape"],
    },

    customer_quotes: {
      read: ["list_customer_quotes"],
      write: ["update_customer_quote"],
    },
    objections: {
      read: ["list_objections", "list_objection_library"],
      write: ["create_objection", "update_objection", "delete_objection", "create_objection_link", "delete_objection_link", "create_objection_evidence"],
    },
    // App: governance "Writing & anti-slop" tab (with writing constraints and drift prompts).
    anti_slop_rules: {
      read: ["list_anti_slop_rules"],
      write: ["create_anti_slop_rule", "update_anti_slop_rule", "delete_anti_slop_rule"],
    },
    attack_angles: {
      read: ["list_attack_angles"],
      write: ["create_attack_angle", "update_attack_angle", "delete_attack_angle"],
    },

    archetypes: {
      read: ["list_library_archetypes", "get_library_archetype"],
    },
    platforms: {
      read: ["list_governance_platforms"],
    },
  };
}
