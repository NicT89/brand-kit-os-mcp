/**
 * Card lists: stable ids, operation-based writes, field-level partial success.
 *
 * A "card list" is a JSONB array column on a single-row kit section, such as
 * governance.behavioral_constraints or personality.brand_values. Each card is
 * an object with a stable `id` (a UUID, unique within its list, never reused).
 *
 * The write contract (plan decisions, 2026-11-07):
 *   - An agent says what changes, not what the list should look like:
 *     `{ add, update, archive, restore }`. Adding needs no prior read; editing
 *     needs the card's id and only the fields sent change.
 *   - Nothing is deleted. Archive sets `archived_at`; restore clears it. The
 *     card keeps its id and position, so its history stays attached.
 *   - One bad field does not sink the card: valid fields are written and each
 *     invalid one is reported in `rejected`.
 *   - A whole-list payload is still accepted, but only if every active stored
 *     card is present in it. A payload that would drop a card is refused and
 *     the refusal names the cards it would have lost.
 *   - Object fields (brand_story, voice_archetypes, ...) merge: sent keys are
 *     written, omitted keys are kept, null clears one key, and nested objects
 *     merge one level deeper.
 *
 * Plain-string entries are legacy. `normalizeList` turns each into a card,
 * keyed by the list's primary text field, with a fresh id. Readers should use
 * `activeCards` and `cardText`, which accept both shapes, so a list reads the
 * same before and after it is backfilled.
 *
 * This module is pure (no I/O, no Supabase client) so it can be tested
 * without an environment and shared by every edge function.
 */

export type Card = Record<string, unknown> & { id: string };

type FieldKind = "string" | "string_array" | "boolean";

interface FieldSpec {
  kind: FieldKind;
  /** Allowed values, for drop-down fields. */
  options?: readonly string[];
  /** Maximum length for strings (and each array item). */
  max?: number;
}

export interface CardListSpec {
  /** The field that carries the card's main text. Plain strings convert to it. */
  textKey: string;
  /**
   * Older keys some stored cards use for their main text (live data,
   * 2026-11-07: `{promise}`, `{trait}`, `{rule}`, `{constraint}`). Readers
   * accept them; the backfill moves the value to `textKey`.
   */
  textAliases?: readonly string[];
  /** Fields a write may set. Anything else is rejected, never silently dropped. */
  fields: Record<string, FieldSpec>;
  /** Values a newly added card gets when the caller does not send them. */
  defaults?: Record<string, unknown>;
}

const TEXT = { kind: "string", max: 4000 } as const;
const SHORT = { kind: "string", max: 500 } as const;
const TAGS = { kind: "string_array", max: 100 } as const;

export const NEGATIVE_DIRECTORY_CATEGORIES = [
  "marketing_speak",
  "pretentious",
  "sales_language",
  "jargon",
  "offensive",
  "other",
] as const;

export const DRIFT_PROMPT_CATEGORIES = ["tone", "content", "style", "ethics", "custom"] as const;

