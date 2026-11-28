/**
 * Fit scoring for `brand_kit_company_profiles`.
 *
 * v3: the live scorer is Jev (see `company-fit-jev.ts` and the `*FromJudgments`
 * functions below). Jev judges each factor from both cards; this module only
 * combines those judgments with the account weights, so the arithmetic stays
 * deterministic and weight changes need no new model call. The rule-based
 * functions remain for tests and offline explanation.
 *
 * DETERMINISTIC BY DESIGN (rule-based path). No model call, no network, no clock beyond the one
 * timestamp the caller stamps. The same inputs always produce the same score,
 * which is what makes `fit_score_version` meaningful and what makes the fan-out
 * in `company-fit-fanout.ts` safe to re-run: rescoring unchanged data is a no-op
 * rather than a new answer.
 *
 * A model would break both of those. See `tasks/a1-blast-radius.md` and
 * `tasks/jev-vocabulary-pilot.md` for why the model belongs on the *inputs*
 * (resolving "Enterprise" to a real bracket) and never on the score.
 *
 * WHAT THE SCORE MEANS DEPENDS ON profile_kind
 *
 *   customer     How well this real customer matches the kit's ICPs. Scored
 *                against the best-matching ICP, which is recorded in
 *                `fit_matched_icp_id` so the tier is explainable.
 *   company_icp  How well this archetype is evidenced by the kit's real
 *                customers: the share of them that reach Tier B or better
 *                against it. An ICP nothing looks like is a hypothesis, not a
 *                profile, and the score should say so.
 *
 * Both directions read across rows. That is the whole reason the fan-out and the
 * invalidation triggers exist.
 *
 * Deliberately free of Deno globals and the Supabase client, so the rules stay
 * unit-testable with no environment at all — see `.claude/rules/ci.md`.
 */

/**
 * Bump when the formula changes, never when data changes.
 *
 * A row whose `fit_score_version` is below this is stale even though
 * `fit_scored_at` is set, because the number was produced by different rules.
 * That is the case the invalidation triggers cannot catch: they fire on data
 * edits, and a formula change edits no row.
 */
export const FIT_SCORE_VERSION = 5; // v5: a subregion (DACH, Benelux, EU...) matches only its own countries, like a country entry

/** Weights sum to 100 so `fit_score` is directly a percentage. */
export const FIT_WEIGHTS = {
  company_size: 30,
  revenue_range: 25,
  business_model: 25,
  geography: 20,
} as const;

export type FitWeights = { -readonly [K in keyof typeof FIT_WEIGHTS]: number };

/**
 * Validate a stored per-account weight override (`profiles.fit_weights`).
 * Anything malformed falls back to the defaults; valid weights are rescaled to
 * sum to 100 so the score stays a percentage.
 */
export function normalizeFitWeights(raw: unknown): FitWeights {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ...FIT_WEIGHTS };
  const r = raw as Record<string, unknown>;
  const out = { ...FIT_WEIGHTS } as FitWeights;
  for (const key of Object.keys(FIT_WEIGHTS) as (keyof FitWeights)[]) {
    const v = r[key];
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0) return { ...FIT_WEIGHTS };
    out[key] = v;
  }
  const total = Object.values(out).reduce((a, b) => a + b, 0);
  if (total <= 0) return { ...FIT_WEIGHTS };
  for (const key of Object.keys(out) as (keyof FitWeights)[]) out[key] = (out[key] * 100) / total;
  return out;
}

/** Lower bound of each tier, descending. A score below `D` cannot exist (min 0). */
export const FIT_TIERS = [
  { tier: "A", min: 70 },
  { tier: "B", min: 45 },
  { tier: "C", min: 20 },
  { tier: "D", min: 0 },
] as const;

export type FitTier = (typeof FIT_TIERS)[number]["tier"];

/** The subset of a company-profile row this module reads. */
export interface FitScorable {
  id?: string | null;
  profile_kind?: string | null;
  company_size?: string[] | null;
  revenue_range?: string | null;
  business_model?: string[] | null;
  geography?: string[] | null;
  /**
   * v4, customer only: where geography comes from when `geography` is empty.
   * Detection only writes these once they pass its source check, so reading
   * them here never scores a guessed HQ.
   */
  hq_country?: string | null;
  hq_state?: string | null;
  /** v2: numeric headcount bounds, alongside the size buckets. */
  employee_min?: number | null;
  employee_max?: number | null;
  /** v2, ICP only: any exclusion found in the customer disqualifies it (score 0). */
  anti_icp?: { exclusions?: string[] | null } | null;
  /** v2, customer text the exclusions are matched against. */
  name?: string | null;
  category?: string | null;
  sub_category?: string | null;
}

