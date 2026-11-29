/**
 * Turns customer rows into the concentration read-out used by the audience
 * screen, `generate-company-icp` and the MCP analysis tools. Pure functions —
 * no database or network access — so the same numbers appear everywhere.
 */

export interface CompanyProfileLike {
  id?: string;
  name: string;
  profile_kind?: string | null;
  category?: string | null;
  business_model?: string[] | null;
  company_size?: string[] | null;
  revenue_range?: string | null;
  geography?: string[] | null;
  why_they_buy?: string | null;
  proof_quote?: string | null;
  peer_companies?: string[] | null;
}

export interface Concentration {
  value: string;
  count: number;
  share: number;
}

export interface CustomerBaseAnalysis {
  customerCount: number;
  withProof: number;
  withUseCase: number;
  categories: Concentration[];
  businessModels: Concentration[];
  sizes: Concentration[];
  geographies: Concentration[];
  revenueRanges: Concentration[];
  /** Where the stated ICPs disagree with the real customer base. */
  icpGaps: string[];
  headline: string;
}

const tally = (values: string[], total: number): Concentration[] => {
  const counts = new Map<string, number>();
  for (const raw of values) {
    const value = raw.trim();
    if (!value) continue;
    counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([value, count]) => ({ value, count, share: total === 0 ? 0 : Math.round((count / total) * 100) }))
    .sort((a, b) => b.count - a.count || a.value.localeCompare(b.value));
};

const flat = (rows: CompanyProfileLike[], key: "business_model" | "company_size" | "geography"): string[] =>
  rows.flatMap((row) => (Array.isArray(row[key]) ? (row[key] as string[]) : []));

const single = (rows: CompanyProfileLike[], key: "category" | "revenue_range"): string[] =>
  rows.map((row) => (typeof row[key] === "string" ? (row[key] as string) : "")).filter(Boolean);

export function analyzeCustomerBase(
  profiles: CompanyProfileLike[],
): CustomerBaseAnalysis {
  const customers = profiles.filter((row) => (row.profile_kind ?? "customer") === "customer");
  const icps = profiles.filter((row) => row.profile_kind === "company_icp");
  const total = customers.length;

  const categories = tally(single(customers, "category"), total);
  const businessModels = tally(flat(customers, "business_model"), total);
  const sizes = tally(flat(customers, "company_size"), total);
  const geographies = tally(flat(customers, "geography"), total);
  const revenueRanges = tally(single(customers, "revenue_range"), total);

  const icpGaps: string[] = [];
  const customerValues = (list: Concentration[]) => new Set(list.map((entry) => entry.value.toLowerCase()));
  const icpSizes = new Set(flat(icps, "company_size").map((v) => v.toLowerCase()));
  const icpGeos = new Set(flat(icps, "geography").map((v) => v.toLowerCase()));
  const icpModels = new Set(flat(icps, "business_model").map((v) => v.toLowerCase()));

  const compare = (
    label: string,
    icpSet: Set<string>,
    actual: Concentration[],
  ) => {
    if (icpSet.size === 0 || actual.length === 0) return;
    const actualSet = customerValues(actual);
    const missing = [...icpSet].filter((value) => !actualSet.has(value));
    const unclaimed = actual
      .filter((entry) => entry.share >= 25 && !icpSet.has(entry.value.toLowerCase()))
      .map((entry) => `${entry.value} (${entry.share}% of customers)`);
    if (missing.length > 0) {
      icpGaps.push(`Your ICPs target ${label} ${missing.join(", ")}, but no current customer matches.`);
    }
    if (unclaimed.length > 0) {
      icpGaps.push(`${unclaimed.join(", ")} — strong in your customer base but missing from your ICPs (${label}).`);
    }
  };

  compare("company size", icpSizes, sizes);
  compare("market", icpGeos, geographies);
  compare("business model", icpModels, businessModels);

  const withProof = customers.filter((row) => (row.proof_quote ?? "").trim().length > 0).length;
  const withUseCase = customers.filter((row) => (row.why_they_buy ?? "").trim().length > 0).length;

  const topCategory = categories[0];
  const topSize = sizes[0];
  const headline =
    total === 0
      ? "No customers recorded yet."
      : topCategory
        ? `${total} customers, concentrated in ${topCategory.value} (${topCategory.share}%)${
            topSize ? ` and ${topSize.value} (${topSize.share}%)` : ""
          }.`
        : `${total} customers recorded, with no category pattern yet.`;

  return {
    customerCount: total,
    withProof,
    withUseCase,
    categories,
    businessModels,
    sizes,
    geographies,
    revenueRanges,
    icpGaps,
    headline,
  };
}

/** Peer companies named on customer sites that are not already customers. */
export function suggestLookalikes(
  profiles: CompanyProfileLike[],
  limit = 25,
): { name: string; sourcedFrom: string[] }[] {
  const normalize = (value: string) => value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "");
  const customers = profiles.filter((row) => (row.profile_kind ?? "customer") === "customer");
  const known = new Set(customers.map((row) => normalize(row.name ?? "")));
  const map = new Map<string, { name: string; sourcedFrom: string[] }>();

  for (const customer of customers) {
    for (const peer of customer.peer_companies ?? []) {
      const key = normalize(peer);
      if (!key || known.has(key)) continue;
      const entry = map.get(key);
      if (entry) {
        if (!entry.sourcedFrom.includes(customer.name)) entry.sourcedFrom.push(customer.name);
      } else {
        map.set(key, { name: peer.trim(), sourcedFrom: [customer.name] });
      }
    }
  }

  return [...map.values()]
    .sort((a, b) => b.sourcedFrom.length - a.sourcedFrom.length || a.name.localeCompare(b.name))
    .slice(0, limit);
}
