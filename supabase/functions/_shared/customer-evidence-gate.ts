/**
 * The evidence gate for customer detection: what a model's customer output may
 * save, given the source text the model was shown.
 *
 * Pure (no Deno or network imports), so it runs in the edge runtime and in
 * vitest against committed fixtures (src/features/brand-kit/company-profiles/
 * customer-evidence-gate.test.ts).
 *
 * Decisions: the customer-evidence decision log in tasks/. Every field is one of three
 * kinds ([2.1]):
 *   - verbatim (testimonial quote, speaker): strict verbatimCheck against the
 *     page the quote claims to come from, speaker name near the quote, speaker
 *     role stated in the source ([6.1]);
 *   - stated fact (name, hq_country, hq_state, website_url): the value must
 *     appear in the customer's own source text;
 *   - inferred (why_they_buy, category, one_line_description): generated, but
 *     why_they_buy only when the customer has its own story text ([2.1a]).
 * A quote that fails the verbatim check means the model invented on that
 * customer, so nothing new from this run is saved on it ([5.2]).
 *
 * Every rule fails closed: a wrongly rejected value costs a person a click; a
 * wrongly accepted one puts words in a real company's mouth.
 */

import { VERBATIM_CHECK_VERSION, verbatimCheck, type VerbatimReason } from "./verbatim-check.ts";
import { nameInText, nameSlugs } from "./company-names.ts";

export const EVIDENCE_GATE_VERSION = 1;
/** How close the speaker's name must be to the quote, in source characters ([6.1]). */
export const SPEAKER_WINDOW_CHARS = 300;
/** Below this much prose, a story page is a shell: a heading and a download link. */
export const MIN_STORY_TEXT_CHARS = 300;

export interface SourcePage {
  url: string;
  markdown: string;
  /** Set on a PDF (or other document) read because a story page linked to it. */
  parent_url?: string;
  /**
   * "pdf": a document's text layer, repaired before any check. "transcript": a
   * call transcript, where the speaker is whoever holds the turn the quote is
   * in (transcriptTurnAt), not merely a name within 300 characters.
   */
  kind?: "page" | "pdf" | "transcript";
  /** What page-classifier.ts read the page as, when it was classified. */
  page_type?: string;
}

export interface DetectedTestimonial {
  quote?: string;
  speaker_name?: string;
  speaker_role?: string;
  source_url?: string;
}

export interface DetectedCustomerInput {
  name?: string;
  website_url?: string;
  category?: string;
  one_line_description?: string;
  why_they_buy?: string;
  proof_source_url?: string;
  peer_companies?: string[];
  evidence?: string;
  hq_country?: string;
  hq_state?: string;
  testimonials?: DetectedTestimonial[];
}

export type NeedsEvidence = "quote_failed_check" | "gated" | "no_customer_text";

export interface GatedQuote {
  /** The source's own wording (verbatimCheck canonical_quote), never the model's retyping. */
  quote: string;
  speaker_name: string | null;
  speaker_role: string | null;
  source_url: string;
  status: "approved" | "proposed";
  approval_source: "system_verbatim" | null;
  verification: Record<string, unknown>;
}

export interface GatedCustomer {
  name: string;
  proof_source_url: string | null;
  /** Stated facts that passed; absent keys were dropped or never given. */
  stated: { website_url?: string; hq_country?: string; hq_state?: string };
  /** Inferred fields allowed through; labelled ai_inferred when saved. */
  inferred: { why_they_buy?: string; category?: string; one_line_description?: string };
  peer_companies: string[];
  evidence: string | null;
  quotes: GatedQuote[];
  needs_evidence: NeedsEvidence | null;
  /** For gated customers: the page whose download control leads to a form. */
  gated_url: string | null;
  /** Every value the gate refused, with the reason, for the run log. */
  dropped: { field: string; value: string; reason: string }[];
  quotes_failed: number;
}

// ---------------------------------------------------------------------------
// Text helpers
// ---------------------------------------------------------------------------

