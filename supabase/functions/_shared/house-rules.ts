/**
 * House rules and the built-in baseline: which writing rules a kit is held
 * to beyond its own (Nic's decision 2026-11-04, "On by default, opt out";
 * tasks/xurrent-feedback-decisions.md, "House rules (round 3)").
 *
 *   - Baseline: a short AI-giveaway list plus "no em dashes"
 *     (default-writing-rules.ts), for every kit of every account.
 *   - House rules: one set per account, the rules marked `owner: 'operator'`
 *     on the account's house rules kit (`profiles.operator_brand_kit_id`).
 *     They apply to every kit the account owns or works on.
 *   - The kit's own rules. On the house rules kit itself, only its rules not
 *     marked as house rules count as "its own"; they never reach other kits.
 *
 * Every AI-written output uses the merge: write lint, check_draft, draft
 * generation and the generator prompt block. A kit can switch off a single
 * house or baseline rule with a reason (`brand_kit_rule_overrides`); that
 * drops every house and baseline copy of the rule, never the kit's own copy.
 *
 * Rule keys are stable and source-independent, so the baseline's "no em
 * dashes", a house kit's "Never use EM dashes" and a client's "No em dashes"
 * all share `punctuation:em_dash`:
 *   term:<normalised text>   banned terms and AI-tell phrases
 *   punctuation:<kind>       em_dash, en_dash, exclamation, semicolon, ellipsis
 *   structure:<pattern>      structure rules
 *   specificity              the specificity rule
 *   rule:<normalised text>   a prose rule no check can test
 *
 * Pure: no Deno globals, no Supabase client.
 */
import type { AntiSlopRules, RuleOrigin, Severity } from "./anti-slop-check.ts";
import { combineRuleSets, filterRulesByOwner } from "./anti-slop-rules.ts";
import { baselineRules } from "./default-writing-rules.ts";

export const MAX_RULE_KEY_LENGTH = 200;

/** Lowercase, typographic quotes made straight, whitespace collapsed, trailing punctuation dropped. */
export function normaliseRuleText(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[\s.,;:!?]+$/, "")
    .slice(0, MAX_RULE_KEY_LENGTH - 5);
}

export const termKey = (term: string): string => `term:${normaliseRuleText(term)}`;
export const punctuationKey = (kind: string): string => `punctuation:${kind}`;
export const structureKey = (pattern: string): string => `structure:${pattern}`;
export const SPECIFICITY_KEY = "specificity";
export const proseRuleKey = (text: string): string => `rule:${normaliseRuleText(text)}`;

/** True for a key this module can produce. The table's CHECK constraint mirrors it. */
export function isRuleKey(key: unknown): key is string {
  return typeof key === "string" && key.length <= MAX_RULE_KEY_LENGTH &&
    (key === SPECIFICITY_KEY || /^(term|punctuation|structure|rule):\S.*$/.test(key));
}

export type ListedOrigin = RuleOrigin | "kit";

export interface ListedRule {
  key: string;
  kind: "banned_term" | "ai_tell_phrase" | "punctuation" | "structure" | "specificity" | "not_checked";
  /** What a person reads: the term, "No em dashes", the prose rule. */
  label: string;
  origin: ListedOrigin;
  severity: Severity;
  /** Only when the rule is scoped to some platforms. */
  platforms?: string[];
}

const PUNCTUATION_LABEL: Record<string, (limit: number) => string> = {
  em_dash: (n) => (n === 0 ? "No em dashes" : `At most ${n} em dash(es)`),
  en_dash: (n) => (n === 0 ? "No spaced en dashes" : `At most ${n} spaced en dash(es)`),
  exclamation: (n) => (n === 0 ? "No exclamation marks" : `At most ${n} exclamation mark(s)`),
  semicolon: (n) => (n === 0 ? "No semicolons" : `At most ${n} semicolon(s)`),
  ellipsis: (n) => (n === 0 ? "No ellipses" : `At most ${n} ellipses`),
};

