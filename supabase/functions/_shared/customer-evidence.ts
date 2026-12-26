/**
 * Gathers the public page content that names a company's customers.
 *
 * Customer logos, case studies and testimonials usually live on dedicated
 * pages, not the homepage, and most brand kits have no stored scrape at all.
 * This helper discovers those pages on the brand's own domain and reads them,
 * falling back to whatever scrape text is already stored.
 */

import type { SupabaseClient } from "npm:@supabase/supabase-js@2.110.2";
import { extractStoryLinks } from "./customer-testimonials.ts";
import { mainContent, pdfLinks } from "./customer-evidence-gate.ts";
import type { AttachedTarget } from "./customer-attached-files.ts";
import { firecrawlScrapeBody, PAGE_EXTRACTION_SPECS, type PageExtractionSpec, type PageType } from "./page-extraction-specs.ts";
import { canonicalUrl, childPageLinks, type ClassifiedPage, type MapLink, pickPages } from "./page-classifier.ts";
import type { EvidenceSourceKind } from "./evidence-sources.ts";
import { readPdfBlob } from "./pdf-text.ts";

const FIRECRAWL_MAP = "https://api.firecrawl.dev/v2/map";
const FIRECRAWL_SCRAPE = "https://api.firecrawl.dev/v2/scrape";

const MAP_SEARCH_TERMS = ["customers", "case studies"];

export interface EvidencePage {
  url: string;
  markdown: string;
  /** Set on a document read because a story page linked to it. */
  parent_url?: string;
  kind?: "page" | "pdf";
  /** What the page is (page-classifier.ts); decides which spec read it. */
  page_type?: PageType;
  /** What the source is, for its evidence row: a web page, a PDF at a URL, or an attached document. */
  evidence_kind?: EvidenceSourceKind;
  /** An attached file's title, for its evidence row. */
  title?: string | null;
  /** Per-page text of a PDF read in-house, for a quote's `#p=` page. */
  pdf_pages?: string[];
}

/**
 * Case studies often live in a PDF linked from a thin story page (found
 * 2026-10-21). Direct PDF links are followed; download buttons that lead to a
 * form are never clicked (the customer-evidence decision log in tasks/ [5.6]). Firecrawl
 * allows 20 requests a minute and a run already spends up to 15 on maps, pages
 * and stories, so the run cap is 5, below the decision's provisional 10.
 */
export const MAX_PDFS_PER_PAGE = 3;
export const MAX_PDFS_PER_RUN = 5;
export const PDF_MAX_CHARS = 40000;
/** Bucket the Knowledge Files upload writes to. */
export const KNOWLEDGE_BUCKET = "user-knowledge-files";

export interface CustomerEvidence {
  pages: EvidencePage[];
  /** Pages actually fetched live in this run (used for token metering). */
  scrapedPages: number;
  usedStoredScrape: boolean;
}

function firecrawlKey(): string {
  const key = Deno.env.get("FIRECRAWL_API_KEY");
  if (!key) throw new Error("Firecrawl is not configured");
  return key;
}

function sameHost(a: string, b: string): boolean {
  try {
    const strip = (h: string) => h.toLowerCase().replace(/^www\./, "");
    return strip(new URL(a).hostname) === strip(new URL(b).hostname);
  } catch {
    return false;
  }
}

const MAP_TIMEOUT_MS = 15_000;
const SCRAPE_TIMEOUT_MS = 25_000;

/**
 * One Firecrawl map search (1 credit). v2 returns each link with the page's
 * title and meta description when it has them; those are what the classifier
 * reads (page-classifier.ts). Older string-only responses still parse.
 */
