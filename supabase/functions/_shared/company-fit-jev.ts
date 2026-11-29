/**
 * Jev factor judgments for fit scoring.
 *
 * Jev reads both cards (customer and ICP) and returns, per factor, a typed
 * Score on three levels (no match, partial, full) plus a Noul saying whether
 * the cards hold enough information to judge that factor at all. A separate
 * Noul judges anti-ICP exclusion. Code combines the factor scores with the
 * account's weights, so a weight change rescores without new Jev calls.
 *
 * Judgments are cached per (customer, ICP) pair with a hash of the inputs both
 * cards contribute; an unchanged pair is never re-asked.
 *
 * Never throws. A pair Jev could not answer is simply absent from the result,
 * and the caller leaves that row's previous score in place.
 */

import { callJev, type JevDeps, type JevQuestion } from "./ai-jev.ts";
import { geographyCoverage, type FitScorable } from "./company-fit-score.ts";

export const FIT_FACTORS = ["company_size", "revenue_range", "business_model", "geography"] as const;
export type FitFactor = (typeof FIT_FACTORS)[number];

/** Below this "enough information" probability, a factor is treated as missing. */
export const FIT_INFO_FLOOR = 0.5;

export interface FactorJudgment {
  /** 0..1 per factor; null when the cards lack the information to judge it. */
  factors: Record<FitFactor, number | null>;
  /** Jev's probability that the customer falls under an anti-ICP exclusion. */
  exclusion: number;
  /** Lowest per-factor confidence Jev reported, for display. */
  confidence: number;
}

export interface CachedJudgment extends FactorJudgment {
  hash: string;
}

const FACTOR_LABEL: Record<FitFactor, string> = {
  company_size: "company size (headcount or size bracket)",
  revenue_range: "annual revenue range",
  business_model: "business model",
  geography:
    "geography / markets served (an ICP listing Global or Worldwide accepts any known location; " +
    "a subregion such as DACH, Benelux, Nordics or EU covers only its own countries, like a country; " +
    "when the customer's geography is empty, use its hq_country / hq_state)",
};

function cardState(p: FitScorable) {
  return {
    name: p.name ?? null,
    category: p.category ?? null,
    sub_category: p.sub_category ?? null,
    company_size: p.company_size ?? [],
    employee_min: p.employee_min ?? null,
    employee_max: p.employee_max ?? null,
    revenue_range: p.revenue_range ?? null,
    business_model: p.business_model ?? [],
    geography: p.geography ?? [],
    // HQ is the geography fallback ([6.2]), so it is a scored field and must be
    // in the hash. Added only when set, so a card with no HQ keeps the hash it
    // had before v4 and its cached judgment stays valid (no new model call).
    ...(p.hq_country ? { hq_country: p.hq_country } : {}),
    ...(p.hq_state ? { hq_state: p.hq_state } : {}),
    anti_icp_exclusions: p.anti_icp?.exclusions ?? [],
  };
}

/**
 * Decision [6.2]: geography resolves countries and states to regions, and an
 * ICP listing "Global" accepts any known customer geography. That rule is
 * deterministic, so it is a FLOOR under Jev's geography judgment rather than a
 * second opinion: when the rule finds a match, the factor is at least that
 * share; when it finds none, Jev's judgment stands (it can still credit wording
 * the region table does not know, such as "DACH region"). Idempotent, so it is
 * safe to apply to cached judgments as well as fresh ones.
 */
export function withGeographyFloor<J extends FactorJudgment>(customer: FitScorable, icp: FitScorable, j: J): J {
  const floor = geographyCoverage(customer, icp);
  const current = j.factors.geography;
  if (floor <= 0 || (current !== null && current >= floor)) return j;
  return { ...j, factors: { ...j.factors, geography: floor } };
}

/** Stable hash input for one pair. Any change to either card's scored fields changes it. */
export function pairHash(customer: FitScorable, icp: FitScorable): string {
  return JSON.stringify([cardState(customer), cardState(icp)]);
}

