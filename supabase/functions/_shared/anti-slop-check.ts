/**
 * Deterministic draft checker for structured anti-slop rules (decision 4.3).
 *
 * Runs inside `check_brand_kit_consistency` when it is given `draft_text`.
 * DETERMINISTIC BY DESIGN: no model call, no network. Two reasons:
 *   - Free-tier MCP accounts may call it (tier-gate.ts allows read-only tools
 *     that cost nothing). An AI call here would have to move it to
 *     PAID_READ_ONLY_TOOL_NAMES.
 *   - The same draft and rules must always give the same answer, or "fix the
 *     violations and re-check" never converges.
 *
 * Banned terms, AI-tell phrases, punctuation limits and the specificity rule are
 * matched reliably and can be hard failures. Structure rules are fuzzy, so they
 * only ever produce warnings.
 *
 * Pure: no Deno globals and no Supabase client, so it is unit-testable with no
 * environment (see `.claude/rules/ci.md`).
 */

export type Severity = "hard" | "soft";

/**
 * Whose rule it is (Xurrent decision B7). `brand`: the brand's own style, for
 * everything written for it. `operator`: the house style of the agency that
 * produces the content (Launch99's "no em dashes"), which applies only to
 * content the operator produces and never to the client's own copy. A rule
 * with no owner is a brand rule.
 */
export type RuleOwner = "brand" | "operator";

/**
 * Where a rule the check applied came from, when it is not the kit's own
 * (Nic's decision 2026-11-04, "On by default, opt out"): `baseline`, the
 * built-in AI-giveaway list (default-writing-rules.ts), or `house`, the
 * account's house rules kit. Absent means the kit's own rule.
 */
export type RuleOrigin = "baseline" | "house";

export interface BannedTermRule {
  term: string;
  replacement?: string | null;
  severity: Severity;
  platforms?: string[] | null;
  owner?: RuleOwner;
  origin?: RuleOrigin;
}

export interface AiTellRule {
  phrase: string;
  severity: Severity;
  platforms?: string[] | null;
  owner?: RuleOwner;
  origin?: RuleOrigin;
}

export type PunctuationKind = "em_dash" | "en_dash" | "exclamation" | "semicolon" | "ellipsis";

export interface PunctuationRule {
  rule: PunctuationKind;
  /** Occurrences allowed. 0 means none. */
  limit: number;
  severity: Severity;
  platforms?: string[] | null;
  owner?: RuleOwner;
  origin?: RuleOrigin;
}

export type StructurePattern = "rhetorical_question_open" | "three_item_list_reflex" | "uniform_paragraphs";

export interface StructureRule {
  pattern: StructurePattern;
  guidance?: string | null;
  platforms?: string[] | null;
  owner?: RuleOwner;
  origin?: RuleOrigin;
}

export interface SpecificityRule {
  enabled: boolean;
  /** Every window of this many paragraphs needs a number or a named thing. */
  every_n_paragraphs: number;
  severity: Severity;
  owner?: RuleOwner;
  origin?: RuleOrigin;
}

/**
 * A rule the kit stores that this checker cannot evaluate: a writing constraint
 * in prose ("Use active voice"), an instruction kept in the banned-term list, or
 * a guidance row. Returned as `not_checked` so a caller never reads `passed` as
 * "every rule held" when some were never tested.
 */
export interface UncheckedRule {
  source: "writing_constraint" | "negative_directory" | "anti_slop_rule";
  rule: string;
  severity: Severity;
  platforms?: string[] | null;
  owner?: RuleOwner;
  origin?: RuleOrigin;
}

export interface AntiSlopRules {
  banned_terms?: BannedTermRule[];
  ai_tell_phrases?: AiTellRule[];
  punctuation_rules?: PunctuationRule[];
  structure_rules?: StructureRule[];
  specificity?: SpecificityRule | null;
  unchecked?: UncheckedRule[];
}

export type ViolationType = "banned_term" | "ai_tell_phrase" | "punctuation" | "specificity";

export interface Violation {
  type: ViolationType;
  rule: string;
  severity: Severity;
  match: string;
  /** Character offset of the match in the draft, or of the paragraph window. */
  index: number;
  suggestion?: string;
  /** Present when the rule is the operator's house style rather than the brand's. */
  owner?: RuleOwner;
  /** Present when the rule is a house or baseline rule rather than the kit's own. */
  origin?: RuleOrigin;
}

export interface StructureWarning {
  pattern: StructurePattern;
  detail: string;
  guidance?: string;
}

export interface DraftCheckResult {
  /** True when no hard violation was found. Soft violations and warnings do not fail a draft. */
  passed: boolean;
  violations: Violation[];
  warnings: StructureWarning[];
  /** Matches skipped because the term was quoted as an example, e.g. "avoid saying \"synergy\"". */
  quoted_mentions: { rule: string; match: string; index: number }[];
  /** Rules for this platform that no deterministic check covers. `passed` says nothing about them. */
  not_checked: UncheckedRule[];
}

