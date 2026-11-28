/**
 * Content library: the brand's own published writing (blog, newsletter,
 * articles) as a first-class, agent-readable archive.
 *
 * The app already crawls a blog index and stores each post with clean markdown
 * in `brand_kit_website_blog_posts`; nothing exposed it to an agent, so the
 * closest available surfaces were knowledge files (unstructured) and expression
 * examples (one short string). These tools read that archive directly and can
 * build it on demand: map the index, then scrape the discovered URLs.
 *
 * Also here: `get_raw_scrape`, which opens the stored scrape JSON that fields
 * like brand_story and the colour palette were extracted from — the file whose
 * path was already on the record but which nothing could read.
 */
import type { ToolHandler, ToolHandlerContext, ToolHandlerResult } from "./types.ts";
import { toolError } from "../tool-errors.ts";
import { assertBrandKitMcpWriteAllowed, validateUuidParam } from "../validation.ts";
import { assertBrandKitSectionScope } from "../scope-gate.ts";
import { requireBrandKitReadAccess } from "./access-helpers.ts";
import { requireCompetitorConfirmation } from "../competitor-validation.ts";
import { callInternalFunction, internalRateLimitError } from "./internal-call.ts";

const SCRAPE_BUCKET = "firecrawl-scrapes";
/** Storage files can be megabytes; never return more than this in one call. */
const MAX_RAW_CHARS = 40_000;
const LIST_COLUMNS =
  "id, url, slug, title, description, excerpt, author, published_at, tags, category, reading_time_minutes, import_status, last_scraped_at, scrape_error, raw_scrape_path, hero_image_url";

function jsonResult(payload: unknown): ToolHandlerResult {
  return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] };
}

function clampLimit(value: unknown, fallback: number, max: number): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(Math.trunc(parsed), 1), max);
}

async function readGate(ctx: ToolHandlerContext, brandKitId: string): Promise<ToolHandlerResult | null> {
  return await requireBrandKitReadAccess(brandKitId, ctx.userId, ctx.supabaseAdmin);
}

async function writeGate(ctx: ToolHandlerContext, brandKitId: string): Promise<ToolHandlerResult | null> {
  const scopeDenied = assertBrandKitSectionScope(ctx.scopes, "core");
  if (scopeDenied) return scopeDenied;
  const read = await readGate(ctx, brandKitId);
  if (read) return read;
  return await assertBrandKitMcpWriteAllowed(brandKitId, ctx.userId, ctx.supabaseAdmin);
}

