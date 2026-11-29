/**
 * Font vocabulary gate.
 *
 * Website scrapes and MCP clients both hand us raw font values that are not
 * real family names: Next.js CSS-module hashes (`__DM_Sans_0d7163`), fallback
 * aliases (`__DM_Sans_Fallback_0d7163`), and generic CSS stacks
 * (`ui-sans-serif`, `system-ui`). This module cleans those values and resolves
 * them against the approved `font_library` so only real families are written to
 * `heading_font`, `body_font`, and `paragraph_font`.
 */

export const FONT_FIELD_KEYS = ["heading_font", "body_font", "paragraph_font"] as const;
export type FontFieldKey = typeof FONT_FIELD_KEYS[number];

export interface LibraryFont {
  family: string;
  normalized_family: string;
  category: string;
}

export interface FontResolution {
  /** Cleaned value that should be written, or null when nothing usable remains. */
  value: string | null;
  /** How the value was decided. */
  outcome: "exact" | "normalized" | "fuzzy" | "generic" | "unresolved" | "empty";
  /** Original input, for audit trails. */
  original: string | null;
  /** Human-readable note for logs and error messages. */
  note?: string;
}

/** Generic CSS keywords that are stacks, not families. */
const GENERIC_KEYWORDS: Record<string, "sans-serif" | "serif" | "monospace"> = {
  "sans-serif": "sans-serif",
  "sansserif": "sans-serif",
  "uisansserif": "sans-serif",
  "systemui": "sans-serif",
  "system-ui": "sans-serif",
  "uiserif": "serif",
  "serif": "serif",
  "monospace": "monospace",
  "uimonospace": "monospace",
  "cursive": "sans-serif",
  "fantasy": "sans-serif",
  "inherit": "sans-serif",
  "initial": "sans-serif",
  "unset": "sans-serif",
};

/** Emoji/symbol fonts that are never a brand's typography choice. */
const NEVER_A_BRAND_FONT = new Set([
  "applecoloremoji",
  "segoeuiemoji",
  "segoeuisymbol",
  "notocoloremoji",
  "emoji",
]);

/** Sensible library defaults when only a generic category is known. */
const CATEGORY_DEFAULTS: Record<string, string> = {
  "sans-serif": "Inter",
  serif: "Lora",
  monospace: "JetBrains Mono",
};