function pairQuestions(i: number): Record<string, JevQuestion> {
  const q: Record<string, JevQuestion> = {};
  for (const f of FIT_FACTORS) {
    q[`p${i}_${f}_info`] = {
      type: "noul",
      instructions:
        `Do \`pairs[${i}].customer\` and \`pairs[${i}].icp\` BOTH contain enough information about ` +
        `${FACTOR_LABEL[f]} to judge whether the customer matches the ICP on it?`,
    };
    q[`p${i}_${f}`] = {
      type: "score",
      instructions:
        `How well does the customer \`pairs[${i}].customer\` match the ideal customer profile ` +
        `\`pairs[${i}].icp\` on ${FACTOR_LABEL[f]}? Treat equivalent wording as a match ` +
        `(for example "Enterprise" and "1000+ employees").`,
      criteria: [
        "The customer clearly falls outside what the ICP describes for this factor",
        "The customer partly matches, overlaps, or is adjacent to what the ICP describes",
        "The customer clearly falls within what the ICP describes for this factor",
      ],
    };
  }
  q[`p${i}_exclusion`] = {
    type: "noul",
    instructions:
      `Does the customer \`pairs[${i}].customer\` fall under any of the ICP's exclusions in ` +
      `\`pairs[${i}].icp.anti_icp_exclusions\`? Answer no when there are no exclusions.`,
  };
  return q;
}

/**
 * Judge each customer/ICP pair. Pairs whose hash matches `cache` are reused.
 * Returns a map keyed by `${customerId}:${icpId}`.
 */
export async function judgeFitPairs(
  deps: JevDeps,
  pairs: Array<{ customer: FitScorable & { id: string }; icp: FitScorable & { id: string } }>,
  cache: Map<string, CachedJudgment>,
): Promise<Map<string, CachedJudgment>> {
  const out = new Map<string, CachedJudgment>();
  const todo: typeof pairs = [];
  for (const p of pairs) {
    const key = `${p.customer.id}:${p.icp.id}`;
    const hash = pairHash(p.customer, p.icp);
    const hit = cache.get(key);
    if (hit && hit.hash === hash) out.set(key, withGeographyFloor(p.customer, p.icp, hit));
    else todo.push(p);
  }

  // Batches of 4 pairs (36 questions) keep each request small and independent.
  for (let start = 0; start < todo.length; start += 4) {
    const batch = todo.slice(start, start + 4);
    const questions: Record<string, JevQuestion> = {};
    batch.forEach((_, i) => Object.assign(questions, pairQuestions(i)));
    const state = { pairs: batch.map((p) => ({ customer: cardState(p.customer), icp: cardState(p.icp) })) };
    const answers = await callJev({ ...deps, timeoutMs: deps.timeoutMs ?? 12000 }, state, questions);

    batch.forEach((p, i) => {
      const factors = {} as Record<FitFactor, number | null>;
      let confidence = 1;
      for (const f of FIT_FACTORS) {
        const info = answers[`p${i}_${f}_info`]?.noul;
        const score = answers[`p${i}_${f}`]?.score;
        const conf = answers[`p${i}_${f}`]?.confidence;
        if (typeof info !== "number" || typeof score !== "number") return; // incomplete: no judgment
        factors[f] = info < FIT_INFO_FLOOR ? null : Math.max(0, Math.min(1, score / 2));
        if (typeof conf === "number") confidence = Math.min(confidence, conf);
      }
      const exclusion = answers[`p${i}_exclusion`]?.noul;
      if (typeof exclusion !== "number") return;
      out.set(`${p.customer.id}:${p.icp.id}`, withGeographyFloor(p.customer, p.icp, {
        hash: pairHash(p.customer, p.icp),
        factors,
        exclusion,
        confidence,
      }));
    });
  }
  return out;
}
