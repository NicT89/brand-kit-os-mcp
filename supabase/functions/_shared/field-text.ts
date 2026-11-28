/**
 * Shared free-text clamping for schema modules.
 *
 * Company profiles and audience personas both render long text in fixed-height
 * cards, so both cap their free-text columns. The rule lives here once rather
 * than in each schema module: a second copy is how the two drift apart, and a
 * field whose cap silently stops matching its sibling is exactly the class of
 * bug the field registry exists to prevent.
 */

/** Trim to `limit`, preferring the last sentence end, then the last word. */
export function clampText(value: string, limit: number): string {
  const trimmed = value.trim().replace(/\s+/g, " ");
  if (trimmed.length <= limit) return trimmed;
  const window = trimmed.slice(0, limit);
  const sentenceEnd = Math.max(window.lastIndexOf(". "), window.lastIndexOf("! "), window.lastIndexOf("? "));
  if (sentenceEnd >= Math.floor(limit * 0.5)) return window.slice(0, sentenceEnd + 1).trim();
  const wordEnd = window.lastIndexOf(" ");
  return `${(wordEnd > 0 ? window.slice(0, wordEnd) : window).trim()}…`;
}

/** Apply a `{ field: maxLength }` table to a payload, in place on a copy. */
export function clampTextFields<T extends Record<string, unknown>>(
  payload: T,
  limits: Readonly<Record<string, number>>,
): T {
  const next = { ...payload } as Record<string, unknown>;
  for (const [key, limit] of Object.entries(limits)) {
    if (typeof next[key] === "string") next[key] = clampText(next[key] as string, limit);
  }
  return next as T;
}
