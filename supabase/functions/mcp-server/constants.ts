import { MCP_SCOPES } from "../_shared/mcp-scopes.ts";

// MCP endpoints use wildcard CORS since external tools (Claude Desktop, etc.) call this endpoint.
export const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  // mcp-protocol-version, mcp-method and mcp-name are required on every MCP
  // 2026-07-28 request. A browser client whose preflight is refused them falls
  // back to the legacy handshake instead of using the modern era.
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, mcp-session-id, mcp-protocol-version, mcp-method, mcp-name",
  // WWW-Authenticate must be exposed explicitly: it is not a CORS-safelisted
  // response header, so without this a browser fetch() reads null even though
  // the header is on the wire. That hides the RFC 9728 resource_metadata
  // pointer in our 401 challenge from any browser-based client doing OAuth
  // discovery — and from the /mcp-documentation status page, which reported
  // "401 returned but no resource_metadata" while curl saw the header fine.
  "Access-Control-Expose-Headers": "mcp-session-id, WWW-Authenticate",
};

/**
 * The legacy (handshake) protocol version. `initialize` always answers with
 * it, whatever the client asked for, exactly as before 2.19.0.
 */
export const PROTOCOL_VERSION = "2024-11-05";

/**
 * The modern (stateless, per-request `_meta`) protocol version. A request whose
 * `params._meta` carries `io.modelcontextprotocol/protocolVersion` is served
 * under this revision's rules; see protocol.ts.
 */
export const MODERN_PROTOCOL_VERSION = "2026-07-28";

