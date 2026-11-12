// ============================================================
// Xine — Login bans expire
//
// A row in banned_logins blocks its IP for BAN_DURATION_MS from banned_at.
// Older rows are ignored (kept for audit). Edge-safe: no node imports.
// ============================================================

export const BAN_DURATION_MS = 24 * 60 * 60 * 1000;

/** Rows banned at or after this instant are still active. */
export function activeBanCutoff(now = Date.now()): Date {
  return new Date(now - BAN_DURATION_MS);
}
