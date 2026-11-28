/**
 * Safe writes to the single-row kit sections (core, personality, expression,
 * governance).
 *
 * Every section handler builds its incoming fields, then calls
 * `writeSection`. That function applies the card-list and object rules from
 * `_shared/card-ops.ts` against the row as it is at write time, and writes
 * with an optimistic guard on `updated_at`: if another writer changed the row
 * between this read and this write, nothing is written, the row is re-read
 * and the same operations are re-applied to it. Two agents adding a card at
 * the same time therefore both land; neither overwrites the other.
 *
 * Contract (plan decisions 2026-11-07):
 *   - list fields take `{ add, update, archive, restore }` or a whole list;
 *     a whole list that drops an active card is refused for that field;
 *   - object fields merge (sent keys written, omitted keys kept);
 *   - a refused or rejected field does not block the other fields;
 *   - nothing is ever removed from a list.
 */
import {
  activeCards,
  activeTexts,
  applyListOps,
  applyWholeList,
  cardListSpec,
  CARD_LISTS,
  droppedKeys,
  isListOps,
  mergeObject,
  cardText,
  type Rejection,
} from "./card-ops.ts";

export type SectionTable =
  | "brand_kit_core"
  | "brand_kit_personality"
  | "brand_kit_expression"
  | "brand_kit_governance";

/** Object columns that merge, and how many levels deep. */
export const OBJECT_FIELDS: Record<SectionTable, Record<string, number>> = {
  brand_kit_core: { brand_story: 1, storytelling_elements: 1, industry_classification: 2 },
  brand_kit_personality: {},
  // voice_archetypes merges slot by slot in the expression handler (a new
  // archetype_id replaces its slot; the same one merges into it).
  brand_kit_expression: { tone_of_voice: 1, tone_dimensions: 1 },
  brand_kit_governance: { disclosure_statements: 3, writing_constraints: 1 },
};

export function listFieldsOf(table: SectionTable): string[] {
  return Object.keys(CARD_LISTS).filter((k) => k.startsWith(`${table}.`)).map((k) => k.slice(table.length + 1));
}

export interface FieldReport {
  mode: "ops" | "list" | "merge";
  added?: string[];
  updated?: Array<{ id: string; fields: string[] }>;
  archived?: string[];
  restored?: string[];
  kept_keys?: string[];
  cleared_keys?: string[];
}

export interface ShapedWrite {
  /** Columns to write. Empty when nothing changes. */
  updateData: Record<string, unknown>;
  /** What happened to each list or object field that was sent. */
  fields: Record<string, FieldReport>;
  /** Field-level rejections. These fields (or these parts of them) were not written. */
  rejected: Array<Rejection & { field_name: string }>;
  /** Whole-list writes that would have dropped cards, per field. Not written. */
  refused: Record<string, Array<{ id: string; text: string }>>;
}

export interface ShapeContext {
  now: string;
  actor?: string | null;
}

/**
 * Turn incoming section fields into the columns to write, given the stored
 * row. Fields that are neither card lists nor merging objects pass through.
 */
export function shapeSectionWrite(
  table: SectionTable,
  row: Record<string, unknown> | null,
  incoming: Record<string, unknown>,
  ctx: ShapeContext,
): ShapedWrite {
  const out: ShapedWrite = { updateData: {}, fields: {}, rejected: [], refused: {} };
  const lists = new Set(listFieldsOf(table));
  const objects = OBJECT_FIELDS[table];

  for (const [field, value] of Object.entries(incoming)) {
    if (value === undefined) continue;
    const stored = row?.[field];

    if (lists.has(field)) {
      const spec = cardListSpec(`${table}.${field}`);
      if (isListOps(value)) {
        const r = applyListOps(stored, value, spec, ctx);
        out.rejected.push(...r.rejected.map((x) => ({ ...x, field_name: field })));
        out.fields[field] = { mode: "ops", added: r.added, updated: r.updated, archived: r.archived, restored: r.restored };
        if (!r.unchanged) out.updateData[field] = r.cards;
        continue;
      }
      if (Array.isArray(value)) {
        const r = applyWholeList(stored, value, spec, ctx);
        out.rejected.push(...r.rejected.map((x) => ({ ...x, field_name: field })));
        if (r.refused) {
          out.refused[field] = r.refused;
          continue;
        }
        out.fields[field] = { mode: "list", added: r.added, updated: r.updated };
        if (!r.unchanged) out.updateData[field] = r.cards;
        continue;
      }
      out.rejected.push({
        op: "list",
        field_name: field,
        reason: `${field} takes { add, update, archive, restore } or an array of cards. There is no delete; use archive.`,
      });
      continue;
    }

    if (field in objects) {
      if (value === null || typeof value !== "object" || Array.isArray(value)) {
        out.rejected.push({ op: "update", field_name: field, reason: `${field} must be an object; omitted keys are kept.` });
        continue;
      }
      const merged = mergeObject(stored, value, objects[field]);
      out.fields[field] = {
        mode: "merge",
        kept_keys: stored && typeof stored === "object" && !Array.isArray(stored)
          ? Object.keys(stored).filter((k) => !(k in (value as Record<string, unknown>)))
          : [],
        cleared_keys: droppedKeys(stored, merged),
      };
      if (JSON.stringify(merged) !== JSON.stringify(stored ?? null)) out.updateData[field] = merged;
      continue;
    }

    out.updateData[field] = value;
  }
  return out;
}

