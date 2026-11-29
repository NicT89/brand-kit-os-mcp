/**
 * Pure helpers for customer quotes and locations captured from a brand's site.
 *
 * Quotes are only kept when they appear verbatim in the page text the model
 * was shown, so a metric line ("generated $430,000 from email") can never be
 * saved as a person's words. Location stops at state: city is never captured.
 */

/** Collapse quote marks, dashes and whitespace so verbatim matching survives markdown. */
export function normalizeForMatch(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\u2018\u2019\u201A\u201B']/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F"]/g, "")
    .replace(/[\u2013\u2014]/g, "-")
    .replace(/[*_>#[\]]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Strip wrapping quote marks the model sometimes adds. */
export function cleanQuote(raw: string): string {
  return raw.trim().replace(/^["\u201C\u201D']+|["\u201C\u201D']+$/g, "").trim();
}

/**
 * True when the quote appears in the source text. Bracketed editorial
 * insertions such as "[like me]" are matched with or without the brackets.
 */
export function isVerbatimQuote(quote: string, sourceText: string): boolean {
  const q = normalizeForMatch(cleanQuote(quote));
  if (q.length < 25) return false;
  const source = normalizeForMatch(sourceText);
  if (source.includes(q)) return true;
  // Tolerate a dropped editorial insertion on either side.
  const withoutInsertions = normalizeForMatch(cleanQuote(quote).replace(/\[[^\]]*\]/g, " "));
  return withoutInsertions.length >= 25 && normalizeForMatch(sourceText.replace(/\[[^\]]*\]/g, " ")).includes(withoutInsertions);
}

const US_STATES: Record<string, string> = {
  al: "Alabama", ak: "Alaska", az: "Arizona", ar: "Arkansas", ca: "California", co: "Colorado",
  ct: "Connecticut", de: "Delaware", fl: "Florida", ga: "Georgia", hi: "Hawaii", id: "Idaho",
  il: "Illinois", in: "Indiana", ia: "Iowa", ks: "Kansas", ky: "Kentucky", la: "Louisiana",
  me: "Maine", md: "Maryland", ma: "Massachusetts", mi: "Michigan", mn: "Minnesota",
  ms: "Mississippi", mo: "Missouri", mt: "Montana", ne: "Nebraska", nv: "Nevada",
  nh: "New Hampshire", nj: "New Jersey", nm: "New Mexico", ny: "New York", nc: "North Carolina",
  nd: "North Dakota", oh: "Ohio", ok: "Oklahoma", or: "Oregon", pa: "Pennsylvania",
  ri: "Rhode Island", sc: "South Carolina", sd: "South Dakota", tn: "Tennessee", tx: "Texas",
  ut: "Utah", vt: "Vermont", va: "Virginia", wa: "Washington", wv: "West Virginia",
  wi: "Wisconsin", wy: "Wyoming", dc: "District of Columbia",
};
const US_STATE_NAMES = new Set(Object.values(US_STATES).map((s) => s.toLowerCase()));

/** Normalize a state/region to its full name. Rejects anything that looks like a city list. */
export function normalizeState(raw: string | null | undefined): string | null {
  if (!raw) return null;
  // Model may return "Nashville, Tennessee": keep the state part only.
  const parts = raw.split(",").map((p) => p.trim()).filter(Boolean);
  for (const part of parts.reverse()) {
    const key = part.toLowerCase().replace(/\./g, "");
    if (US_STATES[key]) return US_STATES[key];
    if (US_STATE_NAMES.has(key)) return part.replace(/\b\w/g, (c) => c.toUpperCase());
  }
  // Non-US region: accept a single short value.
  const single = raw.trim();
  return parts.length === 1 && single.length <= 60 ? single : null;
}

export function normalizeCountry(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const v = raw.trim();
  if (/^(us|usa|u\.s\.a?\.?|united states( of america)?)$/i.test(v)) return "United States";
  return v.length <= 60 ? v : null;
}

/** Path fragments for individual customer story pages. */
const STORY_PATH = /(customer|client-stor|case-stud|success|stor(y|ies)|testimonial)/i;
const ASSET_PATH = /(\/cdn-cgi\/|\.(webp|png|jpe?g|gif|svg|pdf)$)/i;

/**
 * Pull links to individual customer stories out of an index page's markdown,
 * on the same host only. Index pages list customers; quotes live on the stories.
 */
export function extractStoryLinks(markdown: string, siteUrl: string, limit = 12): string[] {
  let host = "";
  try {
    host = new URL(siteUrl).hostname.replace(/^www\./, "");
  } catch {
    return [];
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const match of markdown.matchAll(/\]\((https?:\/\/[^)\s]+)\)/g)) {
    try {
      const url = new URL(match[1]);
      if (url.hostname.replace(/^www\./, "") !== host) continue;
      url.hash = "";
      url.search = "";
      const path = url.pathname.replace(/\/$/, "");
      // Must be a child page (a specific story), not the index itself.
      if (ASSET_PATH.test(path) || !STORY_PATH.test(path) || path.split("/").filter(Boolean).length < 2) continue;
      const key = url.origin + path;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(key);
      if (out.length >= limit) break;
    } catch {
      continue;
    }
  }
  return out;
}