/** One entry per key, in rule-kind order. A term defined at two scopes is listed once, unscoped first. */
export function listRules(rules: AntiSlopRules): ListedRule[] {
  const out = new Map<string, ListedRule>();
  const add = (r: ListedRule) => {
    const prev = out.get(r.key);
    if (!prev) out.set(r.key, r);
    else if (prev.platforms && !r.platforms) out.set(r.key, r);
  };
  const scope = (p: string[] | null | undefined) => (p && p.length ? { platforms: p } : {});
  const origin = (o: RuleOrigin | undefined): ListedOrigin => o ?? "kit";
  for (const t of rules.banned_terms ?? []) add({ key: termKey(t.term), kind: "banned_term", label: t.term, origin: origin(t.origin), severity: t.severity, ...scope(t.platforms) });
  for (const p of rules.ai_tell_phrases ?? []) add({ key: termKey(p.phrase), kind: "ai_tell_phrase", label: p.phrase, origin: origin(p.origin), severity: p.severity, ...scope(p.platforms) });
  for (const p of rules.punctuation_rules ?? []) {
    add({ key: punctuationKey(p.rule), kind: "punctuation", label: PUNCTUATION_LABEL[p.rule]?.(p.limit) ?? p.rule, origin: origin(p.origin), severity: p.severity, ...scope(p.platforms) });
  }
  for (const s of rules.structure_rules ?? []) add({ key: structureKey(s.pattern), kind: "structure", label: s.guidance || s.pattern, origin: origin(s.origin), severity: "soft", ...scope(s.platforms) });
  if (rules.specificity) {
    add({ key: SPECIFICITY_KEY, kind: "specificity", label: `A number, name or concrete detail every ${rules.specificity.every_n_paragraphs} paragraph(s)`, origin: origin(rules.specificity.origin), severity: rules.specificity.severity });
  }
  for (const u of rules.unchecked ?? []) add({ key: proseRuleKey(u.rule), kind: "not_checked", label: u.rule, origin: origin(u.origin), severity: u.severity, ...scope(u.platforms) });
  return [...out.values()];
}

/** Every rule tagged with where it came from; house and baseline rules also read as the operator's. */
export function withOrigin(rules: AntiSlopRules, origin: RuleOrigin): AntiSlopRules {
  const tag = <T extends object>(list: T[] | undefined): T[] => (list ?? []).map((r) => ({ ...r, owner: "operator" as const, origin }));
  return {
    banned_terms: tag(rules.banned_terms),
    ai_tell_phrases: tag(rules.ai_tell_phrases),
    punctuation_rules: tag(rules.punctuation_rules),
    structure_rules: tag(rules.structure_rules),
    specificity: rules.specificity ? { ...rules.specificity, owner: "operator", origin } : null,
    unchecked: tag(rules.unchecked),
  };
}

/** The rules whose key is not in `keys`. */
export function dropKeys(rules: AntiSlopRules, keys: ReadonlySet<string>): AntiSlopRules {
  if (keys.size === 0) return rules;
  return {
    banned_terms: (rules.banned_terms ?? []).filter((t) => !keys.has(termKey(t.term))),
    ai_tell_phrases: (rules.ai_tell_phrases ?? []).filter((p) => !keys.has(termKey(p.phrase))),
    punctuation_rules: (rules.punctuation_rules ?? []).filter((p) => !keys.has(punctuationKey(p.rule))),
    structure_rules: (rules.structure_rules ?? []).filter((s) => !keys.has(structureKey(s.pattern))),
    specificity: rules.specificity && !keys.has(SPECIFICITY_KEY) ? rules.specificity : null,
    unchecked: (rules.unchecked ?? []).filter((u) => !keys.has(proseRuleKey(u.rule))),
  };
}