/** Lower-case, typography-flattened, whitespace-collapsed text for fact matching. */
export function flattenForMatch(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[‘’‚‛′`]/g, "'")
    .replace(/[“”„‟″«»]/g, '"')
    .replace(/[‐-―−]/g, "-")
    .replace(/&amp;/g, "&")
    .replace(/&nbsp;/g, " ")
    .replace(/[*_#>|]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Repair the text layer of a parsed PDF before any verbatim check. Seen in
 * Firecrawl's PDF parser output (the committed PDF fixtures):
 *   - a hard line break inside every wrapped line ("Jane \nDoe"),
 *     which verbatimCheck would read as a paragraph break no quote may cross;
 *   - words split by kerning ("S ubscriber capacit y");
 *   - a stray opening quote mark mid-sentence ("two \u201C weeks");
 *   - hyphenation across a line break;
 *   - pull quotes rendered as markdown headings ("### Implementation was..."),
 *     whose "###" verbatimCheck would read as text before the sentence.
 * A blank line (a real paragraph break) is kept. Single-letter English words
 * ("a", "A", "I") are never glued to a neighbour.
 */
export function repairPdfText(text: string): string {
  const paragraphs = text
    .replace(/\r\n?/g, "\n")
    // Hyphenation across a line break: "manage-\nment" -> "management".
    .replace(/(\p{Ll})-[ \t]*\n[ \t]*(\p{Ll})/gu, "$1$2")
    .split(/\n[ \t]*\n/);
  return paragraphs
    .map((para) => {
      // Inside a paragraph, a newline is a wrapped line, unless the next line
      // starts a list item, a heading or a table row.
      const lines = para.split("\n");
      let out = lines[0]?.trimEnd() ?? "";
      for (const line of lines.slice(1)) {
        out += /^\s*(?:[-*#|>]|\d+\.)\s/.test(line) ? `\n${line.trimEnd()}` : ` ${line.trim()}`;
      }
      return out
        // Heading markers the parser adds to pull quotes are layout, not words.
        .replace(/^#{1,6}[ \t]+/gm, "")
        // A stray opening quote mark between two lower-case words.
        .replace(/(\p{Ll}) [\u201C"] (?=\p{Ll})/gu, "$1 ")
        // A lone capital split from the rest of its word: "S ubscriber" -> "Subscriber".
        .replace(/(^|[\s"'(\u201C])([B-HJ-Z]) (\p{Ll}{2,})/gu, "$1$2$3")
        // A lone trailing lower-case letter: "capacit y" -> "capacity".
        .replace(/(\p{L}{2,}) ([b-hj-z])(?=[\s.,;:!?'")\u201D]|$)/gu, "$1$2")
        .replace(/[ \t]{2,}/g, " ");
    })
    .join("\n\n");
}

/**
 * The page's own content: from its first top-level heading on. Story and
 * listing pages put the whole site menu above it (one B2B site's story pages
 * were 95% menu), and a page cut at a character cap before that heading loses the
 * story entirely. Pages without an H1 are returned whole.
 */
export function mainContent(markdown: string): string {
  const m = /^# \S/m.exec(markdown);
  return m ? markdown.slice(m.index) : markdown;
}

/** Prose on a page with links, images and headings removed. */
export function proseLength(markdown: string): number {
  return markdown
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, " ")
    .split("\n")
    .filter((line) => !/^\s*#/.test(line))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim().length;
}

/** Download controls that do not link straight to a file: a form or a script sits behind them. */
export function gatedDownloadLinks(markdown: string): string[] {
  const out: string[] = [];
  for (const m of mainContent(markdown).matchAll(/\[([^\]]*)\]\(([^)\s]*)[^)]*\)/g)) {
    const text = m[1] ?? "";
    const href = (m[2] ?? "").trim();
    if (!/\b(download|get the (case study|story|pdf)|read the (full )?(case study|story))\b/i.test(text)) continue;
    if (/\.pdf(\?|#|$)/i.test(href)) continue;
    out.push(href || "#");
  }
  return out;
}

/**
 * Links from a story page straight to a case-study PDF, in page order. Only
 * the page's own content is read, and only anchors that name a case study or a
 * download: story pages often also carry site-wide datasheet PDFs in the
 * menu ("Acme for Manufacturing Read More").
 */
export function pdfLinks(markdown: string, baseUrl: string, limit = 3): string[] {
  const out: string[] = [];
  for (const m of mainContent(markdown).matchAll(/\[([^\]]*)\]\((\S+?\.pdf)(?:[?#][^)\s]*)?(?:\s+"[^"]*")?\)/gi)) {
    if (!/\b(download|case stud|success stor|customer stor|read the (full )?story)/i.test(m[1] ?? "")) continue;
    try {
      const url = new URL(m[2], baseUrl).toString();
      if (!/^https?:/i.test(url) || out.includes(url)) continue;
      out.push(url);
      if (out.length >= limit) break;
    } catch {
      // Unparseable href: skip.
    }
  }
  return out;
}

const COUNTRY_ALIASES: Record<string, string[]> = {
  "united states": ["united states", "usa", "u.s.a", "u.s.", "america"],
  "united kingdom": ["united kingdom", "u.k.", "england", "scotland", "wales", "britain"],
  "united arab emirates": ["united arab emirates", "uae", "u.a.e"],
};

const US_STATE_CODES: Record<string, string> = {
  alabama: "al", alaska: "ak", arizona: "az", arkansas: "ar", california: "ca", colorado: "co",
  connecticut: "ct", delaware: "de", florida: "fl", georgia: "ga", hawaii: "hi", idaho: "id",
  illinois: "il", indiana: "in", iowa: "ia", kansas: "ks", kentucky: "ky", louisiana: "la",
  maine: "me", maryland: "md", massachusetts: "ma", michigan: "mi", minnesota: "mn",
  mississippi: "ms", missouri: "mo", montana: "mt", nebraska: "ne", nevada: "nv",
  "new hampshire": "nh", "new jersey": "nj", "new mexico": "nm", "new york": "ny",
  "north carolina": "nc", "north dakota": "nd", ohio: "oh", oklahoma: "ok", oregon: "or",
  pennsylvania: "pa", "rhode island": "ri", "south carolina": "sc", "south dakota": "sd",
  tennessee: "tn", texas: "tx", utah: "ut", vermont: "vt", virginia: "va", washington: "wa",
  "west virginia": "wv", wisconsin: "wi", wyoming: "wy", "district of columbia": "dc",
};

function containsWord(haystack: string, needle: string): boolean {
  if (!needle) return false;
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // A country may appear as its adjective ("Croatian" for Croatia), so only the
  // start of the word is anchored.
  return new RegExp(`(^|[^\\p{L}\\p{N}])${escaped}`, "u").test(haystack);
}

/**
 * Stated-fact check ([2.1]): does the value appear in the source? Plain text
 * search over flattened text, plus a short alias list for countries and the
 * two-letter codes of US states (upper-case in the source only, so "in" or "or"
 * in prose never counts as Indiana or Oregon).
 */
export function statedFactInSource(
  value: string,
  sourceText: string,
  kind: "text" | "country" | "us_state" = "text",
): boolean {
  const v = flattenForMatch(value);
  if (v.length < 2) return false;
  const flat = flattenForMatch(sourceText);
  if (containsWord(flat, v)) return true;
  if (kind === "country") {
    return (COUNTRY_ALIASES[v] ?? []).some((alias) => containsWord(flat, alias));
  }
  if (kind === "us_state") {
    const code = US_STATE_CODES[v];
    return Boolean(code) && new RegExp(`(^|[^A-Za-z])${code.toUpperCase()}([^A-Za-z]|$)`).test(sourceText);
  }
  return false;
}

/** A domain stated in the source counts for website_url ("acme.edu" for https://www.acme.edu/). */
function websiteInSource(url: string, sourceText: string): boolean {
  try {
    const host = new URL(/^https?:\/\//i.test(url) ? url : `https://${url}`).hostname.replace(/^www\./, "");
    return host.length > 3 && flattenForMatch(sourceText).includes(host.toLowerCase());
  } catch {
    return false;
  }
}