export const contentLibraryHandlers: Record<string, ToolHandler> = {
  /** Also known as: list_blog_posts, list_articles, get_content_library. */
  list_content_library: async (ctx) => {
    const idRes = validateUuidParam(ctx.args.brand_kit_id, "brand_kit_id");
    if (!("ok" in idRes)) return idRes;
    const brandKitId = idRes.value;
    const gate = await readGate(ctx, brandKitId);
    if (gate) return gate;

    const limit = clampLimit(ctx.args.limit, 50, 200);
    const offset = Math.max(0, Number(ctx.args.offset) || 0);
    const status = typeof ctx.args.import_status === "string" ? ctx.args.import_status : null;
    const search = typeof ctx.args.search === "string" ? ctx.args.search.trim() : "";

    let query = ctx.supabaseAdmin
      .from("brand_kit_website_blog_posts")
      .select(LIST_COLUMNS, { count: "exact" })
      .eq("brand_kit_id", brandKitId)
      .order("published_at", { ascending: false, nullsFirst: false })
      .range(offset, offset + limit - 1);
    if (status) query = query.eq("import_status", status);
    if (search) query = query.or(`title.ilike.%${search}%,description.ilike.%${search}%`);

    const { data, error, count } = await query;
    if (error) return toolError(error.message, { code: "internal_error", retryable: true });

    const { data: kit } = await ctx.supabaseAdmin
      .from("brand_kits")
      .select("website_blog_index_url, website_blog_last_mapped_at, website_blog_discovered_count")
      .eq("id", brandKitId)
      .maybeSingle();

    return jsonResult({
      brand_kit_id: brandKitId,
      total: count ?? (data?.length ?? 0),
      returned: data?.length ?? 0,
      offset,
      limit,
      blog_index_url: kit?.website_blog_index_url ?? null,
      last_mapped_at: kit?.website_blog_last_mapped_at ?? null,
      discovered_count: kit?.website_blog_discovered_count ?? null,
      items: data ?? [],
      schema_notes: {
        content:
          "This list omits article bodies. Call get_content_library_item for the full clean markdown of one piece.",
        import_status: "'mapped' = URL discovered but not yet scraped; 'scraped' = full content stored; 'failed' = see scrape_error.",
      },
      next_step:
        "Unscraped items (import_status 'mapped') have no body yet — run scrape_content_library to fill them in.",
    });
  },

  /** Also known as: get_blog_post, read_article, get_content_library_article. */
  get_content_library_item: async (ctx) => {
    const idRes = validateUuidParam(ctx.args.brand_kit_id, "brand_kit_id");
    if (!("ok" in idRes)) return idRes;
    const brandKitId = idRes.value;
    const gate = await readGate(ctx, brandKitId);
    if (gate) return gate;

    const postId = typeof ctx.args.post_id === "string" ? ctx.args.post_id.trim() : "";
    const url = typeof ctx.args.url === "string" ? ctx.args.url.trim() : "";
    const slug = typeof ctx.args.slug === "string" ? ctx.args.slug.trim() : "";
    if (!postId && !url && !slug) {
      return toolError("Identify the piece to read", {
        code: "validation_error",
        recovery: "Pass one of post_id, url or slug from list_content_library.",
      });
    }

    let query = ctx.supabaseAdmin
      .from("brand_kit_website_blog_posts")
      .select(`${LIST_COLUMNS}, content_markdown, content_html, image_urls, discovery_source`)
      .eq("brand_kit_id", brandKitId)
      .limit(1);
    if (postId) {
      const postRes = validateUuidParam(postId, "post_id");
      if (!("ok" in postRes)) return postRes;
      query = query.eq("id", postRes.value);
    } else if (url) {
      query = query.eq("url", url);
    } else {
      query = query.eq("slug", slug);
    }

    const { data, error } = await query.maybeSingle();
    if (error) return toolError(error.message, { code: "internal_error", retryable: true });
    if (!data) {
      return toolError("No content-library item matched", {
        code: "not_found",
        recovery: "Call list_content_library to see the stored pieces and their ids.",
      });
    }

    const includeHtml = ctx.args.include_html === true;
    const markdown = typeof data.content_markdown === "string" ? data.content_markdown : "";
    const truncated = markdown.length > MAX_RAW_CHARS;

    return jsonResult({
      brand_kit_id: brandKitId,
      ...data,
      content_html: includeHtml ? data.content_html : undefined,
      content_markdown: truncated ? markdown.slice(0, MAX_RAW_CHARS) : markdown,
      content_markdown_truncated: truncated,
      content_markdown_length: markdown.length,
      schema_notes: {
        content_markdown: "Clean markdown with the article's own heading and list structure preserved.",
        content_html: "Omitted unless include_html: true — it is large and rarely needed.",
      },
    });
  },

  /**
   * Build the archive: map the blog index, then scrape the discovered URLs.
   * Two credit-charging edge functions behind one tool, because "read our
   * blog" is a single intent.
   */
  scrape_content_library: async (ctx) => {
    const { args, userId, log, provenanceHeader } = ctx;
    const idRes = validateUuidParam(args.brand_kit_id, "brand_kit_id");
    if (!("ok" in idRes)) return idRes;
    const brandKitId = idRes.value;

    const confirmErr = requireCompetitorConfirmation(args);
    if (confirmErr) return confirmErr;

    const gate = await writeGate(ctx, brandKitId);
    if (gate) return gate;

    const { data: kit } = await ctx.supabaseAdmin
      .from("brand_kits")
      .select("website_url, website_blog_index_url")
      .eq("id", brandKitId)
      .maybeSingle();

    const explicitIndex = typeof args.blog_index_url === "string" ? args.blog_index_url.trim() : "";
    const blogIndexUrl = explicitIndex || kit?.website_blog_index_url ||
      (kit?.website_url ? `${String(kit.website_url).replace(/\/+$/, "")}/blog` : "");
    if (!blogIndexUrl) {
      return toolError("No blog index URL to crawl", {
        code: "validation_error",
        recovery: "Pass blog_index_url, e.g. https://example.com/blog, or set the brand kit's website_url first.",
      });
    }

    const maxPosts = clampLimit(args.max_posts, 10, 50);
    const skipMap = args.skip_map === true;

    if (args.dry_run === true) {
      return jsonResult({
        dry_run: true,
        message: "Preview only — nothing was written and no credits were spent.",
        action: skipMap
          ? `Scrape up to ${maxPosts} already-mapped articles into the content library.`
          : `Crawl ${blogIndexUrl} for article URLs, then scrape up to ${maxPosts} of them into the content library.`,
        blog_index_url: blogIndexUrl,
        credits_estimate: (skipMap ? 0 : 1) + maxPosts,
        next_call: { confirm: true },
      });
    }

    await log("info", "Building the content library from the brand's blog", { brand_kit_id: brandKitId });

    const steps: Record<string, unknown>[] = [];

    if (!skipMap) {
      const mapped = await callInternalFunction("firecrawl-map-blog", { brandKitId, blogIndexUrl }, userId, { provenance: provenanceHeader });
      if (!mapped.ok) {
        if (mapped.status === 429) return internalRateLimitError(mapped);
        return toolError(`Could not map the blog index: ${mapped.error}`, {
          code: mapped.status === 402 || mapped.status === 403 ? "access_denied" : "internal_error",
          retryable: mapped.status >= 500,
        });
      }
      steps.push({ step: "map_blog_index", url: blogIndexUrl, ...mapped.data, success: undefined });
    }

    // Scrape the pieces that still have no body, oldest discovery first.
    const { data: pending, error: pendingError } = await ctx.supabaseAdmin
      .from("brand_kit_website_blog_posts")
      .select("url, import_status")
      .eq("brand_kit_id", brandKitId)
      .neq("import_status", "scraped")
      .order("published_at", { ascending: false, nullsFirst: false })
      .limit(maxPosts);
    if (pendingError) return toolError(pendingError.message, { code: "internal_error", retryable: true });

    const urls = (pending ?? []).map((row: { url: string }) => row.url).filter(Boolean);
    if (urls.length === 0) {
      return jsonResult({
        success: true,
        brand_kit_id: brandKitId,
        steps,
        scraped: 0,
        message: "Every discovered article already has its content stored — nothing left to scrape.",
        next_step: "Read the archive with list_content_library.",
      });
    }

    const scraped = await callInternalFunction("firecrawl-scrape-blog-posts", { brandKitId, urls }, userId, { provenance: provenanceHeader });
    if (!scraped.ok) {
      if (scraped.status === 429) return internalRateLimitError(scraped);
      return toolError(`Mapped the index but could not scrape the articles: ${scraped.error}`, {
        code: scraped.status === 402 || scraped.status === 403 ? "access_denied" : "internal_error",
        retryable: scraped.status >= 500,
        recovery: "Retry with skip_map: true so the index is not crawled (and charged) a second time.",
      });
    }
    steps.push({ step: "scrape_articles", requested: urls.length, ...scraped.data, success: undefined });

    return jsonResult({
      success: true,
      brand_kit_id: brandKitId,
      steps,
      requested_urls: urls,
      next_step:
        "Read the stored pieces with list_content_library and get_content_library_item. Re-run with skip_map: true to work through the remaining mapped URLs.",
    });
  },

  /**
   * Also known as: read_raw_scrape, get_scrape_file, raw_scrape_path.
   * Opens the stored scrape JSON so "why did the extraction say that?" is
   * answerable instead of a guess.
   */
  get_raw_scrape: async (ctx) => {
    const idRes = validateUuidParam(ctx.args.brand_kit_id, "brand_kit_id");
    if (!("ok" in idRes)) return idRes;
    const brandKitId = idRes.value;
    const gate = await readGate(ctx, brandKitId);
    if (gate) return gate;

    let path = typeof ctx.args.path === "string" ? ctx.args.path.trim() : "";
    let source = "argument";

    if (!path && typeof ctx.args.post_id === "string" && ctx.args.post_id.trim()) {
      const postRes = validateUuidParam(ctx.args.post_id, "post_id");
      if (!("ok" in postRes)) return postRes;
      const { data: post } = await ctx.supabaseAdmin
        .from("brand_kit_website_blog_posts")
        .select("raw_scrape_path, url")
        .eq("brand_kit_id", brandKitId)
        .eq("id", postRes.value)
        .maybeSingle();
      path = post?.raw_scrape_path ?? "";
      source = "content_library_item";
    }

    if (!path) {
      const { data: kit } = await ctx.supabaseAdmin
        .from("brand_kits")
        .select("raw_scrape_path")
        .eq("id", brandKitId)
        .maybeSingle();
      path = kit?.raw_scrape_path ?? "";
      source = "brand_kit";
    }

    if (!path) {
      return toolError("No stored scrape file for this brand kit", {
        code: "not_found",
        recovery:
          "Run scrape_brand_kit_website (or scrape_content_library for an article) first — the raw file is written by those scrapes.",
      });
    }

    // A path is scoped by brand kit id; never let one kit read another's file.
    if (!path.startsWith(`${brandKitId}/`)) {
      return toolError("That scrape file does not belong to this brand kit", {
        code: "access_denied",
        recovery: "Omit `path` and let the tool resolve the brand kit's own stored file.",
      });
    }

    const { data: file, error: downloadError } = await ctx.supabaseAdmin.storage
      .from(SCRAPE_BUCKET)
      .download(path);
    if (downloadError || !file) {
      return toolError(`Could not open the stored scrape file: ${downloadError?.message ?? "not found"}`, {
        code: "not_found",
        recovery: "The file may have been pruned. Re-run the scrape to regenerate it.",
      });
    }

    const text = await file.text();
    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      parsed = null;
    }

    const requested = Array.isArray(ctx.args.fields)
      ? (ctx.args.fields as unknown[]).filter((f): f is string => typeof f === "string")
      : [];

    // Default to a map of the file rather than its contents: these are large.
    const summary = parsed
      ? Object.fromEntries(
        Object.entries(parsed).map(([key, value]) => [
          key,
          Array.isArray(value)
            ? { type: "array", length: value.length }
            : value && typeof value === "object"
            ? { type: "object", keys: Object.keys(value as Record<string, unknown>).slice(0, 40) }
            : { type: typeof value, length: typeof value === "string" ? value.length : undefined },
        ]),
      )
      : { note: "File is not JSON — request it with fields: ['raw'] to read the text." };

    const slices: Record<string, unknown> = {};
    for (const field of requested) {
      if (field === "raw") {
        slices.raw = text.slice(0, MAX_RAW_CHARS);
        continue;
      }
      const value = parsed?.[field];
      if (value === undefined) {
        slices[field] = null;
        continue;
      }
      const serialized = typeof value === "string" ? value : JSON.stringify(value);
      slices[field] = serialized.length > MAX_RAW_CHARS ? `${serialized.slice(0, MAX_RAW_CHARS)}…[truncated]` : value;
    }

    return jsonResult({
      brand_kit_id: brandKitId,
      path,
      path_source: source,
      bucket: SCRAPE_BUCKET,
      size_bytes: text.length,
      is_json: parsed !== null,
      contents_map: summary,
      requested_fields: requested,
      fields: requested.length > 0 ? slices : undefined,
      schema_notes: {
        default:
          "Without `fields` this returns a map of what the file holds, not the file itself. Ask for the keys you need, e.g. fields: ['markdown'].",
        cap: `Each returned field is capped at ${MAX_RAW_CHARS} characters.`,
      },
    });
  },
};
