/**
 * Persona lexicon rules, kept free of Deno globals and the Supabase client.
 *
 * `generate-handlers.ts` reads `Deno.env` and imports the Supabase client, so
 * anything defined there can only be exercised by the Deno contract tests.
 * Splitting the rule out means it is unit-testable with no environment at all
 * — see `.claude/rules/ci.md`, "Keep pure logic out of modules that import the
 * Supabase client."
 */

/**
 * Union governance's banned terms into a persona's `lexicon_syntax.forbidden_terms`.
 *
 * Governance owns the brand's banned vocabulary, but each AI persona's
 * `forbidden_terms` used to be authored independently by the model with no
 * validation between them — so an agent could follow its own persona's list to
 * the letter and still violate governance. The generation prompt now carries
 * the terms, but a prompt is not a guarantee: the model can paraphrase or drop
 * them. Doing the union here makes the invariant hold regardless of what came
 * back.
 *
 * Governance terms come first and are matched case-insensitively, so a persona
 * that already listed a term does not end up with a near-duplicate beside it.
 * Non-string and blank entries are dropped rather than written through.
 */
export function withGovernedForbiddenTerms(
  lexicon: unknown,
  governedTerms: string[] | undefined,
): Record<string, unknown> {
  const base = (
    lexicon && typeof lexicon === "object" && !Array.isArray(lexicon) ? { ...lexicon } : {}
  ) as Record<string, unknown>;
  if (!governedTerms?.length) return base;

  const generatedTerms = Array.isArray(base.forbidden_terms)
    ? (base.forbidden_terms as unknown[]).filter(
      (t): t is string => typeof t === "string" && t.trim().length > 0,
    )
    : [];
  const seen = new Set(governedTerms.map((t) => t.toLowerCase()));
  base.forbidden_terms = [
    ...governedTerms,
    ...generatedTerms.filter((t) => !seen.has(t.toLowerCase())),
  ];
  return base;
}
