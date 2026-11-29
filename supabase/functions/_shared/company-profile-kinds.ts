/**
 * The one place that knows how `brand_kit_company_profiles` rows split into
 * current customers and ideal company profiles.
 *
 * Customers and ICPs share a table, discriminated by `profile_kind`. The column
 * is `NOT NULL DEFAULT 'customer'` and constrained by
 * `brand_kit_company_profiles_kind_check` to exactly these two values
 * (migration 20260730161942).
 *
 * `check_brand_kit_consistency` used to filter on the literal `"icp"`, which no
 * row can ever hold. Its ICP count was therefore pinned at 0 for every brand
 * kit while its customer count silently included the ICPs, so it contradicted
 * `get_brand_kit_completeness` on the same data and reported an `icp_gap` on
 * kits that already had ICPs. Keeping the predicate in one module means the
 * next caller cannot invent a third spelling.
 *
 * Deliberately free of Deno globals and the Supabase client so it stays
 * unit-testable with no environment — see `.claude/rules/ci.md`.
 */

export const CUSTOMER_KIND = "customer" as const;
export const COMPANY_ICP_KIND = "company_icp" as const;

export type CompanyProfileKind = typeof CUSTOMER_KIND | typeof COMPANY_ICP_KIND;

/** A row is a customer unless it is explicitly marked as an ICP archetype. */
export function isCustomerProfile(row: { profile_kind?: unknown }): boolean {
  return (row?.profile_kind ?? CUSTOMER_KIND) === CUSTOMER_KIND;
}

export function isCompanyIcpProfile(row: { profile_kind?: unknown }): boolean {
  return row?.profile_kind === COMPANY_ICP_KIND;
}

/**
 * Split a mixed result set into its two kinds in one pass.
 *
 * A row carrying neither value (only reachable if the CHECK constraint is ever
 * relaxed) counts as a customer and appears in neither `companyIcps` nor a
 * silent third bucket — the previous code's failure mode was exactly such a
 * row vanishing from one count while inflating the other.
 */
export function splitCompanyProfiles<T extends { profile_kind?: unknown }>(
  rows: T[] | null | undefined,
): { customers: T[]; companyIcps: T[] } {
  const all = rows ?? [];
  return {
    customers: all.filter(isCustomerProfile),
    companyIcps: all.filter(isCompanyIcpProfile),
  };
}
