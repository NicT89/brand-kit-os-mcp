/**
 * Server `instructions`, sent in the `initialize` result (an optional field
 * since MCP 2024-11-05) and in the `server/discover` result (2026-07-28).
 *
 * WHY THIS EXISTS
 *
 * Three rules used to be repeated, word for word, in tool descriptions: the
 * dry-run rule on 54 write tools, the generate-tool note on 16 generate tools,
 * and the review-queue rule on 12 GTM write tools. That was about 13KB of every
 * `tools/list`, sent per conversation. Each rule now lives here once, and the
 * descriptions keep only their short marker ([WRITE TOOL], [GENERATE ...]).
 *
 * Only verbatim-repeated text belongs here. A rule that applies to one tool
 * stays in that tool's description, where tool search can match it.
 *
 * The sentences quoted below are the exact text removed from the descriptions;
 * a contract test asserts each one appears here and in no tool description, so
 * a rule cannot be dropped on the way.
 */

import { PROVENANCE_RULE } from "./provenance.ts";

export const WRITE_TOOL_RULE =
  "Always call with dry_run: true first, present the returned preview to the user, and wait for explicit confirmation before calling without dry_run.";

export const GENERATE_TOOL_RULE =
  "Use the create_target_audience or create_ai_persona_guided MCP prompts when you need a confirmation step before generation.";

export const REVIEW_QUEUE_RULE =
  "If a person already reviewed the item (or the kit reviews every change), nothing is written: the change is staged for their approval and the response has routed_to_review: true and a proposal_id. Tell the user it is waiting in their review queue; do not retry.";

export const SERVER_INSTRUCTIONS = [
  "Brand Kit OS stores brand kits: voice, visual identity, audiences, personas, products, competitors and governance rules for each brand the user manages.",
  "Start a new conversation with get_agent_briefing. Without a brand_kit_id it lists the kits this user can access; never guess a kit id.",
  `Write tools (every tool that is not read-only): ${WRITE_TOOL_RULE} Tools with several actions take action (or kind, source, target); an argument the action does not take is rejected with the valid ones.`,
  `Jobs that spend credits (scrape_source, enrich_record, generate_records, manage_competitor accept_suggestions, manage_customer_quote create_from_review, draft_brand_content draft, create_brand_kit_from_url) need dry_run: true and then confirm: true, and return run_id: poll get_run. ${GENERATE_TOOL_RULE}`,
  `Review queue: manage_objection, manage_anti_slop_rule and manage_attack_angle follow the kit's validation mode. ${REVIEW_QUEUE_RULE}`,
  PROVENANCE_RULE,
  "Human approval: review_records can reject anything waiting for review, but only a person approves it in the app, except a quote that passes the verbatim check. There are no hard deletes: archive_records archives and restores.",
].join("\n\n");
