/**
 * Write-time governance lint (Xurrent decision B6): warn, never block.
 *
 * Checks the text an AI writer is about to save into a kit's authored fields
 * (descriptions, positioning, persona and ICP prose) against that kit's rules
 * (its own plus the house and baseline rules it has not switched off), so a banned term or a forbidden em dash is reported at the moment it
 * is written instead of surfacing later in a draft. Blocking stays in content
 * generation (`check_draft`): blocking every write would reject legitimate
 * client copy.
 *
 * What is never linted: anything verbatim or scraped (quotes, testimonials,
 * excerpts, transcripts, meta descriptions, `raw_*`, source text), names and
 * identifiers (a company called "Seamless Inc" is a fact, not a style choice),
 * and machine fields (urls, ids, statuses, reports). See `isNeverLintField`.
 *
 * Only word, phrase and punctuation rules with no platform scope are used. A
 * field is not a post, so a Reddit-only fingerprint word ("robust") or a
 * paragraph-level structure rule says nothing about it.
 *
 * Pure: no Deno globals, no Supabase client (see `.claude/rules/ci.md`).
 */
import { checkDraft, type AntiSlopRules, type RuleOrigin, type Severity, type ViolationType } from "./anti-slop-check.ts";

export interface LintWarning {
  /** Dotted path of the field, e.g. `pain_points[2]` or `core.positioning`. */
  field: string;
  rule: string;
  type: ViolationType;
  severity: Severity;
  /** The offending text and where it sits in that field's value. */
  span: { start: number; end: number; text: string };
  suggestion?: string;
  /** Present when a house or baseline rule raised it rather than the kit's own. */
  origin?: RuleOrigin;
}

/** Most warnings one write reports; the count says when more were found. */
export const MAX_LINT_WARNINGS = 50;

const NEVER_LINT_EXACT = new Set([
  "id", "name", "email", "domain", "status", "kind", "type", "origin", "severity", "source",
  "profile_kind", "review_state", "approval_source", "category", "geography", "platform", "platforms",
  "tags", "industry", "industries", "company_size", "revenue_range", "business_model", "locked",
]);

const NEVER_LINT_PATTERN =
  /(^raw_|_id$|_ids$|url|_name$|quote|testimonial|verbatim|excerpt|transcript|scrape|(^|_)sources?(_|$)|meta_|speaker|evidence|citation|vocabulary_report|enrichment_|provenance|fingerprint|^hq_|_at$|_date$|verification)/i;

/** True for a field whose text must never be linted (verbatim, scraped, a name, or machine data). */
export function isNeverLintField(key: string): boolean {
  const k = key.trim().toLowerCase();
  return NEVER_LINT_EXACT.has(k) || NEVER_LINT_PATTERN.test(k);
}

/** The subset of a kit's rules that can judge a single field. */
export function fieldLintRules(rules: AntiSlopRules): AntiSlopRules {
  const unscoped = <T extends { platforms?: string[] | null }>(list: T[] | undefined): T[] =>
    (list ?? []).filter((r) => !r.platforms || r.platforms.length === 0);
  return {
    banned_terms: unscoped(rules.banned_terms),
    ai_tell_phrases: unscoped(rules.ai_tell_phrases),
    punctuation_rules: unscoped(rules.punctuation_rules),
    structure_rules: [],
    specificity: null,
    unchecked: [],
  };
}

function lintText(field: string, text: string, rules: AntiSlopRules): LintWarning[] {
  if (text.trim().length < 2) return [];
  return checkDraft(text, rules).violations.map((v) => ({
    field,
    rule: v.rule,
    type: v.type,
    severity: v.severity,
    span: { start: v.index, end: v.index + v.match.length, text: v.match },
    ...(v.suggestion ? { suggestion: v.suggestion } : {}),
    ...(v.origin ? { origin: v.origin } : {}),
  }));
}

/**
 * Lints every authored string in `fields` (nested objects and arrays included)
 * against `rules`. Pass the kit's resolved rules (its own, house and
 * baseline: kit-writing-rules.ts `loadLintRules`), already loaded.
 * Returns at most MAX_LINT_WARNINGS warnings, in field order.
 */
export function lintAuthoredFields(
  fields: Record<string, unknown> | null | undefined,
  rules: AntiSlopRules,
  opts: { prefix?: string; max?: number } = {},
): LintWarning[] {
  const usable = fieldLintRules(rules);
  if (!fields || (usable.banned_terms!.length + usable.ai_tell_phrases!.length + usable.punctuation_rules!.length) === 0) return [];
  const max = opts.max ?? MAX_LINT_WARNINGS;
  const out: LintWarning[] = [];
  const walk = (value: unknown, path: string, depth: number) => {
    if (out.length >= max || depth > 6) return;
    if (typeof value === "string") {
      out.push(...lintText(path, value, usable));
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((v, i) => walk(v, `${path}[${i}]`, depth + 1));
      return;
    }
    if (value && typeof value === "object") {
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (isNeverLintField(k)) continue;
        walk(v, path ? `${path}.${k}` : k, depth + 1);
      }
    }
  };
  for (const [k, v] of Object.entries(fields)) {
    if (isNeverLintField(k)) continue;
    walk(v, opts.prefix ? `${opts.prefix}.${k}` : k, 0);
  }
  return out.slice(0, max);
}

/** A short count for logs and run output: how many, how many hard, which fields. */
export function summarizeLintWarnings(warnings: readonly LintWarning[]) {
  return {
    count: warnings.length,
    hard: warnings.filter((w) => w.severity === "hard").length,
    fields: [...new Set(warnings.map((w) => w.field))],
  };
}

const PUNCTUATION_INSTRUCTION: Record<string, (limit: number) => string> = {
  em_dash: (n) => (n === 0 ? "Never use em dashes." : `At most ${n} em dash(es).`),
  en_dash: (n) => (n === 0 ? "Never use a spaced en dash." : `At most ${n} spaced en dash(es).`),
  exclamation: (n) => (n === 0 ? "No exclamation marks." : `At most ${n} exclamation mark(s).`),
  semicolon: (n) => (n === 0 ? "No semicolons." : `At most ${n} semicolon(s).`),
  ellipsis: (n) => (n === 0 ? "No ellipses." : `At most ${n} ellipses.`),
};

/**
 * The kit's banned terms and hard punctuation limits (its own, house and
 * baseline) as a prompt block, so a
 * generator is told the rules the lint will check ("put the lint inside
 * generation prompts too"). Empty string when the kit has none.
 */
export function writingRulesPromptBlock(rules: AntiSlopRules, opts: { maxTerms?: number } = {}): string {
  const usable = fieldLintRules(rules);
  const terms = [...(usable.banned_terms ?? []).map((t) => t.term), ...(usable.ai_tell_phrases ?? []).map((p) => p.phrase)]
    .slice(0, opts.maxTerms ?? 60);
  const marks = (usable.punctuation_rules ?? []).filter((p) => p.severity === "hard").map((p) => PUNCTUATION_INSTRUCTION[p.rule]?.(p.limit)).filter(Boolean);
  if (terms.length === 0 && marks.length === 0) return "";
  const lines = ["WRITING RULES (the brand's governance and house rules; follow them in every field you write):"];
  if (terms.length) lines.push(`- Never use these words or phrases, or their forms: ${terms.map((t) => `"${t}"`).join(", ")}.`);
  for (const m of marks) lines.push(`- ${m}`);
  return lines.join("\n");
}
