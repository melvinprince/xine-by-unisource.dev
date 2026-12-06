import { NextRequest, NextResponse } from "next/server";
import { isDashboardRateLimited } from "@/lib/rate-limit";
import { getClientIp } from "@/lib/client-ip";
import { getSessionSecret } from "@/lib/session-secret";
import { activeBanCutoff, BAN_DURATION_MS } from "@/lib/login-ban";

const COOKIE_NAME = "analytics_session";
const MAX_AGE_MS = 24 * 60 * 60 * 1000; // 1 day (reduced from 7 days for security)

// ── In-memory ban cache (avoids DB hit on every request) ──
const banCache = new Map<string, number>(); // ip → ban expiry (ms)
const BAN_CACHE_TTL = 5 * 60 * 1000; // 5 minutes

// NOTE: Server-side session store is not possible with in-memory Maps in Next.js
// because middleware (Edge Runtime) and API routes (Node Runtime) run in separate
// processes with separate memory. Session security is enforced via:
// 1. Separate SESSION_SECRET (not the password), see lib/session-secret.ts
// 2. Constant-time HMAC comparison
// 3. Reduced 1-day token lifetime
// 4. Cookie cleared on logout

async function isIpBanned(ip: string): Promise<boolean> {
  // Check in-memory cache first
  // Cache a positive result for at most BAN_CACHE_TTL and never past the
  // ban's own expiry.
  const cached = banCache.get(ip);
  if (cached !== undefined) {
    if (cached > Date.now()) return true;
    banCache.delete(ip);
  }

  // Query database
  try {
    const { db } = await import("@/lib/db");
    const { bannedLogins } = await import("@/lib/db/schema");
    const { eq, and, gt, desc } = await import("drizzle-orm");

    // Bans expire BAN_DURATION_MS after banned_at; older rows are ignored.
    const bans = await db
      .select({ banned_at: bannedLogins.banned_at })
      .from(bannedLogins)
      .where(and(eq(bannedLogins.ip, ip), gt(bannedLogins.banned_at, activeBanCutoff())))
      .orderBy(desc(bannedLogins.banned_at))
      .limit(1);

    if (bans.length > 0) {
      const expiresAt = bans[0].banned_at.getTime() + BAN_DURATION_MS;
      banCache.set(ip, Math.min(expiresAt, Date.now() + BAN_CACHE_TTL));
      return true;
    }
  } catch (error) {
    console.error("Ban check failed:", error);
    // VULN-007 FIX: Fail CLOSED — block if DB is unreachable
    return true;
  }

  return false;
}

// Export a function to update the cache when a new ban is created
export function addToBanCache(ip: string) {
  banCache.set(ip, Date.now() + BAN_CACHE_TTL);
}

/**
 * Constant-time comparison of two hex strings.
 * VULN-004 FIX: Prevents timing side-channel attacks.
 */
function timingSafeCompare(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  const encoder = new TextEncoder();
  const bufA = encoder.encode(a);
  const bufB = encoder.encode(b);
  let result = 0;
  for (let i = 0; i < bufA.length; i++) {
    result |= bufA[i] ^ bufB[i];
  }
  return result === 0;
}

/**
 * Validates the session token from the analytics_session cookie.
 * Token format: `timestamp.signature`
 * Uses Web Crypto API (Edge-compatible).
 * VULN-005 FIX: Uses separate SESSION_SECRET + server-side session validation.
 */
