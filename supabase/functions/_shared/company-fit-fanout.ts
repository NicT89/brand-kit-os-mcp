/**
 * Recompute a brand kit's fit scores after any company-profile write.
 *
 * WHY A WHOLE-KIT RECOMPUTE RATHER THAN A TARGETED ONE
 *
 * Both score directions read across rows: a customer scores against the kit's
 * ICPs, and an ICP scores against the kit's customers. So a write to EITHER kind
 * invalidates the other kind, and the dependency graph is complete within a kit.
 * A targeted fan-out would have to walk it in both directions and would still
 * end up touching nearly everything.
 *
 * Measured on production (2026-10-01): the largest kit holds 16 profiles and the
 * average holds 1.4, across 133 kits with any profiles at all. A whole-kit
 * recompute is at most 16 rows of pure arithmetic plus one SELECT and one upsert.
 * Targeting that would be optimising a cost that does not exist, at the price of
 * the subtle bug the simple version cannot have.
 *
 * RELATIONSHIP TO THE DATABASE TRIGGERS
 *
 * The triggers in the fit-scoring migration CLEAR a kit's customer fit block when
 * an ICP changes. They are the backstop for writes that bypass this code: raw
 * SQL, the Lovable agent, any path added later. This function is the primary
 * mechanism and does the actual scoring, which a trigger cannot do because the
 * formula lives here in TypeScript.
 *
 * The two compose: if this runs, rows end up scored. If only the trigger runs,
 * rows end up correctly marked stale rather than silently wrong, and the next
 * call here repairs them.
 *
 * KNOWN GAP IN THE SHIPPED TRIGGERS, recorded rather than hidden: they clear
 * customers when an ICP changes, but do NOT clear ICPs when a CUSTOMER changes.
 * Since an ICP's score depends on its customers, that direction is unguarded at
 * the database level. This function covers it, so the product is correct as long
 * as writes come through here. Closing it properly needs a follow-up migration
 * with the mirrored trigger; see `tasks/todo.md`.
 */

import {
  computeCustomerFitFromJudgments,
  computeIcpFitFromJudgments,
  explainJudgment,
  isFitStale,
  normalizeFitWeights,
  type FitColumns,
  type FitScorable,
} from "./company-fit-score.ts";
import { judgeFitPairs, type CachedJudgment } from "./company-fit-jev.ts";
import { jevApiKeyFromEnv } from "./ai-jev.ts";
import { COMPANY_ICP_KIND, CUSTOMER_KIND, splitCompanyProfiles } from "./company-profile-kinds.ts";

const TABLE = "brand_kit_company_profiles";

/** The judge in use. Tests swap in a network-free judge; production uses Jev. */
let judgeImpl: typeof judgeFitPairs = judgeFitPairs;
export function setFitJudgeForTests(judge: typeof judgeFitPairs | null): void {
  judgeImpl = judge ?? judgeFitPairs;
}

/** Columns the scorer needs, plus the fit block so a no-op can be detected. */
const FIT_SELECT =
  "id, profile_kind, name, category, sub_category, company_size, revenue_range, business_model, geography, " +
  "hq_country, hq_state, " +
  "employee_min, employee_max, anti_icp, " +
  "fit_score, fit_tier, fit_scored_at, fit_score_version, fit_matched_icp_id, fit_factors";

interface FitRow extends FitScorable {
  id: string;
  profile_kind: string;
  fit_score?: number | null;
  fit_tier?: string | null;
  fit_scored_at?: string | null;
  fit_score_version?: number | null;
  fit_matched_icp_id?: string | null;
  fit_factors?: { pairs?: Record<string, CachedJudgment> } | null;
}

/**
 * Postgres `undefined_column`. PostgREST surfaces it as code 42703, and as a
 * message naming the column when the code is absent.
 *
 * This exists so the fan-out can be WIRED BEFORE THE MIGRATION IS APPLIED. The
 * fit columns ship in a manual-SQL handoff, so there is a window where this code
 * is live and the columns are not. Without this, every company-profile write
 * would log a real-looking error for the whole window; with it, the feature is
 * dormant and switches itself on the moment the SQL runs, needing no second
 * deploy and no flag to remember to flip.
 */