const PUNCTUATION_PATTERNS: Record<PunctuationKind, { re: RegExp; label: string; suggestion: string }> = {
  em_dash: { re: /\u2014/g, label: "em dash", suggestion: "Use a colon, semicolon, comma or a new sentence." },
  en_dash: { re: /\s\u2013\s/g, label: "spaced en dash", suggestion: "Use a colon, comma or a new sentence." },
  exclamation: { re: /!/g, label: "exclamation mark", suggestion: "End with a full stop." },
  semicolon: { re: /;/g, label: "semicolon", suggestion: "Split into two sentences." },
  ellipsis: { re: /\u2026|\.\.\./g, label: "ellipsis", suggestion: "Finish the sentence." },
};

const QUOTE_CHARS = new Set(['"', "'", "`", "\u201C", "\u201D", "\u2018", "\u2019"]);

function appliesToPlatform(platforms: string[] | null | undefined, platform: string | null): boolean {
  if (!platforms || platforms.length === 0) return true;
  if (!platform) return true;
  return platforms.map((p) => p.toLowerCase()).includes(platform.toLowerCase());
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Whole-word, case-insensitive matcher. Word boundaries are applied only on
 * sides that start or end with a word character, so terms like "AI-powered" or
 * "game-changer" still match exactly.
 */
function phraseRegExp(phrase: string, inflect = false): RegExp {
  const trimmed = phrase.trim();
  const start = /^\w/.test(trimmed) ? "\\b" : "";
  const end = /\w$/.test(trimmed) ? "\\b" : "";
  const body = (inflect ? inflectedBody(trimmed) : escapeRegExp(trimmed).replace(/\s+/g, "\\s+"))
    // A straight apostrophe in a rule also matches a typographic one: "today's" catches "today\u2019s".
    .replace(/['\u2019]/g, "['\u2019]");
  return new RegExp(`${start}${body}${end}`, "gi");
}

/**
 * A banned term should also catch its common forms: banning "cheap" means
 * "cheaper" too, "synergy" means "synergies", "leverage" means "leveraging".
 * Only the last word is inflected, and only regular English endings, so the
 * matcher stays deterministic and a term cannot grow into an unrelated word.
 * Short words (under 3 letters) and words with digits or symbols are left exact.
 */
function inflectedBody(term: string): string {
  const words = term.split(/\s+/);
  const last = words.pop() ?? "";
  const head = words.map(escapeRegExp).join("\\s+");
  const joiner = head ? "\\s+" : "";
  if (!/^[a-z]{3,}$/i.test(last)) return `${head}${joiner}${escapeRegExp(last)}`;

  const forms = [`${escapeRegExp(last)}(?:s|es|er|ers|est|ed|d|ing|ly)?`];
  if (/e$/i.test(last)) forms.push(`${escapeRegExp(last.slice(0, -1))}(?:ing|ed|er|ers|est)`);
  if (/[^aeiou]y$/i.test(last)) forms.push(`${escapeRegExp(last.slice(0, -1))}(?:ies|ied|ier|iest|ily)`);
  return `${head}${joiner}(?:${forms.join("|")})`;
}

/** A match wrapped directly in quote marks is a mention, not a use. */
function isQuoted(text: string, index: number, length: number): boolean {
  return QUOTE_CHARS.has(text[index - 1] ?? "") && QUOTE_CHARS.has(text[index + length] ?? "");
}

function splitParagraphs(text: string): { text: string; index: number }[] {
  const out: { text: string; index: number }[] = [];
  const re = /[^\n]+(?:\n(?!\s*\n)[^\n]+)*/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m[0].trim()) out.push({ text: m[0], index: m.index });
  }
  return out;
}

