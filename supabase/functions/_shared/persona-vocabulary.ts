/**
 * Canonical option vocabularies for target-audience personas.
 *
 * These lists mirror the dropdown options rendered by the UI
 * (`src/features/brand-kit/audience/types.ts`). Anything written through the
 * MCP server has to resolve to one of these values so an agent-authored
 * persona is indistinguishable from a hand-authored one.
 *
 * Rules enforced here:
 *  1. One concept per entry — "Food & Beverage Manufacturing, Dietary Supplements"
 *     is split into separate selections instead of a single blob.
 *  2. Closed vocabularies (age, income, education, company size, company type,
 *     gender) reject values that are not on the list, with suggestions.
 *  3. Open vocabularies (industry) accept new values but report them so the
 *     caller can persist them to the shared library for reuse.
 *  4. Cross-field misfiling is caught (an industry pasted into company_type).
 */

export const AGE_RANGE_OPTIONS = ["18-24", "25-34", "35-44", "45-54", "55-64", "65+"] as const;

export const GENDER_OPTIONS = [
  "All genders",
  "Predominantly female",
  "Predominantly male",
  "Female",
  "Male",
  "Non-binary",
] as const;

export const INCOME_LEVEL_OPTIONS = [
  "Under $25,000",
  "$25,000 - $50,000",
  "$50,000 - $75,000",
  "$75,000 - $100,000",
  "$100,000 - $150,000",
  "$150,000 - $250,000",
  "$250,000+",
] as const;

export const EDUCATION_OPTIONS = [
  "High School",
  "Some College",
  "Associate Degree",
  "Bachelor's Degree",
  "Master's Degree",
  "Doctorate/PhD",
  "Professional Degree",
] as const;

export const INDUSTRY_OPTIONS = [
  "Technology",
  "Healthcare",
  "Finance",
  "Education",
  "Retail",
  "Manufacturing",
  "Real Estate",
  "Marketing/Advertising",
  "Media/Entertainment",
  "Consulting",
  "Legal",
  "Non-profit",
  "Other",
] as const;

export const COMPANY_SIZE_OPTIONS = [
  "1-10 employees",
  "11-50 employees",
  "51-200 employees",
  "201-500 employees",
  "501-1000 employees",
  "1000+ employees",
] as const;

export const COMPANY_TYPE_OPTIONS = [
  "Startup",
  "SMB",
  "Mid-Market",
  "Enterprise",
  "Agency",
  "Consulting Firm",
  "Other",
] as const;

export type VocabularyMode = "closed" | "open";

export interface FieldVocabulary {
  /** Key inside the parent JSONB object. */
  field: string;
  /** Parent column on brand_kit_target_audience. */
  parent: "demographics" | "professional_context";
  label: string;
  mode: VocabularyMode;
  /** True when the field stores an array of selections. */
  multi: boolean;
  options: readonly string[];
  /** Library table that backs open vocabularies. */
  library?: "industry_classifications";
  guidance: string;
}

export const PERSONA_VOCABULARIES: readonly FieldVocabulary[] = [
  {
    field: "age_range",
    parent: "demographics",
    label: "Age Range",
    mode: "closed",
    multi: true,
    options: AGE_RANGE_OPTIONS,
    guidance: "Select every bracket the persona spans, e.g. ['25-34','35-44']. Free-text ranges like '28-42' are expanded into the brackets they overlap.",
  },
  {
    field: "gender",
    parent: "demographics",
    label: "Gender",
    mode: "closed",
    multi: false,
    options: GENDER_OPTIONS,
    guidance: "A single value describing the gender skew of the audience.",
  },
  {
    field: "income_level",
    parent: "demographics",
    label: "Income Level",
    mode: "closed",
    multi: true,
    options: INCOME_LEVEL_OPTIONS,
    guidance: "B2C personas only. Use the household-income brackets, not prose like 'middle to upper-middle'.",
  },
  {
    field: "education",
    parent: "demographics",
    label: "Education",
    mode: "closed",
    multi: true,
    options: EDUCATION_OPTIONS,
    guidance: "An attainment level, optionally qualified with a discipline — \"Master's Degree\" or \"Master's Degree in Food Science\" are both accepted. Send one degree per array entry; never combine two degrees in one string.",
  },
  {
    field: "industry",
    parent: "professional_context",
    label: "Industry",
    mode: "open",
    multi: true,
    options: INDUSTRY_OPTIONS,
    library: "industry_classifications",
    guidance: "B2B personas only. New industries are allowed and are saved to the shared industry library — call list_persona_field_options first and reuse an existing value when one fits. One industry per entry.",
  },
  {
    field: "company_type",
    parent: "professional_context",
    label: "Company Type",
    mode: "open",
    multi: true,
    options: COMPANY_TYPE_OPTIONS,
    guidance: "Free-text, multi-select. The listed values (Startup, SMB, Mid-Market, Enterprise, Agency, Consulting Firm) are suggestions only — any short descriptive label is accepted, e.g. 'Public company', 'Franchise group', 'PE-backed roll-up'. One concept per entry, and keep employee counts in company_size.",
  },
  {
    field: "company_size",
    parent: "professional_context",
    label: "Company Size",
    mode: "closed",
    multi: true,
    options: COMPANY_SIZE_OPTIONS,
    guidance: "Employee-count brackets, always chosen from the list. Prose like 'small to large CPG brands' is rejected; numeric ranges such as '50-500' are expanded into the brackets they overlap.",
  },
];