/** The five columns that must be written together, or the CHECK rejects the row. */
export interface FitColumns {
  fit_score: number | null;
  fit_tier: FitTier | null;
  fit_scored_at: string | null;
  fit_score_version: number | null;
  fit_matched_icp_id: string | null;
}

/** All five cleared. Use this rather than writing nulls field by field. */
export const CLEARED_FIT: FitColumns = {
  fit_score: null,
  fit_tier: null,
  fit_scored_at: null,
  fit_score_version: null,
  fit_matched_icp_id: null,
};

export function tierForScore(score: number): FitTier {
  for (const { tier, min } of FIT_TIERS) if (score >= min) return tier;
  return "D";
}

const list = (v: string[] | null | undefined): string[] =>
  Array.isArray(v) ? v.filter((x) => typeof x === "string" && x.trim().length > 0) : [];

/**
 * Does the candidate hold ANY of the values the ICP accepts?
 *
 * Membership, not overlap fraction, and the distinction matters. An ICP that
 * accepts `['51-200', '201-500']` is saying either bracket qualifies. A customer
 * in `['201-500']` fully qualifies and must score 1, not 0.5 for covering "half"
 * the ICP's range. Scoring it as a fraction penalises an ICP for being broad,
 * which is backwards.
 */
function qualifies(candidate: string[], accepted: string[]): number {
  if (accepted.length === 0) return 0;
  return candidate.some((v) => accepted.includes(v)) ? 1 : 0;
}

/**
 * What share of the ICP's listed values does the candidate cover?
 *
 * Fractional, and here that IS right: `business_model` and `geography` are
 * descriptive rather than qualifying. An ICP listing `['Subscription', 'DTC']`
 * describes a company doing both, so a customer doing only one is a partial
 * match and should read as such.
 */
function coverage(candidate: string[], described: string[]): number {
  if (described.length === 0) return 0;
  const hits = candidate.filter((v) => described.includes(v)).length;
  return hits / described.length;
}

// ---------- Geography (v4, decision [6.2]) ----------
//
// Customers record where they are ("United States", "Arizona"); ICPs record
// where they sell ("Global", "North America", "Europe"). Exact string match
// scored those 0, so geography resolves every term to a place first: a country
// counts toward its region, a US state toward the United States, and an ICP
// listing "Global" accepts any customer whose geography is known.
//
// Kept in this file rather than a helper module so the scorer stays import-free
// (and the MCP mirror manifest needs no new entry).

type Region = "north_america" | "latin_america" | "europe" | "middle_east" | "africa" | "asia_pacific";

/** Region names and aliases. A multi-region alias (EMEA) counts for each region it names. */
const REGION_TERMS: Record<string, Region[]> = {
  "north america": ["north_america"],
  "latin america": ["latin_america"], latam: ["latin_america"],
  americas: ["north_america", "latin_america"], "the americas": ["north_america", "latin_america"],
  europe: ["europe"],
  "middle east": ["middle_east"], mena: ["middle_east", "africa"],
  africa: ["africa"],
  emea: ["europe", "middle_east", "africa"],
  "asia pacific": ["asia_pacific"], apac: ["asia_pacific"], asia: ["asia_pacific"],
};

const GLOBAL_TERMS = new Set(["global", "worldwide"]);

/**
 * Subregions, as the countries in them (Nic, 2026-11-05, D-20261105-6fe9).
 *
 * A subregion is scored like a country: an ICP listing "DACH" counts a customer
 * in Germany, Austria or Switzerland, and not one in France. It used to count
 * as all of Europe, which gave subregion-targeted ICPs full geography credit
 * for customers outside their territory, and since this score is the floor
 * under Jev's geography judgment, Jev could not correct it. A customer listing
 * a subregion is in each of its countries, and each subregion still counts
 * toward its region, so a DACH customer still matches a "Europe" ICP.
 *
 * Fuzzy names (Western Europe, Eastern Europe) use the usual sales-territory
 * reading rather than the UN one. Every country here is also in COUNTRY_REGIONS.
 */
