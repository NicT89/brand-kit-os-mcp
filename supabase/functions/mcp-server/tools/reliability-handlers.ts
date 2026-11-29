/**
 * Reliability helpers surfaced to agents:
 *   • get_account_settings          — check the write-confirmation requirement once per session
 *   • verify_write                  — cheap confirmation that a write actually persisted
 *   • check_brand_kit_consistency   — cross-section gaps (personas vs. real customer roles, etc.)
 */

import { uncoveredDecisionMakerClusters } from "../role-clusters.ts";
import type { ToolHandler } from "./types.ts";
import { SCOPE_DENIED_RECOVERY, toolError } from "../tool-errors.ts";
import { jsonContent, requireBrandKitReadAccess } from "./access-helpers.ts";
import { splitCompanyProfiles } from "../../_shared/company-profile-kinds.ts";
import { KNOWN_ISSUES } from "../known-issues.ts";
import { fingerprint } from "../write-fingerprint.ts";
import { assertBrandKitMcpWriteAllowed, assertMcpWriteConfirmation, hashConfirmToken } from "../validation.ts";
import { actionableErrorPercent, attributeErrors } from "./error-attribution.ts";
import { FLAGGABLE, FLAGGABLE_NEEDS_KNOWLEDGE_SCOPE, FLAGGABLE_PROFILE_KIND, FLAGGABLE_SECTION } from "../record-flags.ts";
import { assertBrandKitSectionScope } from "../scope-gate.ts";
import { WRITE_SCOPE } from "../constants.ts";
import { recordAuditFields } from "../audit.ts";
import { checkDraft } from "../../_shared/anti-slop-check.ts";
import { ruleCount } from "../../_shared/anti-slop-rules.ts";
import { lintExistingContent, loadDraftRules } from "../../_shared/kit-writing-rules.ts";
import { houseRulesReport } from "../../_shared/house-rules.ts";

/** Longest draft the deterministic check accepts, in characters. */
export const MAX_DRAFT_CHARS = 50_000;

/** Tables a caller may verify, mapped to how the row is addressed. */
const VERIFIABLE: Record<string, "brand_kit_id" | "id"> = {
  brand_kit_core: "brand_kit_id",
  brand_kit_expression: "brand_kit_id",
  brand_kit_personality: "brand_kit_id",
  brand_kit_governance: "brand_kit_id",
  brand_kit_seo: "brand_kit_id",
  brand_kits: "id",
  brand_kit_products: "id",
  brand_kit_personas: "id",
  brand_kit_target_audience: "id",
  brand_kit_company_profiles: "id",
  brand_kit_competitors: "id",
  expression_examples: "id",
  brand_kit_logo_assets: "id",
};

function nonEmpty(value: unknown): boolean {
  if (value === null || value === undefined || value === "") return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") return Object.keys(value as Record<string, unknown>).length > 0;
  return true;
}

/** Roles named in enriched customer data (decision makers, buying committee). */
function rolesFromCustomer(row: Record<string, unknown>): string[] {
  const out: string[] = [];
  const push = (v: unknown) => {
    if (typeof v === "string" && v.trim()) out.push(v.trim());
  };
  for (const key of ["decision_makers"]) {
    const raw = row[key];
    if (Array.isArray(raw)) {
      for (const entry of raw) {
        if (typeof entry === "string") push(entry);
        else if (entry && typeof entry === "object") {
          const e = entry as Record<string, unknown>;
          push(e.role ?? e.title ?? e.job_title ?? e.name);
        }
      }
    } else if (typeof raw === "string") {
      raw.split(/[,;]/).forEach(push);
    }
  }
  return out;
}

function normalizeRole(role: string): string {
  return role.toLowerCase().replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();
}

function roleCovered(role: string, personaText: string[]): boolean {
  const norm = normalizeRole(role);
  if (!norm) return true;
  const words = norm.split(" ").filter((w) => w.length > 3);
  return personaText.some((text) => text.includes(norm) || words.some((w) => text.includes(w)));
}