/**
 * Education accepts a discipline-qualified degree ("Master's Degree in Food
 * Science") because the discipline is the contextually useful part. The prefix
 * still has to resolve to a real attainment level, so free prose is refused.
 */
function resolveQualifiedEducation(
  vocab: FieldVocabulary,
  value: string,
  options: readonly string[],
  ctx: ResolveContext,
  out: VocabularyResult,
): string[] | null {
  if (vocab.field !== "education") return null;
  // Try every "in"/"of" split, rightmost "in" first: "Bachelor of Science in
  // Computer Science" must split as degree "Bachelor of Science" plus
  // discipline "Computer Science", not "Bachelor" plus "Science in Computer
  // Science" (found 2026-10-21).
  const splits = [...value.matchAll(/\s+(in|of)\s+/gi)]
    .map((m) => ({ at: m.index ?? 0, len: m[0].length, word: m[1].toLowerCase() }))
    .sort((a, b) => (a.word === b.word ? b.at - a.at : a.word === "in" ? -1 : 1));
  let baseMatch: string | undefined;
  let discipline = "";
  for (const split of splits) {
    const base = value.slice(0, split.at).trim();
    const rest = value.slice(split.at + split.len).trim();
    const aliased = ctx.aliases[norm(base)] ?? ALIASES[norm(base)] ?? base;
    const found = options.find((option) => norm(option) === norm(aliased));
    if (found && rest) {
      baseMatch = found;
      discipline = rest;
      break;
    }
  }
  if (!baseMatch || !discipline || discipline.length > 60) return null;

  const canonical = `${baseMatch} in ${titleCase(discipline)}`;
  if (norm(canonical) !== norm(value)) {
    out.normalizations.push(`${vocab.label}: "${value}" → "${canonical}"`);
  }
  return [canonical];
}

export function getVocabulary(parent: string, field: string): FieldVocabulary | undefined {
  return PERSONA_VOCABULARIES.find((v) => v.parent === parent && v.field === field);
}

/** Aliases mapped onto canonical options (lower-cased keys). */
const ALIASES: Record<string, string> = {
  // Education
  "bachelors": "Bachelor's Degree",
  "bachelor": "Bachelor's Degree",
  "bachelors degree": "Bachelor's Degree",
  "bachelor of science": "Bachelor's Degree",
  "bs": "Bachelor's Degree",
  "ba": "Bachelor's Degree",
  "undergraduate": "Bachelor's Degree",
  "college educated": "Bachelor's Degree",
  "college-educated": "Bachelor's Degree",
  "masters": "Master's Degree",
  "master": "Master's Degree",
  "masters degree": "Master's Degree",
  "ms": "Master's Degree",
  "mba": "Master's Degree",
  "graduate degree": "Master's Degree",
  "postgraduate": "Master's Degree",
  "phd": "Doctorate/PhD",
  "doctorate": "Doctorate/PhD",
  "doctoral": "Doctorate/PhD",
  "high school diploma": "High School",
  "ged": "High School",
  "associates": "Associate Degree",
  "associates degree": "Associate Degree",
  "trade school": "Professional Degree",
  "professional certification": "Professional Degree",
  // Company type
  "small business": "SMB",
  "smb": "SMB",
  "sme": "SMB",
  "small and medium business": "SMB",
  "midmarket": "Mid-Market",
  "mid market": "Mid-Market",
  "middle market": "Mid-Market",
  "scale up": "Mid-Market",
  "scaleup": "Mid-Market",
  "large enterprise": "Enterprise",
  "corporate": "Enterprise",
  "fortune 500": "Enterprise",
  "early stage startup": "Startup",
  "seed stage": "Startup",
  "agency": "Agency",
  "consultancy": "Consulting Firm",
  "consulting": "Consulting Firm",
  // Gender
  "all genders": "All genders",
  "any": "All genders",
  "mixed": "All genders",
  "male and female": "All genders",
  "mostly women": "Predominantly female",
  "mostly female": "Predominantly female",
  "primarily female": "Predominantly female",
  "women": "Female",
  "men": "Male",
  "mostly men": "Predominantly male",
  "primarily male": "Predominantly male",
  "nonbinary": "Non-binary",
};

