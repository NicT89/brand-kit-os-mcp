import { formatPersonality } from "../ai-gateway.ts";
import { filterFields, summarizeRawScrape, unknownFieldNames } from "../helpers.ts";
import { toolError } from "../tool-errors.ts";
import { normalizeGovernanceForRead } from "../json-helpers.ts";
import { withActiveCards } from "../../_shared/section-writes.ts";
import { describeToneDimensions, resolveExpressionTone } from "../../_shared/tone-dimensions.ts";
import { attachAssociations } from "../../_shared/object-associations.ts";
import { attachPersonaEvidenceForRead } from "../../_shared/persona-evidence-rules.ts";
import { jsonContent, requireBrandKitReadAccess } from "./access-helpers.ts";
import { compactReview, REVIEW_READ_COLUMNS } from "./review-compact.ts";
import type { ToolHandler } from "./types.ts";

const REVIEWS_PER_SITE_DEFAULT = 20;
const REVIEWS_PER_SITE_MAX = 100;

/**
 * Company-profile columns an agent can read. Everything a scrape stores about
 * a company page except the raw response and storage paths
 * (D-20261105-0579; before alpha.28 only 17 of these came back). Personal
 * profiles are never returned, so person-only fields (skills, experiences,
 * recommendations) stay out.
 */
export const SOCIAL_PROFILE_READ_COLUMNS = [
  "id, platform, profile_type, profile_url, status, data_source, full_name, username, headline, tagline, about, biography",
  "job_title, company_name, company_website, external_url, external_urls, industry, business_category, category, specialities",
  "headquarters, locations, founded_year, employee_count, employee_count_range, similar_organizations",
  "followers, following_count, follows_count, connections, posts_count, likes_count, video_count, subscriber_count, view_count",
  "verified, is_business_account, is_private, profile_image_url, logo_url, banner_url, cover_photo_url, created_at, updated_at",
].join(", ");


/**
 * Slot-key normalization for brand_kit_expression reads (Gap #7).
 *
 * The canonical write contract on `upsert_brand_kit_expression` uses
 * `verbal_style_1 … verbal_style_5` and `visual_style_1 … visual_style_5`
 * keys inside the `verbal_style` / `visual_style` JSONB objects. Some legacy
 * rows persist `slot_1 … slot_5`. To keep agents from chasing two different
 * key conventions, reads expose BOTH: the canonical keys are the source of
 * truth, and the `slot_1..5` aliases are added (marked deprecated) so
 * existing consumers keep working for one release.
 */
function normalizeExpressionSlotsForRead<T extends Record<string, unknown> | null | undefined>(row: T): T {
  if (!row || typeof row !== "object") return row;
  const out: Record<string, unknown> = { ...row };
  // Canonical shape is a record: { primary, secondary, antiArchetypes[] }.
  // This used to replace any object with [], which is why a successful write
  // read back empty. Only genuinely absent values are normalized now; a legacy
  // array is converted to the canonical record instead of being discarded.
  const rawArchetypes = out.voice_archetypes;
  const emptyArchetypes = { primary: null, secondary: null, antiArchetypes: [] as unknown[] };
  if (Array.isArray(rawArchetypes)) {
    const entries = rawArchetypes.filter((e): e is Record<string, unknown> => !!e && typeof e === "object");
    const byRole = (role: string) => entries.find((e) => e.role === role) ?? null;
    const primary = byRole("primary") ?? entries[0] ?? null;
    const secondary = byRole("secondary") ?? entries.find((e) => e !== primary) ?? null;
    out.voice_archetypes = {
      primary,
      secondary,
      antiArchetypes: entries.filter((e) => e !== primary && e !== secondary),
    };
  } else if (!rawArchetypes || typeof rawArchetypes !== "object") {
    out.voice_archetypes = emptyArchetypes;
  } else {
    const obj = rawArchetypes as Record<string, unknown>;
    out.voice_archetypes = {
      primary: obj.primary ?? null,
      secondary: obj.secondary ?? null,
      antiArchetypes: Array.isArray(obj.antiArchetypes) ? obj.antiArchetypes : Array.isArray(obj.anti_archetypes) ? obj.anti_archetypes : [],
    };
  }


  for (const [field, canonicalPrefix] of [["verbal_style", "verbal_style"], ["visual_style", "visual_style"]] as const) {
    const raw = out[field];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const obj = { ...(raw as Record<string, unknown>) };
    for (let i = 1; i <= 5; i++) {
      const canonical = `${canonicalPrefix}_${i}`;
      const slotAlias = `slot_${i}`;
      if (obj[canonical] === undefined && obj[slotAlias] !== undefined) {
        obj[canonical] = obj[slotAlias];
      } else if (obj[slotAlias] === undefined && obj[canonical] !== undefined) {
        obj[slotAlias] = obj[canonical];
      }
    }
    out[field] = obj;
  }
  return out as T;
}