function isMissingFitColumns(error: { code?: string; message?: string }): boolean {
  if (error?.code === "42703") return true;
  const m = (error?.message ?? "").toLowerCase();
  return m.includes("does not exist") && m.includes("fit_");
}

export interface FanoutResult {
  /** Rows whose fit block actually changed and were written. */
  updated: number;
  /** Rows already correct, so left alone. */
  unchanged: number;
  /** Rows left with their previous score because Jev could not judge every pair. */
  unjudged?: number;
  /** Set when the recompute could not run; the caller decides whether that is fatal. */
  error?: string;
  /**
   * True when the fit columns are not in the database yet. Not an error: the
   * feature is simply not switched on. Callers should not log this as a failure.
   */
  notMigrated?: boolean;
}

/** Same five keys, same values? Used to skip writes that would change nothing. */
function sameFit(row: FitRow, next: FitColumns): boolean {
  const fieldsMatch =
    (row.fit_score ?? null) === next.fit_score &&
    (row.fit_tier ?? null) === next.fit_tier &&
    (row.fit_score_version ?? null) === next.fit_score_version &&
    (row.fit_matched_icp_id ?? null) === next.fit_matched_icp_id;
  if (!fieldsMatch) return false;
  // fit_scored_at is not compared by value on purpose: it changes on every run
  // by definition, so comparing it would make every row look dirty and defeat
  // the whole point of this check. A row whose score, tier, version and
  // matched ICP all match is correct, whenever it was last stamped.
  //
  // A cleared block is the exception to the staleness test: it has no
  // timestamp, so isFitStale always calls it stale, and every run would
  // rewrite the same nulls in any kit with customers but no ICPs (or the
  // reverse). Cleared equals cleared.
  if (next.fit_scored_at === null) return (row.fit_scored_at ?? null) === null;
  return !isFitStale(row);
}

/**
 * Rescore every profile in one brand kit.
 *
 * Idempotent: running it twice on unchanged data writes nothing the second time,
 * because the scorer is deterministic and `sameFit` skips no-ops. That is what
 * makes it safe to call from every write path without worrying about double
 * invocation, and what keeps `updated_at` from churning on untouched rows.
 */
