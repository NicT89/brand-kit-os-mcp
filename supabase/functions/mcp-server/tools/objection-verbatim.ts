/**
 * Xurrent feedback B4: an objection is "verbatim" only through an objection
 * evidence row whose source is a call, a review or an email. Persona
 * `objections` are inferred, and no other path may call an objection
 * verbatim.
 *
 * Two write paths could otherwise claim it:
 * - an evidence row with a verbatim origin (`page_verbatim`, `customer_stated`)
 *   and some other source type (a website, a survey, "other");
 * - an objection link whose `verbatim` text no evidence row backs.
 */

/** Evidence source types a verbatim objection can come from. */
export const VERBATIM_OBJECTION_SOURCES = ["call_log", "review", "email"] as const;

/** Origins that claim the excerpt is the buyer's own words. */
const VERBATIM_ORIGINS = ["page_verbatim", "customer_stated"];

const norm = (s: string) => s.toLowerCase().replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, " ").trim();

/** Refusal message for an evidence row, or null when it may be saved. */
export function verbatimEvidenceError(row: Record<string, unknown>): string | null {
  if (!VERBATIM_ORIGINS.includes(String(row.origin ?? ""))) return null;
  if ((VERBATIM_OBJECTION_SOURCES as readonly string[]).includes(String(row.source_type ?? ""))) return null;
  return `origin ${row.origin} says these are the buyer's own words, which holds only for a call, a review or an email ` +
    `(source_type ${VERBATIM_OBJECTION_SOURCES.join(", ")}). For source_type ${row.source_type}, use origin scrape_inferred or operator_entered.`;
}

// deno-lint-ignore no-explicit-any
type Client = { from: (table: string) => any };

/**
 * Refusal message for an objection link whose `verbatim` text is not found in
 * an evidence row of the same objection with a call, review or email source;
 * null when the link carries no verbatim text or the text is backed.
 */
export async function verbatimLinkError(client: Client, kitId: string, row: Record<string, unknown>): Promise<string | null> {
  const verbatim = typeof row.verbatim === "string" ? norm(row.verbatim) : "";
  if (!verbatim) return null;
  const { data } = await client
    .from("brand_kit_objection_evidence")
    .select("excerpt, source_type")
    .eq("brand_kit_id", kitId)
    .eq("objection_id", row.objection_id)
    .in("source_type", [...VERBATIM_OBJECTION_SOURCES]);
  const backed = ((data ?? []) as { excerpt?: string }[]).some((e) => typeof e.excerpt === "string" && norm(e.excerpt).includes(verbatim));
  if (backed) return null;
  return "verbatim must be the buyer's own words from a call, a review or an email recorded on this objection. " +
    "Add that evidence first with manage_objection action add_evidence (source_type call_log, review or email, the exact excerpt), " +
    "or leave verbatim empty and describe the concern in rationale.";
}