/** A digit, or a capitalised word that is not the first word of a sentence. */
function hasSpecificDetail(paragraph: string): boolean {
  if (/\d/.test(paragraph)) return true;
  const sentences = paragraph.split(/(?<=[.!?])\s+/);
  return sentences.some((sentence) => {
    const words = sentence.trim().split(/\s+/).slice(1);
    return words.some((w) => /^[A-Z][a-zA-Z]+/.test(w) && w !== "I" && !/^I['\u2019]/.test(w));
  });
}

function wordCount(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

export function checkDraft(text: string, rules: AntiSlopRules, platform: string | null = null): DraftCheckResult {
  const violations: Violation[] = [];
  const warnings: StructureWarning[] = [];
  const quoted: DraftCheckResult["quoted_mentions"] = [];

  const scanPhrases = (
    entries: { phrase: string; severity: Severity; suggestion?: string; platforms?: string[] | null; owner?: RuleOwner; origin?: RuleOrigin }[],
    type: ViolationType,
  ) => {
    for (const entry of entries) {
      if (!entry.phrase?.trim() || !appliesToPlatform(entry.platforms, platform)) continue;
      // AI-tell phrases are exact sentences ("delve into"); only banned terms inflect.
      const re = phraseRegExp(entry.phrase, type === "banned_term");
      let m: RegExpExecArray | null;
      while ((m = re.exec(text)) !== null) {
        if (isQuoted(text, m.index, m[0].length)) {
          quoted.push({ rule: entry.phrase, match: m[0], index: m.index });
          continue;
        }
        violations.push({
          type,
          rule: entry.phrase,
          severity: entry.severity,
          match: m[0],
          index: m.index,
          ...(entry.suggestion ? { suggestion: entry.suggestion } : {}),
          ...(entry.owner === "operator" ? { owner: entry.owner } : {}),
          ...(entry.origin ? { origin: entry.origin } : {}),
        });
      }
    }
  };

  scanPhrases(
    (rules.banned_terms ?? []).map((r) => ({
      phrase: r.term,
      severity: r.severity,
      platforms: r.platforms,
      owner: r.owner,
      origin: r.origin,
      suggestion: r.replacement ? `Use "${r.replacement}" instead.` : undefined,
    })),
    "banned_term",
  );
  scanPhrases(
    (rules.ai_tell_phrases ?? []).map((r) => ({ phrase: r.phrase, severity: r.severity, platforms: r.platforms, owner: r.owner, origin: r.origin })),
    "ai_tell_phrase",
  );

  for (const rule of rules.punctuation_rules ?? []) {
    if (!appliesToPlatform(rule.platforms, platform)) continue;
    const pattern = PUNCTUATION_PATTERNS[rule.rule];
    if (!pattern) continue;
    const matches = [...text.matchAll(new RegExp(pattern.re.source, "g"))];
    matches.slice(Math.max(0, rule.limit)).forEach((m) => {
      violations.push({
        type: "punctuation",
        rule: `${pattern.label} (max ${rule.limit})`,
        severity: rule.severity,
        match: m[0],
        index: m.index ?? 0,
        suggestion: pattern.suggestion,
        ...(rule.owner === "operator" ? { owner: rule.owner } : {}),
        ...(rule.origin ? { origin: rule.origin } : {}),
      });
    });
  }

  const paragraphs = splitParagraphs(text);
  const spec = rules.specificity;
  if (spec?.enabled && spec.every_n_paragraphs > 0) {
    for (let i = 0; i < paragraphs.length; i += spec.every_n_paragraphs) {
      const window = paragraphs.slice(i, i + spec.every_n_paragraphs);
      if (!window.some((p) => hasSpecificDetail(p.text))) {
        violations.push({
          type: "specificity",
          rule: `a number, name or concrete detail every ${spec.every_n_paragraphs} paragraph(s)`,
          severity: spec.severity,
          match: window[0].text.slice(0, 80),
          index: window[0].index,
          suggestion: "Add a number, a named customer or product, or a concrete example.",
        });
      }
    }
  }

  for (const rule of rules.structure_rules ?? []) {
    if (!appliesToPlatform(rule.platforms, platform)) continue;
    const guidance = rule.guidance ?? undefined;
    if (rule.pattern === "rhetorical_question_open") {
      const firstSentence = text.trim().split(/(?<=[.!?])\s+/)[0] ?? "";
      if (firstSentence.trim().endsWith("?")) {
        warnings.push({ pattern: rule.pattern, detail: `Opens with a question: "${firstSentence.trim()}"`, guidance });
      }
    } else if (rule.pattern === "three_item_list_reflex") {
      const lists = text.match(/\b[\w'-]+(?: [\w'-]+){0,3}, [\w'-]+(?: [\w'-]+){0,3},? and [\w'-]+/gi) ?? [];
      if (lists.length >= 2) {
        warnings.push({ pattern: rule.pattern, detail: `${lists.length} lists of exactly three items`, guidance });
      }
    } else if (rule.pattern === "uniform_paragraphs") {
      const counts = paragraphs.map((p) => wordCount(p.text));
      if (counts.length >= 4) {
        const mean = counts.reduce((a, b) => a + b, 0) / counts.length;
        if (mean > 0 && counts.every((c) => Math.abs(c - mean) <= mean * 0.15)) {
          warnings.push({ pattern: rule.pattern, detail: `${counts.length} paragraphs within 15% of ${Math.round(mean)} words`, guidance });
        }
      }
    }
  }

  violations.sort((a, b) => a.index - b.index);
  return {
    passed: !violations.some((v) => v.severity === "hard"),
    violations,
    warnings,
    quoted_mentions: quoted,
    not_checked: (rules.unchecked ?? []).filter((r) => appliesToPlatform(r.platforms, platform)),
  };
}
