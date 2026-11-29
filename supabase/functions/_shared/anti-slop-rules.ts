/**
 * Builds the rule set `checkDraft` (anti-slop-check.ts) runs against, from
 * what a kit actually stores.
 *
 * Two sources, because the 3.3 migration has not run yet:
 *   - `brand_kit_anti_slop_rules`, the structured wave 1 table. Rejected rows
 *     are dropped; everything else counts, reviewed or not.
 *   - The legacy governance columns: `negative_directory` (banned terms) and
 *     the punctuation entries of `writing_constraints`. Every live kit's rules
 *     are still here, so a draft check that ignored them would pass anything.
 *
 * Where both define the same term or punctuation mark, the structured row
 * wins. Pure: no Deno globals, no Supabase client.
 *
 * Every rule carries an owner (Xurrent decision B7): `brand` (the default, for
 * a row or legacy item that names none) or `operator`. On an account's house
 * rules kit, `operator` marks a house rule, applied to every kit the account
 * owns or works on (house-rules.ts). Elsewhere the owner changes nothing.
 */
import type {
  AntiSlopRules,
  BannedTermRule,
  PunctuationKind,
  PunctuationRule,
  RuleOwner,
  Severity,
  StructurePattern,
  UncheckedRule,
} from "./anti-slop-check.ts";

const PUNCTUATION_KINDS: readonly PunctuationKind[] = ["em_dash", "en_dash", "exclamation", "semicolon", "ellipsis"];
const STRUCTURE_PATTERNS: readonly StructurePattern[] = ["rhetorical_question_open", "three_item_list_reflex", "uniform_paragraphs"];
const DEFAULT_SPECIFICITY_WINDOW = 3;

export const RULE_OWNERS: readonly RuleOwner[] = ["brand", "operator"];

type Row = Record<string, unknown>;

const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const severityOf = (v: unknown): Severity => (v === "soft" ? "soft" : "hard");
const platformsOf = (v: unknown): string[] | null =>
  Array.isArray(v) ? v.filter((p): p is string => typeof p === "string" && p.trim() !== "") : null;

/** `operator` only when stored as exactly that; anything else is a brand rule. */
export const ownerOf = (v: unknown): RuleOwner => (v === "operator" ? "operator" : "brand");

type OwnerTag = { owner?: RuleOwner };
/** Only operator rules carry the key, so a brand rule keeps its pre-B7 shape. */
const ownerTag = (v: unknown): OwnerTag => (ownerOf(v) === "operator" ? { owner: "operator" } : {});

/** Rules from `brand_kit_anti_slop_rules` rows. */
export function rulesFromRows(rows: readonly Row[]): AntiSlopRules {
  const out: Required<Omit<AntiSlopRules, "specificity">> & { specificity: AntiSlopRules["specificity"] } = {
    banned_terms: [],
    ai_tell_phrases: [],
    punctuation_rules: [],
    structure_rules: [],
    specificity: null,
    unchecked: [],
  };
  const skip = (r: Row, severity: Severity, platforms: string[] | null, owner: OwnerTag) => {
    const rule = str(r.value) || str(r.reason);
    if (rule) out.unchecked.push({ source: "anti_slop_rule", rule, severity, platforms, ...owner });
  };
  for (const r of rows) {
    if (r.review_state === "rejected") continue;
    const value = str(r.value);
    const severity = severityOf(r.severity);
    const platforms = platformsOf(r.platforms);
    const owner = ownerTag(r.owner);
    switch (r.rule_type) {
      case "banned_term":
        if (value) out.banned_terms.push({ term: value, replacement: str(r.replacement) || null, severity, platforms, ...owner });
        break;
      case "ai_tell_phrase":
        if (value) out.ai_tell_phrases.push({ phrase: value, severity, platforms, ...owner });
        break;
      case "punctuation":
        if ((PUNCTUATION_KINDS as readonly string[]).includes(value)) {
          const limit = typeof r.limit_count === "number" && r.limit_count >= 0 ? r.limit_count : 0;
          out.punctuation_rules.push({ rule: value as PunctuationKind, limit, severity, platforms, ...owner });
        } else {
          skip(r, severity, platforms, owner);
        }
        break;
      case "structure":
        if ((STRUCTURE_PATTERNS as readonly string[]).includes(value)) {
          out.structure_rules.push({ pattern: value as StructurePattern, guidance: str(r.reason) || null, platforms, ...owner });
        } else {
          skip(r, severity, platforms, owner);
        }
        break;
      case "specificity":
        out.specificity = {
          enabled: true,
          every_n_paragraphs: typeof r.every_n_paragraphs === "number" && r.every_n_paragraphs > 0 ? r.every_n_paragraphs : DEFAULT_SPECIFICITY_WINDOW,
          severity,
          ...owner,
        };
        break;
      // "guidance" rules are prose for the writer, not something to match:
      // report them as not checked rather than letting them vanish.
      case "guidance":
        skip(r, severity, platforms, owner);
        break;
    }
  }
  return out;
}