const EU_COUNTRIES = [
  "austria", "belgium", "bulgaria", "croatia", "cyprus", "czech republic", "denmark", "estonia", "finland",
  "france", "germany", "greece", "hungary", "ireland", "italy", "latvia", "lithuania", "luxembourg", "malta",
  "netherlands", "poland", "portugal", "romania", "slovakia", "slovenia", "spain", "sweden",
];
const NORDICS = ["denmark", "sweden", "norway", "finland", "iceland"];
const BALTICS = ["estonia", "latvia", "lithuania"];
const BALKANS = ["serbia", "croatia", "slovenia", "bosnia and herzegovina", "montenegro", "north macedonia", "albania"];
const SUBREGION_COUNTRIES: Record<string, string[]> = {
  dach: ["germany", "austria", "switzerland"],
  benelux: ["belgium", "netherlands", "luxembourg"],
  nordics: NORDICS, nordic: NORDICS, "nordic countries": NORDICS,
  scandinavia: ["denmark", "sweden", "norway"],
  baltics: BALTICS, "baltic states": BALTICS,
  balkans: BALKANS,
  eu: EU_COUNTRIES, "european union": EU_COUNTRIES,
  uki: ["united kingdom", "ireland"], "uk and ireland": ["united kingdom", "ireland"],
  "british isles": ["united kingdom", "ireland"],
  "western europe": [
    "united kingdom", "ireland", "france", "belgium", "netherlands", "luxembourg", "germany", "austria",
    "switzerland", "liechtenstein", "monaco", "spain", "portugal", "italy",
  ],
  "northern europe": [...NORDICS, ...BALTICS, "united kingdom", "ireland"],
  "southern europe": ["spain", "portugal", "italy", "greece", "malta", "cyprus", ...BALKANS],
  "central europe": [
    "germany", "austria", "switzerland", "liechtenstein", "poland", "czech republic", "slovakia", "hungary", "slovenia",
  ],
  "eastern europe": [
    "poland", "czech republic", "slovakia", "hungary", "romania", "bulgaria", "ukraine", "moldova", "belarus",
    "russia", ...BALTICS, ...BALKANS,
  ],
  gcc: ["saudi arabia", "united arab emirates", "qatar", "kuwait", "bahrain", "oman"],
  "sub saharan africa": [
    "nigeria", "kenya", "ghana", "south africa", "ethiopia", "tanzania", "uganda", "rwanda", "senegal", "ivory coast",
  ],
  anz: ["australia", "new zealand"],
  oceania: ["australia", "new zealand", "fiji", "papua new guinea"],
  "southeast asia": [
    "indonesia", "malaysia", "philippines", "thailand", "vietnam", "singapore", "myanmar", "cambodia", "laos", "brunei",
  ],
  sea: [
    "indonesia", "malaysia", "philippines", "thailand", "vietnam", "singapore", "myanmar", "cambodia", "laos", "brunei",
  ],
  "south asia": ["india", "pakistan", "bangladesh", "sri lanka", "nepal", "bhutan", "maldives"],
  "east asia": ["china", "japan", "south korea", "taiwan", "hong kong", "macau", "mongolia"],
  "central america": ["guatemala", "honduras", "el salvador", "nicaragua", "costa rica", "panama", "belize"],
  caribbean: [
    "cuba", "jamaica", "dominican republic", "puerto rico", "haiti", "bahamas", "trinidad and tobago", "barbados",
  ],
  "south america": [
    "brazil", "argentina", "chile", "colombia", "peru", "uruguay", "paraguay", "bolivia", "ecuador", "venezuela",
    "guyana", "suriname",
  ],
};

/**
 * Country -> region(s). Common markets only; an unlisted country still matches
 * itself exactly, it just does not count toward a region.
 *
 * Mexico is Latin America, not North America: that is how sales territories
 * (and LATAM-named ICPs) usually draw it. Turkey and Egypt sit in two regions.
 */