/**
 * Replace bare 0-100 integers with their labelled scale so the value carries
 * direction. "energy: 40" tells a model nothing; the expanded shape does.
 */
function withDescribedToneDimensions<T extends Record<string, unknown> | null | undefined>(row: T): T {
  if (!row || typeof row !== "object") return row;
  const resolved = resolveExpressionTone(row);
  return { ...resolved, tone_dimensions: describeToneDimensions(resolved.tone_dimensions as Record<string, unknown>) } as unknown as T;
}



/** Kit-row fields update_brand_kit writes under `basics`. */
const BASICS_READ_COLUMNS = "name, description, long_summary, tagline, website_url, brand_kit_social_urls, industry_details, og_image_url";

export const sectionReadHandlers: Record<string, ToolHandler> = {
  get_brand_kit_core: async (ctx) => {
    const { brand_kit_id } = ctx.args;
    const gate = await requireBrandKitReadAccess(brand_kit_id as string, ctx.userId, ctx.supabaseAdmin);
    if (gate) return gate;
    const [{ data, error }, { data: kit }] = await Promise.all([
      ctx.supabaseAdmin.from("brand_kit_core").select("*").eq("brand_kit_id", brand_kit_id).maybeSingle(),
      // update_brand_kit basics writes these kit-row fields; core is where they read back.
      ctx.supabaseAdmin.from("brand_kits").select(BASICS_READ_COLUMNS).eq("id", brand_kit_id).maybeSingle(),
    ]);
    if (error) return toolError(`Database error: ${error.message}`, { code: "db_error", retryable: true });
    return jsonContent(filterFields({ ...(withActiveCards("brand_kit_core", data) ?? {}), basics: kit ?? null }, ctx.args.fields));
  },

  get_brand_kit_personality: async (ctx) => {
    const { brand_kit_id } = ctx.args;
    const gate = await requireBrandKitReadAccess(brand_kit_id as string, ctx.userId, ctx.supabaseAdmin);
    if (gate) return gate;
    const { data, error } = await ctx.supabaseAdmin
      .from("brand_kit_personality")
      .select("*")
      .eq("brand_kit_id", brand_kit_id)
      .maybeSingle();
    if (error) return toolError(`Database error: ${error.message}`, { code: "db_error", retryable: true });
    if (!data) return jsonContent(null);
    return jsonContent(filterFields(withActiveCards("brand_kit_personality", formatPersonality(data)), ctx.args.fields));
  },

  get_brand_kit_expression: async (ctx) => {
    const { brand_kit_id } = ctx.args;
    const gate = await requireBrandKitReadAccess(brand_kit_id as string, ctx.userId, ctx.supabaseAdmin);
    if (gate) return gate;
    const { data, error } = await ctx.supabaseAdmin
      .from("brand_kit_expression")
      .select("*")
      .eq("brand_kit_id", brand_kit_id)
      .maybeSingle();
    if (error) return toolError(`Database error: ${error.message}`, { code: "db_error", retryable: true });
    // brand_voice lives on the kit row but is written through update_brand_kit expression.
    const { data: kit } = await ctx.supabaseAdmin.from("brand_kits").select("brand_voice").eq("id", brand_kit_id).maybeSingle();
    const expression = withDescribedToneDimensions(normalizeExpressionSlotsForRead(withActiveCards("brand_kit_expression", data)));
    const withVoice = expression ? { ...expression, brand_voice: kit?.brand_voice ?? null } : kit?.brand_voice ? { brand_voice: kit.brand_voice } : expression;
    return jsonContent(filterFields(withVoice, ctx.args.fields));
  },

  get_brand_kit_products: async (ctx) => {
    const { brand_kit_id } = ctx.args;
    const gate = await requireBrandKitReadAccess(brand_kit_id as string, ctx.userId, ctx.supabaseAdmin);
    if (gate) return gate;
    const { data, error } = await ctx.supabaseAdmin
      .from("brand_kit_products")
      .select("*,product_urls:brand_kit_product_urls(url,label,is_primary)")
      .eq("brand_kit_id", brand_kit_id)
      .is("archived_at", null)
      .eq("exclude_from_agent_context", false);
    if (error) return toolError(`Database error: ${error.message}`, { code: "db_error", retryable: true });

    // v2: targeting is no longer two flat columns on the product. One query for
    // the whole kit, grouped in memory, rather than one per product.
    const { data: links, error: linkError } = await ctx.supabaseAdmin
      .from("brand_kit_object_associations")
      .select("source_id, target_type, target_id, relationship_type")
      .eq("brand_kit_id", brand_kit_id)
      .eq("source_type", "product");
    if (linkError) return toolError(`Database error: ${linkError.message}`, { code: "db_error", retryable: true });

    return jsonContent(
      attachAssociations(data, links).map((item) => filterFields(item, ctx.args.fields)),
    );
  },

  get_brand_kit_audience: async (ctx) => {
    const { brand_kit_id } = ctx.args;
    const gate = await requireBrandKitReadAccess(brand_kit_id as string, ctx.userId, ctx.supabaseAdmin);
    if (gate) return gate;
    const { data, error } = await ctx.supabaseAdmin
      .from("brand_kit_target_audience")
      .select("*")
      .eq("brand_kit_id", brand_kit_id)
      .is("archived_at", null)
      .eq("exclude_from_agent_context", false);
    if (error) return toolError(`Database error: ${error.message}`, { code: "db_error", retryable: true });
    // B3/B4: the linked approved quote (speaker, role, source) and `objections`
    // (the legacy `objections_verbatim` duplicate is left out). A written
    // `representative_quote` comes with `representative_quote_label`.
    const rows = await attachPersonaEvidenceForRead(ctx.supabaseAdmin, brand_kit_id as string, data || []);
    const names = unknownFieldNames(rows, ctx.args.fields);
    if (names.unknown.length > 0) {
      return toolError(
        `fields has names a target audience persona does not have: ${names.unknown.join(", ")}. fields takes top-level names only (nested values such as job_title come back inside professional_context). Valid fields: ${names.valid.join(", ")}.`,
        { code: "validation_error", field: "fields", data: { unknown_fields: names.unknown, valid_fields: names.valid } },
      );
    }
    return jsonContent(rows.map((item: any) => filterFields(item, ctx.args.fields)));
  },

  get_brand_kit_governance: async (ctx) => {
    const { brand_kit_id } = ctx.args;
    const gate = await requireBrandKitReadAccess(brand_kit_id as string, ctx.userId, ctx.supabaseAdmin);
    if (gate) return gate;
    const { data, error } = await ctx.supabaseAdmin
      .from("brand_kit_governance")
      .select("*")
      .eq("brand_kit_id", brand_kit_id)
      .maybeSingle();
    if (error) return toolError(`Database error: ${error.message}`, { code: "db_error", retryable: true });
    return jsonContent(filterFields(normalizeGovernanceForRead(withActiveCards("brand_kit_governance", data)), ctx.args.fields));
  },

  get_brand_kit_personas: async (ctx) => {
    const { brand_kit_id } = ctx.args;
    const gate = await requireBrandKitReadAccess(brand_kit_id as string, ctx.userId, ctx.supabaseAdmin);
    if (gate) return gate;
    const { data, error } = await ctx.supabaseAdmin
      .from("brand_kit_personas")
      .select("*")
      .eq("brand_kit_id", brand_kit_id)
      .is("archived_at", null)
      .eq("exclude_from_agent_context", false);
    if (error) return toolError(`Database error: ${error.message}`, { code: "db_error", retryable: true });
    return jsonContent((data || []).map((item: any) => filterFields(item, ctx.args.fields)));
  },

  get_brand_kit_competitors: async (ctx) => {
    const { brand_kit_id } = ctx.args;
    const gate = await requireBrandKitReadAccess(brand_kit_id as string, ctx.userId, ctx.supabaseAdmin);
    if (gate) return gate;
    const { data, error } = await ctx.supabaseAdmin
      .from("brand_kit_competitors")
      .select("*")
      .eq("brand_kit_id", brand_kit_id)
      .is("archived_at", null)
      .eq("exclude_from_agent_context", false);
    if (error) return toolError(`Database error: ${error.message}`, { code: "db_error", retryable: true });
    // Win and loss reasons (decision C2) ride on each competitor as `outcomes`.
    // Rejected ones are left out, as rejected items are everywhere else.
    const { data: outcomeRows } = await ctx.supabaseAdmin
      .from("brand_kit_competitor_outcomes")
      .select("id, competitor_id, kind, reason, evidence_kind, evidence_ref, observed_at, origin, review_state, created_at")
      .eq("brand_kit_id", brand_kit_id)
      .neq("review_state", "rejected")
      .order("observed_at", { ascending: false, nullsFirst: false });
    const outcomesFor = (id: string) =>
      ((outcomeRows ?? []) as Array<Record<string, unknown>>)
        .filter((o) => o.competitor_id === id)
        .map(({ competitor_id: _c, ...o }) => o);
    return jsonContent((data || []).map((item: any) => filterFields({ ...summarizeRawScrape(item), outcomes: outcomesFor(item.id) }, ctx.args.fields)));
  },

  /**
   * Review sites (G2, Capterra, Gartner, TrustRadius, Trustpilot...) for the
   * brand and its competitors, each with its stored reviews nested. 3.0
   * section `reviews` (D-20261105-0579). The raw scrape blob and the scrape
   * internals stay out; review text, rating and the reviewer's role and
   * company are what an agent needs for positioning and quotes.
   */
  get_brand_kit_social_profiles: async (ctx) => {
    const { brand_kit_id } = ctx.args;
    const gate = await requireBrandKitReadAccess(brand_kit_id as string, ctx.userId, ctx.supabaseAdmin);
    if (gate) return gate;
    const { data, error } = await ctx.supabaseAdmin
      .from("social_profiles")
      .select(
        SOCIAL_PROFILE_READ_COLUMNS,
      )
      .eq("brand_kit_id", brand_kit_id)
      // Personal accounts are not tied to brand kits; only company profiles are read.
      .neq("profile_type", "personal");
    if (error) return toolError(`Database error: ${error.message}`, { code: "db_error", retryable: true });
    return jsonContent(data || []);
  },

  get_brand_kit_logo_assets: async (ctx) => {
    const { brand_kit_id } = ctx.args;
    const gate = await requireBrandKitReadAccess(brand_kit_id as string, ctx.userId, ctx.supabaseAdmin);
    if (gate) return gate;
    const { data, error } = await ctx.supabaseAdmin
      .from("brand_kit_logo_assets")
      .select(
        "id, asset_key, label, url, description, long_description, usage_guidelines, image_width, image_height, file_type, is_default, sort_order, created_at",
      )
      .eq("brand_kit_id", brand_kit_id)
      .is("archived_at", null)
      .eq("exclude_from_agent_context", false)
      .order("sort_order", { ascending: true });
    if (error) return toolError(`Database error: ${error.message}`, { code: "db_error", retryable: true });
    return jsonContent(data || []);
  },

  get_brand_kit_visuals: async (ctx) => {
    const { brand_kit_id } = ctx.args;
    const gate = await requireBrandKitReadAccess(brand_kit_id as string, ctx.userId, ctx.supabaseAdmin);
    if (gate) return gate;
    // Visuals live as columns on brand_kits (no separate table). Mirror the
    // update_brand_kit_visuals allowed-list plus the server-computed config so
    // the read round-trips everything update_brand_kit_visuals can write.
    const cols =
      "id, primary_color, secondary_color, accent_color, background_color, text_primary_color, text_secondary_color, link_color, color_scheme, color_details, additional_colors, custom_1_color, custom_1_name, custom_2_color, custom_2_name, custom_3_color, custom_3_name, custom_4_color, custom_4_name, heading_font, body_font, paragraph_font, font_sizes, font_weights, fonts_list, spacing, button_styles, logo_url, logo_dark_url, favicon_url, og_image_url, css_custom_properties, color_roles, font_scale, line_heights, letter_spacing, shadow_scale, border_radius_scale, spacing_scale, button_variants, input_styles, card_styles, max_container_width, breakpoints, dark_mode_tokens, tailwind_config, css_variables_export";
    const { data, error } = await ctx.supabaseAdmin
      .from("brand_kits")
      .select(cols)
      .eq("id", brand_kit_id)
      .maybeSingle();
    if (error) return toolError(`Database error: ${error.message}`, { code: "db_error", retryable: true });
    const filtered = filterFields(data, ctx.args.fields) as Record<string, unknown> | null;
    if (!filtered) return jsonContent(filtered);
    // The flat `primary_color` style fields and `color_details` are two views of
    // the same colours, which read as two independent values and caused agents
    // to write one and read the other. Say plainly which is canonical.
    const DEVELOPER_TOKEN_FIELDS = [
      "css_custom_properties", "color_roles", "font_scale", "line_heights", "letter_spacing",
      "shadow_scale", "border_radius_scale", "spacing_scale", "button_variants", "input_styles",
      "card_styles", "max_container_width", "breakpoints", "dark_mode_tokens", "tailwind_config",
      "css_variables_export",
    ];
    return jsonContent({
      ...filtered,
      _schema_notes: {
        canonical_colors: "color_details",
        color_details_shape: "role -> { name, light: { hex, useWhen, description }, dark: { ... } }",
        flat_color_fields:
          "primary_color, secondary_color, accent_color, background_color and the custom_N_color slots MIRROR color_details.<role>.light.hex for quick access. They are not a second independent value — write via update_brand_kit_visuals and both stay in sync.",
        developer_design_tokens: {
          fields: DEVELOPER_TOKEN_FIELDS,
          status:
            "Optional and export-only. These feed the developer design-token export, not brand identity — a null here is not a gap and is not counted against completeness.",
        },
        color_usage_guidance:
          "useWhen and description on each color_details entry tell content generators when to reach for a colour. Empty values are flagged by get_brand_kit_completeness under colors_missing_usage_guidance.",
      },
    });
  },
};