/**
 * Longest banned phrase that is matched. Eight words covers stock AI openers
 * ("Here's the part that nobody tells you") while an instruction stored in
 * the list ("Do not answer if the answer is not derivable") stays prose.
 */
const MAX_TERM_WORDS = 8;

/**
 * `negative_directory` mixes real banned terms ("leverage", "AI-powered") with
 * instructions stored in the same list ("Reduce Apologies: Do not be
 * overly-apologetic"). Only the terms can be matched; an instruction would
 * never appear verbatim in a draft, so it is returned as not checked.
 */
export function isMatchableTerm(term: string): boolean {
  return term !== "" && !term.includes(":") && term.split(/\s+/).length <= MAX_TERM_WORDS;
}

function legacyPlatforms(v: unknown): string[] | null {
  const p = str(v).toLowerCase();
  return p && p !== "all" ? [p] : null;
}

/**
 * Rules from the legacy governance columns. A legacy item may carry `owner`
 * ("brand" | "operator") the same way a structured row does; missing is brand.
 */
export function rulesFromLegacyGovernance(negativeDirectory: unknown, writingConstraints: unknown): AntiSlopRules {
  const banned: BannedTermRule[] = [];
  const unchecked: UncheckedRule[] = [];
  for (const entry of Array.isArray(negativeDirectory) ? negativeDirectory : []) {
    const e = typeof entry === "string" ? { term: entry } : (entry ?? {}) as Row;
    // An archived banned term is no longer in force.
    if (e.archived_at) continue;
    const term = str(e.term);
    const owner = ownerTag(e.owner);
    if (!isMatchableTerm(term)) {
      if (term) unchecked.push({ source: "negative_directory", rule: term, severity: "hard", platforms: legacyPlatforms(e.platform_context), ...owner });
      continue;
    }
    banned.push({ term, replacement: str(e.replacement) || null, severity: "hard", platforms: legacyPlatforms(e.platform_context), ...owner });
  }

  const punctuation: PunctuationRule[] = [];
  const wc = (writingConstraints ?? {}) as Row;
  const constraints = Array.isArray(wc) ? wc : Array.isArray(wc.constraints) ? wc.constraints : [];
  for (const c of constraints as Row[]) {
    const original = str(c?.rule);
    const text = original.toLowerCase();
    if (!text) continue;
    const severity: Severity = c.isHard === true ? "hard" : "soft";
    const platforms = legacyPlatforms(c.platform);
    const owner = ownerTag(c.owner);
    const max = text.match(/max(?:imum)?\s*(?:of\s*)?(\d+)/);
    if (/em[\s-]?dash/.test(text)) punctuation.push({ rule: "em_dash", limit: 0, severity, platforms, ...owner });
    else if (/exclamation/.test(text)) punctuation.push({ rule: "exclamation", limit: max ? Number(max[1]) : 0, severity, platforms, ...owner });
    else unchecked.push({ source: "writing_constraint", rule: original, severity, platforms, ...owner });
  }
  return { banned_terms: banned, punctuation_rules: punctuation, unchecked };
}

/** Structured rules first; legacy entries only where the structured set has none. */
export function mergeAntiSlopRules(structured: AntiSlopRules, legacy: AntiSlopRules): AntiSlopRules {
  const terms = new Set((structured.banned_terms ?? []).map((t) => t.term.toLowerCase()));
  const marks = new Set((structured.punctuation_rules ?? []).map((p) => p.rule));
  return {
    ...structured,
    banned_terms: [...(structured.banned_terms ?? []), ...(legacy.banned_terms ?? []).filter((t) => !terms.has(t.term.toLowerCase()))],
    punctuation_rules: [...(structured.punctuation_rules ?? []), ...(legacy.punctuation_rules ?? []).filter((p) => !marks.has(p.rule))],
    unchecked: dedupeUnchecked([...(structured.unchecked ?? []), ...(legacy.unchecked ?? [])]),
  };
}

/**
 * One entry per rule text. When the same text comes from two sources, keep the
 * stricter reading: hard beats soft, and an all-platform rule (null) beats a
 * scoped one; two scoped copies cover the union of their platforms. Keeping
 * whichever came first could show a hard rule as soft or narrow its scope.
 */
