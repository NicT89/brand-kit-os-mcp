/**
 * Provenance, validation routing and freshness rules for the GTM sections
 * (objections, attack angles, anti-slop rules, and later waves).
 *
 * Decisions this encodes live in `tasks/gtm-field-expansion-decisions.md`:
 *   2.3  validation modes A / B / C, default C ("hybrid")
 *   3.1  two-axis provenance: where a fact came from, and whether a human has
 *        reviewed it
 *   6.1  shelf lives and stale labels on paid plans; free has neither
 *   4.2  bundle ordering
 *
 * Pure by design: no Deno globals, no Supabase client, no clock beyond the
 * `now` the caller passes. That keeps every rule unit-testable with no
 * environment (see `.claude/rules/ci.md`).
 */

/** Where a fact came from. */
export const ORIGINS = [
  "page_verbatim",
  "scrape_inferred",
  "ai_generated",
  "customer_stated",
  "operator_entered",
  "legacy",
] as const;
export type Origin = (typeof ORIGINS)[number];

/** Whether a person with authority has checked the fact. */
export const REVIEW_STATES = ["unreviewed", "accepted", "edited", "rejected"] as const;
export type ReviewState = (typeof REVIEW_STATES)[number];

/**
 * Per-kit write policy (decision 2.3).
 *   write_through  A: every write lands directly
 *   queue_only     B: every write becomes a proposal
 *   hybrid         C: writes land directly until a person has accepted or
 *                     edited the item; after that they become proposals
 */
export const VALIDATION_MODES = ["write_through", "queue_only", "hybrid"] as const;
export type ValidationMode = (typeof VALIDATION_MODES)[number];
export const DEFAULT_VALIDATION_MODE: ValidationMode = "hybrid";

export type WriteRoute = "write" | "propose";

/**
 * Decide whether a write to one item may land directly or must be staged as a
 * proposal for review. `currentReviewState` is null for a brand-new item.
 *
 * Proposals are applied only through `accept-field-proposals` (AGENTS.md).
 */
export function routeWrite(mode: ValidationMode, currentReviewState: ReviewState | null): WriteRoute {
  if (mode === "write_through") return "write";
  if (mode === "queue_only") return "propose";
  return currentReviewState === "accepted" || currentReviewState === "edited" ? "propose" : "write";
}

/** A reviewed item is one a person has confirmed, as-is or corrected. */
export function isReviewed(state: ReviewState): boolean {
  return state === "accepted" || state === "edited";
}

// ---------------------------------------------------------------------------
// Freshness (decision 6.1)
// ---------------------------------------------------------------------------

/** Sections that carry a shelf life. */
export type FreshnessSection = "competitors" | "core" | "objections" | "attack_angles";

/** Default shelf life per section, in days. */
export const DEFAULT_SHELF_LIFE_DAYS: Readonly<Record<FreshnessSection, number>> = {
  competitors: 90,
  core: 180,
  objections: 180,
  attack_angles: 180,
};

/** Facts the client told us directly age more slowly than scraped ones. */
export const CUSTOMER_STATED_SHELF_LIFE_DAYS = 365;

/**
 * Plans that get shelf lives and stale labels. Live `subscription_tier` values
 * are free, base, premium and max (checked 2026-10-06). Free gets neither, and
 * trial access does not get paid freshness (decided 2026-10-06), so anything
 * outside this set is untracked.
 */
export const FRESHNESS_PLANS: ReadonlySet<string> = new Set(["base", "premium", "max"]);

/** Only Max may replace the defaults with a customer-chosen interval. */
export const CUSTOM_INTERVAL_PLANS: ReadonlySet<string> = new Set(["max"]);

export function shelfLifeDays(
  section: FreshnessSection,
  origin: Origin,
  plan: string,
  customIntervals?: Partial<Record<FreshnessSection, number>>,
): number {
  const custom = customIntervals?.[section];
  if (CUSTOM_INTERVAL_PLANS.has(plan) && typeof custom === "number" && custom > 0) return custom;
  if (origin === "customer_stated") return CUSTOMER_STATED_SHELF_LIFE_DAYS;
  return DEFAULT_SHELF_LIFE_DAYS[section];
}

export type Freshness =
  | { state: "not_tracked" }
  | { state: "fresh"; shelf_life_days: number; age_days: number }
  | { state: "stale"; shelf_life_days: number; age_days: number; label: string };

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * How fresh one item is for this plan. Nothing is ever hidden or deleted for
 * being stale; it is labelled and ordered later.
 *
 * `asOfDate` is when the fact was true (ISO date or timestamp), not when it was
 * written down. A missing or unparseable date is treated as untracked rather
 * than guessed.
 */
export function freshnessFor(
  item: { section: FreshnessSection; origin: Origin; as_of_date: string | null | undefined },
  plan: string,
  now: Date,
  customIntervals?: Partial<Record<FreshnessSection, number>>,
): Freshness {
  if (!FRESHNESS_PLANS.has(plan)) return { state: "not_tracked" };
  if (!item.as_of_date) return { state: "not_tracked" };
  const asOf = new Date(item.as_of_date);
  if (Number.isNaN(asOf.getTime())) return { state: "not_tracked" };

  const shelf = shelfLifeDays(item.section, item.origin, plan, customIntervals);
  const ageDays = Math.max(0, Math.floor((now.getTime() - asOf.getTime()) / DAY_MS));
  if (ageDays <= shelf) return { state: "fresh", shelf_life_days: shelf, age_days: ageDays };
  return { state: "stale", shelf_life_days: shelf, age_days: ageDays, label: staleLabel(asOf) };
}

/** The label agents see on a stale item. */
export function staleLabel(asOf: Date): string {
  return `as of ${asOf.toISOString().slice(0, 10)}, may be outdated`;
}

// ---------------------------------------------------------------------------
// Bundle ordering (decisions 4.2 and 6.1)
// ---------------------------------------------------------------------------

export interface OrderableItem {
  review_state: ReviewState;
  evidence_count?: number;
  freshness?: Freshness;
}

/**
 * Order items for an agent's context bundle and drop rejected ones.
 * Fresh (or untracked) before stale, then reviewed before unreviewed, then
 * more evidence first. Stable for ties, so callers keep their own order.
 */
export function orderForBundle<T extends OrderableItem>(items: readonly T[]): T[] {
  const rank = (item: T): [number, number, number] => [
    item.freshness?.state === "stale" ? 1 : 0,
    isReviewed(item.review_state) ? 0 : 1,
    -(item.evidence_count ?? 0),
  ];
  return items
    .map((item, index) => ({ item, index, key: rank(item) }))
    .filter(({ item }) => item.review_state !== "rejected")
    .sort((a, b) => {
      for (let i = 0; i < 3; i++) {
        if (a.key[i] !== b.key[i]) return a.key[i] - b.key[i];
      }
      return a.index - b.index;
    })
    .map(({ item }) => item);
}

/** Cap a bundle section after ordering (decision 4.2: 5 per persona, 10 per ICP/persona request). */
export function capForBundle<T extends OrderableItem>(items: readonly T[], cap: number): T[] {
  return orderForBundle(items).slice(0, Math.max(0, cap));
}
