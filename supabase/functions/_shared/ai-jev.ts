/**
 * Jev (TypeSafe System One) typed-decision client via the Lovable AI Gateway.
 *
 * Used for closed-vocabulary misses, document section routing and customer
 * attribute classification. It never throws: any timeout, HTTP error or
 * malformed answer returns an empty result so callers fall back to their
 * pre-Jev behaviour.
 *
 * Deliberately free of Deno globals except through the injected `env`/`fetchImpl`
 * so the resolution rules stay unit-testable.
 */

export const JEV_GATEWAY_URL = "https://ai.gateway.lovable.dev/v1/systemone";
export const JEV_MODEL = "typesafe/jev-latest";
export const JEV_TIMEOUT_MS = 4000;
/** Below this, a model-resolved value is dropped (fail closed). */
export const JEV_CONFIDENCE_FLOOR = 0.85;
/** Sentinel option so Jev can say "none of these fit" instead of forcing a pick. */
export const JEV_NO_MATCH = "none_of_these";

export interface JevVocabularyItem {
  /** Caller-chosen id, returned unchanged in the result map. */
  id: string;
  label: string;
  value: string;
  options: readonly string[];
}

export interface JevDecision {
  choice: string;
  confidence: number;
}

/** Resolve several vocabulary misses in one call. Missing ids mean "no answer". */
export type JevVocabularyClassifier = (
  items: JevVocabularyItem[],
) => Promise<Record<string, JevDecision>>;

export interface JevAnswer {
  choice?: unknown;
  confidence?: unknown;
  noul?: unknown;
  score?: unknown;
}

export interface JevQuestion {
  type: "choice" | "noul" | "score";
  instructions: string;
  criteria?: Record<string, string> | string[];
}

export interface JevDeps {
  apiKey: string | undefined;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/** Raw Jev call. Returns the answers map, or {} on any failure. */
export async function callJev(
  deps: JevDeps,
  state: unknown,
  questions: Record<string, JevQuestion>,
): Promise<Record<string, JevAnswer>> {
  if (!deps.apiKey || Object.keys(questions).length === 0) return {};
  const doFetch = deps.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deps.timeoutMs ?? JEV_TIMEOUT_MS);
  try {
    const res = await doFetch(JEV_GATEWAY_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${deps.apiKey}`,
        "Content-Type": "application/json",
        "X-Lovable-AIG-SDK": "fetch",
      },
      body: JSON.stringify({ model: JEV_MODEL, state, questions }),
      signal: controller.signal,
    });
    if (!res.ok) return {};
    const body = (await res.json()) as { answers?: Record<string, JevAnswer> };
    return body.answers && typeof body.answers === "object" ? body.answers : {};
  } catch {
    return {};
  } finally {
    clearTimeout(timer);
  }
}

/** Reads LOVABLE_API_KEY from the Deno env when present. */
export function jevApiKeyFromEnv(): string | undefined {
  // deno-lint-ignore no-explicit-any
  const deno = (globalThis as any).Deno;
  return deno?.env?.get?.("LOVABLE_API_KEY");
}

export function createJevVocabularyClassifier(deps: JevDeps): JevVocabularyClassifier {
  return async (items) => {
    if (items.length === 0) return {};
    const questions: Record<string, JevQuestion> = {};
    for (const item of items) {
      const criteria: Record<string, string> = {};
      for (const option of item.options) criteria[option] = option;
      criteria[JEV_NO_MATCH] = "The value does not clearly correspond to any listed option";
      questions[item.id] = {
        type: "choice",
        instructions:
          `A company profile's ${item.label} was written as \`values.${item.id}\`. ` +
          `Which listed ${item.label} option does it mean? Pick ${JEV_NO_MATCH} if it is vague, ` +
          `spans several options, or is about something else.`,
        criteria,
      };
    }
    const state = { values: Object.fromEntries(items.map((i) => [i.id, i.value])) };
    const answers = await callJev(deps, state, questions);
    const out: Record<string, JevDecision> = {};
    for (const item of items) {
      const a = answers[item.id];
      if (typeof a?.choice !== "string" || typeof a?.confidence !== "number") continue;
      if (a.choice === JEV_NO_MATCH || !item.options.includes(a.choice)) continue;
      out[item.id] = { choice: a.choice, confidence: a.confidence };
    }
    return out;
  };
}