const norm = (value: string): string =>
  value
    .toLowerCase()
    .replace(/[’']/g, "")
    .replace(/[^a-z0-9&+$,.\- ]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/** Private-use sentinel standing in for a comma we must not split on. */
const COMMA_SENTINEL = "\uE000";

/** Composite entries such as "A, B and C" become ["A", "B", "C"]. */
export function splitCompositeValue(raw: string): string[] {
  const value = raw.trim();
  if (!value) return [];
  // A value that carries its own bracketed gloss — "Enterprise (1,000+
  // employees)" — is ONE value, not three. Splitting it produced junk
  // fragments that were then written as if they were real options, so protect
  // parenthesised text and thousands separators before splitting.
  const protectedValue = value
    .replace(/\([^)]*\)/g, (match) => match.replace(/[,;|]/g, COMMA_SENTINEL))
    .replace(/(\d),(\d{3})(?!\d)/g, `$1${COMMA_SENTINEL}$2`);
  const restore = (part: string) => part.split(COMMA_SENTINEL).join(",");
  const parts = protectedValue
    .split(/\s*[,;|]\s*|\s+\/\s+|\s+\band\b\s+/i)
    .map((part) => restore(part).replace(/^(and|or)\s+/i, "").trim())
    .filter((part) => part.length > 1);
  return parts.length > 0 ? parts : [value];
}

/**
 * Strip a bracketed gloss down to the part that carries the real value:
 * "Enterprise (1,000+ employees)" → "1,000+ employees". Returns null when
 * there is no bracketed content to unwrap.
 */
export function unwrapBracketedGloss(raw: string): string | null {
  const match = raw.match(/\(([^)]+)\)/);
  if (!match) return null;
  const inner = match[1].trim();
  return inner.length > 1 ? inner : null;
}


function tokenScore(a: string, b: string): number {
  const at = new Set(norm(a).split(" ").filter(Boolean));
  const bt = new Set(norm(b).split(" ").filter(Boolean));
  let hits = 0;
  for (const t of at) if (bt.has(t)) hits++;
  return hits / Math.max(1, Math.min(at.size, bt.size));
}

export function suggestOptions(value: string, options: readonly string[], limit = 3): string[] {
  return options
    .map((option) => ({ option, score: tokenScore(value, option) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((entry) => entry.option);
}

/** "28-42", "50 to 500 employees", "1,000+ employees" → every bracket the range overlaps. */
function expandNumericRange(value: string, buckets: readonly string[]): string[] {
  // Drop thousands separators first, otherwise "1,000+" reads as 1 then 000.
  const cleaned = norm(value).replace(/(\d),(\d{3})(?!\d)/g, "$1$2");
  const numbers = cleaned.match(/\d+/g);
  if (!numbers || numbers.length === 0) return [];
  const low = Number(numbers[0]);
  const high = numbers.length > 1 ? Number(numbers[1]) : (/\+|over|more than/i.test(value) ? Number.MAX_SAFE_INTEGER : low);

  const matched: string[] = [];
  for (const bucket of buckets) {
    const bounds = bucket.match(/\d+/g);
    if (!bounds) continue;
    const bLow = Number(bounds[0]);
    const bHigh = bucket.includes("+") || bounds.length === 1 ? Number.MAX_SAFE_INTEGER : Number(bounds[1]);
    if (low <= bHigh && high >= bLow) matched.push(bucket);
  }
  return matched;
}

const SMALL_WORDS = new Set(["a", "an", "and", "as", "at", "for", "in", "of", "on", "or", "the", "to", "with"]);
const titleCase = (value: string): string =>
  value
    .trim()
    .replace(/\s+/g, " ")
    .split(" ")
    .map((word, i) => (i > 0 && SMALL_WORDS.has(word.toLowerCase()) ? word.toLowerCase() : word.replace(/^[a-z]/, (c) => c.toUpperCase())))
    .join(" ");

export interface VocabularyError {
  field: string;
  value: string;
  reason: string;
  allowed_values?: readonly string[];
  suggestions?: string[];
  move_to?: string;
}

export interface VocabularyResult {
  /** Payload with vocabulary fields normalized to canonical option values. */
  payload: Record<string, unknown>;
  /** Human-readable notes about splits, matches and range expansions. */
  normalizations: string[];
  errors: VocabularyError[];
  /** Values accepted into open vocabularies that should be added to the library. */
  newLibraryValues: { industry: string[] };
}

/**
 * Live option lists loaded from `persona_vocabulary_values`. When a field is
 * present here it fully replaces the hardcoded list, so a platform-staff edit
 * in the admin vocabulary page immediately changes what MCP writes accept.
 */
export interface VocabularySnapshot {
  options: Record<string, string[]>;
  /** Extra aliases (lower-cased) contributed by library rows. */
  aliases: Record<string, string>;
}

export const EMPTY_VOCABULARY_SNAPSHOT: VocabularySnapshot = { options: {}, aliases: {} };

/** Reads the DB-backed vocabulary library; falls back to the constants on failure. */
export async function loadVocabularySnapshot(
  // deno-lint-ignore no-explicit-any
  supabaseAdmin: any,
): Promise<VocabularySnapshot> {
  const snapshot: VocabularySnapshot = { options: {}, aliases: {} };
  try {
    const { data, error } = await supabaseAdmin
      .from("persona_vocabulary_values")
      .select("field_key, value, aliases, is_active, sort_order")
      .eq("is_active", true)
      .order("sort_order", { ascending: true });
    if (error || !Array.isArray(data)) return snapshot;
    for (const row of data as Array<{ field_key: string; value: string; aliases?: string[] }>) {
      if (!row?.field_key || typeof row.value !== "string") continue;
      (snapshot.options[row.field_key] ??= []).push(row.value);
      for (const alias of row.aliases ?? []) {
        if (typeof alias === "string" && alias.trim()) {
          snapshot.aliases[norm(alias)] = row.value;
        }
      }
    }
  } catch {
    return snapshot;
  }
  return snapshot;
}

/** The vocabularies with DB-backed option lists applied. */
export function effectiveVocabularies(
  snapshot: VocabularySnapshot = EMPTY_VOCABULARY_SNAPSHOT,
): FieldVocabulary[] {
  return PERSONA_VOCABULARIES.map((vocab) => {
    const live = snapshot.options[vocab.field];
    return live && live.length > 0 ? { ...vocab, options: live } : { ...vocab };
  });
}

interface ResolveContext {
  /** Extra accepted values coming from the shared library (industry). */
  libraryIndustries: readonly string[];
  vocabularies: FieldVocabulary[];
  aliases: Record<string, string>;
}

function resolveValue(
  vocab: FieldVocabulary,
  raw: string,
  ctx: ResolveContext,
  out: VocabularyResult,
): string[] {
  const value = raw.trim();
  if (!value) return [];

  const options = vocab.field === "industry"
    ? [...vocab.options, ...ctx.libraryIndustries]
    : vocab.options;


  // 1. Exact / case-insensitive match wins before any splitting.
  const exact = options.find((option) => norm(option) === norm(value));
  if (exact) return [exact];

  // 2. Alias match — library aliases win over the built-in table.
  const alias = ctx.aliases[norm(value)] ?? ALIASES[norm(value)];
  if (alias && options.some((o) => norm(o) === norm(alias))) {
    out.normalizations.push(`${vocab.label}: "${value}" → "${alias}"`);
    return [alias];
  }

  // 2a. Discipline-qualified degrees are accepted verbatim for Education.
  const qualified = resolveQualifiedEducation(vocab, value, options, ctx, out);
  if (qualified) return qualified;


  // 2b. Bracketed gloss — "Enterprise (1,000+ employees)" resolves on the
  // bracketed part, which is where the real value lives. Never fall through to
  // the splitter, which would fragment it into junk. Trial resolves run against
  // a scratch result so a failed attempt records neither an error nor a new
  // library value.
  const gloss = unwrapBracketedGloss(value);
  if (gloss) {
    const scratch = (): VocabularyResult => ({
      payload: {},
      normalizations: [],
      errors: [],
      newLibraryValues: { industry: [] },
    });
    const outer = value.replace(/\s*\([^)]*\)\s*/g, " ").trim();
    for (const candidate of [gloss, outer]) {
      if (!candidate || norm(candidate) === norm(value)) continue;
      const trial = scratch();
      const resolved = resolveValue(vocab, candidate, ctx, trial);
      if (resolved.length === 0 || trial.errors.length > 0) continue;
      out.normalizations.push(`${vocab.label}: "${value}" → ${resolved.map((v) => `"${v}"`).join(", ")}`);
      out.newLibraryValues.industry.push(...trial.newLibraryValues.industry);
      return resolved;
    }
  }


  // 3. Numeric-range expansion for bracketed fields.
  if (vocab.field === "age_range" || vocab.field === "company_size") {

    const expanded = expandNumericRange(value, vocab.options);
    if (expanded.length > 0) {
      out.normalizations.push(`${vocab.label}: "${value}" → ${expanded.map((v) => `"${v}"`).join(", ")}`);
      return expanded;
    }
  }

  // 4. Composite entry — split and resolve each part on its own.
  const parts = splitCompositeValue(value);
  if (parts.length > 1) {
    out.normalizations.push(`${vocab.label}: split "${value}" into ${parts.length} separate selections`);
    const resolved: string[] = [];
    for (const part of parts) resolved.push(...resolveValue(vocab, part, ctx, out));
    return resolved;
  }

  // 5. Open vocabulary — accept as a new library value.
  if (vocab.mode === "open") {
    const clean = titleCase(value);
    if (clean.length > 60) {
      out.errors.push({
        field: `${vocab.parent}.${vocab.field}`,
        value,
        reason: `Too long for a ${vocab.label} selection (${clean.length} chars). Selections are short labels, not descriptions.`,
        suggestions: suggestOptions(value, options),
      });
      return [];
    }
    if (vocab.library === "industry_classifications") {
      out.newLibraryValues.industry.push(clean);
      out.normalizations.push(`${vocab.label}: "${clean}" is new — it will be added to the shared industry library for reuse.`);
    } else {
      out.normalizations.push(`${vocab.label}: "${clean}" accepted as a free-text selection (the listed options are suggestions only).`);
    }
    return [clean];
  }

  // 6. Closed vocabulary — reject, but point at the right field when misfiled.
  const misfiled = ctx.vocabularies.find(
    (other) =>
      other.field !== vocab.field &&
      [...other.options, ...(other.field === "industry" ? ctx.libraryIndustries : [])].some(
        (option) => norm(option) === norm(value),
      ),
  );

  out.errors.push({
    field: `${vocab.parent}.${vocab.field}`,
    value,
    reason: misfiled
      ? `"${value}" is not a ${vocab.label} value — it belongs in ${misfiled.parent}.${misfiled.field} (${misfiled.label}).`
      : `"${value}" is not one of the accepted ${vocab.label} options. ${vocab.guidance}`,
    allowed_values: vocab.options,
    suggestions: misfiled ? undefined : suggestOptions(value, vocab.options),
    move_to: misfiled ? `${misfiled.parent}.${misfiled.field}` : undefined,
  });
  return [];
}

const dedupe = (values: string[]): string[] => {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const key = value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(value);
  }
  return out;
};

/**
 * Validate and canonicalize the vocabulary-controlled persona fields on a
 * create/update payload. Call this AFTER normalizePersonaMultiValues.
 */
export function validatePersonaVocabularies(
  payload: Record<string, unknown>,
  libraryIndustries: readonly string[] = [],
  snapshot: VocabularySnapshot = EMPTY_VOCABULARY_SNAPSHOT,
): VocabularyResult {
  const result: VocabularyResult = {
    payload: { ...payload },
    normalizations: [],
    errors: [],
    newLibraryValues: { industry: [] },
  };
  const vocabularies = effectiveVocabularies(snapshot);
  const ctx: ResolveContext = { libraryIndustries, vocabularies, aliases: snapshot.aliases ?? {} };

  for (const parent of ["demographics", "professional_context"] as const) {
    const container = result.payload[parent];
    if (!container || typeof container !== "object" || Array.isArray(container)) continue;
    const next = { ...(container as Record<string, unknown>) };

    for (const vocab of vocabularies) {
      if (vocab.parent !== parent) continue;
      const raw = next[vocab.field];
      if (raw === undefined || raw === null || raw === "") continue;

      const inputs = Array.isArray(raw) ? raw.map(String) : [String(raw)];
      const resolved: string[] = [];
      for (const input of inputs) resolved.push(...resolveValue(vocab, input, ctx, result));

      if (vocab.multi) {
        next[vocab.field] = dedupe(resolved);
      } else {
        next[vocab.field] = resolved[0] ?? "";
      }
    }

    result.payload[parent] = next;
  }


  result.newLibraryValues.industry = dedupe(result.newLibraryValues.industry);
  return result;
}

/** Distinct industry names already in the shared library. */
// deno-lint-ignore no-explicit-any
export async function loadLibraryIndustryNames(supabaseAdmin: any): Promise<string[]> {
  try {
    const { data } = await supabaseAdmin
      .from("industry_classifications")
      .select("name")
      .limit(2000);
    const names = (data ?? [])
      .map((row: { name?: unknown }) => (typeof row?.name === "string" ? row.name.trim() : ""))
      .filter((name: string) => name.length > 0);
    return Array.from(new Set<string>(names));
  } catch {
    return [];
  }
}

/**
 * One-call validation for anything that writes a persona: loads the DB-backed
 * vocabulary library plus the industry library, then canonicalizes the payload.
 * Used by the MCP gate and by every AI edge function that drafts a persona, so
 * an agent-authored draft can never contain prose or combined selections.
 */
export async function validatePersonaPayloadWithLibrary(
  payload: Record<string, unknown>,
  // deno-lint-ignore no-explicit-any
  supabaseAdmin: any,
): Promise<VocabularyResult> {
  if (payload.demographics === undefined && payload.professional_context === undefined) {
    return { payload, normalizations: [], errors: [], newLibraryValues: { industry: [] } };
  }
  const [libraryIndustries, snapshot] = await Promise.all([
    loadLibraryIndustryNames(supabaseAdmin),
    loadVocabularySnapshot(supabaseAdmin),
  ]);
  return validatePersonaVocabularies(payload, libraryIndustries, snapshot);
}

/**
 * The persistable record of what a validated write changed or refused, stored on
 * `vocabulary_report` so the app can explain it to the user after the fact.
 */
export function buildVocabularyReport(
  result: VocabularyResult,
  source: string,
): Record<string, unknown> | null {
  if (result.normalizations.length === 0 && result.errors.length === 0) return null;
  return {
    source,
    checked_at: new Date().toISOString(),
    normalizations: result.normalizations,
    rejections: result.errors,
    new_library_values: result.newLibraryValues,
  };
}

function hasValue(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === "string") return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") return Object.values(value as Record<string, unknown>).some(hasValue);
  return true;
}

/**
 * For AI enrich flows, rejected closed-vocabulary fields should not clobber
 * already-saved persona data. Restore the prior value when one exists; if not,
 * omit the rejected field so we don't write an empty placeholder.
 */
export function preserveExistingOnVocabularyRejections(
  nextPayload: Record<string, unknown>,
  existingPayload: Record<string, unknown>,
  errors: readonly VocabularyError[],
): Record<string, unknown> {
  if (!Array.isArray(errors) || errors.length === 0) return nextPayload;

  const out: Record<string, unknown> = { ...nextPayload };
  for (const rejection of errors) {
    const [parent, field] = String(rejection.field ?? "").split(".");
    if (!parent || !field) continue;

    const nextParentRaw = out[parent];
    if (!nextParentRaw || typeof nextParentRaw !== "object" || Array.isArray(nextParentRaw)) continue;
    const nextParent = { ...(nextParentRaw as Record<string, unknown>) };

    const existingParentRaw = existingPayload[parent];
    const existingParent =
      existingParentRaw && typeof existingParentRaw === "object" && !Array.isArray(existingParentRaw)
        ? (existingParentRaw as Record<string, unknown>)
        : null;
    const previousValue = existingParent?.[field];

    if (hasValue(previousValue)) {
      nextParent[field] = previousValue;
    } else {
      delete nextParent[field];
    }

    out[parent] = nextParent;
  }

  return out;
}


/** Persist newly-discovered open-vocabulary industries so later writes can select them. */
export async function persistNewIndustryNames(
  // deno-lint-ignore no-explicit-any
  supabaseAdmin: any,
  names: string[],
  userId: string | null,
): Promise<string[]> {
  const added: string[] = [];
  for (const name of names) {
    const { data: existing } = await supabaseAdmin
      .from("industry_classifications")
      .select("id")
      .ilike("name", name)
      .maybeSingle();
    if (existing) continue;
    const { error } = await supabaseAdmin.from("industry_classifications").insert({
      name,
      level: "industry",
      parent_id: null,
      is_user_generated: true,
      created_by: userId,
    });
    if (!error) added.push(name);
  }
  return added;
}
