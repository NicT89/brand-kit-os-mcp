/**
 * Short, stable fingerprint of a persisted row.
 *
 * Attached to every write response so a caller can tell "success: true" apart
 * from "success: true AND the value is actually in the database" without
 * paying for a full re-read: fingerprint the row you sent, compare it to the
 * one that comes back, and a mismatch means something downstream dropped a
 * field.
 */

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") {
    const src = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(src).sort()) out[key] = stable(src[key]);
    return out;
  }
  return value;
}

/** 32-bit FNV-1a of the stably-serialized value, hex encoded. */
export function fingerprint(value: unknown): string {
  const json = JSON.stringify(stable(value) ?? null);
  let hash = 0x811c9dc5;
  for (let i = 0; i < json.length; i++) {
    hash ^= json.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/** Which of the requested fields actually came back with a value. */
export function summarizeFields(row: Record<string, unknown> | null | undefined) {
  if (!row || typeof row !== "object") return null;
  const populated: string[] = [];
  const empty: string[] = [];
  for (const [key, value] of Object.entries(row)) {
    const has = Array.isArray(value)
      ? value.length > 0
      : value && typeof value === "object"
      ? Object.keys(value as Record<string, unknown>).length > 0
      : value !== null && value !== undefined && value !== "";
    (has ? populated : empty).push(key);
  }
  return { fields_with_values: populated, fields_empty: empty };
}
