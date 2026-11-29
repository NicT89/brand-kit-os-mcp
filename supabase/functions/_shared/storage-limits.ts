/**
 * Visual-asset storage limits per subscription tier.
 * - perKit: max bytes a single brand kit may hold.
 * - account: max bytes across every brand kit the owner holds.
 * Mirrors STORAGE_LIMITS in src/features/brand-kit/visual-assets/types.ts and
 * public.storage_limits_for_tier() in the database (the final enforcement point).
 */
const MB = 1024 * 1024;
const GB = 1024 * MB;

export interface StorageLimit {
  perKit: number;
  account: number;
}

export const STORAGE_LIMITS: Record<string, StorageLimit> = {
  free: { perKit: 25 * MB, account: 25 * MB },
  base: { perKit: 500 * MB, account: 2 * GB },
  premium: { perKit: 2 * GB, account: 10 * GB },
  max: { perKit: 25 * GB, account: 256 * GB },
};

export function storageLimitForTier(tier: string | null | undefined): StorageLimit {
  return STORAGE_LIMITS[tier ?? "free"] ?? STORAGE_LIMITS.free;
}