/** Every card list on the single-row sections, keyed by `table.column`. */
export const CARD_LISTS: Record<string, CardListSpec> = {
  "brand_kit_governance.negative_directory": {
    textKey: "term",
    fields: {
      term: SHORT,
      category: { kind: "string", options: NEGATIVE_DIRECTORY_CATEGORIES },
      platform_context: SHORT,
      // The app editor stores the camelCase spelling; accept it so a card it
      // wrote can be sent back unchanged without a false rejection.
      platformContext: SHORT,
      reason: TEXT,
      source: SHORT,
      // Rule owner (Xurrent B7): an operator rule applies across the operator's kits.
      owner: { kind: "string", options: ["brand", "operator"] },
    },
    // What the old whole-list normalizer filled in, kept so adds read the same.
    defaults: { category: "other", source: "mcp_import" },
  },
  "brand_kit_governance.drift_prevention_prompts": {
    textKey: "prompt",
    fields: {
      prompt: TEXT,
      category: { kind: "string", options: DRIFT_PROMPT_CATEGORIES },
      source: SHORT,
    },
  },
  "brand_kit_governance.behavioral_constraints": {
    textKey: "text",
    textAliases: ["rule", "constraint"],
    fields: { text: TEXT, severity: SHORT },
  },
  "brand_kit_governance.usage_guidelines": { textKey: "text", fields: { text: TEXT } },
  "brand_kit_personality.personality_traits": {
    textKey: "title",
    textAliases: ["trait"],
    fields: { title: SHORT, description: TEXT, tags: TAGS, but_not: SHORT, example: TEXT, strength: SHORT },
  },
  "brand_kit_personality.brand_values": { textKey: "name", fields: { name: SHORT, description: TEXT } },
  "brand_kit_personality.brand_principles": {
    textKey: "name",
    fields: { name: SHORT, action: TEXT, tags: TAGS, use_case: TEXT },
  },
  "brand_kit_personality.brand_moods": {
    textKey: "name",
    fields: { name: SHORT, emotional_description: TEXT, visual_descriptor: TEXT, associated_tone: SHORT },
  },
  "brand_kit_core.brand_promises": {
    textKey: "title",
    textAliases: ["promise"],
    fields: { title: SHORT, description: TEXT, category: SHORT },
  },
  "brand_kit_core.taglines": {
    textKey: "tagline",
    textAliases: ["text"],
    fields: { tagline: SHORT, use_when: SHORT, context: SHORT, isPrimary: { kind: "boolean" } },
  },
  "brand_kit_expression.preferred_terminology": {
    textKey: "term",
    fields: { term: SHORT, instead_of: TAGS, description: TEXT },
  },
};

/** Keys the server owns. A caller can never set them through add or update. */
const SERVER_KEYS = new Set(["id", "archived_at", "archived_by"]);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