/** The part of a shaped write a caller needs to see, for previews and results. */
export function writeReport(shaped: ShapedWrite): Record<string, unknown> {
  const report: Record<string, unknown> = {};
  if (Object.keys(shaped.fields).length) report.fields = shaped.fields;
  if (shaped.rejected.length) report.rejected = shaped.rejected;
  if (Object.keys(shaped.refused).length) {
    report.refused = shaped.refused;
    report.refused_note =
      "These list writes would have removed cards, so they were not written. To change one card send { update: [{ id, ...fields }] }; to add send { add: [...] }; to retire one send { archive: [id] }.";
  }
  return report;
}

// deno-lint-ignore no-explicit-any
type Admin = any;

export interface WriteOutcome {
  row: Record<string, unknown> | null;
  before: Record<string, unknown> | null;
  shaped: ShapedWrite;
  written: boolean;
  attempts: number;
}

/**
 * Read the row, shape the write against it, and write only if the row has
 * not changed since it was read. Retries a lost race up to `maxAttempts`.
 *
 * `shape` may return an error result (a tool error) to stop the write.
 */
export async function writeSection(
  admin: Admin,
  table: SectionTable,
  brandKitId: string,
  shape: (row: Record<string, unknown> | null) => ShapedWrite | { error: unknown },
  opts: { dryRun?: boolean; maxAttempts?: number } = {},
): Promise<WriteOutcome | { error: unknown }> {
  const maxAttempts = opts.maxAttempts ?? 3;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const { data: row, error: readError } = await admin.from(table).select("*").eq("brand_kit_id", brandKitId).maybeSingle();
    if (readError) return { error: { message: readError.message, code: "db_error" } };
    const shaped = shape(row ?? null);
    if ("error" in shaped) return shaped;
    if (opts.dryRun || Object.keys(shaped.updateData).length === 0) {
      return { row: row ?? null, before: row ?? null, shaped, written: false, attempts: attempt };
    }

    if (!row) {
      const { data, error } = await admin.from(table).insert({ brand_kit_id: brandKitId, ...shaped.updateData }).select("*").maybeSingle();
      if (!error) return { row: data, before: null, shaped, written: true, attempts: attempt };
      // Another writer created the row first: re-read and re-apply.
      if (error.code === "23505") continue;
      return { error: { message: error.message, code: "db_error" } };
    }

    let q = admin.from(table).update(shaped.updateData).eq("brand_kit_id", brandKitId);
    q = row.updated_at == null ? q.is("updated_at", null) : q.eq("updated_at", row.updated_at);
    const { data, error } = await q.select("*").maybeSingle();
    if (error) return { error: { message: error.message, code: "db_error" } };
    if (data) return { row: data, before: row, shaped, written: true, attempts: attempt };
    // Zero rows matched: the row changed since it was read. Loop re-reads it.
  }
  return {
    error: {
      message: `Another write to ${table} kept landing first; nothing was written after ${maxAttempts} attempts. Retry the call.`,
      code: "stale_version",
      retryable: true,
    },
  };
}

/**
 * Read-side counterpart: every card list in the row comes back as active
 * cards with ids (archived cards hidden, legacy strings shown as cards).
 * Apply it before any other read normalizer, so archived cards are removed
 * before a normalizer that rebuilds items could drop the archive flag.
 */
export function withActiveCards<T extends Record<string, unknown> | null | undefined>(table: SectionTable, row: T): T {
  if (!row || typeof row !== "object") return row;
  const out: Record<string, unknown> = { ...row };
  for (const field of listFieldsOf(table)) {
    if (field in out) out[field] = activeCards(out[field], cardListSpec(`${table}.${field}`));
  }
  return out as T;
}

/** The four section tables, keyed by the row names prompt builders use. */
export const SECTION_TABLE_BY_KEY = {
  core: "brand_kit_core",
  personality: "brand_kit_personality",
  expression: "brand_kit_expression",
  governance: "brand_kit_governance",
} as const;

