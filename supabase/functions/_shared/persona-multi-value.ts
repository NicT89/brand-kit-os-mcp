/**
 * Persona attributes that support multiple values (stored as string arrays in JSONB).
 * Legacy records may hold a single string, so all writes are normalized here.
 */
export const MULTI_VALUE_DEMOGRAPHIC_FIELDS = ["age_range", "income_level", "education"] as const;
export const MULTI_VALUE_PROFESSIONAL_FIELDS = ["industry", "company_size", "company_type"] as const;

const toArray = (value: unknown): string[] => {
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim());
  }
  if (typeof value === "string" && value.trim().length > 0) return [value.trim()];
  return [];
};

const normalizeObject = (value: unknown, keys: readonly string[]): unknown => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const record = { ...(value as Record<string, unknown>) };
  for (const key of keys) {
    if (record[key] !== undefined) record[key] = toArray(record[key]);
  }
  return record;
};

/** Coerce multi-value demographics/professional_context fields on a persona payload. */
export function normalizePersonaMultiValues<T extends Record<string, unknown>>(payload: T): T {
  const next: Record<string, unknown> = { ...payload };
  if (next.demographics !== undefined) {
    next.demographics = normalizeObject(next.demographics, MULTI_VALUE_DEMOGRAPHIC_FIELDS);
  }
  if (next.professional_context !== undefined) {
    next.professional_context = normalizeObject(next.professional_context, MULTI_VALUE_PROFESSIONAL_FIELDS);
  }
  return next as T;
}
