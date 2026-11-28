/**
 * Single source of truth for `get_brand_context_for_agent` task types.
 *
 * Every task type the handler accepts, the kit sections each one loads, and how
 * a `platform` argument changes the result. The handler
 * (mcp-server/tools/read-context-handlers.ts), the tool's input-schema enum
 * (mcp-server/tools-catalog.ts), the `library://task-types` MCP resource and
 * docs/MCP_TASK_TYPES.md all read from here, so adding a task type is one edit.
 * `src/test/brand-context-task-types.test.ts` fails when any of them drift.
 *
 * Pure data, no imports: the vitest suite imports it directly.
 */

/** A kit section the handler knows how to fetch and render. */
export type BrandContextSection =
  | "summary"
  | "core"
  | "expression"
  | "governance"
  | "audience"
  | "products"
  | "personality"
  | "competitors"
  | "personas"
  | "examples"
  | "knowledge_index"
  | "visuals"
  | "logos"
  | "compliance";

/** What each section reads, for the docs and the resource. */
export const BRAND_CONTEXT_SECTIONS: Record<BrandContextSection, string> = {
  summary: "brand_kits name/tagline/description/brand_voice and brand_kit_core mission/vision",
  core: "brand_kit_core mission/vision (also loaded by summary)",
  expression: "brand_kit_expression tone_of_voice, tone_dimensions, verbal_style, preferred_terminology",
  governance:
    "brand_kit_governance behavioral_constraints, negative_directory, writing_constraints, drift_prevention_prompts, plus brand_kit_anti_slop_rules",
  audience: "brand_kit_target_audience rows, excluding archived and exclude_from_agent_context",
  products: "brand_kit_products with product URLs",
  personality: "brand_kit_personality personality_traits and brand_values",
  competitors: "brand_kit_competitors name, tagline, value_propositions, brand_personality",
  personas: "active brand_kit_personas (AI personas), filtered by persona_name when given",
  examples: "expression_examples, filtered by platform when given",
  knowledge_index: "user_knowledge_file_uploads metadata (no bodies); skipped when include_knowledge_index is false",
  visuals: "brand_kits colour and typography columns",
  logos: "brand_kit_logo_assets",
  compliance: "library_compliance_standards (shared library, not kit-specific)",
};

/**
 * Loads the handler performs that are not named in a task type's section list.
 * Documented rather than changed: `sections_loaded` in the response echoes the
 * declared list, so these are invisible to a caller reading that field.
 */
export const IMPLICIT_LOADS: ReadonlyArray<{ when: string; loads: string; note: string }> = [
  {
    when: "summary",
    loads: "expression",
    note: "Every task type includes summary, so expression is fetched (and platform voice overrides applied) for all of them, even where it is not listed.",
  },
  {
    when: "products or audience",
    loads: "partners (brand_kit_partners)",
    note: "Rendered as a Partners block, and added to `bundle.partners` for bundle task types.",
  },
];

export type BrandContextTaskKind = "bundle" | "legacy";

export interface BrandContextTaskType {
  id: string;
  /** bundle: returns a pre-assembled `bundle` object plus `context`. legacy: `context` markdown only. */
  kind: BrandContextTaskKind;
  description: string;
  /** Echoed as `sections_loaded`; order matters for the response. */
  sections: readonly BrandContextSection[];
  /** Whether callers should pass `platform` for this task. There is no default platform. */
  platformRecommended: boolean;
}

export const BRAND_CONTEXT_TASK_TYPES: readonly BrandContextTaskType[] = [
  {
    id: "content_generation",
    kind: "bundle",
    description: "Writing in the brand's voice: expression, governance, examples, audience, personality and the knowledge-file index.",
    sections: ["summary", "expression", "governance", "audience", "personality", "examples", "knowledge_index"],
    platformRecommended: true,
  },
  {
    id: "visual",
    kind: "bundle",
    description: "Visual work: colours, typography, logos and personality.",
    sections: ["summary", "visuals", "logos", "personality", "knowledge_index"],
    platformRecommended: false,
  },
  {
    id: "audience",
    kind: "bundle",
    description: "Who the brand serves: target audience, AI personas and personality.",
    sections: ["summary", "audience", "personas", "personality", "knowledge_index"],
    platformRecommended: false,
  },
  {
    id: "competitive",
    kind: "bundle",
    description: "Positioning against competitors: core, products, competitors and positioning language.",
    sections: ["summary", "core", "products", "competitors", "expression", "knowledge_index"],
    platformRecommended: false,
  },
  {
    id: "governance",
    kind: "bundle",
    description: "Rules an agent must obey: governance, anti-slop rules and the compliance library.",
    sections: ["summary", "governance", "compliance", "expression", "knowledge_index"],
    platformRecommended: true,
  },
  {
    id: "health",
    kind: "bundle",
    description: "Completeness snapshot of every section.",
    sections: [
      "summary",
      "core",
      "expression",
      "governance",
      "audience",
      "products",
      "personality",
      "personas",
      "competitors",
      "visuals",
      "logos",
      "knowledge_index",
    ],
    platformRecommended: false,
  },
  {
    id: "content_creation",
    kind: "legacy",
    description: "Legacy writing context: expression, governance and audience as markdown.",
    sections: ["summary", "expression", "governance", "audience"],
    platformRecommended: true,
  },
  {
    id: "voice_check",
    kind: "legacy",
    description: "Checking a draft against the voice: expression, governance and personality.",
    sections: ["summary", "expression", "governance", "personality"],
    platformRecommended: true,
  },
  {
    id: "campaign_planning",
    kind: "legacy",
    description: "Planning a campaign: expression, audience, products and governance.",
    sections: ["summary", "expression", "audience", "products", "governance"],
    platformRecommended: false,
  },
  {
    id: "product_messaging",
    kind: "legacy",
    description: "Product copy: products, audience, expression and governance.",
    sections: ["summary", "products", "audience", "expression", "governance"],
    platformRecommended: false,
  },
  {
    id: "persona_embodiment",
    kind: "legacy",
    description: "Speaking as an AI persona (pass persona_name): expression, governance and the persona.",
    sections: ["summary", "expression", "governance", "personas"],
    platformRecommended: false,
  },
  {
    id: "competitive_analysis",
    kind: "legacy",
    description: "Legacy competitor context: products, competitors and core.",
    sections: ["summary", "products", "competitors", "core"],
    platformRecommended: false,
  },
];

