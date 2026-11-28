/**
 * The three built-in logo slots, and the rule that keeps writers in them.
 *
 * The Logos card always shows a Primary Logo, Favicon and OG Image slot, keyed
 * `logo`, `favicon` and `og_image` and mirrored to the matching `brand_kits`
 * column. A writer that spells the key differently (`og-image`,
 * `primary-logo`, a slugified label) does not fill the slot: it adds a second
 * card beside it. MCP did exactly that for NetVendor on 2026-10-23.
 *
 * The same alias list lives in SQL, in
 * `supabase/migrations/20261025000000_logo_slot_canonical_keys.sql`, as the
 * database backstop. `logo-slots.test.ts` fails if the two drift.
 */

export type LogoSlotKey = "logo" | "favicon" | "og_image";

export const LOGO_SLOTS: Record<LogoSlotKey, { label: string; brandKitField: string; sortOrder: number }> = {
  logo: { label: "Primary Logo", brandKitField: "logo_url", sortOrder: 0 },
  favicon: { label: "Favicon", brandKitField: "favicon_url", sortOrder: 1 },
  og_image: { label: "OG Image", brandKitField: "og_image_url", sortOrder: 2 },
};

/**
 * Normalized spellings that mean a built-in slot. Normalized means lowercased,
 * with spaces and hyphens turned into underscores, so `og-image`, `OG Image`
 * and `og_image` are all `og_image`.
 *
 * Deliberately exact names, not patterns: `primary-logo-hires` or `logo-white`
 * is a real variation and must stay one.
 */
export const LOGO_SLOT_ALIASES: Record<string, LogoSlotKey> = {
  logo: "logo",
  primary_logo: "logo",
  logo_primary: "logo",
  main_logo: "logo",
  brand_logo: "logo",
  favicon: "favicon",
  fav_icon: "favicon",
  site_icon: "favicon",
  og_image: "og_image",
  og: "og_image",
  ogimage: "og_image",
  open_graph: "og_image",
  opengraph: "og_image",
  open_graph_image: "og_image",
  opengraph_image: "og_image",
  open_graph_share_image: "og_image",
  og_share_image: "og_image",
  social_share_image: "og_image",
  share_image: "og_image",
};

export function normalizeLogoKey(key: string): string {
  return key.trim().toLowerCase().replace(/[\s-]+/g, "_");
}

/** The built-in slot this key means, or null when it is an ordinary variation. */
export function logoSlotFor(key: string): LogoSlotKey | null {
  return LOGO_SLOT_ALIASES[normalizeLogoKey(key)] ?? null;
}

export type LogoCandidateType = "logo" | "logo-dark" | "favicon" | "og" | "variant";

/**
 * Guess what an image URL is from its name, for the Find Logos candidates.
 *
 * `og` must be its own word in the name. The previous check was
 * `url.includes('og')`, which every URL containing "logo" passes, so it ran
 * before the logo check and labelled nearly every logo "OG Image": Nextiva
 * ended up with 15 "OG Image" cards, all of them logos and wordmarks.
 */
export function classifyLogoUrl(url: string): LogoCandidateType {
  const lower = url.toLowerCase();
  const file = lower.split("?")[0];
  if (file.includes("favicon") || file.endsWith(".ico")) return "favicon";
  if (/(^|[^a-z])(og|opengraph|open[-_]graph)([^a-z]|image|$)/.test(file)) return "og";
  if (file.includes("dark") || file.includes("white")) return "logo-dark";
  if (file.includes("logo") || file.includes("wordmark")) return "logo";
  return "variant";
}