async function isValidSession(token: string): Promise<string | false> {
  const secret = getSessionSecret();
  if (!secret) return false;

  const parts = token.split(".");
  if (parts.length !== 2) return false;

  const [payload, signature] = parts;
  const payloadParts = payload.split(":");
  if (payloadParts.length !== 2) return false;

  const [userId, timestamp] = payloadParts;
  const ts = parseInt(timestamp, 10);

  // Check token age
  if (isNaN(ts) || Date.now() - ts > MAX_AGE_MS) {
    return false;
  }

  // Verify HMAC signature using Web Crypto API
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(payload));
  const expectedSignature = Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

  if (!timingSafeCompare(signature, expectedSignature)) {
    return false;
  }

  return userId;
}
export async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;
  // ── Ban check for login-related routes ──
  if (pathname === "/login" || pathname === "/api/auth/login") {
    const ip = getClientIp(request) || "unknown";

    if (ip !== "unknown" && (await isIpBanned(ip))) {
      if (pathname.startsWith("/api/")) {
        return NextResponse.json(
          {
            error: "This IP has been temporarily blocked for 24 hours due to too many failed login attempts.",
            banned: true,
          },
          { status: 403 }
        );
      }
      // For the login page, let it load but the UI will handle showing the ban state
      const response = NextResponse.next();
      response.headers.set("x-banned", "true");
      return response;
    }
  }

  // Allow public routes — no auth required
  // VULN-001 FIX: Removed /api/sites (now requires auth)
  // VULN-002 FIX: Removed /api/debug (now requires auth)
  // VULN-003: /api/cron is listed below; its routes require CRON_SECRET
  if (
    pathname.startsWith("/api/collect") ||
    pathname.startsWith("/api/auth/login") ||
    pathname.startsWith("/api/auth/register") ||
    pathname.startsWith("/api/auth/logout") ||
    pathname.startsWith("/api/auth/forgot-password") ||
    pathname.startsWith("/api/auth/reset-password") ||
    pathname.startsWith("/api/config") ||
    pathname.startsWith("/api/public") ||
    pathname.startsWith("/api/v1") ||
    pathname.startsWith("/api/mcp") || // MCP endpoint — bearer token auth handled in the route itself
    // Cron endpoints are called by the server's crontab, which has no session
    // cookie. Each route checks `Authorization: Bearer $CRON_SECRET` itself and
    // fails closed when CRON_SECRET is unset (VULN-003). Requiring a session here
    // as well meant no cron call could ever succeed (uptime and email reports
    // never ran on the live install).
    pathname.startsWith("/api/cron") ||

    pathname === "/login" ||
    pathname === "/register" ||
    pathname.startsWith("/forgot-password") ||
    pathname.startsWith("/reset-password") ||
    pathname === "/" ||
    pathname.startsWith("/share") ||
    pathname.startsWith("/t.js") ||
    pathname.startsWith("/_next") ||
    pathname.startsWith("/favicon")
  ) {
    return NextResponse.next();
  }

  // Protect all authenticated routes:
  // /dashboard/*, /api/dashboard/*, /api/sites/*, /api/debug/*
  const isProtectedApi =
    pathname.startsWith("/api/dashboard") ||
    pathname.startsWith("/api/sites") ||
    pathname.startsWith("/api/debug") ||
    pathname === "/api/auth/me";
  const isProtectedPage = pathname.startsWith("/dashboard");

  if (isProtectedApi || isProtectedPage) {
    const sessionCookie = request.cookies.get(COOKIE_NAME);
    const userId = sessionCookie ? await isValidSession(sessionCookie.value) : false;

    if (!sessionCookie || !userId) {
      // API routes: return 401 JSON
      if (isProtectedApi) {
        return NextResponse.json(
          { error: "Unauthorized" },
          { status: 401 }
        );
      }
      // Page routes: redirect to login
      const loginUrl = new URL("/login", request.url);
      loginUrl.searchParams.set("redirect", pathname);
      return NextResponse.redirect(loginUrl);
    }

    // CSRF Protection for state-changing protected API routes
    if (isProtectedApi && ["POST", "PUT", "PATCH", "DELETE"].includes(request.method)) {
      const origin = request.headers.get("origin");
      const referer = request.headers.get("referer");
      const host = request.headers.get("host") || request.nextUrl.host;

      let isValidOrigin = false;
      if (origin) {
        try {
          const originUrl = new URL(origin);
          isValidOrigin = originUrl.host === host;
        } catch {}
      } else if (referer) {
        try {
          const refererUrl = new URL(referer);
          isValidOrigin = refererUrl.host === host;
        } catch {}
      }

      if (!isValidOrigin) {
        return NextResponse.json(
          { error: "CSRF verification failed. Request blocked." },
          { status: 403 }
        );
      }
    }

    // VULN-018 FIX: Rate limit authenticated dashboard API requests
    if (isProtectedApi) {
      const sessionKey = sessionCookie.value.slice(0, 16); // Use token prefix as session key
      if (isDashboardRateLimited(sessionKey)) {
        return NextResponse.json(
          { error: "Too many requests. Please slow down." },
          { status: 429 }
        );
      }
    }

    const requestHeaders = new Headers(request.headers);
    requestHeaders.set("x-user-id", userId);

    return NextResponse.next({
      request: {
        headers: requestHeaders,
      },
    });
  }

  return NextResponse.next();
}

export const config = {
  matcher: [
    /*
     * Match all request paths except:
     * - _next/static (static files)
     * - _next/image (image optimization)
     * - favicon.ico, *.svg, *.png, *.jpg, *.jpeg, *.gif, *.webp
     * - t.js (tracking script)
     */
    "/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$|t\\.js).*)",
  ],
};