const COUNTRY_REGIONS: Record<string, Region[]> = {
  "united states": ["north_america"], canada: ["north_america"],
  mexico: ["latin_america"], brazil: ["latin_america"], argentina: ["latin_america"], chile: ["latin_america"],
  colombia: ["latin_america"], peru: ["latin_america"], uruguay: ["latin_america"], paraguay: ["latin_america"],
  bolivia: ["latin_america"], ecuador: ["latin_america"], venezuela: ["latin_america"], "costa rica": ["latin_america"],
  panama: ["latin_america"], guatemala: ["latin_america"], honduras: ["latin_america"], "el salvador": ["latin_america"],
  nicaragua: ["latin_america"], "dominican republic": ["latin_america"], cuba: ["latin_america"], jamaica: ["latin_america"],
  "united kingdom": ["europe"], ireland: ["europe"], france: ["europe"], germany: ["europe"], spain: ["europe"],
  portugal: ["europe"], italy: ["europe"], netherlands: ["europe"], belgium: ["europe"], luxembourg: ["europe"],
  switzerland: ["europe"], austria: ["europe"], denmark: ["europe"], sweden: ["europe"], norway: ["europe"],
  finland: ["europe"], iceland: ["europe"], poland: ["europe"], "czech republic": ["europe"], slovakia: ["europe"],
  hungary: ["europe"], romania: ["europe"], bulgaria: ["europe"], greece: ["europe"], croatia: ["europe"],
  slovenia: ["europe"], serbia: ["europe"], "bosnia and herzegovina": ["europe"], montenegro: ["europe"],
  "north macedonia": ["europe"], albania: ["europe"], estonia: ["europe"], latvia: ["europe"], lithuania: ["europe"],
  ukraine: ["europe"], moldova: ["europe"], malta: ["europe"], cyprus: ["europe"], russia: ["europe"],
  turkey: ["europe", "middle_east"],
  "united arab emirates": ["middle_east"], "saudi arabia": ["middle_east"], qatar: ["middle_east"],
  kuwait: ["middle_east"], bahrain: ["middle_east"], oman: ["middle_east"], israel: ["middle_east"],
  jordan: ["middle_east"], lebanon: ["middle_east"], iraq: ["middle_east"], iran: ["middle_east"],
  egypt: ["middle_east", "africa"],
  "south africa": ["africa"], nigeria: ["africa"], kenya: ["africa"], ghana: ["africa"], morocco: ["africa"],
  ethiopia: ["africa"], tanzania: ["africa"], uganda: ["africa"], rwanda: ["africa"], algeria: ["africa"],
  tunisia: ["africa"], senegal: ["africa"], "ivory coast": ["africa"],
  india: ["asia_pacific"], china: ["asia_pacific"], japan: ["asia_pacific"], "south korea": ["asia_pacific"],
  singapore: ["asia_pacific"], australia: ["asia_pacific"], "new zealand": ["asia_pacific"],
  indonesia: ["asia_pacific"], malaysia: ["asia_pacific"], philippines: ["asia_pacific"], thailand: ["asia_pacific"],
  vietnam: ["asia_pacific"], "hong kong": ["asia_pacific"], taiwan: ["asia_pacific"], pakistan: ["asia_pacific"],
  bangladesh: ["asia_pacific"], "sri lanka": ["asia_pacific"], nepal: ["asia_pacific"],
  // Named by a subregion in SUBREGION_COUNTRIES.
  liechtenstein: ["europe"], monaco: ["europe"], belarus: ["europe"],
  myanmar: ["asia_pacific"], cambodia: ["asia_pacific"], laos: ["asia_pacific"], brunei: ["asia_pacific"],
  bhutan: ["asia_pacific"], maldives: ["asia_pacific"], macau: ["asia_pacific"], mongolia: ["asia_pacific"],
  fiji: ["asia_pacific"], "papua new guinea": ["asia_pacific"],
  belize: ["latin_america"], "puerto rico": ["latin_america"], haiti: ["latin_america"], bahamas: ["latin_america"],
  "trinidad and tobago": ["latin_america"], barbados: ["latin_america"], guyana: ["latin_america"],
  suriname: ["latin_america"],
};

