/**
 * What a page is, from what it says about itself.
 *
 * Firecrawl's v2 map returns each link with the page's title and meta
 * description. Those say what a page is; its URL often does not. ShipperHQ's
 * shipping-intelligence pages are products outside /features/ and /solutions/,
 * a story can sit under /blog/, and a "customers" search on Xurrent returns
 * product-update posts titled "Share Agile Boards With Customers"
 * (D-20261018-03). So the title and description decide, and the path is a weak
 * signal: it only counts at full weight when the map gave no text at all.
 *
 * Pure: no Deno or network imports, so vitest covers it from `src/`.
 */

import type { PageType } from "./page-extraction-specs.ts";

export interface MapLink {
  url: string;
  title?: string;
  description?: string;
}

export interface ClassifiedPage extends MapLink {
  type: PageType;
  /** The winning type's score; higher is more certain. */
  score: number;
  /** Why, for logs and tests. */
  signals: string[];
}

/** A type needs at least this score to win; below it the page is "other". */
export const MIN_TYPE_SCORE = 3;

const FILE_PATH = /\.(pdf|docx?|pptx?|xlsx?|csv|zip|webp|png|jpe?g|gif|svg|avif|mp4|webm|mov)$/i;
const LEGAL_TITLE = /\b(privacy|terms of (use|service)|terms and conditions|cookie (policy|settings)|legal notice|imprint|gdpr|accessibility statement)\b/i;

/** Sections that hold writing about the market, not the brand's own offer or customers. */
const NON_OFFERING_SEGMENTS = new Set([
  "blog", "news", "press", "press-releases", "newsroom", "article", "articles", "insights",
  "product-updates", "changelog", "release-notes", "updates", "docs", "documentation",
  "help", "support", "kb", "knowledge-base", "academy", "guide", "guides", "glossary",
  "webinar", "webinars", "event", "events", "podcast", "podcasts", "careers", "jobs",
  "legal", "privacy", "terms", "cookies", "datasheet", "datasheets", "whitepaper",
  "whitepapers", "ebook", "ebooks", "partner", "partners", "compare", "alternatives",
  "integrations", "standard-integrations", "tag", "tags", "category", "author",
]);

/** Calls to action and company pages a nav menu links beside its offerings. */
const NON_OFFERING_SLUG = /(^|-)(demo|newsletter|awards?|contact|login|log-in|sign-?in|sign-?up|signup|register|trial|subscribe|webinars?|events?|careers|press|reviews|roi|calculator|search|sitemap|partners?|privacy|terms|legal|cookies?|about|team|investors?)(-|$)/i;

/**
 * Is this URL a section that never holds an offering (blog, docs, partners,
 * datasheets, customer stories) or a call to action (schedule-a-demo,
 * newsletter)? For filtering
 * nav links, which carry no title or description to classify.
 */
export function isNonOfferingPath(url: string): boolean {
  const segments = pathSegments(url);
  return segments.some((seg) => NON_OFFERING_SEGMENTS.has(seg) || NON_OFFERING_SLUG.test(seg) || PROOF_SEGMENT.test(seg)) ||
    FILE_PATH.test(url);
}

const PROOF_SEGMENT = /^(customers?|clients?|case-?stud(y|ies)|success-?stor(y|ies)|customer-?stor(y|ies)|client-?stor(y|ies)|testimonials?|stories|our-work|portfolio|who-we-serve)$/i;
const PRICING_SEGMENT = /^(pricing|plans|prices|plans-and-pricing)$/i;
const ABOUT_SEGMENT = /^(about|about-us|company|our-story|team|leadership|who-we-are)$/i;
const PRODUCT_SEGMENT = /^(products?|platform|solutions?|features?|services?)$/i;

const STORY_SINGULAR = /\b(success story|case study|customer story|client story|customer spotlight|customer case)\b/i;
/** A title that is only the section's name: "Customers | Acme", "Our clients". */
const BARE_PROOF_TITLE = /^(our\s+)?(customers|clients)$/i;
const PROOF_PLURAL = /\b(success stories|case studies|customer stories|client stories|our customers|our clients|testimonials|customer reviews|who we work with|customer spotlights)\b/i;
const OUTCOME = /\b(cut|cuts|reduced?|reduces|increased?|increases|improved?|improves|saved?|saves|grew|grows|boosted?|achieved?|achieves|transformed?|transforms|replaced?|replaces|switched|scaled)\b/i;
const NUMBER = /\d+\s?%|\b\d[\d,.]*\s?(x|times|hours|days|weeks|months|users|employees|stores|locations|countries)\b/i;
/** "How Pima Community College keeps..." but not "How to", "How Many", "How AI". */
const HOW_COMPANY = /^how (?!to\b|do\b|does\b|can\b|much\b|many\b|we\b|you\b|it\b|ai\b|the\b|a\b|an\b|is\b|are\b)\S/i;
const ARTICLE_TITLE = /^(\d+\s|top \d+|the \d+|what (is|are)\b|why\b|how to\b|how (much|many)\b|guide\b|the (ultimate|complete|definitive|true)\b|is .+\?)|\bexplained\b|\?\s*$|\bvs\.?\s/i;