/** One row of `brand_kit_rule_overrides`. */
export interface RuleOverride {
  rule_key: string;
  disabled: boolean;
  reason: string | null;
  set_by?: string | null;
  set_at?: string | null;
}

export interface SwitchedOffRule extends ListedRule {
  reason: string | null;
  set_at: string | null;
}

export interface HouseRulePlan {
  /** False only when the caller passed apply_operator_rules: false. */
  applied: boolean;
  /** The account's house rules kit, or null when the account has none. */
  house_kit_id: string | null;
  /** True when the kit being checked is that house rules kit. */
  target_is_house_kit: boolean;
  reason: string;
}

/**
 * Which extra rules apply. House and baseline rules are on by default for
 * every kit; `requested: false` (apply_operator_rules) turns both off for one
 * call, leaving the kit's own rules.
 */
export function planHouseRules(input: { targetKitId: string; houseKitId: string | null | undefined; requested?: boolean | null }): HouseRulePlan {
  const houseKitId = input.houseKitId || null;
  const targetIsHouse = Boolean(houseKitId) && houseKitId === input.targetKitId;
  if (input.requested === false) {
    return { applied: false, house_kit_id: houseKitId, target_is_house_kit: targetIsHouse, reason: "apply_operator_rules is false: this kit's own rules only, without house or baseline rules." };
  }
  return {
    applied: true,
    house_kit_id: houseKitId,
    target_is_house_kit: targetIsHouse,
    reason: targetIsHouse
      ? "This is your house rules kit: its own rules plus the baseline. Its house rules apply to every kit you own or work on."
      : houseKitId
        ? "This kit's own rules plus the baseline and your house rules, minus any this kit switched off."
        : "This kit's own rules plus the baseline, minus any this kit switched off. Choose a house rules kit in Settings to add your own.",
  };
}

export interface ResolvedWritingRules {
  /** Everything that applies: the kit's own rules plus `extra`. */
  rules: AntiSlopRules;
  /** The house and baseline rules that applied, on their own. */
  extra: AntiSlopRules;
  plan: HouseRulePlan;
  /** House and baseline rules that applied, after this kit's switches. */
  applied: ListedRule[];
  /** House and baseline rules this kit switched off, with its reason. */
  switched_off: SwitchedOffRule[];
}

/**
 * Merge baseline + house + the kit's own rules, then drop the house and
 * baseline rules this kit switched off. A term or mark defined twice is kept
 * once at the stricter reading (combineRuleSets).
 *
 * `kitRules` is every rule the target kit stores, all owners. `houseRules` is
 * the house rules kit's own rules, all owners (ignored when the target is that
 * kit, whose rules are already `kitRules`).
 */
export function resolveWritingRules(input: {
  kitRules: AntiSlopRules;
  houseRules: AntiSlopRules | null;
  plan: HouseRulePlan;
  overrides: readonly RuleOverride[];
}): ResolvedWritingRules {
  const { plan } = input;
  const own = plan.target_is_house_kit ? filterRulesByOwner(input.kitRules, ["brand"]) : input.kitRules;
  if (!plan.applied) return { rules: own, extra: {}, plan, applied: [], switched_off: [] };

  const houseSource = plan.target_is_house_kit ? input.kitRules : plan.house_kit_id ? input.houseRules : null;
  const house = houseSource ? withOrigin(filterRulesByOwner(houseSource, ["operator"]), "house") : {};
  // House first: where the account's own house rule and the baseline say the
  // same thing, the response names the account's rule.
  const extra = combineRuleSets(house, baselineRules());

  const off = new Map<string, RuleOverride>();
  for (const o of input.overrides) if (o.disabled && isRuleKey(o.rule_key)) off.set(o.rule_key, o);
  const extraListed = listRules(extra);
  const active = dropKeys(extra, new Set(off.keys()));
  return {
    rules: combineRuleSets(own, active),
    extra: active,
    plan,
    applied: extraListed.filter((r) => !off.has(r.key)),
    switched_off: extraListed.filter((r) => off.has(r.key)).map((r) => ({ ...r, reason: off.get(r.key)!.reason ?? null, set_at: off.get(r.key)!.set_at ?? null })),
  };
}

