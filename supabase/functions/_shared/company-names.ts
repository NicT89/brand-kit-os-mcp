/**
 * Company names as people actually write them: "PopClub UPI" on a story page is
 * "PopClub" in its case study, "Pima Community College" is "Pima" in a file
 * name, "SETCOR" and "Setcor" are the same company, and "Bloom & Wild" is
 * "Bloom and Wild". Exact matching dropped real customers and missed files
 * (Nic, 2026-11-03). Pure, so it runs in Deno and vitest.
 *
 * A shortened name is a leading run of the full name's words, so "Pima" counts
 * for "Pima Community College" but "College" does not. A one-word short form
 * must be at least 4 letters and not a generic word, so "Max" or "Global" never
 * stand in for "Max Healthcare" or "Global Payments".
 */

const LEGAL_SUFFIXES = new Set([
  "inc", "incorporated", "llc", "llp", "lp", "ltd", "limited", "corp", "corporation", "co", "company",
  "gmbh", "ag", "sa", "sas", "plc", "pty", "bv", "nv", "oy", "ab", "srl", "spa", "kk", "pvt", "private",
]);

/** First words too common to identify a company on their own. */
const GENERIC_FIRST_WORDS = new Set([
  "the", "global", "digital", "first", "united", "american", "national", "international", "general",
  "group", "smart", "open", "best", "new", "next", "one", "data", "cloud", "tech", "health", "home",
  "city", "state", "north", "south", "east", "west", "central", "pacific", "atlantic", "royal", "grand",
  "prime", "pro", "blue", "green", "red", "black", "white", "golden", "silver", "star", "sun", "metro",
]);

/** Lower-case words, "&" read as "and", punctuation dropped. */
export function nameWords(name: string): string[] {
  return name
    .normalize("NFKC")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[’']/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .split(" ")
    .filter(Boolean);
}

/** The name without a trailing legal form ("Acme Inc." -> "acme"). */
function coreWords(name: string): string[] {
  const w = nameWords(name);
  while (w.length > 1 && LEGAL_SUFFIXES.has(w[w.length - 1])) w.pop();
  return w;
}

/**
 * Every form of the name that may stand for the company, longest first, as
 * space-joined lower-case words: the full name, the name without its legal
 * form, and its leading word runs ("popclub upi", "popclub").
 */
export function nameVariants(name: string): string[] {
  const full = nameWords(name);
  const core = coreWords(name);
  const out = new Set<string>();
  if (full.length > 0) out.add(full.join(" "));
  for (let n = core.length; n >= 1; n--) {
    const prefix = core.slice(0, n);
    if (n === 1) {
      const only = prefix[0];
      if (only.length < 4 || GENERIC_FIRST_WORDS.has(only)) continue;
    }
    out.add(prefix.join(" "));
  }
  return [...out];
}

/** Does any form of the name appear as whole words in the text? */
export function nameInText(name: string, text: string): boolean {
  const hay = ` ${nameWords(text).join(" ")} `;
  return nameVariants(name).some((v) => hay.includes(` ${v} `));
}

/**
 * Are two names the same company? Equal after dropping legal forms, or one
 * name is a leading word run of the other ("PopClub" and "PopClub UPI").
 */
export function sameCompany(a: string, b: string): boolean {
  const ca = coreWords(a).join(" ");
  const cb = coreWords(b).join(" ");
  if (!ca || !cb) return false;
  if (ca === cb) return true;
  return nameVariants(a).includes(cb) || nameVariants(b).includes(ca);
}

/** URL-slug forms of the name ("pima-community-college", "pima"), for matching a page address. */
export function nameSlugs(name: string): string[] {
  return nameVariants(name).map((v) => v.replace(/ /g, "-"));
}