/** Alternate spellings, after normalisation (dots stripped, so "U.S.A." is "usa"). */
const COUNTRY_ALIASES: Record<string, string> = {
  us: "united states", usa: "united states", "united states of america": "united states",
  uk: "united kingdom", "great britain": "united kingdom", britain: "united kingdom", england: "united kingdom",
  scotland: "united kingdom", wales: "united kingdom", "northern ireland": "united kingdom",
  uae: "united arab emirates", ksa: "saudi arabia", korea: "south korea", "republic of korea": "south korea",
  czechia: "czech republic", holland: "netherlands", "the netherlands": "netherlands", turkiye: "turkey",
  "türkiye": "turkey", "cote d'ivoire": "ivory coast", "côte d'ivoire": "ivory coast", "viet nam": "vietnam",
};

/**
 * US states (and DC). Each counts as the United States, so North America.
 * Georgia is left out: it is also a country, so it resolves as the state only
 * when the same list already places the company in the US (see `footprint`).
 */
const US_STATES = new Set([
  "alabama", "alaska", "arizona", "arkansas", "california", "colorado", "connecticut", "delaware", "florida",
  "hawaii", "idaho", "illinois", "indiana", "iowa", "kansas", "kentucky", "louisiana", "maine", "maryland",
  "massachusetts", "michigan", "minnesota", "mississippi", "missouri", "montana", "nebraska", "nevada",
  "new hampshire", "new jersey", "new mexico", "new york", "north carolina", "north dakota", "ohio", "oklahoma",
  "oregon", "pennsylvania", "rhode island", "south carolina", "south dakota", "tennessee", "texas", "utah",
  "vermont", "virginia", "washington", "west virginia", "wisconsin", "wyoming", "district of columbia",
  "washington dc", "dc",
]);

/** Case-insensitive, punctuation-tolerant: "Asia-Pacific", "asia pacific" and "ASIA_PACIFIC" are one term. */
function normalizeGeo(term: string): string {
  return term.toLowerCase().replace(/\./g, "").replace(/[-_/]/g, " ").replace(/\s+/g, " ").trim();
}

interface ResolvedGeo {
  global?: boolean;
  state?: string;
  country?: string;
  /** A subregion: the countries in it. */
  countries?: string[];
  regions: Region[];
}

function resolveGeo(term: string, inUs: boolean): ResolvedGeo | null {
  if (GLOBAL_TERMS.has(term)) return { global: true, regions: [] };
  if (US_STATES.has(term) || (term === "georgia" && inUs)) {
    return { state: term, country: "united states", regions: ["north_america"] };
  }
  const country = COUNTRY_ALIASES[term] ?? term;
  if (COUNTRY_REGIONS[country]) return { country, regions: COUNTRY_REGIONS[country] };
  const members = SUBREGION_COUNTRIES[term];
  if (members) {
    return { countries: members, regions: [...new Set(members.flatMap((m) => COUNTRY_REGIONS[m] ?? []))] };
  }
  if (REGION_TERMS[term]) return { regions: REGION_TERMS[term] };
  return null; // unknown: still matches the identical term, just counts toward no region
}

interface GeoTerm {
  raw: string;
  resolved: ResolvedGeo | null;
}

function resolveList(values: string[]): GeoTerm[] {
  const raws = values.map(normalizeGeo).filter((v) => v.length > 0);
  const inUs = raws.some((r) => {
    const res = resolveGeo(r, false);
    return res?.country === "united states";
  });
  return raws.map((raw) => ({ raw, resolved: resolveGeo(raw, inUs) }));
}

/**
 * The customer's geography, falling back to its HQ when `geography` is empty.
 * The fallback is what makes a customer detected with only an HQ scoreable.
 */
export function customerGeography(c: FitScorable): string[] {
  const geo = list(c.geography);
  if (geo.length > 0) return geo;
  return list([c.hq_country ?? "", c.hq_state ?? ""]);
}

/**
 * Geography coverage, 0..1.
 *
 * The rule, the simplest that gives a customer in Arizona against a Global, North America, Europe ICP full weight:
 *   - An ICP listing "Global" (or "Worldwide") is full coverage for any customer
 *     whose geography is known. It says "we sell anywhere", so every other entry
 *     beside it is a subset and adds nothing.
 *   - Otherwise coverage is the share of the ICP's entries the customer falls
 *     into, keeping the fractional "descriptive" semantics of `coverage()`: an
 *     ICP listing ["North America", "Europe"] describes both, so a customer in
 *     Arizona covers half.
 *   - The customer falls into a REGION entry when any of its countries, states
 *     or regions map there (Croatia -> Europe; EMEA -> Europe, Middle East,
 *     Africa), into a COUNTRY entry when it names that country or one of its
 *     states, into a SUBREGION entry (DACH, EU) when it is in one of that
 *     subregion's countries, exactly like a country entry, into a STATE entry
 *     only when it names that state, and into an unknown entry only by the
 *     identical term. A "Global" customer falls into every entry. A customer
 *     listing a subregion is in each of its countries.
 *   - Either side empty is 0 (a missing input, not a mismatch).
 */
