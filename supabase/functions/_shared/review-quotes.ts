/**
 * Pure rules for turning stored reviews into customer quotes
 * (extract-review-quotes). No Supabase import: vitest covers it directly.
 *
 * Approval split (owner's rule, 2026-10-21): the system approves a quote only
 * when every condition is mechanically checkable and holds. Anything that needs
 * judgement is written as `status = 'proposed'` (the app's existing "waiting
 * for review" value) for a person to approve or reject.
 */
import { verbatimCheck, VERBATIM_CHECK_VERSION, type VerbatimCheckResult } from "./verbatim-check.ts";

export const REVIEW_QUOTE_SOURCE = "review";
/** Reviews per AI call, and per credit charged. */
export const REVIEWS_PER_BATCH = 10;
export const DEFAULT_REVIEW_LIMIT = 50;
export const MAX_REVIEW_LIMIT = 200;
export const MAX_QUOTES_PER_REVIEW = 3;
/** Ratings below this need a person: a kind line from a critical review misleads. */
export const MIN_AUTO_APPROVE_RATING = 4;

export interface StoredReview {
  id: string;
  title: string | null;
  content: string;
  rating: number | null;
  reviewer_name: string | null;
  reviewer_role: string | null;
  reviewer_company: string | null;
  review_url: string | null;
  platform: string;
  profile_url: string | null;
}

export interface ProposedQuote {
  review_id?: unknown;
  quote?: unknown;
  audience_id?: unknown;
  sentiment?: unknown;
  theme?: unknown;
}

export type QuoteStatus = "approved" | "proposed";

export interface ApprovalDecision {
  status: QuoteStatus;
  approval_source: "system_verbatim" | null;
  /** Why it waits for a person. Empty when approved. */
  pending_reasons: string[];
}

/**
 * The text a review's quotes are checked against. Title and body are separate
 * paragraphs, so no quote can be stitched across them.
 */
export function reviewSourceText(review: Pick<StoredReview, "title" | "content">): string {
  const title = (review.title ?? "").trim();
  return title ? `${title}\n\n${review.content}` : review.content;
}

/**
 * True when the span sits inside quotation marks in the review: the reviewer is
 * repeating someone else's words, so attribution to the reviewer is unclear.
 */