/** What `server/discover` advertises, newest first. Only versions we implement. */
export const SUPPORTED_PROTOCOL_VERSIONS = [MODERN_PROTOCOL_VERSION, PROTOCOL_VERSION];
// 2.0.0: get_brand_kit_products dropped the flat target_company_icp_id /
// target_persona_ids fields in favour of the generic `associations` array.
// 2.0.3: fixed get_brand_kit_completeness crash (undeclared allProfiles),
// plain-string style payloads no longer wipe stored slots, antiArchetypes
// accept plain-string names, social scrape dry-run estimates use the real
// per-item price, and create_logo_asset was added.
// 2.1.0: create/update_brand_kit_product accept product_url, maturity_stage,
// pricing_model and use_cases; three get_brand_kit_completeness checks
// (brand_story, products_have_descriptions, has_fonts) stopped failing
// populated kits.
// 2.1.1: get_brand_kit_completeness also selects color_details, so
// colors_have_usage_guidance can fire instead of failing on every kit.
// 2.1.2: company-profile vocabulary resolution moved to _shared so the AI write
// paths can apply the same rules.
// 2.2.0: create/update_brand_kit_product accept the service fields
// (offering_type, deliverables, engagement_model, duration_sla,
// pricing_structure); enrich_product_details takes fields_to_regenerate;
// decision-maker coverage is grouped by role family in both completeness and
// check_brand_kit_consistency (persona_coverage_gap).
// 2.2.1: deno check reaches zero errors. delete_logo_asset and
// scrape_brand_kit_social_profile now gate on the "visuals" section scope (they
// named sections that do not exist, so granular-scope keys were always denied);
// the disclosure generator's timeout error now carries a label.
// 2.3.0: company-profile writes rescore the kit's fit tiers. Dormant until the
// fit columns exist, so deploying this ahead of the migration is a no-op. Was
// numbered 2.2.0 on its branch; renumbered because main shipped an unrelated
// 2.2.0 (product service fields) and 2.2.1 first.
// 2.3.1: the fit_* columns are declared as system fields, so the field-registry
// gate stops failing after the types regen. No runtime behavior change.
// 2.3.2: OAuth discovery advertises the refresh_token grant and the revocation
// endpoint, so a connector can renew instead of lapsing at 30 days. Renumbered
// from 2.3.1, which main took first for the fit-registry fix. Whoever merges
// first owns the number; read it on the base before bumping, never from the
// working copy.
// 2.3.3: personality traits carry optional but_not and example. Both write
// tools accept them, and get_brand_context_for_agent renders each trait as a
// pair with its description and example instead of a comma list of names.
// Numbered past 2.3.2, which Claude_Code holds for the OAuth release.
// 2.4.0: free-tier accounts connect as a read-only preview. Tools without
// readOnlyHint return access_denied for tiers outside base/premium/max/trial.
// 2.4.1: the free-tier preview no longer includes the read-only tools that
// spend AI or Firecrawl credits without charging (see tier-gate.ts).
// 2.4.2: stable voice vs contextual tone; canonical dimension precedence and optional humor.
// 2.5.0: bounded competitor scrapes, skip_scrape, structured confirmation errors, request_id.
// 2.6.0: approve_write_batch issues a 10-minute confirm_token covering up to 50 writes.
// 2.7.0: typed field validation, price_text, competitor intel fields + sources, confirm_token on every write tool.
// 2.8.0: enrich_competitor_icp accepts guidance and returns a richer free preview.
// 2.9.0: locked / exclude_from_agent_context flags, archive_records + restore_archived_records.
// 2.9.1: hidden records left out of every read tool; locks also block enrich tools and batch_call.
// 2.10.0: brand content drafting (free preview, paid draft, approve to save).
// 2.11.0: recompute_fit, doctor, knowledge-file upload links + update_knowledge_file, docx/audio,
//         ICP anti_icp/signals and employee ranges (fit formula v2).
// 2.12.0: (main) GTM wave 1 tools: objections, objection links/evidence, anti-slop rules, attack angles.
// 2.12.1: OAuth discovery advertises the refresh_token grant and the revocation
// endpoint (carried on Claude_Code as 2.3.2, then 2.11.1; renumbered above main's
// 2.12.0 at the Claude_Code -> main promotion on 2026-10-08).
// 2.15.2: per-credential rate limits (requests by plan, credit-spending ops
//         separately), Retry-After on every 429, downstream 429s retryable.
// 2.16.0: GTM writes follow the kit's validation mode (reviewed items route to the
//         review queue); check_brand_kit_consistency gains a draft_text mode.
// 2.18.0: implements server/discover (MCP 2026-07-28 MUST), advertising only
//         2024-11-05, with ttlMs + cacheScope so clients can cache it.
// 2.18.1: archive_records / restore_archived_records / set_record_flags check
//         the credential's write scope; delete tools are annotated destructive
//         and web-fetching tools open-world; two prompts read real columns and
//         skip archived or agent-hidden personas. All notifications/* are
//         acknowledged, so notifications/cancelled no longer returns -32601.
// 2.18.2, 2.18.3: Lovable releases on main (font-list pick in
//         create-brand-kit-from-url; delete_brand_kit_partner annotations).
// 2.18.4: update_brand_kit_visuals mirrors the flat colour columns into
//         color_details.<role>.light.hex, so exports and completeness no
//         longer read a stale colour after a flat-column write.
// 3.0.0-alpha.1: unreleased. One release combining work that was developed
//         under its own numbers on separate branches; none of those numbers
//         ships on its own:
//   - read surface (3.0.0-alpha.1, surface-v3.ts): 11 read tools replace 60
//         retired reads and previews in tools/list, and tools/call refuses
//         the retired names. Writes are unchanged.
//   - protocol (was 2.19.0): dual-era. Serves MCP 2026-07-28 (stateless,
//         per-request _meta, resultType, ttlMs/cacheScope, Mcp-Method/Mcp-Name
//         validation) alongside the unchanged 2024-11-05 handshake;
//         server/discover advertises both. tools/list is sorted by name, and
//         the server sends `instructions`, which now carry the write, generate
//         and review-queue rules that were repeated verbatim in tool
//         descriptions.
//   - task types and runs (was 2.18.5): get_brand_context_for_agent reads its
//         task types from the registry (_shared/brand-context-task-types.ts),
//         logs task_type/platform on the request log, and the registry is
//         readable as library://task-types. Four job tools return run_id
//         (agent_runs progress row).
//   - archive and kit semver (was 2.19.0): archive_records /
//         restore_archived_records / set_record_flags take all thirteen record
//         kinds; reads of the nine new kinds drop archived and agent-hidden
//         rows; get_agent_briefing returns version_label. Needs migrations
//         20261021000000 and 20261021000100 applied first.
//   - quote review pipeline (was 2.18.6): list_customer_quotes returns status
//         and approval_source and only approved quotes by default
//         (include_proposed opts into quotes waiting for review; rejected are
//         never returned). Under the 3.0 read surface it is reached as
//         get_brand_kit sections=[customer_quotes], whose filter passes
//         include_proposed through. update_customer_quote re-checks an
//         approved quote whose text changes and demotes it to proposed unless
//         still verbatim in its linked review. Needs migration
//         20261021120000_review_quote_pipeline applied before deploy.
//   - write surface (3.0.0-alpha.2, surface-v3.ts V3_RETIRED_WRITE_TOOLS):
//         23 write tools (update_brand_kit by section, manage_<record> by
//         action, scrape_source, enrich_record, generate_records,
//         review_records, archive_records) replace 79 retired write names (66
//         merged writes and the 13 hard deletes); get_run added; get_brand_context_for_agent rejects
//         unknown task types and reports what it loaded. Needs migration
//         20261021180000 so 'delete' audit rows (manage_objection unlink) insert.
// 3.0.0-alpha.3: create_logo_asset (manage_logo_asset create) fills the
//         built-in Primary Logo / Favicon / OG Image slot when the key is a
//         spelling of it ('og-image', 'primary-logo', a "Primary Logo" label),
//         refuses a second row for a filled slot with the asset_id to update,
//         and keeps brand_kits.logo_url / favicon_url / og_image_url in step
//         when empty. Pairs with migration 20261025000000.
// 3.0.0-alpha.4: manage_visual_asset (create_upload_url, finalize, cancel):
//         agents upload images, video and audio to Visual Assets through a
//         signed URL, with the same type, first-byte and quota rules as the
//         app (_shared/visual-asset-upload.ts). Needs the visual-asset-upload
//         migration (Drizzle 0031) applied, which it is.
// 3.0.0-alpha.5: create_logo_asset / update_logo_asset (manage_logo_asset)
//         download the image and store it in the kit's own bucket instead of
//         saving the caller's URL, and refuse a URL that does not serve an
//         image (e.g. a dead link). update_logo_asset now accepts url, which
//         alpha.3's "slot already filled" message already told agents to use.
// 3.0.0-alpha.6: get_brand_kit sections: ["visual_assets"] lists the kit's
//         Visual Assets (images, video, audio) with URLs and metadata;
//         filter: media, asset_type, tags, limit; ids return full rows with
//         ai_analysis. Read routers now reach the 3.0-only inner handlers
//         (INNER_HANDLERS), as the write routers already did.
// 3.0.0-alpha.8: free writes return an access-checked change preview or research
//         plan, never pretend submitted arguments are generated/saved content.
// 3.0.0-alpha.9: check_draft returns not_checked (rules it cannot test, such
//         as prose writing constraints, with their severity) and
//         rules_not_checked; banned terms also match their regular forms
//         (cheap catches cheaper). Found testing the Xurrent kit 2026-10-27.
// 3.0.0-alpha.10: manage_customer_quote create needs a source (source_url,
//         read by the server for 1 credit, or a markdown knowledge_file_id)
//         and is checked against it like customer detection: verbatim,
//         speaker within 300 characters, role stated. All pass: approved
//         (system_verbatim); otherwise proposed. Pasted source text and
//         verified flags are refused. Customer create/update take hq_country,
//         hq_state, why_they_buy, proof_quote, proof_source_url,
//         peer_companies, employee_min/max. Persona company_type and education
//         schemas are open (suggestions, not enums); get_brand_kit audience
//         rejects unknown field names (customer-evidence decision [4.1]).
// 3.0.0-alpha.11: token billing takes the server's admin client for the
//         kit-owner lookup instead of building a second one (D-20261103-9218).
// 3.0.0-alpha.12: customer-evidence round 2. Quotes record their source
//         (source_kind web_page|pdf|document|call|email|review|manual,
//         source_locator, evidence_ref); manage_customer_quote create takes PDF
//         and call-transcript knowledge files, call_time and external_ref;
//         attached files are read in-house, never sent to Firecrawl. Personas:
//         representative_testimonial_id, objections, buying_role,
//         validation_status, sourced-only B2B demographics. Competitors:
//         competitor_source, competes_with_product_ids, add_outcome /
//         remove_outcome. Anti-slop rules: owner brand|operator (operator rules
//         became house rules, applied to every kit, in alpha.16);
//         apply_operator_rules on check_draft and draft_brand_content; write
//         responses carry lint_warnings; audit_brand_kit view governance_lint.
//         Company names match in full or shortened form.
// 3.0.0-alpha.13: write tools take basis, source_ref and run_id and send them
//         to the kit change log as author ai (provenance [8.2] PR 2a); a
//         trailing "(inferred)"-style label is moved out of written text.
// 3.0.0-alpha.14: review fixes. negative_directory keeps owner over MCP; a ban
// shared by brand and operator keeps both platform scopes; an unnamed transcript
// speaker is never credited to the named speaker before; customer stories and
// bare "Customers" index pages are recognised by the classifier.
// 3.0.0-alpha.15: customer-evidence round 3. scrape_source source "products"
//         (product, platform and pricing pages; offerings saved with
//         catalog_role and parent; 1 credit per page, up to 7) and
//         create_brand_kit_from_url products. Competitor suggestions put
//         brand-named competitors from the brand's own comparison pages first,
//         linked to the product they compete with; matched rows are upgraded
//         to brand_named. A quote's original source is never cleared. Persona
//         reads drop the legacy objections_verbatim duplicate (still accepted
//         as an alias on write).
// 3.0.0-alpha.16: house rules on by default. A built-in baseline (AI-giveaway
//         terms, no em dashes) and the account's house rules (operator kit
//         rules) apply to every kit the account owns or works on; a kit can
//         switch one off with a reason (manage_anti_slop_rule action
//         switch_house_rule). apply_operator_rules now means "apply house and
//         baseline rules"; check_draft and draft responses return house_rules;
//         violations and lint warnings carry origin.
// 3.0.0-alpha.17: OAuth discovery advertises client_id_metadata_document_supported,
//         so Claude can connect with its published identity; Dynamic Client
//         Registration accepts refresh_token (it never succeeded before).
// 3.0.0-alpha.19: persona quotes (decision B3 revised 2026-11-05).
//         representative_quote is written again: a stand-in used when no
//         customer quote is linked, tidied on write and read back with
//         representative_quote_label (never as a customer's words).
//         Enrichment picks an approved customer quote by role and company or
//         writes one; the kit home's review queue suggests quote-to-persona
//         links (suggest-persona-quote-links, accepted via
//         accept-field-proposals).
// 3.0.0-alpha.21: tools that run an edge function forward request_id and
//         run_id to it, so the function's own writes join the same
//         change-log run (provenance [8.2] PR 2b).
// 3.0.0-alpha.22: manage_product accepts source-stated catalog_role and
//         same-kit parent_product_id; shared benefit/deliverable vocabulary.
// 3.0.0-alpha.23: manage_knowledge_file honours dry_run (it wrote on every
//         preview; update with content overwrote the stored file) and upload
//         accepts sensitivity, version, attribution. Reads return what writes
//         set: core carries the kit basics, expression carries brand_voice,
//         sections ["all"] returns every competitor and logo column,
//         list_content_drafts returns brief, audience_id, created_at, the
//         context bundle falls back to short_description. Competitor reads
//         summarize raw_scrape_data.
// 3.0.0-alpha.24: card lists. Every list in core, personality, expression
//         and governance takes { add, update, archive, restore }; cards carry
//         stable ids; nothing is deleted (archive hides, restore returns). A
//         shorter whole list is refused for that field. Objects merge. One
//         bad field no longer blocks the rest. Section writes are guarded on
//         updated_at and re-apply on a lost race. Reads hide archived cards.
// 3.0.0-alpha.25: no tool change. _shared/product-field-specs.ts gains
//         productFieldHelp(), the app's hover text built from the same field
//         definitions the tools use.
// 3.0.0-alpha.26: generation records. manage_visual_asset finalize takes
//         `generation` (prompt, model, provider, prompt structure, brand kit
//         inputs, reference assets, parameters) for AI-generated files; it is
//         stored at source_metadata.generation and the visual_assets list
//         flags generated assets with their model.
// 3.0.0-alpha.27: manage_visual_asset finalize also reads `generation` sent
//         as a JSON string, which a client with a tool list cached from before
//         alpha.26 sends because it does not know the field is an object.
// 3.0.0-alpha.28: get_brand_kit gains sections: ["reviews"] (review sites
//         for the brand and its competitors, with their reviews; filter
//         competitor_id, limit). social_profiles returns the company detail
//         columns (tagline, industry, headquarters, size, founded, website)
//         and "all" no longer includes personal profiles. get_source_content
//         social_posts carries comments (capped at 20) and media paths.
// 3.0.0-alpha.29: no tool change. Successful connection housekeeping
//         (initialize, ping, server/discover, */list, notifications) is no
//         longer written to mcp_request_logs; failures still are.
// 3.0.0-alpha.30: get_brand_kit sections: ["reviews"] returns every piece of
//         review metadata the scrape stored (pros, cons, the reviewer's job
//         title, industry and company size, sub-ratings, incentivized,
//         switching and alternatives), read from `extra` where the columns
//         are empty, and leaves out empty keys (tools/review-compact.ts).
//         Each review's shape changes: reviewer fields nest under `reviewer`.
// 3.0.0: the 3.0 series leaves pre-release (its rollout, D-20261021-01, closed
//         2026-10-27). reviews_stored counts each site's stored reviews at any
//         filter.limit; each site's reviews are read on their own, so the
//         server's row cap can no longer drop one site's for another's; and a
//         visual asset over 2 GB fails with file_too_large, not validation_error.
// 3.0.1 (2026-12-14): credits are charged and refunded atomically; refunds
// credit the kit owner who was charged, not the acting team member.
// 3.0.2 (2026-12-17): shared rate-limit module gains spendTokens for post-work
// charges; no MCP tool behaviour changes.
// 3.0.3 (2026-12-23): the 24 write tools advertise destructiveHint: true, as the
// Claude directory review criteria require for tools that modify data.
export const SERVER_VERSION = "3.0.3";

