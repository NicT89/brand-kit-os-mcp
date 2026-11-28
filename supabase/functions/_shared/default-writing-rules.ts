/**
 * The built-in baseline: a short, curated list of common AI giveaways plus
 * "no em dashes", applied to every kit of every account unless a kit switches
 * a rule off (Nic's decision 2026-11-04, "On by default, opt out";
 * tasks/xurrent-feedback-decisions.md, "House rules (round 3)").
 *
 * Keep it small. Every entry here lands on every customer's drafts, write
 * lint and generator prompts, so it holds only words and phrases that read as
 * machine-written in almost any brand's copy. A brand's own vocabulary bans
 * ("cheap", "all-in-one") belong in that kit's Negative Directory, and an
 * agency's wider house style belongs in its house rules kit.
 *
 * Banned terms match their common forms (anti-slop-check.ts inflects the last
 * word), so "seamless" also catches "seamlessly" and "leverage" catches
 * "leveraging". Each entry's key is the same key a kit's own copy of that rule
 * gets (house-rules.ts `termKey`, `punctuationKey`), so switching one off for
 * a kit switches off every house copy of it too.
 *
 * Changing this list changes every account's checks: say so in the PR and in
 * the MCP CHANGELOG. Pure: no Deno globals, no Supabase client.
 */
import type { AntiSlopRules, BannedTermRule, PunctuationRule } from "./anti-slop-check.ts";

/** Bump when an entry is added, removed or reworded. */
export const BASELINE_VERSION = "2026-11-05";

export interface BaselineTerm {
  term: string;
  /** Why it is on the list, shown next to the switch in the app. */
  reason: string;
}

export const BASELINE_TERMS: readonly BaselineTerm[] = [
  { term: "delve", reason: "The best-known sign of model-written text." },
  { term: "seamless", reason: "Promises effortless results without saying what happens." },
  { term: "leverage", reason: "Corporate filler for \"use\"." },
  { term: "game-changer", reason: "A cliche that says nothing specific." },
  { term: "game-changing", reason: "A cliche that says nothing specific." },
  { term: "in today's fast-paced world", reason: "A stock opening that delays the point." },
  { term: "tapestry", reason: "A metaphor models reach for; people rarely do." },
  { term: "testament to", reason: "Model praise phrasing." },
  { term: "let that sink in", reason: "Social-post filler that signals generated text." },
  { term: "read that again", reason: "Social-post filler that signals generated text." },
];

export interface BaselinePunctuation {
  rule: PunctuationRule["rule"];
  limit: number;
  label: string;
  reason: string;
}

export const BASELINE_PUNCTUATION: readonly BaselinePunctuation[] = [
  { rule: "em_dash", limit: 0, label: "No em dashes", reason: "The punctuation readers most often link to AI writing." },
];

/** The baseline as a rule set, tagged so check results can say where each rule came from. */
export function baselineRules(): AntiSlopRules {
  const banned: BannedTermRule[] = BASELINE_TERMS.map((t) => ({
    term: t.term,
    replacement: null,
    severity: "hard",
    platforms: null,
    owner: "operator",
    origin: "baseline",
  }));
  const punctuation: PunctuationRule[] = BASELINE_PUNCTUATION.map((p) => ({
    rule: p.rule,
    limit: p.limit,
    severity: "hard",
    platforms: null,
    owner: "operator",
    origin: "baseline",
  }));
  return { banned_terms: banned, punctuation_rules: punctuation };
}
