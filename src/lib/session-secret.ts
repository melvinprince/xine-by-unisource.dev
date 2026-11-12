// ============================================================
// Xine — Session signing secret
//
// One place that decides which secret signs session cookies and salts the
// visitor hash. Edge-safe on purpose (plain process.env, no node:crypto),
// because the proxy runs in the Edge runtime.
//
// There is no hard-coded default and no DASHBOARD_PASSWORD fallback: a
// guessable or shared secret lets anyone forge a session cookie. In
// production a missing or short SESSION_SECRET makes every caller refuse to
// sign or accept sessions.
// ============================================================

export const MIN_SESSION_SECRET_LENGTH = 32;

let warned = false;

function warnOnce(message: string) {
  if (warned) return;
  warned = true;
  console.error(`[security] ${message}`);
}

/**
 * Returns the session secret, or null when it must not be used.
 *
 * - production: SESSION_SECRET must be set and at least 32 characters.
 * - development/test: any non-empty SESSION_SECRET is accepted.
 */
export function getSessionSecret(): string | null {
  const secret = process.env.SESSION_SECRET?.trim() || "";

  if (process.env.NODE_ENV === "production") {
    if (secret.length < MIN_SESSION_SECRET_LENGTH) {
      warnOnce(
        `SESSION_SECRET is ${secret ? "shorter than " + MIN_SESSION_SECRET_LENGTH + " characters" : "not set"}. ` +
          "Sessions are refused until a strong secret is configured (openssl rand -hex 32)."
      );
      return null;
    }
    return secret;
  }

  if (!secret) {
    warnOnce("SESSION_SECRET is not set. Login and registration are disabled until it is.");
    return null;
  }
  return secret;
}
