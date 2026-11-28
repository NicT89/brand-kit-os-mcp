/**
 * Competitor fields that earned a column under decision C2 (Xurrent feedback
 * [3.3], accepted by Nic 2026-11-03), and the grounding rule for the
 * competitor ICP enricher's "where we can win".
 *
 * - `competitor_source`: who put this competitor on the list. `brand_named`
 *   (the brand or its people name them), `analyst` (an analyst report places
 *   them together), `ai_suggested` (discovery or an assistant proposed them).
 *   NULL means nobody recorded it. BMC Helix sat on Xurrent's list as if
 *   Xurrent named it; it was an AI suggestion.
 * - `competes_with_product_ids`: which of the kit's own products this
 *   competitor goes up against. Xurrent's ITSM line meets ServiceNow and Jira,
 *   its IMR line meets PagerDuty and Opsgenie.
 * - Win and loss reasons live in `brand_kit_competitor_outcomes`, one row per
 *   reason, each with an evidence reference.
 *
 * The other six proposed fields stay dated lines in `intelligence_notes`, in
 * the shapes `INTELLIGENCE_NOTE_FORMAT` documents.
 *
 * "Where we can win" used to paraphrase the brand's own website back to it.
 * It is now written only from stored reviews of the competitor and recorded
 * win or loss reasons, each segment citing the items it rests on; with
 * neither, it is "unknown". The prompt says so and `enforceWhereWeCanWin`
 * makes it true whatever the model returns.
 *
 * Pure: no Deno or Supabase imports, so vitest covers it from `src/`.
 */

export const COMPETITOR_SOURCE_VALUES = ["brand_named", "analyst", "ai_suggested"] as const;
export type CompetitorSource = typeof COMPETITOR_SOURCE_VALUES[number];

export const OUTCOME_KIND_VALUES = ["win", "loss"] as const;
export type OutcomeKind = typeof OUTCOME_KIND_VALUES[number];

export const OUTCOME_EVIDENCE_KIND_VALUES = ["call", "review", "crm", "document", "web"] as const;
export type OutcomeEvidenceKind = typeof OUTCOME_EVIDENCE_KIND_VALUES[number];

/** A valid competitor_source, or null for anything else (including absent). */
export function parseCompetitorSource(value: unknown): CompetitorSource | null {
  return typeof value === "string" && (COMPETITOR_SOURCE_VALUES as readonly string[]).includes(value)
    ? (value as CompetitorSource)
    : null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Shape check for competes_with_product_ids: a list of UUIDs, de-duplicated in
 * first-seen order. Whether each id is one of the kit's products is checked
 * against the database (the MCP handler and a trigger both do).
 */
export function normalizeProductIds(value: unknown): { ids: string[] } | { error: string } {
  if (value === null) return { ids: [] };
  if (!Array.isArray(value)) return { error: "competes_with_product_ids must be a list of product ids" };
  const out: string[] = [];
  for (const v of value) {
    if (typeof v !== "string" || !UUID_RE.test(v.trim())) {
      return { error: "competes_with_product_ids must contain only product ids (UUIDs) from this brand kit" };
    }
    const id = v.trim().toLowerCase();
    if (!out.includes(id)) out.push(id);
  }
  return { ids: out };
}

/** Ids in `ids` that are not in `kitProductIds`. Pure; the caller reads the kit's products. */
export function foreignProductIds(ids: readonly string[], kitProductIds: readonly string[]): string[] {
  const known = new Set(kitProductIds.map((id) => id.toLowerCase()));
  return ids.filter((id) => !known.has(id.toLowerCase()));
}

// ---------------------------------------------------------------------------
// intelligence_notes: the six fields that did not earn a column
// ---------------------------------------------------------------------------

export const INTELLIGENCE_NOTE_TYPES = [
  "displacement_offer",
  "forcing_event",
  "analyst_placement",
  "pricing",
  "content_about_us",
  "review_rating",
] as const;

/**
 * The line format for intelligence_notes, quoted in the MCP tool descriptions
 * and in the refresh prompt so agents and the server write the same shape.
 */
export const INTELLIGENCE_NOTE_FORMAT =
  "One line per finding, newest first: `YYYY-MM-DD [type] finding (source: URL)`. " +
  "Types: displacement_offer, forcing_event, analyst_placement, pricing (incl. AI pricing), content_about_us, review_rating; " +
  "untyped lines for anything else.";

// ---------------------------------------------------------------------------
// "Where we can win" grounding
// ---------------------------------------------------------------------------

/** What "where we can win" says when there is nothing to ground it in. */
export const WHERE_WE_CAN_WIN_UNKNOWN = "unknown";

export const NO_WIN_EVIDENCE_REASON =
  "No stored reviews of this competitor and no recorded win or loss reasons. Import their reviews or record why deals were won or lost against them, then run this again.";

export const UNCITED_WIN_REASON =
  "The answer cited no stored review or recorded win or loss reason, so it was not kept.";

/** One stored review of the competitor (brand_kit_review_site_reviews plus its site's platform). */
export interface WinEvidenceReview {
  id?: string | null;
  platform?: string | null;
  rating?: number | null;
  title?: string | null;
  content?: string | null;
  review_date?: string | null;
  reviewer_role?: string | null;
}

/** One recorded win or loss reason (brand_kit_competitor_outcomes). */
export interface WinEvidenceOutcome {
  id?: string | null;
  kind?: string | null;
  reason?: string | null;
  evidence_kind?: string | null;
  evidence_ref?: string | null;
  observed_at?: string | null;
  review_state?: string | null;
}

export interface WinEvidenceItem {
  /** R1, R2 for reviews; W1 for wins; L1 for losses. What a segment cites. */
  ref: string;
  kind: "review" | "win" | "loss";
  source_id: string | null;
  text: string;
}

export interface WinEvidence {
  grounded: boolean;
  review_count: number;
  outcome_count: number;
  items: WinEvidenceItem[];
  /** Prompt text listing every item by ref, or the no-evidence notice. */
  block: string;
}

const MAX_REVIEWS = 30;
const MAX_REVIEW_CHARS = 600;
const MAX_OUTCOMES = 40;

function oneLine(value: unknown, max: number): string {
  const text = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function dateOnly(value: unknown): string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}/.test(value) ? value.slice(0, 10) : "";
}