export function cardListSpec(key: string): CardListSpec {
  const spec = CARD_LISTS[key];
  if (!spec) throw new Error(`Not a card list: ${key}`);
  return spec;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// ------------------------------------------------------------------ reading

/**
 * The cards of a stored list with ids, legacy strings converted, and
 * archived cards left out. Works on lists that were never backfilled: legacy
 * entries without an id get a deterministic placeholder (`legacy:<index>`)
 * that is never written back.
 */
export function activeCards(value: unknown, spec: CardListSpec): Card[] {
  if (!Array.isArray(value)) return [];
  const out: Card[] = [];
  value.forEach((item, index) => {
    const card = toCard(item, spec, () => `legacy:${index}`);
    if (card && !card.archived_at) out.push(card);
  });
  return out;
}

/** The main text of one entry, whether it is a legacy string or a card. */
export function cardText(item: unknown, spec: CardListSpec): string {
  if (typeof item === "string") return item;
  if (!isPlainObject(item)) return "";
  for (const k of [spec.textKey, ...(spec.textAliases ?? [])]) {
    if (typeof item[k] === "string") return item[k] as string;
  }
  return "";
}

/** The active entries of a list as plain text, for prompt builders. */
export function activeTexts(value: unknown, spec: CardListSpec): string[] {
  return activeCards(value, spec).map((c) => cardText(c, spec)).filter((t) => t.trim() !== "");
}

/**
 * A slim index for agents: id plus the first `chars` characters of the text.
 * Enough to pick a card to edit without loading every card's full body.
 */
export function cardIndex(value: unknown, spec: CardListSpec, chars = 80): Array<{ id: string; text: string }> {
  return activeCards(value, spec).map((c) => {
    const text = cardText(c, spec);
    return { id: c.id, text: text.length > chars ? `${text.slice(0, chars)}…` : text };
  });
}

function toCard(item: unknown, spec: CardListSpec, makeId: () => string): Card | null {
  if (typeof item === "string") {
    if (item.trim() === "") return null;
    return { id: makeId(), [spec.textKey]: item };
  }
  if (!isPlainObject(item)) return null;
  const card = (isUuid(item.id) ? { ...item } : { ...item, id: makeId() }) as Card;
  // Readers see one shape: an older text key is shown under the standard one.
  if (typeof card[spec.textKey] !== "string") {
    const alias = (spec.textAliases ?? []).find((k) => typeof card[k] === "string");
    if (alias) {
      card[spec.textKey] = card[alias];
      delete card[alias];
    }
  }
  return card;
}

// ------------------------------------------------------------------ backfill

export interface NormalizeReport {
  converted_strings: number;
  text_key_moved: number;
  ids_added: number;
  ids_replaced: number;
  dropped_empty: number;
}

/**
 * Give every entry a stable UUID and convert legacy strings to cards. Keeps
 * existing UUIDs, replaces non-UUID ids (e.g. the duplicated `dp-1`), keeps
 * order, and changes nothing else. Running it twice is a no-op.
 */
export function normalizeList(
  value: unknown,
  spec: CardListSpec,
  newId: () => string = () => crypto.randomUUID(),
): { cards: Card[]; report: NormalizeReport; aliases: Map<string, string> } {
  const report: NormalizeReport = { converted_strings: 0, text_key_moved: 0, ids_added: 0, ids_replaced: 0, dropped_empty: 0 };
  // `legacy:<index>` (the placeholder activeCards hands out for an entry with
  // no id) -> the id this normalization gave it, so an agent that read a list
  // before it was backfilled can still address its cards.
  const aliases = new Map<string, string>();
  if (!Array.isArray(value)) return { cards: [], report, aliases };
  const seen = new Set<string>();
  const cards: Card[] = [];
  value.forEach((item, index) => {
    if (typeof item === "string") {
      if (item.trim() === "") {
        report.dropped_empty++;
        return;
      }
      report.converted_strings++;
      const id = newId();
      aliases.set(`legacy:${index}`, id);
      cards.push({ id, [spec.textKey]: item });
      return;
    }
    if (!isPlainObject(item)) {
      report.dropped_empty++;
      return;
    }
    let id = item.id;
    if (!isUuid(id) || seen.has(id as string)) {
      if (id === undefined) report.ids_added++;
      else report.ids_replaced++;
      id = newId();
      aliases.set(`legacy:${index}`, id as string);
    }
    seen.add(id as string);
    const card: Card = { ...item, id: id as string };
    if (typeof card[spec.textKey] !== "string") {
      const alias = (spec.textAliases ?? []).find((k) => typeof card[k] === "string");
      if (alias) {
        card[spec.textKey] = card[alias];
        delete card[alias];
        report.text_key_moved++;
      }
    }
    cards.push(card);
  });
  return { cards, report, aliases };
}

// ------------------------------------------------------------------ writing

export interface ListOps {
  add?: unknown[];
  update?: unknown[];
  archive?: unknown[];
  restore?: unknown[];
}

export interface Rejection {
  op: "add" | "update" | "archive" | "restore" | "list";
  index?: number;
  id?: string;
  field?: string;
  reason: string;
}

export interface OpsResult {
  cards: Card[];
  added: string[];
  updated: Array<{ id: string; fields: string[] }>;
  archived: string[];
  restored: string[];
  rejected: Rejection[];
  /** True when nothing would change: callers should skip the write. */
  unchanged: boolean;
}

export interface OpsContext {
  now: string;
  actor?: string | null;
  newId?: () => string;
}

const OP_KEYS = new Set(["add", "update", "archive", "restore"]);

/** True when a payload uses the operations form rather than a whole list. */
export function isListOps(value: unknown): value is ListOps {
  return isPlainObject(value) && Object.keys(value).length > 0 && Object.keys(value).every((k) => OP_KEYS.has(k));
}

/**
 * Validate the fields of one card payload. Returns the accepted subset and a
 * rejection per bad field, so a single bad value never sinks the others.
 */
export function validateFields(
  payload: Record<string, unknown>,
  spec: CardListSpec,
  op: Rejection["op"],
  where: { index?: number; id?: string },
): { accepted: Record<string, unknown>; rejected: Rejection[] } {
  const accepted: Record<string, unknown> = {};
  const rejected: Rejection[] = [];
  for (const [field, value] of Object.entries(payload)) {
    if (SERVER_KEYS.has(field)) {
      if (field !== "id") rejected.push({ op, ...where, field, reason: `${field} is set by the server; use archive or restore.` });
      continue;
    }
    const fieldSpec = spec.fields[field];
    if (!fieldSpec) {
      rejected.push({ op, ...where, field, reason: `Unknown field. Valid fields: ${Object.keys(spec.fields).join(", ")}.` });
      continue;
    }
    if (value === null) {
      if (field === spec.textKey) {
        rejected.push({ op, ...where, field, reason: `${field} is the card's main text and cannot be cleared; archive the card instead.` });
      } else {
        accepted[field] = null;
      }
      continue;
    }
    const problem = checkValue(value, fieldSpec);
    if (problem) rejected.push({ op, ...where, field, reason: problem });
    else accepted[field] = value;
  }
  return { accepted, rejected };
}

function checkValue(value: unknown, spec: FieldSpec): string | null {
  if (spec.kind === "boolean") return typeof value === "boolean" ? null : "Must be true or false.";
  if (spec.kind === "string") {
    if (typeof value !== "string") return "Must be a string.";
    if (spec.max && value.length > spec.max) return `Must be at most ${spec.max} characters.`;
    if (spec.options && !spec.options.includes(value)) return `Must be one of: ${spec.options.join(", ")}.`;
    return null;
  }
  if (!Array.isArray(value) || !value.every((v) => typeof v === "string")) return "Must be an array of strings.";
  if (spec.max && value.some((v) => (v as string).length > spec.max!)) return `Each item must be at most ${spec.max} characters.`;
  return null;
}

/**
 * Apply operations to a stored list. Never removes a card. Operations apply
 * in a fixed order: add, update, archive, restore. Each is independent: a
 * rejected operation does not stop the others.
 */
export function applyListOps(stored: unknown, ops: ListOps, spec: CardListSpec, ctx: OpsContext): OpsResult {
  const newId = ctx.newId ?? (() => crypto.randomUUID());
  const { cards: base, aliases } = normalizeList(stored, spec, newId);
  const cards = base.map((c) => ({ ...c }));
  const byId = new Map(cards.map((c) => [c.id, c]));
  for (const [alias, id] of aliases) byId.set(alias, byId.get(id)!);
  const result: OpsResult = { cards, added: [], updated: [], archived: [], restored: [], rejected: [], unchanged: true };

  for (const key of Object.keys(ops)) {
    const list = (ops as Record<string, unknown>)[key];
    if (list !== undefined && !Array.isArray(list)) {
      result.rejected.push({ op: key as Rejection["op"], reason: `${key} must be an array.` });
    }
  }
  const asArray = (v: unknown) => (Array.isArray(v) ? v : []);

  asArray(ops.add).forEach((raw, index) => {
    const payload = typeof raw === "string" ? { [spec.textKey]: raw } : raw;
    if (!isPlainObject(payload)) {
      result.rejected.push({ op: "add", index, reason: "Each card to add must be an object or a string." });
      return;
    }
    // Retried add: a caller-supplied id that already exists is a no-op.
    if (isUuid(payload.id) && byId.has(payload.id)) return;
    const { accepted, rejected } = validateFields(payload, spec, "add", { index });
    result.rejected.push(...rejected);
    const text = accepted[spec.textKey];
    if (typeof text !== "string" || text.trim() === "") {
      result.rejected.push({ op: "add", index, field: spec.textKey, reason: `${spec.textKey} is required to add a card.` });
      return;
    }
    const id = isUuid(payload.id) ? payload.id : newId();
    const card: Card = { id, ...(spec.defaults ?? {}), ...stripNulls(accepted) };
    cards.push(card);
    byId.set(id, card);
    result.added.push(id);
  });

  asArray(ops.update).forEach((raw, index) => {
    if (!isPlainObject(raw) || typeof raw.id !== "string") {
      result.rejected.push({ op: "update", index, reason: "Each update needs the card's id." });
      return;
    }
    const card = byId.get(raw.id);
    if (!card) {
      result.rejected.push({ op: "update", index, id: raw.id, reason: "No card with this id in this list." });
      return;
    }
    const { id: _id, ...fields } = raw;
    const { accepted, rejected } = validateFields(fields, spec, "update", { index, id: raw.id });
    result.rejected.push(...rejected);
    const changed: string[] = [];
    for (const [field, value] of Object.entries(accepted)) {
      if (value === null) {
        if (field in card) {
          delete card[field];
          changed.push(field);
        }
      } else if (JSON.stringify(card[field]) !== JSON.stringify(value)) {
        card[field] = value;
        changed.push(field);
      }
    }
    if (changed.length) result.updated.push({ id: card.id, fields: changed });
  });

  asArray(ops.archive).forEach((raw, index) => {
    const card = typeof raw === "string" ? byId.get(raw) : undefined;
    if (!card) {
      result.rejected.push({ op: "archive", index, id: typeof raw === "string" ? raw : undefined, reason: "No card with this id in this list." });
      return;
    }
    if (card.archived_at) return;
    card.archived_at = ctx.now;
    if (ctx.actor) card.archived_by = ctx.actor;
    result.archived.push(card.id);
  });

  asArray(ops.restore).forEach((raw, index) => {
    const card = typeof raw === "string" ? byId.get(raw) : undefined;
    if (!card) {
      result.rejected.push({ op: "restore", index, id: typeof raw === "string" ? raw : undefined, reason: "No card with this id in this list." });
      return;
    }
    if (!card.archived_at) return;
    delete card.archived_at;
    delete card.archived_by;
    result.restored.push(card.id);
  });

  // Normalizing a legacy list (strings, missing ids) is itself a change.
  result.unchanged = JSON.stringify(cards) === JSON.stringify(stored);
  return result;
}

/**
 * Accept a whole-list payload only when it removes nothing. Every active
 * stored card must appear (by id). Entries with a known id update that card
 * field by field; entries without one are added. Archived stored cards that
 * the payload omits are kept, archived.
 */
export function applyWholeList(stored: unknown, incoming: unknown[], spec: CardListSpec, ctx: OpsContext): OpsResult & { refused?: Array<{ id: string; text: string }> } {
  const newId = ctx.newId ?? (() => crypto.randomUUID());
  const { cards: base } = normalizeList(stored, spec, newId);
  const incomingIds = new Set(
    incoming.filter(isPlainObject).map((c) => c.id).filter((id): id is string => typeof id === "string"),
  );
  const missing = base.filter((c) => !c.archived_at && !incomingIds.has(c.id));
  if (missing.length) {
    return {
      cards: base,
      added: [],
      updated: [],
      archived: [],
      restored: [],
      unchanged: true,
      rejected: [{
        op: "list",
        reason: `This list write would remove ${missing.length} card(s). Nothing was written. ` +
          `Send changes as { add, update, archive } instead, or include every card shown in refused.`,
      }],
      refused: missing.map((c) => ({ id: c.id, text: cardText(c, spec).slice(0, 80) })),
    };
  }
  const known = new Set(base.map((c) => c.id));
  const add: unknown[] = [];
  const update: unknown[] = [];
  for (const item of incoming) {
    if (isPlainObject(item) && typeof item.id === "string" && known.has(item.id)) update.push(item);
    else add.push(item);
  }
  return applyListOps(base, { add, update }, spec, { ...ctx, newId });
}

function stripNulls(obj: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== null));
}

// ------------------------------------------------------------------ objects

/**
 * Merge a partial object over the stored one: sent keys are written, omitted
 * keys are kept, null clears a key. Plain-object values merge `depth` levels
 * deep (2 = e.g. voice_archetypes.primary.name). Arrays replace.
 */
export function mergeObject(stored: unknown, patch: unknown, depth = 2): unknown {
  if (!isPlainObject(patch)) return patch;
  const base: Record<string, unknown> = isPlainObject(stored) ? { ...stored } : {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) {
      delete base[key];
    } else if (depth > 1 && isPlainObject(value) && isPlainObject(base[key])) {
      base[key] = mergeObject(base[key], value, depth - 1);
    } else {
      base[key] = value;
    }
  }
  return base;
}

/** Keys present in `before` that `after` no longer has, as dotted paths. */
export function droppedKeys(before: unknown, after: unknown, prefix = ""): string[] {
  if (!isPlainObject(before)) return [];
  const out: string[] = [];
  const a = isPlainObject(after) ? after : {};
  for (const [k, v] of Object.entries(before)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (!(k in a)) out.push(path);
    else if (isPlainObject(v)) out.push(...droppedKeys(v, a[k], path));
  }
  return out;
}
