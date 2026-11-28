/**
 * What happens to a customer quote's approval when its text is edited.
 *
 * Pure, and the single source of the rule: the MCP handler
 * (update_customer_quote) and the app (updateCustomerTestimonial) both call
 * decideQuoteEdit. A DB trigger (migration 20261021120000) is only a backstop:
 * it demotes an approved quote whose text changed when the writer did not
 * refresh `verification`, i.e. a writer that skipped this module. The check
 * itself cannot live in SQL without a second verbatimCheck implementation.
 *
 * Rule (owner, 2026-10-21):
 *  - Linked to a review (review_id + span): re-run verbatimCheck against that
 *    review. Still verbatim and every auto-approval condition still holds:
 *    stays approved, verification refreshed. Otherwise: demoted to proposed,
 *    approval cleared, pending reason `edited_after_approval`.
 *  - Not linked: a human editing in the app vouches for the text, so it stays
 *    approved with approval_source 'human'. An agent editing via MCP demotes
 *    it to proposed: agents do not self-approve paraphrases.
 *  - A quote that was not approved keeps its status; a linked one gets its
 *    verification refreshed so the reviewer sees the current check.
 */
import { verbatimCheck, VERBATIM_CHECK_VERSION } from "./verbatim-check.ts";
import { decideApproval, reviewSourceText } from "./review-quotes.ts";

export const EDITED_AFTER_APPROVAL = "edited_after_approval";
export const CREATED_BY_AGENT = "created_by_agent";

export interface QuoteCreateFields {
  status: "approved" | "proposed";
  approval_source: "human" | null;
  approved_by: string | null;
  approved_at: string | null;
  verification: Record<string, unknown>;
}

/**
 * Approval fields for a quote typed in by hand, with no source review to check
 * it against. A person adding it in the app vouches for it: approved, recorded
 * as their approval. An agent adding it (MCP) does not self-approve: it waits
 * for a person with pending reason `created_by_agent`.
 *
 * Not for machine-extracted quotes: extract-review-quotes runs verbatimCheck,
 * and detect-current-customers keeps only quotes found verbatim on the page.
 */
export function decideQuoteCreate(input: { editor: QuoteEditor; userId: string | null; now: string }): QuoteCreateFields {
  const { editor, userId, now } = input;
  if (editor === "human") {
    if (!userId) throw new Error("A signed-in user is required to add a quote");
    return {
      status: "approved",
      approval_source: "human",
      approved_by: userId,
      approved_at: now,
      verification: { created_at: now, created_by: userId, created_via: "app" },
    };
  }
  return {
    status: "proposed",
    approval_source: null,
    approved_by: null,
    approved_at: null,
    verification: { created_at: now, created_by: userId, created_via: "mcp", pending_reasons: [CREATED_BY_AGENT] },
  };
}

export type QuoteEditor = "human" | "agent";

export interface QuoteBeforeEdit {
  quote: string;
  status: string;
  approval_source: string | null;
  approved_by?: string | null;
  approved_at?: string | null;
  review_id: string | null;
  review_span_start: number | null;
  review_span_end: number | null;
  verification: unknown;
}

export interface LinkedReview {
  title: string | null;
  content: string;
  rating: number | null;
}

export interface QuoteEditPatch {
  status?: "approved" | "proposed";
  approval_source?: "system_verbatim" | "human" | null;
  approved_by?: string | null;
  approved_at?: string | null;
  review_span_start?: number | null;
  review_span_end?: number | null;
  verification?: Record<string, unknown>;
}

const asObject = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

/** True when the quote carries a review link the check can be re-run against. */
export function isReviewLinked(before: QuoteBeforeEdit): boolean {
  return Boolean(before.review_id) && before.review_span_start !== null && before.review_span_end !== null;
}

/**
 * The status fields to write alongside a text edit. Returns an empty patch
 * when the text did not change. `review` must be the linked review row when
 * isReviewLinked(before); pass null otherwise.
 */
export function decideQuoteEdit(input: {
  before: QuoteBeforeEdit;
  nextQuote: string;
  review: LinkedReview | null;
  editor: QuoteEditor;
  userId: string | null;
  now: string;
}): QuoteEditPatch {
  const { before, nextQuote, review, editor, userId, now } = input;
  if (nextQuote === before.quote) return {};

  const prev = asObject(before.verification);
  const edit = { edited_at: now, edited_by: userId, edited_via: editor === "human" ? "app" : "mcp", previous_quote: before.quote };
  const wasApproved = before.status === "approved";

  if (isReviewLinked(before) && review) {
    const source = reviewSourceText(review);
    const check = verbatimCheck(nextQuote, source);
    const sentiment = typeof prev.model_sentiment === "string" ? prev.model_sentiment : null;
    const decision = decideApproval({ check, source, rating: review.rating, sentiment });
    const span = check.verbatim && check.matched_span ? check.matched_span : null;
    const verification: Record<string, unknown> = {
      ...prev,
      ...edit,
      checker: "verbatimCheck",
      checker_version: VERBATIM_CHECK_VERSION,
      verbatim: check.verbatim,
      reason: check.reason,
      detail: check.detail,
      matched_span: span ? { start: span.start, end: span.end, segments: span.segments.map(({ start, end }) => ({ start, end })) } : null,
      pending_reasons: decision.pending_reasons,
    };
    const spanPatch = { review_span_start: span ? span.start : null, review_span_end: span ? span.end : null };

    if (!wasApproved) return { ...spanPatch, verification };
    if (decision.status === "approved") {
      return { ...spanPatch, status: "approved", approval_source: "system_verbatim", approved_by: null, approved_at: now, verification };
    }
    return {
      ...spanPatch,
      status: "proposed",
      approval_source: null,
      approved_by: null,
      approved_at: null,
      verification: { ...verification, pending_reasons: [EDITED_AFTER_APPROVAL, ...decision.pending_reasons] },
    };
  }

  // Not linked to a review: nothing mechanical to check against.
  if (!wasApproved) return { verification: { ...prev, ...edit } };
  if (editor === "human") {
    if (!userId) throw new Error("A signed-in user is required to edit an approved quote");
    return { status: "approved", approval_source: "human", approved_by: userId, approved_at: now, verification: { ...prev, ...edit } };
  }
  return {
    status: "proposed",
    approval_source: null,
    approved_by: null,
    approved_at: null,
    verification: { ...prev, ...edit, pending_reasons: [EDITED_AFTER_APPROVAL] },
  };
}