export function normalizeKey(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/**
 * Strip bundler noise from a raw font token and return a candidate family name.
 * `__Plus_Jakarta_Sans_646807` -> `Plus Jakarta Sans`, `proxima-nova` -> `Proxima Nova`.
 */
export function cleanFontToken(raw: string): string {
  let value = String(raw).trim();
  // Take the first family of a stack and drop quotes.
  value = value.split(",")[0].replace(/["']/g, "").trim();
  // Next.js / bundler prefixes and hash suffixes.
  value = value.replace(/^[_-]+/, "");
  value = value.replace(/[_-]+(fallback)[_-]*[a-z0-9]*$/i, "");
  value = value.replace(/[_-]+[a-f0-9]{5,}$/i, "");
  value = value.replace(/^var\(.*\)$/i, "");
  // Underscores and hyphens are word separators in bundler names and CSS slugs.
  value = value.replace(/[_-]+/g, " ");
  value = value.replace(/\s+/g, " ").trim();
  // Trailing weight/style tokens are not part of the family name.
  value = stripWeightTokens(value);
  // Slug-cased values (`proxima nova`) get canonical casing so the same family
  // never lands in two slots with two spellings.
  if (value && value === value.toLowerCase()) value = titleCase(value);
  return value;
}

const WEIGHT_TOKEN =
  /\s+(thin|extra ?light|ultra ?light|light|regular|book|normal|medium|semi ?bold|demi ?bold|extra ?bold|ultra ?bold|bold|black|heavy|italic|oblique|\d{3})$/i;

function stripWeightTokens(value: string): string {
  let out = value;
  for (let i = 0; i < 3; i++) {
    const next = out.replace(WEIGHT_TOKEN, "").trim();
    if (next === out || next === "") break;
    out = next;
  }
  return out;
}


function titleCase(value: string): string {
  return value
    .split(" ")
    .filter(Boolean)
    .map((word) => (word.length <= 2 && word === word.toUpperCase() ? word : word[0].toUpperCase() + word.slice(1)))
    .join(" ");
}

/** Levenshtein distance, capped for short strings. */
function editDistance(a: string, b: string): number {
  const rows = a.length + 1;
  const cols = b.length + 1;
  let prev = new Array<number>(cols);
  let curr = new Array<number>(cols);
  for (let j = 0; j < cols; j++) prev[j] = j;
  for (let i = 1; i < rows; i++) {
    curr[0] = i;
    for (let j = 1; j < cols; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[cols - 1];
}

/**
 * Resolve one raw font value against the approved library.
 *
 * `preferredCategory` biases generic values (`ui-sans-serif`) toward a real
 * family; pass the category of a sibling slot when it is known.
 */
export function resolveFontValue(
  raw: unknown,
  library: LibraryFont[],
  preferredCategory?: string,
): FontResolution {
  if (raw === null || raw === undefined || String(raw).trim() === "") {
    return { value: null, outcome: "empty", original: raw === undefined ? null : String(raw ?? "") };
  }

  const original = String(raw);
  const cleaned = cleanFontToken(original);
  const key = normalizeKey(cleaned);

  if (!key || NEVER_A_BRAND_FONT.has(key)) {
    return { value: null, outcome: "unresolved", original, note: "Not a brand font family." };
  }

  const byKey = new Map(library.map((f) => [f.normalized_family, f]));

  // 1. Exact library match on the raw value.
  const rawKey = normalizeKey(original);
  const rawHit = byKey.get(rawKey);
  if (rawHit) return { value: rawHit.family, outcome: "exact", original };

  // 2. Match after cleaning bundler noise.
  const cleanHit = byKey.get(key);
  if (cleanHit) {
    return {
      value: cleanHit.family,
      outcome: rawKey === key ? "exact" : "normalized",
      original,
      note: rawKey === key ? undefined : `Cleaned "${original}" to "${cleanHit.family}".`,
    };
  }

  // 3. Generic CSS keyword -> representative library family.
  const generic = GENERIC_KEYWORDS[key];
  if (generic) {
    const category = preferredCategory && CATEGORY_DEFAULTS[preferredCategory] ? preferredCategory : generic;
    const fallbackFamily = CATEGORY_DEFAULTS[category];
    const hit = byKey.get(normalizeKey(fallbackFamily)) ?? library.find((f) => f.category === category);
    if (hit) {
      return {
        value: hit.family,
        outcome: "generic",
        original,
        note: `"${original}" is a generic CSS stack; resolved to ${hit.family}.`,
      };
    }
    return { value: null, outcome: "unresolved", original, note: `"${original}" is a generic CSS stack.` };
  }

  // 4. Fuzzy match: prefix/containment, then small edit distance.
  const contained = library.find(
    (f) => f.normalized_family.startsWith(key) || key.startsWith(f.normalized_family),
  );
  if (contained && Math.abs(contained.normalized_family.length - key.length) <= 4) {
    return {
      value: contained.family,
      outcome: "fuzzy",
      original,
      note: `Matched "${original}" to "${contained.family}".`,
    };
  }

  let best: { font: LibraryFont; distance: number } | null = null;
  for (const font of library) {
    const distance = editDistance(key, font.normalized_family);
    if (!best || distance < best.distance) best = { font, distance };
  }
  const tolerance = key.length <= 6 ? 1 : key.length <= 12 ? 2 : 3;
  if (best && best.distance <= tolerance) {
    return {
      value: best.font.family,
      outcome: "fuzzy",
      original,
      note: `Matched "${original}" to "${best.font.family}".`,
    };
  }

  return {
    value: titleCase(cleaned),
    outcome: "unresolved",
    original,
    note: `"${original}" is not in the approved font library.`,
  };
}

/** Load the active approved font library. */
export async function loadFontLibrary(
  // deno-lint-ignore no-explicit-any
  supabase: any,
): Promise<LibraryFont[]> {
  const { data, error } = await supabase
    .from("font_library")
    .select("family, normalized_family, category")
    .eq("is_active", true);
  if (error) throw new Error(`Failed to load font library: ${error.message}`);
  return (data ?? []) as LibraryFont[];
}

export interface FontGateResult {
  /** Field values that are safe to write. */
  values: Partial<Record<FontFieldKey, string>>;
  /** Values that were auto-corrected, for audit logs. */
  corrections: Array<{ field: FontFieldKey; from: string; to: string; reason: string }>;
  /** Values with no confident match; the caller decides whether to reject. */
  rejected: Array<{ field: FontFieldKey; value: string; reason: string }>;
}

/**
 * Gate the three font slots of a write payload.
 * `strict` rejects unresolved values instead of passing them through.
 */
export function gateFontFields(
  fields: Record<string, unknown>,
  library: LibraryFont[],
  strict = true,
): FontGateResult {
  const result: FontGateResult = { values: {}, corrections: [], rejected: [] };

  for (const field of FONT_FIELD_KEYS) {
    if (!(field in fields)) continue;
    const raw = fields[field];
    const resolution = resolveFontValue(raw, library);

    if (resolution.outcome === "empty") {
      result.values[field] = "";
      continue;
    }

    if (resolution.outcome === "unresolved") {
      const reason =
        resolution.note ?? `"${resolution.original}" is not in the approved font library.`;
      if (strict) {
        result.rejected.push({ field, value: String(raw), reason });
      } else if (resolution.value) {
        result.values[field] = resolution.value;
        result.corrections.push({ field, from: String(raw), to: resolution.value, reason });
      }
      continue;
    }

    result.values[field] = resolution.value as string;
    if (resolution.outcome !== "exact") {
      result.corrections.push({
        field,
        from: String(raw),
        to: resolution.value as string,
        reason: resolution.note ?? "Resolved to an approved font.",
      });
    }
  }

  return result;
}

/** Normalize a scraped `fonts_list` into `{ family, count? }` entries of real families. */
export function normalizeFontsList(rawList: unknown, library: LibraryFont[]): Array<{ family: string; count?: number }> {
  if (!Array.isArray(rawList)) return [];
  const seen = new Set<string>();
  const out: Array<{ family: string; count?: number }> = [];

  for (const entry of rawList) {
    const rawFamily =
      typeof entry === "string"
        ? entry
        : entry && typeof entry === "object"
          ? String((entry as Record<string, unknown>).family ?? "")
          : "";
    if (!rawFamily) continue;
    const resolution = resolveFontValue(rawFamily, library);
    if (!resolution.value || resolution.outcome === "unresolved") continue;
    const key = normalizeKey(resolution.value);
    if (seen.has(key)) continue;
    seen.add(key);
    const count =
      entry && typeof entry === "object" && typeof (entry as Record<string, unknown>).count === "number"
        ? ((entry as Record<string, unknown>).count as number)
        : undefined;
    out.push(count === undefined ? { family: resolution.value } : { family: resolution.value, count });
  }

  return out;
}

/**
 * Pick the raw font list from a scrape's branding block. `typography.fontFamilies`
 * (role -> family, already cleaned by the scraper) wins; the noisier `fonts[]`
 * array is used only when fontFamilies is missing or empty.
 */
export function pickScrapedFontList(branding: unknown): Array<{ family: string; role?: string }> {
  const b = branding && typeof branding === "object" ? (branding as Record<string, unknown>) : {};
  const typography = b.typography && typeof b.typography === "object" ? (b.typography as Record<string, unknown>) : {};
  const families = typography.fontFamilies && typeof typography.fontFamilies === "object"
    ? (typography.fontFamilies as Record<string, unknown>)
    : {};
  const fromFamilies = Object.entries(families)
    .filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].trim() !== "")
    .map(([role, family]) => ({ family: family.trim(), role }));
  if (fromFamilies.length > 0) return fromFamilies;
  if (!Array.isArray(b.fonts)) return [];
  return b.fonts.flatMap((f: unknown) => {
    if (typeof f === "string") return f.trim() ? [{ family: f.trim() }] : [];
    if (f && typeof f === "object" && typeof (f as Record<string, unknown>).family === "string") {
      const rec = f as Record<string, unknown>;
      return [{ family: String(rec.family), ...(typeof rec.role === "string" ? { role: rec.role } : {}) }];
    }
    return [];
  });
}
