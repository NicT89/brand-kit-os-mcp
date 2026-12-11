/**
 * One stored review as an agent reads it: every piece of metadata the scrape
 * captured, and nothing empty.
 *
 * Most metadata lives in the `extra` jsonb the review scrapers write, not in
 * columns: pros and cons, the reviewer's job title, industry and company size,
 * whether the review was incentivized, the sub-ratings, alternatives and
 * switching reasons. `reviewer_role` is null on most rows while
 * `extra.reviewer.jobTitle` holds the title, so the columns alone miss it.
 *
 * Compact on purpose (reads are paid in tokens): null, empty strings, empty
 * lists and empty objects are dropped; product lists shrink to names; logos,
 * profile pictures and scraper ids never leave the server. A key that is
 * absent means the site did not provide it.
 */

type Row = Record<string, unknown>;

function rec(v: unknown): Row {
  return v && typeof v === "object" && !Array.isArray(v) ? v as Row : {};
}

function isEmpty(v: unknown): boolean {
  if (v === null || v === undefined) return true;
  if (typeof v === "string") return v.trim() === "";
  if (Array.isArray(v)) return v.length === 0;
  if (typeof v === "object") return Object.keys(v as Row).length === 0;
  return false;
}

/** Drop empty values, recursively for nested objects. */
export function compact(obj: Row): Row {
  const out: Row = {};
  for (const [k, v] of Object.entries(obj)) {
    const value = v && typeof v === "object" && !Array.isArray(v) ? compact(v as Row) : v;
    if (!isEmpty(value)) out[k] = value;
  }
  return out;
}

/** [{productName: "Jira", logoUrl: ...}] or ["Jira"] → ["Jira"]. */
function productNames(v: unknown): string[] | null {
  if (!Array.isArray(v)) return typeof v === "string" && v.trim() ? [v.trim()] : null;
  const names = v
    .map((p) => (typeof p === "string" ? p : rec(p).productName ?? rec(p).name))
    .filter((n): n is string => typeof n === "string" && n.trim() !== "");
  return names.length ? names : null;
}

function companySize(reviewer: Row): string | null {
  const size = reviewer.companySize;
  if (typeof size !== "string" || !size.trim()) return null;
  const unit = reviewer.companySizeUnit;
  return typeof unit === "string" && unit && !size.includes(unit) ? `${size} ${unit}` : size;
}

/** The review site's own label for how the review was sourced ("Vendor Referred - Incentive Offered"). */
function reviewSource(platform: Row): unknown {
  return platform.reviewSourceLabel ?? rec(platform.reviewSource).tooltip ?? platform.reviewSource;
}

/** Columns read from `brand_kit_review_site_reviews`; `extra` is folded in, never returned raw. */
export const REVIEW_READ_COLUMNS = [
  "id", "title", "content", "rating", "reviewer_name", "reviewer_role", "reviewer_company",
  "review_date", "review_url", "quotes_extracted_at", "extra",
];

export function compactReview(row: Row): Row {
  const extra = rec(row.extra);
  const reviewer = rec(extra.reviewer);
  const pd = rec(extra.platformData);
  return compact({
    id: row.id,
    date: row.review_date ?? extra.date,
    title: row.title ?? extra.title,
    rating: row.rating ?? extra.rating,
    rating_scale: extra.ratingScale,
    content: row.content ?? extra.text,
    pros: extra.pros,
    cons: extra.cons,
    reviewer: {
      name: row.reviewer_name ?? reviewer.name,
      job_title: row.reviewer_role ?? reviewer.jobTitle,
      company: row.reviewer_company ?? reviewer.company,
      industry: reviewer.industry,
      company_size: companySize(reviewer),
      department: pd.department,
      years_experience: pd.yearsExperience,
      country: pd.reviewerCountry,
      verified: reviewer.verified,
      validated: pd.validatedReviewer,
      current_user: pd.verifiedCurrentUser,
      // Shown only when true, unlike the flags above. Only Capterra sends it, and false sits next to verified: true on
      // most of those rows (63 of 83 on 2026-11-29), where it would read as "unverified".
      verified_linkedin: pd.verifiedLinkedIn || undefined,
    },
    product: extra.productName,
    time_used_product: pd.timeUsedProduct,
    sub_ratings: {
      ease_of_use: pd.easeOfUseRating,
      customer_support: pd.customerSupportRating,
      value_for_money: pd.valueForMoneyRating,
      functionality: pd.functionalityRating,
      features: pd.featureRatings,
    },
    recommendation_score: extra.recommendationScore,
    likelihood_to_recommend: pd.likelihoodToRecommend,
    roi: pd.roi,
    incentivized: extra.incentivized,
    source: reviewSource(pd),
    verification: pd.verificationLevel ?? pd.validatedMethod,
    switched_from: productNames(pd.switchedProducts),
    switching_reasons: pd.switchingReasons,
    alternatives_considered: productNames(pd.alternativeProducts) ?? productNames(pd.alternativesConsidered),
    chosen_reasons: pd.chosenReasons,
    other_software_used: productNames(pd.otherSoftwareUsed),
    categories: pd.categories,
    vendor_response: pd.vendorResponse,
    experienced_date: pd.experiencedDate,
    language: pd.language,
    url: row.review_url ?? extra.reviewUrl,
    quotes_extracted_at: row.quotes_extracted_at,
  });
}