/**
 * The evidence "where we can win" may rest on: the competitor's stored
 * reviews (most recent first) and the win and loss reasons recorded against
 * them. Rejected reasons and empty reviews are dropped. Never anything the
 * brand says about itself.
 */
export function buildWinEvidence(
  reviews: readonly WinEvidenceReview[] | null | undefined,
  outcomes: readonly WinEvidenceOutcome[] | null | undefined,
): WinEvidence {
  const usableReviews = (reviews ?? [])
    .filter((r) => oneLine(r.content, 10).length > 0)
    .slice()
    .sort((a, b) => dateOnly(b.review_date).localeCompare(dateOnly(a.review_date)))
    .slice(0, MAX_REVIEWS);
  const usableOutcomes = (outcomes ?? [])
    .filter((o) => (o.kind === "win" || o.kind === "loss") && oneLine(o.reason, 10).length > 0)
    .filter((o) => o.review_state !== "rejected")
    .slice(0, MAX_OUTCOMES);

  const items: WinEvidenceItem[] = [];
  usableReviews.forEach((r, i) => {
    const meta = [
      oneLine(r.platform, 40),
      typeof r.rating === "number" ? `${r.rating} of 5 stars` : "",
      dateOnly(r.review_date),
      oneLine(r.reviewer_role, 80),
    ].filter(Boolean).join(", ");
    const title = oneLine(r.title, 160);
    items.push({
      ref: `R${i + 1}`,
      kind: "review",
      source_id: r.id ?? null,
      text: `${meta ? `[${meta}] ` : ""}${title ? `${title}: ` : ""}${oneLine(r.content, MAX_REVIEW_CHARS)}`,
    });
  });
  let wins = 0;
  let losses = 0;
  for (const o of usableOutcomes) {
    const win = o.kind === "win";
    const ref = win ? `W${++wins}` : `L${++losses}`;
    const meta = [win ? "we won against them" : "we lost to them", oneLine(o.evidence_kind, 20), dateOnly(o.observed_at)]
      .filter(Boolean).join(", ");
    const evidenceRef = oneLine(o.evidence_ref, 200);
    items.push({
      ref,
      kind: win ? "win" : "loss",
      source_id: o.id ?? null,
      text: `[${meta}] ${oneLine(o.reason, 600)}${evidenceRef ? ` (evidence: ${evidenceRef})` : ""}`,
    });
  }

  const grounded = items.length > 0;
  const block = grounded
    ? `EVIDENCE FOR WHERE WE CAN WIN (the only material where_we_can_win may use; cite refs):\n${items.map((it) => `${it.ref} ${it.text}`).join("\n")}`
    : "EVIDENCE FOR WHERE WE CAN WIN: none. There are no stored reviews of this competitor and no recorded win or loss reasons, so every segment's where_we_can_win must be exactly \"unknown\" with an empty where_we_can_win_evidence list.";
  return { grounded, review_count: usableReviews.length, outcome_count: usableOutcomes.length, items, block };
}

export interface IcpPromptCustomer {
  name?: string | null;
  category?: string | null;
  company_size?: string[] | null;
  decision_makers?: string[] | null;
}

export interface IcpPromptInput {
  brandName: string;
  competitor: { name?: string | null; url?: string | null; tagline?: string | null; long_description?: string | null };
  scrapedText: string;
  customers: readonly IcpPromptCustomer[];
  guidance: Record<string, unknown> | null;
  evidence: WinEvidence;
}

