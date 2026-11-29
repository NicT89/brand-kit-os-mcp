/**
 * Group near-duplicate job-role strings ("VP of Marketing", "VP/Director of
 * Marketing", "Vice President, Marketing") so coverage findings list one
 * entry per role family instead of every spelling a scrape produced.
 */
export interface RoleCluster {
  key: string;
  label: string;
  variants: string[];
  mentions: number;
}

const SENIORITY: Array<[RegExp, string]> = [
  [/\b(chief|c-level|cmo|cto|ceo|cfo|coo|cdo|cro|cpo)\b/, "c-level"],
  [/\b(svp|evp|vp|vice president|head)\b/, "vp/head"],
  [/\b(director|dir)\b/, "director"],
  [/\b(manager|mgr|lead)\b/, "manager/lead"],
];

const FUNCTION_ALIASES: Array<[RegExp, string]> = [
  [/\b(cmo|marketing|growth|demand gen|brand|digital)\b/, "marketing"],
  [/\b(cto|engineering|technology|it|developer)\b/, "engineering"],
  [/\b(crm|lifecycle|retention|customer engagement|loyalty)\b/, "crm/lifecycle"],
  [/\b(product|cpo)\b/, "product"],
  [/\b(data|analytics|insights|cdo)\b/, "data/analytics"],
  [/\b(ecommerce|e-commerce|digital commerce)\b/, "ecommerce"],
  [/\b(sales|revenue|cro)\b/, "sales"],
  [/\b(ceo|founder|president|owner|general manager)\b/, "executive"],
  [/\b(cfo|finance)\b/, "finance"],
];

export function normalizeRole(role: string): string {
  return role
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/\bsr\.?\b/g, "senior")
    .replace(/[/,.\-–—()]/g, " ")
    .replace(/\b(of|the|and|senior|global|regional)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function roleClusterKey(role: string): string {
  const n = normalizeRole(role);
  const fn = FUNCTION_ALIASES.find(([re]) => re.test(n))?.[1];
  const level = SENIORITY.find(([re]) => re.test(n))?.[1];
  if (fn) return level ? `${level} ${fn}` : fn;
  return n;
}

export function clusterRoles(roles: string[]): RoleCluster[] {
  const map = new Map<string, RoleCluster>();
  for (const raw of roles) {
    const role = raw.trim();
    if (!role) continue;
    const key = roleClusterKey(role);
    const c = map.get(key) ?? { key, label: role, variants: [], mentions: 0 };
    c.mentions += 1;
    if (!c.variants.some((v) => v.toLowerCase() === role.toLowerCase())) c.variants.push(role);
    // Shortest spelling reads best as the label.
    if (role.length < c.label.length) c.label = role;
    map.set(key, c);
  }
  return Array.from(map.values()).sort((a, b) => b.mentions - a.mentions);
}

/**
 * Decision-maker role families named on customer profiles that no audience
 * persona covers. A persona covers a family when its name or job title shares
 * the family key, or contains/is contained by any variant.
 */
export function uncoveredDecisionMakerClusters(
  customers: Record<string, unknown>[],
  personas: Record<string, unknown>[],
): RoleCluster[] {
  const roles = customers.flatMap((c) => Array.isArray(c.decision_makers)
    ? (c.decision_makers as unknown[]).map((d) => typeof d === "string" ? d : String((d as Record<string, unknown>)?.role ?? (d as Record<string, unknown>)?.title ?? ""))
    : []);
  const personaLabels = personas
    .flatMap((p) => [p.persona_name, p.job_title, p.role])
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0);
  const personaKeys = new Set(personaLabels.map(roleClusterKey));
  const personaNorm = personaLabels.map(normalizeRole);
  return clusterRoles(roles).filter((c) =>
    !personaKeys.has(c.key) &&
    !c.variants.some((v) => {
      const n = normalizeRole(v);
      return personaNorm.some((p) => p.includes(n) || n.includes(p));
    })
  );
}