/** Is the speaker named within `window` characters of the matched quote? */
export function speakerNearQuote(
  speakerName: string,
  sourceText: string,
  spanStart: number,
  spanEnd: number,
  window = SPEAKER_WINDOW_CHARS,
): boolean {
  const name = flattenForMatch(speakerName);
  if (name.split(" ").filter(Boolean).length < 2) return false; // a bare first name is not attribution
  const from = Math.max(0, spanStart - window);
  const to = Math.min(sourceText.length, spanEnd + window);
  const around = flattenForMatch(sourceText.slice(from, spanStart) + " " + sourceText.slice(spanEnd, to));
  return around.includes(name);
}

// ---------------------------------------------------------------------------
// Quote check
// ---------------------------------------------------------------------------

export interface QuoteCheck {
  verbatim: boolean;
  reason: VerbatimReason | "no_source";
  source_url: string | null;
  canonical_quote: string | null;
  speaker_near: boolean;
  role_stated: boolean;
  approve: boolean;
  pending: string[];
  span: { start: number; end: number } | null;
  /** Transcripts only: the turn the quote is in, as its header gives it. */
  turn?: TranscriptTurn | null;
}

/**
 * Markdown layout in front of a line (blockquote ">", list bullets) is not part
 * of the sentence after it; verbatimCheck would read it as text before the
 * quote and reject the quote as starting mid-sentence. Found on a
 * customer-stories site where every quote is a blockquote (2026-11 cleanup dry run).
 */
