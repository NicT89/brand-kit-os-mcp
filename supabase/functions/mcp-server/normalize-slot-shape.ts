/**
 * Deno-side mirror of src/features/brand-kit/expression/style-dialog/normalizeSlotShape.ts.
 * Coerces legacy slot key shapes into canonical `slot_1 … slot_5`.
 *
 * Accepts:
 *   - { slot_1, slot_2, ... }                              (canonical)
 *   - { verbal_style_1, ... } or { visual_style_1, ... }   (legacy per-prefix)
 *   - { name, ... }                                        (flat single template → slot_1)
 */
export type SlotShapePrefix = "visual_style" | "verbal_style";

function looksLikeTemplate(obj: Record<string, unknown>): boolean {
  return (
    "name" in obj ||
    "aesthetic" in obj ||
    "sentence_structure" in obj ||
    "photography" in obj ||
    "grammar_preferences" in obj
  );
}

export function normalizeSlotShapeForWrite(
  raw: unknown,
  prefix: SlotShapePrefix,
): Record<string, unknown> {
  if (!raw || typeof raw !== "object") return {};
  const source = raw as Record<string, unknown>;

  const out: Record<string, unknown> = {};
  let hasAny = false;
  for (let i = 1; i <= 5; i++) {
    const canonical = source[`slot_${i}`];
    const legacy = source[`${prefix}_${i}`];
    const value = canonical ?? legacy;
    if (value !== undefined && value !== null) {
      out[`slot_${i}`] = value;
      hasAny = true;
    }
  }

  if (!hasAny && looksLikeTemplate(source)) {
    out.slot_1 = source;
  }

  return out;
}

/**
 * Guard against the write path silently destroying a populated style column.
 *
 * `normalizeSlotShapeForWrite` returns `{}` for any object whose keys it does
 * not recognize — no `slot_N`, no legacy `{prefix}_N`, and none of the five
 * sentinel keys `looksLikeTemplate` checks. The upsert handler assigns that
 * result unconditionally, so `{}` overwrites all five stored slots.
 *
 * Two realistic payloads hit this. A partial edit (`{ vocabulary_level: "…" }`)
 * carries no sentinel key. So does a visual payload built from the documented
 * template (`{ color_usage, layout }`) — the visual template documents eleven
 * keys while the sentinel list covers five. Both used to wipe the column and
 * report success.
 *
 * An explicitly empty payload is left alone: `{}` in, `{}` out is a deliberate
 * clear, not an unrecognized shape.
 *
 * Kept next to the normalizer rather than in the handler so the upsert and the
 * preview cannot drift apart on what counts as destructive.
 */
export function isDestructiveSlotNormalization(
  raw: unknown,
  normalized: Record<string, unknown>,
): boolean {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  if (Object.keys(raw as Record<string, unknown>).length === 0) return false;
  return Object.keys(normalized).length === 0;
}

function asSlotRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

/**
 * True when the payload explicitly nulls at least one slot.
 *
 * `{ "slot_1": null }` normalizes to `{}`: the slot is dropped and nothing
 * replaces it. `isDestructiveSlotNormalization` cannot tell that apart from an
 * unrecognized shape, because both produce an empty result from a non-empty
 * payload. Callers must therefore check this first, or the documented
 * single-slot clear is rejected before the merge ever runs.
 */
export function hasExplicitSlotClear(raw: unknown, prefix: SlotShapePrefix): boolean {
  const source = asSlotRecord(raw);
  for (let i = 1; i <= 5; i++) {
    const key = `slot_${i}`;
    const legacyKey = `${prefix}_${i}`;
    if (key in source && source[key] === null) return true;
    if (legacyKey in source && source[legacyKey] === null) return true;
  }
  return false;
}

/**
 * Merge an incoming style payload over the stored slots, slot by slot.
 *
 * `normalizeSlotShapeForWrite` returns only the slots the payload mentions.
 * The upsert handler assigned that object straight onto the JSONB column, so
 * a caller sending `{ slot_2: {…} }` replaced the whole column and silently
 * deleted a populated `slot_1` — while the tool schema promised the opposite
 * ("only the slots you include are written"). This makes the promise true.
 *
 * `isDestructiveSlotNormalization` did not catch it: that guard only fires
 * when normalization yields `{}`, and `{ slot_2 }` normalizes to a perfectly
 * valid one-slot object. The two guards cover different failures and both are
 * needed.
 *
 * Semantics:
 *   - A slot present in the payload overwrites that stored slot.
 *   - A slot absent from the payload is carried through untouched.
 *   - `slot_N: null` (explicit) clears that one slot.
 *   - `{}` clears the whole column, matching the documented deliberate reset.
 *
 * A flat single-template payload still lands on `slot_1` via the normalizer,
 * so it overwrites `slot_1` and leaves `slot_2 … slot_5` alone.
 */
export function mergeSlotShapeForWrite(
  stored: unknown,
  raw: unknown,
  prefix: SlotShapePrefix,
): Record<string, unknown> {
  const source = asSlotRecord(raw);
  // An explicit `{}` is a deliberate clear, not a no-op merge.
  if (Object.keys(source).length === 0) return {};

  const incoming = normalizeSlotShapeForWrite(raw, prefix);
  const storedSlots = asSlotRecord(stored);

  const out: Record<string, unknown> = {};
  for (let i = 1; i <= 5; i++) {
    const key = `slot_${i}`;
    const legacyKey = `${prefix}_${i}`;

    // Explicit null on either spelling clears the slot rather than keeping it.
    if ((key in source && source[key] === null) || (legacyKey in source && source[legacyKey] === null)) {
      continue;
    }
    if (incoming[key] !== undefined) {
      out[key] = incoming[key];
      continue;
    }
    const kept = storedSlots[key];
    if (kept !== undefined && kept !== null) out[key] = kept;
  }
  return out;
}
