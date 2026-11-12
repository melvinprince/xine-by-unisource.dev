import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { loginAttempts, bannedLogins, users } from "@/lib/db/schema";
import { eq, and, gt } from "drizzle-orm";
import { compareSync } from "bcryptjs";
import { createHmac } from "crypto";
import { loginSchema, validateOrThrow } from "@/lib/validation";
import { getClientIp } from "@/lib/client-ip";
import { getSessionSecret } from "@/lib/session-secret";
import { activeBanCutoff } from "@/lib/login-ban";
import { loginThrottle } from "@/lib/login-throttle";

const COOKIE_NAME = "analytics_session";
const COOKIE_MAX_AGE = 60 * 60 * 24; // 1 day
const MAX_ATTEMPTS = 5; // Per IP+UA+Email, then a 24 h IP ban
// A failure older than this no longer counts toward MAX_ATTEMPTS.
const ATTEMPT_WINDOW_MS = 24 * 60 * 60 * 1000;

function createSessionToken(userId: string, secret: string): string {
  const timestamp = Date.now().toString();
  const signature = createHmac("sha256", secret)
    .update(`${userId}:${timestamp}`)
    .digest("hex");
  return `${userId}:${timestamp}.${signature}`;
}

function getClientInfo(request: NextRequest) {
  const ip = getClientIp(request) || "unknown";
  const userAgent = request.headers.get("user-agent") || "unknown";
  return { ip, userAgent };
}

function tooManyAttempts(retryAfterMs: number) {
  const seconds = Math.max(1, Math.ceil(retryAfterMs / 1000));
  return NextResponse.json(
    { error: `Too many failed login attempts. Try again in ${seconds} seconds.`, rateLimited: true, retry_after: seconds },
    { status: 429, headers: { "Retry-After": String(seconds) } }
  );
}

export async function POST(request: NextRequest) {
  const { ip, userAgent } = getClientInfo(request);

  try {
    const secret = getSessionSecret();
    if (!secret) {
      return NextResponse.json({ error: "Login is unavailable: the server is misconfigured." }, { status: 503 });
    }

    // Same key as the proxy check: IP only (the User-Agent is client-chosen),
    // and only bans from the last 24 hours count.
    if (ip !== "unknown") {
      const existingBan = await db
        .select({ id: bannedLogins.id })
        .from(bannedLogins)
        .where(and(eq(bannedLogins.ip, ip), gt(bannedLogins.banned_at, activeBanCutoff())))
        .limit(1);

      if (existingBan.length > 0) {
        return NextResponse.json(
          { error: "This IP has been temporarily blocked for 24 hours due to too many failed login attempts.", banned: true },
          { status: 403 }
        );
      }
    }

    const body = await request.json();
    let data;
    try {
      data = validateOrThrow(loginSchema, body);
    } catch (err) {
      return NextResponse.json({ error: (err as Error).message }, { status: 400 });
    }

    const { email, password } = data;
    const throttleIp = ip === "unknown" ? "" : ip;

    // Per-email backoff and per-IP failure budget (replaces the global cap).
    const waitMs = loginThrottle.retryAfterMs(email, throttleIp);
    if (waitMs > 0) return tooManyAttempts(waitMs);

    // Fetch user
    const userResult = await db
      .select()
      .from(users)
      .where(eq(users.email, email))
      .limit(1);

    const user = userResult[0];
    
    // Constant time logic placeholder for user not found vs invalid password
    let isValid = false;
    if (user && user.is_active) {
      isValid = compareSync(password, user.password_hash);
    } else {
      compareSync(password, "$2a$10$abcdefghijklmnopqrstuuABCDEFGHIJKLMNOPQRSTUVWXYZ01");
    }

    if (!isValid) {
      loginThrottle.recordFailure(email, throttleIp);

      const existing = await db
        .select()
        .from(loginAttempts)
        .where(and(eq(loginAttempts.ip, ip), eq(loginAttempts.user_agent, userAgent), eq(loginAttempts.email, email)))
        .limit(1);

      let currentAttempts = 1;

      if (existing.length > 0) {
        const stale = Date.now() - existing[0].last_attempt_at.getTime() > ATTEMPT_WINDOW_MS;
        currentAttempts = stale ? 1 : existing[0].attempts + 1;
        await db
          .update(loginAttempts)
          .set({ attempts: currentAttempts, last_attempt_at: new Date() })
          .where(eq(loginAttempts.id, existing[0].id));
      } else {
        await db.insert(loginAttempts).values({ ip, user_agent: userAgent, email, attempts: 1 });
      }

      // Never ban the shared "unknown" bucket; the per-email backoff still applies.
      if (currentAttempts >= MAX_ATTEMPTS && ip !== "unknown") {
        await db.insert(bannedLogins).values({
          ip, user_agent: userAgent, reason: `Exceeded ${MAX_ATTEMPTS} failed login attempts for ${email}`,
        });
        // Start from zero once the 24 h ban has expired.
        await db
          .delete(loginAttempts)
          .where(and(eq(loginAttempts.ip, ip), eq(loginAttempts.user_agent, userAgent), eq(loginAttempts.email, email)));

        return NextResponse.json(
          { error: "Too many failed attempts. This IP has been blocked for 24 hours.", banned: true, remaining_attempts: 0 },
          { status: 403 }
        );
      }

      return NextResponse.json(
        { error: "Invalid email or password", remaining_attempts: Math.max(0, MAX_ATTEMPTS - currentAttempts) },
        { status: 401 }
      );
    }

    // Successful login — clear attempts
    loginThrottle.recordSuccess(email);
    await db
      .delete(loginAttempts)
      .where(and(eq(loginAttempts.ip, ip), eq(loginAttempts.user_agent, userAgent)));

    const token = createSessionToken(user.id, secret);

    const response = NextResponse.json(
      { 
        success: true, 
        user: { id: user.id, email: user.email, name: user.name, role: user.role } 
      },
      { status: 200 }
    );

    response.cookies.set(COOKIE_NAME, token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      maxAge: COOKIE_MAX_AGE,
      path: "/",
    });

    return response;
  } catch (error) {
    console.error("Login error:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