const REVIEW_SITE_OUT_COLUMNS = ["id", "platform", "display_name", "profile_url", "competitor_id", "aggregate_rating", "review_count", "scrape_status", "last_scraped_at", "created_at"];

/**
 * Review sites (G2, Capterra, ...) for the brand and its competitors, with
 * their stored reviews. Reachable only through get_brand_kit sections:
 * ["reviews"] (D-20261105-0579); it has no 2.x tool of its own.
 */
export const listReviewSites: ToolHandler = async (ctx) => {
  const { brand_kit_id } = ctx.args;
  const gate = await requireBrandKitReadAccess(brand_kit_id as string, ctx.userId, ctx.supabaseAdmin);
  if (gate) return gate;
  const competitorFilter = typeof ctx.args.competitor_id === "string" ? ctx.args.competitor_id : null;
  const platformFilter = typeof ctx.args.platform === "string" ? ctx.args.platform.toLowerCase() : null;
  const limitRaw = typeof ctx.args.limit === "number" ? ctx.args.limit : REVIEWS_PER_SITE_DEFAULT;
  const perSite = Math.min(Math.max(Math.trunc(limitRaw), 0), REVIEWS_PER_SITE_MAX);

  const { data: siteRows, error } = await ctx.supabaseAdmin
    .from("brand_kit_review_sites")
    .select(["brand_kit_id", ...REVIEW_SITE_OUT_COLUMNS].join(", "))
    .eq("brand_kit_id", brand_kit_id);
  if (error) return toolError(`Database error: ${error.message}`, { code: "db_error", retryable: true });
  // Filter here as well as in SQL: "own" means the brand's own sites (no competitor).
  const sites = ((siteRows ?? []) as Array<Record<string, unknown>>).filter((s) =>
    s.brand_kit_id === brand_kit_id
    && (competitorFilter === null || (competitorFilter === "own" ? s.competitor_id == null : s.competitor_id === competitorFilter))
    && (platformFilter === null || String(s.platform ?? "").toLowerCase() === platformFilter)
  );

  const competitorIds = [...new Set(sites.map((s) => s.competitor_id).filter((v): v is string => typeof v === "string"))];
  const { data: competitorRows } = competitorIds.length
    ? await ctx.supabaseAdmin.from("brand_kit_competitors").select("id, name").in("id", competitorIds)
    : { data: [] };
  const competitorName = new Map(((competitorRows ?? []) as Array<{ id: string; name: string | null }>).map((c) => [c.id, c.name]));

  // One bounded read and one exact count per site. A single read across all sites ran into the server's row cap
  // (PostgREST max-rows), which could drop one site's reviews for another's, and it fetched every stored review to
  // return perSite of them. Counting separately also keeps reviews_stored right at limit 0, where no rows are read.
  const perSiteReads = await Promise.all(sites.map(async (s) => {
    const [rows, stored] = await Promise.all([
      perSite > 0
        ? ctx.supabaseAdmin
          .from("brand_kit_review_site_reviews")
          .select(["review_site_id", ...REVIEW_READ_COLUMNS].join(", "))
          .eq("review_site_id", s.id)
          .order("review_date", { ascending: false, nullsFirst: false })
          .limit(perSite)
        : Promise.resolve({ data: [], error: null }),
      ctx.supabaseAdmin
        .from("brand_kit_review_site_reviews")
        .select("id", { count: "exact", head: true })
        .eq("review_site_id", s.id),
    ]);
    return { rows, stored };
  }));
  const readError = perSiteReads.map((r) => r.rows.error ?? r.stored.error).find(Boolean);
  if (readError) return toolError(`Database error: ${readError.message}`, { code: "db_error", retryable: true });

  const out = sites.map((s, i) => {
    const { rows, stored } = perSiteReads[i];
    // Filter here as well as in SQL, as for the sites above.
    const own = ((rows.data ?? []) as Array<Record<string, unknown>>).filter((r) => r.review_site_id === s.id);
    // Project explicitly: the raw scrape payload and storage path never leave the server.
    const site = Object.fromEntries(REVIEW_SITE_OUT_COLUMNS.map((c) => [c, s[c] ?? null]));
    return {
      ...site,
      competitor_name: typeof s.competitor_id === "string" ? competitorName.get(s.competitor_id) ?? null : null,
      reviews_stored: stored.count ?? own.length,
      reviews: own.slice(0, perSite).map(compactReview),
    };
  });
  return jsonContent({
    sites: out,
    reviews_per_site: perSite,
    note: "competitor_id null is the brand's own listing. Review keys with no value are left out. reviews_stored can exceed the reviews returned; raise filter.limit (max 100) for more.",
  });
};