/** The compact form a response carries: keys and origins, the switches with their reasons. */
export function houseRulesReport(resolved: ResolvedWritingRules) {
  return {
    applied: resolved.plan.applied,
    house_kit_id: resolved.plan.house_kit_id,
    reason: resolved.plan.reason,
    rules: resolved.applied.map((r) => ({ key: r.key, origin: r.origin })),
    switched_off: resolved.switched_off.map((r) => ({ key: r.key, origin: r.origin, reason: r.reason })),
  };
}

// ------------------------------------------------------------- duplicates

export interface DuplicateCopy {
  key: string;
  /** "negative_directory" item (by id or term) or "writing_constraints" item (by id or rule text). */
  source: "negative_directory" | "writing_constraints";
  id: string | null;
  value: string;
}

type Item = Record<string, unknown>;
const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const unscopedPlatform = (v: unknown) => !text(v) || text(v).toLowerCase() === "all";

/**
 * A kit's own copies of rules the house and baseline rules already cover, so
 * they can be removed without changing what is enforced: the same normalised
 * banned term, or the same punctuation rule, where the covering rule applies
 * to every platform, is at least as strict (limit no higher, severity no
 * softer) and is not switched off for this kit. Platform-scoped kit copies and
 * anything the kit marked as its own house rule are left alone.
 */
export function findDuplicateCopies(
  governance: { negative_directory?: unknown; writing_constraints?: unknown } | null | undefined,
  covering: AntiSlopRules,
  disabledKeys: ReadonlySet<string> = new Set(),
): DuplicateCopy[] {
  const out: DuplicateCopy[] = [];
  const terms = new Set(
    [...(covering.banned_terms ?? []).filter((t) => !t.platforms?.length && t.severity === "hard").map((t) => termKey(t.term)),
      ...(covering.ai_tell_phrases ?? []).filter((p) => !p.platforms?.length && p.severity === "hard").map((p) => termKey(p.phrase))],
  );
  for (const e of Array.isArray(governance?.negative_directory) ? governance!.negative_directory as unknown[] : []) {
    const item = (typeof e === "string" ? { term: e } : e ?? {}) as Item;
    const term = text(item.term);
    if (!term || item.owner === "operator" || !unscopedPlatform(item.platform_context)) continue;
    const key = termKey(term);
    if (terms.has(key) && !disabledKeys.has(key)) out.push({ key, source: "negative_directory", id: text(item.id) || null, value: term });
  }
  const wc = (governance?.writing_constraints ?? {}) as Item;
  const constraints = Array.isArray(wc) ? wc : Array.isArray(wc.constraints) ? wc.constraints as unknown[] : [];
  for (const c of constraints as Item[]) {
    const rule = text(c?.rule);
    if (!rule || c.owner === "operator" || !unscopedPlatform(c.platform)) continue;
    const lower = rule.toLowerCase();
    const max = lower.match(/max(?:imum)?\s*(?:of\s*)?(\d+)/);
    const kind = /em[\s-]?dash/.test(lower) ? "em_dash" : /exclamation/.test(lower) ? "exclamation" : null;
    if (!kind) continue;
    const limit = kind === "em_dash" ? 0 : max ? Number(max[1]) : 0;
    const severity: Severity = c.isHard === true ? "hard" : "soft";
    const key = punctuationKey(kind);
    if (disabledKeys.has(key)) continue;
    const cover = (covering.punctuation_rules ?? []).find((p) =>
      p.rule === kind && !p.platforms?.length && p.limit <= limit && (p.severity === "hard" || severity === "soft")
    );
    if (cover) out.push({ key, source: "writing_constraints", id: text(c.id) || null, value: rule });
  }
  return out;
}