export function geographyCoverage(customer: FitScorable, icp: FitScorable): number {
  const cust = resolveList(customerGeography(customer));
  const described = resolveList(list(icp.geography));
  if (cust.length === 0 || described.length === 0) return 0;
  if (described.some((d) => d.resolved?.global)) return 1;

  const custGlobal = cust.some((t) => t.resolved?.global);
  const raws = new Set(cust.map((t) => t.raw));
  const states = new Set(cust.flatMap((t) => (t.resolved?.state ? [t.resolved.state] : [])));
  const countries = new Set(cust.flatMap((t) => (t.resolved?.country ? [t.resolved.country] : t.resolved?.countries ?? [])));
  const regions = new Set(cust.flatMap((t) => t.resolved?.regions ?? []));

  const hits = described.filter(({ raw, resolved }) => {
    if (custGlobal) return true;
    if (!resolved) return raws.has(raw);
    if (resolved.state) return states.has(resolved.state);
    if (resolved.country) return countries.has(resolved.country);
    // A subregion is a set of countries: matched like a country, never by its region.
    if (resolved.countries) return resolved.countries.some((c) => countries.has(c)) || raws.has(raw);
    return resolved.regions.some((r) => regions.has(r));
  }).length;
  return hits / described.length;
}

/**
 * Score one customer against one ICP, 0-100.
 *
 * Dimensions the ICP leaves empty contribute 0 rather than full marks. An ICP
 * that specifies nothing should not score every customer as a perfect fit; it
 * should score low and prompt someone to fill it in.
 */
/** Headcount ranges overlap? Open-ended bounds count as unbounded. */
function rangesOverlap(c: FitScorable, i: FitScorable): boolean {
  const has = (r: FitScorable) => r.employee_min != null || r.employee_max != null;
  if (!has(c) || !has(i)) return false;
  const cMin = c.employee_min ?? 0, cMax = c.employee_max ?? Infinity;
  const iMin = i.employee_min ?? 0, iMax = i.employee_max ?? Infinity;
  return cMin <= iMax && iMin <= cMax;
}

/** The first anti-ICP exclusion the customer matches (case-insensitive substring), or null. */
export function matchedAntiIcpExclusion(customer: FitScorable, icp: FitScorable): string | null {
  const exclusions = list(icp.anti_icp?.exclusions ?? null).map((e) => e.toLowerCase());
  if (exclusions.length === 0) return null;
  const haystack = [customer.name, customer.category, customer.sub_category, ...list(customer.business_model), ...list(customer.geography), ...list(customer.company_size)]
    .filter((x): x is string => typeof x === "string")
    .join(" | ")
    .toLowerCase();
  return exclusions.find((e) => haystack.includes(e)) ?? null;
}

function sizeQualifies(customer: FitScorable, icp: FitScorable): number {
  return qualifies(list(customer.company_size), list(icp.company_size)) || (rangesOverlap(customer, icp) ? 1 : 0);
}

export function scoreCustomerAgainstIcp(customer: FitScorable, icp: FitScorable, weights: FitWeights = FIT_WEIGHTS): number {
  if (matchedAntiIcpExclusion(customer, icp)) return 0;
  const sizeScore = sizeQualifies(customer, icp);
  const revenueScore =
    icp.revenue_range && customer.revenue_range && icp.revenue_range === customer.revenue_range ? 1 : 0;
  const modelScore = coverage(list(customer.business_model), list(icp.business_model));
  const geoScore = geographyCoverage(customer, icp);

  return Math.round(
    weights.company_size * sizeScore +
      weights.revenue_range * revenueScore +
      weights.business_model * modelScore +
      weights.geography * geoScore,
  );
}

