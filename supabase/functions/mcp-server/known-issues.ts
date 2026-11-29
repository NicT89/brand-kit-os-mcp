/**
 * Per-section known issues.
 *
 * Surfaced on `get_account_settings` and attached to any tool response whose
 * tool has an entry, so a caller learns about a broken path BEFORE spending
 * calls rediscovering it. Delete an entry the moment the underlying bug is
 * fixed — an empty list is the healthy state.
 *
 * Resolved 2026-09-10: `upsert_brand_kit_expression` silently cleared
 * `voice_archetypes` when the payload was not an array. It now returns a
 * validation error, and every write reports a `persisted_check`.
 */

export interface KnownIssue {
  /** Brand-kit section key, matching buildBrandKitSectionToolMap(). */
  section: string;
  /** Tools affected by the issue. */
  tools: string[];
  /** Field or write path involved, when specific. */
  field?: string;
  summary: string;
  workaround: string;
  reported_at: string;
}

export const KNOWN_ISSUES: readonly KnownIssue[] = [];

export function knownIssuesForTool(toolName: string): KnownIssue[] {
  return KNOWN_ISSUES.filter((issue) => issue.tools.includes(toolName));
}

export function knownIssuesForSection(section: string): KnownIssue[] {
  return KNOWN_ISSUES.filter((issue) => issue.section === section);
}

/** Short sentence appended to a tool description when the tool has known issues. */
export function knownIssueNotice(toolName: string): string {
  const issues = knownIssuesForTool(toolName);
  if (issues.length === 0) return "";
  return (
    " KNOWN ISSUE: " +
    issues.map((i) => `${i.field ? `${i.field} — ` : ""}${i.summary} Workaround: ${i.workaround}`).join(" ")
  );
}