export const AI_GATEWAY_TIMEOUT_MS = 60_000;
export const TOOL_CALL_TIMEOUT_MS = 90_000;

// Rate-limit settings live in _shared/mcp/limits.ts so public-api can bundle
// them without the rest of mcp-server.
export { LAST_USED_THROTTLE_MS, RATE_LIMIT_MAX_REQUESTS, RATE_LIMIT_WINDOW_MS } from "../_shared/mcp/limits.ts";

export const SESSION_TTL_MS = 30 * 60 * 1000;

export const readOnlyAnnotation = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

/**
 * Every write. destructiveHint is true because these tools change stored data
 * (an update overwrites fields), and the Claude directory review criteria require
 * "destructiveHint: true for tools that modify or delete data" (D-20261219-8667).
 * Clients may ask the user before each call, which matches the dry_run then
 * confirm flow. The server classifies writes from readOnlyHint, not from this.
 */
export const writeAnnotation = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
};

/**
 * Hard deletes. destructiveHint tells clients this cannot be undone, so they
 * can ask before running it; writeAnnotation said false until 3.0.3, which put a
 * delete on the same footing as an edit (D-20261016-09).
 */
export const deleteAnnotation = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: false,
};

export const WRITE_SCOPE = MCP_SCOPES.KNOWLEDGE_FILES_WRITE;
export const BRAND_KIT_WRITE_SCOPE = MCP_SCOPES.BRAND_KIT_WRITE;