export const COMPETITOR_ICP_SYSTEM_PROMPT = [
  "You are a competitive-intelligence analyst profiling who a competitor sells to.",
  "Ground every segment in the supplied competitor website content. Never invent customer counts, revenue or private metrics.",
  "where_we_can_win is different: write it ONLY from the EVIDENCE FOR WHERE WE CAN WIN block (stored reviews of the competitor and recorded win or loss reasons), and list the refs you used (R1, W2, L1) in where_we_can_win_evidence.",
  "Never base where_we_can_win on what our brand says about itself, on our website or marketing, or on general knowledge. When the evidence says nothing about a segment, write exactly \"unknown\" and leave where_we_can_win_evidence empty.",
  "Return ONLY valid JSON matching the schema.",
].join(" ");

/**
 * The enricher's prompt. Our brand appears by name only: its description is
 * deliberately absent, because "where we can win" written from it was our
 * own marketing repeated back to us.
 */
export function buildCompetitorIcpPrompt(input: IcpPromptInput): { system: string; user: string } {
  const c = input.competitor;
  const customers = input.customers.length > 0
    ? `OUR CURRENT CUSTOMERS (context for which segments overlap with ours; not evidence for where_we_can_win):\n${
      input.customers.map((cust) =>
        [
          cust.name ?? "",
          cust.category ?? "",
          Array.isArray(cust.company_size) ? cust.company_size.join(", ") : "",
          Array.isArray(cust.decision_makers) && cust.decision_makers.length > 0 ? `buyers: ${cust.decision_makers.join(", ")}` : "",
        ].filter(Boolean).join(" | ")
      ).join("\n")
    }`
    : "";
  const user = [
    `OUR BRAND: ${input.brandName}`,
    customers,
    `COMPETITOR: ${c.name ?? ""} (${c.url ?? ""})`,
    c.tagline ? `COMPETITOR TAGLINE: ${c.tagline}` : "",
    c.long_description ? `COMPETITOR POSITIONING:\n${c.long_description}` : "",
    input.scrapedText ? `COMPETITOR WEBSITE CONTENT (truncated):\n${input.scrapedText}` : "",
    input.evidence.block,
    input.guidance
      ? `USER GUIDANCE (authoritative; use these values where they apply and do not contradict them):\n${JSON.stringify(input.guidance, null, 2)}`
      : "",
  ].filter(Boolean).join("\n\n");
  return { system: COMPETITOR_ICP_SYSTEM_PROMPT, user };
}

export interface WinGrounding {
  status: "grounded" | "no_evidence";
  review_count: number;
  outcome_count: number;
  /** Segments whose where_we_can_win the server replaced with "unknown". */
  replaced_segments: number;
}

/**
 * Applies the rule to the model's segments: with no evidence every
 * where_we_can_win is "unknown"; with evidence a segment keeps its text only
 * when it cites at least one real ref, and its citations are trimmed to the
 * refs that exist. Each segment gets a where_we_can_win_basis saying why.
 */
export function enforceWhereWeCanWin(
  segments: readonly unknown[],
  evidence: WinEvidence,
): { segments: Array<Record<string, unknown>>; grounding: WinGrounding } {
  const refs = new Set(evidence.items.map((it) => it.ref));
  let replaced = 0;
  const out = segments
    .filter((s): s is Record<string, unknown> => !!s && typeof s === "object" && !Array.isArray(s))
    .map((segment) => {
      const text = typeof segment.where_we_can_win === "string" ? segment.where_we_can_win.trim() : "";
      const cited = Array.isArray(segment.where_we_can_win_evidence)
        ? [...new Set(segment.where_we_can_win_evidence.filter((r): r is string => typeof r === "string").map((r) => r.trim().toUpperCase()))]
          .filter((r) => refs.has(r))
        : [];
      const saysUnknown = text === "" || text.toLowerCase() === WHERE_WE_CAN_WIN_UNKNOWN;
      if (!evidence.grounded || saysUnknown || cited.length === 0) {
        if (!saysUnknown) replaced++;
        return {
          ...segment,
          where_we_can_win: WHERE_WE_CAN_WIN_UNKNOWN,
          where_we_can_win_evidence: [],
          where_we_can_win_basis: !evidence.grounded
            ? NO_WIN_EVIDENCE_REASON
            : saysUnknown
            ? "The stored reviews and recorded win or loss reasons say nothing about this segment."
            : UNCITED_WIN_REASON,
        };
      }
      return {
        ...segment,
        where_we_can_win: text,
        where_we_can_win_evidence: cited,
        where_we_can_win_basis: `Cites ${cited.join(", ")} from the stored reviews and recorded win or loss reasons.`,
      };
    });
  return {
    segments: out,
    grounding: {
      status: evidence.grounded ? "grounded" : "no_evidence",
      review_count: evidence.review_count,
      outcome_count: evidence.outcome_count,
      replaced_segments: replaced,
    },
  };
}