export async function mapSite(siteUrl: string, search: string, retry = true, limit = 200): Promise<MapLink[]> {
  const response = await fetch(FIRECRAWL_MAP, {
    method: "POST",
    headers: { Authorization: `Bearer ${firecrawlKey()}`, "Content-Type": "application/json" },
    body: JSON.stringify({ url: siteUrl, search, limit, includeSubdomains: false }),
    signal: AbortSignal.timeout(MAP_TIMEOUT_MS),
  });
  if (response.status === 429 && retry) {
    await new Promise((resolve) => setTimeout(resolve, 12_000));
    return mapSite(siteUrl, search, false, limit);
  }
  if (!response.ok) return [];
  const data = await response.json().catch(() => null);
  const raw: unknown = data?.links ?? data?.data?.links ?? [];
  if (!Array.isArray(raw)) return [];
  const out: MapLink[] = [];
  for (const item of raw) {
    if (typeof item === "string") {
      if (item) out.push({ url: item });
      continue;
    }
    const link = item as { url?: unknown; title?: unknown; description?: unknown };
    if (typeof link?.url !== "string" || !link.url) continue;
    out.push({
      url: link.url,
      ...(typeof link.title === "string" ? { title: link.title } : {}),
      ...(typeof link.description === "string" ? { description: link.description } : {}),
    });
  }
  return out;
}

/**
 * Scrape one page as markdown (1 credit). With a spec, the page is fetched
 * with that page type's options: site chrome is dropped at Firecrawl
 * (`excludeTags`, page-extraction-specs.ts) before it reaches our model.
 * Without one, the legacy options apply (`onlyMainContent` only), so callers
 * that have not chosen a page type keep their behaviour.
 */
export async function scrapePageMarkdown(
  url: string,
  maxChars = 12000,
  retry = true,
  kind: "page" | "pdf" = "page",
  spec?: PageExtractionSpec,
): Promise<string> {
  const response = await fetch(FIRECRAWL_SCRAPE, {
    method: "POST",
    headers: { Authorization: `Bearer ${firecrawlKey()}`, "Content-Type": "application/json" },
    body: JSON.stringify(
      kind === "pdf"
        ? { url, formats: ["markdown"], parsers: ["pdf"] }
        : spec
        ? firecrawlScrapeBody(url, spec)
        : { url, formats: ["markdown"], onlyMainContent: true },
    ),
    signal: AbortSignal.timeout(kind === "pdf" ? SCRAPE_TIMEOUT_MS * 2 : SCRAPE_TIMEOUT_MS),
  });
  const data = await response.json().catch(() => null);
  // Firecrawl's per-minute limit: wait out the stated reset once, then give up.
  if (response.status === 429 && retry) {
    const seconds = Number(/retry after (\d+)s/i.exec(String(data?.error ?? ""))?.[1] ?? 10);
    await new Promise((resolve) => setTimeout(resolve, Math.min(seconds, 20) * 1000 + 500));
    return scrapePageMarkdown(url, maxChars, false, kind, spec);
  }
  if (!response.ok) return "";
  const markdown: string = data?.data?.markdown ?? data?.markdown ?? "";
  // Cut the site menu before the character cap: on one B2B site's story pages the
  // story starts after 8,000+ characters of menu and was never read. With a
  // spec Firecrawl has already dropped the menu; this stays as the fallback for
  // a site whose chrome the selectors miss.
  return (kind === "pdf" ? markdown : mainContent(markdown)).slice(0, maxChars);
}

export interface CustomerPageSet {
  /** The homepage first, then customer listing pages, best first. */
  pages: ClassifiedPage[];
  /** Single customer stories the map found directly, wherever they live. */
  stories: ClassifiedPage[];
}

/**
 * Find the customer-bearing pages on a domain by what each page is, not by its
 * URL (D-20261018-03): two map searches (2 credits), each result classified
 * from its title and description. The homepage is always read: it almost
 * always carries the "trusted by" logo wall.
 */