export const fieldsParam = {
  fields: {
    type: "array",
    items: { type: "string" },
    description: "Optional subset of fields to return. Omit to return all data for the section.",
  },
};

export const dryRunParam = {
  dry_run: {
    type: "boolean",
    description:
      "If true, returns the data that would be written without committing. Always use dry_run first, present the proposed changes to the user, and wait for explicit confirmation before calling without dry_run.",
  },
};

export const confirmParam = {
  confirm: {
    type: "boolean",
    description:
      "Optional explicit commit flag. Required only when the calling user has enabled 'Require confirmation on MCP writes' in their settings; otherwise it is a no-op. When required, the standard flow is: call with `dry_run: true` to preview, then re-call with `confirm: true` (and no dry_run) to commit.",
  },
};

// The rule each marker stands for lives once in the server instructions
// (instructions.ts), not repeated in every tool's description: 54 write tools
// and 16 generate tools carried the same sentence.
export const WRITE_GOVERNANCE_PREFIX = "[WRITE TOOL] ";

export const GENERATE_PREFIX = "[GENERATE — costs 1 token, writes immediately] ";

export const TOOLS_WITHOUT_BRAND_KIT_ID_ARG = new Set([
  "list_brand_kits",
  "list_brand_kit_tools",
  "get_knowledge_file",
  "get_logo_asset",
  "list_library_archetypes",
  "get_library_archetype",
  "list_governance_platforms",
  "list_persona_field_options",
  "list_expression_example_platforms",
  "list_expression_example_context_types",
  "get_account_settings",
  "doctor",


  "list_compliance_standards",
  "list_objection_library",
  "get_agent_briefing",
  "get_disclosure_diligence_questions",
  // 3.0: platform reference libraries, not tied to a kit.
  "get_reference",
  // Takes a run_id; access is checked against the run's own kit.
  "get_run",

  // Creates the brand kit, so it takes a url instead of a brand_kit_id.
  "create_brand_kit_from_url",
]);


