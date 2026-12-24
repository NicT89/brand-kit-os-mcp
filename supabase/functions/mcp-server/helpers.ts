import { refundTokens as sharedRefundTokens } from "../_shared/rate-limit.ts";

export function filterFields(data: unknown, rawFields?: unknown): unknown {
  const fields = Array.isArray(rawFields)
    ? rawFields.filter((f): f is string => typeof f === "string")
    : [];
  if (!fields.length || !data) return data;
  const out: Record<string, unknown> = {};
  const d = data as Record<string, unknown>;
  for (const f of fields) if (d[f] !== undefined) out[f] = d[f];
  return out;
}

/**
 * Requested field names that none of `rows` has, so a typo (or a nested name
 * such as job_title, which lives inside professional_context) is reported
 * instead of silently returning `{}` per row. Rows come from `select("*")`,
 * so every column is a key even when its value is null. With no rows there is
 * nothing to check against, and nothing to return either.
 */
export function unknownFieldNames(rows: unknown[], rawFields?: unknown): { unknown: string[]; valid: string[] } {
  const fields = Array.isArray(rawFields) ? rawFields.filter((f): f is string => typeof f === "string") : [];
  const valid = new Set<string>();
  for (const row of rows) {
    if (row && typeof row === "object" && !Array.isArray(row)) for (const k of Object.keys(row)) valid.add(k);
  }
  if (!fields.length || valid.size === 0) return { unknown: [], valid: [...valid].sort() };
  return { unknown: fields.filter((f) => !valid.has(f)), valid: [...valid].sort() };
}

/**
 * Strip the heavyweight `css_tokens` map out of a `raw_scrape_data` blob
 * before returning it over the MCP wire. Keeps a count and the lightweight
 * confidence/status fields so the agent has enough signal. The full token
 * map stays on the DB row — `CompetitorDetailDialog` reads it directly
 * from Supabase, not through MCP.
 */
export function summarizeRawScrape<T extends { raw_scrape_data?: unknown } | null | undefined>(
  payload: T,
): T {
  if (!payload || typeof payload !== "object") return payload;
  const rsd = (payload as { raw_scrape_data?: unknown }).raw_scrape_data;
  if (!rsd || typeof rsd !== "object") return payload;
  const inner = rsd as Record<string, unknown>;
  const cssTokens = inner.css_tokens && typeof inner.css_tokens === "object" ? inner.css_tokens as Record<string, unknown> : null;
  const summary: Record<string, unknown> = {
    extraction_confidence: inner.extraction_confidence ?? null,
    scraped_at: inner.scraped_at ?? null,
    css_token_count: cssTokens ? Object.keys(cssTokens).length : 0,
  };
  if (inner.scrape_status !== undefined) summary.scrape_status = inner.scrape_status;
  return { ...(payload as Record<string, unknown>), raw_scrape_data: summary } as T;
}

/** Compact before/after per field, so an approver sees exactly what changes. */
export function buildFieldDiff(current: unknown, proposed: Record<string, unknown>) {
  const before = (current && typeof current === "object" ? current : {}) as Record<string, unknown>;
  const unchanged: string[] = [];
  const diff: Record<string, { from: unknown; to: unknown }> = {};
  for (const [field, to] of Object.entries(proposed)) {
    const from = before[field] ?? null;
    if (JSON.stringify(from ?? null) === JSON.stringify(to ?? null)) {
      unchanged.push(field);
      continue;
    }
    diff[field] = { from, to };
  }
  return { diff, unchanged };
}

export function dryRunPreview(
  table: string,
  current: unknown,
  proposed: Record<string, unknown>,
  extra?: Record<string, unknown>,
) {
  const { diff, unchanged } = buildFieldDiff(current, proposed);
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(
          {
            dry_run: true,
            message: "Preview only — no data written. Call again with dry_run: false to commit.",
            table,
            diff,
            fields_changed: Object.keys(diff),
            fields_unchanged: unchanged,
            current_values: current ?? null,
            proposed_changes: proposed,
            fields_to_be_updated: Object.keys(proposed),
            ...(extra ?? {}),
          },
          null,
          2,
        ),
      },
    ],
  };
}



export function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${ms}ms`));
    }, ms);
    p.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/**
 * Give back credits a tool charged but could not deliver. Delegates to the
 * shared atomic refund (refund_tokens RPC), which also writes a ledger row
 * that the old read-then-write version never managed: it inserted
 * transaction_type 'refund', a value the enum lacked until 2026-12-14.
 */
export async function refundTokens(
  supabaseAdmin: any,
  userId: string,
  amount: number,
  reason: string,
  brandKitId?: string,
): Promise<void> {
  // Refund whoever was charged. checkAndDeductTokens bills the kit's owner,
  // not the acting user, so a team member's failed call must credit the
  // owner back; until 2026-12-14 it credited the team member instead.
  let billedUserId = userId;
  if (brandKitId) {
    const { data: kit } = await supabaseAdmin
      .from("brand_kits")
      .select("user_id")
      .eq("id", brandKitId)
      .maybeSingle();
    if (kit?.user_id) billedUserId = kit.user_id;
  }
  await sharedRefundTokens(supabaseAdmin, billedUserId, amount, reason, brandKitId ?? null, reason);
}