export const reliabilityHandlers: Record<string, ToolHandler> = {
  doctor: async (ctx) => {
    const { userId, supabaseAdmin } = ctx;
    const t0 = Date.now();
    const { error: dbError } = await supabaseAdmin.from("brand_kits").select("id", { head: true, count: "exact" }).limit(1);
    const db = { ok: !dbError, latency_ms: Date.now() - t0, ...(dbError ? { error: dbError.message } : {}) };

    let scraper: Record<string, unknown> = { ok: false, error: "website reader key not configured" };
    if (Deno.env.get("FIRECRAWL_API_KEY")) {
      const s0 = Date.now();
      try {
        const res = await fetch("https://api.firecrawl.dev/", { method: "HEAD", signal: AbortSignal.timeout(4000) });
        scraper = { ok: res.status < 500, status: res.status, latency_ms: Date.now() - s0 };
      } catch (e) {
        scraper = { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
    }

    const { data: logs } = await supabaseAdmin.from("mcp_request_logs")
      // error_message is selected because it carries the real failure code:
      // error_code is often the `protocol_-32603` envelope that tool-rpc.ts
      // wraps every tool error in. See error-attribution.ts.
      .select("request_status, error_code, error_message, tool_name").eq("user_id", userId).neq("tool_name", "doctor")
      .order("created_at", { ascending: false }).limit(50);
    const rows = (logs ?? []) as Array<{ request_status: string | null; error_code: string | null; error_message: string | null; tool_name: string | null }>;
    const failed = rows.filter((r) => r.request_status && r.request_status !== "success");
    const errorRate = rows.length ? Math.round((100 * failed.length) / rows.length) : 0;
    const topErrors: Record<string, number> = {};
    for (const r of failed) { const k = r.error_code ?? "unknown"; topErrors[k] = (topErrors[k] ?? 0) + 1; }

    // The verdict keys off the errors WE can fix, never the raw rate. A client
    // looping on a malformed call used to be able to drive this server past the
    // 25% line and make it report itself degraded while nothing was wrong. See
    // the docblock in error-attribution.ts for the incident that motivated this.
    const attribution = attributeErrors(failed, rows.length);
    const actionableRate = actionableErrorPercent(failed, rows.length);

    const healthy = db.ok && scraper.ok === true && actionableRate < 25;
    return jsonContent({
      status: healthy ? "healthy" : "degraded",
      checks: { database: db, website_reader: scraper, auth: { ok: true, user_id: userId } },
      recent_calls: rows.length, recent_error_rate_percent: errorRate, recent_error_codes: topErrors,
      actionable_error_rate_percent: actionableRate,
      error_attribution: attribution,
      metrics_explained: {
        recent_error_rate_percent:
          "Every failed call over the recent window, whatever caused it. Reported for continuity; do NOT read it as server health, because a client sending malformed requests inflates it without anything being wrong.",
        actionable_error_rate_percent:
          "Only the server and dependency buckets: failures this server can actually fix. This is what decides status, against a 25% threshold.",
        error_attribution:
          "The same failures split by who can fix them, each with what to do. percent is of recent_calls, so the four buckets sum to recent_error_rate_percent.",
      },
    });
  },

  approve_write_batch: async (ctx) => {
    const { args, userId, supabaseAdmin } = ctx;
    const brandKitId = args.brand_kit_id as string;
    const denied = await assertBrandKitMcpWriteAllowed(brandKitId, userId, supabaseAdmin);
    if (denied) return denied;
    const raw = Number(args?.max_writes ?? 25);
    if (!Number.isInteger(raw) || raw < 1 || raw > 50) {
      return toolError("max_writes must be a whole number from 1 to 50.", {
        code: "validation_error",
        tool: "approve_write_batch",
        field: "max_writes",
      });
    }
    const note = typeof args?.note === "string" ? args.note.slice(0, 500) : null;
    const token = `bkct_${crypto.randomUUID().replace(/-/g, "")}${crypto.randomUUID().replace(/-/g, "")}`;
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
    const { error } = await supabaseAdmin.from("mcp_write_approvals").insert({
      user_id: userId,
      brand_kit_id: brandKitId,
      token_hash: await hashConfirmToken(token),
      max_writes: raw,
      note,
      expires_at: expiresAt,
    });
    if (error) {
      return toolError("Could not create the write approval.", { code: "internal_error", tool: "approve_write_batch" });
    }
    return jsonContent({
      confirm_token: token,
      brand_kit_id: brandKitId,
      max_writes: raw,
      expires_at: expiresAt,
      instructions: "Pass confirm_token on each write to this brand kit instead of confirm: true. Each write uses one; it expires after 10 minutes.",
    });
  },

  get_account_settings: async (ctx) => {
    const { args, userId, supabaseAdmin } = ctx;
    const brandKitId = typeof args?.brand_kit_id === "string" ? args.brand_kit_id : null;

    const { data: profile } = await supabaseAdmin
      .from("profiles")
      .select("require_mcp_write_confirmation")
      .eq("id", userId)
      .maybeSingle();

    let brandKitSetting: boolean | null = null;
    if (brandKitId) {
      const { data: member } = await supabaseAdmin
        .from("brand_kit_members")
        .select("require_mcp_write_confirmation")
        .eq("brand_kit_id", brandKitId)
        .eq("user_id", userId)
        .maybeSingle();
      if (member && member.require_mcp_write_confirmation !== null) {
        brandKitSetting = member.require_mcp_write_confirmation === true;
      }
    }

    const accountSetting = profile?.require_mcp_write_confirmation === true;
    const effective = brandKitSetting === null ? accountSetting : brandKitSetting;

    return jsonContent({
      write_confirmation_required: effective,
      set_by: brandKitSetting === null ? "account" : "brand_kit",
      account_default: accountSetting,
      brand_kit_override: brandKitSetting,
      instructions: effective
        ? "Every write must be sent twice: once with dry_run: true to preview, then again with confirm: true (and no dry_run) to commit."
        : "Writes commit without an explicit confirm flag. dry_run: true still returns a preview without writing.",
      known_issues: KNOWN_ISSUES,
    });
  },

  verify_write: async (ctx) => {
    const { args, userId, supabaseAdmin } = ctx;
    const table = typeof args?.table === "string" ? args.table : null;
    const recordId = typeof args?.record_id === "string" ? args.record_id : null;
    const brandKitId = typeof args?.brand_kit_id === "string" ? args.brand_kit_id : null;
    const fields = Array.isArray(args?.fields) ? (args.fields as unknown[]).map(String) : null;

    if (!table || !(table in VERIFIABLE)) {
      return toolError(`table must be one of: ${Object.keys(VERIFIABLE).join(", ")}.`, {
        code: "validation_error",
        tool: "verify_write",
        field: "table",
      });
    }
    const gate = await requireBrandKitReadAccess(brandKitId as string, userId, supabaseAdmin);
    if (gate) return gate;

    const addressBy = VERIFIABLE[table];
    let query = supabaseAdmin.from(table).select("*");
    if (addressBy === "id") {
      if (!recordId) {
        return toolError(`record_id is required for ${table}.`, {
          code: "missing_field",
          tool: "verify_write",
          field: "record_id",
        });
      }
      query = query.eq("id", recordId);
      if (table !== "brand_kits") query = query.eq("brand_kit_id", brandKitId);
    } else {
      query = query.eq("brand_kit_id", brandKitId);
    }

    const { data, error } = await query.maybeSingle();
    if (error) return toolError(`Database error: ${error.message}`, { code: "db_error", retryable: true });
    if (!data) {
      return jsonContent({
        found: false,
        table,
        message: "No row matched — the write did not persist, or it was written to a different record.",
      });
    }

    const row = data as Record<string, unknown>;
    const checked = fields && fields.length > 0 ? fields : Object.keys(row);
    const populated = checked.filter((f) => nonEmpty(row[f]));
    const empty = checked.filter((f) => !nonEmpty(row[f]));

    return jsonContent({
      found: true,
      table,
      updated_at: row.updated_at ?? null,
      write_fingerprint: fingerprint(row),
      fields_checked: checked.length,
      fields_with_values: populated,
      fields_empty: empty,
      values: fields && fields.length > 0
        ? Object.fromEntries(fields.map((f) => [f, row[f] ?? null]))
        : undefined,
      verdict: empty.length === 0
        ? "all_persisted"
        : populated.length === 0
        ? "nothing_persisted"
        : "partially_persisted",
    });
  },

  check_brand_kit_consistency: async (ctx) => {
    const { args, userId, supabaseAdmin } = ctx;
    const brandKitId = typeof args?.brand_kit_id === "string" ? args.brand_kit_id : null;
    const gate = await requireBrandKitReadAccess(brandKitId as string, userId, supabaseAdmin);
    if (gate) return gate;

    // Draft mode (decision 4.3): check a piece of writing against the kit's
    // anti-slop rules instead of checking the kit against itself. No AI call,
    // so free-tier keys may use it and the same draft always gets the same answer.
    if (args?.draft_text !== undefined) {
      if (typeof args.draft_text !== "string" || args.draft_text.trim() === "") {
        return toolError("draft_text must be a non-empty string", { code: "validation_error", recovery: "Pass the draft as plain text, or omit draft_text to check the kit itself." });
      }
      if (args.draft_text.length > MAX_DRAFT_CHARS) {
        return toolError(`draft_text is longer than ${MAX_DRAFT_CHARS} characters`, { code: "validation_error", recovery: "Check the draft in sections." });
      }
      const platform = typeof args.platform === "string" && args.platform.trim() ? args.platform.trim().toLowerCase() : null;
      if (args.apply_operator_rules !== undefined && typeof args.apply_operator_rules !== "boolean") {
        return toolError("apply_operator_rules must be a boolean", { code: "validation_error", field: "apply_operator_rules", recovery: "Pass true or false, or omit it to apply the house and baseline rules (the default)." });
      }
      // House rules (Nic, 2026-11-04, "On by default, opt out"): this kit's own
      // rules plus the baseline and the caller's house rules, minus the ones
      // this kit switched off. apply_operator_rules: false drops both.
      let loaded;
      try {
        loaded = await loadDraftRules(supabaseAdmin, {
          targetKitId: brandKitId as string,
          userId,
          requested: typeof args.apply_operator_rules === "boolean" ? args.apply_operator_rules : undefined,
        });
      } catch {
        return toolError("Could not load the kit's writing rules", { code: "internal_error", retryable: true });
      }
      const { rules, plan, sources } = loaded;
      const house = houseRulesReport(loaded);
      const result = checkDraft(args.draft_text, rules, platform);
      const hardUnchecked = result.not_checked.filter((r) => r.severity === "hard").length;
      const reviewYourself = result.not_checked.length === 0
        ? ""
        : ` ${result.not_checked.length} rule(s) in not_checked${hardUnchecked ? `, ${hardUnchecked} of them hard,` : ""} cannot be checked automatically: read the draft against each one yourself before presenting it.`;
      return jsonContent({
        mode: "draft_check",
        brand_kit_id: brandKitId,
        platform,
        ...result,
        rules_checked: ruleCount(rules),
        rules_not_checked: result.not_checked.length,
        rule_sources: sources,
        // Kept for clients written before house rules; house_rules is the full record.
        operator_rules: { applied: plan.applied, operator_brand_kit_id: plan.target_is_house_kit ? null : plan.house_kit_id, reason: plan.reason },
        house_rules: house,
        next_step: (result.passed
          ? "No hard violations. Review soft violations and warnings, then present the draft."
          : "Fix every hard violation using its suggestion, then call again with the revised draft before presenting it.") + reviewYourself,
      });
    }

    // Two of the five original queries were redundant: `icps` was byte-identical
    // to `customers` (one table, split by profile_kind below) and `audiences`
    // re-read the persona table for a subset of columns `personas` already has.
    const [{ data: personas }, { data: companyProfiles }, { data: products }] =
      await Promise.all([
        supabaseAdmin.from("brand_kit_target_audience").select("*").eq("brand_kit_id", brandKitId),
        supabaseAdmin.from("brand_kit_company_profiles").select("*").eq("brand_kit_id", brandKitId),
        supabaseAdmin.from("brand_kit_products").select("name, description, short_description, long_description, product_url").eq("brand_kit_id", brandKitId).is("archived_at", null).eq("exclude_from_agent_context", false),
      ]);

    const personaRows = (personas || []) as Record<string, unknown>[];
    const personaText = personaRows.map((p) =>
      normalizeRole(
        [
          p.persona_name,
          p.persona_title,
          (p.professional_context as Record<string, unknown> | null)?.job_title,
          p.role,
        ].filter(Boolean).join(" "),
      )
    );

    // This used to filter on the literal "icp", a value profile_kind can never
    // hold — see splitCompanyProfiles for what that broke.
    const { customers: customerRows, companyIcps: icpRows } = splitCompanyProfiles(
      (companyProfiles || []) as Record<string, unknown>[],
    );

    const uncoveredRoles = new Map<string, string[]>();
    for (const customer of customerRows) {
      for (const role of rolesFromCustomer(customer)) {
        if (roleCovered(role, personaText)) continue;
        const key = normalizeRole(role);
        const sources = uncoveredRoles.get(key) ?? [];
        const label = typeof customer.name === "string" ? customer.name : "a customer";
        if (!sources.includes(label)) sources.push(label);
        uncoveredRoles.set(key, sources);
      }
    }

    const findings: Array<Record<string, unknown>> = [];

    for (const [role, sources] of uncoveredRoles) {
      findings.push({
        type: "persona_gap",
        severity: "medium",
        message: `Your customer data names "${role}" as a decision maker, but no audience persona covers that role.`,
        evidence: { role, seen_on: sources },
        suggested_action: "Create an audience persona for this role with create_audience_persona or generate_audience_persona.",
      });
    }

    if (personaRows.length > 0 && icpRows.length === 0) {
      findings.push({
        type: "icp_gap",
        severity: "low",
        message: "Audience personas exist but no ideal company profile has been defined.",
        suggested_action: "Create one with create_company_icp or generate_company_icp.",
      });
    }
    if (icpRows.length > 0 && personaRows.length === 0) {
      findings.push({
        type: "persona_gap",
        severity: "medium",
        message: "Ideal company profiles exist but there are no audience personas for the people inside them.",
        suggested_action: "Create personas with create_audience_persona.",
      });
    }

    const productRows = (products || []) as Record<string, unknown>[];
    // `description` is a legacy alias new rows leave null; the real copy lives
    // in short_description / long_description.
    const productsWithoutDetail = productRows.filter((p) =>
      !nonEmpty(p.short_description) && !nonEmpty(p.long_description) && !nonEmpty(p.description)
    );
    if (productsWithoutDetail.length > 0) {
      findings.push({
        type: "product_detail_gap",
        severity: "low",
        message: `${productsWithoutDetail.length} product(s) have a name but no description.`,
        evidence: { products: productsWithoutDetail.map((p) => p.name) },
        suggested_action: "Fill them in with update_brand_kit_product, or re-run scrape_brand_kit_website to pull product pages.",
      });
    }
    const roleGaps = uncoveredDecisionMakerClusters(customerRows as Record<string, unknown>[], personaRows);
    if (roleGaps.length > 0) {
      findings.push({
        type: "persona_coverage_gap",
        severity: "medium",
        message: `${roleGaps.length} decision-maker role group(s) named on customer profiles have no matching persona.`,
        evidence: { role_groups: roleGaps.slice(0, 15).map(({ label, variants, mentions }) => ({ role: label, variants, mentions })) },
        suggested_action: "Create a persona for the most-mentioned groups with create_audience_persona.",
      });
    }

    const productsWithoutUrl = productRows.filter((p) => !nonEmpty(p.product_url));
    if (productsWithoutUrl.length > 0) {
      findings.push({
        type: "product_link_gap",
        severity: "low",
        message: `${productsWithoutUrl.length} product(s) have no canonical URL.`,
        evidence: { products: productsWithoutUrl.map((p) => p.name) },
        suggested_action: "Set product_url with update_brand_kit_product.",
      });
    }

    // Same rows as personaRows — the dropped `audiences` query re-read this
    // table for two columns it already had.
    const b2bPersonas = personaRows.filter((a) => a.persona_type === "b2b");
    if (customerRows.length > 0 && b2bPersonas.length === 0 && personaRows.length > 0) {
      findings.push({
        type: "persona_type_mismatch",
        severity: "low",
        message: "Every persona is consumer-type, but the customer list is made up of companies.",
        suggested_action: "Add at least one B2B persona for the buying committee.",
      });
    }

    // Governance vs existing content (B6): authored fields written before the
    // kit's rules existed. Read-only; the full list is audit_brand_kit
    // view "governance_lint". A failed lint never fails the consistency check.
    try {
      const lint = await lintExistingContent(supabaseAdmin, brandKitId as string, { max: 50, userId });
      if (lint.warnings.length > 0) {
        findings.push({
          type: "governance_lint",
          severity: lint.summary.hard > 0 ? "medium" : "low",
          message: `${lint.truncated ? "At least " : ""}${lint.summary.count} place(s) in the kit's authored fields break its own writing rules (${lint.summary.hard} hard).`,
          evidence: {
            warnings: lint.warnings.slice(0, 10).map((w) => ({ record_type: w.record_type, record_id: w.record_id, record_label: w.record_label, field: w.field, rule: w.rule, match: w.span.text })),
          },
          suggested_action: "Review the full list with audit_brand_kit view \"governance_lint\" and fix each field by hand, or keep it if it is the brand's own wording.",
        });
      }
    } catch (err) {
      console.error("governance lint skipped", brandKitId, (err as Error)?.message ?? err);
    }

    return jsonContent({
      brand_kit_id: brandKitId,
      counts: {
        personas: personaRows.length,
        customers: customerRows.length,
        company_icps: icpRows.length,
        products: productRows.length,
      },
      findings,
      verdict: findings.length === 0 ? "consistent" : `${findings.length} gap(s) found`,
    });
  },
};

/** Shared arg parsing for the record-flag tools. */
function parseRecordTargets(args: Record<string, unknown>, tool: string) {
  const kind = String(args.record_type ?? "");
  const table = FLAGGABLE[kind];
  if (!table) {
    return { error: toolError(`record_type must be one of: ${Object.keys(FLAGGABLE).join(", ")}.`, { code: "validation_error", tool, field: "record_type" }) };
  }
  const ids = Array.isArray(args.ids) ? args.ids.filter((x): x is string => typeof x === "string" && UUID_RE.test(x)) : [];
  if (ids.length === 0 || ids.length > 100 || ids.length !== (args.ids as unknown[]).length) {
    return { error: toolError("ids must be an array of 1 to 100 record UUIDs.", { code: "validation_error", tool, field: "ids" }) };
  }
  return { kind, table, ids };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function recordWriteGate(ctx: Parameters<ToolHandler>[0]) {
  // Scope first. Ownership alone let a read-only key archive records or hide
  // them from agents (D-20261016-08). Callers validate record_type before this.
  const kind = String(ctx.args.record_type ?? "");
  if (FLAGGABLE_NEEDS_KNOWLEDGE_SCOPE.has(kind) && !ctx.scopes.includes(WRITE_SCOPE)) {
    return toolError(`This tool requires the '${WRITE_SCOPE}' scope for record_type ${kind}. Mint a new API key with write access to use it.`, {
      code: "scope_denied",
      recovery: SCOPE_DENIED_RECOVERY(WRITE_SCOPE),
      data: { required_scope: WRITE_SCOPE, scopes_present: ctx.scopes },
    });
  }
  const section = FLAGGABLE_SECTION[kind];
  if (section) {
    const scopeDenied = assertBrandKitSectionScope(ctx.scopes, section);
    if (scopeDenied) return scopeDenied;
  }
  const brandKitId = ctx.args.brand_kit_id as string;
  const denied = await assertBrandKitMcpWriteAllowed(brandKitId, ctx.userId, ctx.supabaseAdmin);
  if (denied) return denied;
  if (ctx.args.dry_run === true) return null;
  return await assertMcpWriteConfirmation(ctx.args, ctx.userId, ctx.supabaseAdmin);
}

export const recordFlagHandlers: Record<string, ToolHandler> = {
  set_record_flags: async (ctx) => {
    const { args, supabaseAdmin } = ctx;
    const parsed = parseRecordTargets(args, "set_record_flags");
    if ("error" in parsed && parsed.error) return parsed.error;
    const patch: Record<string, boolean> = {};
    if (typeof args.locked === "boolean") patch.locked = args.locked;
    if (typeof args.exclude_from_agent_context === "boolean") patch.exclude_from_agent_context = args.exclude_from_agent_context;
    if (Object.keys(patch).length === 0) {
      return toolError("Pass locked and/or exclude_from_agent_context as true or false.", { code: "validation_error", tool: "set_record_flags" });
    }
    const gate = await recordWriteGate(ctx);
    if (gate) return gate;
    let flagQ = supabaseAdmin.from(parsed.table).select("id, locked, exclude_from_agent_context").eq("brand_kit_id", args.brand_kit_id).in("id", parsed.ids);
    if (FLAGGABLE_PROFILE_KIND[parsed.kind]) flagQ = flagQ.eq("profile_kind", FLAGGABLE_PROFILE_KIND[parsed.kind]);
    const { data: rows } = await flagQ;
    const found = (rows ?? []).map((r: { id: string }) => r.id);
    const missing = parsed.ids.filter((id) => !found.includes(id));
    if (args.dry_run === true) {
      return jsonContent({ dry_run: true, record_type: parsed.kind, would_update: rows ?? [], patch, not_found: missing });
    }
    if (found.length === 0) return toolError("None of these records belong to this brand kit.", { code: "not_found", tool: "set_record_flags" });
    const { error } = await supabaseAdmin.from(parsed.table).update(patch).eq("brand_kit_id", args.brand_kit_id).in("id", found);
    if (error) return toolError(`Database error: ${error.message}`, { code: "db_error", retryable: true });
    await recordAuditFields(supabaseAdmin, ctx.requestId, { operation: "update", resource_type: parsed.table, resource_id: found[0], before_state: { rows }, after_state: { ids: found, ...patch }, was_dry_run: false });
    return jsonContent({ success: true, record_type: parsed.kind, updated_ids: found, patch, not_found: missing });
  },

  archive_records: async (ctx) => {
    const { args, supabaseAdmin } = ctx;
    const parsed = parseRecordTargets(args, "archive_records");
    if ("error" in parsed && parsed.error) return parsed.error;
    const gate = await recordWriteGate(ctx);
    if (gate) return gate;
    let q = supabaseAdmin.from(parsed.table).select("id, locked").eq("brand_kit_id", args.brand_kit_id).in("id", parsed.ids).is("archived_at", null);
    if (FLAGGABLE_PROFILE_KIND[parsed.kind]) q = q.eq("profile_kind", FLAGGABLE_PROFILE_KIND[parsed.kind]);
    const { data: rows } = await q;
    const eligible = (rows ?? []).filter((r: { locked: boolean }) => !r.locked).map((r: { id: string }) => r.id);
    const lockedIds = (rows ?? []).filter((r: { locked: boolean }) => r.locked).map((r: { id: string }) => r.id);
    const skipped = parsed.ids.filter((id) => !eligible.includes(id) && !lockedIds.includes(id));
    if (args.dry_run === true) {
      return jsonContent({ dry_run: true, record_type: parsed.kind, would_archive: eligible, skipped_locked: lockedIds, skipped_not_found_or_archived: skipped });
    }
    if (eligible.length === 0) return toolError("Nothing to archive: every record is locked, already archived, or not in this brand kit.", { code: "validation_error", tool: "archive_records" });
    const batchId = crypto.randomUUID();
    const { error } = await supabaseAdmin.from(parsed.table)
      .update({ archived_at: new Date().toISOString(), archive_batch_id: batchId })
      .eq("brand_kit_id", args.brand_kit_id).in("id", eligible);
    if (error) return toolError(`Database error: ${error.message}`, { code: "db_error", retryable: true });
    await recordAuditFields(supabaseAdmin, ctx.requestId, { operation: "update", resource_type: parsed.table, resource_id: batchId, before_state: { ids: eligible, archived_at: null }, after_state: { ids: eligible, archive_batch_id: batchId }, was_dry_run: false });
    return jsonContent({
      success: true,
      record_type: parsed.kind,
      archive_batch_id: batchId,
      archived_ids: eligible,
      skipped_locked: lockedIds,
      skipped_not_found_or_archived: skipped,
      undo: { name: "restore_archived_records", arguments: { brand_kit_id: args.brand_kit_id, record_type: parsed.kind, archive_batch_id: batchId } },
    });
  },

  restore_archived_records: async (ctx) => {
    const { args, supabaseAdmin } = ctx;
    const kind = String(args.record_type ?? "");
    const table = FLAGGABLE[kind];
    if (!table) return toolError(`record_type must be one of: ${Object.keys(FLAGGABLE).join(", ")}.`, { code: "validation_error", tool: "restore_archived_records", field: "record_type" });
    const batchId = typeof args.archive_batch_id === "string" && UUID_RE.test(args.archive_batch_id) ? args.archive_batch_id : null;
    const ids = Array.isArray(args.ids) ? args.ids.filter((x): x is string => typeof x === "string" && UUID_RE.test(x)) : [];
    if (!batchId && ids.length === 0) {
      return toolError("Pass archive_batch_id (from archive_records) or ids.", { code: "validation_error", tool: "restore_archived_records" });
    }
    const gate = await recordWriteGate(ctx);
    if (gate) return gate;
    let q = supabaseAdmin.from(table).select("id").eq("brand_kit_id", args.brand_kit_id).not("archived_at", "is", null);
    q = batchId ? q.eq("archive_batch_id", batchId) : q.in("id", ids);
    if (FLAGGABLE_PROFILE_KIND[kind]) q = q.eq("profile_kind", FLAGGABLE_PROFILE_KIND[kind]);
    const { data: rows } = await q;
    const restoreIds = (rows ?? []).map((r: { id: string }) => r.id);
    if (args.dry_run === true) return jsonContent({ dry_run: true, record_type: kind, would_restore: restoreIds });
    if (restoreIds.length === 0) return toolError("No archived records match.", { code: "not_found", tool: "restore_archived_records" });
    const { error } = await supabaseAdmin.from(table).update({ archived_at: null, archive_batch_id: null }).eq("brand_kit_id", args.brand_kit_id).in("id", restoreIds);
    if (error) return toolError(`Database error: ${error.message}`, { code: "db_error", retryable: true });
    await recordAuditFields(supabaseAdmin, ctx.requestId, { operation: "update", resource_type: table, resource_id: batchId ?? restoreIds[0], before_state: { ids: restoreIds, archive_batch_id: batchId }, after_state: { ids: restoreIds, archived_at: null }, was_dry_run: false });
    return jsonContent({ success: true, record_type: kind, restored_ids: restoreIds });
  },
};