/** Per-dimension breakdown, for explaining a score in the UI or a dry run. */
export function explainCustomerAgainstIcp(customer: FitScorable, icp: FitScorable, weights: FitWeights = FIT_WEIGHTS) {
  const filled = (v: unknown) => (Array.isArray(v) ? v.length > 0 : v != null && v !== "");
  return {
    anti_icp_exclusion: matchedAntiIcpExclusion(customer, icp),
    // Dimensions that scored 0 only because one side is empty: a low tier caused
    // by missing information, not by a real mismatch.
    // Geography counts as present when the HQ fallback supplies it, as in the score.
    missing_inputs: (["company_size", "revenue_range", "business_model", "geography"] as const).filter(
      (k) => !filled(k === "geography" ? customerGeography(customer) : customer[k]) || !filled(icp[k]),
    ),
    company_size: Math.round(weights.company_size * sizeQualifies(customer, icp)),
    revenue_range:
      icp.revenue_range && customer.revenue_range && icp.revenue_range === customer.revenue_range
        ? Math.round(weights.revenue_range)
        : 0,
    business_model: Math.round(weights.business_model * coverage(list(customer.business_model), list(icp.business_model))),
    geography: Math.round(weights.geography * geographyCoverage(customer, icp)),
    total: scoreCustomerAgainstIcp(customer, icp, weights),
  };
}

const TIER_B_MIN = FIT_TIERS.find((t) => t.tier === "B")!.min;

/**
 * Score one ICP by how well the kit's real customers evidence it: the share
 * reaching Tier B or better, as a percentage.
 *
 * Share rather than best match, deliberately. Taking the single best customer
 * would let one lucky match certify an archetype nothing else resembles, which
 * is the opposite of evidence.
 */
export function scoreIcpAgainstCustomers(icp: FitScorable, customers: FitScorable[], weights: FitWeights = FIT_WEIGHTS): number | null {
  if (customers.length === 0) return null; // unscoreable, not zero
  const matching = customers.filter((c) => scoreCustomerAgainstIcp(c, icp, weights) >= TIER_B_MIN).length;
  return Math.round((100 * matching) / customers.length);
}

/**
 * The full five-column block for a customer. `scoredAt` is injected rather than
 * read from the clock so a whole fan-out shares one timestamp and tests are
 * deterministic.
 */
export function computeCustomerFit(
  customer: FitScorable,
  icps: FitScorable[],
  scoredAt: string,
  weights: FitWeights = FIT_WEIGHTS,
  /** ICPs a person linked this customer to. When set, only those compete for the match. */
  linkedIcpIds: readonly string[] = [],
): FitColumns {
  const linked = icps.filter((i) => i.id && linkedIcpIds.includes(i.id));
  const candidates = linked.length > 0 ? linked : icps;
  if (candidates.length === 0) return { ...CLEARED_FIT }; // nothing to score against
  let best = { score: -1, icpId: null as string | null };
  for (const icp of candidates) {
    const score = scoreCustomerAgainstIcp(customer, icp, weights);
    // Strict >, so ties keep the first ICP and the result is stable under a
    // re-run with the same input ordering.
    if (score > best.score) best = { score, icpId: icp.id ?? null };
  }
  return {
    fit_score: best.score,
    fit_tier: tierForScore(best.score),
    fit_scored_at: scoredAt,
    fit_score_version: FIT_SCORE_VERSION,
    fit_matched_icp_id: best.icpId,
  };
}

/** The full five-column block for an ICP. `fit_matched_icp_id` is always null here. */
export function computeIcpFit(
  icp: FitScorable,
  customers: FitScorable[],
  scoredAt: string,
  weights: FitWeights = FIT_WEIGHTS,
): FitColumns {
  const score = scoreIcpAgainstCustomers(icp, customers, weights);
  if (score === null) return { ...CLEARED_FIT };
  return {
    fit_score: score,
    fit_tier: tierForScore(score),
    fit_scored_at: scoredAt,
    fit_score_version: FIT_SCORE_VERSION,
    fit_matched_icp_id: null,
  };
}

/** True when a stored block was produced by an older formula and needs a rescore. */
export function isFitStale(row: { fit_scored_at?: string | null; fit_score_version?: number | null }): boolean {
  if (!row.fit_scored_at) return true;
  return (row.fit_score_version ?? 0) < FIT_SCORE_VERSION;
}

