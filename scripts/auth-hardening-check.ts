// ============================================================
// Auth hardening regression check.
//
//   npx tsx scripts/auth-hardening-check.ts   (npm run check:auth)
//
// Covers the pure pieces of the login/registration hardening: client IP
// trust, session-secret policy, REGISTRATION_MODE parsing, ban expiry and
// the per-email / per-IP login throttle.
// ============================================================

import { getClientIp } from "../src/lib/client-ip";
import { getRegistrationMode } from "../src/lib/registration";
import { getSessionSecret } from "../src/lib/session-secret";
import { activeBanCutoff, BAN_DURATION_MS } from "../src/lib/login-ban";
import {
  LoginThrottle,
  EMAIL_FREE_FAILURES,
  EMAIL_BASE_DELAY_MS,
  EMAIL_MAX_DELAY_MS,
  IP_MAX_FAILURES,
  IP_WINDOW_MS,
} from "../src/lib/login-throttle";

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : " -> " + detail}`);
}

const env = process.env as Record<string, string | undefined>;
function withEnv<T>(vars: Record<string, string | undefined>, fn: () => T): T {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(vars)) {
    saved[k] = env[k];
    if (vars[k] === undefined) delete env[k];
    else env[k] = vars[k];
  }
  try {
    return fn();
  } finally {
    for (const k of Object.keys(saved)) {
      if (saved[k] === undefined) delete env[k];
      else env[k] = saved[k];
    }
  }
}

const req = (h: Record<string, string>) => ({
  headers: { get: (n: string) => h[n.toLowerCase()] ?? null },
});

console.log("client IP:");
check("cf-connecting-ip wins over forged leftmost XFF",
  getClientIp(req({ "cf-connecting-ip": "198.51.100.9", "x-forwarded-for": "1.2.3.4, 198.51.100.9" })) === "198.51.100.9");
check("x-real-ip used when no cf header", getClientIp(req({ "x-real-ip": "198.51.100.10" })) === "198.51.100.10");
check("true-client-ip is ignored", getClientIp(req({ "true-client-ip": "6.6.6.6", "x-real-ip": "198.51.100.11" })) === "198.51.100.11");
check("XFF read from the right", getClientIp(req({ "x-forwarded-for": "6.6.6.6, 203.0.113.7" })) === "203.0.113.7");
check("no headers -> empty", getClientIp(req({})) === "");

console.log("\nsession secret:");
const strong = "a".repeat(64);
check("prod + strong secret", withEnv({ NODE_ENV: "production", SESSION_SECRET: strong }, getSessionSecret) === strong);
check("prod + short secret refused", withEnv({ NODE_ENV: "production", SESSION_SECRET: "short" }, getSessionSecret) === null);
check("prod + missing secret refused", withEnv({ NODE_ENV: "production", SESSION_SECRET: undefined }, getSessionSecret) === null);
check("prod ignores DASHBOARD_PASSWORD",
  withEnv({ NODE_ENV: "production", SESSION_SECRET: undefined, DASHBOARD_PASSWORD: strong }, getSessionSecret) === null);
check("dev + short secret allowed", withEnv({ NODE_ENV: "development", SESSION_SECRET: "devsecret" }, getSessionSecret) === "devsecret");
check("dev + missing secret refused (no literal default)",
  withEnv({ NODE_ENV: "development", SESSION_SECRET: undefined }, getSessionSecret) === null);

console.log("\nregistration mode:");
check("unset -> closed", withEnv({ REGISTRATION_MODE: undefined }, getRegistrationMode) === "closed");
check("garbage -> closed", withEnv({ REGISTRATION_MODE: "yes" }, getRegistrationMode) === "closed");
check("invite_only", withEnv({ REGISTRATION_MODE: "invite_only" }, getRegistrationMode) === "invite_only");
check("invite-only alias", withEnv({ REGISTRATION_MODE: "Invite-Only" }, getRegistrationMode) === "invite_only");
check("open", withEnv({ REGISTRATION_MODE: "open" }, getRegistrationMode) === "open");

console.log("\nban expiry:");
const now = Date.UTC(2026, 10, 12, 12);
const cutoff = activeBanCutoff(now).getTime();
check("cutoff is 24 h back", now - cutoff === BAN_DURATION_MS && BAN_DURATION_MS === 86_400_000);
check("ban 23 h old is active", now - 23 * 3_600_000 > cutoff);
check("ban 25 h old is expired", !(now - 25 * 3_600_000 > cutoff));

console.log("\nlogin throttle:");
{
  const t = new LoginThrottle();
  const ip = "198.51.100.1";
  for (let i = 0; i < EMAIL_FREE_FAILURES; i++) t.recordFailure("Owner@x.io", ip, now);
  check("free failures do not lock", t.retryAfterMs("owner@x.io", ip, now) === 0);
  t.recordFailure("owner@x.io", ip, now);
  check("next failure locks for the base delay", t.retryAfterMs("owner@x.io", ip, now) === EMAIL_BASE_DELAY_MS);
  t.recordFailure("owner@x.io", ip, now);
  check("delay doubles", t.retryAfterMs("owner@x.io", ip, now) === EMAIL_BASE_DELAY_MS * 2);
  for (let i = 0; i < 30; i++) t.recordFailure("owner@x.io", ip, now);
  check("delay is capped", t.retryAfterMs("owner@x.io", ip, now) === EMAIL_MAX_DELAY_MS);
  check("other emails from another IP are unaffected (no global cap)", t.retryAfterMs("other@x.io", "198.51.100.2", now) === 0);
  t.recordSuccess("OWNER@x.io");
  check("success clears the email backoff", t.retryAfterMs("owner@x.io", "198.51.100.3", now) === 0);
}
{
  const t = new LoginThrottle();
  const ip = "198.51.100.4";
  for (let i = 0; i < IP_MAX_FAILURES; i++) t.recordFailure(`u${i}@x.io`, ip, now);
  check("per-IP budget blocks that IP", t.retryAfterMs("fresh@x.io", ip, now) > 0);
  check("per-IP budget does not block other IPs", t.retryAfterMs("fresh@x.io", "198.51.100.5", now) === 0);
  check("per-IP window expires", t.retryAfterMs("fresh@x.io", ip, now + IP_WINDOW_MS) === 0);
  check("empty IP is never IP-throttled", (() => {
    const t2 = new LoginThrottle();
    for (let i = 0; i < IP_MAX_FAILURES + 5; i++) t2.recordFailure(`v${i}@x.io`, "", now);
    return t2.retryAfterMs("fresh@x.io", "", now) === 0;
  })());
}

console.log(`\n${failed === 0 ? "ALL PASS" : failed + " FAILURES"}`);
process.exit(failed === 0 ? 0 : 1);