/**
 * For readers outside the MCP server (prompt builders, exports): apply
 * withActiveCards to each section row a function fetched, by section key.
 * Unknown keys pass through.
 */
export function withActiveCardsAll<T extends Record<string, unknown>>(rows: T): T {
  const out: Record<string, unknown> = { ...rows };
  for (const [key, table] of Object.entries(SECTION_TABLE_BY_KEY)) {
    if (out[key] && typeof out[key] === "object") out[key] = withActiveCards(table, out[key] as Record<string, unknown>);
  }
  return out as T;
}

/** The active entries of one list as plain text, e.g. for a prompt line. */
export function listTexts(table: SectionTable, field: string, value: unknown): string[] {
  return activeTexts(value, cardListSpec(`${table}.${field}`));
}

/**
 * For prompt text: active cards with ids, archive keys and older text keys
 * removed, and a card that is only its text reduced to that text. A prompt
 * then carries the brand's words, not UUIDs, at the fewest tokens.
 */
export function withPromptCards<T>(table: SectionTable, row: T): T {
  if (!row || typeof row !== "object") return row;
  const out: Record<string, unknown> = withActiveCards(table, row as Record<string, unknown>);
  const serverKeys = new Set(["id", "archived_at", "archived_by"]);
  for (const field of listFieldsOf(table)) {
    if (!(field in out)) continue;
    const spec = cardListSpec(`${table}.${field}`);
    const aliases = new Set(spec.textAliases ?? []);
    out[field] = activeCards(out[field], spec).flatMap((card): unknown[] => {
      const text = cardText(card, spec);
      const extra = Object.entries(card).filter(([k, v]) =>
        !serverKeys.has(k) && k !== spec.textKey && !aliases.has(k) && v !== null && v !== undefined && v !== ""
      );
      if (extra.length === 0) return text.trim() ? [text] : [];
      return [{ [spec.textKey]: text, ...Object.fromEntries(extra) }];
    });
  }
  return out as T;
}

/**
 * Append incoming entries to a stored list as new cards, skipping any whose
 * text already exists among the active cards (case-insensitive). For writers
 * that add to a list (gap fill, accepted proposals) rather than edit it.
 * Never removes or rewrites an existing card.
 */
export function appendCards(table: SectionTable, field: string, stored: unknown, incoming: unknown, ctx: ShapeContext): { cards: unknown[]; added: string[]; rejected: Rejection[] } {
  const spec = cardListSpec(`${table}.${field}`);
  const items = Array.isArray(incoming) ? incoming : incoming == null ? [] : [incoming];
  const existing = new Set(activeCards(stored, spec).map((c) => cardText(c, spec).trim().toLowerCase()));
  const add: unknown[] = [];
  for (const item of items) {
    const text = cardText(item, spec).trim().toLowerCase();
    if (!text || existing.has(text)) continue;
    existing.add(text);
    // Drop any id the source carried: these are new cards in this list.
    add.push(typeof item === "string" ? item : (({ id: _id, archived_at: _a, archived_by: _b, ...rest }) => rest)(item as Record<string, unknown>));
  }
  const r = applyListOps(stored, { add }, spec, ctx);
  return { cards: r.cards, added: r.added, rejected: r.rejected };
}

/**
 * For writers that fill gaps (gap fill, onboarding): card-list fields are
 * appended with appendCards (new cards only, existing ones untouched),
 * objects merge, scalars are written. Never drops or rewrites a card.
 */
export function shapeAppendWrite(
  table: SectionTable,
  row: Record<string, unknown> | null,
  incoming: Record<string, unknown>,
  ctx: ShapeContext,
): ShapedWrite {
  const lists = new Set(listFieldsOf(table));
  const rest: Record<string, unknown> = {};
  const appended: Record<string, unknown> = {};
  const fields: Record<string, FieldReport> = {};
  const rejected: ShapedWrite["rejected"] = [];
  for (const [field, value] of Object.entries(incoming)) {
    if (value === undefined) continue;
    if (!lists.has(field)) {
      rest[field] = value;
      continue;
    }
    const r = appendCards(table, field, row?.[field], value, ctx);
    rejected.push(...r.rejected.map((x) => ({ ...x, field_name: field })));
    fields[field] = { mode: "ops", added: r.added };
    if (r.added.length || JSON.stringify(r.cards) !== JSON.stringify(row?.[field] ?? null)) appended[field] = r.cards;
  }
  const shaped = shapeSectionWrite(table, row, rest, ctx);
  return {
    updateData: { ...shaped.updateData, ...appended },
    fields: { ...shaped.fields, ...fields },
    rejected: [...shaped.rejected, ...rejected],
    refused: shaped.refused,
  };
}