export async function recomputeKitFit(
  // deno-lint-ignore no-explicit-any
  supabaseAdmin: any,
  brandKitId: string,
  options: { scoredAt?: string; apiKey?: string; fetchImpl?: typeof fetch } = {},
): Promise<FanoutResult> {
  const scoredAt = options.scoredAt ?? new Date().toISOString();

  const { data, error } = await supabaseAdmin
    .from(TABLE)
    .select(FIT_SELECT)
    .eq("brand_kit_id", brandKitId);

  if (error) {
    if (isMissingFitColumns(error)) return { updated: 0, unchanged: 0, notMigrated: true };
    return { updated: 0, unchanged: 0, error: `read failed: ${error.message}` };
  }

  const rows = (data ?? []) as FitRow[];
  if (rows.length === 0) return { updated: 0, unchanged: 0 };

  // One pass, through the shared predicate rather than a bare string literal.
  const { customers, companyIcps } = splitCompanyProfiles(rows);

  // Kit owner's weight override and hand-picked customer <-> ICP links. Both
  // are optional: a failed read falls back to defaults / automatic matching.
  const optional = async <T,>(q: () => PromiseLike<{ data: T | null }>): Promise<T | null> => {
    try {
      return (await q()).data;
    } catch {
      return null;
    }
  };
  const [kit, links] = await Promise.all([
    optional<{ user_id?: string } | null>(() =>
      supabaseAdmin.from("brand_kits").select("user_id").eq("id", brandKitId).maybeSingle()),
    optional<unknown[]>(() =>
      supabaseAdmin
        .from("brand_kit_object_associations")
        .select("source_type, source_id, target_type, target_id")
        .eq("brand_kit_id", brandKitId)
        .in("source_type", ["customer", "company_icp"])
        .in("target_type", ["customer", "company_icp"])),
  ]);
  let weights = normalizeFitWeights(null);
  if (kit?.user_id) {
    const ownerId = kit.user_id;
    const owner = await optional<{ fit_weights?: unknown } | null>(() =>
      supabaseAdmin.from("profiles").select("fit_weights").eq("id", ownerId).maybeSingle());
    weights = normalizeFitWeights(owner?.fit_weights ?? null);
  }
  const linkedIcps = new Map<string, string[]>();
  for (const l of (links ?? []) as Array<{ source_type: string; source_id: string; target_type: string; target_id: string }>) {
    const pair = l.source_type === "customer" && l.target_type === "company_icp"
      ? [l.source_id, l.target_id]
      : l.source_type === "company_icp" && l.target_type === "customer"
      ? [l.target_id, l.source_id]
      : null;
    if (pair) linkedIcps.set(pair[0], [...(linkedIcps.get(pair[0]) ?? []), pair[1]]);
  }

  // Jev judges every customer x ICP pair; cached judgments are reused when
  // neither card changed, so weight changes cost no model call.
  const cache = new Map<string, CachedJudgment>();
  for (const c of customers as FitRow[]) {
    for (const [icpId, j] of Object.entries(c.fit_factors?.pairs ?? {})) cache.set(`${c.id}:${icpId}`, j);
  }
  const pairs = (customers as FitRow[]).flatMap((c) =>
    (companyIcps as FitRow[]).map((icp) => ({ customer: c, icp })));
  const judgments = await judgeImpl(
    { apiKey: options.apiKey ?? jevApiKeyFromEnv(), fetchImpl: options.fetchImpl },
    pairs,
    cache,
  );

  const writes: Array<{ id: string; next: FitColumns & { fit_factors?: unknown } }> = [];
  let unchanged = 0;
  let unjudged = 0;

  for (const row of rows) {
    if (row.profile_kind === COMPANY_ICP_KIND) {
      const next = computeIcpFitFromJudgments(row.id, customers, judgments, scoredAt, weights);
      if (!next) { unjudged++; continue; }
      if (sameFit(row, next)) unchanged++;
      else writes.push({ id: row.id, next });
      continue;
    }
    const result = computeCustomerFitFromJudgments(
      row.id, companyIcps, judgments, scoredAt, weights, linkedIcps.get(row.id) ?? []);
    if (!result) { unjudged++; continue; }
    const pairCache: Record<string, CachedJudgment> = {};
    for (const icp of companyIcps) {
      const j = judgments.get(`${row.id}:${icp.id}`);
      if (j && icp.id) pairCache[icp.id] = j;
    }
    const fitFactors = {
      method: "jev",
      pairs: pairCache,
      matched: result.matched ? explainJudgment(result.matched, weights) : null,
    };
    const cacheChanged = JSON.stringify(row.fit_factors?.pairs ?? {}) !== JSON.stringify(pairCache);
    if (sameFit(row, result.fit) && !cacheChanged) unchanged++;
    else writes.push({ id: row.id, next: { ...result.fit, fit_factors: fitFactors } });
  }

  let updated = 0;
  for (const { id, next } of writes) {
    // Updated one row at a time rather than batched: an upsert would need every
    // NOT NULL column of the table restated, and getting one wrong would
    // overwrite real data. At 16 rows worst case the round trips are affordable
    // and the blast radius of a mistake is one fit block.
    const { error: writeError } = await supabaseAdmin.from(TABLE).update(next).eq("id", id);
    if (writeError) {
      if (isMissingFitColumns(writeError)) return { updated, unchanged, notMigrated: true };
      // Report the writes that did land, so a partial failure is legible. The
      // rows not reached keep their previous block and read as stale.
      return { updated, unchanged, error: `write failed on ${id}: ${writeError.message}` };
    }
    updated++;
  }

  return { updated, unchanged, unjudged };
}

/**
 * Call after any write to a company profile.
 *
 * Deliberately swallows its own failure into the result rather than throwing: a
 * fit score is derived data, and failing a customer create because a rescore
 * could not complete would be the wrong trade. The row is left stale, which the
 * UI shows and the next write repairs.
 *
 * Callers should surface `result.error` in their log line so a persistent
 * failure is visible rather than silently eventual.
 */
export async function recomputeKitFitSafely(
  // deno-lint-ignore no-explicit-any
  supabaseAdmin: any,
  brandKitId: string,
): Promise<FanoutResult> {
  try {
    return await recomputeKitFit(supabaseAdmin, brandKitId);
  } catch (e) {
    return { updated: 0, unchanged: 0, error: e instanceof Error ? e.message : String(e) };
  }
}

export { CUSTOMER_KIND, COMPANY_ICP_KIND };