function dedupeUnchecked(rules: UncheckedRule[]): UncheckedRule[] {
  const byText = new Map<string, UncheckedRule>();
  for (const r of rules) {
    const key = r.rule.toLowerCase();
    const prev = byText.get(key);
    if (!prev) {
      byText.set(key, { ...r });
      continue;
    }
    if (r.severity === "hard") prev.severity = "hard";
    const unscoped = !prev.platforms?.length || !r.platforms?.length;
    prev.platforms = unscoped ? null : [...new Set([...(prev.platforms ?? []), ...(r.platforms ?? [])])];
  }
  return [...byText.values()];
}

export function ruleCount(rules: AntiSlopRules): number {
  return (rules.banned_terms?.length ?? 0) + (rules.ai_tell_phrases?.length ?? 0) +
    (rules.punctuation_rules?.length ?? 0) + (rules.structure_rules?.length ?? 0) + (rules.specificity ? 1 : 0);
}

// ------------------------------------------------------------------ owners

/** Only the rules whose owner is in `owners`. */
export function filterRulesByOwner(rules: AntiSlopRules, owners: readonly RuleOwner[]): AntiSlopRules {
  const keep = <T extends { owner?: RuleOwner }>(list: T[] | undefined): T[] => (list ?? []).filter((r) => owners.includes(r.owner ?? "brand"));
  return {
    banned_terms: keep(rules.banned_terms),
    ai_tell_phrases: keep(rules.ai_tell_phrases),
    punctuation_rules: keep(rules.punctuation_rules),
    structure_rules: keep(rules.structure_rules),
    specificity: rules.specificity && owners.includes(rules.specificity.owner ?? "brand") ? rules.specificity : null,
    unchecked: keep(rules.unchecked),
  };
}

const SEVERITY_RANK: Record<Severity, number> = { soft: 0, hard: 1 };

const scopeKey = (p: string[] | null | undefined) => (p ?? []).map((x) => x.toLowerCase()).sort().join(",");

/**
 * One entry per text and platform scope, at the stricter severity; then a
 * scoped copy is dropped when an all-platform copy at least as strict exists.
 * Keying on text alone would let a Reddit-only copy hide an all-platform one.
 */
function dedupeByText<T extends { severity: Severity; platforms?: string[] | null }>(list: T[], textOf: (r: T) => string): T[] {
  const byKey = new Map<string, T>();
  for (const r of list) {
    const key = `${textOf(r).toLowerCase()}|${scopeKey(r.platforms)}`;
    const prev = byKey.get(key);
    if (!prev || SEVERITY_RANK[r.severity] > SEVERITY_RANK[prev.severity]) byKey.set(key, { ...r });
  }
  // Every scope is kept, even when an everywhere ban covers a platform ban:
  // the two can have different owners, and switching the house copy off for a
  // kit must leave the brand's own platform ban in force (#574 review).
  return [...byKey.values()];
}

/**
 * Two rule sets as one: the kit's own rules plus house or baseline rules. A
 * term or mark both define is kept once, at the stricter reading (hard over
 * soft; for punctuation, the lower limit), so the house "no em dashes" still
 * holds over a brand that allows two. On a tie the first set's copy is kept.
 */
export function combineRuleSets(primary: AntiSlopRules, extra: AntiSlopRules): AntiSlopRules {
  const banned = dedupeByText([...(primary.banned_terms ?? []), ...(extra.banned_terms ?? [])], (t) => t.term);
  const phrases = dedupeByText([...(primary.ai_tell_phrases ?? []), ...(extra.ai_tell_phrases ?? [])], (p) => p.phrase);
  const marks = new Map<string, PunctuationRule>();
  for (const p of [...(primary.punctuation_rules ?? []), ...(extra.punctuation_rules ?? [])]) {
    const key = `${p.rule}|${scopeKey(p.platforms)}`;
    const prev = marks.get(key);
    const stricter = !prev || p.limit < prev.limit || (p.limit === prev.limit && SEVERITY_RANK[p.severity] > SEVERITY_RANK[prev.severity]);
    if (stricter) marks.set(key, p);
  }
  const patterns = new Map<string, NonNullable<AntiSlopRules["structure_rules"]>[number]>();
  for (const s of [...(primary.structure_rules ?? []), ...(extra.structure_rules ?? [])]) {
    if (!patterns.has(s.pattern)) patterns.set(s.pattern, s);
  }
  return {
    banned_terms: banned,
    ai_tell_phrases: phrases,
    punctuation_rules: [...marks.values()],
    structure_rules: [...patterns.values()],
    specificity: primary.specificity ?? extra.specificity ?? null,
    unchecked: dedupeUnchecked([...(primary.unchecked ?? []), ...(extra.unchecked ?? [])]),
  };
}
