/**
 * Keeps `brand_kits.color_details` in step with the flat colour columns.
 *
 * `color_details` is the canonical colour store: exports, the completeness
 * check and content generators all read it, in the shape
 * `role -> { name?, light?: { hex, description, useWhen }, dark?: { ... } }`.
 * The flat columns (`primary_color`, `link_color`, `custom_1_color`, ...)
 * MIRROR `color_details.<role>.light.hex`. A writer that touches only the
 * flat columns leaves the canonical value stale (D-20261015-09), so every
 * such writer runs its flat updates through `mirrorFlatColorsIntoDetails`.
 *
 * Imported by the MCP server (`update_brand_kit_visuals`) and by the frontend
 * visual identity wizard, so both write the same shape. Keep it free of
 * imports: the frontend bundles this file directly.
 */

export interface ColorModeEntry {
  hex: string;
  description?: string;
  useWhen?: string;
}

export interface ColorDetailEntry {
  name?: string;
  light?: ColorModeEntry;
  dark?: ColorModeEntry;
}

export type ColorDetailsMap = Record<string, ColorDetailEntry>;

/** Flat colour column -> `color_details` role. */
export const FLAT_COLOR_COLUMN_ROLES: Readonly<Record<string, string>> = {
  primary_color: "primary",
  secondary_color: "secondary",
  accent_color: "accent",
  background_color: "background",
  text_primary_color: "text_primary",
  text_secondary_color: "text_secondary",
  link_color: "link",
  custom_1_color: "custom_1",
  custom_2_color: "custom_2",
  custom_3_color: "custom_3",
  custom_4_color: "custom_4",
};

/** Flat custom-slot name column -> `color_details` role. */
export const FLAT_COLOR_NAME_ROLES: Readonly<Record<string, string>> = {
  custom_1_name: "custom_1",
  custom_2_name: "custom_2",
  custom_3_name: "custom_3",
  custom_4_name: "custom_4",
};

function cloneDetails(existing: unknown): ColorDetailsMap {
  if (!existing || typeof existing !== "object" || Array.isArray(existing)) return {};
  return JSON.parse(JSON.stringify(existing)) as ColorDetailsMap;
}

/**
 * Applies flat colour column updates to a copy of `existing` color_details.
 *
 * - A non-empty hex sets `<role>.light.hex`, keeping that entry's existing
 *   description and useWhen, its dark variant and every unrelated role.
 * - `null` or `""` clears `<role>.light`; the role is dropped when no hex
 *   remains in either mode (the same rule the overview editor applies).
 * - A custom slot name sets `<role>.name` when the role has an entry.
 *
 * Returns `null` when `flat` carries no colour column, so callers can skip
 * writing `color_details` entirely.
 */
export function mirrorFlatColorsIntoDetails(
  existing: unknown,
  flat: Record<string, unknown>,
): ColorDetailsMap | null {
  const touched = Object.keys(flat).some(
    (key) => flat[key] !== undefined && (key in FLAT_COLOR_COLUMN_ROLES || key in FLAT_COLOR_NAME_ROLES),
  );
  if (!touched) return null;

  const details = cloneDetails(existing);

  for (const [column, role] of Object.entries(FLAT_COLOR_COLUMN_ROLES)) {
    if (!(column in flat) || flat[column] === undefined) continue;
    const value = flat[column];
    const hex = typeof value === "string" ? value.trim() : "";
    if (hex) {
      const entry = details[role] ?? {};
      entry.light = { description: "", useWhen: "", ...(entry.light ?? {}), hex };
      details[role] = entry;
    } else if (details[role]) {
      delete details[role].light;
      if (!details[role].dark?.hex) delete details[role];
    }
  }

  for (const [column, role] of Object.entries(FLAT_COLOR_NAME_ROLES)) {
    if (!(column in flat) || flat[column] === undefined) continue;
    if (!details[role]) continue;
    const value = flat[column];
    details[role].name = typeof value === "string" ? value : "";
  }

  return details;
}