export function stripLineMarkers(text: string): string {
  return text.replace(/^[ \t]*(?:>[ \t]?)+/gm, "").replace(/^[ \t]*[-*+][ \t]+(?=["\u201C\p{Lu}])/gmu, "");
}

/**
 * The text a check reads: a PDF's repaired text layer, a transcript whole, or
 * a page's own content. Evidence snapshots store exactly this text, so a
 * matched span indexes into the snapshot (evidence-sources.ts).
 */
export function sourceText(page: SourcePage): string {
  if (page.kind === "pdf") return stripLineMarkers(repairPdfText(page.markdown));
  if (page.kind === "transcript") return stripLineMarkers(page.markdown.replace(/\r\n?/g, "\n"));
  return stripLineMarkers(mainContent(page.markdown));
}

// ---------------------------------------------------------------------------
// Transcripts
// ---------------------------------------------------------------------------

export interface TranscriptTurn {
  name: string;
  /** True for a turn the recorder could not name ("Speaker 2"): no one may be credited with it. */
  anonymous?: boolean;
  /** The turn's own timestamp, when its header carries one ("02:13"). */
  time: string | null;
}

const TS = String.raw`\d{1,2}:\d{2}(?::\d{2})?`;
/** Two to four capitalised words: a person's name, not "Speaker 1" or "Next steps". */
const PERSON = String.raw`\p{Lu}[\p{L}.'’-]*(?:[ \t]+\p{Lu}[\p{L}.'’-]*){1,3}`;
/** Speaker headers in the formats recorders export, each with its name and time groups. */
const TURN_HEADERS: { re: RegExp; name: number; time: number[]; anonymous?: boolean }[] = [
  // "Speaker 1 (Jane Doe) 02:13", "Speaker 1 (Jane Doe): ..."
  { re: new RegExp(String.raw`^[ \t]*Speaker[ \t]*\d+[ \t]*\((${PERSON})\)[ \t]*(?:\[?(${TS})\]?)?`, "u"), name: 1, time: [2] },
  // "Jane Doe 02:13" or "Jane Doe (02:13)" on a line of its own
  { re: new RegExp(String.raw`^[ \t]*(${PERSON})[ \t]+[([]?(${TS})[)\]]?[ \t]*$`, "u"), name: 1, time: [2] },
  // "02:13 Jane Doe" or "[02:13] Jane Doe" on a line of its own
  { re: new RegExp(String.raw`^[ \t]*\[?(${TS})\]?[ \t]+(${PERSON})[ \t]*$`, "u"), name: 2, time: [1] },
  // "Jane Doe: ...", "[02:13] Jane Doe: ...", "Jane Doe (CFO): ...", "Jane Doe 02:13: ..."
  {
    re: new RegExp(String.raw`^[ \t]*(?:\[?(${TS})\]?[ \t]+)?(${PERSON})[ \t]*(?:\([^)\n]{1,60}\))?[ \t]*(?:\[?(${TS})\]?)?[ \t]*:`, "u"),
    name: 2,
    time: [1, 3],
  },
  // An unnamed speaker: "Speaker 2", "Speaker 2: ...", "Speaker 2 02:13", "[02:13] Speaker 2:".
  // Without this, the backwards scan skips the turn and credits the quote to
  // whoever spoke before, who may be a named customer.
  {
    re: new RegExp(String.raw`^[ \t]*(?:\[?(${TS})\]?[ \t]+)?(Speaker[ \t]*\d+)[ \t]*(?:[([]?(${TS})[)\]]?)?[ \t]*(?::|$)`, "u"),
    name: 2,
    time: [1, 3],
    anonymous: true,
  },
];

/** The speaker and time a transcript line opens a turn with, or null. Markdown bold is ignored. */
export function parseTurnHeader(line: string): TranscriptTurn | null {
  const clean = line.replace(/\*\*|__/g, "");
  for (const h of TURN_HEADERS) {
    const m = h.re.exec(clean);
    if (!m) continue;
    const turn: TranscriptTurn = { name: m[h.name].trim(), time: h.time.map((i) => m[i]).find(Boolean) ?? null };
    if (h.anonymous) turn.anonymous = true;
    return turn;
  }
  return null;
}

/**
 * Who holds the turn at `pos`: the nearest speaker header at or before it,
 * the quote's own line included ("Jane Doe: We closed in two days."). Null
 * when the transcript has no header this reader knows; the check then falls
 * back to the 300-character rule.
 */
export function transcriptTurnAt(text: string, pos: number): TranscriptTurn | null {
  const lineEnd = text.indexOf("\n", pos);
  const lines = text.slice(0, lineEnd === -1 ? text.length : lineEnd).split("\n");
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const turn = parseTurnHeader(lines[i]);
    if (turn) return turn;
  }
  return null;
}

const sameSpeaker = (a: string, b: string) => {
  const x = flattenForMatch(a);
  return x.split(" ").length >= 2 && x === flattenForMatch(b);
};

/**
 * Check one quote against the customer's own sources, in order. The first
 * source the quote is verbatim in decides it; speaker and role are then read
 * from that same source.
 */
export function checkQuote(t: DetectedTestimonial, sources: SourcePage[]): QuoteCheck {
  const quote = typeof t.quote === "string" ? t.quote : "";
  let firstReason: VerbatimReason | "no_source" = "no_source";
  for (const page of sources) {
    const text = sourceText(page);
    const result = verbatimCheck(quote, text);
    if (!result.verbatim || !result.matched_span) {
      if (firstReason === "no_source") firstReason = result.reason;
      continue;
    }
    const span = result.matched_span;
    const speaker = t.speaker_name?.trim() ?? "";
    const role = t.speaker_role?.trim() ?? "";
    // In a transcript the turn header names the speaker; a name said nearby
    // ("as Jane Doe put it") is someone else talking about them.
    const turn = page.kind === "transcript" ? transcriptTurnAt(text, span.start) : null;
    const speakerNear = !speaker
      ? false
      : turn
      ? !turn.anonymous && sameSpeaker(turn.name, speaker)
      : speakerNearQuote(speaker, text, span.start, span.end);
    const roleStated = role ? statedFactInSource(role, text) : false;
    const pending: string[] = [];
    if (!speaker) pending.push("no_speaker");
    else if (!speakerNear) pending.push(turn ? "speaker_not_turn_holder" : `speaker_not_within_${SPEAKER_WINDOW_CHARS}_chars`);
    if (!role) pending.push("no_speaker_role");
    else if (!roleStated) pending.push("speaker_role_not_in_source");
    return {
      verbatim: true,
      reason: result.reason,
      source_url: page.url,
      canonical_quote: span.canonical_quote,
      speaker_near: speakerNear,
      role_stated: roleStated,
      approve: pending.length === 0,
      pending,
      span: { start: span.start, end: span.end },
      turn,
    };
  }
  return {
    verbatim: false,
    reason: firstReason,
    source_url: null,
    canonical_quote: null,
    speaker_near: false,
    role_stated: false,
    approve: false,
    pending: [],
    span: null,
  };
}

/** The verification record stored on a quote row, mirroring the review-quote pipeline's. */
export function quoteVerification(
  check: QuoteCheck,
  ctx: { modelQuote: string; runId: string | null; invokedBy: "app" | "mcp" | "chain"; checkedAt: string },
): Record<string, unknown> {
  return {
    checker: "customer-evidence-gate",
    gate_version: EVIDENCE_GATE_VERSION,
    verbatim_check_version: VERBATIM_CHECK_VERSION,
    reason: check.reason,
    source_url: check.source_url,
    matched_span: check.span,
    speaker_within_chars: SPEAKER_WINDOW_CHARS,
    speaker_near: check.speaker_near,
    ...(check.turn ? { speaker_turn: check.turn } : {}),
    role_stated: check.role_stated,
    pending: check.pending,
    // The key the app and MCP readers use. `pending` stays for rows already written.
    pending_reasons: check.pending,
    model_quote: ctx.modelQuote,
    run_id: ctx.runId,
    invoked_by: ctx.invokedBy,
    checked_at: ctx.checkedAt,
  };
}

// ---------------------------------------------------------------------------
// Customer gate
// ---------------------------------------------------------------------------

const sameUrl = (a: string | null | undefined, b: string | null | undefined) => {
  const norm = (u: string) => u.trim().replace(/[?#].*$/, "").replace(/\/+$/, "").replace(/^https?:\/\/(www\.)?/i, "").toLowerCase();
  return Boolean(a && b) && norm(a as string) === norm(b as string);
};

/** The customer's own sources: its story page and any document read from it. */
export function ownSources(c: DetectedCustomerInput, pages: SourcePage[]): SourcePage[] {
  const urls = [c.proof_source_url, ...(c.testimonials ?? []).map((t) => t.source_url)].filter(
    (u): u is string => typeof u === "string" && u.trim().length > 0,
  );
  const direct = pages.filter((p) => urls.some((u) => sameUrl(p.url, u)));
  const docs = pages.filter((p) => p.parent_url && direct.some((d) => sameUrl(d.url, p.parent_url)));
  return [...direct, ...docs];
}

function isStoryPage(page: SourcePage, c: DetectedCustomerInput): boolean {
  // A story page is a page dedicated to this customer: its name is in the URL,
  // or it is the only page this customer was found on and it is not an index.
  // Any form of the name counts: "setcor" in a long story slug, "pima" for
  // "Pima Community College".
  // A page the classifier read as one customer story counts too: story URLs
  // are often ids or headlines ("/stories/123") that never name the customer.
  if (page.page_type === "customer_story") return true;
  const path = page.url.toLowerCase();
  return nameSlugs(c.name ?? "").some((slug) => slug.length >= 4 && path.includes(slug));
}

export interface GateOptions {
  runId?: string | null;
  invokedBy?: "app" | "mcp" | "chain";
  now?: string;
}

export function gateCustomer(c: DetectedCustomerInput, pages: SourcePage[], opts: GateOptions = {}): GatedCustomer | null {
  const name = typeof c.name === "string" ? c.name.trim() : "";
  if (name.length < 2) return null;
  const dropped: GatedCustomer["dropped"] = [];
  const allText = pages.map(sourceText).join("\n");

  // The customer itself is a stated fact: an invented company never gets a row.
  // Shortened and full forms both count ("PopClub" for "PopClub UPI").
  if (!nameInText(name, allText)) return null;

  const own = ownSources(c, pages);
  const storyPages = own.filter((p) => p.kind !== "pdf" && isStoryPage(p, c));
  const docs = own.filter((p) => p.kind === "pdf");
  // Where stated facts may come from: the customer's own pages, or, for a
  // customer only named on a logo wall, the page it was found on.
  const factSources = own.length > 0 ? own : pages.filter((p) => sameUrl(p.url, c.proof_source_url));
  const factText = factSources.map(sourceText).join("\n");
  const storyText = [...storyPages, ...docs].map(sourceText).join("\n");
  const hasStoryText = proseLength(storyText) >= MIN_STORY_TEXT_CHARS;

  // Quotes ([6.1]); any failure poisons the customer for this run ([5.2]).
  const now = opts.now ?? new Date().toISOString();
  const quotes: GatedQuote[] = [];
  let failed = 0;
  const seen = new Set<string>();
  for (const t of c.testimonials ?? []) {
    if (typeof t?.quote !== "string" || !t.quote.trim()) continue;
    const check = checkQuote(t, own);
    if (!check.verbatim || !check.canonical_quote || !check.source_url) {
      failed += 1;
      dropped.push({ field: "testimonial", value: t.quote.slice(0, 200), reason: `not_verbatim:${check.reason}` });
      continue;
    }
    if (seen.has(check.canonical_quote)) continue;
    seen.add(check.canonical_quote);
    quotes.push({
      quote: check.canonical_quote,
      speaker_name: t.speaker_name?.trim() || null,
      speaker_role: t.speaker_role?.trim() || null,
      source_url: check.source_url,
      status: check.approve ? "approved" : "proposed",
      approval_source: check.approve ? "system_verbatim" : null,
      verification: quoteVerification(check, {
        modelQuote: t.quote,
        runId: opts.runId ?? null,
        invokedBy: opts.invokedBy ?? "app",
        checkedAt: now,
      }),
    });
  }

  const gatedOn = storyPages.find((p) => gatedDownloadLinks(p.markdown).length > 0 && docs.length === 0);
  const base: GatedCustomer = {
    name,
    proof_source_url: own[0]?.url ?? c.proof_source_url ?? null,
    stated: {},
    inferred: {},
    peer_companies: [],
    evidence: typeof c.evidence === "string" ? c.evidence.trim().slice(0, 300) || null : null,
    quotes: [],
    needs_evidence: null,
    gated_url: gatedOn?.url ?? null,
    dropped,
    quotes_failed: failed,
  };

  if (failed > 0) {
    // [5.2]: the model invented on this customer; keep only the name.
    for (const [field, value] of Object.entries({
      hq_country: c.hq_country, hq_state: c.hq_state, website_url: c.website_url,
      why_they_buy: c.why_they_buy, category: c.category, one_line_description: c.one_line_description,
    })) {
      if (typeof value === "string" && value.trim()) dropped.push({ field, value: value.trim(), reason: "quote_failed_check" });
    }
    return { ...base, needs_evidence: "quote_failed_check" };
  }

  // Stated facts ([2.1]).
  const fact = (field: "hq_country" | "hq_state" | "website_url", value: string | undefined, ok: (v: string) => boolean) => {
    const v = typeof value === "string" ? value.trim() : "";
    if (!v) return;
    if (ok(v)) base.stated[field] = v;
    else dropped.push({ field, value: v, reason: "not_in_source" });
  };
  const country = typeof c.hq_country === "string" ? c.hq_country.trim() : "";
  const usState = typeof c.hq_state === "string" && US_STATE_CODES[flattenForMatch(c.hq_state)] !== undefined;
  const isUs = (v: string) => (COUNTRY_ALIASES["united states"] ?? []).includes(flattenForMatch(v));
  // A US state named in the source implies the country ("Southern Arizona").
  const usStateStated = usState && statedFactInSource(String(c.hq_state), factText, "us_state");
  fact("hq_country", country, (v) => statedFactInSource(v, factText, "country") || (isUs(v) && usStateStated));
  fact("hq_state", c.hq_state, (v) => (usState ? usStateStated : statedFactInSource(v, factText)));
  fact("website_url", c.website_url, (v) => websiteInSource(v, factText));
  if (base.stated.hq_state && !base.stated.hq_country) {
    // A state with no verified country is ambiguous ("Georgia"); keep neither.
    dropped.push({ field: "hq_state", value: base.stated.hq_state, reason: "country_not_verified" });
    delete base.stated.hq_state;
  }

  // Inferred fields. why_they_buy needs the customer's own story text ([2.1a]).
  const keepInferred = (field: "category" | "one_line_description", value: string | undefined) => {
    const v = typeof value === "string" ? value.trim() : "";
    if (v) base.inferred[field] = v;
  };
  keepInferred("category", c.category);
  keepInferred("one_line_description", c.one_line_description);
  const why = typeof c.why_they_buy === "string" ? c.why_they_buy.trim() : "";
  if (why && hasStoryText) base.inferred.why_they_buy = why;
  else if (why) dropped.push({ field: "why_they_buy", value: why, reason: "no_customer_text" });

  base.peer_companies = (c.peer_companies ?? [])
    .filter((p): p is string => typeof p === "string" && p.trim().length > 1)
    .map((p) => p.trim())
    .filter((p) => statedFactInSource(p, factText))
    .slice(0, 10);
  base.quotes = quotes;
  if (!base.inferred.why_they_buy) base.needs_evidence = gatedOn ? "gated" : "no_customer_text";
  return base;
}

/** Gate every detected customer; invented customers are dropped and counted. */
export function gateCustomers(
  customers: DetectedCustomerInput[],
  pages: SourcePage[],
  opts: GateOptions = {},
): { kept: GatedCustomer[]; invented: string[] } {
  const kept: GatedCustomer[] = [];
  const invented: string[] = [];
  for (const c of customers) {
    const g = gateCustomer(c, pages, opts);
    if (g) kept.push(g);
    else if (typeof c?.name === "string" && c.name.trim()) invented.push(c.name.trim());
  }
  return { kept, invented };
}