export function isInsideQuotation(source: string, start: number, end: number): boolean {
  const before = source.slice(0, start);
  const after = source.slice(end);
  const straightBefore = (before.match(/"/g) ?? []).length;
  const openCurly = (before.match(/\u201C/g) ?? []).length;
  const closeCurly = (before.match(/\u201D/g) ?? []).length;
  if (openCurly > closeCurly && after.includes("\u201D")) return true;
  return straightBefore % 2 === 1 && after.includes('"');
}

export function decideApproval(input: {
  check: VerbatimCheckResult;
  source: string;
  rating: number | null;
  sentiment: string | null;
}): ApprovalDecision {
  const reasons: string[] = [];
  const { check } = input;
  if (!check.verbatim || !check.matched_span) {
    reasons.push(`not_verbatim:${check.reason}`);
  } else if (isInsideQuotation(input.source, check.matched_span.start, check.matched_span.end)) {
    reasons.push("unclear_attribution:reviewer_quoting_someone_else");
  }
  if (input.rating === null || !Number.isFinite(input.rating)) {
    reasons.push("sentiment:review_has_no_rating");
  } else if (input.rating < MIN_AUTO_APPROVE_RATING) {
    reasons.push(`sentiment:review_rated_${input.rating}`);
  }
  if (input.sentiment !== "positive") {
    reasons.push(`sentiment:model_marked_${input.sentiment ?? "unknown"}`);
  }
  if (reasons.length > 0) return { status: "proposed", approval_source: null, pending_reasons: reasons };
  return { status: "approved", approval_source: "system_verbatim", pending_reasons: [] };
}

export interface QuoteRowDraft {
  quote: string;
  review_id: string;
  review_span_start: number | null;
  review_span_end: number | null;
  audience_id: string | null;
  status: QuoteStatus;
  approval_source: "system_verbatim" | null;
  verification: Record<string, unknown>;
  speaker_name: string | null;
  speaker_role: string | null;
  company_name: string | null;
  source_url: string | null;
  theme: string | null;
}

const clip = (v: unknown, max: number): string | null => {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t ? t.slice(0, max) : null;
};

/**
 * Validate one model proposal against its review and decide its status.
 * Returns null when the proposal is unusable (unknown review, empty quote).
 */
export function buildQuoteRow(
  proposal: ProposedQuote,
  reviewsById: Map<string, StoredReview>,
  audienceIds: Set<string>,
): QuoteRowDraft | null {
  const reviewId = typeof proposal.review_id === "string" ? proposal.review_id : "";
  const review = reviewsById.get(reviewId);
  const rawQuote = clip(proposal.quote, 2000);
  if (!review || !rawQuote) return null;

  const source = reviewSourceText(review);
  const check = verbatimCheck(rawQuote, source);
  const sentiment = typeof proposal.sentiment === "string" ? proposal.sentiment.toLowerCase().trim() : null;
  const decision = decideApproval({ check, source, rating: review.rating, sentiment });
  const audienceId = typeof proposal.audience_id === "string" && audienceIds.has(proposal.audience_id)
    ? proposal.audience_id
    : null;
  const span = check.verbatim ? check.matched_span : null;

  return {
    // Verbatim quotes are stored in the source's own words, so a model's
    // retyped apostrophes never become a second copy of the same quote.
    quote: span ? span.canonical_quote : rawQuote,
    review_id: review.id,
    review_span_start: span ? span.start : null,
    review_span_end: span ? span.end : null,
    audience_id: audienceId,
    status: decision.status,
    approval_source: decision.approval_source,
    verification: {
      checker: "verbatimCheck",
      checker_version: VERBATIM_CHECK_VERSION,
      verbatim: check.verbatim,
      reason: check.reason,
      detail: check.detail,
      matched_span: span ? { start: span.start, end: span.end, segments: span.segments.map(({ start, end }) => ({ start, end })) } : null,
      proposed_text: rawQuote,
      review_rating: review.rating,
      model_sentiment: sentiment,
      pending_reasons: decision.pending_reasons,
    },
    speaker_name: clip(review.reviewer_name, 200),
    speaker_role: clip(review.reviewer_role, 200),
    company_name: clip(review.reviewer_company, 200),
    source_url: clip(review.review_url, 2000) ?? clip(review.profile_url, 2000),
    theme: clip(proposal.theme, 120),
  };
}

/** Same review, overlapping by at least half of the shorter span. */
export function spansOverlap(a: { start: number; end: number }, b: { start: number; end: number }): boolean {
  const overlap = Math.min(a.end, b.end) - Math.max(a.start, b.start);
  if (overlap <= 0) return false;
  const shorter = Math.min(a.end - a.start, b.end - b.start);
  return shorter > 0 && overlap / shorter >= 0.5;
}

export const normalizeQuoteKey = (q: string) =>
  q.toLowerCase().replace(/[\u2018\u2019']/g, "'").replace(/[\u201C\u201D"]/g, "").replace(/\s+/g, " ").trim();

export interface ExistingQuote {
  review_id: string | null;
  quote: string;
  review_span_start: number | null;
  review_span_end: number | null;
}

/**
 * Drop drafts that duplicate an existing quote or each other: same text, or
 * the same review span (overlap >= 50%). Keeps the first of each.
 */
export function dedupeDrafts(drafts: QuoteRowDraft[], existing: ExistingQuote[]): { keep: QuoteRowDraft[]; skipped: number } {
  const seenText = new Set(existing.map((e) => normalizeQuoteKey(e.quote)));
  const spans = existing
    .filter((e) => e.review_id && e.review_span_start !== null && e.review_span_end !== null)
    .map((e) => ({ review_id: e.review_id as string, start: e.review_span_start as number, end: e.review_span_end as number }));
  const keep: QuoteRowDraft[] = [];
  let skipped = 0;
  for (const d of drafts) {
    const key = normalizeQuoteKey(d.quote);
    const span = d.review_span_start !== null && d.review_span_end !== null ? { start: d.review_span_start, end: d.review_span_end } : null;
    const clash = seenText.has(key) || (span !== null && spans.some((s) => s.review_id === d.review_id && spansOverlap(s, span)));
    if (clash) {
      skipped += 1;
      continue;
    }
    seenText.add(key);
    if (span) spans.push({ review_id: d.review_id, ...span });
    keep.push(d);
  }
  return { keep, skipped };
}

export interface BrandQuoteContext {
  brandName: string;
  description: string | null;
  preferredTerms: string[];
  personas: Array<{ id: string; name: string; title: string | null; pains: string | null; goals: string | null }>;
}

export const QUOTE_EXTRACTION_SCHEMA = {
  type: "object",
  properties: {
    quotes: {
      type: "array",
      items: {
        type: "object",
        properties: {
          review_id: { type: "string" },
          quote: { type: "string" },
          audience_id: { type: "string" },
          sentiment: { type: "string", enum: ["positive", "mixed", "negative"] },
          theme: { type: "string", maxLength: 120 },
        },
        required: ["review_id", "quote", "sentiment"],
      },
    },
  },
  required: ["quotes"],
};

const flat = (v: unknown, max = 300): string | null => {
  if (v == null) return null;
  const s = Array.isArray(v) ? v.filter((x) => typeof x === "string").join("; ") : typeof v === "string" ? v : "";
  const t = s.replace(/\s+/g, " ").trim();
  return t ? t.slice(0, max) : null;
};

export function toPersonaContext(rows: Array<Record<string, unknown>>): BrandQuoteContext["personas"] {
  return rows
    .filter((r) => typeof r.id === "string")
    .map((r) => ({
      id: r.id as string,
      name: flat(r.persona_name, 120) ?? "Unnamed persona",
      title: flat(r.persona_title, 160),
      pains: flat(r.frustrations_pain_points),
      goals: flat(r.goals_motivations),
    }));
}

/** System and user prompts. Brand-specific: product, personas and their pains. */
export function buildExtractionPrompt(ctx: BrandQuoteContext, reviews: StoredReview[]): { system: string; user: string } {
  const personas = ctx.personas.length
    ? ctx.personas.map((p) =>
      `- id ${p.id}: ${p.name}${p.title ? ` (${p.title})` : ""}${p.pains ? `. Pains: ${p.pains}` : ""}${p.goals ? `. Goals: ${p.goals}` : ""}`
    ).join("\n")
    : "(no personas defined: leave audience_id out)";
  const system = [
    `You select customer quotes for ${ctx.brandName} from its own customers' public reviews.`,
    "A quote is the reviewer's exact words, copied character for character from the review text. Never reword, fix spelling or grammar, change capitalisation, merge sentences, or add words. Do not add brackets.",
    "Prefer whole sentences. If you must shorten, replace the removed words with \"...\" and never remove a word like not, never, but or however.",
    `Pick at most ${MAX_QUOTES_PER_REVIEW} quotes per review, each 6 to 60 words, that show a concrete outcome, a pain the product solved, or why the reviewer chose it. Skip generic praise ("great product") unless nothing else exists, and skip reviews with nothing quotable.`,
    "sentiment is how the quote reads in the context of the whole review: positive, mixed or negative. Be strict: a positive line inside a complaint is mixed.",
    "audience_id: the persona id whose pains or role the quote speaks to, only when the review makes it clear (role, team or problem). Otherwise omit it.",
    "theme: two to five words naming what the quote is evidence for.",
    "Return ONLY valid JSON.",
  ].join("\n");
  const brand = [
    `Brand: ${ctx.brandName}`,
    ctx.description ? `What it does: ${ctx.description.slice(0, 600)}` : null,
    ctx.preferredTerms.length ? `Terms the brand uses: ${ctx.preferredTerms.slice(0, 15).join(", ")}` : null,
    `Target personas:\n${personas}`,
  ].filter(Boolean).join("\n");
  const body = reviews.map((r) => [
    `<review id="${r.id}" platform="${r.platform}" rating="${r.rating ?? "unknown"}"${r.reviewer_role ? ` reviewer_role="${r.reviewer_role.replace(/"/g, "'")}"` : ""}>`,
    reviewSourceText(r).slice(0, 4000),
    "</review>",
  ].join("\n")).join("\n\n");
  return { system, user: `${brand}\n\nReviews:\n\n${body}` };
}

export const creditsForReviews = (n: number) => (n <= 0 ? 0 : Math.ceil(n / REVIEWS_PER_BATCH));