export async function discoverCustomerPages(websiteUrl: string, limit = 6, maxStories = 0): Promise<CustomerPageSet> {
  const site = canonicalUrl(websiteUrl);
  if (!site) return { pages: [], stories: [] };
  // Run the site-map searches in parallel so slow sites cannot stack up
  // sequential waits past the function's wall-clock limit.
  const results = await Promise.all(
    MAP_SEARCH_TERMS.map((term) => mapSite(site, term).catch(() => [] as MapLink[])),
  );
  const links = results.flat().filter((link) => sameHost(canonicalUrl(link.url) ?? "", site));
  const listings = pickPages(links, site, [{ type: "customer_listing", limit: Math.max(1, limit - 1) }]);
  const stories = maxStories > 0 ? pickPages(links, site, [{ type: "customer_story", limit: maxStories }]) : [];
  const home: ClassifiedPage = { url: site, type: "homepage", score: 10, signals: ["site root"] };
  return { pages: [home, ...listings.filter((p) => p.url !== site)], stories };
}

/**
 * Collect the evidence used for customer detection: stored scrape text plus
 * freshly-read customer pages. Never throws for a page that fails to load.
 */
export async function gatherCustomerEvidence(
  websiteUrl: string | null,
  storedMarkdown: string | null,
  maxPages = 4,
  maxStories = 0,
  /** Linked-PDF budget; lower than the run cap when attached files are read too. */
  maxPdfs = MAX_PDFS_PER_RUN,
): Promise<CustomerEvidence> {
  const pages: EvidencePage[] = [];
  const usedStoredScrape = Boolean(storedMarkdown && storedMarkdown.trim().length > 0);
  if (usedStoredScrape) {
    pages.push({ url: websiteUrl ?? "stored website scrape", markdown: storedMarkdown as string });
  }

  let scrapedPages = 0;
  if (websiteUrl) {
    let found: CustomerPageSet = { pages: [], stories: [] };
    try {
      found = await discoverCustomerPages(websiteUrl, maxPages, maxStories);
    } catch {
      found = { pages: [], stories: [] };
    }
    // Each page is read with its own type's spec; a single unreadable page
    // never fails the run. A listing is read in full now that the menu is gone
    // at Firecrawl: Xurrent's first customer sat past the old 10,000 cap.
    const scraped = await Promise.all(
      found.pages.map((p) => {
        const spec = PAGE_EXTRACTION_SPECS[p.type];
        return scrapePageMarkdown(p.url, spec.maxChars, true, "page", spec)
          .then((markdown): EvidencePage => ({ url: p.url, markdown, page_type: p.type }))
          .catch(() => null);
      }),
    );
    const discovered: EvidencePage[] = [];
    for (const page of scraped) {
      if (page && page.markdown.trim().length > 200) {
        pages.push(page);
        discovered.push(page);
        scrapedPages += 1;
      }
    }

    // Index pages name customers; the quotes and locations live on each story.
    // Stories come from the map (classified by their own title), from the pages
    // one level below a listing, and from story-shaped links on the pages read.
    if (maxStories > 0) {
      const already = new Set(pages.map((p) => p.url.replace(/\/$/, "")));
      const storyUrls: string[] = [];
      const offer = (link: string) => {
        if (!already.has(link) && storyUrls.length < maxStories) {
          already.add(link);
          storyUrls.push(link);
        }
      };
      for (const story of found.stories) offer(story.url);
      for (const page of pages) {
        if (page.page_type === "customer_listing") {
          for (const link of childPageLinks(page.markdown, page.url, maxStories)) offer(link);
        }
        for (const link of extractStoryLinks(page.markdown, websiteUrl, maxStories)) offer(link);
      }
      const storySpec = PAGE_EXTRACTION_SPECS.customer_story;
      const stories = await Promise.all(
        storyUrls.map((url) =>
          scrapePageMarkdown(url, storySpec.maxChars, true, "page", storySpec)
            .then((markdown): EvidencePage => ({ url, markdown, page_type: "customer_story" }))
            .catch(() => null)
        ),
      );
      // A story shell (a heading and a download link) is still kept: its links
      // lead to the PDF, and the gate needs it to mark the customer gated.
      const readStories: EvidencePage[] = [];
      for (const page of stories) {
        if (page && page.markdown.trim().length > 0) {
          pages.push(page);
          readStories.push(page);
          scrapedPages += 1;
        }
      }

      // Followed stories first, then pages discovery returned directly: a
      // sitemap often lists a story itself, and its PDF was otherwise never read.
      // The same maxPdfs budget applies, so this cannot raise the cost of a run.
      const pdfTargets: { url: string; parent: string }[] = [];
      for (const story of [...readStories, ...discovered]) {
        for (const url of pdfLinks(story.markdown, story.url, MAX_PDFS_PER_PAGE)) {
          if (pdfTargets.length >= maxPdfs) break;
          if (!pdfTargets.some((t) => t.url === url)) pdfTargets.push({ url, parent: story.url });
        }
      }
      const docs = await Promise.all(
        pdfTargets.map((t) =>
          scrapePageMarkdown(t.url, PDF_MAX_CHARS, true, "pdf")
            .then((markdown) => ({ url: t.url, markdown, parent_url: t.parent, kind: "pdf" as const }))
            .catch(() => null)
        ),
      );
      for (const doc of docs) {
        if (doc && doc.markdown.trim().length > 200) {
          pages.push(doc);
          scrapedPages += 1;
        }
      }
    }
  }

  return { pages, scrapedPages, usedStoredScrape };
}