const PRICING_TITLE = /\b(pricing|plans and pricing|plans & pricing|price list)\b/i;
const PRICE_TEXT = /\bper (user|seat|agent|month|year)\b|\/\s?mo(nth)?\b|\bbilled (annually|monthly|yearly)\b|\bfree trial\b/i;
const ABOUT_TITLE = /\b(about( us)?|our story|our mission|who we are|leadership team|our team|meet the team)\b/i;
const PRODUCT_NOUN = /\b(platform|software|tool|app|application|solution|suite|module|system|api|product|analytics|dashboard|engine|ipaas|crm|erp|itsm|portal|service management)\b/i;
/**
 * A named competitor in a title: "PagerDuty Alternative", "Top 10 BMC Helix
 * Alternatives", "Alternatives to Opsgenie", "Compare Splunk On-call". A
 * capital letter has to open the name, so "the daemon-free alternative" and
 * "alternatives to consider" do not count. No `i` flag: under it `\p{Lu}`
 * matches lower case too.
 */
export const COMPARISON_TITLE = /\p{Lu}[\p{L}\p{N}.&'’-]*\s+([Aa]lternatives?|ALTERNATIVES?|[Cc]ompetitors)\b|\b[Aa]lternatives?\s+to\s+\p{Lu}|^[Cc]ompare\s+\p{Lu}/u;
/** A switching offer aimed at a competitor's customers: "We'll buyout your PagerDuty contract". */
export const DISPLACEMENT_TEXT = /\b(buy\s?-?outs?|contract buyout|switching credit|migration credit|we(?:'|’)ll (?:pay|cover) (?:for )?your)\b/i;
/** /compare/..., /vs/..., ".../pagerduty-alternative", ".../servicenow-alternatives". */
export const COMPARISON_SEGMENT = /^(compare|comparison|comparisons|vs|versus|alternatives?)$|(^|-)(alternatives?|vs|versus|competitors?)(-|$)/i;
const CAPABILITY_VERB = /\b(unif(y|ies)|combines?|automates?|helps?|lets|enables?|gives|delivers?|streamlines?|connects?|integrates?|monitors?|manages?|tracks?|simplif(y|ies)|centraliz(e|es)|optimiz(e|es)|audits?|brings?|powers?|routes?|resolves?)\b/i;

function pathSegments(url: string): string[] {
  try {
    return new URL(url).pathname.toLowerCase().split("/").filter(Boolean);
  } catch {
    return [];
  }
}

/** The brand as a word, from the site's host: "www.xurrent.com" -> "xurrent". */
export function brandFromSite(siteUrl: string): string {
  try {
    const host = new URL(/^https?:\/\//i.test(siteUrl) ? siteUrl : `https://${siteUrl}`).hostname.replace(/^www\./, "");
    return host.split(".")[0] ?? "";
  } catch {
    return "";
  }
}

/** "Pima Community College | Xurrent Success Story" -> ["Pima Community College", "Xurrent Success Story"]. */
function titleParts(title: string): string[] {
  return title.split(/\s[|–—-]\s|\s\|\s?|\s?\|\s/).map((p) => p.trim()).filter(Boolean);
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

type Scores = Record<Exclude<PageType, "homepage" | "other">, number>;

/**
 * Classify one map result. `siteUrl` gives the brand word ("with Xurrent",
 * "ShipperHQ Shipping Intelligence gives...") and identifies the homepage.
 */
export function classifyPage(link: MapLink, siteUrl: string): ClassifiedPage {
  const title = (link.title ?? "").trim();
  const description = (link.description ?? "").trim();
  const signals: string[] = [];
  const done = (type: PageType, score: number): ClassifiedPage => ({ ...link, type, score, signals });

  const segments = pathSegments(link.url);
  if (FILE_PATH.test(link.url.split(/[?#]/)[0])) {
    signals.push("file");
    return done("other", 0);
  }
  if (segments.length === 0) {
    signals.push("site root");
    return done("homepage", 10);
  }
  if (LEGAL_TITLE.test(title)) {
    signals.push("legal title");
    return done("other", 0);
  }

  const textless = !title && !description;
  // The path counts once as a hint; alone, it is all there is to go on.
  const pathWeight = textless ? MIN_TYPE_SCORE : 1;
  const brand = brandFromSite(siteUrl);
  const text = `${title} ${description}`;
  const parts = titleParts(title);
  const s: Scores = { customer_listing: 0, customer_story: 0, product: 0, pricing: 0, about: 0, comparison: 0 };
  const add = (type: keyof Scores, n: number, why: string) => {
    s[type] += n;
    signals.push(`${type} ${n > 0 ? "+" : ""}${n}: ${why}`);
  };

  // --- Customer proof.
  if (STORY_SINGULAR.test(title) && !PROOF_PLURAL.test(title)) add("customer_story", 4, "title names one story");
  else if (STORY_SINGULAR.test(description)) add("customer_story", 2, "description names a case study");
  if (PROOF_PLURAL.test(title)) {
    // "Acme | Customer Stories | Brand" on a child page is one story in a section.
    const onlyInRest = parts.length > 1 && !PROOF_PLURAL.test(parts[0]) && segments.length >= 2;
    if (onlyInRest) add("customer_story", 3, "story inside a customer section");
    else add("customer_listing", 4, "title names a collection of stories");
  } else if (BARE_PROOF_TITLE.test((parts[0] ?? title).trim())) {
    add("customer_listing", 3, "title names the customer section");
  } else if (/\bour (customers|clients)\b/i.test(description)) {
    add("customer_listing", 2, "description speaks of our customers");
  }
  if (HOW_COMPANY.test(parts[0] ?? title)) add("customer_story", 1, "how <company> ...");
  if (brand && new RegExp(`\\b(with|uses?|using|chose|chooses|selects?|switch(es|ed)? to)\\s+${escapeRe(brand)}\\b`, "i").test(text)) {
    add("customer_story", 1, `a company using ${brand}`);
  }
  if (OUTCOME.test(text) && NUMBER.test(text) && (s.customer_story > 0 || STORY_SINGULAR.test(text))) {
    add("customer_story", 1, "an outcome with a number");
  }

  // --- Pricing and company pages.
  if (PRICING_TITLE.test(title)) add("pricing", 4, "title says pricing");
  if (PRICE_TEXT.test(description)) add("pricing", 1, "description carries prices");
  if (ABOUT_TITLE.test(title)) add("about", 4, "title says about");

  // --- Products: a named offering that does something.
  const subject = parts[0] ?? "";
  if (brand && new RegExp(`(^|\\.\\s)${escapeRe(brand)}(['’]s)?\\s+\\p{Lu}`, "iu").test(description)) {
    add("product", 2, `description opens on a named ${brand} offering`);
  }
  if (CAPABILITY_VERB.test(description)) add("product", 1, "description says what it does");
  if (PRODUCT_NOUN.test(text)) add("product", 1, "a product noun");
  if (/\(\p{Lu}{2,6}\)/u.test(title)) add("product", 1, "an acronym in the title");
  if (parts.length > 1 && subject.split(/\s+/).length <= 6 && !ARTICLE_TITLE.test(subject) && PRODUCT_NOUN.test(text)) {
    add("product", 1, "short named title");
  }

  // --- The path, as a hint.
  const proofIdx = segments.findIndex((seg) => PROOF_SEGMENT.test(seg));
  if (proofIdx >= 0) {
    if (proofIdx < segments.length - 1) add("customer_story", pathWeight, "under a customer section");
    else add("customer_listing", pathWeight, "a customer section");
  }
  if (segments.some((seg) => PRICING_SEGMENT.test(seg))) add("pricing", pathWeight, "pricing path");
  if (ABOUT_SEGMENT.test(segments[0] ?? "")) add("about", pathWeight, "about path");
  if (segments.some((seg) => PRODUCT_SEGMENT.test(seg))) add("product", pathWeight, "product path");

  // --- The brand naming a competitor: "PagerDuty Alternative | Xurrent IMR",
  // "Xurrent IMR vs Opsgenie", "Top 10 BMC Helix Alternatives". The title has
  // to carry it: a menu line ("Read Comparison · The Preferred Splunk On-call
  // Alternative") sits in the description of half of Xurrent's pages.
  if (COMPARISON_TITLE.test(title)) add("comparison", 3, "title names a competitor's alternative");
  if (brand && new RegExp(`\\b${escapeRe(brand)}\\b[^|]*\\s(vs\\.?|versus)\\s+\\p{Lu}`, "iu").test(title)) {
    add("comparison", 3, `${brand} vs a named competitor`);
  }
  if (DISPLACEMENT_TEXT.test(title)) add("comparison", 2, "a switching offer");
  if (segments.some((seg) => COMPARISON_SEGMENT.test(seg))) add("comparison", pathWeight, "comparison path");

  // --- Writing about the market, not the offer.
  const nonOffering = segments.some((seg) => NON_OFFERING_SEGMENTS.has(seg));
  const articleTitle = ARTICLE_TITLE.test(subject || title);
  if (nonOffering) {
    signals.push("non-offering section");
    s.product -= 3;
    s.pricing -= 2;
    s.about -= 2;
    s.customer_listing -= 2;
    // Stories do get published as blog posts; the text has to carry them.
    s.customer_story -= 1;
  }
  if (articleTitle) {
    signals.push("article title");
    s.product -= 2;
    s.customer_listing -= 2;
    s.customer_story -= 1;
  }

  // Ties go to the first in this order: proof is what detection reads.
  const order: (keyof Scores)[] = ["customer_story", "customer_listing", "pricing", "product", "about", "comparison"];
  let best: keyof Scores = order[0];
  for (const type of order) if (s[type] > s[best]) best = type;
  return s[best] >= MIN_TYPE_SCORE ? done(best, s[best]) : done("other", s[best]);
}

function sameHost(a: string, b: string): boolean {
  try {
    const strip = (h: string) => h.toLowerCase().replace(/^www\./, "");
    const withScheme = (u: string) => (/^https?:\/\//i.test(u) ? u : `https://${u}`);
    return strip(new URL(withScheme(a)).hostname) === strip(new URL(withScheme(b)).hostname);
  } catch {
    return false;
  }
}

/** Canonical form for de-duplication: no hash, no query, no trailing slash. */
export function canonicalUrl(raw: string): string | null {
  try {
    const url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
    url.hash = "";
    url.search = "";
    if (url.pathname.length > 1 && url.pathname.endsWith("/")) url.pathname = url.pathname.slice(0, -1);
    return url.toString();
  } catch {
    return null;
  }
}

/**
 * Classify a site's map results and keep the best pages of the wanted types,
 * best first within each type, in the order the types are asked for.
 * Off-site links and duplicates are dropped.
 */
export function pickPages(
  links: MapLink[],
  siteUrl: string,
  want: { type: PageType; limit: number }[],
): ClassifiedPage[] {
  const seen = new Set<string>();
  const classified: ClassifiedPage[] = [];
  for (const link of links) {
    const url = canonicalUrl(link.url);
    if (!url || seen.has(url) || !sameHost(url, siteUrl)) continue;
    seen.add(url);
    classified.push(classifyPage({ ...link, url }, siteUrl));
  }
  const out: ClassifiedPage[] = [];
  for (const { type, limit } of want) {
    out.push(
      ...classified
        .filter((page) => page.type === type)
        .sort((a, b) => b.score - a.score || a.url.length - b.url.length)
        .slice(0, limit),
    );
  }
  return out;
}

/**
 * Same-host links one level below a listing page ("/success-stories/pima-..."
 * under "/success-stories"): on a story index, those are the stories, whatever
 * the section is called. Read from the listing's own markdown, page order.
 */
export function childPageLinks(markdown: string, parentUrl: string, limit = 12): string[] {
  const parent = canonicalUrl(parentUrl);
  if (!parent) return [];
  const parentPath = new URL(parent).pathname.replace(/\/$/, "");
  const out: string[] = [];
  for (const m of markdown.matchAll(/\]\((https?:\/\/[^)\s]+)\)/g)) {
    const url = canonicalUrl(m[1]);
    if (!url || !sameHost(url, parent) || FILE_PATH.test(url)) continue;
    const path = new URL(url).pathname;
    if (!path.startsWith(`${parentPath}/`)) continue;
    const rest = path.slice(parentPath.length + 1);
    if (!rest || rest.includes("/")) continue;
    if (/^(page|category|tag|filter)\b/i.test(rest)) continue;
    if (!out.includes(url)) out.push(url);
    if (out.length >= limit) break;
  }
  return out;
}