// ========== v3: Jev judgments ==========

/** Structural copy of `FactorJudgment` so this module stays import-free. */
export interface FitJudgment {
  factors: Record<"company_size" | "revenue_range" | "business_model" | "geography", number | null>;
  exclusion: number;
  confidence: number;
}

/** 0-100 from Jev factor judgments. A likely exclusion scores 0; a missing factor contributes 0. */
export function scoreFromJudgment(j: FitJudgment, weights: FitWeights = FIT_WEIGHTS): number {
  if (j.exclusion >= 0.5) return 0;
  return Math.round(
    (Object.keys(weights) as (keyof FitWeights)[]).reduce((sum, k) => sum + weights[k] * (j.factors[k] ?? 0), 0),
  );
}

/** Per-factor points and missing inputs, stored on the customer for the UI. */
export function explainJudgment(j: FitJudgment, weights: FitWeights = FIT_WEIGHTS) {
  const keys = Object.keys(weights) as (keyof FitWeights)[];
  return {
    excluded: j.exclusion >= 0.5,
    missing_inputs: keys.filter((k) => j.factors[k] === null),
    points: Object.fromEntries(keys.map((k) => [k, Math.round(weights[k] * (j.factors[k] ?? 0))])),
    confidence: Math.round(j.confidence * 100) / 100,
    total: scoreFromJudgment(j, weights),
  };
}

/**
 * Customer fit from judgments. Returns null when any candidate pair has no
 * judgment, so the caller keeps the previous score instead of guessing.
 */
export function computeCustomerFitFromJudgments(
  customerId: string,
  icps: FitScorable[],
  judgments: Map<string, FitJudgment>,
  scoredAt: string,
  weights: FitWeights = FIT_WEIGHTS,
  linkedIcpIds: readonly string[] = [],
): { fit: FitColumns; matched: FitJudgment | null } | null {
  const linked = icps.filter((i) => i.id && linkedIcpIds.includes(i.id));
  const candidates = linked.length > 0 ? linked : icps;
  if (candidates.length === 0) return { fit: { ...CLEARED_FIT }, matched: null };
  let best = { score: -1, icpId: null as string | null, j: null as FitJudgment | null };
  for (const icp of candidates) {
    const j = judgments.get(`${customerId}:${icp.id}`);
    if (!j) return null;
    const score = scoreFromJudgment(j, weights);
    if (score > best.score) best = { score, icpId: icp.id ?? null, j };
  }
  return {
    fit: {
      fit_score: best.score,
      fit_tier: tierForScore(best.score),
      fit_scored_at: scoredAt,
      fit_score_version: FIT_SCORE_VERSION,
      fit_matched_icp_id: best.icpId,
    },
    matched: best.j,
  };
}

/** ICP fit from judgments: share of customers at Tier B or better. Null when a pair is unjudged. */
export function computeIcpFitFromJudgments(
  icpId: string,
  customers: FitScorable[],
  judgments: Map<string, FitJudgment>,
  scoredAt: string,
  weights: FitWeights = FIT_WEIGHTS,
): FitColumns | null {
  if (customers.length === 0) return { ...CLEARED_FIT };
  let matching = 0;
  for (const c of customers) {
    const j = judgments.get(`${c.id}:${icpId}`);
    if (!j) return null;
    if (scoreFromJudgment(j, weights) >= TIER_B_MIN) matching++;
  }
  const score = Math.round((100 * matching) / customers.length);
  return {
    fit_score: score,
    fit_tier: tierForScore(score),
    fit_scored_at: scoredAt,
    fit_score_version: FIT_SCORE_VERSION,
    fit_matched_icp_id: null,
  };
}

/** Network-free judgment from the rule-based scorer. Tests only; production asks Jev. */
export function ruleBasedJudgment(customer: FitScorable, icp: FitScorable): FitJudgment {
  const e = explainCustomerAgainstIcp(customer, icp);
  const f = (k: keyof FitWeights) => (e.missing_inputs.includes(k) ? null : e[k] / FIT_WEIGHTS[k]);
  return {
    factors: { company_size: f("company_size"), revenue_range: f("revenue_range"), business_model: f("business_model"), geography: f("geography") },
    exclusion: e.anti_icp_exclusion ? 1 : 0,
    confidence: 1,
  };
}