/**
 * Read the case studies a person attached to the kit ([5.6] build item (a)).
 * Every file is downloaded from the Knowledge Files bucket with the service
 * client and read here: a PDF's text layer by our own parser (pdf-text.ts), a
 * Markdown file as is. A client's file is never handed to a third party
 * (decision A2, Nic 2026-11-03), so nothing here spends a Firecrawl request
 * or a credit. Each document is keyed by its knowledge-file reference and
 * hangs off the customer's story page, so the story call and the gate read it
 * like a linked PDF. A file that cannot be read is skipped, never fatal.
 */
export async function readAttachedCaseStudies(
  service: SupabaseClient,
  targets: (AttachedTarget & { parent_url: string })[],
): Promise<{ docs: EvidencePage[]; unreadable: string[] }> {
  const unreadable: string[] = [];
  const docs = await Promise.all(
    targets.map(async (t): Promise<EvidencePage | null> => {
      try {
        const { data, error } = await service.storage.from(KNOWLEDGE_BUCKET).download(t.storage_path);
        if (error || !data) {
          unreadable.push(t.ref);
          return null;
        }
        let markdown = "";
        let pages: string[] | undefined;
        if (t.file_type === "pdf") {
          const pdf = await readPdfBlob(data, PDF_MAX_CHARS);
          markdown = pdf.text;
          pages = pdf.pages;
        } else {
          markdown = (await data.text()).slice(0, PDF_MAX_CHARS);
        }
        if (markdown.trim().length <= 200) {
          unreadable.push(t.ref);
          return null;
        }
        // kind "pdf" makes the gate treat it as a document of its parent page,
        // and runs the PDF text repair before any check.
        return {
          url: t.ref,
          markdown,
          parent_url: t.parent_url,
          kind: "pdf",
          evidence_kind: "document",
          title: t.title ?? null,
          ...(pages ? { pdf_pages: pages } : {}),
        };
      } catch {
        unreadable.push(t.ref);
        return null;
      }
    }),
  );
  return { docs: docs.filter((d): d is EvidencePage => d !== null), unreadable };
}

/** Render the gathered pages as one prompt block with per-page attribution. */
export function evidenceToPrompt(pages: EvidencePage[], maxChars = 30000): string {
  let out = "";
  for (const page of pages) {
    const block = `\n\n=== SOURCE: ${page.url} ===\n${page.markdown}`;
    if (out.length + block.length > maxChars) break;
    out += block;
  }
  return out.trim();
}
