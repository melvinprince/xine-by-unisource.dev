// ============================================================
// Xine — Login throttling (in-memory, per process)
//
// Replaces the old global "20 failures per 15 minutes for everyone" cap,
// which let any anonymous client lock every user out. Throttling is now
// scoped so one attacker can only slow down what they are attacking:
//
//   per email  exponential backoff after a few consecutive failures,
//              capped, reset by a successful login
//   per IP     a failure budget per window across all emails
// ============================================================

export const EMAIL_FREE_FAILURES = 3;
export const EMAIL_BASE_DELAY_MS = 30_000;
export const EMAIL_MAX_DELAY_MS = 15 * 60_000;
export const EMAIL_RESET_MS = 60 * 60_000;

export const IP_MAX_FAILURES = 30;
export const IP_WINDOW_MS = 15 * 60_000;

const MAX_ENTRIES = 10_000;

interface EmailEntry {
  failures: number;
  lastFailure: number;
  lockedUntil: number;
}

interface IpEntry {
  failures: number;
  windowStart: number;
}

export class LoginThrottle {
  private emails = new Map<string, EmailEntry>();
  private ips = new Map<string, IpEntry>();

  /** Milliseconds the caller must wait before trying again, or 0. */
  retryAfterMs(email: string, ip: string, now = Date.now()): number {
    let wait = 0;

    const e = this.emails.get(email.toLowerCase());
    if (e && e.lockedUntil > now) wait = Math.max(wait, e.lockedUntil - now);

    if (ip) {
      const i = this.ips.get(ip);
      if (i && now - i.windowStart < IP_WINDOW_MS && i.failures >= IP_MAX_FAILURES) {
        wait = Math.max(wait, i.windowStart + IP_WINDOW_MS - now);
      }
    }
    return wait;
  }

  recordFailure(email: string, ip: string, now = Date.now()): void {
    const key = email.toLowerCase();
    let e = this.emails.get(key);
    if (!e || now - e.lastFailure > EMAIL_RESET_MS) {
      e = { failures: 0, lastFailure: now, lockedUntil: 0 };
    }
    e.failures += 1;
    e.lastFailure = now;
    if (e.failures > EMAIL_FREE_FAILURES) {
      const exp = e.failures - EMAIL_FREE_FAILURES - 1;
      const delay = Math.min(EMAIL_BASE_DELAY_MS * 2 ** Math.min(exp, 20), EMAIL_MAX_DELAY_MS);
      e.lockedUntil = now + delay;
    }
    this.set(this.emails, key, e);

    if (ip) {
      let i = this.ips.get(ip);
      if (!i || now - i.windowStart >= IP_WINDOW_MS) i = { failures: 0, windowStart: now };
      i.failures += 1;
      this.set(this.ips, ip, i);
    }
  }

  recordSuccess(email: string): void {
    this.emails.delete(email.toLowerCase());
  }

  private set<V>(map: Map<string, V>, key: string, value: V) {
    // Bound memory: drop the oldest entry when full (Map keeps insertion order).
    if (!map.has(key) && map.size >= MAX_ENTRIES) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
    map.delete(key);
    map.set(key, value);
  }
}

export const loginThrottle = new LoginThrottle();
