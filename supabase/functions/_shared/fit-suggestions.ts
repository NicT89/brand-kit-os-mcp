export interface FitSuggestion {
  id: string;
  score: number | null;
  explanation: string;
}
const factorLabels = { company_size: 'Company size', revenue_range: 'Revenue', business_model: 'Business model', geography: 'Geography' };
const defaultWeights = { company_size: 30, revenue_range: 25, business_model: 25, geography: 20 };
type Factor = keyof typeof defaultWeights;
const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
/** Present persisted judgments only; never runs inference or uses the overall best match. */
export function rankFitSuggestions(ids: string[], fitFactors: unknown, rawWeights?: unknown): FitSuggestion[] {
  const pairs = record(record(fitFactors).pairs);
  const supplied = record(rawWeights);
  const keys = Object.keys(defaultWeights) as Factor[];
  const validWeights = keys.every(k => typeof supplied[k] === 'number' && Number.isFinite(supplied[k]) && Number(supplied[k]) >= 0);
  const values = validWeights ? keys.map(k => Number(supplied[k])) : keys.map(k => defaultWeights[k]);
  const totalWeight = values.reduce((a,b) => a+b,0);
  const weights = totalWeight > 0 ? values.map(v => v * 100 / totalWeight) : keys.map(k => defaultWeights[k]);
  return ids.map(id => {
    const pair = record(pairs[id]);
    const factors = record(pair.factors);
    const valid = typeof pair.exclusion === 'number' && Number.isFinite(pair.exclusion) && pair.exclusion >= 0 && pair.exclusion <= 1 && keys.every(k => factors[k] === null || (typeof factors[k] === 'number' && Number.isFinite(factors[k]) && Number(factors[k]) >= 0 && Number(factors[k]) <= 1));
    if (!valid) return { id, score: null, explanation: 'No valid Jev judgment is available for this pair.' };
    const excluded = Number(pair.exclusion) >= 0.5;
    const points = keys.map((k,i) => weights[i] * Number(factors[k] ?? 0));
    const score = excluded ? 0 : Math.round(points.reduce((a,b) => a+b,0));
    const explanation = [excluded ? 'Matches an ICP exclusion: fit is 0%.' : 'Jev match against this specific profile.', ...keys.map((k,i) => `${factorLabels[k]}: ${factors[k] === null ? 'not enough information' : `${Math.round(points[i])}/${Math.round(weights[i])} points`}`)].join('\n');
    return { id, score, explanation };
  }).sort((a,b) => (b.score ?? -1) - (a.score ?? -1));
}