/** Accepted task_type values, in the order the input schema advertises them. */
export const BRAND_CONTEXT_TASK_TYPE_IDS: readonly string[] = BRAND_CONTEXT_TASK_TYPES.map((t) => t.id);

/**
 * Sections for an unrecognised task_type. get_brand_context_for_agent rejects
 * an unknown value with a validation_error listing the valid ones (3.0), so
 * this is only the answer sectionsForTaskType gives other callers; unknown
 * values are still logged (taskTypeUsageAudit).
 */
export const FALLBACK_SECTIONS: readonly BrandContextSection[] = ["summary"];

const BY_ID = new Map(BRAND_CONTEXT_TASK_TYPES.map((t) => [t.id, t]));

export function getBrandContextTaskType(id: unknown): BrandContextTaskType | undefined {
  return typeof id === "string" ? BY_ID.get(id) : undefined;
}

export function sectionsForTaskType(id: unknown): readonly BrandContextSection[] {
  return getBrandContextTaskType(id)?.sections ?? FALLBACK_SECTIONS;
}

export function isBundleTaskType(id: unknown): boolean {
  return getBrandContextTaskType(id)?.kind === "bundle";
}

/**
 * What passing `platform` changes for a given section list. Derived from the
 * handler's behaviour, so it stays true as section lists change.
 */
export function platformEffects(sections: readonly BrandContextSection[]): string[] {
  const has = (s: BrandContextSection) => sections.includes(s);
  // summary always pulls expression (see IMPLICIT_LOADS).
  const effects = [
    "applies the platform's voice overrides (social_profiles.expression_overrides) to expression",
    "moves verbal_style slots that mention the platform to the front",
  ];
  if (has("governance")) {
    effects.push("filters behavioral_constraints, writing_constraints, drift_prevention_prompts and anti-slop rules to the platform or 'all'");
  }
  if (has("examples")) effects.push("keeps only expression examples for the platform");
  if (has("knowledge_index")) effects.push("keeps knowledge files whose platform_context or tags match, plus untargeted files");
  return effects;
}

/** Fields logged on every call, so request types the registry lacks surface in mcp_request_logs. */
export function taskTypeUsageAudit(taskType: unknown, platform: unknown) {
  const raw = typeof taskType === "string" ? taskType.slice(0, 64) : null;
  return {
    operation: "read" as const,
    resource_type: "brand_context",
    resource_id: raw,
    after_state: {
      task_type: raw,
      platform: typeof platform === "string" && platform.trim() ? platform.toLowerCase().trim().slice(0, 64) : null,
      recognized: getBrandContextTaskType(taskType) !== undefined,
    },
    was_dry_run: false,
  };
}

/** docs/MCP_TASK_TYPES.md body between the generated markers. */
export function renderTaskTypesMarkdown(): string {
  const allSections = Object.keys(BRAND_CONTEXT_SECTIONS) as BrandContextSection[];
  const lines: string[] = [];
  lines.push("| task_type | kind | platform recommended | description |");
  lines.push("|---|---|---|---|");
  for (const t of BRAND_CONTEXT_TASK_TYPES) {
    lines.push(`| \`${t.id}\` | ${t.kind} | ${t.platformRecommended ? "yes" : "no"} | ${t.description} |`);
  }
  lines.push("");
  lines.push("### Section matrix");
  lines.push("");
  lines.push(`| task_type | ${allSections.join(" | ")} |`);
  lines.push(`|---|${allSections.map(() => "---").join("|")}|`);
  for (const t of BRAND_CONTEXT_TASK_TYPES) {
    lines.push(`| \`${t.id}\` | ${allSections.map((s) => (t.sections.includes(s) ? "x" : "")).join(" | ")} |`);
  }
  lines.push("");
  lines.push("### Sections");
  lines.push("");
  for (const s of allSections) lines.push(`- \`${s}\`: ${BRAND_CONTEXT_SECTIONS[s]}`);
  lines.push("");
  lines.push("### Implicit loads");
  lines.push("");
  for (const l of IMPLICIT_LOADS) lines.push(`- \`${l.when}\` also loads ${l.loads}. ${l.note}`);
  lines.push("");
  lines.push("### Platform effects");
  lines.push("");
  for (const t of BRAND_CONTEXT_TASK_TYPES) {
    lines.push(`- \`${t.id}\`: ${platformEffects(t.sections).join("; ")}.`);
  }
  lines.push("");
  lines.push(`Unknown task_type values fall back to \`${FALLBACK_SECTIONS.join(", ")}\`.`);
  return lines.join("\n");
}
